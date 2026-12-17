import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { InvFilter, InvLocale, InvSortDir, InvSortKey, InvVm, ProxmoxInventoryResponse } from '@prox4u/shared';
import { DEFAULT_INV_FILTER, INV_COLUMNS, filterInvRows, fmtSize, invSummary, invToFormat, sortInvRows } from '@prox4u/shared';
import { fetchProxmoxInventory } from '../../../core/api/apiClient';
import { Button } from '../../../components/ui/button';
import { Card, CardContent } from '../../../components/ui/card';
import { Input } from '../../../components/ui/input';
import { Skeleton } from '../../../components/ui/skeleton';
import { VersionBadge } from '../../../components/ui/version-badge';
import { Download, RefreshCw, Search } from 'lucide-react';
import { ProxmoxInventoryTable } from '../components/proxmox-inventory-table';
import { datedFilename, downloadText } from '../../../lib/download';

type ExportFmt = 'txt' | 'csv' | 'json';

/**
 * Déclenche le téléchargement d'une chaîne au format donné.
 * S5.5 : migré vers lib/download.ts (socle S5) — corrige E1 (revoke
 * différé, téléchargement fiable Firefox/Safari) et E9 (nom daté, pas
 * d'écrasements). Les autres modules migrent via leurs pistes (INV-A).
 * `base` : nom de base du fichier — `-complet` pour la portée « tout l'inventaire »
 * (INV-A E10 lot 2).
 */
function download(content: string, fmt: ExportFmt, base = 'proxmox-inventory') {
  const mime = fmt === 'json' ? 'application/json' : fmt === 'csv' ? 'text/csv' : 'text/plain';
  downloadText(content, datedFilename(base, fmt), `${mime};charset=utf-8`);
}

/**
 * Inventaire Proxmox consolidé — une machine par ligne (QEMU + LXC), multi-endpoints.
 * Données servies par GET /api/proxmox-inventory (cache serveur 5 min). Recherche
 * globale + filtres par colonne + tri ; export TXT/CSV/JSON de la VUE FILTRÉE.
 */
