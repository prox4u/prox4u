import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { EChartsOption } from 'echarts';
import {
  DRIFT_CATEGORIES,
  DRIFT_SEVERITY_ORDER,
  buildCsv,
  driftCategoryChartData,
  driftObjectOf,
  driftRevertHint,
  driftSeverity,
  vmLink,
  type DriftCategory,
  type DriftDiff,
  type DriftSeverity,
} from '@prox4u/shared';
import { fetchConfigDriftDetail, fetchConfigDriftSummary, postConfigDriftAccept, postConfigDriftBaseline, type ConfigDriftDetail, type ConfigDriftSummary } from '../../../core/api/apiClient';
import { useMulti } from '../../../core/data/use-endpoint';
import { useAuth } from '../../../store/auth';
import { Badge } from '../../../components/ui/badge';
import { Button } from '../../../components/ui/button';
import { Card, CardContent } from '../../../components/ui/card';
import { CollapsibleSection, COLLAPSE_THRESHOLD } from '../../../components/ui/collapsible-section';
import { Input, Select } from '../../../components/ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../../components/ui/table';
import { SortableHead, toggleSort, type SortState } from '../../../components/ui/sortable-head';
import { VersionBadge } from '../../../components/ui/version-badge';
import { ReportChart } from '../../../components/report/report-chart';
import { PrintHeader } from '../../../components/report/print-header';
import { downloadText, datedFilename } from '../../../lib/download';
import { formatUptime } from '../../../lib/utils';
import { storageDeepLink } from '../../storage/lib/deep-link.js';
// DRF-D3 (plan 52) — onglet « Cohérence » (matrice catégorie × cluster).
import { CoherenceBody } from '../components/coherence-tab';
// DRF-E1 (plan 52) — onglet « Historique » (journal d'événements + attribution).
import { HistoryBody } from '../components/history-tab';
// DRF-E2 (plan 52) — panneau « Fenêtres planifiées » (marquage planned).
import { PlannedWindowsBody } from '../components/planned-windows';
// Plan 71 (DRF-V2/E1) — « Comparer deux dates » (historique borné N=30).
import { SnapshotHistoryBody } from '../components/snapshot-history';
import { AlertTriangle, ChevronLeft, ChevronRight, Download, ExternalLink, FileDiff, Printer, RefreshCw, Search, ShieldCheck, X } from 'lucide-react';

const OP_CLASS: Record<DriftDiff['op'], string> = {
  added: 'text-ok border-ok/40 bg-ok/10',
  removed: 'text-crit border-crit/40 bg-crit/10',
  changed: 'text-warn border-warn/40 bg-warn/10',
  // D4 (plan 29) : règle firewall réordonnée — changement de sécurité réel.
  moved: 'text-primary border-primary/40 bg-primary/10',
};
const OP_GLYPH: Record<DriftDiff['op'], string> = { added: '+', removed: '−', changed: '~', moved: '⇄' };

const SEV_TONE: Record<DriftSeverity, 'crit' | 'warn' | 'default'> = { crit: 'crit', medium: 'warn', low: 'default' };
const SEV_CHIP: Record<DriftSeverity, string> = {
  crit: 'border-crit/40 bg-crit/10 text-crit',
  medium: 'border-warn/40 bg-warn/10 text-warn',
  low: 'border-border bg-secondary/50 text-muted-foreground',
};

type DriftSortKey = 'path' | 'category' | 'sev' | 'firstSeen';

/** DRF-D1 (plan 52) — clés de tri du tableau « Tous les clusters » (SortableHead). */
type ClusterSortKey = 'name' | 'crit' | 'medium' | 'low' | 'total' | 'baselineAge' | 'lastSnapshot' | 'lastEvent';

/** Écart enrichi (gravité + objet pré-calculés une fois — tri/filtrage/regroupement). */
interface DriftRow {
  d: DriftDiff;
  sev: DriftSeverity;
  obj: ReturnType<typeof driftObjectOf>;
}

