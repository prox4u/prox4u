import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import {
  buildCsv,
  METRIC_IDS,
  metricUnit,
  vmLink,
  type AlarmLiveRule,
  type AlarmRule,
  type AlarmStats,
  type MetricId,
} from '@prox4u/shared';
import { useEChart } from '../../../hooks/use-echart';
import { chartTheme } from '../../../lib/chart-theme';
import { useTheme } from '../../../store/theme';
import type { EChartsOption } from 'echarts';
import { useAlarmsLive } from '../../../core/data/alarms-live';
import { useDashboard } from '../../../core/data/dashboard';
import { useAuth } from '../../../store/auth';
import { Button } from '../../../components/ui/button';
import { Card, CardContent } from '../../../components/ui/card';
import { Dialog } from '../../../components/ui/dialog';
import { Input, Select } from '../../../components/ui/input';
import { Skeleton } from '../../../components/ui/skeleton';
import { SortableHead, toggleSort, type SortState } from '../../../components/ui/sortable-head';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../../components/ui/table';
import { datedFilename, downloadText } from '../../../lib/download';
import { alarmsApi, createRuleMaintenance, type AlarmList, type AlarmRuleHistoryEvent, type DeleteOutcome, type ProvisionOutcome } from '../lib/nsca-api';
import { useVisibilityInterval } from '../lib/use-visibility-interval';
import {
  CalendarClock,
  Check,
  ChevronLeft,
  ChevronRight,
  Columns3,
  Copy,
  Download,
  Eye,
  Link2,
  Pencil,
  Plus,
  RefreshCw,
  RotateCw,
  Search,
  Send,
  Trash2,
  Undo2,
  Upload,
  X,
} from 'lucide-react';

type T = (k: string, o?: Record<string, unknown>) => string;

