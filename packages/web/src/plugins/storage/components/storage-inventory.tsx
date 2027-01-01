import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { EChartsOption } from 'echarts';
import type { LineSeriesOption } from 'echarts/charts';
import {
  ArrowDown,
  ArrowUp,
  ChevronRight,
  ChevronsUpDown,
  Database,
  Download,
  FolderOpen,
  HardDrive,
  Layers,
  Network,
  Search,
  type LucideIcon,
} from 'lucide-react';
import {
  addWidget,
  buildStorageInventory,
  buildStorageInventoryAll,
  groupMatches,
  groupStorageHierarchy,
  mergePageConfig,
  removeWidget,
  sortStorageRows,
  storageSeverity,
  usageSeverity,
  type DatastoreHistoryEntry,
  type PveStorageType,
  type Severity,
  type SeverityOrNa,
  type StorageHierarchyGroup,
  type StorageInventoryEndpoint,
  type StorageRowAll,
  type StorageSort,
  type StorageSortKey,
  type WidgetItem,
  csvCell,
} from '@prox4u/shared';
import { fetchStorageDatastoreHistory } from '../../../core/api/apiClient';
import { useOvercommitConfig } from '../../../core/data/use-endpoint';
import { useEChart } from '../../../hooks/use-echart';
import { useTheme } from '../../../store/theme';
import { chartTheme } from '../../../lib/chart-theme';
import { Badge } from '../../../components/ui/badge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../../components/ui/table';
import { cn, formatBytes } from '../../../lib/utils';
import { useUserConfig } from '../../../store/user-config';
import type { CoreWidgetDef } from '../../../core/widgets/types';
import { layoutsEqual } from '../../../core/widgets/types';
import { WidgetGridLayout } from '../../../core/widgets/widget-grid';
import { WidgetLibraryPanel } from '../../../core/widgets/widget-library';
import { WidgetToolbar } from '../../../core/widgets/widget-toolbar';

interface Props {
  endpoints: StorageInventoryEndpoint[];
  endpointNames: Record<string, string>;
  /** 'all' = vue agrégée multi-endpoints · sinon id d'endpoint. */
  view: string;
  onViewChange: (view: string) => void;
  query: string;
  onQueryChange: (q: string) => void;
  /** Type sélectionné dans le déroulé — '' = tous. */
  typeSel: string;
  onTypeChange: (t: string) => void;
  /**
   * Sélection « item exact » (deep-link recherche globale) : clé de ligne
   * `<endpointId>/<datastore>` — la ligne est dépliée, surlignée et scrollée en vue.
   */
  sel?: string;
  /** Portée d'historique des graphiques d'occupation : 1 an (défaut) ou 31 j. */
  range: 'year' | 'month';
  onRangeChange: (r: 'year' | 'month') => void;
}

/** Icône par type de datastore (vue type vCenter). */
const TYPE_ICON: Record<PveStorageType, LucideIcon> = {
  rbd: Database,
  cephfs: Database,
  nfs: Network,
  dir: FolderOpen,
  lvm: HardDrive,
  lvmthin: HardDrive,
  zfs: Layers,
  pbs: Database,
  iscsi: HardDrive,
  cifs: Network,
};

const SEVERITY_TONE: Record<SeverityOrNa, 'ok' | 'warn' | 'crit' | 'default'> = {
  ok: 'ok',
  warn: 'warn',
  crit: 'crit',
  na: 'default',
};

/** Barre de capacité vCenter : fond = total, remplissage = utilisé, teinte = sévérité.
 *  STO-C : `role="progressbar"` + valeur annoncée (capacité inconnue → libellé seul, pas de valuenow). */
function CapacityBar({ pct, sev }: { pct: number; sev: SeverityOrNa }) {
  const { t } = useTranslation();
  const fill = sev === 'crit' ? 'bg-crit' : sev === 'warn' ? 'bg-warn' : sev === 'ok' ? 'bg-ok' : 'bg-muted-foreground/40';
  return (
    <div className="flex items-center gap-2">
      <div
        role="progressbar"
        aria-label={sev === 'na' ? t('storage.na') : t('storage.capacityAria', { pct: Math.round(pct) })}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={sev === 'na' ? undefined : Math.round(pct)}
        className="h-2 min-w-[90px] flex-1 overflow-hidden rounded-full bg-muted"
      >
        <div className={cn('h-full rounded-full transition-all', fill)} style={{ width: `${sev === 'na' ? 0 : pct}%` }} />
      </div>
      <span className="w-9 shrink-0 text-right text-[11px] font-medium tabular-nums">{sev === 'na' ? '—' : `${pct}%`}</span>
    </div>
  );
}

/**
 * Inventaire stockage → VMs (hypervision, vue type vCenter). Une ligne par
 * datastore : barre de capacité colorée, icône de type, nœuds/partagé, contenus,
 * VMs hébergées. Dépliée, liste les VMs dont le disque est sur ce datastore.
 * Recherche + déroulé de type + vue agrégée + export CSV.
 */
/** VMs visibles dans le drill-down avant « Afficher plus » (garde-fou prod). */
const VM_PAGE = 50;

