import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArchiveRestore, ListTree, Plus, Save, Trash2 } from 'lucide-react';
import { Button } from '../ui/button';
import { CollapsibleSection } from '../ui/collapsible-section';
import { Input, Select } from '../ui/input';
import { Badge } from '../ui/badge';
import { fetchInfluxTables } from '../../core/api/apiClient';
import type { BackupKeepPolicy, BackupPolicyEntry } from '@prox4u/shared';
import { influxBackupApi, type InfluxBackupConfig, type InfluxBackupState } from '../../plugins/influxdb_v2/lib/influx-backup-api';

interface Props {
  onDone: () => void;
}

/**
 * Onglet Administration « Sauvegardes InfluxDB » (chantier 31 lot 4a ;
 * INF-E plan 54 : + vérification/copie globales et POLITIQUE PAR BASE).
 *
 * - Configuration GLOBALE : activé/désactivé, intervalle (heures, défaut 24),
 *   conservation par (instance, base) — la purge ne supprime QUE des
 *   sauvegardes automatiques (jamais les manuelles) ; INF-E :
 *   `verifyAfterBackup` (D4 — vérification SHA-256+lignes après chaque succès)
 *   et `copyDir` (D5 — copie externe JAMAIS bloquante) ;
 * - POLITIQUE par base (D2 — data/influx-backup-policy.json) : une base listée
 *   suit SA planification (daily/weekly, heure locale serveur) et SA rétention
 *   (count/days — le plus strict purge) avec sous-ensemble de tables (D12) ;
 *   exclue de l'intervalle global (pas de double sauvegarde) ;
 * - Périmètre couvert : instance globale + chaque shard × bases raw/agg/rrd
 *   (shardClientsWithIds) ;
 * - État du planificateur : dernier cycle, prochain cycle, détail du dernier
 *   run (fichiers / erreurs / purges) ;
 * - PUT → reschedule immédiat + trace audit admin (pattern health-backup).
 */

/** Édition d'une entrée de politique (champs texte pour keep — vides = repli global). */
interface PolicyDraft {
  db: string;
  schedule: 'daily' | 'weekly' | 'cron'; // 68 W1 — cron ajouté
  time: string; // 'HH:MM' (heure locale serveur — D13 ; placeholder si cron)
  cron: string; // 68 W1 — expression 5 champs (si schedule=cron)
  weekday: number; // 1-7 ISO (1 = lundi) — requis si weekly
  keepCount: string; // '' = repli keepPerDb global
  keepDays: string; // '' = pas de limite par âge
  tables: string[]; // sélection (vide = toutes — D12)
  /** 68 W2 — plages PAR table (datetime-local ; vide = non borné). */
  ranges: Record<string, { from: string; to: string }>;
  /** 69 W2 — instances ciblées (ids shards ; vide = TOUTES les instances). */
  endpoints: string[];
  enabled: boolean;
}

function entryToDraft(e: BackupPolicyEntry): PolicyDraft {
  return {
    db: e.db,
    schedule: e.schedule,
    cron: e.cron ?? '',
    time: e.time,
    weekday: e.weekday ?? 1,
    keepCount: e.keep?.count != null ? String(e.keep.count) : '',
    keepDays: e.keep?.days != null ? String(e.keep.days) : '',
    tables: e.tables ? [...e.tables] : [],
    ranges: rangesToDraft(e.ranges),
    endpoints: e.endpoints ? [...e.endpoints] : [], // 69 W2
    enabled: e.enabled !== false,
  };
}

function draftToEntry(d: PolicyDraft): BackupPolicyEntry {
  const keep: BackupKeepPolicy = {};
  const count = Number.parseInt(d.keepCount, 10);
  const days = Number.parseInt(d.keepDays, 10);
  if (Number.isFinite(count) && count > 0) keep.count = count;
  if (Number.isFinite(days) && days > 0) keep.days = days;
  return {
    db: d.db.trim(),
    schedule: d.schedule,
    time: d.time,
    ...(d.schedule === 'cron' ? { cron: d.cron.trim() } : {}), // 68 W1
    ...(d.schedule === 'weekly' ? { weekday: d.weekday } : {}),
    ...(Object.keys(keep).length > 0 ? { keep } : {}),
    ...(d.tables.length > 0 ? { tables: [...d.tables] } : {}),
    ...(rangesToEntry(d.ranges) ? { ranges: rangesToEntry(d.ranges) } : {}), // 68 W2
    ...(d.endpoints.length > 0 ? { endpoints: [...d.endpoints] } : {}), // 69 W2
    enabled: d.enabled,
  };
}

