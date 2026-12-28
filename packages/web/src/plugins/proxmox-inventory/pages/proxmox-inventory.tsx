import { useCallback, useDeferredValue, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { BackupGuestState, BackupsEndpointData, InvFilter, InvGroup, InvGroupBy, InvLocale, InvSortDir, InvSortKey, InvVm, ProxmoxInventoryResponse } from '@prox4u/shared';
import { INV_COLUMNS, filterInvRows, fmtSize, groupInvRows, invCompliance, invHistoryKpis, invSearchHay, invSummary, invToFormat, inventoryDiff, sortInvRows, type InvHistorySnapshot } from '@prox4u/shared';
import { fetchBackups, fetchProxmoxInventory, fetchInvExportSchedule, listInvExportArtifacts, putInvExportSchedule, runInvExportNow, listInvExportJobs, fetchInvHistoryMeta, fetchInvHistorySnapshot, type InvExportSchedule, type InvExportArtifact, type InvExportJob, type InvHistoryMeta } from '../../../core/api/apiClient';
import { AnchoredPanel } from '../../../components/ui/anchored-panel';
import { Button } from '../../../components/ui/button';
import { Card, CardContent } from '../../../components/ui/card';
import { Input } from '../../../components/ui/input';
import { Skeleton } from '../../../components/ui/skeleton';
import { VersionBadge } from '../../../components/ui/version-badge';
import { Bookmark, Columns3, Download, RefreshCw, Search, ShieldAlert } from 'lucide-react';
import { INV_EXTRA_COLUMNS, INV_SCREEN_COLUMNS, ProxmoxInventoryTable, type InvDisplayRow } from '../components/proxmox-inventory-table';
import { datedFilename, downloadText } from '../../../lib/download';

type ExportFmt = 'txt' | 'csv' | 'json' | 'xls';

// --- Deep-link URL (INV-C C1) : recherche / filtres / tri Partagés dans l'URL ----------
// Paramètres : `q`, `sort=<key>:<dir>`, `node`, `type`, `status`, `agent`, bornes
// `cpuMin/cpuMax/ramMin/ramMax/diskMin/diskMax` (en Mo — contrat interne ; la saisie
// Go est une conversion d'affichage). Valeurs malformées IGNORÉES (URL partagée à la
// main) — jamais de crash. Pattern storage : `replace: true`, défaut = param supprimé.

const SORT_KEYS = new Set<string>([
  'name', 'vmid', 'node', 'type', 'status', 'agentActive',
  'cpuCores', 'cpuPct', 'ramAllocMb', 'ramUsedMb', 'ramUsedPct', 'uptimeS', 'diskMb',
]);
const BOUNDS = ['cpuMin', 'cpuMax', 'ramMin', 'ramMax', 'diskMin', 'diskMax'] as const;

/** URL → `InvFilter` (valeurs invalides → défaut). */
function filterFromParams(p: URLSearchParams): InvFilter {
  const str = (k: string): string => p.get(k) ?? '';
  const num = (k: (typeof BOUNDS)[number]): number | null => {
    const v = p.get(k);
    if (v == null || v.trim() === '') return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  return {
    search: p.get('q') ?? '',
    node: str('node'),
    type: str('type'),
    status: str('status'),
    agent: str('agent'),
    cpuMin: num('cpuMin'),
    cpuMax: num('cpuMax'),
    ramMin: num('ramMin'),
    ramMax: num('ramMax'),
    diskMin: num('diskMin'),
    diskMax: num('diskMax'),
  };
}

/** `InvFilter` → URL (valeurs vides/null → paramètre supprimé — URL propre). */
function applyFilterToParams(p: URLSearchParams, f: InvFilter): URLSearchParams {
  const set = (key: string, v: string | number | null): void => {
    if (v == null || v === '') p.delete(key);
    else p.set(key, String(v));
  };
  set('q', f.search);
  set('node', f.node);
  set('type', f.type);
  set('status', f.status);
  set('agent', f.agent);
  for (const k of BOUNDS) set(k, f[k]);
  return p;
}

/** URL → tri (`<key>:<dir>`), clé/direction inconnus → défaut vmid asc. */
function sortFromParams(p: URLSearchParams): { key: InvSortKey; dir: InvSortDir } {
  const raw = p.get('sort');
  if (raw) {
    const i = raw.lastIndexOf(':');
    const key = raw.slice(0, i);
    const dir = raw.slice(i + 1);
    if (i > 0 && SORT_KEYS.has(key) && (dir === 'asc' || dir === 'desc')) {
      return { key: key as InvSortKey, dir };
    }
  }
  return { key: 'vmid', dir: 'asc' };
}

const GROUP_KEYS = new Set<string>(['endpoint', 'node', 'os', 'tag']);

/**
 * URL → dimension de regroupement (INV-F4.2, même discipline tolérante que C1 :
 * valeur inconnue/absente → `undefined` = vue plate).
 */
function groupFromParams(p: URLSearchParams): InvGroupBy | undefined {
  const v = p.get('group');
  return v != null && GROUP_KEYS.has(v) ? (v as InvGroupBy) : undefined;
}

/**
 * Déclenche le téléchargement d'une chaîne au format donné.
 * S5.5 : migré vers lib/download.ts (socle S5) — corrige E1 (revoke
 * différé, téléchargement fiable Firefox/Safari) et E9 (nom daté, pas
 * d'écrasements). Les autres modules migrent via leurs pistes (INV-A).
 * `base` : nom de base du fichier — `-complet` pour la portée « tout l'inventaire »
 * (INV-A E10 lot 2).
 */
function download(content: string, fmt: ExportFmt, base = 'proxmox-inventory') {
  const mime = fmt === 'json' ? 'application/json' : fmt === 'csv' ? 'text/csv' : fmt === 'xls' ? 'application/vnd.ms-excel' : 'text/plain';
  downloadText(content, datedFilename(base, fmt), `${mime};charset=utf-8`);
}

// --- Choix des colonnes (INV-F1.1) : localStorage + validation ---------------------------
// Clés validées contre INV_ALL_KEYS au chargement (clés inconnues ignorées —
// même discipline que les deep-links C1). « Nom » jamais masquable (identité de ligne).
// INV-F7.3 : les clés extras écran (`lastBackup`, `links` — hors INV_COLUMNS,
// jamais exportées) joins aux 21 colonnes pour la validation et le panneau.

const INV_COLUMNS_KEY = 'prox4u.inv.columns';

const INV_ALL_KEYS: string[] = [...INV_SCREEN_COLUMNS.map((c) => c.key), ...INV_EXTRA_COLUMNS.map((e) => e.key)];

/**
 * Défaut pour un NOUVEL visiteur (18.4 — plan 18) : 15 colonnes lisibles au
 * lieu des 23 (tableau de 2 484 px, scroll horizontal permanent). Le reste
 * reste accessible via « Colonnes » (persisté) ; « Tout cocher » / « Rien »
 * inchangés ; un choix DÉJÀ persisté est conservé tel quel.
 * ⚠ L'export CSV suit le choix écran (INV-F1) → export par défaut épuré aussi
 * (assumé — « Whole inventory » existe pour l'audit complet).
 */
export const INV_DEFAULT_COLUMNS: string[] = [
  'name', 'hostname', 'vmid', 'host', 'node', 'type', 'status', 'agentActive',
  'osType', 'cpuPct', 'ramUsedPct', 'uptimeText', 'disks', 'ips', 'lastBackup', 'links',
]; // 16 — « Uptime » lisible dans le défaut depuis 18.5 (les secondes brutes
  // « Uptime (s) » restent accessibles via « Colonnes »).

/** Défaut = TOUTES les colonnes écran (« Tout cocher » du panneau). */
function allInvColumns(): string[] {
  return [...INV_ALL_KEYS];
}

/**
 * Clés écran HISTORIQUES (21) — gelées pour la migration INV-F7.3. 18.5 ajoute
 * `uptimeText` aux colonnes écran : une liste persistée avec l'ancien défaut
 * complet (21 clés) doit RECEVOIR les extras même si elle ignore la nouvelle
 * colonne — d'où ce set figé plutôt qu'`INV_SCREEN_COLUMNS` au chargement.
 */
const LEGACY_SCREEN_KEYS: string[] = [
  'name', 'hostname', 'vmid', 'host', 'node', 'type', 'status', 'agentActive', 'osType',
  'cpuCores', 'cpuPct', 'ramAllocMb', 'ramUsedMb', 'ramUsedPct',
  'uptimeS', 'disks', 'interfaces', 'ips', 'tags', 'notes', 'template',
]; // 21 clés — exactement l'ancien RENDERED_KEYS (avant l'ajout d'uptimeText)

/**
 * Migration INV-F7.3 : une liste contenant TOUTES les 21 colonnes écran
 * historiques (défaut complet, antérieur aux extras) les reçoit (`lastBackup`,
 * `links`) ; une sélection partielle explicite ne les ajoute pas (activables
 * via le panneau).
 */
function migrateInvColumnKeys(keys: string[]): string[] {
  const full = LEGACY_SCREEN_KEYS.every((k) => keys.includes(k));
  return full ? [...keys, ...INV_EXTRA_COLUMNS.map((e) => e.key)] : keys;
}

/**
 * Résolution PURE du choix de colonnes à partir du brut localStorage (18.4 —
 * testable sans DOM) : absence / JSON invalide / liste vide → défaut épuré
 * (INV_DEFAULT_COLUMNS) ; liste persistée valide → conservée telle quelle
 * (migration INV-F7.3 des 21 historiques → + extras) ; « name » garanti.
 */
export function resolveInvColumns(raw: string | null): string[] {
  if (raw == null) return [...INV_DEFAULT_COLUMNS];
  try {
    const arr: unknown = JSON.parse(raw);
    if (!Array.isArray(arr)) return [...INV_DEFAULT_COLUMNS];
    const valid = arr.filter((k): k is string => typeof k === 'string' && INV_ALL_KEYS.includes(k));
    if (valid.length === 0) return [...INV_DEFAULT_COLUMNS]; // stockage vide/invalide → défaut
    return migrateInvColumnKeys(valid.includes('name') ? valid : ['name', ...valid]);
  } catch {
    return [...INV_DEFAULT_COLUMNS];
  }
}

function loadInvColumns(): string[] {
  try {
    return resolveInvColumns(localStorage.getItem(INV_COLUMNS_KEY));
  } catch {
    return [...INV_DEFAULT_COLUMNS];
  }
}

function saveInvColumns(keys: string[]): void {
  try {
    localStorage.setItem(INV_COLUMNS_KEY, JSON.stringify(keys));
  } catch {
    // mode privé / quota — le choix reste en mémoire pour la session
  }
}

// --- Vues nommées (INV-F1.2) : localStorage, max 20, nom unique --------------------------
// Une vue = l'état de vue COMPLET : params URL (la vérité — deep-link C1) + colonnes.
// Appliquer une vue = écrire ses params dans l'URL + ses colonnes → la vue redevient
// partageable par construction. Validation à la lecture : entrée malformée ignorée
// (même discipline que C1 — jamais de crash sur un stockage corrompu).

const INV_VIEWS_KEY = 'prox4u.inv.views';
const INV_VIEWS_MAX = 20;

interface InvSavedView {
  /** nom unique (insensible à la casse, trim) */
  name: string;
  /** query string de l'URL au moment de l'enregistrement (sans le « ? ») */
  params: string;
  /** clés de colonnes choisies */
  columns: string[];
}

function loadInvViews(): InvSavedView[] {
  try {
    const raw = localStorage.getItem(INV_VIEWS_KEY);
    if (!raw) return [];
    const arr: unknown = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr.flatMap((x): InvSavedView[] => {
      if (typeof x !== 'object' || x === null) return [];
      const v = x as Record<string, unknown>;
      if (typeof v.name !== 'string' || !v.name.trim()) return [];
      const columns = Array.isArray(v.columns)
        ? v.columns.filter((k): k is string => typeof k === 'string' && INV_ALL_KEYS.includes(k))
        : [];
      return [{ name: v.name.trim(), params: typeof v.params === 'string' ? v.params : '', columns }];
    }).slice(0, INV_VIEWS_MAX);
  } catch {
    return [];
  }
}

function saveInvViews(views: InvSavedView[]): void {
  try {
    localStorage.setItem(INV_VIEWS_KEY, JSON.stringify(views.slice(-INV_VIEWS_MAX)));
  } catch {
    // mode privé / quota — les vues restent en mémoire pour la session
  }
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
  // 58c INV-F6 (plan 58) — exports programmés : config + artefacts.
  const [sched, setSched] = useState<InvExportSchedule | null>(null);
  const [arts, setArts] = useState<InvExportArtifact[]>([]);
  const [jobs, setJobs] = useState<InvExportJob[]>([]);
  // 58d INV-F5 (plan 58) — historique : snapshots journaliers + diff.
  const [histMeta, setHistMeta] = useState<InvHistoryMeta[]>([]);
  const [histDayA, setHistDayA] = useState('');
  const [histDayB, setHistDayB] = useState('');
  const [histA, setHistA] = useState<InvHistorySnapshot | null>(null);
  const [histB, setHistB] = useState<InvHistorySnapshot | null>(null);
  useEffect(() => {
    fetchInvHistoryMeta()
      .then((r) => {
        setHistMeta(r.snapshots);
        setHistDayA((d) => d || r.snapshots[1]?.day || '');
        setHistDayB((d) => d || r.snapshots[0]?.day || '');
      })
      .catch(() => {});
  }, []);
  useEffect(() => {
    if (!histDayA) {
      setHistA(null);
      return;
    }
    fetchInvHistorySnapshot(histDayA)
      .then((r) => setHistA(r.snapshot))
      .catch(() => setHistA(null));
  }, [histDayA]);
  useEffect(() => {
    if (!histDayB) {
      setHistB(null);
      return;
    }
    fetchInvHistorySnapshot(histDayB)
      .then((r) => setHistB(r.snapshot))
      .catch(() => setHistB(null));
  }, [histDayB]);
  const reloadSched = useCallback(() => {
    fetchInvExportSchedule().then(setSched).catch(() => {});
    listInvExportArtifacts().then((r) => setArts(r.artifacts)).catch(() => {});
    listInvExportJobs().then((r) => setJobs(r.jobs)).catch(() => {});
  }, []);
  useEffect(() => {
    reloadSched();
  }, [reloadSched]);
  const saveSched = (patch: Partial<InvExportSchedule>) => {
    putInvExportSchedule(patch).then(setSched).catch(() => {});
  };
  const runNow = () => {
    runInvExportNow()
      .then(() => window.setTimeout(reloadSched, 4000))
      .catch(() => {});
  };

  // Deep-link (INV-C C1) : recherche / filtres / tri DÉRIVÉS DE L'URL (pattern
  // storage — `replace: true`, défaut = paramètre supprimé). `fmt`/`scope` restent
  // en state local (options d'export, pas d'état de vue).
  const [searchParams, setSearchParams] = useSearchParams();
  const filter = useMemo(() => filterFromParams(searchParams), [searchParams]);
  const search = filter.search;
  const sort = useMemo(() => sortFromParams(searchParams), [searchParams]);

  const setSearch = useCallback((v: string) => {
    setSearchParams((p) => {
      if (v) p.set('q', v);
      else p.delete('q');
      return p;
    }, { replace: true });
  }, [setSearchParams]);

  const onFilterChange = useCallback((f: InvFilter) => {
    setSearchParams((p) => applyFilterToParams(p, f), { replace: true });
  }, [setSearchParams]);

  const onSortChange = useCallback((key: InvSortKey, dir: InvSortDir) => {
    setSearchParams((p) => {
      if (key === 'vmid' && dir === 'asc') p.delete('sort');
      else p.set('sort', `${key}:${dir}`);
      return p;
    }, { replace: true });
  }, [setSearchParams]);

  const [fmt, setFmt] = useState<ExportFmt>('csv');
  /** Portée de l'export (INV-A E10 lot 2) : vue filtrée (défaut) ou tout l'inventaire. */
  const [scope, setScope] = useState<'view' | 'all'>('view');
  /** État de backup par endpoint (INV-F7.3) — null = pas encore chargé / échec silencieux. */
  const [backupStates, setBackupStates] = useState<BackupsEndpointData[] | null>(null);

  // Choix des colonnes (INV-F1.1) — persisté localStorage, « Nom » toujours présent.
  const [colKeys, setColKeys] = useState<string[]>(() => loadInvColumns());
  const [colPanel, setColPanel] = useState(false);
  /** Ancre du panneau « Colonnes » (18.1 — position fixed via portal). */
  const [colBtn, setColBtn] = useState<HTMLButtonElement | null>(null);
  const setCols = useCallback((keys: string[]): void => {
    const next = keys.includes('name') ? keys : ['name', ...keys];
    setColKeys(next);
    saveInvColumns(next);
  }, []);

  // Vues nommées (INV-F1.2) — état de vue complet (params URL + colonnes).
  const [views, setViews] = useState<InvSavedView[]>(() => loadInvViews());
  const [viewPanel, setViewPanel] = useState(false);
  /** Ancre du panneau « Vues » (18.1). */
  const [viewBtn, setViewBtn] = useState<HTMLButtonElement | null>(null);
  const [viewName, setViewName] = useState('');

  const applyView = useCallback((v: InvSavedView): void => {
    setSearchParams(new URLSearchParams(v.params), { replace: true });
    const valid = migrateInvColumnKeys(v.columns.filter((k) => INV_ALL_KEYS.includes(k)));
    // 18.4 : vue sans colonnes valides → défaut épuré (pas « tout cocher »).
    setCols(valid.length ? valid : [...INV_DEFAULT_COLUMNS]);
  }, [setSearchParams, setCols]);

  const saveCurrentView = useCallback((): void => {
    const name = viewName.trim();
    if (!name) return;
    const key = name.toLowerCase();
    // nom existant → REMPLACÉ (sémantique « enregistrer sous… »), max 20 (les plus
    // anciennes tombent).
    const entry: InvSavedView = { name, params: window.location.search.replace(/^\?/, ''), columns: colKeys };
    const next = [...views.filter((v) => v.name.toLowerCase() !== key), entry].slice(-INV_VIEWS_MAX);
    setViews(next);
    saveInvViews(next);
    setViewName('');
  }, [viewName, colKeys, views]);

  const deleteView = useCallback((name: string): void => {
    const next = views.filter((v) => v.name !== name);
    setViews(next);
    saveInvViews(next);
  }, [views]);

  const load = useCallback(async (refresh = false) => {
    setLoading(true);
    setError(null);
    // Colonne « Dernier backup » (INV-F7.3) : état des backups du module backups
    // (GET /api/backups — cache poller 15 min) en PARALLÈLE. Échec = silencieux :
    // colonne « — », la page n'est jamais bloquée. `refresh` ne force PAS les
    // backups (hors périmètre — plan 04h).
    const backupsPromise = fetchBackups().catch(() => null);
    try {
      // refresh=true → ?refresh=1 : recompute serveur forcé (INV-B F2, throttle 30 s).
      setData(await fetchProxmoxInventory(refresh));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
    const backupsRes = await backupsPromise;
    setBackupStates(backupsRes?.endpoints ?? []);
  }, []);

  useEffect(() => { void load(); }, [load]);

  // Toutes les VMs, tous endpoints confondus (une ligne par machine).
  const allVms = useMemo<InvVm[]>(
    () => (data?.endpoints ?? []).flatMap((ep) => ep.vms),
    [data],
  );

  // Conformité (INV-F3) : findings par machine — recalculés à chaque chargement
  // (fonction pure shared ; les badges et le filtre « Problèmes » en dépendent).
  const compliance = useMemo(() => invCompliance(allVms), [allVms]);
  /** Filtre « Problèmes » (INV-F3) : deep-link `issues=1` (cohérent INV-C C1). */
  const issuesOnly = searchParams.get('issues') === '1';

  // Vue filtrée + triée (fonctions pures shared — exportées telles quelles).
  // `filter` porte déjà la recherche (`q`) — dérivé de l'URL (INV-C C1).
  // INV-C C2 perf : (1) `useDeferredValue` — la saisie reste fluide, le filtrage
  // lourd suit en différé ; (2) index `invSearchHay` mémoïsé sur l'inventaire
  // COMPLET — une reconstruction par chargement au lieu d'une par frappe.
  const deferredFilter = useDeferredValue(filter);
  const searchIndex = useMemo<Map<InvVm, string>>(
    () => new Map(allVms.map((v) => [v, invSearchHay(v)])),
    [allVms],
  );
  const rows = useMemo<InvVm[]>(() => {
    // Filtre « Problèmes » : AVANT filtrage/tri — seules les machines avec ≥ 1
    // finding passent (les templates n'y sont jamais).
    const base = issuesOnly ? allVms.filter((v) => compliance.has(v)) : allVms;
    return sortInvRows(filterInvRows(base, deferredFilter, searchIndex), sort.key, sort.dir);
  }, [allVms, issuesOnly, compliance, deferredFilter, searchIndex, sort]);

  // Endpoint id → nom : la colonne « Host » des exports affiche le NOM (INV-A E4) ;
  // réutilisé par les libellés de groupement (INV-F4.2).
  const endpointNames = useMemo(() => {
    const m: Record<string, string> = {};
    for (const ep of data?.endpoints ?? []) m[ep.endpointId] = ep.endpointName;
    return m;
  }, [data]);

  // `host/vmid` → état de backup (INV-F7.3) — vmid unique PAR endpoint, jamais seul.
  const backupMap = useMemo(() => {
    const m = new Map<string, BackupGuestState>();
    for (const ep of backupStates ?? []) {
      for (const s of ep.vms ?? []) m.set(`${ep.endpointId}/${s.vmid}`, s);
    }
    return m;
  }, [backupStates]);

  // Regroupement (INV-F4.2) : deep-link `group=endpoint|node|os|tag` (valeurs
  // inconnues ignorées → vue plate). Les sous-totaux portent sur le groupe COMPLET
  // (pas la page affichée — discipline parc complet dès INV-F3).
  const group = useMemo(() => groupFromParams(searchParams), [searchParams]);
  const onGroupChange = useCallback((v: string) => {
    setSearchParams((p) => {
      if (v) p.set('group', v);
      else p.delete('group');
      return p;
    });
  }, [setSearchParams]);
  const groups = useMemo<InvGroup[] | undefined>(
    () => (group ? groupInvRows(rows, group, { endpointNames }) : undefined),
    [group, rows, endpointNames],
  );
  // Aplati pour l'affichage : en-tête + VMs + sous-total par groupe. Un groupe
  // traversant une page réaffiche son en-tête (il fait partie du tableau aplati) ;
  // son sous-total n'apparaît qu'à la fin du groupe.
  const displayRows = useMemo<InvDisplayRow[]>(() => {
    if (!groups) return [];
    const out: InvDisplayRow[] = [];
    for (const g of groups) {
      out.push({ kind: 'group', group: g });
      for (const vm of g.rows) out.push({ kind: 'vm', vm, gkey: g.key });
      out.push({ kind: 'subtotal', group: g });
    }
    return out;
  }, [groups]);

  // Pagination (INV-C C2) : découpe d'AFFICHAGE SEULEMENT — le tri et le filtrage
  // restent globaux ; l'export suit `rows` (vue filtrée complète, pas la page).
  // INV-F4.2 : en mode groupé, la pagination porte sur les lignes DISPLAY
  // (en-têtes + VMs + sous-totaux) — le compteur « N machines » reste le compte VMs.
  const [pageSize, setPageSize] = useState<number | 'all'>(250);
  const [page, setPage] = useState(1);
  useEffect(() => { setPage(1); }, [deferredFilter, sort.key, group]);
  const totalDisplay = groups ? displayRows.length : rows.length;
  const pageCount = pageSize === 'all' ? 1 : Math.max(1, Math.ceil(totalDisplay / pageSize));
  const safePage = Math.min(page, pageCount);
  const visibleRows = useMemo<InvVm[]>(
    () => (pageSize === 'all' ? rows : rows.slice((safePage - 1) * pageSize, safePage * pageSize)),
    [rows, pageSize, safePage],
  );
  const visibleDisplay = useMemo<InvDisplayRow[] | undefined>(
    () => (groups
      ? (pageSize === 'all' ? displayRows : displayRows.slice((safePage - 1) * pageSize, safePage * pageSize))
      : undefined),
    [groups, displayRows, pageSize, safePage],
  );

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

  // 18.5 (plan 18) : les KPIs suivent la VUE FILTRÉE (recherche + filtres +
  // « Problems ») — avant, « Running 7/Stopped 4/RAM/cœurs » décrivaient le parc
  // COMPLET mêlé à Total/Shown filtrés (illisible avec un filtre actif).
  // « Total » (parc entier) et « Shown » (vue) restent les deux ancres.
  const summary = useMemo(() => invSummary(rows), [rows]);
  const shown = rows.length;

  const cards: Array<[string, string]> = [
    [t('pxinv.summary.total'), String(allVms.length)],
    [t('pxinv.summary.shown'), String(shown)],
    [t('pxinv.summary.running'), String(summary.running)],
    [t('pxinv.summary.stopped'), String(summary.stopped)],
    [t('pxinv.summary.ramAlloc'), fmtSize(summary.ramAllocMb, i18n.language)],
    [t('pxinv.summary.ramUsed'), fmtSize(summary.ramUsedMb, i18n.language)],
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
          {/* Vues nommées (INV-F1.2) — appliquer = params URL + colonnes restaurés ;
              enregistrer = état courant (deep-link + choix de colonnes). */}
          {/* Vues nommées (INV-F1.2) — appliquer = params URL + colonnes restaurés ;
              enregistrer = état courant (deep-link + choix de colonnes).
              18.1 : panneau PORTAL + fixed (plus de rognage sous la sidebar). */}
          <div className="relative">
            <Button
              ref={setViewBtn}
              variant={viewPanel ? 'default' : 'outline'}
              size="md"
              aria-expanded={viewPanel}
              onClick={() => setViewPanel((o) => !o)}
            >
              <Bookmark className="h-3.5 w-3.5" />
              {t('pxinv.views')}
              {views.length > 0 && <span className="tabular-nums">({views.length})</span>}
            </Button>
            <AnchoredPanel open={viewPanel} anchorEl={viewBtn} onClose={() => setViewPanel(false)} width={288} label={t('pxinv.views')}>
              {views.length === 0 && (
                <p className="px-1 py-2 text-xs text-muted-foreground">{t('pxinv.view.empty')}</p>
              )}
              {views.map((v) => (
                <div key={v.name} className="flex items-center gap-1 rounded px-1 py-0.5 hover:bg-accent">
                  <button
                    type="button"
                    className="flex-1 truncate text-left text-xs"
                    title={v.params ? `?${v.params}` : undefined}
                    onClick={() => applyView(v)}
                  >
                    {v.name}
                  </button>
                  <button
                    type="button"
                    className="text-muted-foreground hover:text-crit"
                    aria-label={t('pxinv.view.delete')}
                    onClick={() => deleteView(v.name)}
                  >
                    ✕
                  </button>
                </div>
              ))}
              <div className="mt-1 flex items-center gap-1 border-t pt-1">
                <input
                  value={viewName}
                  onChange={(e) => setViewName(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') saveCurrentView(); }}
                  placeholder={t('pxinv.view.save')}
                  aria-label={t('pxinv.view.save')}
                  className="h-7 flex-1 rounded-lg border bg-background px-2 text-xs"
                />
                <Button variant="outline" size="sm" disabled={!viewName.trim()} onClick={saveCurrentView}>
                  {t('pxinv.view.saveBtn')}
                </Button>
              </div>
            </AnchoredPanel>
          </div>
          {/* Choix des colonnes (INV-F1.1) — panneau à cases, persisté localStorage ;
              « Nom » non masquable ; l'export CSV suit le choix.
              18.1 : panneau PORTAL + fixed (plus de rognage sous la sidebar). */}
          <div className="relative">
            <Button
              ref={setColBtn}
              variant={colPanel ? 'default' : 'outline'}
              size="md"
              aria-expanded={colPanel}
              onClick={() => setColPanel((o) => !o)}
            >
              <Columns3 className="h-3.5 w-3.5" />
              {t('pxinv.columns')}
            </Button>
            <AnchoredPanel open={colPanel} anchorEl={colBtn} onClose={() => setColPanel(false)} width={240} label={t('pxinv.columns')}>
              <div className="mb-1 flex items-center gap-2 border-b px-1 pb-1">
                <button type="button" className="text-xs text-primary hover:underline" onClick={() => setCols(allInvColumns())}>
                  {t('pxinv.columns.all')}
                </button>
                <button type="button" className="text-xs text-muted-foreground hover:underline" title={t('pxinv.columns.noneHint')} onClick={() => setCols(['name'])}>
                  {t('pxinv.columns.none')}
                </button>
              </div>
              <div className="max-h-72 space-y-0.5 overflow-auto pr-1">
                {/* 21 colonnes INV_COLUMNS + les 2 extras écran (INV-F7.3 —
                    « Dernier backup » et « Liens », jamais exportées). */}
                {INV_ALL_KEYS.map((key) => {
                  const labelKey = INV_SCREEN_COLUMNS.find((c) => c.key === key)?.labelKey
                    ?? INV_EXTRA_COLUMNS.find((e) => e.key === key)?.labelKey
                    ?? key;
                  return (
                    <label key={key} className="flex items-center gap-2 rounded px-1 py-0.5 text-xs hover:bg-accent">
                      <input
                        type="checkbox"
                        checked={colKeys.includes(key)}
                        disabled={key === 'name'}
                        onChange={(e) => setCols(e.target.checked ? [...colKeys, key] : colKeys.filter((k) => k !== key))}
                      />
                      {t(labelKey)}
                    </label>
                  );
                })}
              </div>
            </AnchoredPanel>
          </div>
          {/* Regroupement (INV-F4.2) — deep-link `group=` (push : l'historique suit
              les changements de vue, cohérent avec les autres filtres C1). */}
          <select
            value={group ?? ''}
            onChange={(e) => onGroupChange(e.target.value)}
            className="h-8 rounded-lg border bg-background px-2 text-xs"
            aria-label={t('pxinv.group')}
          >
            <option value="">{t('pxinv.group.flat')}</option>
            <option value="endpoint">{t('pxinv.group.endpoint')}</option>
            <option value="node">{t('pxinv.group.node')}</option>
            <option value="os">{t('pxinv.group.os')}</option>
            <option value="tag">{t('pxinv.group.tag')}</option>
          </select>
          {/* Filtre « Problèmes » (INV-F3) — deep-link `issues=1` : la vue des
              machines à écarts de conformité est partageable (cohérent INV-C C1). */}
          <Button
            variant={issuesOnly ? 'default' : 'outline'}
            size="md"
            aria-pressed={issuesOnly}
            onClick={() => setSearchParams((p) => {
              if (issuesOnly) p.delete('issues');
              else p.set('issues', '1');
              return p;
            }, { replace: true })}
          >
            <ShieldAlert className="h-3.5 w-3.5" />
            {t('pxinv.problems', { n: compliance.size })}
          </Button>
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
            <option value="xls">{t('pxinv.export.xls')}</option>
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
              filters: scope === 'view' ? filter : undefined,
              scope: { shown: exportVms.length, total: allVms.length },
              sort,
              // Conformité (INV-F3.3) — findings calculés sur le parc COMPLET
              // (doublures évaluées intra + inter-endpoints même hors sous-ensemble exporté).
              compliance,
              // Choix des colonnes (INV-F1.1) — le CSV suit l'écran (conformité en FIN).
              columns: colKeys,
              // Regroupement (INV-F4.3) — TXT blocs + sous-totaux, CSV colonne
              // « Groupement » en première, JSON écho groupBy.
              group,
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

      {/* 58c INV-F6 (plan 58) — exports programmés : config add-only + artefacts. */}
      <details className="rounded-xl border bg-card p-3">
        <summary className="cursor-pointer text-xs font-semibold">{t('pxinv.sched.title')}</summary>
        {sched && (
          <div className="mt-2 flex flex-wrap items-center gap-3 text-xs">
            <label className="inline-flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={sched.enabled}
                onChange={(e) => saveSched({ enabled: e.target.checked })}
                className="h-3.5 w-3.5 accent-primary"
              />
              {t('pxinv.sched.enabled')}
            </label>
            <label className="inline-flex items-center gap-1.5">
              {t('pxinv.sched.interval')}
              <input
                type="number"
                min={1}
                max={720}
                defaultValue={sched.intervalHours}
                onBlur={(e) => saveSched({ intervalHours: Number(e.target.value) })}
                className="h-7 w-16 rounded-md border bg-background px-1.5 tabular-nums"
              />
            </label>
            <label className="inline-flex items-center gap-1.5">
              {t('pxinv.sched.format')}
              <select
                value={sched.format}
                onChange={(e) => saveSched({ format: e.target.value as 'csv' | 'json' | 'xls' })}
                className="h-7 rounded-md border bg-background px-1.5"
              >
                <option value="csv">CSV</option>
                <option value="json">JSON</option>
                <option value="xls">XLS</option>
              </select>
            </label>
            <Button variant="outline" size="sm" onClick={runNow}>
              {t('pxinv.sched.run')}
            </Button>
          </div>
        )}
        <div className="mt-2 space-y-1">
          {jobs.length > 0 && (
            <div className="text-[11px] font-medium text-muted-foreground">{t('pxinv.sched.jobs')}</div>
          )}
          {jobs.map((j) => (
            <div key={j.id} className="flex items-center justify-between gap-2 text-[11px]">
              <span className="truncate">
                <span
                  className={
                    j.status === 'succeeded'
                      ? 'text-ok'
                      : j.status === 'failed'
                        ? 'text-crit'
                        : 'text-muted-foreground'
                  }
                >
                  {j.status}
                </span>
                {j.actor ? ` · ${j.actor}` : ''}
                {j.result?.rows != null ? ` · ${j.result.rows} VMs` : ''}
              </span>
              <span className="shrink-0 tabular-nums text-muted-foreground">
                {j.finishedAt ? new Date(j.finishedAt).toLocaleString() : ''}
              </span>
            </div>
          ))}
          {arts.length === 0 ? (
            <div className="text-[11px] text-muted-foreground">{t('pxinv.sched.empty')}</div>
          ) : (
            arts.map((a) => (
              <div key={a.name} className="flex items-center justify-between gap-2 text-[11px]">
                <a
                  href={`/api/inventory-exports/file?name=${encodeURIComponent(a.name)}`}
                  className="truncate text-primary hover:underline"
                >
                  {a.name}
                </a>
                <span className="shrink-0 tabular-nums text-muted-foreground">
                  {fmtSize(a.size)} · {new Date(a.mtimeMs).toLocaleString()}
                </span>
              </div>
            ))
          )}
        </div>
      </details>

      {/* 58d INV-F5 (plan 58) — historique : diff journalier (A = veille, B = jour). */}
      <details className="rounded-xl border bg-card p-3">
        <summary className="cursor-pointer text-xs font-semibold">{t('pxinv.hist.title')}</summary>
        {histMeta.length === 0 ? (
          <div className="mt-2 text-[11px] text-muted-foreground">{t('pxinv.hist.empty')}</div>
        ) : (
          <>
            <div className="mt-2 flex flex-wrap items-center gap-3 text-xs">
              <label className="inline-flex items-center gap-1.5">
                {t('pxinv.hist.dayA')}
                <select
                  value={histDayA}
                  onChange={(e) => setHistDayA(e.target.value)}
                  className="h-7 rounded-md border bg-background px-1.5"
                >
                  {histMeta.map((m) => (
                    <option key={m.day} value={m.day}>
                      {m.day}
                    </option>
                  ))}
                </select>
              </label>
              <label className="inline-flex items-center gap-1.5">
                {t('pxinv.hist.dayB')}
                <select
                  value={histDayB}
                  onChange={(e) => setHistDayB(e.target.value)}
                  className="h-7 rounded-md border bg-background px-1.5"
                >
                  {histMeta.map((m) => (
                    <option key={m.day} value={m.day}>
                      {m.day}
                    </option>
                  ))}
                </select>
              </label>
              <span className="tabular-nums text-muted-foreground">
                {t('pxinv.hist.total')} {invHistoryKpis(histB).total} · {t('pxinv.hist.qemu')} {invHistoryKpis(histB).qemu} ·{' '}
                {t('pxinv.hist.lxc')} {invHistoryKpis(histB).lxc}
              </span>
            </div>
            {(() => {
              const d = inventoryDiff(histA, histB);
              if (d.added.length === 0 && d.removed.length === 0 && d.changed.length === 0) {
                return <div className="mt-2 text-[11px] text-muted-foreground">{t('pxinv.hist.same')}</div>;
              }
              return (
                <div className="mt-2 space-y-1 text-[11px]">
                  {d.added.map((m) => (
                    <div key={`a${m.vmid}`} className="text-ok">
                      + {m.name} (#{m.vmid})
                    </div>
                  ))}
                  {d.removed.map((m) => (
                    <div key={`r${m.vmid}`} className="text-crit">
                      − {m.name} (#{m.vmid})
                    </div>
                  ))}
                  {d.changed.map((c) => (
                    <div key={`c${c.vmid}`} className="text-warn">
                      ~ {c.after.name} (#{c.vmid}) : {c.fields.join(', ')}
                    </div>
                  ))}
                </div>
              );
            })()}
          </>
        )}
      </details>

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
            vms={visibleRows}
            display={visibleDisplay}
            optionVms={allVms}
            compliance={compliance}
            columns={colKeys}
            backups={backupMap}
            filter={filter}
            onFilterChange={onFilterChange}
            sortKey={sort.key}
            sortDir={sort.dir}
            onSortChange={onSortChange}
          />
          {/* Pagination (INV-C C2) — affichée seulement si la vue filtrée dépasse
              la taille de page choisie. Le sélecteur reste visible (choix possible
              même sous le seuil, ex. passer de 250 à 100). */}
          <div className="flex items-center justify-end gap-2 border-t px-2 py-2 text-xs text-muted-foreground">
            <label className="flex items-center gap-1.5">
              {t('pxinv.pageSize')}
              <select
                value={String(pageSize)}
                onChange={(e) => {
                  const v = e.target.value;
                  setPageSize(v === 'all' ? 'all' : Number(v));
                  setPage(1);
                }}
                className="h-7 rounded-lg border bg-background px-1.5 text-xs"
                aria-label={t('pxinv.pageSize')}
              >
                <option value="100">100</option>
                <option value="250">250</option>
                <option value="all">{t('pxinv.page.all')}</option>
              </select>
            </label>
            {pageSize !== 'all' && rows.length > pageSize && (
              <>
                <Button variant="outline" size="sm" disabled={safePage <= 1} onClick={() => setPage(safePage - 1)}>
                  {t('pxinv.pagePrev')}
                </Button>
                <span>{t('pxinv.pageOf', { page: safePage, pages: pageCount })}</span>
                <Button variant="outline" size="sm" disabled={safePage >= pageCount} onClick={() => setPage(safePage + 1)}>
                  {t('pxinv.pageNext')}
                </Button>
              </>
            )}
          </div>
        </div>
      )}

      {data && dataAt != null && (
        // INV-C C3 : role=status + aria-live=polite — le compteur « X / Y VM affichées »
        // est annoncé par les lecteurs d'écran après chaque filtrage.
        <p role="status" aria-live="polite" className="text-xs text-muted-foreground">
          {t('pxinv.dataFrom', { at: new Date(dataAt).toLocaleString() })}
          {' · '}
          {t('pxinv.shown', { shown, total: allVms.length })}
        </p>
      )}
    </div>
  );
}
