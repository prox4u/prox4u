import { useCallback, useDeferredValue, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { BackupGuestState, BackupsEndpointData, PbsServerData, PbsSummary } from '@prox4u/shared';
import { csvCell, fmtSize, BACKUP_STALE_HOURS } from '@prox4u/shared';
import { fetchBackups, fetchPbs } from '../../../core/api/apiClient';
import { Badge } from '../../../components/ui/badge';
import { Button } from '../../../components/ui/button';
import { Card, CardContent } from '../../../components/ui/card';
import { CollapsibleSection } from '../../../components/ui/collapsible-section';
import { Input } from '../../../components/ui/input';
import { Skeleton } from '../../../components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../../components/ui/table';
import { VersionBadge } from '../../../components/ui/version-badge';
import { PbsSection, TaskCountsBadges } from './pbs-section';
import { SimSection } from './sim-section';
import { ArrowDown, ArrowUp, ArrowUpDown, Download, RefreshCw, Search } from 'lucide-react';

type SortKey = 'vmid' | 'name' | 'node' | 'age';
type SortDir = 'asc' | 'desc';

/** Âge (heures) du dernier backup — Infinity si jamais (trié en premier en desc). */
function ageHours(s: BackupGuestState, nowMs: number): number {
  if (s.lastBackupAtSec == null) return Number.POSITIVE_INFINITY;
  return Math.max(0, (nowMs / 1000 - s.lastBackupAtSec) / 3600);
}

function fmtAge(h: number, t: (k: string, o?: Record<string, unknown>) => string): string {
  if (!Number.isFinite(h)) return t('backups.age.never');
  if (h < 1) return t('backups.age.min', { n: Math.round(h * 60) });
  if (h < 48) return t('backups.age.hours', { n: Math.round(h) });
  return t('backups.age.days', { n: Math.round(h / 24) });
}

function toCsv(rows: BackupGuestState[], nowMs: number, t: (k: string, o?: Record<string, unknown>) => string): string {
  const header = [t('backups.col.vmid'), t('backups.col.name'), t('backups.col.type'), t('backups.col.node'), t('backups.col.jobs'), t('backups.col.lastBackup'), t('backups.col.age'), t('backups.col.attempt'), t('backups.col.size'), t('backups.col.pbsRuns')];
  const lines = [header.join(';')];
  for (const s of rows) {
    lines.push(
      [
        String(s.vmid),
        s.name,
        s.type,
        s.node,
        s.jobIds.join(' '),
        s.lastBackupAtSec != null ? new Date(s.lastBackupAtSec * 1000).toLocaleString() : '',
        fmtAge(ageHours(s, nowMs), t),
        s.lastAttempt?.status ?? '',
        s.lastBackupSize != null ? String(Math.round(s.lastBackupSize / 1024 / 1024)) + ' Mo' : '',
        s.pbsRuns30d != null ? `${s.pbsRuns30d.ok}✓/${s.pbsRuns30d.warn}⚠/${s.pbsRuns30d.error}✗/${s.pbsRuns30d.running}⟳` : '',
      ]
        .map(csvCell)
        .join(';'),
    );
  }
  return lines.join('\n');
}

function download(content: string) {
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'backups.csv';
  a.click();
  URL.revokeObjectURL(url);
}

/** Périmètre d'un job : VM ciblée / toutes / pool. */
function jobTarget(j: { vmid?: number; all?: number; pool?: string }, t: (k: string, o?: Record<string, unknown>) => string): string {
  if (j.vmid != null) return t('backups.jobs.targetVmid', { vmid: j.vmid });
  if (j.all) return t('backups.jobs.targetAll');
  if (j.pool) return t('backups.jobs.targetPool', { pool: j.pool });
  return '—';
}

/**
 * Backups PVE natifs (vzdump) — piste B1, GitHub #48. Sélecteur d'endpoint,
 * KPIs de couverture (« VMs sans backup »), table des jobs et table par guest
 * (âge du dernier fichier, dernier essai, jobs couvrants). Recherche + tri +
 * export CSV de la vue filtrée. Données : GET /api/backups (cache 15 min).
 */
export function BackupsPage() {
  const { t } = useTranslation();
  // BKP-E : libellés i18n des sections repliables (boutons aria-expanded).
  const sectionLabels = { expand: t('backups.collapse.expand'), collapse: t('backups.collapse.collapse') };
  const [data, setData] = useState<BackupsEndpointData[] | null>(null);
  const [pbsServers, setPbsServers] = useState<Array<PbsServerData & { summary: PbsSummary }>>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Deep-link (INV-F7.2, pattern C1) : `ep` = endpoint, `q` = recherche — dérivés
  // de l'URL (source unique). Valeurs inconnues ignorées (défaut = premier
  // endpoint disponible via l'effet ci-dessous) — jamais de crash.
  const [searchParams, setSearchParams] = useSearchParams();
  const endpointId = searchParams.get('ep') ?? '';
  const search = searchParams.get('q') ?? '';
  // BKP-B : recherche différée pour la section PBS (saisie fluide, agrégats PBS
  // mémoïsés par serveur) — la table PVE garde `search` immédiate (filtrage léger).
  const deferredSearch = useDeferredValue(search);
  // Deep-link (BKP-C reste) : `sort`/`dir` dérivés de l'URL — valeur invalide →
  // défauts (age/desc), jamais de crash. Valeurs par défaut omises de l'URL.
  const sortKeyParam = searchParams.get('sort');
  const sortDirParam = searchParams.get('dir');
  const sort = useMemo<{ key: SortKey; dir: SortDir }>(
    () => ({
      key: sortKeyParam === 'vmid' || sortKeyParam === 'name' || sortKeyParam === 'node' || sortKeyParam === 'age' ? sortKeyParam : 'age',
      dir: sortDirParam === 'asc' || sortDirParam === 'desc' ? sortDirParam : 'desc',
    }),
    [sortKeyParam, sortDirParam],
  );

  const load = useCallback(async (force = false) => {
    setLoading(true);
    setError(null);
    // PBS en parallèle : son échec ne doit jamais masquer la section PVE (et
    // inversement) — PBS vide = aucune section PBS affichée. `force` (bouton
    // « Rafraîchir ») court-circuite les caches 15 min serveur.
    const pbsPromise = fetchPbs(force).catch(() => null);
    try {
      const res = await fetchBackups(force);
      setData(res.endpoints);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
    const pbs = await pbsPromise;
    if (pbs) setPbsServers(pbs.servers);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // `ep` absent/invalide → défaut (premier endpoint DISPONIBLE) écrit dans l'URL
  // (replace — INV-F7.2). `ep` présent et connu (même indisponible) → conservé.
  useEffect(() => {
    if (!data || data.length === 0) return;
    if (data.some((e) => e.endpointId === endpointId)) return;
    const def = data.find((e) => e.available)?.endpointId ?? data[0].endpointId;
    setSearchParams((p) => {
      p.set('ep', def);
      return p;
    }, { replace: true });
  }, [data, endpointId, setSearchParams]);

  const ep = useMemo(() => data?.find((e) => e.endpointId === endpointId) ?? null, [data, endpointId]);
  const nowMs = Date.now();

  // vmid → nom de la VM (resources de l'endpoint) : la section PBS affiche
  // « NomVm (Id) » dans ses tables guests / sauvegardes disponibles.
  const vmNames = useMemo(() => {
    const m = new Map<number, string>();
    for (const v of ep?.vms ?? []) m.set(v.vmid, v.name);
    return m;
  }, [ep]);

  // Vue VM filtrée + triée (jamais backupé en premier en age desc).
  const rows = useMemo<BackupGuestState[]>(() => {
    const vms = ep?.vms ?? [];
    const q = search.trim().toLowerCase();
    const filtered = q
      ? vms.filter((s) => s.name.toLowerCase().includes(q) || String(s.vmid).includes(q) || s.node.toLowerCase().includes(q) || s.jobIds.join(' ').toLowerCase().includes(q))
      : vms;
    const dir = sort.dir === 'asc' ? 1 : -1;
    return [...filtered].sort((a, b) => {
      if (sort.key === 'vmid') return (a.vmid - b.vmid) * dir;
      if (sort.key === 'name') return a.name.localeCompare(b.name) * dir;
      if (sort.key === 'node') return a.node.localeCompare(b.node) * dir;
      return (ageHours(a, nowMs) - ageHours(b, nowMs)) * dir;
    });
  }, [ep, search, sort, nowMs]);

  const onSort = (key: SortKey) => {
    const next = sort.key === key
      ? { key, dir: (sort.dir === 'asc' ? 'desc' : 'asc') as SortDir }
      : { key, dir: (key === 'age' ? 'desc' : 'asc') as SortDir };
    setSearchParams((p) => {
      if (next.key === 'age') p.delete('sort');
      else p.set('sort', next.key);
      if (next.dir === 'desc') p.delete('dir');
      else p.set('dir', next.dir);
      return p;
    }, { replace: true });
  };

  const sortIcon = (key: SortKey) =>
    sort.key !== key ? (
      <ArrowUpDown className="ml-1 inline h-3 w-3 text-muted-foreground" />
    ) : sort.dir === 'asc' ? (
      <ArrowUp className="ml-1 inline h-3 w-3" />
    ) : (
      <ArrowDown className="ml-1 inline h-3 w-3" />
    );

  const cards: Array<[string, string, boolean]> = ep?.summary
    ? [
        [t('backups.summary.total'), String(ep.summary.total), false],
        [t('backups.summary.withBackup'), String(ep.summary.withBackup), false],
        [t('backups.summary.withoutBackup'), String(ep.summary.withoutBackup), ep.summary.withoutBackup > 0],
        [t('backups.summary.oldest'), ep.summary.oldestAgeHours == null ? t('backups.age.never') : fmtAge(ep.summary.oldestAgeHours, t), (ep.summary.oldestAgeHours ?? 0) >= BACKUP_STALE_HOURS],
        [t('backups.summary.storages'), (ep.storagesScanned ?? []).length > 0 ? (ep.storagesScanned ?? []).join(', ') : t('backups.storages.none'), (ep.storagesScanned ?? []).length === 0],
        [t('backups.summary.fetchedAt'), ep.fetchedAt ? new Date(ep.fetchedAt).toLocaleString() : t('backups.na'), false],
      ]
    : [];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-lg font-semibold tracking-tight">
            {t('backups.title')}
            <VersionBadge pluginId="backups" />
          </h1>
          <p className="mt-1 max-w-3xl text-xs leading-relaxed text-muted-foreground">{t('backups.hint')}</p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="md" onClick={() => void load(true)} disabled={loading}>
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            {t('backups.refresh')}
          </Button>
          <Button variant="default" size="md" onClick={() => download(toCsv(rows, nowMs, t))} disabled={rows.length === 0}>
            <Download className="h-3.5 w-3.5" />
            {t('backups.export')}
          </Button>
        </div>
      </div>

      {data && data.length > 1 && (
        <div className="flex items-center gap-2">
          <label className="text-xs text-muted-foreground" htmlFor="backups-endpoint">
            {t('backups.endpoint')}
          </label>
          <select
            id="backups-endpoint"
            value={endpointId}
            onChange={(e) => setSearchParams((p) => {
              if (e.target.value) p.set('ep', e.target.value);
              else p.delete('ep');
              return p;
            }, { replace: true })}
            className="h-8 rounded-lg border bg-background px-2 text-xs"
          >
            {data.map((e) => (
              <option key={e.endpointId} value={e.endpointId}>
                {e.name}
                {e.available ? '' : ' ⚠'}
              </option>
            ))}
          </select>
        </div>
      )}

      {error && <div className="rounded-xl border border-crit/40 bg-crit/10 p-3 text-sm text-crit">{t('backups.error', { msg: error })}</div>}

      {ep && !ep.available && (
        <div className="rounded-xl border border-warn/40 bg-warn/10 p-3 text-sm text-warn">{t('backups.unavailable')}</div>
      )}

      {loading && !data ? (
        <div className="space-y-2 rounded-xl border p-4">
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-full" />
          <div className="pt-2 text-xs text-muted-foreground">{t('backups.loading')}</div>
        </div>
      ) : (
        ep?.available && (
          <>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
              {cards.map(([label, value, bad]) => (
                <Card key={label}>
                  <CardContent className="pt-4">
                    <div className="text-xs text-muted-foreground">{label}</div>
                    <div className={`mt-0.5 truncate text-lg font-semibold tabular-nums ${bad ? 'text-crit' : ''}`} title={value}>
                      {value}
                    </div>
                  </CardContent>
                </Card>
              ))}
            </div>

            <div className="relative">
              <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input value={search} onChange={(e) => setSearchParams((p) => {
                if (e.target.value) p.set('q', e.target.value);
                else p.delete('q');
                return p;
              }, { replace: true })} placeholder={t('backups.search')} className="pl-9" />
            </div>

            <div className="rounded-xl border bg-card">
              <div className="border-b px-4 py-2 text-sm font-medium">{t('backups.vms.title')}</div>
              {(ep.vms ?? []).length === 0 ? (
                <div className="p-4 text-xs text-muted-foreground">{t('backups.vms.empty')}</div>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="cursor-pointer" onClick={() => onSort('vmid')}>{t('backups.col.vmid')}{sortIcon('vmid')}</TableHead>
                      <TableHead className="cursor-pointer" onClick={() => onSort('name')}>{t('backups.col.name')}{sortIcon('name')}</TableHead>
                      <TableHead>{t('backups.col.type')}</TableHead>
                      <TableHead className="cursor-pointer" onClick={() => onSort('node')}>{t('backups.col.node')}{sortIcon('node')}</TableHead>
                      <TableHead>{t('backups.col.jobs')}</TableHead>
                      <TableHead>{t('backups.col.lastBackup')}</TableHead>
                      <TableHead className="cursor-pointer" onClick={() => onSort('age')}>{t('backups.col.age')}{sortIcon('age')}</TableHead>
                      <TableHead>{t('backups.col.attempt')}</TableHead>
                      <TableHead>{t('backups.col.size')}</TableHead>
                      <TableHead>{t('backups.col.pbsRuns')}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {rows.map((s) => {
                      const age = ageHours(s, nowMs);
                      return (
                        <TableRow key={`${s.node}/${s.vmid}`}>
                          <TableCell className="tabular-nums">{s.vmid}</TableCell>
                          <TableCell>
                            {/* Format « NomVm (Id) » — cohérent avec les tables PBS (lot #74). */}
                            {s.name !== '' ? `${s.name} (${s.vmid})` : s.vmid}
                            {s.isTemplate && <Badge tone="default">{t('backups.template')}</Badge>}
                          </TableCell>
                          <TableCell>{s.type}</TableCell>
                          <TableCell>{s.node}</TableCell>
                          <TableCell>{s.jobIds.length > 0 ? s.jobIds.map((j) => <Badge key={j} tone="default">{j}</Badge>) : t('backups.na')}</TableCell>
                          <TableCell className="text-xs">
                            {s.lastBackupAtSec != null ? new Date(s.lastBackupAtSec * 1000).toLocaleString() : t('backups.age.never')}
                          </TableCell>
                          <TableCell className={age === Number.POSITIVE_INFINITY ? 'font-semibold text-crit' : ''}>{fmtAge(age, t)}</TableCell>
                          <TableCell>
                            {s.lastAttempt == null ? (
                              <span className="text-muted-foreground">{t('backups.attempt.none')}</span>
                            ) : s.lastAttempt.ok ? (
                              <Badge tone="ok">{t('backups.attempt.ok')}</Badge>
                            ) : (
                              <Badge tone="crit" title={s.lastAttempt.status}>{t('backups.col.attempt')} ✗</Badge>
                            )}
                          </TableCell>
                          <TableCell className="text-xs tabular-nums">{s.lastBackupSize != null ? fmtSize(s.lastBackupSize / 1024 / 1024) : t('backups.na')}</TableCell>
                          <TableCell>
                            <TaskCountsBadges counts={s.pbsRuns30d} t={t} />
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              )}
            </div>

            {/* BKP-E : section repliable — les jobs PVE restent OUVERTS par défaut
                (liste courte et opérationnelle, plan 03 §E étape 3) + compteur. */}
            <CollapsibleSection title={t('backups.jobs.title')} count={(ep.jobs ?? []).length} labels={sectionLabels}>
              {(ep.jobs ?? []).length === 0 ? (
                <div className="p-4 text-xs text-muted-foreground">{t('backups.jobs.empty')}</div>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>{t('backups.jobs.id')}</TableHead>
                      <TableHead>{t('backups.jobs.enabled')}</TableHead>
                      <TableHead>{t('backups.jobs.schedule')}</TableHead>
                      <TableHead>{t('backups.jobs.target')}</TableHead>
                      <TableHead>{t('backups.jobs.storage')}</TableHead>
                      <TableHead>{t('backups.jobs.prune')}</TableHead>
                      <TableHead>{t('backups.jobs.node')}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {(ep.jobs ?? []).map((j) => (
                      <TableRow key={j.id}>
                        <TableCell className="font-medium">{j.id}</TableCell>
                        <TableCell>
                          <Badge tone={j.enabled ? 'ok' : 'default'}>{j.enabled ? t('backups.jobs.yes') : t('backups.jobs.no')}</Badge>
                        </TableCell>
                        <TableCell className="text-xs">{j.schedule ?? t('backups.na')}</TableCell>
                        <TableCell>{jobTarget(j, t)}</TableCell>
                        <TableCell>{j.storage ?? t('backups.na')}</TableCell>
                        <TableCell className="text-xs">{j.pruneBackups ?? t('backups.na')}</TableCell>
                        <TableCell>{j.node ?? t('backups.na')}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CollapsibleSection>
          </>
        )
      )}

      {pbsServers.length > 0 && (
        <div className="space-y-3 border-t pt-4">
          <div>
            <h2 className="text-sm font-semibold tracking-tight">{t('pbs.title')}</h2>
            <p className="mt-1 max-w-3xl text-xs leading-relaxed text-muted-foreground">{t('pbs.hint')}</p>
          </div>
          {/* BKP-B : recherche différée — la frappe reste fluide, les blocs PBS
              (mémoïsés par serveur) ne se filtent qu'au render différé. */}
          <PbsSection servers={pbsServers} search={deferredSearch} vmNames={vmNames} />
          {/* SIM MVP (plan 43) — simulateur de rétention PBS, lecture seule. */}
          <SimSection servers={pbsServers} labels={sectionLabels} />
        </div>
      )}
    </div>
  );
}