export function StorageInventory({ endpoints, endpointNames, view, onViewChange, query, onQueryChange, typeSel, onTypeChange, sel = '', range, onRangeChange }: Props) {
  const { t } = useTranslation();
  const config = useOvercommitConfig();
  // Déploiement multiple : chaque ligne est indépendante (l'utilisateur contrôle
  // lui-même quel datastore est ouvert — plus aucun rabattage automatique).
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(new Set());
  // Pagination « Afficher plus » par ligne (clé = clé de la ligne).
  const [vmLimits, setVmLimits] = useState<Map<string, number>>(new Map());
  const [sort, setSort] = useState<StorageSort>({ key: 'server', dir: 'asc' });
  // Historique d'occupation + forecast par datastore, indexé par endpointId.
  // Chargement À LA DEMANDE (STO-A) : l'historique d'un endpoint n'est récupéré
  // qu'à la première ouverture d'une de ses lignes — plus de Promise.all sur tous
  // les endpoints au montage (2 requêtes InfluxDB en fan-out par endpoint même
  // jamais déplié, et un seul échec rejetait le bloc en silence). Les erreurs sont
  // isolées par endpoint. Les refs évitent toute closure périmée dans le fetch.
  const [history, setHistory] = useState<Record<string, DatastoreHistoryEntry[]>>({});
  const isAll = view === 'all';
  const loadedEndpoints = useRef<Set<string>>(new Set());
  const loadingEndpoints = useRef<Set<string>>(new Set());
  // État visuel des fetches en cours (évite le faux « aucune donnée » pendant le chargement).
  const [loadingIds, setLoadingIds] = useState<Set<string>>(new Set());
  const rangeRef = useRef(range);
  rangeRef.current = range;

  const ensureHistory = useCallback(async (endpointId: string) => {
    if (loadedEndpoints.current.has(endpointId) || loadingEndpoints.current.has(endpointId)) return;
    loadingEndpoints.current.add(endpointId);
    setLoadingIds(new Set(loadingEndpoints.current));
    try {
      const r = await fetchStorageDatastoreHistory(endpointId, rangeRef.current);
      setHistory((m) => ({ ...m, [r.endpointId]: r.datastores }));
    } catch (err) {
      // Erreur isolée : log + marqué chargé pour ne pas boucler à la réouverture.
      console.warn(`storage: historique indisponible pour l'endpoint ${endpointId}`, err);
    } finally {
      loadedEndpoints.current.add(endpointId);
      loadingEndpoints.current.delete(endpointId);
      setLoadingIds(new Set(loadingEndpoints.current));
    }
  }, []);

  const toggleSort = (key: StorageSortKey) =>
    setSort((s) => (s.key === key ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: key === 'capacity' || key === 'volumes' || key === 'vms' || key === 'state' ? 'desc' : 'asc' }));
  const toggleRow = (key: string, endpointId: string) => {
    const willOpen = !expandedKeys.has(key);
    setExpandedKeys((cur) => {
      const next = new Set(cur);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
    // STO-A : chargement de l'historique à l'ouverture (no-op si déjà chargé/en cours).
    if (willOpen) void ensureHistory(endpointId);
  };
  const showMoreVms = (key: string) => setVmLimits((m) => new Map(m).set(key, (m.get(key) ?? VM_PAGE) + VM_PAGE));

  const allRows = useMemo(() => buildStorageInventoryAll(endpoints, endpointNames), [endpoints, endpointNames]);
  const scoped = useMemo<StorageRowAll[]>(() => {
    if (isAll) return allRows;
    const ep = endpoints.find((x) => x.endpointId === view);
    if (!ep) return [];
    const name = endpointNames[ep.endpointId] ?? ep.endpointId;
    return buildStorageInventory(ep.storages, ep.vms).map((r) => ({
      ...r,
      key: `${ep.endpointId}/${r.key}`,
      endpointId: ep.endpointId,
      endpointName: name,
    }));
  }, [isAll, view, endpoints, endpointNames, allRows]);

  // Hiérarchie iSCSI → LVM : HELPER PARTAGÉ (STO-B — groupStorageHierarchy, règle
  // d'appariement unique documentée dans shared/storage-inventory.ts, même règle que
  // buildStorageVolumes du panneau « Volumes physiques »). Un LUN iSCSI (top-level, sans
  // parentStorage) regroupe ses VG enfants (parentStorage = nom du LUN, triés par nom) ;
  // endpoints homonymes : rattachement intra-endpoint ; VG orphelin : abandonné d'aucun
  // groupe (comportement historique). Les groupes sont ensuite filtrés (groupMatches)
  // et triés (sortStorageRows) par leur LUN.
  const groups = useMemo<StorageHierarchyGroup<StorageRowAll>[]>(() => groupStorageHierarchy(scoped), [scoped]);

  // Déroulé : types présents dans la vue courante (LUN + VG enfants, dédoublonnés).
  const typeOptions = useMemo(() => {
    const seen = new Set<PveStorageType>();
    for (const g of groups) {
      seen.add(g.row.type);
      for (const c of g.children) seen.add(c.type);
    }
    return [...seen].sort();
  }, [groups]);

  // Groupes visibles : le LUN OU l'un de ses VG correspond à la recherche / au filtre de type.
  const visibleGroups = useMemo(
    () =>
      sortStorageRows(
        groups.filter((g) => groupMatches(g, query, typeSel)).map((g) => g.row),
        config,
        sort,
      ).map((row) => groups.find((g) => g.row.key === row.key)!),
    [groups, query, typeSel, config, sort],
  );

  // Deep-link « item exact » (?sel=<ep>/<datastore>) : déplier la ligne (LUN ou VG),
  // la surligner et la scrollér en vue. Rejoué quand la liste change (chargé/rafraîchi).
  useEffect(() => {
    if (!sel) return;
    const top = groups.find((g) => g.row.key === sel);
    const parent = top ? undefined : groups.find((g) => g.children.some((c) => c.key === sel));
    if (!top && !parent) return;
    const g = top ?? parent!;
    // STO-A : le deep-link déplie une ligne → l'historique de son endpoint doit
    // aussi être chargé (sinon graphe vide au partage d'URL).
    void ensureHistory(g.row.endpointId);
    setExpandedKeys((cur) => {
      const next = new Set(cur);
      next.add(g.row.key);
      if (!top) next.add(sel);
      return next;
    });
  }, [sel, groups, ensureHistory]);
  useEffect(() => {
    if (!sel) return;
    const el = document.getElementById(`storage-sel-${sel}`);
    el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [sel, visibleGroups]);

  // STO-A : changement de portée (year↔month) → invalider le cache et recharger
  // UNIQUEMENT les endpoints actuellement dépliés (pas tous). Les clés dépliées
  // sont cherchées dans allRows (vue « Tous », clés composées) ET dans groups
  // (vue endpoint, clés simples) — les deux formats coexistent selon la vue.
  // Dépendances volontairement restreintes à [range] : allRows/groups/expandedKeys
  // sont lus depuis la closure du rendu où la portée a changé.
  const rangeFirstRun = useRef(true);
  useEffect(() => {
    if (rangeFirstRun.current) {
      rangeFirstRun.current = false;
      return;
    }
    loadedEndpoints.current.clear();
    loadingEndpoints.current.clear();
    setHistory({});
    setLoadingIds(new Set());
    const eps = new Set<string>();
    for (const r of allRows) if (expandedKeys.has(r.key)) eps.add(r.endpointId);
    for (const gr of groups) {
      if (expandedKeys.has(gr.row.key)) eps.add(gr.row.endpointId);
      for (const c of gr.children) if (expandedKeys.has(c.key)) eps.add(c.endpointId);
    }
    for (const ep of eps) void ensureHistory(ep);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [range]);

  const exportCsv = () => {
    // Inventaire plat : une ligne par VM sur un datastore (le vrai « quoi est stocké où »).
    const header = ['serveur', 'datastore', 'type', 'nature', 'noeud', 'vmid', 'vm', 'noeud_vm', 'disque_octets', 'etat'];
    const lines: string[][] = [];
    const flatRows = visibleGroups.flatMap((g) => [g.row, ...g.children]);
    for (const r of flatRows) {
      for (const v of r.vms) {
        lines.push([
          r.endpointName,
          r.storage,
          r.type,
          r.kind,
          r.nodes.join(' '),
          String(v.vmid),
          v.name,
          v.node,
          String(v.diskBytes),
          v.status,
        ]);
      }
    }
    const csv = [header, ...lines].map((l) => l.map(csvCell).join(',')).join('\n');
    const url = URL.createObjectURL(new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `inventaire-stockage-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="rounded-xl border bg-card">
      {/* En-tête : vue · déroulé type · recherche · export */}
      <div className="flex flex-wrap items-center gap-2 border-b p-3">
        <div className="flex rounded-lg border p-0.5">
          <button
            onClick={() => onViewChange('all')}
            className={cn(
              'rounded-md px-3 py-1.5 text-xs font-medium transition-colors',
              isAll ? 'bg-primary/10 text-primary' : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {t('storage.view.all')}
          </button>
          {endpoints.map((ep) => (
            <button
              key={ep.endpointId}
              onClick={() => onViewChange(ep.endpointId)}
              className={cn(
                'rounded-md px-3 py-1.5 text-xs font-medium transition-colors',
                view === ep.endpointId ? 'bg-primary/10 text-primary' : 'text-muted-foreground hover:text-foreground',
              )}
            >
              {endpointNames[ep.endpointId] ?? ep.endpointId}
            </button>
          ))}
        </div>

        <select
          value={typeSel}
          onChange={(e) => onTypeChange(e.target.value)}
          aria-label={t('storage.col.type')}
          className="max-w-[200px] rounded-md border bg-card px-2 py-1.5 text-xs font-medium text-foreground"
        >
          <option value="">{t('storage.select.all')}</option>
          {typeOptions.map((ty) => (
            <option key={ty} value={ty}>
              {t(`storage.type.${ty}`)}
            </option>
          ))}
        </select>

        {/* Portée d'historique des graphiques d'occupation (drill-down). */}
        <div className="flex rounded-lg border p-0.5" role="group" aria-label={t('storage.range.label')}>
          {(['year', 'month'] as const).map((r) => (
            <button
              key={r}
              onClick={() => onRangeChange(r)}
              className={cn(
                'rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors',
                range === r ? 'bg-primary/10 text-primary' : 'text-muted-foreground hover:text-foreground',
              )}
            >
              {t(r === 'year' ? 'storage.range.year' : 'storage.range.month')}
            </button>
          ))}
        </div>

        <div className="relative min-w-[200px] flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <input
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            placeholder={t('storage.search.placeholder')}
            className="w-full rounded-md border bg-background py-1.5 pl-8 pr-2.5 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
          />
        </div>

        <button
          onClick={exportCsv}
          disabled={!visibleGroups.some((g) => g.row.vms.length > 0 || g.children.some((c) => c.vms.length > 0))}
          className="flex items-center gap-1.5 rounded-md border bg-card px-2.5 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
        >
          <Download className="h-3 w-3" />
          {t('storage.export')}
        </button>
      </div>

      {/* Tableau (hiérarchie iSCSI → LVM : LUN parent dépliable, VG enfants indentés) */}
      {visibleGroups.length === 0 ? (
        <div className="p-6 text-center text-xs text-muted-foreground">{t('storage.empty')}</div>
      ) : (
        <Table>
          <TableHeader>
            <tr>
              <th className="w-6" />
              <SortHead label={t('storage.col.server')} sortKey="server" sort={sort} onSort={toggleSort} />
              <SortHead label={t('storage.col.datastore')} sortKey="datastore" sort={sort} onSort={toggleSort} />
              <SortHead label={t('storage.col.type')} sortKey="type" sort={sort} onSort={toggleSort} />
              <TableHead>{t('storage.col.node')}</TableHead>
              <SortHead label={t('storage.col.capacity')} sortKey="capacity" sort={sort} onSort={toggleSort} className="w-[240px]" />
              <SortHead label={t('storage.col.volumes')} sortKey="volumes" sort={sort} onSort={toggleSort} className="text-right" align="right" />
              <TableHead>{t('storage.col.content')}</TableHead>
              <SortHead label={t('storage.col.vms')} sortKey="vms" sort={sort} onSort={toggleSort} className="text-right" align="right" />
              <SortHead label={t('storage.col.state')} sortKey="state" sort={sort} onSort={toggleSort} />
            </tr>
          </TableHeader>
          <TableBody>
            {visibleGroups.map((g) => (
              <TopRow
                key={g.row.key}
                group={g}
                selKey={sel}
                expandedKeys={expandedKeys}
                vmLimits={vmLimits}
                history={history}
                loadingIds={loadingIds}
                onShowMore={(key) => showMoreVms(key)}
                onToggle={toggleRow}
              />
            ))}
          </TableBody>
        </Table>
      )}
    </div>
  );
}

/** En-tête de colonne triable : clic = alterner croissant/décroissant. */
function SortHead({
  label,
  sortKey,
  sort,
  onSort,
  className,
  align,
}: {
  label: string;
  sortKey: StorageSortKey;
  sort: StorageSort;
  onSort: (key: StorageSortKey) => void;
  className?: string;
  align?: 'left' | 'right';
}) {
  const active = sort.key === sortKey;
  const Icon = active ? (sort.dir === 'asc' ? ArrowUp : ArrowDown) : ChevronsUpDown;
  return (
    <TableHead className={className}>
      <button
        type="button"
        onClick={() => onSort(sortKey)}
        className={cn(
          'flex w-full items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground',
          align === 'right' && 'justify-end',
        )}
        aria-label={`${label} — ${active ? (sort.dir === 'asc' ? 'tri croissant' : 'tri décroissant') : 'trier'}`}
      >
        {label}
        <Icon className={cn('h-3 w-3 shrink-0', active ? 'text-primary' : 'opacity-40')} />
      </button>
    </TableHead>
  );
}

/**
 * Ligne de la hiérarchie iSCSI → LVM : le LUN (parent) est dépliable. Déplié, il révèle soit
 * ses VG enfants (indentés, chacun dépliable sur ses VMs), soit — s'il n'a pas de VG — le
 * drill-down VMs classique. Les VG enfants sont des lignes complètes indentées sous le LUN.
 */
function TopRow({
  group,
  selKey,
  expandedKeys,
  vmLimits,
  history,
  loadingIds,
  onShowMore,
  onToggle,
}: {
  group: StorageHierarchyGroup<StorageRowAll>;
  /** clé de la ligne surlignée (deep-link ?sel=) — LUN ou VG enfant. */
  selKey?: string;
  expandedKeys: Set<string>;
  vmLimits: Map<string, number>;
  history: Record<string, DatastoreHistoryEntry[]>;
  /** STO-A : endpoints dont l'historique est en cours de fetch (état visuel). */
  loadingIds: Set<string>;
  onShowMore: (key: string) => void;
  onToggle: (key: string, endpointId: string) => void;
}) {
  const config = useOvercommitConfig();
  const { row, children } = group;
  const open = expandedKeys.has(row.key);
  const sev = storageSeverity(row, config);
  const hist = history[row.endpointId]?.find((h) => h.storage === row.storage);
  // Dépliable si VG enfants, ou si VMs, ou si capacité connue : un datastore « local » sans VM
  // (dir ISOs/backups) a bel et bien un graphique Occupation — il doit pouvoir s'ouvrir dessus.
  const expandable = children.length > 0 || row.vms.length > 0 || row.hasCapacity;
  return (
    <>
      <RowCells row={row} sev={sev} open={open} expandable={expandable} indent={false} selKey={selKey} onToggle={() => onToggle(row.key, row.endpointId)} />
      {open &&
        children.map((c) => {
          const cOpen = expandedKeys.has(c.key);
          const cSev = storageSeverity(c, config);
          const cHist = history[c.endpointId]?.find((h) => h.storage === c.storage);
          return (
            <Fragment key={c.key}>
              <RowCells row={c} sev={cSev} open={cOpen} expandable={c.vms.length > 0 || c.hasCapacity} indent selKey={selKey} onToggle={() => onToggle(c.key, c.endpointId)} />
              {cOpen && (
                <VmDrilldown
                  row={c}
                  hist={cHist}
                  loading={loadingIds.has(c.endpointId)}
                  vmLimit={vmLimits.get(c.key) ?? VM_PAGE}
                  onShowMore={() => onShowMore(c.key)}
                />
              )}
            </Fragment>
          );
        })}
      {open && children.length === 0 && (
        <VmDrilldown row={row} hist={hist} loading={loadingIds.has(row.endpointId)} vmLimit={vmLimits.get(row.key) ?? VM_PAGE} onShowMore={() => onShowMore(row.key)} />
      )}
    </>
  );
}

/** Cellules d'une ligne d'inventaire (LUN, VG ou datastore autonome). */
function RowCells({
  row,
  sev,
  open,
  expandable,
  indent,
  selKey,
  onToggle,
}: {
  row: StorageRowAll;
  sev: SeverityOrNa;
  open: boolean;
  expandable: boolean;
  /** true = VG enfant du LUN (indenté sous le parent). */
  indent: boolean;
  /** clé de la ligne surlignée (deep-link ?sel=) — id `storage-sel-<clé>` pour le scroll. */
  selKey?: string;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  const Icon = TYPE_ICON[row.type];
  const selected = selKey !== undefined && selKey !== '' && row.key === selKey;
  // STO-C : ligne dépliable activable au clavier (même pattern que l'inventaire réseau).
  return (
    <TableRow
      id={selected ? `storage-sel-${row.key}` : undefined}
      className={cn(
        expandable && 'cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
        indent && 'bg-muted/10',
        selected && 'bg-primary/10 ring-1 ring-inset ring-primary/40',
      )}
      role={expandable ? 'button' : undefined}
      tabIndex={expandable ? 0 : undefined}
      aria-expanded={expandable ? open : undefined}
      onClick={expandable ? onToggle : undefined}
      onKeyDown={
        expandable
          ? (e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onToggle();
              }
            }
          : undefined
      }
    >
      <TableCell className="w-6 px-1">
        {expandable ? (
          <ChevronRight className={cn('h-3.5 w-3.5 text-muted-foreground transition-transform', open && 'rotate-90')} />
        ) : null}
      </TableCell>
      {/* Ligne enfant (VG sous un LUN) : le serveur est déjà montré par le parent — pas de doublon. */}
      <TableCell className="text-xs text-muted-foreground">{indent ? '' : row.endpointName}</TableCell>
      <TableCell>
        <div className={cn('flex items-center gap-2 text-xs font-medium', indent && 'pl-6')}>
          <Icon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <span>{row.storage}</span>
          {indent && row.parentStorage && (
            <span className="text-[10px] text-muted-foreground">· {t('storage.childOf', { parent: row.parentStorage })}</span>
          )}
        </div>
      </TableCell>
      <TableCell>
        <Badge tone={row.kind === 'shared' ? 'primary' : 'default'}>{t(`storage.type.${row.type}`)}</Badge>
      </TableCell>
      <TableCell className="text-xs text-muted-foreground">
        {row.kind === 'shared' ? (
          <span className="text-primary">{t('storage.kind.shared')}</span>
        ) : (
          row.nodes.join(', ') || '—'
        )}
      </TableCell>
      <TableCell>
        <div className="space-y-0.5">
          <CapacityBar pct={row.pct} sev={sev} />
          <div className="text-[10px] tabular-nums text-muted-foreground">
            {row.hasCapacity ? `${formatBytes(row.used)} / ${formatBytes(row.total)}` : t('storage.na')}
          </div>
        </div>
      </TableCell>
      <TableCell className="text-right font-mono text-[11px] tabular-nums text-muted-foreground">
        {row.diskAllocated > 0 ? formatBytes(row.diskAllocated) : '—'}
      </TableCell>
      <TableCell className="text-[11px] text-muted-foreground">{row.content.join(', ') || '—'}</TableCell>
      <TableCell className="text-right text-xs">
        <span className="font-medium">{row.running + row.stopped}</span>
        <span className="ml-1 text-[10px] text-muted-foreground">
          {t('storage.stats', { running: row.running, stopped: row.stopped })}
        </span>
      </TableCell>
      <TableCell>
        <Badge tone={SEVERITY_TONE[sev]}>{t(`storage.state.${sev}`)}</Badge>
      </TableCell>
    </TableRow>
  );
}

/** Drill-down d'un datastore (LUN sans VG, VG enfant ou datastore autonome) — grille personnalisable. */
function VmDrilldown({
  row,
  hist,
  loading,
  vmLimit,
  onShowMore,
}: {
  row: StorageRowAll;
  hist: DatastoreHistoryEntry | undefined;
  loading?: boolean;
  vmLimit: number;
  onShowMore: () => void;
}) {
  return (
    <tr className="bg-muted/30">
      <td colSpan={10} className="px-6 py-3">
        <DatastoreDrilldownGrid row={row} hist={hist} loading={loading} vmLimit={vmLimit} onShowMore={onShowMore} />
      </td>
    </tr>
  );
}

/** Couleur d'aire/ligne = sévérité de l'occupation courante (cohérent 🟢🟠🔴). */
const SEV_COLOR: Record<Severity, string> = { ok: '#10b981', warn: '#f59e0b', crit: '#ef4444' };
/** Ligne d'allocation : indigo pointillés (comme le graphe ressource du monitor). */
const ALLOC_COLOR = '#6366f1';

/**
 * CORPS du graphe d'occupation du drill-down datastore (widget `storage-occupancy`) —
 * même style que les graphs « monitor » (resource-chart) : ligne colorée par sévérité de
 * l'occupation courante, aire en dégradé, bandes de seuil discrètes, ligne d'allocation
 * indigo pointillée (diskAllocated/total), occupation courante en haut à droite.
 * Vide tant que le poller n'a pas d'historique.
 */
function OccupancyChartBody({ hist, allocPct, loading }: { hist: DatastoreHistoryEntry | undefined; allocPct: number | null; loading?: boolean }) {
  const { t } = useTranslation();
  const config = useOvercommitConfig();
  const theme = useTheme((s) => s.theme);
  const ct = chartTheme(theme);

  // Occupation courante (dernier point) → sévérité → couleur de la ligne.
  const current = hist && hist.points.length > 0 ? (hist.points[hist.points.length - 1].used / hist.points[hist.points.length - 1].total) * 100 : null;
  const sev = current !== null ? usageSeverity(current, config) : 'ok';
  const color = SEV_COLOR[sev];

  const option = useMemo<EChartsOption | null>(() => {
    if (!hist || hist.points.length === 0) return null;
    const data = hist.points.map((p) => [p.time * 1000, Math.round((p.used / p.total) * 1000) / 10]);
    const proj = hist.forecast.projection.map((p) => [p.time * 1000, p.value]);
    const { warnPct, critPct } = config.usage;
    const series: LineSeriesOption[] = [
      {
        name: t('storage.drilldown.occupancy'),
        type: 'line',
        smooth: true,
        symbol: 'none',
        data,
        lineStyle: { width: 2, color },
        itemStyle: { color },
        areaStyle: {
          color: {
            type: 'linear', x: 0, y: 0, x2: 0, y2: 1,
            colorStops: [
              { offset: 0, color: `${color}55` },
              { offset: 1, color: `${color}00` },
            ],
          },
        },
        // bandes de seuils d'usage — fond très discret (style monitor)
        markArea: {
          silent: true,
          data: [
            [{ yAxis: 0, itemStyle: { color: '#10b981', opacity: 0.05 } }, { yAxis: warnPct }],
            [{ yAxis: warnPct, itemStyle: { color: '#f59e0b', opacity: 0.07 } }, { yAxis: critPct }],
            [{ yAxis: critPct, itemStyle: { color: '#ef4444', opacity: 0.08 } }, { yAxis: 100 }],
          ],
        },
        // ligne d'allocation (indigo pointillés) — % du datastore engagé par les disques VMs
        markLine:
          allocPct !== null
            ? {
                silent: true,
                symbol: 'none',
                lineStyle: { type: 'dashed', color: ALLOC_COLOR, width: 1.5 },
                label: { formatter: `${t('res.alloc')} ${Math.round(allocPct)} %`, color: ALLOC_COLOR, fontSize: 10, position: 'insideEndTop' },
                data: [{ yAxis: Math.min(allocPct, 99) }],
              }
            : undefined,
      },
      {
        name: t('capacity.projection'),
        type: 'line',
        smooth: true,
        symbol: 'none',
        data: proj,
        lineStyle: { width: 2, type: 'dashed', color, opacity: 0.6 },
        itemStyle: { color },
      },
    ];
    return {
      animation: false,
      grid: { top: 24, right: 16, bottom: 20, left: 36 },
      tooltip: {
        trigger: 'axis',
        backgroundColor: ct.tooltipBg,
        borderColor: ct.tooltipBorder,
        textStyle: { color: ct.tooltipText, fontSize: 11 },
        axisPointer: { type: 'line', lineStyle: { color: ct.axisLine } },
        valueFormatter: (v) => (typeof v === 'number' ? `${v.toFixed(1)} %` : String(v)),
      },
      legend: { top: 0, textStyle: { color: ct.legend, fontSize: 11 } },
      xAxis: {
        type: 'time',
        axisLine: { lineStyle: { color: ct.axisLine } },
        axisTick: { show: false },
        axisLabel: { color: ct.axisLabel, fontSize: 10 },
      },
      yAxis: {
        type: 'value',
        min: 0,
        max: 100,
        axisLabel: { color: ct.axisLabel, fontSize: 10, formatter: '{value} %' },
        splitLine: { lineStyle: { color: ct.splitLine } },
      },
      series,
    };
  }, [hist, allocPct, color, ct, t, config]);

  const ref = useEChart(option);

  return (
    <div className="flex h-full flex-col">
      <div className="mb-1 flex items-center justify-between">
        {current !== null && (
          <span className={`text-sm font-semibold tabular-nums ${sev === 'crit' ? 'text-crit' : sev === 'warn' ? 'text-warn' : 'text-ok'}`}>
            {current.toFixed(0)} %
          </span>
        )}
      </div>
      {hist?.legacyRawIgnoredCount ? (
        <div className="mb-2 text-[11px] text-muted-foreground" role="note">
          {t('storage.drilldown.legacyRawIgnored', { count: hist.legacyRawIgnoredCount })}
        </div>
      ) : null}
      {!option ? (
        <div className="flex min-h-[120px] flex-1 items-center justify-center px-4 text-center text-[11px] text-muted-foreground">
          {/* STO-A : pendant le fetch à la demande, éviter le faux « aucune donnée ». */}
          {loading ? t('storage.drilldown.loadingHist') : t('storage.drilldown.noData')}
        </div>
      ) : (
        <div ref={ref} className="min-h-[120px] w-full flex-1" />
      )}
    </div>
  );
}

/** CORPS du panneau capacity planning du drill-down (widget `storage-capacity`). */
function CapacityPanelBody({ hist }: { hist: DatastoreHistoryEntry | undefined }) {
  const { t } = useTranslation();
  const fc = hist?.forecast;
  return (
    <div className="p-1">
      {!fc ? (
        <div className="text-[11px] text-muted-foreground">—</div>
      ) : (
        <div className="space-y-1.5 text-[11px]">
          {fc.insufficientData ? (
            <Badge tone="default">{t('storage.drilldown.insufficient')}</Badge>
          ) : fc.cappedByRetention ? (
            // BKP-F — empreinte stable sous 90 % : la saturation n'arrivera
            // JAMAIS (plafonné par la rétention) — pas d'ETA inventé.
            <Badge tone="ok">{t('capacity.cappedByRetention', { pct: Math.round(fc.steadyStatePct ?? 0) })}</Badge>
          ) : fc.daysTo90 !== null ? (
            <Badge tone={fc.daysTo90 < 30 ? 'crit' : fc.daysTo90 < 90 ? 'warn' : 'ok'}>
              {t('capacity.daysTo90', { days: fc.daysTo90 })}
            </Badge>
          ) : (
            <Badge tone="ok">{t('capacity.stable')}</Badge>
          )}
          <div className="text-muted-foreground">
            {fc.insufficientData
              ? '—'
              : `pente ${fc.slopePerDay >= 0 ? '+' : ''}${fc.slopePerDay.toFixed(2)} %/j`}
            {/* BKP-F — empreinte stable (rétention) si le modèle est disponible. */}
            {!fc.insufficientData && fc.steadyStatePct != null
              ? ` · ${t('capacity.steadyState', { pct: Math.round(fc.steadyStatePct) })}`
              : ''}
          </div>
        </div>
      )}
    </div>
  );
}

/** CORPS de la liste des VMs hébergées (widget `storage-vms`) — table + « Afficher plus ». */
function VmListBody({
  vms,
  total,
  hasMore,
  onShowMore,
}: {
  vms: StorageRowAll['vms'];
  total: number;
  hasMore: boolean;
  onShowMore: () => void;
}) {
  const { t } = useTranslation();
  if (vms.length === 0) {
    return <div className="px-1 py-2 text-[11px] text-muted-foreground">{t('storage.noVms')}</div>;
  }
  return (
    <div className="flex h-full flex-col">
      <Table>
        <TableHeader>
          <tr>
            <TableHead>{t('storage.col.vm')}</TableHead>
            <TableHead>{t('storage.col.vmid')}</TableHead>
            <TableHead className="text-right">{t('storage.col.disk')}</TableHead>
            <TableHead>{t('storage.col.vmnode')}</TableHead>
            <TableHead>{t('common.state')}</TableHead>
          </tr>
        </TableHeader>
        <TableBody>
          {vms.map((v) => (
            <tr key={v.vmid}>
              <TableCell className="text-xs font-medium">{v.name}</TableCell>
              <TableCell className="text-xs tabular-nums text-muted-foreground">{v.vmid}</TableCell>
              <TableCell className="text-right font-mono text-[11px] tabular-nums">{formatBytes(v.diskBytes)}</TableCell>
              <TableCell className="text-xs text-muted-foreground">{v.node}</TableCell>
              <TableCell>
                <Badge tone={v.status === 'running' ? 'ok' : v.status === 'paused' ? 'warn' : 'default'}>
                  {t(
                    `storage.vmstatus.${
                      v.status === 'running' ? 'running' : v.status === 'paused' ? 'paused' : v.status === 'unknown' ? 'unknown' : 'stopped'
                    }`,
                  )}
                </Badge>
              </TableCell>
            </tr>
          ))}
        </TableBody>
      </Table>
      {hasMore && (
        <div className="mt-2 flex items-center justify-between">
          <span className="text-[11px] tabular-nums text-muted-foreground">{t('storage.vmShown', { shown: vms.length, total })}</span>
          <button
            type="button"
            onClick={onShowMore}
            className="rounded-md border bg-card px-2.5 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground"
          >
            {t('storage.showMore')}
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * Drill-down datastore PERSONNALISABLE — grille de widgets (framework core/widgets) :
 * occupation + capacity planning + VMs hébergées. Persistance /api/user-config par
 * compte et par datastore (scope « endpointId/datastore ») → survit à la reconnexion.
 */
function DatastoreDrilldownGrid({
  row,
  hist,
  loading,
  vmLimit,
  onShowMore,
}: {
  row: StorageRowAll;
  hist: DatastoreHistoryEntry | undefined;
  loading?: boolean;
  vmLimit: number;
  onShowMore: () => void;
}) {
  const { t } = useTranslation();
  const scope = `${row.endpointId}/${row.storage}`;
  const stored = useUserConfig((s) => s.config?.pages.storageView?.[scope] ?? null);
  const updatePage = useUserConfig((s) => s.updatePage);
  const clearPage = useUserConfig((s) => s.clearPage);
  const [libraryOpen, setLibraryOpen] = useState(false);

  const shown = row.vms.slice(0, vmLimit);
  const hasMore = row.vms.length > shown.length;
  const allocPct = row.total > 0 ? (row.diskAllocated / row.total) * 100 : null;

  const catalog = useMemo<CoreWidgetDef[]>(
    () => [
      {
        id: 'storage-occupancy',
        title: t('storage.drilldown.occupancy'),
        default: { w: 8, h: 3 },
        minW: 4,
        minH: 2,
        render: () => <OccupancyChartBody hist={hist} allocPct={allocPct} loading={loading} />,
      },
      {
        id: 'storage-capacity',
        title: t('storage.drilldown.capacity'),
        default: { w: 4, h: 3 },
        minW: 3,
        minH: 2,
        render: () => <CapacityPanelBody hist={hist} />,
      },
      {
        id: 'storage-vms',
        title: t('storage.drilldown.vms'),
        default: { w: 12, h: 5 },
        minW: 6,
        minH: 2,
        render: () => <VmListBody vms={shown} total={row.vms.length} hasMore={hasMore} onShowMore={onShowMore} />,
      },
    ],
    [t, hist, allocPct, shown, hasMore, onShowMore],
  );

  const catalogKey = useMemo(() => catalog.map((c) => c.id).join(','), [catalog]);
  const defaultLayout = useMemo<WidgetItem[]>(
    () => [
      { widgetId: 'storage-occupancy', x: 0, y: 0, w: 8, h: 3 },
      { widgetId: 'storage-capacity', x: 8, y: 0, w: 4, h: 3 },
      { widgetId: 'storage-vms', x: 0, y: 3, w: 12, h: 5 },
    ],
    [],
  );
  const merged = useMemo(
    () => mergePageConfig(stored, catalog, defaultLayout),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [stored, catalogKey, defaultLayout],
  );

  const onLayoutChange = (layout: WidgetItem[]) => {
    if (layoutsEqual(layout, merged.layout)) return;
    updatePage('storageView', scope, { layout, library: merged.library });
  };
  const onRemove = (widgetId: string) => {
    updatePage('storageView', scope, removeWidget(merged, widgetId));
  };
  const onAdd = (widgetId: string) => {
    const def = catalog.find((c) => c.id === widgetId);
    if (def) updatePage('storageView', scope, addWidget(merged, def));
  };
  const onReset = () => clearPage('storageView', scope);

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-end">
        <WidgetToolbar
          libraryOpen={libraryOpen}
          onToggleLibrary={() => setLibraryOpen((o) => !o)}
          onReset={onReset}
          libraryCount={merged.library.length}
        />
      </div>
      <div className="flex items-start gap-4">
        <div className="min-w-0 flex-1">
          <WidgetGridLayout
            catalog={catalog}
            config={merged}
            ctx={{ endpointId: row.endpointId }}
            onLayoutChange={onLayoutChange}
            onRemove={onRemove}
          />
        </div>
        {libraryOpen && (
          <WidgetLibraryPanel
            catalog={catalog}
            config={merged}
            onAdd={onAdd}
            onRemove={onRemove}
            onClose={() => setLibraryOpen(false)}
          />
        )}
      </div>
    </div>
  );
}