function fmtDateTime(t: number | null): string {
  if (t == null) return '—';
  return new Date(t).toLocaleString(undefined, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

/** Âge relatif (« il y a N min / h / j ») — ALM-D (même pattern que DRF-B). */
function fmtAgoOf(tms: number | null, t: T): string {
  if (tms == null) return '—';
  const min = Math.max(0, Math.round((Date.now() - tms) / 60_000));
  if (min < 60) return t('alarm.ago.min', { n: min });
  const h = Math.round(min / 60);
  if (h < 48) return t('alarm.ago.hours', { n: h });
  return t('alarm.ago.days', { n: Math.round(h / 24) });
}

function targetLabel(r: AlarmRule): string {
  return r.target.kind === 'vm' ? `${r.target.label} (#${r.target.vmid})` : r.target.label;
}

// --- Colonnes masquables (ALM-D — pattern INV-F1.1 : localStorage + résolution pure) ---

/** Clés des colonnes écran (ordre d'affichage). `name` jamais masquable. */
export const ALARM_COLUMNS = [
  { key: 'name', labelKey: 'alarm.col.name' },
  { key: 'target', labelKey: 'alarm.col.target' },
  { key: 'cluster', labelKey: 'alarm.col.cluster' },
  { key: 'metric', labelKey: 'alarm.col.metric' },
  { key: 'value', labelKey: 'alarm.col.value' },
  { key: 'threshold', labelKey: 'alarm.col.threshold' },
  // ALM-E (plan 47, D4) — palier WARNING des règles DEUX NIVEAUX (badge
  // « warn → crit »). Masquable comme les autres colonnes (G1) ; hors défaut.
  { key: 'warn', labelKey: 'alarm.col.warn' },
  { key: 'alarm', labelKey: 'alarm.col.alarm' },
  { key: 'since', labelKey: 'alarm.col.since' },
  { key: 'send', labelKey: 'alarm.col.send' },
  { key: 'lastAlarm', labelKey: 'alarm.col.lastAlarm' },
  { key: 'poller', labelKey: 'alarm.col.poller' },
  { key: 'host', labelKey: 'alarm.col.host' },
  { key: 'service', labelKey: 'alarm.col.service' },
  { key: 'prov', labelKey: 'alarm.col.provision' },
  { key: 'active', labelKey: 'alarm.col.state' },
] as const;

type AlarmColumnKey = (typeof ALARM_COLUMNS)[number]['key'];

/** Défaut visiteur neuf : tableau lisible — le reste accessible via « Colonnes ». */
export const ALARM_DEFAULT_COLUMNS: AlarmColumnKey[] = ['name', 'target', 'metric', 'value', 'alarm', 'since', 'send', 'poller', 'prov', 'active'];

const ALARM_COLUMNS_KEY = 'prox4u.alarms.columns';

/**
 * Résolution PURE du choix de colonnes à partir du brut localStorage (testable
 * sans DOM) : absence / JSON invalide / liste vide → défaut ; liste persistée
 * → validée contre les clés connues (les inconnues sont ignorées), `name`
 * garanti (identité de ligne — jamais masquable).
 */
export function resolveAlarmColumns(raw: string | null): AlarmColumnKey[] {
  if (raw == null) return [...ALARM_DEFAULT_COLUMNS];
  try {
    const arr: unknown = JSON.parse(raw);
    if (!Array.isArray(arr)) return [...ALARM_DEFAULT_COLUMNS];
    const known = new Set<string>(ALARM_COLUMNS.map((c) => c.key));
    const valid = arr.filter((k): k is AlarmColumnKey => typeof k === 'string' && known.has(k));
    if (valid.length === 0) return [...ALARM_DEFAULT_COLUMNS];
    return valid.includes('name') ? valid : ['name', ...valid];
  } catch {
    return [...ALARM_DEFAULT_COLUMNS];
  }
}

function loadAlarmColumns(): AlarmColumnKey[] {
  try {
    return resolveAlarmColumns(localStorage.getItem(ALARM_COLUMNS_KEY));
  } catch {
    return [...ALARM_DEFAULT_COLUMNS];
  }
}

function saveAlarmColumns(keys: AlarmColumnKey[]): void {
  try {
    localStorage.setItem(ALARM_COLUMNS_KEY, JSON.stringify(keys));
  } catch {
    // mode privé / quota — le choix reste en mémoire pour la session
  }
}

// --- Filtres URL (validation STRICTE — pattern drift_v2 / whatif_v2) ---

type SortKey = 'name' | 'target' | 'cluster' | 'metric' | 'value' | 'threshold' | 'warn' | 'alarm' | 'since' | 'send' | 'lastAlarm' | 'poller' | 'host' | 'service' | 'prov' | 'active';
const SORT_KEYS: ReadonlySet<string> = new Set<string>(['name', 'target', 'cluster', 'metric', 'value', 'threshold', 'warn', 'alarm', 'since', 'send', 'lastAlarm', 'poller', 'host', 'service', 'prov', 'active']);
const STATE_FILTERS = new Set(['all', 'active', 'inactive']);
const ALARM_FILTERS = new Set(['all', 'ok', 'warn', 'crit', 'unknown', 'acked', 'maintenance', 'sendError']);
const KIND_FILTERS = new Set(['vm', 'node', 'cluster']);
const PROV_FILTERS = new Set(['all', 'ok', 'error', 'pending']);
const PAGE_SIZES: readonly number[] = [50, 100, 250];

/** Ligne = règle + overlay VIVANT (canal WS « alarms », K5) fusionné par id. */
interface RuleRow {
  r: AlarmRule;
  state: AlarmRule['currentState'];
  value: number | null;
  stateChangedAt: number | null;
  lastSendAt: number | null;
  lastSendState: AlarmRule['lastSendState'];
  acknowledged: boolean;
  muted: boolean;
}

/** Résultat groupé PAR RÈGLE (actions groupées — résumé D.4). */
interface BulkResult {
  name: string;
  ok: boolean;
  msg: string;
}

function provisionTone(r: AlarmRule): string {
  if (r.provisionStatus === 'ok') return 'bg-ok/15 text-ok';
  if (r.provisionStatus === 'error') return 'bg-crit/15 text-crit';
  return 'bg-warn/15 text-warn';
}

/** Teinte de l'état d'alarme (machine à états du moteur — v2). */
function alarmTone(state: AlarmRule['currentState']): string {
  if (state === 'ok') return 'bg-ok/15 text-ok';
  if (state === 'warn') return 'bg-warn/15 text-warn';
  if (state === 'crit') return 'bg-crit/15 text-crit';
  return 'bg-muted-foreground/15 text-muted-foreground';
}

/**
 * Page 2 v2 — Règles de surveillance actives (ALM-D, plan 32 vague 2).
 *
 * Apports vs v1 (spé plan 05 §D) : colonnes riches MASQUABLES (localStorage),
 * valeur actuelle + unité (overlay vivant), état + depuis quand, dernier envoi,
 * poller/cluster par NOM, cible avec lien (vmLink D5 / page nœud), filtres
 * TOUT-EN-URL validés, tri accessible (SortableHead — aria-sort), pagination
 * 50/100/250, mise à jour EN DIRECT (message WS « alarms » — canal bus K5 —
 * fusionné par id sur le GET ; repli : polling 30 s suspendu onglet caché),
 * actions GROUPÉES avec résumé par règle (dont maintenance S7 — admin), R8
 * (confirmation EN LIGNE — plus de window.confirm), panneau détail (définition
 * + dernières transitions + dernière trame + dernier envoi ; le graphique de
 * la valeur est reporté au chantier G1 — écart assumé), exports CSV/JSON de la
 * vue filtrée, a11y (role=switch, aria-checked, aria-sort).
 */
export function RulesPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const [searchParams, setSearchParams] = useSearchParams();

  const [data, setData] = useState<AlarmList | null>(null);
  // 6.6 ALM-G (plan 57) — santé du moteur 24 h + couverture (carte).
  const [eh, setEh] = useState<Awaited<ReturnType<typeof alarmsApi.engineHealth>> | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [bulkResults, setBulkResults] = useState<BulkResult[] | null>(null);

  // Sélection (actions groupées D.4).
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  // R8 — confirmation EN LIGNE de suppression (ids : 1 = ligne, N = groupé).
  const [confirmDelete, setConfirmDelete] = useState<string[] | null>(null);
  // Maintenance groupée (fenêtres S7 scope=rule — admin, motif obligatoire).
  const [maintOpen, setMaintOpen] = useState(false);
  const [maintPreset, setMaintPreset] = useState('4');
  const [maintCustomH, setMaintCustomH] = useState('');
  const [maintMotif, setMaintMotif] = useState('');
  // Panneau détail (clic sur la ligne / bouton Œil).
  const [detailId, setDetailId] = useState<string | null>(null);
  const [history, setHistory] = useState<AlarmRuleHistoryEvent[] | null>(null);
  // Panneau « Colonnes ».
  const [colsOpen, setColsOpen] = useState(false);
  // ALM-F (plan 57 F2) — gestion des groupes de règles.
  const [groupsOpen, setGroupsOpen] = useState(false);
  const [newGroupName, setNewGroupName] = useState('');
  const [newGroupEp, setNewGroupEp] = useState('');
  const [newGroupRules, setNewGroupRules] = useState<string[]>([]);
  const [columns, setColumns] = useState<AlarmColumnKey[]>(loadAlarmColumns);

  // --- Données GET + repli polling 30 s SUSPENDU onglet caché (WS = primaire) ---
  const load = useCallback(async () => {
    try {
      setData(await alarmsApi.list());
      setError(null);
      alarmsApi.engineHealth().then(setEh).catch(() => setEh(null));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);
  useVisibilityInterval(() => { void load(); }, 30_000);
  useEffect(() => {
    if (!flash) return;
    const id = setTimeout(() => setFlash(null), 5_000);
    return () => clearTimeout(id);
  }, [flash]);

  // --- Overlay VIVANT (canal bus « alarms » — K5) fusionné par id ---
  const live = useAlarmsLive((s) => s.live);
  const wsConnected = useDashboard((s) => s.wsConnected);
  const liveById = useMemo(() => {
    const m = new Map<string, AlarmLiveRule>();
    for (const lr of live?.rules ?? []) m.set(lr.id, lr);
    return m;
  }, [live]);

  // --- Filtres URL (validés — valeur inconnue = défaut) ---
  const q = searchParams.get('q') ?? '';
  const ep = searchParams.get('ep') ?? '';
  const kindRaw = searchParams.get('kind') ?? '';
  const kind = KIND_FILTERS.has(kindRaw) ? kindRaw : '';
  const metricRaw = searchParams.get('metric') ?? '';
  const metric = (METRIC_IDS as MetricId[]).includes(metricRaw as MetricId) ? metricRaw : '';
  const stateRaw = searchParams.get('state') ?? 'all';
  const stateF = STATE_FILTERS.has(stateRaw) ? stateRaw : 'all';
  const alarmRaw = searchParams.get('alarm') ?? 'all';
  const alarmF = ALARM_FILTERS.has(alarmRaw) ? alarmRaw : 'all';
  const provRaw = searchParams.get('prov') ?? 'all';
  const provF = PROV_FILTERS.has(provRaw) ? provRaw : 'all';
  const sortRaw = searchParams.get('sort') ?? 'name';
  const sortKey = (SORT_KEYS.has(sortRaw) ? sortRaw : 'name') as SortKey;
  const sortDir = (searchParams.get('dir') ?? 'asc') === 'desc' ? 'desc' : 'asc';
  const sortState: SortState<SortKey> = { key: sortKey, dir: sortDir };
  const pageRaw = parseInt(searchParams.get('page') ?? '1', 10);
  const page = Number.isFinite(pageRaw) && pageRaw > 0 ? pageRaw : 1;
  const sizeRaw = parseInt(searchParams.get('pageSize') ?? '50', 10);
  const pageSize = PAGE_SIZES.includes(sizeRaw) ? sizeRaw : 50;

  const setParam = useCallback((patch: Record<string, string | null>) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      for (const [k, v] of Object.entries(patch)) {
        if (v == null || v === '') next.delete(k);
        else next.set(k, v);
      }
      return next;
    }, { replace: true });
  }, [setSearchParams]);

  // --- Lignes fusionnées (règle + overlay vivant) ---
  const rules = data?.rules ?? [];
  const pollerNames = useMemo(() => new Map((data?.pollers ?? []).map((p) => [p.id, p.name])), [data]);
  const epNames = useMemo(() => new Map((data?.endpoints ?? []).map((e) => [e.id, e.name])), [data]);
  const maintIds = useMemo(() => new Set(data?.maintenanceRuleIds ?? []), [data]);
  const canManage = data?.canManage ?? false;
  const stats: AlarmStats | null = data?.stats ?? null;

  const allRows: RuleRow[] = useMemo(() => rules.map((r) => {
    const lv = liveById.get(r.id);
    return {
      r,
      state: lv?.currentState ?? r.currentState,
      value: lv?.lastValue ?? r.lastValue ?? null,
      stateChangedAt: lv?.stateChangedAt ?? r.stateChangedAt ?? null,
      lastSendAt: lv?.lastSendAt ?? r.lastSendAt ?? null,
      lastSendState: lv?.lastSendState ?? r.lastSendState ?? null,
      acknowledged: lv?.acknowledged ?? r.acknowledgedAt != null,
      muted: lv?.muted ?? maintIds.has(r.id),
    };
  }), [rules, liveById, maintIds]);

  // --- Filtrage (tout-en-URL) + tri (nulls TOUJOURS en dernier) + pagination ---
  const filtered = useMemo(() => {
    const ql = q.trim().toLowerCase();
    const rows = allRows.filter(({ r, state, lastSendState, acknowledged, muted }) => {
      if (ql && !`${r.name} ${r.target.label} ${r.centreonHost} ${r.centreonService} ${t(`alarm.metric.${r.metric}`)}`.toLowerCase().includes(ql)) return false;
      if (ep && r.target.endpointId !== ep) return false;
      if (kind && r.target.kind !== kind) return false;
      if (metric && r.metric !== metric) return false;
      if (stateF === 'active' && !r.active) return false;
      if (stateF === 'inactive' && r.active) return false;
      if (provF !== 'all' && r.provisionStatus !== provF) return false;
      if (alarmF === 'acked' && !acknowledged) return false;
      if (alarmF === 'maintenance' && !muted) return false;
      if (alarmF === 'sendError' && lastSendState !== 'error') return false;
      if (alarmF === 'ok' || alarmF === 'warn' || alarmF === 'crit' || alarmF === 'unknown') {
        if (state !== alarmF) return false;
      }
      return true;
    });
    const dir = sortDir === 'asc' ? 1 : -1;
    const get = (row: RuleRow): string | number | null => {
      switch (sortKey) {
        case 'name': return row.r.name;
        case 'target': return row.r.target.label;
        case 'cluster': return epNames.get(row.r.target.endpointId) ?? row.r.target.endpointId;
        case 'metric': return row.r.metric;
        case 'value': return row.value;
        case 'threshold': return row.r.threshold;
        case 'warn': return row.r.warnThreshold ?? null; // null (mono-niveau) → toujours en dernier
        case 'alarm': return { ok: 0, warn: 1, crit: 2, unknown: 3 }[row.state];
        case 'since': return row.stateChangedAt;
        case 'send': return row.lastSendAt;
        case 'lastAlarm': return row.r.lastAlarmAt;
        case 'poller': return pollerNames.get(row.r.pollerId) ?? row.r.pollerId;
        case 'host': return row.r.centreonHost;
        case 'service': return row.r.centreonService;
        case 'prov': return row.r.provisionStatus;
        case 'active': return row.r.active ? 1 : 0;
      }
    };
    return [...rows].sort((a, b) => {
      const av = get(a);
      const bv = get(b);
      if (av == null && bv == null) return 0;
      if (av == null) return 1; // null toujours en dernier (convention endpoint-table)
      if (bv == null) return -1;
      if (av < bv) return -dir;
      if (av > bv) return dir;
      return 0;
    });
  }, [allRows, q, ep, kind, metric, stateF, alarmF, provF, sortKey, sortDir, epNames, pollerNames, t]);

  const maxPage = Math.max(1, Math.ceil(filtered.length / pageSize));
  const curPage = Math.min(page, maxPage);
  const pageRows = filtered.slice((curPage - 1) * pageSize, curPage * pageSize);
  const visibleColumns = useMemo(
    () => ALARM_COLUMNS.filter((c) => columns.includes(c.key)),
    [columns],
  );

  // --- Sélection (actions groupées) ---
  const toggleSel = (id: string) => setSelected((prev) => {
    const n = new Set(prev);
    if (n.has(id)) n.delete(id);
    else n.add(id);
    return n;
  });
  const allPageSelected = pageRows.length > 0 && pageRows.every((row) => selected.has(row.r.id));
  const toggleSelectAllPage = () => setSelected((prev) => {
    const n = new Set(prev);
    if (allPageSelected) pageRows.forEach((row) => n.delete(row.r.id));
    else pageRows.forEach((row) => n.add(row.r.id));
    return n;
  });

  /** Exécution groupée SÉQUENTIELLE + résumé par règle (D.4). */
  async function runBulk(action: string, fn: (r: AlarmRule) => Promise<{ ok: boolean; msg: string }>): Promise<void> {
    const rows = allRows.filter((row) => selected.has(row.r.id));
    if (rows.length === 0) return;
    setBusy(action);
    setBulkResults(null);
    const results: BulkResult[] = [];
    for (const { r } of rows) {
      try {
        const res = await fn(r);
        results.push({ name: r.name, ok: res.ok, msg: res.msg });
      } catch (e) {
        results.push({ name: r.name, ok: false, msg: (e as Error).message });
      }
    }
    setBusy(null);
    setBulkResults(results);
    setSelected(new Set());
    void load();
  }

  function setActive(active: boolean): void {
    void runBulk(active ? 'bulk-enable' : 'bulk-disable', async (r) => {
      await alarmsApi.update(r.id, { active });
      return { ok: true, msg: active ? t('alarm.action.activate') : t('alarm.action.deactivate') };
    });
  }
  function bulkAck(): void {
    void runBulk('bulk-ack', async (r) => {
      await alarmsApi.ack(r.id);
      return { ok: true, msg: t('alarm.action.ack') };
    });
  }
  function bulkReprovision(): void {
    void runBulk('bulk-reprovision', async (r) => {
      const res: ProvisionOutcome = await alarmsApi.provision(r.id);
      return { ok: res.ok, msg: res.ok ? t('alarm.summary.reprovOk') : t('alarm.summary.reprovErr', { msg: res.message }) };
    });
  }
  function bulkTest(): void {
    void runBulk('bulk-test', async (r) => {
      const res = await alarmsApi.test(r.id);
      return { ok: res.ok, msg: res.ok ? t('alarm.summary.testOk', { code: res.code }) : t('alarm.summary.testErr', { msg: res.message }) };
    });
  }

  /** Suppression (GitHub #20/#21) — R8 : confirmation EN LIGNE avant (dialogue). */
  async function runDelete(ids: string[]): Promise<void> {
    setBusy('delete');
    setBulkResults(null);
    const results: BulkResult[] = [];
    for (const id of ids) {
      const r = allRows.find((row) => row.r.id === id)?.r;
      const name = r?.name ?? id;
      try {
        const res: DeleteOutcome = await alarmsApi.remove(id);
        const msg = res.pending
          ? t('alarm.delete.pending', { msg: res.message ?? '—' })
          : res.hostDeleted
            ? t('alarm.delete.okHost')
            : res.centreon === 'not-found'
              ? t('alarm.delete.notFound')
              : t('alarm.delete.ok');
        results.push({ name, ok: !res.pending, msg });
      } catch (e) {
        results.push({ name, ok: false, msg: (e as Error).message });
      }
    }
    setBusy(null);
    setConfirmDelete(null);
    setBulkResults(results);
    setSelected(new Set());
    void load();
  }

  // --- Maintenance groupée (S7 scope=rule — admin, motif obligatoire) ---
  async function submitMaintenance(): Promise<void> {
    const hours = maintPreset === 'custom' ? Number(maintCustomH) : Number(maintPreset);
    const motif = maintMotif.trim();
    if (!Number.isFinite(hours) || hours <= 0 || !motif) return;
    setBusy('maintenance');
    const ids = [...selected];
    const results: BulkResult[] = [];
    const now = Date.now();
    for (const id of ids) {
      const r = allRows.find((row) => row.r.id === id)?.r;
      if (!r) continue;
      try {
        await createRuleMaintenance({ endpointId: r.target.endpointId, ruleId: r.id, start: now, end: now + hours * 3_600_000, motif });
        results.push({ name: r.name, ok: true, msg: t('alarm.maintenance.done', { hours }) });
      } catch (e) {
        results.push({ name: r.name, ok: false, msg: (e as Error).message });
      }
    }
    setBusy(null);
    setMaintOpen(false);
    setMaintMotif('');
    setBulkResults(results);
    setSelected(new Set());
    void load();
  }

  // --- Panneau détail : historique des transitions (route history) ---
  const detailRow = detailId != null ? allRows.find((row) => row.r.id === detailId) ?? null : null;
  useEffect(() => {
    if (detailId == null) { setHistory(null); return; }
    let cancelled = false;
    setHistory(null);
    alarmsApi.history(detailId)
      .then((h) => { if (!cancelled) setHistory(h.events); })
      .catch(() => { if (!cancelled) setHistory([]); });
    return () => { cancelled = true; };
  }, [detailId]);

  // --- 63 lot 2b (ALM-G V2) : ring d'échantillons du panneau détail ---
  const [samples, setSamples] = useState<Array<{ t: number; v: number }> | null>(null);
  useEffect(() => {
    if (detailId == null) { setSamples(null); return; }
    let cancelled = false;
    setSamples(null);
    alarmsApi.samples(detailId)
      .then((r) => { if (!cancelled) setSamples(r.samples); })
      .catch(() => { if (!cancelled) setSamples([]); });
    return () => { cancelled = true; };
  }, [detailId]);

  // --- Actions ligne (v1 conservées) ---
  async function doAck(r: AlarmRule): Promise<void> {
    if (r.acknowledgedAt) await alarmsApi.unack(r.id);
    else await alarmsApi.ack(r.id);
    void load();
  }
  async function doReattach(r: AlarmRule): Promise<void> {
    try {
      const res = await alarmsApi.reattach(r.id);
      setFlash(t('alarm.reattach.ok', { vm: res.vmName }));
    } catch (e) {
      setFlash(t('alarm.error', { msg: (e as Error).message }));
    }
    void load();
  }
  async function doTest(r: AlarmRule): Promise<void> {
    const res = await alarmsApi.test(r.id);
    setFlash(res.ok ? t('alarm.summary.testOk', { code: res.code }) : t('alarm.summary.testErr', { msg: res.message }));
    void load();
  }
  async function doReprovision(r: AlarmRule): Promise<void> {
    const res: ProvisionOutcome = await alarmsApi.provision(r.id);
    setFlash(res.ok ? t('alarm.summary.reprovOk') : t('alarm.summary.reprovErr', { msg: res.message }));
    void load();
  }

  // --- Exports CSV/JSON de la vue FILTRÉE (pattern drift_v2) ---
  function exportCsv(): void {
    const header = [
      t('alarm.col.name'), t('alarm.col.target'), t('alarm.col.cluster'), t('alarm.col.metric'),
      t('alarm.col.value'), t('alarm.col.alarm'), t('alarm.col.threshold'), t('alarm.col.warn'), t('alarm.col.since'),
      t('alarm.col.send'), t('alarm.col.poller'), t('alarm.col.host'), t('alarm.col.service'),
      t('alarm.col.provision'), t('alarm.col.state'),
    ];
    const csv = '\ufeff' + buildCsv([
      header,
      ...filtered.map(({ r, state, value, stateChangedAt, lastSendAt, lastSendState }) => [
        r.name,
        targetLabel(r),
        epNames.get(r.target.endpointId) ?? r.target.endpointId,
        r.metric,
        value != null ? `${value}${metricUnit(r.metric)}` : '',
        state,
        `${r.operator} ${r.threshold}${r.recoveryThreshold != null ? ` / récup ${r.recoveryThreshold}` : ''}`,
        // ALM-E (plan 47) — palier WARNING (« warn → crit », vide si mono-niveau).
        r.warnThreshold != null ? `${r.warnThreshold} → ${r.threshold}` : '',
        stateChangedAt != null ? new Date(stateChangedAt).toISOString() : '',
        lastSendAt != null ? `${new Date(lastSendAt).toISOString()} (${lastSendState ?? '—'})` : '',
        pollerNames.get(r.pollerId) ?? r.pollerId,
        r.centreonHost,
        r.centreonService,
        r.provisionStatus,
        r.active ? 'active' : 'inactive',
      ]),
    ]);
    downloadText(csv, datedFilename('alarm-rules', 'csv'), 'text/csv;charset=utf-8');
  }
  // --- ALM-F (plan 57 F2) — gestion des groupes ---
  async function doCreateGroup(): Promise<void> {
    const name = newGroupName.trim();
    if (!name) return;
    try {
      await alarmsApi.createGroup({ name, endpointId: newGroupEp, ruleIds: newGroupRules });
      setFlash(t('alarm.groups.created'));
      setNewGroupName('');
      setNewGroupRules([]);
      void load();
    } catch (e) {
      setFlash(t('alarm.groups.err', { msg: (e as Error).message }));
    }
  }
  async function doDeleteGroup(id: string): Promise<void> {
    try {
      await alarmsApi.deleteGroup(id);
      setFlash(t('alarm.groups.deleted'));
      void load();
    } catch (e) {
      setFlash(t('alarm.groups.err', { msg: (e as Error).message }));
    }
  }

  // --- ALM-F (plan 57 F1) — duplication + packs import/export ---
  async function doDuplicate(r: AlarmRule): Promise<void> {
    try {
      await alarmsApi.duplicate(r.id);
      setFlash(t('alarm.pack.duplicated', { name: r.name }));
      void load();
    } catch (e) {
      setFlash(t('alarm.pack.duplicateErr', { msg: (e as Error).message }));
    }
  }
  async function doPackExport(): Promise<void> {
    try {
      const pack = await alarmsApi.packExport();
      downloadText(JSON.stringify(pack, null, 2), datedFilename('alarm-rules-pack', 'json'), 'application/json');
    } catch (e) {
      setFlash(t('alarm.pack.importErr', { msg: (e as Error).message }));
    }
  }
  async function doPackImport(file: File): Promise<void> {
    try {
      const pack = JSON.parse(await file.text()) as { version?: number; rules?: unknown[] };
      if (pack.version !== 1 || !Array.isArray(pack.rules)) throw new Error('pack invalide (version 1 + rules[])');
      const res = await alarmsApi.packImport({ version: 1, rules: pack.rules });
      setFlash(t('alarm.pack.imported', { n: res.created, bad: res.results.filter((x) => !x.ok).length }));
      void load();
    } catch (e) {
      setFlash(t('alarm.pack.importErr', { msg: (e as Error).message }));
    }
  }

  function exportJson(): void {
    const payload = {
      exportedAt: new Date().toISOString(),
      filters: { q: q || null, ep: ep || null, kind: kind || null, metric: metric || null, state: stateF, alarm: alarmF, prov: provF, sort: sortKey, dir: sortDir },
      rules: filtered.map((row) => row.r),
    };
    downloadText(JSON.stringify(payload, null, 2), datedFilename('alarm-rules', 'json'), 'application/json');
  }

  function toggleColumn(key: AlarmColumnKey): void {
    setColumns((prev) => {
      if (key === 'name') return prev; // identité de ligne — jamais masquable
      const next: AlarmColumnKey[] = prev.includes(key)
        ? prev.filter((k) => k !== key)
        : [...ALARM_COLUMNS.map((c) => c.key).filter((k) => prev.includes(k) || k === key)];
      saveAlarmColumns(next);
      return next;
    });
  }
  function setAllColumns(keys: AlarmColumnKey[]): void {
    // Ordre canonique + `name` garanti (jamais masquable).
    const set = new Set<AlarmColumnKey>(keys);
    set.add('name');
    const next: AlarmColumnKey[] = ALARM_COLUMNS.map((c) => c.key).filter((k) => set.has(k));
    setColumns(next);
    saveAlarmColumns(next);
  }

  // --- Rendu des cellules ---
  const onSort = (key: SortKey) => {
    const next = toggleSort(sortState, key);
    setParam({ sort: next.key, dir: next.dir });
  };

  /** Cible avec LIEN — vmLink (seule identité canonique D5) / page nœud. */
  function targetCell(row: RuleRow): JSX.Element {
    const r = row.r;
    const label = targetLabel(r);
    const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();
    if (r.target.kind === 'vm' && r.target.vmid != null) {
      return (
        <Link to={vmLink({ endpointId: r.target.endpointId, vmid: r.target.vmid })} onClick={stop} className="text-primary hover:underline">
          {label}
        </Link>
      );
    }
    if (r.target.kind === 'node' && r.target.node) {
      return (
        <Link to={`/e/${encodeURIComponent(r.target.endpointId)}/n/${encodeURIComponent(r.target.node)}`} onClick={stop} className="text-primary hover:underline">
          {label}
        </Link>
      );
    }
    return <span>{label}</span>;
  }

  function valueCell(row: RuleRow): JSX.Element {
    if (row.value == null) return <span className="text-muted-foreground" title={t('alarm.value.none')}>—</span>;
    const unit = metricUnit(row.r.metric);
    return <span className="tabular-nums">{row.value}{unit ? ` ${unit}` : ''}</span>;
  }

  function sendCell(row: RuleRow): JSX.Element {
    if (row.lastSendAt == null) return <span className="text-muted-foreground" title={t('alarm.send.never')}>—</span>;
    const ok = row.lastSendState !== 'error';
    return (
      <span
        className={`whitespace-nowrap rounded-full px-1.5 py-0.5 text-[10px] font-medium ${ok ? 'bg-ok/15 text-ok' : 'bg-crit/15 text-crit'}`}
        title={row.r.lastSendMessage || fmtDateTime(row.lastSendAt)}
      >
        {ok ? t('alarm.send.ok') : t('alarm.send.err')} · {fmtAgoOf(row.lastSendAt, t)}
      </span>
    );
  }

  function alarmCell(row: RuleRow): JSX.Element {
    const r = row.r;
    return (
      <div className="flex flex-wrap items-center gap-1">
        <span className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${alarmTone(row.state)}`}>{t(`alarm.sev.${row.state}`)}</span>
        {r.lastUnknownReason != null && (
          r.lastUnknownReason === 'target-replaced' ? (
            <span
              className="rounded-full bg-warn/15 px-1.5 py-0.5 text-[10px] font-medium text-warn"
              title={t('alarm.noData.replaced.hint', { expected: r.targetFingerprint ?? '—', rule: r.name })}
            >
              {t('alarm.noData.replaced')}
            </span>
          ) : (
            <span
              className="rounded-full bg-warn/15 px-1.5 py-0.5 text-[10px] font-medium text-warn"
              title={t('alarm.noData.hint', { reason: t(`alarm.noData.reason.${r.lastUnknownReason}`), since: r.lastSampleAt ? new Date(r.lastSampleAt).toLocaleString() : '—' })}
            >
              {t('alarm.noData.badge')}
            </span>
          )
        )}
        {row.acknowledged && (
          <span
            className="rounded-full bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary"
            title={t('alarm.acked.hint', { by: r.acknowledgedBy ?? '—', at: r.acknowledgedAt != null ? new Date(r.acknowledgedAt).toLocaleString() : '—' })}
          >
            ✓ {r.acknowledgedBy ?? '—'}
          </span>
        )}
        {row.muted && (
          <span className="rounded-full bg-muted-foreground/15 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground" title={t('alarm.muted.hint')}>
            {t('alarm.muted.badge')}
          </span>
        )}
        {r.pendingDeletion === true && (
          <span className="rounded-full bg-warn/15 px-1.5 py-0.5 text-[10px] font-medium text-warn" title={t('alarm.pendingDeletion.hint', { msg: r.pendingDeletionError ?? '—' })}>
            {t('alarm.state.pendingDeletion')}
          </span>
        )}
      </div>
    );
  }

  function renderColumn(key: AlarmColumnKey, row: RuleRow): JSX.Element {
    switch (key) {
      case 'name':
        return <span className="font-medium">{row.r.name}</span>;
      case 'target':
        return targetCell(row);
      case 'cluster':
        return <span className="text-muted-foreground">{epNames.get(row.r.target.endpointId) ?? row.r.target.endpointId}</span>;
      case 'metric':
        return <span className="text-muted-foreground">{t(`alarm.metric.${row.r.metric}`)}</span>;
      case 'value':
        return valueCell(row);
      case 'threshold':
        return (
          <span className="whitespace-nowrap tabular-nums">
            {row.r.operator} {row.r.threshold}
            {row.r.recoveryThreshold != null && <span className="text-muted-foreground"> · {t('alarm.col.recovery')} {row.r.recoveryThreshold}</span>}
          </span>
        );
      case 'warn':
        // ALM-E (plan 47, D4) — règle DEUX NIVEAUX : badge « warn → crit ».
        return row.r.warnThreshold != null ? (
          <span
            className="whitespace-nowrap rounded-full bg-warn/15 px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-warn"
            title={t('alarm.col.warn.hint', { warn: row.r.warnThreshold, crit: row.r.threshold })}
          >
            {row.r.warnThreshold} → {row.r.threshold}
          </span>
        ) : (
          <span className="text-muted-foreground" title={t('alarm.col.warn.none')}>—</span>
        );
      case 'alarm':
        return alarmCell(row);
      case 'since':
        return <span className="whitespace-nowrap text-xs text-muted-foreground" title={fmtDateTime(row.stateChangedAt)}>{fmtAgoOf(row.stateChangedAt, t)}</span>;
      case 'send':
        return sendCell(row);
      case 'lastAlarm':
        return <span className="whitespace-nowrap text-xs text-muted-foreground">{row.r.lastAlarmAt ? fmtDateTime(row.r.lastAlarmAt) : '—'}</span>;
      case 'poller':
        return <span className="text-muted-foreground">{pollerNames.get(row.r.pollerId) ?? row.r.pollerId}</span>;
      case 'host':
        return <span className="text-muted-foreground">{row.r.centreonHost}</span>;
      case 'service':
        return <span className="text-muted-foreground">{row.r.centreonService}</span>;
      case 'prov':
        return (
          <span className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${provisionTone(row.r)}`} title={row.r.provisionMessage}>
            {t(`alarm.provision.${row.r.provisionStatus}`)}
          </span>
        );
      case 'active':
        return (
          <div onClick={(e) => e.stopPropagation()}>
            {canManage ? (
              <button
                type="button"
                role="switch"
                aria-checked={row.r.active}
                onClick={() => { void alarmsApi.update(row.r.id, { active: !row.r.active }).then(() => load()); }}
                title={row.r.active ? t('alarm.action.deactivate') : t('alarm.action.activate')}
                className={`flex h-5 w-9 items-center rounded-full p-0.5 transition-colors ${row.r.active ? 'bg-ok/70' : 'bg-muted-foreground/30'}`}
              >
                <span className={`flex h-4 w-4 items-center justify-center rounded-full bg-white shadow transition-transform ${row.r.active ? 'translate-x-4' : ''}`} />
              </button>
            ) : (
              // Lecture seule : le toggle est une écriture (PATCH) — badge non cliquable.
              <span
                className={`inline-block h-5 w-9 rounded-full p-0.5 ${row.r.active ? 'bg-ok/70' : 'bg-muted-foreground/30'}`}
                title={row.r.active ? t('alarm.state.active') : t('alarm.state.inactive')}
              >
                <span className={`block h-4 w-4 rounded-full bg-white shadow transition-transform ${row.r.active ? 'translate-x-4' : ''}`} />
              </span>
            )}
          </div>
        );
    }
  }

  const kpis: Array<[string, string, string]> = [
    [t('alarm.kpi.active'), String(stats?.activeRules ?? 0), 'text-ok'],
    [t('alarm.kpi.inactive'), String(stats?.inactiveRules ?? 0), 'text-muted-foreground'],
    [t('alarm.kpi.inAlarmNow'), String(stats?.inAlarmNow ?? 0), 'text-crit'],
    [t('alarm.kpi.unknownNow'), String(stats?.unknownNow ?? 0), 'text-warn'],
    [t('alarm.kpi.ackedNow'), String(stats?.ackedNow ?? 0), 'text-muted-foreground'],
    [t('alarm.kpi.inMaintenance'), String(stats?.inMaintenance ?? 0), 'text-muted-foreground'],
    [t('alarm.kpi.alarms24h'), String(stats?.alarms24h ?? 0), 'text-warn'],
    [t('alarm.kpi.alarms7d'), String(stats?.alarms7d ?? 0), 'text-warn'],
    [t('alarm.kpi.provOk'), String(stats?.provisionOk ?? 0), 'text-ok'],
    [t('alarm.kpi.provErr'), String(stats?.provisionError ?? 0), 'text-crit'],
  ];

  const metricOptions = useMemo(() => {
    const s = new Set<MetricId>();
    for (const m of [...(data?.metrics.vm ?? []), ...(data?.metrics.node ?? []), ...(data?.metrics.cluster ?? [])]) s.add(m);
    for (const r of rules) s.add(r.metric); // capteurs + héritées
    return [...s];
  }, [data, rules]);

  const selectedCount = selected.size;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold tracking-tight">{t('alarm.rules')}</h1>
          <p className="mt-1 max-w-3xl text-xs leading-relaxed text-muted-foreground">{t('alarm.hint')}</p>
        </div>
        <div className="flex items-center gap-2">
          <span
            className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${wsConnected && live ? 'bg-ok/15 text-ok' : 'bg-muted-foreground/15 text-muted-foreground'}`}
            title={wsConnected && live ? t('alarm.live.on.hint') : t('alarm.live.fallback.hint')}
          >
            {wsConnected && live ? t('alarm.live.on') : t('alarm.live.fallback')}
          </span>
          <Button variant="outline" size="md" onClick={() => void load()} disabled={loading}>
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            {t('topo.refresh')}
          </Button>
          <Button variant="outline" size="md" onClick={() => setColsOpen((v) => !v)} aria-expanded={colsOpen}>
            <Columns3 className="h-3.5 w-3.5" />
            {t('alarm.columns')}
          </Button>
          <Button variant="outline" size="md" onClick={exportCsv}>{t('alarm.export.csv')}</Button>
          <Button variant="outline" size="md" onClick={exportJson}>{t('alarm.export.json')}</Button>
          {canManage && (
            <>
              {/* ALM-F (plan 57 F2) — gestion des groupes (panneau). */}
              <Button variant="outline" size="md" onClick={() => setGroupsOpen((v) => !v)} aria-expanded={groupsOpen}>
                {t('alarm.groups.title')}
              </Button>
              {/* ALM-F (plan 57 F1) — packs import/export (admin). */}
              <Button variant="outline" size="md" onClick={() => void doPackExport()}>
                <Download className="h-3.5 w-3.5" /> {t('alarm.pack.export')}
              </Button>
              <label className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border px-3 text-xs font-medium hover:bg-accent">
                <Upload className="h-3.5 w-3.5" /> {t('alarm.pack.import')}
                <input
                  type="file"
                  accept="application/json,.json"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void doPackImport(f);
                    e.target.value = '';
                  }}
                />
              </label>
              <Link to="/alarms/new" className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-primary px-3 text-xs font-medium text-primary-foreground hover:bg-primary/90">
                <Plus className="h-3.5 w-3.5" /> {t('alarm.newRule')}
              </Link>
            </>
          )}
        </div>

        {eh && (
          <div className="mb-3 flex flex-wrap items-center gap-4 rounded-lg border p-3 text-xs">
            <span className="font-semibold">{t('alarm.engine.title')}</span>
            <span>{t('alarm.engine.send', { n: eh.health.sendFailures })}</span>
            <span>{t('alarm.engine.flaps', { n: eh.health.flaps })}</span>
            <span>{t('alarm.engine.nodata', { n: eh.health.nodata })}</span>
            <span>{t('alarm.engine.ticks', { n: eh.health.tickFailures })}</span>
            <span>{t('alarm.engine.prov', { n: eh.provFailures })}</span>
            <span className="text-muted-foreground">
              {t('alarm.engine.coverage', { pct: eh.coverage.vmPct, c: eh.coverage.vmsCovered, t: eh.coverage.vmsTotal, nc: eh.coverage.nodesCovered, nt: eh.coverage.nodesTotal })}
            </span>
          </div>
        )}

        {canManage && groupsOpen && (
          <div className="mb-3 rounded-lg border p-3">
            <div className="mb-2 text-xs font-semibold">{t('alarm.groups.title')}</div>
            {(data?.groups ?? []).length === 0 && (
              <div className="mb-2 text-xs text-muted-foreground">{t('alarm.groups.empty')}</div>
            )}
            <ul className="mb-2 space-y-1">
              {(data?.groups ?? []).map((g) => (
                <li key={g.id} className="flex items-center gap-2 text-xs">
                  <span className="font-medium">{g.name}</span>
                  <span className="text-muted-foreground">{t('alarm.groups.count', { n: g.ruleIds.length })}</span>
                  <Button variant="ghost" size="sm" title={t('alarm.groups.delete')} onClick={() => void doDeleteGroup(g.id)}>
                    <Trash2 className="h-3.5 w-3.5 text-crit" />
                  </Button>
                </li>
              ))}
            </ul>
            <div className="flex flex-wrap items-center gap-2">
              <input
                value={newGroupName}
                onChange={(e) => setNewGroupName(e.target.value)}
                placeholder={t('alarm.groups.name')}
                className="h-8 rounded-lg border bg-background px-2 text-xs"
              />
              <select value={newGroupEp} onChange={(e) => setNewGroupEp(e.target.value)} className="h-8 rounded-lg border bg-background px-2 text-xs">
                {(data?.endpoints ?? []).map((ep) => (
                  <option key={ep.id} value={ep.id}>{ep.name}</option>
                ))}
              </select>
              <select
                multiple
                value={newGroupRules}
                onChange={(e) => setNewGroupRules(Array.from(e.target.selectedOptions).map((o) => o.value))}
                className="h-24 min-w-40 rounded-lg border bg-background px-2 text-xs"
              >
                {(data?.rules ?? []).map((r) => (
                  <option key={r.id} value={r.id}>{r.name}</option>
                ))}
              </select>
              <Button variant="outline" size="md" onClick={() => void doCreateGroup()}>{t('alarm.groups.create')}</Button>
            </div>
          </div>
        )}
      </div>

      {flash && (
        <p role="status" className="rounded-lg border border-primary/30 bg-primary/10 px-3 py-2 text-xs text-primary">{flash}</p>
      )}
      {error && (
        <div className="rounded-xl border border-crit/40 bg-crit/10 p-3 text-sm text-crit">{t('alarm.error', { msg: error })}</div>
      )}

      {/* Résumé groupé PAR RÈGLE (D.4) — ferme au clic sur ✕. */}
      {bulkResults && (
        <div className="rounded-xl border p-3">
          <div className="flex items-center justify-between gap-2">
            <div className="text-xs font-semibold">{t('alarm.bulk.results')} ({bulkResults.length})</div>
            <button type="button" onClick={() => setBulkResults(null)} aria-label={t('alarm.detail.close')} className="rounded p-0.5 text-muted-foreground hover:text-foreground">
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <ul className="mt-2 max-h-48 space-y-1 overflow-y-auto text-xs">
            {bulkResults.map((res, i) => (
              <li key={`${res.name}-${i}`} className="flex items-start gap-2">
                <span className={res.ok ? 'text-ok' : 'text-crit'}>{res.ok ? '✓' : '✗'}</span>
                <span className="font-medium">{res.name}</span>
                <span className="text-muted-foreground">— {res.msg}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        {kpis.map(([label, value, tone]) => (
          <Card key={label}>
            <CardContent className="pt-4">
              <div className="text-xs text-muted-foreground">{label}</div>
              <div className={`mt-0.5 text-lg font-semibold tabular-nums ${tone}`}>{value}</div>
            </CardContent>
          </Card>
        ))}
      </div>

      {/* Filtres TOUT-EN-URL (validés) — vue partageable. */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-[220px] flex-1">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input value={q} onChange={(e) => setParam({ q: e.target.value || null, page: null })} placeholder={t('alarm.search')} className="pl-9" />
        </div>
        <Select value={ep} onChange={(e) => setParam({ ep: e.target.value || null, page: null })} className="w-44">
          <option value="">{t('alarm.filter.cluster')} : {t('pxinv.filter.all')}</option>
          {(data?.endpoints ?? []).map((e) => (<option key={e.id} value={e.id}>{e.name}</option>))}
        </Select>
        <Select value={stateF} onChange={(e) => setParam({ state: e.target.value === 'all' ? null : e.target.value, page: null })} className="w-36">
          <option value="all">{t('alarm.col.state')} : {t('pxinv.filter.all')}</option>
          <option value="active">{t('alarm.state.active')}</option>
          <option value="inactive">{t('alarm.state.inactive')}</option>
        </Select>
        <Select value={alarmF} onChange={(e) => setParam({ alarm: e.target.value === 'all' ? null : e.target.value, page: null })} className="w-44">
          <option value="all">{t('alarm.filter.alarm')} : {t('pxinv.filter.all')}</option>
          <option value="ok">{t('alarm.sev.ok')}</option>
          <option value="warn">{t('alarm.sev.warn')}</option>
          <option value="crit">{t('alarm.sev.crit')}</option>
          <option value="unknown">{t('alarm.sev.unknown')}</option>
          <option value="acked">{t('alarm.filter.alarm.acked')}</option>
          <option value="maintenance">{t('alarm.filter.alarm.maintenance')}</option>
          <option value="sendError">{t('alarm.filter.alarm.sendError')}</option>
        </Select>
        <Select value={kind} onChange={(e) => setParam({ kind: e.target.value || null, page: null })} className="w-40">
          <option value="">{t('alarm.filter.kind')} : {t('pxinv.filter.all')}</option>
          <option value="vm">{t('alarm.filter.kind.vm')}</option>
          <option value="node">{t('alarm.filter.kind.node')}</option>
          <option value="cluster">{t('alarm.filter.kind.cluster')}</option>
        </Select>
        <Select value={metric} onChange={(e) => setParam({ metric: e.target.value || null, page: null })} className="w-56">
          <option value="">{t('alarm.filter.metric')} : {t('pxinv.filter.all')}</option>
          {metricOptions.map((m) => (<option key={m} value={m}>{t(`alarm.metric.${m}`)}</option>))}
        </Select>
        <Select value={provF} onChange={(e) => setParam({ prov: e.target.value === 'all' ? null : e.target.value, page: null })} className="w-44">
          <option value="all">{t('alarm.col.provision')} : {t('pxinv.filter.all')}</option>
          <option value="ok">{t('alarm.provision.ok')}</option>
          <option value="error">{t('alarm.provision.error')}</option>
          <option value="pending">{t('alarm.provision.pending')}</option>
        </Select>
      </div>

      {/* Panneau « Colonnes » (localStorage — pattern INV-F1.1). */}
      {colsOpen && (
        <div className="rounded-xl border bg-card p-3">
          <div className="flex items-center justify-between gap-2">
            <div className="text-xs font-semibold">{t('alarm.columns')}</div>
            <div className="flex items-center gap-2">
              <Button variant="outline" size="sm" onClick={() => setAllColumns(ALARM_COLUMNS.map((c) => c.key))}>{t('alarm.columns.all')}</Button>
              <Button variant="outline" size="sm" onClick={() => setAllColumns(['name'])}>{t('alarm.columns.none')}</Button>
            </div>
          </div>
          <div className="mt-2 grid grid-cols-2 gap-1.5 sm:grid-cols-3 lg:grid-cols-5">
            {ALARM_COLUMNS.map((c) => (
              <label key={c.key} className="flex items-center gap-2 text-xs">
                <input
                  type="checkbox"
                  checked={columns.includes(c.key)}
                  disabled={c.key === 'name'}
                  onChange={() => toggleColumn(c.key)}
                />
                <span className={c.key === 'name' ? 'text-muted-foreground' : ''}>{t(c.labelKey)}{c.key === 'name' ? ' *' : ''}</span>
              </label>
            ))}
          </div>
        </div>
      )}

      {/* Barre d'ACTIONS GROUPÉES (D.4) — résumé par règle après exécution. */}
      {selectedCount > 0 && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-primary/30 bg-primary/5 px-3 py-2">
          <span className="text-xs font-semibold">{t('alarm.bulk.title', { n: selectedCount })}</span>
          <div className="flex flex-wrap items-center gap-1.5">
            {canManage && (
              <>
                <Button variant="outline" size="sm" disabled={busy != null} onClick={() => setActive(true)}>{t('alarm.bulk.enable')}</Button>
                <Button variant="outline" size="sm" disabled={busy != null} onClick={() => setActive(false)}>{t('alarm.bulk.disable')}</Button>
              </>
            )}
            <Button variant="outline" size="sm" disabled={busy != null} onClick={bulkAck}><Check className="h-3.5 w-3.5" /> {t('alarm.bulk.ack')}</Button>
            {canManage && (
              <>
                <Button variant="outline" size="sm" disabled={busy != null} onClick={bulkReprovision}><RotateCw className="h-3.5 w-3.5" /> {t('alarm.bulk.reprovision')}</Button>
                <Button variant="outline" size="sm" disabled={busy != null} onClick={bulkTest}><Send className="h-3.5 w-3.5" /> {t('alarm.bulk.test')}</Button>
              </>
            )}
            {isAdmin && (
              <Button variant="outline" size="sm" disabled={busy != null} onClick={() => setMaintOpen(true)}>
                <CalendarClock className="h-3.5 w-3.5" /> {t('alarm.bulk.maintenance')}
              </Button>
            )}
            {canManage && (
              <Button variant="outline" size="sm" disabled={busy != null} onClick={() => setConfirmDelete([...selected])}>
                <Trash2 className="h-3.5 w-3.5 text-crit" /> {t('alarm.bulk.delete')}
              </Button>
            )}
          </div>
          <Button variant="ghost" size="sm" onClick={() => setSelected(new Set())}>{t('alarm.bulk.clear')}</Button>
          {busy && <span className="text-xs text-muted-foreground">…</span>}
        </div>
      )}

      {loading && rules.length === 0 ? (
        <div className="space-y-2 rounded-xl border p-4">
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-full" />
        </div>
      ) : (
        <div className="overflow-x-auto rounded-xl border bg-card">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-8">
                  <input type="checkbox" checked={allPageSelected} onChange={toggleSelectAllPage} aria-label={t('alarm.select.all')} />
                </TableHead>
                {visibleColumns.map((c) => (
                  <SortableHead key={c.key} label={t(c.labelKey)} sortKey={c.key} sort={sortState} onSort={onSort} />
                ))}
                <TableHead>{t('alarm.col.actions')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {pageRows.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={visibleColumns.length + 2} className="py-8 text-center text-xs text-muted-foreground">{t('alarm.empty')}</TableCell>
                </TableRow>
              ) : pageRows.map((row) => (
                <TableRow
                  key={row.r.id}
                  className="cursor-pointer hover:bg-primary/5"
                  onClick={() => setDetailId(row.r.id)}
                  title={t('alarm.detail.title')}
                >
                  <TableCell onClick={(e) => e.stopPropagation()}>
                    <input
                      type="checkbox"
                      checked={selected.has(row.r.id)}
                      onChange={() => toggleSel(row.r.id)}
                      aria-label={t('alarm.select.row', { name: row.r.name })}
                    />
                  </TableCell>
                  {visibleColumns.map((c) => (
                    <TableCell key={c.key}>{renderColumn(c.key, row)}</TableCell>
                  ))}
                  <TableCell onClick={(e) => e.stopPropagation()}>
                    <div className="flex items-center gap-1">
                      <Button variant="ghost" size="sm" title={t('alarm.detail.title')} onClick={() => setDetailId(row.r.id)}>
                        <Eye className="h-3.5 w-3.5" />
                      </Button>
                      <Button variant="ghost" size="sm" title={row.r.acknowledgedAt ? t('alarm.action.unack') : t('alarm.action.ack')} onClick={() => void doAck(row.r)}>
                        {row.r.acknowledgedAt ? <Undo2 className="h-3.5 w-3.5" /> : <Check className="h-3.5 w-3.5" />}
                      </Button>
                      {canManage && (
                        <>
                          {row.r.lastUnknownReason === 'target-replaced' && (
                            <Button variant="ghost" size="sm" title={t('alarm.reattach.hint', { expected: row.r.targetFingerprint ?? '—' })} onClick={() => void doReattach(row.r)}>
                              <Link2 className="h-3.5 w-3.5 text-warn" />
                            </Button>
                          )}
                          <Button variant="ghost" size="sm" title={t('alarm.action.test')} onClick={() => void doTest(row.r)}><Send className="h-3.5 w-3.5" /></Button>
                          <Button variant="ghost" size="sm" title={t('alarm.action.reprovision')} onClick={() => void doReprovision(row.r)}><RotateCw className="h-3.5 w-3.5" /></Button>
                          {/* ALM-F (plan 57 F1) — duplication. */}
                          <Button variant="ghost" size="sm" title={t('alarm.action.duplicate')} onClick={() => void doDuplicate(row.r)}><Copy className="h-3.5 w-3.5" /></Button>
                          <Button variant="ghost" size="sm" title={t('alarm.action.edit')} onClick={() => navigate(`/alarms/edit/${row.r.id}`)}><Pencil className="h-3.5 w-3.5" /></Button>
                          <Button variant="ghost" size="sm" title={t('alarm.action.delete')} onClick={() => setConfirmDelete([row.r.id])}><Trash2 className="h-3.5 w-3.5 text-crit" /></Button>
                        </>
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}

      {/* Pagination 50/100/250 (pattern drift_v2 — > 200 lignes : D.5). */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>{filtered.length} / {rules.length} · {t('pxinv.filter.text')}</span>
        <div className="flex items-center gap-2">
          <Select
            value={String(pageSize)}
            onChange={(e) => setParam({ pageSize: e.target.value, page: null })}
            className="w-28"
            aria-label={t('alarm.rowsPerPage')}
          >
            {PAGE_SIZES.map((s) => (<option key={s} value={s}>{s} {t('alarm.rowsPerPage')}</option>))}
          </Select>
          <Button variant="outline" size="sm" disabled={curPage <= 1} onClick={() => setParam({ page: String(curPage - 1) })} aria-label="←">
            <ChevronLeft className="h-3.5 w-3.5" />
          </Button>
          <span className="tabular-nums">{t('alarm.page')} {curPage} / {maxPage}</span>
          <Button variant="outline" size="sm" disabled={curPage >= maxPage} onClick={() => setParam({ page: String(curPage + 1) })} aria-label="→">
            <ChevronRight className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>

      {/* R8 — confirmation de suppression EN LIGNE (1 règle ou groupé) —
          plus de window.confirm ; annonce le service Centreon + l'hôte orphelin. */}
      {confirmDelete && (
        <Dialog open onClose={() => setConfirmDelete(null)} title={t('alarm.action.delete')}>
          <p className="text-sm">
            {confirmDelete.length === 1
              ? t('alarm.confirm.delete', { name: allRows.find((row) => row.r.id === confirmDelete[0])?.r.name ?? confirmDelete[0] })
              : t('alarm.bulk.confirmDelete', { n: confirmDelete.length })}
          </p>
          <div className="mt-4 flex justify-end gap-2">
            <Button variant="outline" size="sm" onClick={() => setConfirmDelete(null)}>{t('alarm.form.cancel')}</Button>
            <Button
              variant="outline"
              size="sm"
              className="border-crit/40 bg-crit/10 text-crit hover:bg-crit/20"
              disabled={busy != null}
              onClick={() => void runDelete(confirmDelete)}
            >
              <Trash2 className="h-3.5 w-3.5" /> {t('alarm.confirm.deleteBtn')}
            </Button>
          </div>
        </Dialog>
      )}

      {/* Maintenance groupée (S7 scope=rule — ADMIN, motif obligatoire = audit). */}
      {maintOpen && (
        <Dialog open onClose={() => setMaintOpen(false)} title={t('alarm.maintenance.title', { n: selectedCount })}>
          <p className="text-xs text-muted-foreground">{t('alarm.maintenance.hint')}</p>
          <div className="mt-3 space-y-3">
            <div>
              <div className="text-xs font-medium">{t('alarm.maintenance.duration')}</div>
              <div className="mt-1 flex flex-wrap items-center gap-1.5">
                {['1', '4', '24'].map((h) => (
                  <Button key={h} variant={maintPreset === h ? 'default' : 'outline'} size="sm" onClick={() => setMaintPreset(h)}>
                    {h} {t('alarm.maintenance.hours')}
                  </Button>
                ))}
                <Button variant={maintPreset === 'custom' ? 'default' : 'outline'} size="sm" onClick={() => setMaintPreset('custom')}>
                  {t('alarm.maintenance.custom')}
                </Button>
                {maintPreset === 'custom' && (
                  <Input
                    value={maintCustomH}
                    onChange={(e) => setMaintCustomH(e.target.value)}
                    type="number"
                    min={1}
                    className="w-24"
                    aria-label={t('alarm.maintenance.custom')}
                  />
                )}
              </div>
            </div>
            <div>
              <div className="text-xs font-medium">{t('alarm.maintenance.motif')}</div>
              <textarea
                value={maintMotif}
                onChange={(e) => setMaintMotif(e.target.value)}
                rows={2}
                placeholder={t('alarm.maintenance.motifPlaceholder')}
                className="mt-1 w-full rounded-lg border bg-background px-3 py-2 text-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              />
            </div>
          </div>
          <div className="mt-4 flex justify-end gap-2">
            <Button variant="outline" size="sm" onClick={() => setMaintOpen(false)}>{t('alarm.form.cancel')}</Button>
            <Button
              variant="default"
              size="sm"
              disabled={busy != null || !maintMotif.trim() || (maintPreset === 'custom' && !(Number(maintCustomH) > 0))}
              onClick={() => void submitMaintenance()}
            >
              <CalendarClock className="h-3.5 w-3.5" /> {t('alarm.maintenance.submit')}
            </Button>
          </div>
        </Dialog>
      )}

      {/* Panneau détail — définition + état vivant + dernière trame + transitions.
          Le graphique de la valeur est reporté au chantier G1 (écart assumé). */}
      {detailRow && (
        <Dialog open onClose={() => setDetailId(null)} title={detailRow.r.name} wide>
          <div className="text-xs font-semibold">{t('alarm.detail.definition')}</div>
          <dl className="mt-1 grid grid-cols-1 gap-x-4 gap-y-1 text-xs sm:grid-cols-2">
            <div className="flex gap-1"><dt className="text-muted-foreground">{t('alarm.col.target')} :</dt><dd>{targetLabel(detailRow.r)} · {t(`alarm.form.targetKind.${detailRow.r.target.kind}`)}</dd></div>
            <div className="flex gap-1"><dt className="text-muted-foreground">{t('alarm.form.endpoint')} :</dt><dd>{epNames.get(detailRow.r.target.endpointId) ?? detailRow.r.target.endpointId}</dd></div>
            <div className="flex gap-1"><dt className="text-muted-foreground">{t('alarm.col.metric')} :</dt><dd>{t(`alarm.metric.${detailRow.r.metric}`)}</dd></div>
            <div className="flex gap-1"><dt className="text-muted-foreground">{t('alarm.col.threshold')} :</dt><dd className="tabular-nums">{detailRow.r.operator} {detailRow.r.threshold}{detailRow.r.recoveryThreshold != null ? ` · ${t('alarm.col.recovery')} ${detailRow.r.recoveryThreshold}` : ''}</dd></div>
            {/* ALM-E (plan 47, D4) — règle DEUX NIVEAUX : paliers warn → crit. */}
            <div className="flex gap-1"><dt className="text-muted-foreground">{t('alarm.col.warn')} :</dt><dd className="tabular-nums">{detailRow.r.warnThreshold != null ? `${detailRow.r.warnThreshold} → ${detailRow.r.threshold}` : t('alarm.col.warn.none')}</dd></div>
            <div className="flex gap-1"><dt className="text-muted-foreground">{t('alarm.form.confirm')} :</dt><dd className="tabular-nums">{detailRow.r.confirmSeconds} s</dd></div>
            <div className="flex gap-1"><dt className="text-muted-foreground">{t('alarm.form.suppress')} :</dt><dd className="tabular-nums">{detailRow.r.suppressSeconds} s</dd></div>
            <div className="flex gap-1"><dt className="text-muted-foreground">{t('alarm.form.severity')} :</dt><dd>{t(`alarm.sev.${detailRow.r.severity}`)}</dd></div>
            <div className="flex gap-1"><dt className="text-muted-foreground">{t('alarm.col.poller')} :</dt><dd>{pollerNames.get(detailRow.r.pollerId) ?? detailRow.r.pollerId}</dd></div>
            <div className="flex gap-1"><dt className="text-muted-foreground">{t('alarm.col.host')} :</dt><dd>{detailRow.r.centreonHost}</dd></div>
            <div className="flex gap-1"><dt className="text-muted-foreground">{t('alarm.col.service')} :</dt><dd>{detailRow.r.centreonService}</dd></div>
            <div className="flex gap-1 sm:col-span-2"><dt className="text-muted-foreground">{t('alarm.form.message')} :</dt><dd className="break-all">{detailRow.r.messageTemplate}</dd></div>
            <div className="flex gap-1 sm:col-span-2"><dt className="text-muted-foreground">{t('alarm.form.noData')} :</dt><dd className="tabular-nums">{detailRow.r.noDataSeconds ?? 600} s — {t(`alarm.form.noDataState.${detailRow.r.noDataState ?? 'unknown'}`)}</dd></div>
          </dl>

          <div className="mt-3 text-xs font-semibold">{t('alarm.detail.runtime')}</div>
          <dl className="mt-1 grid grid-cols-1 gap-x-4 gap-y-1 text-xs sm:grid-cols-2">
            <div className="flex gap-1"><dt className="text-muted-foreground">{t('alarm.col.alarm')} :</dt><dd><span className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${alarmTone(detailRow.state)}`}>{t(`alarm.sev.${detailRow.state}`)}</span></dd></div>
            <div className="flex gap-1"><dt className="text-muted-foreground">{t('alarm.col.value')} :</dt><dd className="tabular-nums">{detailRow.value != null ? `${detailRow.value}${metricUnit(detailRow.r.metric) ? ` ${metricUnit(detailRow.r.metric)}` : ''}` : t('alarm.value.none')}</dd></div>
            <div className="flex gap-1"><dt className="text-muted-foreground">{t('alarm.col.since')} :</dt><dd>{fmtAgoOf(detailRow.stateChangedAt, t)} · {fmtDateTime(detailRow.stateChangedAt)}</dd></div>
            <div className="flex gap-1"><dt className="text-muted-foreground">{t('alarm.col.lastAlarm')} :</dt><dd>{detailRow.r.lastAlarmAt ? fmtDateTime(detailRow.r.lastAlarmAt) : '—'}</dd></div>
            <div className="flex gap-1"><dt className="text-muted-foreground">{t('alarm.col.send')} :</dt><dd>{detailRow.lastSendAt != null ? `${fmtDateTime(detailRow.lastSendAt)} — ${detailRow.lastSendState === 'error' ? t('alarm.send.err') : t('alarm.send.ok')}${detailRow.r.lastSendMessage ? ` (${detailRow.r.lastSendMessage})` : ''}` : t('alarm.send.never')}</dd></div>
            <div className="flex gap-1"><dt className="text-muted-foreground">{t('alarm.detail.acked')} :</dt><dd>{detailRow.acknowledged ? `✓ ${detailRow.r.acknowledgedBy ?? '—'} (${detailRow.r.acknowledgedAt != null ? fmtDateTime(detailRow.r.acknowledgedAt) : '—'})` : '—'}</dd></div>
            <div className="flex gap-1"><dt className="text-muted-foreground">{t('alarm.detail.muted')} :</dt><dd>{detailRow.muted ? t('alarm.muted.badge') : '—'}</dd></div>
            <div className="flex gap-1"><dt className="text-muted-foreground">{t('alarm.state.pendingDeletion')} :</dt><dd>{detailRow.r.pendingDeletion === true ? (detailRow.r.pendingDeletionError ?? '—') : '—'}</dd></div>
            <div className="flex gap-1 sm:col-span-2"><dt className="text-muted-foreground">{t('alarm.detail.pendingResend')} :</dt><dd>{detailRow.r.pendingResend ? `${detailRow.r.pendingResend.attempts}× · ${fmtDateTime(detailRow.r.pendingResend.nextAt)}` : '—'}</dd></div>
          </dl>

          {detailRow.r.lastOutput && (
            <>
              <div className="mt-3 text-xs font-semibold">{t('alarm.detail.lastFrame')}</div>
              <pre className="mt-1 max-h-24 overflow-y-auto whitespace-pre-wrap rounded-lg border bg-secondary/30 p-2 text-[11px]">{detailRow.r.lastOutput}</pre>
            </>
          )}

          {/* 63 lot 2b (ALM-G V2) — preuve visible : échantillons persistés. */}
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <div className="text-xs font-semibold">{t('alarm.detail.samples')}</div>
            <span className="text-[10px] text-muted-foreground">{t('alarm.detail.samplesNote')}</span>
          </div>
          {samples == null ? (
            <Skeleton className="mt-2 h-24 w-full" />
          ) : samples.length === 0 ? (
            <p className="mt-2 text-xs text-muted-foreground">{t('alarm.detail.samplesEmpty')}</p>
          ) : (
            <SamplesChart samples={samples} threshold={detailRow.r.threshold} operator={detailRow.r.operator} recoveryThreshold={detailRow.r.recoveryThreshold ?? null} unit={metricUnit(detailRow.r.metric)} />
          )}

          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <div className="text-xs font-semibold">{t('alarm.detail.transitions')}</div>
            <span className="text-[10px] text-muted-foreground">{t('alarm.detail.graphNote')}</span>
          </div>
          {history == null ? (
            <Skeleton className="mt-2 h-16 w-full" />
          ) : history.length === 0 ? (
            <p className="mt-2 text-xs text-muted-foreground">{t('alarm.detail.noTransitions')}</p>
          ) : (
            <ul className="mt-2 max-h-48 space-y-1 overflow-y-auto text-xs">
              {[...history].reverse().slice(0, 20).map((ev, i) => (
                <li key={`${ev.t}-${i}`} className="flex flex-wrap items-center gap-2 rounded-lg border px-2 py-1">
                  <span className="tabular-nums text-muted-foreground">{fmtDateTime(ev.t)}</span>
                  <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${alarmTone((ev.from ?? 'ok') as AlarmRule['currentState'])}`}>{t(`alarm.sev.${ev.from ?? 'ok'}`)}</span>
                  <span aria-hidden>→</span>
                  <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${alarmTone((ev.to ?? 'ok') as AlarmRule['currentState'])}`}>{t(`alarm.sev.${ev.to ?? 'ok'}`)}</span>
                  {ev.value != null && <span className="tabular-nums">{ev.value}{metricUnit(detailRow.r.metric) ? ` ${metricUnit(detailRow.r.metric)}` : ''}</span>}
                  {ev.threshold != null && <span className="text-muted-foreground">· {detailRow.r.operator}{ev.threshold}</span>}
                </li>
              ))}
            </ul>
          )}

          <div className="mt-4 flex justify-end gap-2">
            {canManage && (
              <Button variant="outline" size="sm" onClick={() => { const id = detailRow.r.id; setDetailId(null); navigate(`/alarms/edit/${id}`); }}>
                <Pencil className="h-3.5 w-3.5" /> {t('alarm.action.edit')}
              </Button>
            )}
            <Button variant="outline" size="sm" onClick={() => setDetailId(null)}>{t('alarm.detail.close')}</Button>
          </div>
        </Dialog>
      )}
    </div>
  );
}