function fmtDateTime(t: number | null): string {
  if (t == null) return '—';
  return new Date(t).toLocaleString(undefined, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function trunc(s: string, max = 60): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** JSON mis en forme pour le panneau avant/après (chaîne non-JSON rendue telle quelle). */
function pretty(v: string): string {
  try {
    return JSON.stringify(JSON.parse(v), null, 2);
  } catch {
    return v;
  }
}

type T = (k: string, o?: Record<string, unknown>) => string;

/** Âge relatif (« il y a N min / h / j ») — DRF-B. */
function fmtAgoOf(tms: number | null, t: T): string {
  if (tms == null) return '—';
  const min = Math.max(0, Math.round((Date.now() - tms) / 60_000));
  if (min < 60) return t('drift.ago.min', { n: min });
  const h = Math.round(min / 60);
  if (h < 48) return t('drift.ago.hours', { n: h });
  return t('drift.ago.days', { n: Math.round(h / 24) });
}

/**
 * Ligne d'écart (les deux vues) — cliquable à la souris ET au clavier
 * (pattern STO-C : role=button, tabIndex, Entrée/Espace). Composant de module
 * (pas imbriqué dans la page) : pas de remontage à chaque rendu → le focus
 * clavier survit à la sélection.
 *
 * DRF-C/C1 (plan 33) — `onCheck` posé (ADMIN uniquement) : case à cocher en
 * première colonne pour l'acceptation à l'unité (« Accepter la sélection »).
 * Le clic sur la case NE sélectionne pas la ligne (stopPropagation).
 */
function DiffRow({ r, showCategory, isSel, onSelect, t, checked, onCheck }: { r: DriftRow; showCategory: boolean; isSel: boolean; onSelect: (d: DriftDiff) => void; t: T; checked?: boolean; onCheck?: (d: DriftDiff) => void }) {
  // 61 DRF-G (plan 61) — aide au retour arrière : hint PUR (whitelist stricte,
  // échappement) — commande copiable, JAMAIS exécutée (« à vérifier »).
  const hint = useMemo(() => driftRevertHint(r.d), [r.d]);
  const [copied, setCopied] = useState(false);
  const copyHint = () => {
    if (hint.kind !== 'command') return;
    void navigator.clipboard.writeText(hint.command ?? '').then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };
  return (
    <tr
      role="button"
      tabIndex={0}
      aria-expanded={isSel}
      onClick={() => onSelect(r.d)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelect(r.d);
        }
      }}
      className={`cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring ${isSel ? 'bg-primary/10' : 'hover:bg-primary/5'}`}
      title={t('drift.detail.title')}
    >
      {onCheck && (
        <td className="w-8 px-3 py-1.5">
          <input
            type="checkbox"
            checked={checked ?? false}
            onChange={() => onCheck(r.d)}
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
            aria-label={t('drift.accept.check', { path: r.d.path })}
            className="h-3.5 w-3.5 cursor-pointer accent-primary"
          />
        </td>
      )}
      <td className="px-3 py-1.5">
        <span className={`inline-flex h-5 w-5 items-center justify-center rounded border font-mono ${OP_CLASS[r.d.op]}`} title={t(`drift.op.${r.d.op}`)}>
          {OP_GLYPH[r.d.op]}
        </span>
      </td>
      {showCategory && <td className="px-3 py-1.5 text-muted-foreground">{t(`drift.cat.${r.d.category}`)}</td>}
      <td className="px-3 py-1.5">
        <Badge tone={SEV_TONE[r.sev]} className="h-5 px-1.5 text-[10px]">
          {t(`drift.sev.${r.sev}`)}
        </Badge>
      </td>
      <td className="max-w-[260px] px-3 py-1.5 font-mono" title={r.d.planned === true ? `${r.d.path} — ${t('drift.planned.title')}` : r.d.path}>
        {/* DRF-E2 (plan 52 — D10) — écart apparu dans une fenêtre de maintenance
            active : badge « planifié » (non compté par la métrique config_drift). */}
        <span className="inline-flex max-w-full items-center gap-1.5 align-middle">
          <span className="truncate">{r.d.path}</span>
          {r.d.planned === true && (
            <Badge tone="default" className="shrink-0 px-1.5 py-0 text-[9px] font-normal" title={t('drift.planned.title')}>
              {t('drift.planned.badge')}
            </Badge>
          )}
        </span>
      </td>
      <td className="max-w-[180px] truncate px-3 py-1.5 font-mono text-muted-foreground" title={r.d.before}>
        {trunc(r.d.before)}
      </td>
      <td className="max-w-[180px] truncate px-3 py-1.5 font-mono" title={r.d.after}>
        {trunc(r.d.after)}
        </td>
      <td className="whitespace-nowrap px-3 py-1.5 text-muted-foreground" title={fmtDateTime(r.d.firstSeenAt ?? null)}>
        {r.d.firstSeenAt != null ? fmtAgoOf(r.d.firstSeenAt, t) : '—'}
      </td>
      <td className="px-3 py-1.5 text-muted-foreground">{r.d.node ?? '—'}</td>
      {/* 61 DRF-G (plan 61) — retour arrière : commande copiable (jamais
          exécutée) ou « retour manuel » si hors whitelist. */}
      <td className="whitespace-nowrap px-3 py-1.5">
        {hint.kind === 'command' ? (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              copyHint();
            }}
            onKeyDown={(e) => e.stopPropagation()}
            className="max-w-[220px] truncate rounded border px-1.5 py-0.5 font-mono text-[10px] hover:bg-accent"
            title={`${hint.command} — ${t('drift.revert.verify')}`}
          >
            {copied ? t('drift.revert.copied') : t('drift.revert.copy')}
          </button>
        ) : (
          <span className="text-[10px] text-muted-foreground" title={t(`drift.revert.manual.${hint.reason ?? ''}`)}>
            {t('drift.revert.manual')}
          </span>
        )}
      </td>
    </tr>
  );
}

/**
 * Dérive de configuration v2 — DRF-B (plan 32, phase 4), au-dessus du moteur
 * DRF-A inchangé (poller, store, routes) : zéro changement serveur.
 *
 * Apports vs v1 : état dans l'URL (`?ep/cat/q/sev/view` — vue partageable),
 * recherche sur chemin/valeurs, gravité `driftSeverity` (badge + tri + filtre
 * `?sev=`), tri accessible (`SortableHead`), pagination, **vue par objet**
 * (regroupements repliables + liens VM/Stockage), **avant/après côte à côte**
 * (JSON mis en forme), export CSV/JSON de la vue filtrée, confirmation de
 * référence EN LIGNE (nom + décompte — plus de `window.confirm`), âge relatif
 * de la référence et du dernier instantané, colonnes « gravité » et « apparu le »
 * (`firstSeenAt` déjà fusionné par le poller — D6-lite).
 *
 * La surcharge `drift.json` des seuils de gravité et la métrique d'alarme
 * `config_drift_critical` restent hors périmètre DRF-C (Phase 6). DRF-C (plan
 * 33) livre : exclusions `drift.json` (chip « N exclusions actives ») et
 * acceptation À L'UNITÉ (cases par écart — admin — + « Accepter la sélection »
 * avec confirmation R8-like et commentaire tracé).
 *
 * DRF-D1 (plan 52, 2026-12-27) : vue **« Tous les clusters »** en tête de page —
 * tableau cluster = compteurs par gravité, total réel, âge de la référence,
 * dernier instantané, partiel, dernier événement (clic ligne → `?ep=` ; résumé
 * `/api/config-drift` enrichi ADD-ONLY — compteurs gravité optionnels avant
 * relance serveur → « — »).
 */