const emptyDraft = (): PolicyDraft => ({ db: '', schedule: 'daily', time: '02:00', cron: '', weekday: 1, keepCount: '', keepDays: '', tables: [], ranges: {}, endpoints: [], enabled: true });

/** 68 W2 — datetime-local ⇄ epoch s (null = non borné). */
const isoLocal = (ms: number | null | undefined): string => {
  if (ms == null) return '';
  const d = new Date(ms * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};
const epochOf = (v: string): number | null => (v === '' ? null : Math.floor(new Date(v).getTime() / 1000));
const rangesToDraft = (r?: Record<string, { from: number | null; to: number | null }>): Record<string, { from: string; to: string }> => {
  const out: Record<string, { from: string; to: string }> = {};
  for (const [k, v] of Object.entries(r ?? {})) out[k] = { from: isoLocal(v.from), to: isoLocal(v.to) };
  return out;
};
const rangesToEntry = (r: Record<string, { from: string; to: string }>): Record<string, { from: number | null; to: number | null }> | undefined => {
  const out: Record<string, { from: number | null; to: number | null }> = {};
  for (const [k, v] of Object.entries(r)) {
    const f = epochOf(v.from);
    const t = epochOf(v.to);
    if (f === null && t === null) continue;
    out[k] = { from: f, to: t };
  }
  return Object.keys(out).length > 0 ? out : undefined;
};

export function InfluxBackup({ onDone }: Props) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<InfluxBackupConfig | null>(null);
  const [state, setState] = useState<InfluxBackupState | null>(null);
  const [file, setFile] = useState<string>('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  // INF-E (D2) — politique par base.
  const [policyDrafts, setPolicyDrafts] = useState<PolicyDraft[] | null>(null);
  const [policyBusy, setPolicyBusy] = useState(false);
  const [policyError, setPolicyError] = useState<string | null>(null);
  const [policySaved, setPolicySaved] = useState(false);
  /** Index des entrées dont la liste de tables est dépliée (chargée à la demande). */
  const [tablesOpen, setTablesOpen] = useState<Set<number>>(new Set());
  /** 69 W2 — ids des instances (shards) pour le sélecteur d'entrée. */
  const [shardIds, setShardIds] = useState<string[]>([]);
  const [tablesMap, setTablesMap] = useState<Record<number, string[]>>({});

  const apply = useCallback((res: { config: InfluxBackupConfig; state: InfluxBackupState | null; file: string }) => {
    setDraft(res.config);
    setState(res.state);
    setFile(res.file);
  }, []);

  const load = useCallback(async () => {
    try {
      apply(await influxBackupApi.get());
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
    try {
      const res = await influxBackupApi.getPolicy();
      setPolicyDrafts(res.entries.map(entryToDraft));
      setPolicyError(null);
    } catch (e) {
      setPolicyError((e as Error).message);
    }
    // 69 W2 — instances disponibles (non bloquant : sélecteur vide si absent).
    try {
      setShardIds(await influxBackupApi.getShardEndpointIds());
    } catch {
      setShardIds([]);
    }
  }, [apply]);

  useEffect(() => {
    void load();
  }, [load]);

  function setField<K extends keyof InfluxBackupConfig>(field: K, val: InfluxBackupConfig[K]) {
    setSaved(false);
    setDraft((d) => (d ? { ...d, [field]: val } : d));
  }

  async function save() {
    if (!draft) return;
    setBusy(true);
    setError(null);
    try {
      apply(await influxBackupApi.update(draft));
      setSaved(true);
      onDone();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  // ---------- Politique par base (INF-E D2/D12) ----------

  function setPolicyField(idx: number, patch: Partial<PolicyDraft>) {
    setPolicySaved(false);
    setPolicyDrafts((ds) => (ds ? ds.map((d, i) => (i === idx ? { ...d, ...patch } : d)) : ds));
  }

  /** 68 W2 — mutation d'une borne d'une plage par table. */
  function setPolicyRange(idx: number, table: string, side: 'from' | 'to', v: string) {
    setPolicySaved(false);
    setPolicyDrafts((ds) =>
      ds &&
      ds.map((d, i) => {
        if (i !== idx) return d;
        const cur = d.ranges[table] ?? { from: '', to: '' };
        return { ...d, ranges: { ...d.ranges, [table]: { ...cur, [side]: v } } };
      }),
    );
  }

  function addPolicyEntry() {
    setPolicySaved(false);
    setPolicyDrafts((ds) => [...(ds ?? []), emptyDraft()]);
  }

  function removePolicyEntry(idx: number) {
    setPolicySaved(false);
    setPolicyDrafts((ds) => (ds ? ds.filter((_, i) => i !== idx) : ds));
    setTablesOpen((s) => {
      const next = new Set<number>();
      for (const i of s) if (i < idx) next.add(i);
      return next;
    });
  }

  /** Déplie/replie la sélection de tables — charge la liste à la demande (D12). */
  async function toggleTables(idx: number) {
    const opening = !tablesOpen.has(idx);
    setTablesOpen((s) => {
      const next = new Set(s);
      if (opening) next.add(idx);
      else next.delete(idx);
      return next;
    });
    if (opening && tablesMap[idx] == null) {
      const db = policyDrafts?.[idx]?.db.trim();
      if (!db) return; // base vide → pas de liste (la validation serveur rattrapera)
      try {
        const res = await fetchInfluxTables(db);
        setTablesMap((m) => ({ ...m, [idx]: res.tables }));
      } catch {
        setTablesMap((m) => ({ ...m, [idx]: [] })); // InfluxDB indispo → cases vides
      }
    }
  }

  function toggleTable(idx: number, table: string, on: boolean) {
    setPolicySaved(false);
    setPolicyDrafts((ds) =>
      ds
        ? ds.map((d, i) =>
            i === idx ? { ...d, tables: on ? [...d.tables, table] : d.tables.filter((x) => x !== table) } : d,
          )
        : ds,
    );
  }

  /** 69 W2 — bascule d'une instance ciblée par entrée. */
  function toggleEndpoint(idx: number, id: string, on: boolean) {
    setPolicySaved(false);
    setPolicyDrafts((ds) =>
      ds
        ? ds.map((d, i) =>
            i === idx ? { ...d, endpoints: on ? [...d.endpoints, id] : d.endpoints.filter((x) => x !== id) } : d,
          )
        : ds,
    );
  }

  async function savePolicy() {
    if (!policyDrafts) return;
    setPolicyBusy(true);
    setPolicyError(null);
    try {
      // Validation serveur (normalizeBackupPolicy : cron → V2, db DOUBLE,
      // weekday si weekly…) — le client n'envoie que des formes lisibles.
      const entries = policyDrafts.filter((d) => d.db.trim() !== '').map(draftToEntry);
      const res = await influxBackupApi.updatePolicy(entries);
      setPolicyDrafts(res.entries.map(entryToDraft));
      setPolicySaved(true);
    } catch (e) {
      setPolicyError((e as Error).message);
    } finally {
      setPolicyBusy(false);
    }
  }

  const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : '—');
  const fmtNext = (ms: number | null) => (ms ? new Date(ms).toLocaleString() : '—');

  return (
    <div className="flex max-w-4xl flex-col gap-4">
      {error && (
        <p role="alert" className="rounded-lg border border-crit/30 bg-crit/10 px-3 py-2 text-xs text-crit">
          {t('influxBackup.error', { msg: error })}
        </p>
      )}
      {saved && (
        <p role="status" className="rounded-lg border border-ok/30 bg-ok/10 px-3 py-2 text-xs text-ok">{t('influxBackup.saved')}</p>
      )}

      <CollapsibleSection
        title={
          <span className="flex items-center gap-2">
            <ArchiveRestore className="h-4 w-4 text-muted-foreground" aria-hidden />
            {t('influxBackup.title')}
          </span>
        }
        defaultOpen
      >
        <div className="space-y-4 p-4">
          <p className="text-xs text-muted-foreground">{t('influxBackup.hint')}</p>

          {/* État du planificateur */}
          {state && (
            <section className="space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone={state.running ? 'warn' : state.enabled ? 'ok' : 'default'}>
                  {state.running ? t('influxBackup.state.running') : state.enabled ? t('influxBackup.state.enabled') : t('influxBackup.state.disabled')}
                </Badge>
                <span className="text-xs text-muted-foreground">
                  {t('influxBackup.state.lastRun')} : {fmt(state.lastRunAt)}
                </span>
                <span className="text-xs text-muted-foreground">
                  {t('influxBackup.state.nextRun')} : {state.enabled ? fmtNext(state.nextRunAt) : '—'}
                </span>
              </div>
              {state.lastResult && (
                <p className="text-xs text-muted-foreground">
                  {t('influxBackup.state.lastResult', {
                    files: state.lastResult.files,
                    pruned: state.lastResult.pruned,
                    errors: state.lastResult.errors.length,
                  })}
                </p>
              )}
              {state.lastResult && state.lastResult.errors.length > 0 && (
                <ul className="list-inside list-disc text-xs text-crit">
                  {state.lastResult.errors.map((e, i) => (
                    <li key={i}>{e}</li>
                  ))}
                </ul>
              )}
            </section>
          )}

          {/* Configuration globale */}
          {draft && (
            <section className="space-y-3">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="space-y-1">
                  <label className="text-xs font-medium">{t('influxBackup.enabled')}</label>
                  <Select value={draft.enabled ? 'on' : 'off'} onChange={(e) => setField('enabled', e.target.value === 'on')}>
                    <option value="on">{t('influxBackup.enabledOn')}</option>
                    <option value="off">{t('influxBackup.enabledOff')}</option>
                  </Select>
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-medium">{t('influxBackup.intervalHours')}</label>
                  <Input
                    type="number"
                    min={1}
                    max={720}
                    value={draft.intervalHours}
                    onChange={(e) => setField('intervalHours', Number.parseInt(e.target.value, 10) || 0)}
                  />
                  <p className="text-[11px] text-muted-foreground">{t('influxBackup.intervalHint')}</p>
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-medium">{t('influxBackup.keepPerDb')}</label>
                  <Input
                    type="number"
                    min={1}
                    max={365}
                    value={draft.keepPerDb}
                    onChange={(e) => setField('keepPerDb', Number.parseInt(e.target.value, 10) || 0)}
                  />
                  <p className="text-[11px] text-muted-foreground">{t('influxBackup.keepHint')}</p>
                </div>
              </div>

              {/* INF-E (D4) — vérification après chaque succès */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label className="text-xs font-medium">{t('influxBackup.verifyAfterBackup')}</label>
                  <Select
                    value={draft.verifyAfterBackup === true ? 'on' : 'off'}
                    onChange={(e) => setField('verifyAfterBackup', e.target.value === 'on')}
                  >
                    <option value="on">{t('influxBackup.enabledOn')}</option>
                    <option value="off">{t('influxBackup.enabledOff')}</option>
                  </Select>
                  <p className="text-[11px] text-muted-foreground">{t('influxBackup.verifyAfterHint')}</p>
                </div>
                {/* INF-E (D5) — copie externe (jamais bloquante) */}
                <div className="space-y-1">
                  <label className="text-xs font-medium">{t('influxBackup.copyDir')}</label>
                  <Input
                    type="text"
                    value={draft.copyDir ?? ''}
                    placeholder="/mnt/influx-backups"
                    onChange={(e) => setField('copyDir', e.target.value.trim() === '' ? undefined : e.target.value.trim())}
                  />
                  <p className="text-[11px] text-muted-foreground">{t('influxBackup.copyDirHint')}</p>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <Button variant="outline" size="md" onClick={() => void save()} disabled={busy} title={t('influxBackup.save')}>
                  <Save className="h-3.5 w-3.5" /> {busy ? '…' : t('influxBackup.save')}
                </Button>
                {file && <span className="truncate text-[11px] text-muted-foreground" title={file}>{file}</span>}
              </div>
              <p className="text-[11px] text-muted-foreground">{t('influxBackup.scope')}</p>
              {/* INF-E (D3b/Q5) — la rétention suit AUSSI les manuelles (littéral spec). */}
              <p className="text-[11px] text-muted-foreground">{t('influxBackup.retentionScope')}</p>
            </section>
          )}
        </div>
      </CollapsibleSection>

      {/* INF-E (D2) — politique de sauvegarde PAR BASE */}
      <CollapsibleSection
        title={
          <span className="flex items-center gap-2">
            <ListTree className="h-4 w-4 text-muted-foreground" aria-hidden />
            {t('influxBackup.policy.title')}
          </span>
        }
      >
        <div className="space-y-3 p-4">
          <p className="text-xs text-muted-foreground">{t('influxBackup.policy.hint')}</p>
          {policyError && (
            <p role="alert" className="rounded-lg border border-crit/30 bg-crit/10 px-3 py-2 text-xs text-crit">
              {policyError}
            </p>
          )}
          {policySaved && (
            <p role="status" className="rounded-lg border border-ok/30 bg-ok/10 px-3 py-2 text-xs text-ok">
              {t('influxBackup.policy.saved')}
            </p>
          )}

          {policyDrafts == null ? (
            <p className="text-xs text-muted-foreground">{t('influxdb.backups.loading')}</p>
          ) : (
            <>
              {policyDrafts.map((d, idx) => (
                <div key={idx} className="space-y-2 rounded-lg border p-3">
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-6">
                    <div className="space-y-1">
                      <label className="text-[11px] font-medium">{t('influxBackup.policy.db')}</label>
                      <Input type="text" value={d.db} onChange={(e) => setPolicyField(idx, { db: e.target.value })} />
                    </div>
                    <div className="space-y-1">
                      <label className="text-[11px] font-medium">{t('influxBackup.policy.schedule')}</label>
                      <Select
                        value={d.schedule}
                        onChange={(e) =>
                          setPolicyField(idx, {
                            schedule: e.target.value === 'weekly' ? 'weekly' : e.target.value === 'cron' ? 'cron' : 'daily',
                          })
                        }
                      >
                        <option value="daily">{t('influxBackup.policy.daily')}</option>
                        <option value="weekly">{t('influxBackup.policy.weekly')}</option>
                        <option value="cron">{t('influxBackup.policy.cron')}</option>
                      </Select>
                    </div>
                    {d.schedule === 'weekly' && (
                      <div className="space-y-1">
                        <label className="text-[11px] font-medium">{t('influxBackup.policy.weekday')}</label>
                        <Select value={String(d.weekday)} onChange={(e) => setPolicyField(idx, { weekday: Number.parseInt(e.target.value, 10) })}>
                          {[1, 2, 3, 4, 5, 6, 7].map((w) => (
                            <option key={w} value={w}>
                              {t(`influxdb.weekday.${w}`)}
                            </option>
                          ))}
                        </Select>
                      </div>
                    )}
                    {d.schedule === 'cron' ? (
                      // 68 W1 — l'expression cron porte l'horaire (pas time/weekday).
                      <div className="space-y-1">
                        <label className="text-[11px] font-medium">{t('influxBackup.policy.cronExpr')}</label>
                        <Input type="text" value={d.cron} onChange={(e) => setPolicyField(idx, { cron: e.target.value })} placeholder="30 4 * * *" />
                      </div>
                    ) : (
                      <div className="space-y-1">
                        <label className="text-[11px] font-medium">{t('influxBackup.policy.time')}</label>
                        <Input type="time" value={d.time} onChange={(e) => setPolicyField(idx, { time: e.target.value || '02:00' })} />
                      </div>
                    )}
                    <div className="space-y-1">
                      <label className="text-[11px] font-medium">{t('influxBackup.policy.keepCount')}</label>
                      <Input
                        type="number"
                        min={1}
                        max={365}
                        value={d.keepCount}
                        onChange={(e) => setPolicyField(idx, { keepCount: e.target.value })}
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="text-[11px] font-medium">{t('influxBackup.policy.keepDays')}</label>
                      <Input
                        type="number"
                        min={1}
                        max={3650}
                        value={d.keepDays}
                        onChange={(e) => setPolicyField(idx, { keepDays: e.target.value })}
                      />
                    </div>
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    {t('influxBackup.policy.keepHint', { keep: draft?.keepPerDb ?? 7 })}
                  </p>

                  {/* D12 — sous-ensemble de tables (cases cochées, chargées à la demande). */}
                  <div className="space-y-1">
                    <Button variant="ghost" size="sm" onClick={() => void toggleTables(idx)}>
                      <ListTree className="h-3.5 w-3.5" aria-hidden />
                      {t('influxBackup.policy.tables')}
                      {d.tables.length > 0 && <Badge tone="default">{d.tables.length}</Badge>}
                    </Button>
                    {tablesOpen.has(idx) && (
                      <div className="max-h-40 space-y-1 overflow-y-auto rounded-lg border p-2">
                        {(tablesMap[idx] ?? []).length === 0 ? (
                          <p className="text-[11px] text-muted-foreground">—</p>
                        ) : (
                          (tablesMap[idx] ?? []).map((table) => (
                            <label key={table} className="flex items-center gap-2 text-[11px]">
                              <input
                                type="checkbox"
                                checked={d.tables.includes(table)}
                                onChange={(e) => toggleTable(idx, table, e.target.checked)}
                              />
                              {table}
                            </label>
                          ))
                        )}
                      </div>
                    )}
                  </div>

                  {/* 69 W2 — instances ciblées (vide = TOUTES les instances). */}
                  <details className="rounded-lg border p-2">
                    <summary className="cursor-pointer text-[11px] font-medium text-muted-foreground">
                      {t('influxBackup.policy.endpointsTitle')}
                      {d.endpoints.length > 0 && <Badge tone="default">{d.endpoints.length}</Badge>}
                    </summary>
                    <p className="mt-1 text-[11px] text-muted-foreground">{t('influxBackup.policy.endpointsHint')}</p>
                    {shardIds.length === 0 ? (
                      <p className="mt-1 text-[11px] text-muted-foreground">— {t('influxBackup.policy.endpointsNone')}</p>
                    ) : (
                      <div className="mt-2 space-y-1">
                        {shardIds.map((id) => (
                          <label key={id} className="flex items-center gap-2 text-[11px]">
                            <input
                              type="checkbox"
                              checked={d.endpoints.includes(id)}
                              onChange={(e) => toggleEndpoint(idx, id, e.target.checked)}
                            />
                            {id}
                          </label>
                        ))}
                      </div>
                    )}
                  </details>

                  {/* 68 W2 — plages PAR table (vide = plage complète). */}
                  <details className="rounded-lg border p-2">
                    <summary className="cursor-pointer text-[11px] font-medium text-muted-foreground">
                      {t('influxBackup.policy.rangesTitle')}
                      {Object.values(d.ranges).filter((r) => r.from !== '' || r.to !== '').length > 0 && (
                        <Badge tone="default">
                          {Object.values(d.ranges).filter((r) => r.from !== '' || r.to !== '').length}
                        </Badge>
                      )}
                    </summary>
                    <p className="mt-1 text-[11px] text-muted-foreground">{t('influxBackup.policy.rangesHint')}</p>
                    {d.tables.length === 0 ? (
                      <p className="mt-1 text-[11px] text-muted-foreground">— {t('influxBackup.policy.rangesNeedTables')}</p>
                    ) : (
                      <div className="mt-2 space-y-1">
                        {d.tables.map((table) => {
                          const r = d.ranges[table] ?? { from: '', to: '' };
                          return (
                            <div key={table} className="grid grid-cols-[7rem_1fr_1fr] items-center gap-1">
                              <span className="truncate font-mono text-[11px]" title={table}>{table}</span>
                              <Input type="datetime-local" value={r.from} onChange={(e) => setPolicyRange(idx, table, 'from', e.target.value)} />
                              <Input type="datetime-local" value={r.to} onChange={(e) => setPolicyRange(idx, table, 'to', e.target.value)} />
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </details>

                  <div className="flex items-center justify-between gap-2">
                    <label className="flex items-center gap-2 text-[11px]">
                      <input type="checkbox" checked={d.enabled} onChange={(e) => setPolicyField(idx, { enabled: e.target.checked })} />
                      {t('influxBackup.policy.enabled')}
                    </label>
                    <Button variant="ghost" size="sm" onClick={() => removePolicyEntry(idx)} title={t('influxBackup.policy.remove')}>
                      <Trash2 className="h-3.5 w-3.5" aria-hidden /> {t('influxBackup.policy.remove')}
                    </Button>
                  </div>
                </div>
              ))}

              <div className="flex items-center gap-2">
                <Button variant="outline" size="md" onClick={addPolicyEntry}>
                  <Plus className="h-3.5 w-3.5" /> {t('influxBackup.policy.add')}
                </Button>
                <Button variant="outline" size="md" onClick={() => void savePolicy()} disabled={policyBusy} title={t('influxBackup.policy.save')}>
                  <Save className="h-3.5 w-3.5" /> {policyBusy ? '…' : t('influxBackup.policy.save')}
                </Button>
              </div>
            </>
          )}
        </div>
      </CollapsibleSection>
    </div>
  );
}