/**
 * 63 lot 2b (ALM-G V2) — graphe des échantillons persistés d'une règle
 * (1 point/minute, ≈ 8 h) + lignes de seuil (effectif + récupération).
 */
function SamplesChart({
  samples,
  threshold,
  operator,
  recoveryThreshold,
  unit,
}: {
  samples: Array<{ t: number; v: number }>;
  threshold: number;
  operator: string;
  recoveryThreshold: number | null;
  unit: string;
}) {
  const { t } = useTranslation();
  const theme = useTheme((s) => s.theme);
  const ct = chartTheme(theme);
  const option = useMemo<EChartsOption>(
    () => ({
      grid: { left: 44, right: 10, top: 10, bottom: 22 },
      xAxis: { type: 'time', axisLabel: { color: ct.axisLabel, fontSize: 10 } },
      yAxis: { type: 'value', axisLabel: { color: ct.axisLabel, fontSize: 10 }, scale: true },
      tooltip: { trigger: 'axis' },
      series: [
        {
          name: unit || t('alarm.detail.samples'),
          type: 'line',
          smooth: true,
          symbol: 'none',
          data: samples.map((p) => [p.t, p.v]),
          connectNulls: false,
          lineStyle: { width: 2, color: ct.temp },
          itemStyle: { color: ct.temp },
          markLine: {
            silent: true,
            symbol: 'none',
            data: [
              { yAxis: threshold, lineStyle: { color: '#ef4444', type: 'dashed' as const }, label: { formatter: `${operator}${threshold}`, fontSize: 9, color: '#ef4444' } },
              ...(recoveryThreshold != null
                ? [{ yAxis: recoveryThreshold, lineStyle: { color: '#22c55e', type: 'dotted' as const }, label: { formatter: `${recoveryThreshold}`, fontSize: 9, color: '#22c55e' } }]
                : []),
            ],
          },
        },
      ],
    }),
    [samples, threshold, operator, recoveryThreshold, unit, t, ct],
  );
  const ref = useEChart(option);
  // h-40 : le hook injecte un slider dataZoom (réserve ~48 px en bas) — une
  // hauteur plus petite écraserait la zone de tracé.
  return <div ref={ref} className="mt-2 h-40 w-full" />;
}