export function ProxmoxInventoryPage() {
  const { t, i18n } = useTranslation();
  const [data, setData] = useState<ProxmoxInventoryResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<InvFilter>(DEFAULT_INV_FILTER);
  const [sort, setSort] = useState<{ key: InvSortKey; dir: InvSortDir }>({ key: 'vmid', dir: 'asc' });
  const [fmt, setFmt] = useState<ExportFmt>('csv');
  /** Portée de l'export (INV-A E10 lot 2) : vue filtrée (défaut) ou tout l'inventaire. */
  const [scope, setScope] = useState<'view' | 'all'>('view');

  const load = useCallback(async (refresh = false) => {
    setLoading(true);
    setError(null);
    try {
      // refresh=true → ?refresh=1 : recompute serveur forcé (INV-B F2, throttle 30 s).
      setData(await fetchProxmoxInventory(refresh));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  // Toutes les VMs, tous endpoints confondus (une ligne par machine).
  const allVms = useMemo<InvVm[]>(
    () => (data?.endpoints ?? []).flatMap((ep) => ep.vms),
    [data],
  );

  // Vue filtrée + triée (fonctions pures shared — exportées telles quelles).
  const filterWithSearch = useMemo<InvFilter>(
    () => ({ ...filter, search }),
    [filter, search],
  );
  const rows = useMemo<InvVm[]>(
    () => sortInvRows(filterInvRows(allVms, filterWithSearch), sort.key, sort.dir),
    [allVms, filterWithSearch, sort],
  );

  // Endpoint id → nom : la colonne « Host » des exports affiche le NOM (INV-A E4).
  const endpointNames = useMemo(() => {
    const m: Record<string, string> = {};
    for (const ep of data?.endpoints ?? []) m[ep.endpointId] = ep.endpointName;
    return m;
  }, [data]);

  // Locale + libellés i18n des exports CSV (INV-A E7) : fr = « ; » + virgule décimale,
  // en = « , » + point ; les en-têtes viennent de t() (repli : libellés inline shared).
  const locale: InvLocale = i18n.language.startsWith('en') ? 'en' : 'fr';
  const exportLabels = useMemo(() => {
    const m: Record<string, string> = {};
    for (const c of INV_COLUMNS) m[c.labelKey] = t(c.labelKey);
    return m;
  }, [t]);

  // VMs exportées selon la portée : vue filtrée (défaut) ou tout l'inventaire trié.
  const exportVms = useMemo<InvVm[]>(
    () => (scope === 'all' ? sortInvRows(allVms, sort.key, sort.dir) : rows),
    [scope, allVms, rows, sort.key, sort.dir],
  );

  // Âge RÉEL des données (INV-B F3) : le plus ANCIEN `computedAt` (la donnée la moins
  // fraîche) — `generatedAt` (heure de la réponse) était trompeur avec le cache
  // stale-while-revalidate. Repli `generatedAt` si aucun `computedAt` (compat D6).
  const dataAt = useMemo(() => {
    const ats = (data?.endpoints ?? []).map((ep) => ep.computedAt).filter((x): x is number => x != null);
    return ats.length ? Math.min(...ats) : data?.generatedAt;
  }, [data]);

  const summary = useMemo(() => invSummary(allVms), [allVms]);
  const shown = rows.length;

  const cards: Array<[string, string]> = [
    [t('pxinv.summary.total'), String(summary.total)],
    [t('pxinv.summary.shown'), String(shown)],
    [t('pxinv.summary.running'), String(summary.running)],
    [t('pxinv.summary.stopped'), String(summary.stopped)],
    [t('pxinv.summary.ramAlloc'), fmtSize(summary.ramAllocMb)],
    [t('pxinv.summary.ramUsed'), fmtSize(summary.ramUsedMb)],
    [t('pxinv.summary.cores'), String(Math.round(summary.cpuCores))],
    [t('pxinv.summary.cpuAvg'), summary.cpuPctAvg.toFixed(1)],
    [t('pxinv.summary.agentOk'), `${summary.agentOk}/${summary.total}`],
  ];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-lg font-semibold tracking-tight">
            {t('pxinv.title')}
            <VersionBadge pluginId="proxmox-inventory" />
          </h1>
          <p className="mt-1 max-w-3xl text-xs leading-relaxed text-muted-foreground">{t('pxinv.hint')}</p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="md" onClick={() => void load(true)} disabled={loading}>
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            {t('pxinv.refresh')}
          </Button>
          <select
            value={fmt}
            onChange={(e) => setFmt(e.target.value as ExportFmt)}
            className="h-8 rounded-lg border bg-background px-2 text-xs"
            aria-label={t('pxinv.export')}
          >
            <option value="csv">{t('pxinv.export.csv')}</option>
            <option value="txt">{t('pxinv.export.txt')}</option>
            <option value="json">{t('pxinv.export.json')}</option>
          </select>
          <select
            value={scope}
            onChange={(e) => setScope(e.target.value as 'view' | 'all')}
            className="h-8 rounded-lg border bg-background px-2 text-xs"
            aria-label={t('pxinv.export.scope')}
          >
            <option value="view">{t('pxinv.export.scope.view')}</option>
            <option value="all">{t('pxinv.export.scope.all')}</option>
          </select>
          <Button
            variant="default"
            size="md"
            onClick={() => download(invToFormat(fmt, exportVms, {
              endpointNames,
              locale,
              labels: exportLabels,
              generatedAt: data?.generatedAt,
              filters: scope === 'view' ? filterWithSearch : undefined,
              scope: { shown: exportVms.length, total: allVms.length },
              sort,
            }), fmt, scope === 'all' ? 'proxmox-inventory-complet' : 'proxmox-inventory')}
            disabled={exportVms.length === 0}
          >
            <Download className="h-3.5 w-3.5" />
            {t('pxinv.export')}
          </Button>
        </div>
      </div>

      <div className="relative">
        <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={t('pxinv.search')}
          className="pl-9"
        />
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5 xl:grid-cols-9">
        {cards.map(([label, value]) => (
          <Card key={label}>
            <CardContent className="pt-4">
              <div className="text-xs text-muted-foreground">{label}</div>
              <div className="mt-0.5 text-lg font-semibold tabular-nums">{value}</div>
            </CardContent>
          </Card>
        ))}
      </div>

      {error && (
        <div className="rounded-xl border border-crit/40 bg-crit/10 p-3 text-sm text-crit">
          {t('pxinv.error', { msg: error })}
        </div>
      )}

      {/* Bandeaux endpoint (INV-B F4) : un endpoint en erreur ne disparaît plus en
          silence — son état est affiché (la dernière valeur connue est servie si elle
          existe). Le `stale` SEUL est un état transitoire normal du
          stale-while-revalidate (recompute en cours) — pas de bandeau pour ça. */}
      {data?.endpoints.some((ep) => ep.error) && (
        <div className="space-y-1">
          {data.endpoints.filter((ep) => ep.error).map((ep) => (
            <div key={ep.endpointId} className="rounded-xl border border-warn/40 bg-warn/10 p-3 text-sm text-warn">
              {t('pxinv.endpointError', { name: ep.endpointName, error: ep.error })}
              {ep.vms.length > 0 ? ` ${t('pxinv.endpointErrorStale')}` : ''}
            </div>
          ))}
        </div>
      )}

      {loading && !data ? (
        <div className="space-y-2 rounded-xl border p-4">
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-full" />
          <div className="pt-2 text-xs text-muted-foreground">{t('pxinv.loading')}</div>
        </div>
      ) : (
        <div className="rounded-xl border bg-card">
          <ProxmoxInventoryTable
            vms={rows}
            optionVms={allVms}
            filter={filter}
            onFilterChange={setFilter}
            sortKey={sort.key}
            sortDir={sort.dir}
            onSortChange={(key, dir) => setSort({ key, dir })}
          />
        </div>
      )}

      {data && dataAt != null && (
        <p className="text-xs text-muted-foreground">
          {t('pxinv.dataFrom', { at: new Date(dataAt).toLocaleString() })}
          {' · '}
          {t('pxinv.shown', { shown, total: allVms.length })}
        </p>
      )}
    </div>
  );
}