export function DriftPage() {
  const { t } = useTranslation();
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  // useMulti() + useMemo : la dérivation `?? []` DOIT vivre hors du sélecteur
  // zustand (nouvelle référence à chaque appel = boucle de rendu infinie —
  // React #185), cf. pattern topbar.tsx.
  const multi = useMulti();
  const endpoints = useMemo(() => multi?.endpoints ?? [], [multi]);

  // --- État dans l'URL (vue partageable) ---------------------------------------
  const [sp, setSp] = useSearchParams();
  const epParam = sp.get('ep') ?? '';
  const catParam = sp.get('cat') ?? '';
  const q = sp.get('q') ?? '';
  const sevParam = sp.get('sev') ?? '';
  const viewParam = sp.get('view') ?? '';
  // Valeurs validées (une URL modifiée à la main ne doit pas casser la page).
  const cat: DriftCategory | '' = (DRIFT_CATEGORIES as string[]).includes(catParam) ? (catParam as DriftCategory) : '';
  const sev: DriftSeverity | '' = sevParam === 'crit' || sevParam === 'medium' || sevParam === 'low' ? sevParam : '';
  const view: 'list' | 'object' = viewParam === 'object' ? 'object' : 'list';
  // DRF-E2 (plan 52 — D10) — filtre « planifiés » (?planned=1) : n'affiche que
  // les écarts marqués planned (apparus dans une fenêtre de maintenance
  // active — non comptés par la métrique config_drift).
  const plannedParam = sp.get('planned') ?? '';
  const plannedOnly = plannedParam === '1';
  // DRF-D3/E1 (plan 52) — onglets de la page : « Écarts » (défaut — contenu
  // historique inchangé) / « Cohérence » (?tab=coherence — matrice
  // inter-clusters DRF-D3) / « Historique » (?tab=history — journal
  // d'événements + attribution DRF-E1). `patch()` préserve les params
  // existants : ?tab= cohabite avec ?ep/cat/q/sev/view.
  const tabParam = sp.get('tab') ?? '';
  const tab: 'ecarts' | 'coherence' | 'history' = tabParam === 'coherence' ? 'coherence' : tabParam === 'history' ? 'history' : 'ecarts';
  const setTab = (v: 'ecarts' | 'coherence' | 'history') => {
    const next = new URLSearchParams(sp);
    if (v === 'ecarts') next.delete('tab');
    else next.set('tab', v);
    setSp(next, { replace: true });
  };

  const [sort, setSort] = useState<SortState<DriftSortKey>>({ key: 'firstSeen', dir: 'desc' });
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [selected, setSelected] = useState<DriftDiff | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [detail, setDetail] = useState<ConfigDriftDetail | null>(null);
  const [summaryCounts, setSummaryCounts] = useState<Record<string, number>>({});
  // DRF-D1 (plan 52) — résumé COMPLET (enrichissements add-only : severityCounts,
  // diffTotal, partial, baselineAgeSec, lastEventAt) + tri du tableau clusters.
  const [summaryData, setSummaryData] = useState<ConfigDriftSummary | null>(null);
  const [clusterSort, setClusterSort] = useState<SortState<ClusterSortKey>>({ key: 'name', dir: 'asc' });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [baselineMsg, setBaselineMsg] = useState<{ ok: boolean; text: string } | null>(null);
  // DRF-C/C1 (plan 33) — acceptation à l'unité : cases cochées (clés path+after),
  // panneau de confirmation R8-like + commentaire optionnel (tracé audit + journal).
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [acceptOpen, setAcceptOpen] = useState(false);
  const [acceptComment, setAcceptComment] = useState('');

  const target = endpoints.some((e) => e.id === epParam) ? epParam : endpoints[0]?.id ?? '';

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [sum, det] = await Promise.all([
        fetchConfigDriftSummary(),
        target ? fetchConfigDriftDetail(target) : Promise.resolve(null),
      ]);
      setSummaryCounts(Object.fromEntries(sum.endpoints.map((e) => [e.endpointId, e.diffCount])));
      setSummaryData(sum);
      setDetail(det);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [target]);

  useEffect(() => {
    void load();
  }, [load]);

  // DRF-D1 (plan 52) — lignes du tableau « Tous les clusters » : une ligne par
  // endpoint du résumé (nom depuis la liste des endpoints). Compteurs gravité
  // OPTIONNELS (serveur avant relance → résumé legacy → « — ») ; tri : nulls
  // (âge/snapshot/événement inconnus) TOUJOURS en fin de liste, quel que soit
  // le sens (contrat partagé avec les autres tableaux de l'app).
  const clusterRows = useMemo(() => {
    const nameOf = (id: string) => endpoints.find((e) => e.id === id)?.name ?? id;
    const rows = (summaryData?.endpoints ?? []).map((e) => ({
      ep: e,
      name: nameOf(e.endpointId),
      total: e.diffTotal ?? e.diffCount,
    }));
    const dir = clusterSort.dir === 'asc' ? 1 : -1;
    const num = (r: (typeof rows)[number], key: ClusterSortKey): number | null => {
      if (key === 'crit' || key === 'medium' || key === 'low') return r.ep.severityCounts?.[key] ?? null;
      if (key === 'total') return r.total;
      if (key === 'baselineAge') return r.ep.hasBaseline ? r.ep.baselineAgeSec ?? null : null;
      if (key === 'lastSnapshot') return r.ep.lastSnapshotAt;
      if (key === 'lastEvent') return r.ep.lastEventAt ?? null;
      return null;
    };
    return [...rows].sort((a, b) => {
      if (clusterSort.key === 'name') return a.name.localeCompare(b.name) * dir;
      const av = num(a, clusterSort.key);
      const bv = num(b, clusterSort.key);
      if (av == null && bv == null) return 0;
      if (av == null) return 1;
      if (bv == null) return -1;
      return (av - bv) * dir;
    });
  }, [summaryData, endpoints, clusterSort]);

  /** Patche l'URL (replace — pas de spam d'historique) et réinitialise la vue. */
  const patch = useCallback(
    (p: Record<string, string>) => {
      const next = new URLSearchParams(sp);
      for (const [k, v] of Object.entries(p)) {
        if (v === '') next.delete(k);
        else next.set(k, v);
      }
      setSp(next, { replace: true });
      setPage(1);
      setSelected(null);
      setConfirmOpen(false);
      setChecked(new Set()); // DRF-C — la sélection d'acceptation est propre à la vue
      setAcceptOpen(false);
    },
    [sp, setSp],
  );

  const diffs = detail?.diffs ?? [];
  // Gravité + objet pré-calculés UNE fois par données (tri/filtrage/regroupement
  // les réutilisent — driftSeverity/driftObjectOf sont purs mais pas mémoïsés).
  const rows = useMemo<DriftRow[]>(() => diffs.map((d) => ({ d, sev: driftSeverity(d.path, d.category), obj: driftObjectOf(d.path) })), [diffs]);

  const filtered = useMemo(() => {
    const ql = q.trim().toLowerCase();
    return rows.filter(
      (r) =>
        (cat === '' || r.d.category === cat) &&
        (sev === '' || r.sev === sev) &&
        // DRF-E2 — filtre « planifiés » (?planned=1) : uniquement les écarts
        // marqués planned (fenêtre de maintenance active à l'observation).
        (!plannedOnly || r.d.planned === true) &&
        (ql === '' || r.d.path.toLowerCase().includes(ql) || r.d.before.toLowerCase().includes(ql) || r.d.after.toLowerCase().includes(ql)),
    );
  }, [rows, cat, sev, q, plannedOnly]);

  // DRF-E2 — nombre d'écarts planifiés (compteur du bouton de filtre).
  const plannedCount = useMemo(() => rows.filter((r) => r.d.planned === true).length, [rows]);

  const sorted = useMemo(() => {
    const cmp = (a: DriftRow, b: DriftRow): number => {
      let r = 0;
      if (sort.key === 'path') r = a.d.path.localeCompare(b.d.path);
      else if (sort.key === 'category') r = a.d.category.localeCompare(b.d.category) || a.d.path.localeCompare(b.d.path);
      else if (sort.key === 'sev') r = DRIFT_SEVERITY_ORDER[a.sev] - DRIFT_SEVERITY_ORDER[b.sev] || a.d.path.localeCompare(b.d.path);
      else r = (a.d.firstSeenAt ?? 0) - (b.d.firstSeenAt ?? 0);
      return sort.dir === 'asc' ? r : -r;
    };
    return [...filtered].sort(cmp);
  }, [filtered, sort]);

  // Pagination (vue liste uniquement — la vue objet groupe tout).
  const totalPages = Math.max(1, Math.ceil(sorted.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const paged = view === 'list' ? sorted.slice((safePage - 1) * pageSize, safePage * pageSize) : sorted;

  // Vue objet : regroupements par `driftObjectOf().key`, triés par libellé.
  const groups = useMemo(() => {
    const m = new Map<string, { label: string; vmid?: number; datastore?: string; rows: DriftRow[] }>();
    for (const r of sorted) {
      const g = m.get(r.obj.key) ?? { label: r.obj.label, vmid: r.obj.vmid, datastore: r.obj.datastore, rows: [] };
      g.rows.push(r);
      m.set(r.obj.key, g);
    }
    return [...m.values()].sort((a, b) => a.label.localeCompare(b.label));
  }, [sorted]);

  // Compteurs de gravité sur TOUS les écarts (les chips filtrent, pas comptent).
  const sevCounts = useMemo(() => {
    const c: Record<DriftSeverity, number> = { crit: 0, medium: 0, low: 0 };
    for (const r of rows) c[r.sev] += 1;
    return c;
  }, [rows]);

  const catsWithCounts: DriftCategory[] = useMemo(() => {
    const counts = detail?.counts ?? {};
    return (detail?.categories ?? []).filter((c) => (counts[c] ?? 0) > 0);
  }, [detail]);

  const endpointName = endpoints.find((e) => e.id === target)?.name ?? target;
  const totalDiffs = detail?.diffTotal ?? diffs.length;
  const filtersActive = cat !== '' || sev !== '' || q.trim() !== '';

  const fmtAgo = (tms: number | null): string => fmtAgoOf(tms, t);
  const isSelected = (d: DriftDiff): boolean => selected !== null && selected.path === d.path && selected.after === d.after;
  const toggleSelect = (d: DriftDiff) => setSelected(isSelected(d) ? null : d);

  // --- Graphique du rapport (G6 #59) — diffs par catégorie ---------------------
  const driftChartOption = useMemo<EChartsOption | null>(() => {
    if (!detail || !detail.hasBaseline || detail.diffs.length === 0) return null;
    const d = driftCategoryChartData(detail.diffs);
    return {
      tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
      grid: { left: 8, right: 16, top: 24, bottom: 8, containLabel: true },
      xAxis: { type: 'category', data: d.labels.map((l) => t(`drift.cat.${l}`)), axisLabel: { fontSize: 10 } },
      yAxis: { type: 'value', minInterval: 1, axisLabel: { fontSize: 10 } },
      series: [{ type: 'bar', data: d.counts, itemStyle: { color: '#3b82f6' }, barMaxWidth: 40 }],
    };
  }, [detail, t]);

  // --- Exports de la vue FILTRÉE -------------------------------------------------
  const exportCsv = () => {
    const csv =
      '\ufeff' +
      buildCsv([
        [t('drift.col.op'), t('drift.col.category'), t('drift.col.sev'), t('drift.col.path'), t('drift.col.before'), t('drift.col.after'), t('drift.col.firstSeen'), t('drift.col.node')],
        ...sorted.map(({ d, sev: s }) => [
          d.op,
          t(`drift.cat.${d.category}`),
          t(`drift.sev.${s}`),
          d.path,
          d.before,
          d.after,
          d.firstSeenAt != null ? fmtDateTime(d.firstSeenAt) : '',
          d.node ?? '',
        ]),
      ]);
    downloadText(csv, datedFilename('config-drift', 'csv'), 'text/csv;charset=utf-8');
  };

  const exportJson = () => {
    const payload = {
      exportedAt: new Date().toISOString(),
      endpoint: target,
      endpointName,
      baselineAt: detail?.baselineAt ?? null,
      lastSnapshotAt: detail?.lastSnapshotAt ?? null,
      diffTotal: totalDiffs,
      filters: { cat: cat || null, sev: sev || null, q: q || null, view },
      diffs: sorted.map(({ d }) => d),
    };
    downloadText(JSON.stringify(payload, null, 2), datedFilename('config-drift', 'json'), 'application/json');
  };

  const confirmBaseline = async () => {
    if (!target) return;
    setBaselineMsg(null);
    try {
      const res = await postConfigDriftBaseline(target);
      setBaselineMsg({ ok: res.ok, text: res.message });
      setConfirmOpen(false);
      void load();
    } catch (e) {
      setBaselineMsg({ ok: false, text: (e as Error).message });
    }
  };

  // --- DRF-C/C1 : acceptation à l'unité ---------------------------------------------
  // Clé stable d'un écart (path + valeur après — comme `isSelected`) ; les écarts
  // cochés sont DÉDUITS des diffs courants (un rechargement ne laisse pas de clé
  // orpheline). Chemins dédoublonnés côté client (la route re-dédoublonne).
  const diffKey = (d: DriftDiff): string => `${d.path}\u0000${d.after}`;
  const toggleCheck = (d: DriftDiff) =>
    setChecked((prev) => {
      const next = new Set(prev);
      const k = diffKey(d);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      return next;
    });
  const checkedDiffs = useMemo(() => diffs.filter((d) => checked.has(diffKey(d))), [diffs, checked]);
  const checkedPaths = useMemo(() => [...new Set(checkedDiffs.map((d) => d.path))], [checkedDiffs]);

  const confirmAccept = async () => {
    if (!target || checkedPaths.length === 0) return;
    setBaselineMsg(null);
    try {
      const res = await postConfigDriftAccept(target, checkedPaths, acceptComment.trim() !== '' ? acceptComment.trim() : undefined);
      setBaselineMsg({ ok: res.ok, text: res.message });
      setChecked(new Set());
      setAcceptOpen(false);
      setAcceptComment('');
      setSelected(null);
      void load();
    } catch (e) {
      setBaselineMsg({ ok: false, text: (e as Error).message });
    }
  };

  const onSort = (key: DriftSortKey) => setSort((s) => toggleSort(s, key, key === 'firstSeen' ? 'desc' : 'asc'));
  const sectionLabels = { expand: t('backups.collapse.expand'), collapse: t('backups.collapse.collapse') };

  /** Lien objet (VM / datastore) — rendu À CÔTÉ de la section (un <a> ne peut pas
   *  vivre dans le <button> du titre — HTML interactif dans interactif). */
  const objectLink = (g: { vmid?: number; datastore?: string }): { href: string; label: string } | null => {
    if (g.vmid != null) return { href: vmLink({ endpointId: target, vmid: g.vmid }), label: t('drift.link.vm') };
    if (g.datastore != null) {
      return { href: storageDeepLink(target, g.datastore), label: t('drift.link.storage') };
    }
    return null;
  };

  const tableHead = (showCategory: boolean) => (
    <tr>
      {/* DRF-C/C1 — colonne « accepter » (ADMIN uniquement) : case à cocher par écart. */}
      {isAdmin && (
        <th className="w-8 px-3" scope="col">
          <span className="sr-only">{t('drift.accept.checkColumn')}</span>
        </th>
      )}
      <th className="h-9 px-3 text-left align-middle text-xs font-medium uppercase tracking-wide text-muted-foreground">{t('drift.col.op')}</th>
      {showCategory && <SortableHead label={t('drift.col.category')} sortKey="category" sort={sort} onSort={onSort} />}
      <SortableHead label={t('drift.col.sev')} sortKey="sev" sort={sort} onSort={onSort} initialDir="asc" />
      <SortableHead label={t('drift.col.path')} sortKey="path" sort={sort} onSort={onSort} />
      <th className="h-9 px-3 text-left align-middle text-xs font-medium uppercase tracking-wide text-muted-foreground">{t('drift.col.before')}</th>
      <th className="h-9 px-3 text-left align-middle text-xs font-medium uppercase tracking-wide text-muted-foreground">{t('drift.col.after')}</th>
      <SortableHead label={t('drift.col.firstSeen')} sortKey="firstSeen" sort={sort} onSort={onSort} initialDir="desc" />
      <th className="h-9 px-3 text-left align-middle text-xs font-medium uppercase tracking-wide text-muted-foreground">{t('drift.col.node')}</th>
      {/* 61 DRF-G (plan 61) — colonne retour arrière. */}
      <th className="h-9 px-3 text-left align-middle text-xs font-medium uppercase tracking-wide text-muted-foreground">{t('drift.col.revert')}</th>
    </tr>
  );

  return (
    <div className="space-y-4">
      {/* En-tête de rapport IMPRIMABLE (PDF navigateur — G6 #59) — onglet Écarts. */}
      {tab === 'ecarts' && (
        <PrintHeader
          title={t('drift.title')}
          meta={`${endpointName} — ${t('drift.baselineAt')} : ${fmtDateTime(detail?.baselineAt ?? null)} · ${t('drift.lastSnapshot')} : ${fmtDateTime(detail?.lastSnapshotAt ?? null)}`}
        />
      )}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-lg font-semibold tracking-tight">
            <FileDiff className="h-5 w-5" />
            {t('drift.title')}
            <VersionBadge pluginId="drift_v2" />
          </h1>
          <p className="mt-1 max-w-3xl text-xs leading-relaxed text-muted-foreground">{t('drift.hint')}</p>
        </div>
        {tab === 'ecarts' && (
          <div className="no-print flex items-center gap-2">
            <Button variant="outline" size="md" onClick={() => window.print()} disabled={loading || !target}>
              <Printer className="h-3.5 w-3.5" />
              {t('report.pdf')}
            </Button>
            {isAdmin && (
              <Button variant="outline" size="md" onClick={() => setConfirmOpen((v) => !v)} disabled={loading || !target}>
                <ShieldCheck className="h-3.5 w-3.5" />
                {t('drift.setBaseline')}
              </Button>
            )}
            <Button variant="outline" size="md" onClick={() => void load()} disabled={loading}>
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              {t('drift.refresh')}
            </Button>
          </div>
        )}
      </div>

      {/* DRF-D3 (plan 52) — barre d'onglets : « Écarts » (défaut — contenu
          inchangé) / « Cohérence » (matrice inter-clusters DRF-D3). État dans
          l'URL (?tab=) — vue partageable. */}
      <div className="no-print flex gap-1 border-b" role="tablist" aria-label={t('drift.title')}>
        {(
          [
            ['ecarts', t('drift.tab.ecarts')],
            ['coherence', t('drift.tab.coherence')],
            ['history', t('drift.tab.history')],
          ] as Array<['ecarts' | 'coherence' | 'history', string]>
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            className={`-mb-px border-b-2 px-3 py-1.5 text-xs font-medium transition-colors ${
              tab === id ? 'border-primary text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground'
            }`}
            onClick={() => setTab(id)}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === 'ecarts' && (
        <>
          {/* DRF-D1 (plan 52) — vue « Tous les clusters » (EN TÊTE de page, spéc
              11 §D-1) : une ligne par cluster = compteurs par gravité, total réel,
              âge de la référence, dernier instantané, partiel, dernier événement.
              Clic ligne → détail du cluster (paramètre `?ep=` existant). Tri
              SortableHead (aria-sort) ; « exclusions » = motifs GLOBAUX (drift.json)
              → pied de tableau (les diffs exclus sont filtrés côté poller — pas de
              comptage par cluster). Résumé enrichi add-only : serveur avant relance
              → compteurs gravité « — » (total seul). */}
      {summaryData != null && clusterRows.length > 0 && (
        <CollapsibleSection
          title={<span className="text-xs font-semibold text-foreground">{t('drift.clusters.title')}</span>}
          defaultOpen
          className="no-print"
          labels={sectionLabels}
        >
          <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <SortableHead label={t('drift.clusters.cluster')} sortKey="name" sort={clusterSort} onSort={(k) => setClusterSort(toggleSort(clusterSort, k))} className="pl-3" />
                    <SortableHead label={t('drift.clusters.crit')} sortKey="crit" sort={clusterSort} onSort={(k) => setClusterSort(toggleSort(clusterSort, k))} className="text-right [&_button]:justify-end" />
                    <SortableHead label={t('drift.clusters.medium')} sortKey="medium" sort={clusterSort} onSort={(k) => setClusterSort(toggleSort(clusterSort, k))} className="text-right [&_button]:justify-end" />
                    <SortableHead label={t('drift.clusters.low')} sortKey="low" sort={clusterSort} onSort={(k) => setClusterSort(toggleSort(clusterSort, k))} className="text-right [&_button]:justify-end" />
                    <SortableHead label={t('drift.clusters.total')} sortKey="total" sort={clusterSort} onSort={(k) => setClusterSort(toggleSort(clusterSort, k))} className="text-right [&_button]:justify-end" />
                    <SortableHead label={t('drift.clusters.baselineAge')} sortKey="baselineAge" sort={clusterSort} onSort={(k) => setClusterSort(toggleSort(clusterSort, k))} />
                    <SortableHead label={t('drift.lastSnapshot')} sortKey="lastSnapshot" sort={clusterSort} onSort={(k) => setClusterSort(toggleSort(clusterSort, k))} />
                    <TableHead>{t('drift.clusters.partial')}</TableHead>
                    <SortableHead label={t('drift.clusters.lastEvent')} sortKey="lastEvent" sort={clusterSort} onSort={(k) => setClusterSort(toggleSort(clusterSort, k))} />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {clusterRows.map((r) => (
                    <TableRow
                      key={r.ep.endpointId}
                      className="cursor-pointer"
                      onClick={() => patch({ ep: r.ep.endpointId })}
                      title={t('drift.clusters.rowHint', { name: r.name })}
                    >
                      <TableCell className="pl-3 font-medium">{r.name}</TableCell>
                      <TableCell className="text-right tabular-nums">{r.ep.severityCounts ? r.ep.severityCounts.crit : '—'}</TableCell>
                      <TableCell className="text-right tabular-nums">{r.ep.severityCounts ? r.ep.severityCounts.medium : '—'}</TableCell>
                      <TableCell className="text-right tabular-nums">{r.ep.severityCounts ? r.ep.severityCounts.low : '—'}</TableCell>
                      <TableCell className="text-right font-semibold tabular-nums">
                        {r.total > 0 ? <span className="text-crit">{r.total}</span> : <span className="text-ok">0</span>}
                      </TableCell>
                      <TableCell className="tabular-nums text-muted-foreground">
                        {/* Dégradation legacy (serveur avant relance — résumé sans
                            baselineAgeSec) : « — » et NON « Pas de référence »
                            (qui serait faux si hasBaseline = true). */}
                        {!r.ep.hasBaseline
                          ? t('drift.clusters.noBaseline')
                          : r.ep.baselineAgeSec != null
                            ? formatUptime(r.ep.baselineAgeSec)
                            : '—'}
                      </TableCell>
                      <TableCell className="tabular-nums text-muted-foreground">{fmtDateTime(r.ep.lastSnapshotAt)}</TableCell>
                      <TableCell>
                        {r.ep.partial ? (
                          <Badge tone="warn" className="px-1.5 py-0 text-[10px]" title={t('drift.clusters.partialTitle')}>
                            {t('drift.clusters.partial')}
                          </Badge>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </TableCell>
                      <TableCell className="tabular-nums text-muted-foreground">{fmtDateTime(r.ep.lastEventAt ?? null)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 border-t px-3 py-1.5">
              <span className="text-[11px] text-muted-foreground">{t('drift.clusters.hint')}</span>
              <span className="text-[11px] text-muted-foreground">{t('drift.exclude.active', { n: (summaryData.exclusions ?? []).length })}</span>
            </div>
        </CollapsibleSection>
      )}

      {/* DRF-E2 (plan 52 — D10) — panneau « Fenêtres planifiées » : fenêtres de
          maintenance du cluster sélectionné + création admin (scope cluster →
          les écarts apparus dans la fenêtre sont marqués « planifié », non
          comptés par la métrique config_drift). */}
      {target && <PlannedWindowsBody endpointId={target} endpointName={endpointName} isAdmin={isAdmin} />}

      {/* Plan 71 (DRF-V2/E1) — « Comparer deux dates » : historique borné des
          snapshots du cluster sélectionné + diff serveur entre deux
          instantanés. Add-only (sections existantes inchangées). */}
      {target && <SnapshotHistoryBody endpointId={target} />}

      {baselineMsg && (
        <div className={`rounded-xl border p-3 text-xs ${baselineMsg.ok ? 'border-ok/40 bg-ok/10 text-ok' : 'border-crit/40 bg-crit/10 text-crit'}`}>
          {baselineMsg.text}
        </div>
      )}

      {/* DRF-B : confirmation EN LIGNE (nom de l'endpoint + décompte des écarts
          purgés) — remplace le window.confirm de la v1. */}
      {confirmOpen && isAdmin && (
        <div className="no-print rounded-xl border border-warn/40 bg-warn/10 p-3 text-xs text-warn">
          <div className="font-semibold">{t('drift.baseline.confirmTitle')}</div>
          <p className="mt-1 leading-relaxed">{t('drift.baseline.confirmBody', { name: endpointName, n: totalDiffs })}</p>
          <div className="mt-2 flex gap-2">
            <Button variant="default" size="sm" onClick={() => void confirmBaseline()} disabled={loading}>
              {t('drift.baseline.confirmYes')}
            </Button>
            <Button variant="outline" size="sm" onClick={() => setConfirmOpen(false)}>
              {t('drift.baseline.confirmNo')}
            </Button>
          </div>
        </div>
      )}

      {/* DRF-C/C1 : confirmation EN LIGNE de l'acceptation à l'unité (R8-like) —
          décompte + commentaire optionnel tracé (audit HMAC + journal « accepté »). */}
      {acceptOpen && isAdmin && checkedDiffs.length > 0 && (
        <div className="no-print rounded-xl border border-primary/40 bg-primary/5 p-3 text-xs">
          <div className="font-semibold text-primary">{t('drift.accept.confirmTitle', { n: checkedDiffs.length })}</div>
          <p className="mt-1 leading-relaxed text-muted-foreground">{t('drift.accept.confirmBody', { name: endpointName })}</p>
          <label className="mt-2 block">
            <span className="text-muted-foreground">{t('drift.accept.comment')}</span>
            <Input
              value={acceptComment}
              onChange={(e) => setAcceptComment(e.target.value)}
              maxLength={500}
              className="mt-1"
              placeholder={t('drift.accept.commentPlaceholder')}
            />
          </label>
          {checkedPaths.length !== checkedDiffs.length && (
            <p className="mt-1 text-[11px] text-muted-foreground">{t('drift.accept.pathsNote', { n: checkedPaths.length })}</p>
          )}
          <div className="mt-2 flex gap-2">
            <Button variant="default" size="sm" onClick={() => void confirmAccept()} disabled={loading || checkedPaths.length === 0}>
              {t('drift.accept.yes')}
            </Button>
            <Button variant="outline" size="sm" onClick={() => setAcceptOpen(false)}>
              {t('drift.accept.no')}
            </Button>
          </div>
        </div>
      )}

      <Card className="no-print">
        <CardContent className="grid grid-cols-1 gap-3 pt-4 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <span className="text-xs text-muted-foreground">{t('drift.endpoint')}</span>
            <Select value={target} onChange={(e) => patch({ ep: e.target.value })} className="mt-1" aria-label={t('drift.endpoint')}>
              {endpoints.map((ep) => (
                <option key={ep.id} value={ep.id}>
                  {ep.name} ({summaryCounts[ep.id] ?? 0} {t('drift.diffs')})
                </option>
              ))}
            </Select>
          </div>
          <div>
            <span className="text-xs text-muted-foreground">{t('drift.baselineAt')}</span>
            <div className="mt-1 text-sm font-medium tabular-nums" title={fmtDateTime(detail?.baselineAt ?? null)}>
              {fmtDateTime(detail?.baselineAt ?? null)}
              <span className="ml-1 text-xs font-normal text-muted-foreground">({fmtAgo(detail?.baselineAt ?? null)})</span>
            </div>
          </div>
          <div>
            <span className="text-xs text-muted-foreground">{t('drift.lastSnapshot')}</span>
            <div className="mt-1 text-sm font-medium tabular-nums" title={fmtDateTime(detail?.lastSnapshotAt ?? null)}>
              {fmtDateTime(detail?.lastSnapshotAt ?? null)}
              <span className="ml-1 text-xs font-normal text-muted-foreground">({fmtAgo(detail?.lastSnapshotAt ?? null)})</span>
            </div>
          </div>
          <div>
            <span className="text-xs text-muted-foreground">{t('drift.diffs')}</span>
            <div className="mt-1 text-sm font-medium tabular-nums" title={t('drift.count', { n: totalDiffs })}>
              {totalDiffs}
              <span className="ml-2 text-xs font-normal text-muted-foreground">
                {sevCounts.crit > 0 && <span className="text-crit">{sevCounts.crit} ✗</span>}
                {sevCounts.medium > 0 && <span className="ml-1 text-warn">{sevCounts.medium} ⚠</span>}
                {sevCounts.low > 0 && <span className="ml-1">{sevCounts.low} ·</span>}
              </span>
            </div>
          </div>
        </CardContent>
      </Card>

      {error && <div className="rounded-xl border border-crit/40 bg-crit/10 p-3 text-sm text-crit">{t('drift.error', { msg: error })}</div>}

      {/* D1 (plan 29) — instantané partiel : éléments non lus repris du snapshot
          précédent, EXCUS de la comparaison (aucun faux « tout supprimé »). */}
      {detail?.partial && (detail.partial.categories.length > 0 || detail.partial.vmids.length > 0) && (
        <div className="no-print flex items-start gap-2 rounded-xl border border-warn/40 bg-warn/10 p-3 text-xs text-warn">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>
            {t('drift.partial', {
              cats: detail.partial.categories.map((c) => t(`drift.cat.${c}`)).join(', ') || '—',
              n: detail.partial.vmids.length,
            })}
          </span>
        </div>
      )}

      {detail && !detail.hasBaseline && (
        <div className="rounded-xl border p-4 text-xs text-muted-foreground">{t('drift.emptyNoBaseline')}</div>
      )}

      {detail && detail.hasBaseline && (
        <>
          {/* --- Barre d'outils : recherche, gravité, catégorie, vue, exports --- */}
          <div className="no-print flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden />
              <Input
                value={q}
                onChange={(e) => patch({ q: e.target.value })}
                placeholder={t('drift.search')}
                aria-label={t('drift.search')}
                className="w-56 pl-8"
              />
            </div>

            {/* Gravité (DRF-B/C3 — règles par défaut ; surcharge drift.json au DRF-C). */}
            {(['crit', 'medium', 'low'] as DriftSeverity[]).map(
              (s) =>
                sevCounts[s] > 0 && (
                  <button
                    key={s}
                    type="button"
                    aria-pressed={sev === s}
                    onClick={() => patch({ sev: sev === s ? '' : s })}
                    className={`h-7 rounded-full border px-2 text-xs ${SEV_CHIP[s]} ${sev === s || sev === '' ? '' : 'opacity-50'}`}
                  >
                    {t(`drift.sev.${s}`)} ({sevCounts[s]})
                  </button>
                ),
            )}

            {/* DRF-E2 (plan 52 — D10) — filtre « planifiés » : écarts apparus
                dans une fenêtre de maintenance active (non comptés par la
                métrique config_drift). Affiché seulement s'il y en a. */}
            {plannedCount > 0 && (
              <button
                type="button"
                aria-pressed={plannedOnly}
                onClick={() => patch({ planned: plannedOnly ? '' : '1' })}
                className={`h-7 rounded-full border px-2 text-xs ${plannedOnly ? 'border-primary/40 bg-primary/10' : 'bg-background opacity-60'}`}
                title={t('drift.planned.filterTitle')}
              >
                {t('drift.planned.filter')} ({plannedCount})
              </button>
            )}

            <span className="mx-1 h-5 w-px bg-border" aria-hidden />

            {catsWithCounts.map((c) => (
              <button
                key={c}
                type="button"
                aria-pressed={cat === c}
                onClick={() => patch({ cat: cat === c ? '' : c })}
                className={`h-7 rounded-full border px-2 text-xs ${cat === c || cat === '' ? 'border-primary/40 bg-primary/10' : 'bg-background opacity-50'}`}
              >
                {t(`drift.cat.${c}`)} ({detail.counts[c] ?? 0})
              </button>
            ))}

            <span className="mx-1 h-5 w-px bg-border" aria-hidden />

            {/* Bascule de vue (liste / objet) — persistée dans l'URL. */}
            <div className="flex overflow-hidden rounded-lg border" role="group" aria-label={t('drift.view.list')}>
              {(['list', 'object'] as const).map((v) => (
                <button
                  key={v}
                  type="button"
                  aria-pressed={view === v}
                  onClick={() => patch({ view: v === 'list' ? '' : v })}
                  className={`h-7 px-2.5 text-xs ${view === v ? 'bg-primary/10 font-medium text-primary' : 'text-muted-foreground hover:text-foreground'}`}
                >
                  {t(`drift.view.${v}`)}
                </button>
              ))}
            </div>

            <span className="mx-1 h-5 w-px bg-border" aria-hidden />

            <Button variant="outline" size="sm" onClick={exportCsv} disabled={sorted.length === 0}>
              <Download className="h-3.5 w-3.5" />
              {t('drift.export.csv')}
            </Button>
            <Button variant="outline" size="sm" onClick={exportJson} disabled={sorted.length === 0}>
              <Download className="h-3.5 w-3.5" />
              {t('drift.export.json')}
            </Button>

            {/* DRF-C/C1 — acceptation à l'unité (admin) : la sélection cochée part
                dans la référence (tracé audit + journal « accepté »). */}
            {isAdmin && checkedDiffs.length > 0 && (
              <>
                <span className="mx-1 h-5 w-px bg-border" aria-hidden />
                <Button variant="default" size="sm" onClick={() => setAcceptOpen((v) => !v)} disabled={loading} aria-expanded={acceptOpen}>
                  <ShieldCheck className="h-3.5 w-3.5" />
                  {t('drift.accept.selection', { n: checkedDiffs.length })}
                </Button>
                <button
                  type="button"
                  onClick={() => {
                    setChecked(new Set());
                    setAcceptOpen(false);
                  }}
                  className="text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  {t('drift.accept.clear')}
                </button>
              </>
            )}

            {/* DRF-C/C2 — motifs d'exclusion actifs (drift.json, hot-reload). */}
            {(detail?.exclusions?.length ?? 0) > 0 && (
              <span
                className="ml-auto h-7 self-center rounded-full border bg-secondary/50 px-2 text-xs text-muted-foreground"
                title={detail!.exclusions!.join('\n')}
              >
                {t('drift.exclude.active', { n: detail!.exclusions!.length })}
              </span>
            )}
          </div>

          {/* Compteur annoncé aux technologies d'assistance (changements de filtre). */}
          <div aria-live="polite" className="text-xs text-muted-foreground">
            {filtered.length === 0
              ? filtersActive
                ? t('drift.filterNone')
                : t('drift.empty')
              : totalDiffs > diffs.length && !filtersActive
                ? t('drift.countOf', { n: diffs.length, m: totalDiffs })
                : t('drift.count', { n: filtered.length })}
          </div>

          {/* Graphique du rapport (G6 #59) — diffs par catégorie, imprimé dans le PDF */}
          {driftChartOption && <ReportChart title={t('drift.chart.categories')} option={driftChartOption} height={220} />}

          {/* --- Panneau détail avant/après (côte à côte, JSON mis en forme) --- */}
          {selected && (
            <div role="region" aria-label={t('drift.detail.title')} className="no-print rounded-xl border bg-card p-3 shadow-sm">
              <div className="flex flex-wrap items-center gap-2">
                <span className={`inline-flex h-5 w-5 items-center justify-center rounded border font-mono ${OP_CLASS[selected.op]}`} title={t(`drift.op.${selected.op}`)}>
                  {OP_GLYPH[selected.op]}
                </span>
                <Badge tone={SEV_TONE[driftSeverity(selected.path, selected.category)]} className="h-5 px-1.5 text-[10px]">
                  {t(`drift.sev.${driftSeverity(selected.path, selected.category)}`)}
                </Badge>
                <span className="text-xs text-muted-foreground">{t(`drift.cat.${selected.category}`)}</span>
                <span className="min-w-0 flex-1 truncate font-mono text-xs" title={selected.path}>
                  {selected.path}
                </span>
                {selected.node != null && <span className="text-xs text-muted-foreground">{selected.node}</span>}
                <button
                  type="button"
                  onClick={() => setSelected(null)}
                  aria-label={t('drift.detail.close')}
                  className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
              <div className="mt-2 grid grid-cols-1 gap-3 md:grid-cols-2">
                <div className="min-w-0">
                  <div className="text-xs font-medium text-muted-foreground">{t('drift.detail.before')}</div>
                  <pre className="mt-1 max-h-64 overflow-auto rounded-lg border bg-secondary/30 p-2 text-[11px] leading-relaxed">{pretty(selected.before)}</pre>
                </div>
                <div className="min-w-0">
                  <div className="text-xs font-medium text-muted-foreground">{t('drift.detail.after')}</div>
                  <pre className="mt-1 max-h-64 overflow-auto rounded-lg border bg-secondary/30 p-2 text-[11px] leading-relaxed">{pretty(selected.after)}</pre>
                </div>
              </div>
            </div>
          )}

          {sorted.length === 0 ? (
            <div className="rounded-xl border p-4 text-xs text-muted-foreground">{filtersActive ? t('drift.filterNone') : t('drift.empty')}</div>
          ) : view === 'list' ? (
            <>
              <div className="overflow-x-auto rounded-xl border bg-card">
                <table className="w-full text-left text-xs">
                  <thead className="border-b text-muted-foreground">{tableHead(true)}</thead>
                  <tbody className="divide-y">
                    {paged.map((r, i) => (
                      <DiffRow
                        key={`${r.d.path}-${i}`}
                        r={r}
                        showCategory
                        isSel={isSelected(r.d)}
                        onSelect={toggleSelect}
                        t={t}
                        checked={isAdmin ? checked.has(diffKey(r.d)) : undefined}
                        onCheck={isAdmin ? toggleCheck : undefined}
                      />
                    ))}
                  </tbody>
                </table>
              </div>

              {/* Pagination (50/100/250 par page). */}
              <div className="no-print flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                <div className="flex items-center gap-2">
                  <label className="flex items-center gap-1.5">
                    {t('drift.pageSize')}
                    <Select
                      value={String(pageSize)}
                      onChange={(e) => {
                        setPageSize(Number(e.target.value));
                        setPage(1);
                      }}
                      className="h-7 w-20"
                      aria-label={t('drift.pageSize')}
                    >
                      {[50, 100, 250].map((n) => (
                        <option key={n} value={n}>
                          {n}
                        </option>
                      ))}
                    </Select>
                  </label>
                </div>
                <div className="flex items-center gap-2">
                  <span>
                    {t('drift.pageOf', { page: safePage, pages: totalPages })}
                  </span>
                  <Button variant="outline" size="sm" disabled={safePage <= 1} onClick={() => setPage(safePage - 1)}>
                    <ChevronLeft className="h-3.5 w-3.5" />
                    {t('drift.prev')}
                  </Button>
                  <Button variant="outline" size="sm" disabled={safePage >= totalPages} onClick={() => setPage(safePage + 1)}>
                    {t('drift.next')}
                    <ChevronRight className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
            </>
          ) : (
            /* --- Vue OBJET : un groupe repliable par objet (VM, datastore, zone…) --- */
            <div className="space-y-3">
              {groups.map((g) => {
                const link = objectLink(g);
                return (
                  <div key={g.label} className="relative">
                    {link && (
                      <a
                        href={link.href}
                        title={link.label}
                        className="absolute right-2 top-1.5 z-10 inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-medium text-primary hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                      >
                        <ExternalLink className="h-3 w-3" aria-hidden />
                        {link.label}
                      </a>
                    )}
                    <CollapsibleSection
                      title={g.label}
                      count={g.rows.length}
                      defaultOpen={g.rows.length <= COLLAPSE_THRESHOLD}
                      labels={sectionLabels}
                    >
                      <div className="overflow-x-auto">
                        <table className="w-full text-left text-xs">
                          <thead className="border-b text-muted-foreground">{tableHead(false)}</thead>
                          <tbody className="divide-y">
                            {g.rows.map((r, i) => (
                              <DiffRow
                                key={`${r.d.path}-${i}`}
                                r={r}
                                showCategory={false}
                                isSel={isSelected(r.d)}
                                onSelect={toggleSelect}
                                t={t}
                                checked={isAdmin ? checked.has(diffKey(r.d)) : undefined}
                                onCheck={isAdmin ? toggleCheck : undefined}
                              />
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </CollapsibleSection>
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}
        </>
      )}

      {/* DRF-D3 (plan 52) — onglet « Cohérence » : matrice catégorie × cluster
          (politiques comparables D4 — vm/network/ha jamais comparés), modèle
          cluster OU template, ignore avancé. La comparaison est calculée côté
          SERVEUR (seuls les diffs sortent de l'API). */}
      {tab === 'coherence' && <CoherenceBody endpoints={endpoints} isAdmin={isAdmin} />}

      {/* DRF-E1 (plan 52) — onglet « Historique » : journal d'événements
          (apparu/résolu/accepté — GET /api/config-drift/events, borné) +
          attribution « Probablement » (corrélation tâches PVE, D7). */}
      {tab === 'history' && <HistoryBody endpoints={endpoints} />}
    </div>
  );
}