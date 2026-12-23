import { memo, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown, ChevronDown, ChevronLeft, ChevronRight, Search } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  DEFAULT_VM_FILTER,
  filterVmRowsWithEp,
  groupVmRowsWithEp,
  sortVmRowsWithEp,
  type VmSortDir,
  type VmSortKey,
  type VmSummary,
} from '@prox4u/shared';
import { Badge } from '../../../components/ui/badge';
import { Button } from '../../../components/ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../../components/ui/table';
import { cn, formatBytes } from '../../../lib/utils';

export interface VmRow {
  vm: VmSummary;
  endpointId: string;
}

interface Props {
  /** VMs du périmètre sélectionné dans l'arborescence. */
  rows: VmRow[];
  query: string;
  onQueryChange: (q: string) => void;
  statusSel: string;
  onStatusChange: (s: string) => void;
  typeSel: string;
  onTypeChange: (t: string) => void;
  /**
   * VMS-B (B1) — filtres cluster / nœud et regroupement optionnels. OPTIONNELS :
   * absents dans le tableau du détail nœud (parc d'un seul nœud — dropdowns
   * inutiles) ; la page /vms les passe tous.
   */
  clusterSel?: string;
  onClusterChange?: (v: string) => void;
  /** VMS-B (B1) — filtre nœud (`<epId>/<nœud>`, '' = tous) + options groupées par cluster. */
  nodefSel?: string;
  onNodefChange?: (v: string) => void;
  /** VMS-B (B1) — regroupement optionnel ('none' | 'cluster' | 'node'). */
  groupSel?: string;
  onGroupChange?: (v: string) => void;
  /** Clusters (id + nom) — dropdown, colonne Cluster, en-têtes de groupe. */
  clusters?: { id: string; name: string }[];
  /** Nœuds disponibles pour le dropdown (dédupliqués par cluster). */
  nodeOptions?: { epId: string; epName: string; node: string }[];
  sortKey: VmSortKey;
  sortDir: VmSortDir;
  onSortChange: (key: VmSortKey, dir: VmSortDir) => void;
  /**
   * Ligne surlignée (19.1) : identité COMPLÈTE (endpoint + vmid) — un vmid seul
   * surlignerait les deux lignes d'un doublon inter-clusters.
   */
  selectedVm: { endpointId: string; vmid: number } | null;
  onSelectVm: (row: VmRow) => void;
}

const STATUS_TONE = { running: 'ok', paused: 'warn', stopped: 'default', unknown: 'default' } as const;

/** Élément d'affichage du corps : en-tête de groupe ou ligne VM (index VM = pagination). */
type DisplayItem =
  | { kind: 'header'; gkey: string; label: string; running: number; total: number; collapsed: boolean; gStart: number; gEnd: number }
  | { kind: 'row'; row: VmRow; vmIdx: number };

/**
 * Ligne de tableau mémoïsée (VMS-B B2) : ne re-rend que si SA ligne change —
 * taper dans la recherche, paginer ou plier un groupe ne re-rend plus les
 * 2 000 lignes inchangées. `onSelect` doit être stable (useCallback côté page).
 */
const VmRowItem = memo(function VmRowItem({
  row,
  selected,
  showCluster,
  clusterLabel,
  rowRef,
  onSelect,
}: {
  row: VmRow;
  selected: boolean;
  showCluster: boolean;
  clusterLabel: string;
  rowRef?: RefObject<HTMLTableRowElement>;
  onSelect: (row: VmRow) => void;
}) {
  const { t } = useTranslation();
  const v = row.vm;
  return (
    <TableRow
      ref={rowRef}
      onClick={() => onSelect(row)}
      className={cn('cursor-pointer', selected && 'bg-accent')}
    >
      <TableCell className="font-medium">{v.name}</TableCell>
      <TableCell className="tabular-nums text-muted-foreground">{v.vmid}</TableCell>
      {showCluster && <TableCell className="text-muted-foreground">{clusterLabel}</TableCell>}
      <TableCell className="text-muted-foreground">{v.node}</TableCell>
      <TableCell>
        <Badge tone={v.type === 'lxc' ? 'primary' : 'default'} className="px-1.5 py-0 text-[10px] uppercase">
          {v.type === 'lxc' ? 'LXC' : 'VM'}
        </Badge>
      </TableCell>
      <TableCell>
        <Badge tone={STATUS_TONE[v.status]} className="gap-1.5">
          <span
            className={cn(
              'h-1.5 w-1.5 rounded-full',
              v.status === 'running' ? 'bg-ok' : v.status === 'paused' ? 'bg-warn' : 'bg-muted-foreground/50',
            )}
          />
          {t(`vm.status.${v.status}`)}
        </Badge>
      </TableCell>
      <TableCell>
        {v.agentActive === null ? (
          <span className="text-muted-foreground">—</span>
        ) : v.agentActive ? (
          <Badge tone="ok" className="gap-1.5">
            <span className="h-1.5 w-1.5 rounded-full bg-ok" />
            {t('vm.agent.active')}
          </Badge>
        ) : (
          <Badge tone="crit" className="gap-1.5">
            <span className="h-1.5 w-1.5 rounded-full bg-crit" />
            {t('vm.agent.down')}
          </Badge>
        )}
      </TableCell>
      <TableCell className="text-right tabular-nums">{v.cpuPct.toFixed(1)} %</TableCell>
      <TableCell className="text-right tabular-nums">
        {formatBytes(v.memBytes)}
        {v.maxmemBytes != null && <span className="text-muted-foreground"> / {formatBytes(v.maxmemBytes)}</span>}
      </TableCell>
      <TableCell
        className="text-right tabular-nums"
        // V6 : info-bulle sur la source de l'occupation (agent invité vs inconnu
        // vs LXC arrêtée — PVE ne mesure le rootfs qu'en marche).
        title={
          v.diskSource === 'agent'
            ? t('vm.disk.tooltipAgent', { alloc: v.maxdiskBytes != null ? formatBytes(v.maxdiskBytes) : '—' })
            : v.diskSource === 'none'
              ? t('vm.disk.tooltipNone')
              : v.diskSource === 'pve' && v.status !== 'running'
                ? t('vm.disk.tooltipStoppedLxc')
                : undefined
        }
      >
        {v.diskBytes != null ? formatBytes(v.diskBytes) : '—'}
        {v.maxdiskBytes != null && <span className="text-muted-foreground"> / {formatBytes(v.maxdiskBytes)}</span>}
      </TableCell>
    </TableRow>
  );
});

/**
 * Tableau des VMs — VMS-B (B1/B2/B3) :
 *  - B1 : colonne Cluster (dès que le périmètre couvre ≥ 2 endpoints), filtres
 *    cluster / nœud dans la barre d'outils, regroupement optionnel par cluster
 *    ou nœud (lignes d'en-tête repliables avec sous-totaux) ;
 *  - B2 : pagination 50/100/250/tout avec compteur « 1–100 sur N », lignes
 *    mémoïsées (pagination / recherche / repli ne re-rendent pas l'inchangé) ;
 *  - B3 : recherche étendue (shared `parseVmSearch` — nom, vmid, nœud, IP,
 *    tags, hostname, pool, statut + syntaxe tag:/node:/ip:/status:).
 */
export function VmTable(props: Props) {
  const { t } = useTranslation();
  const {
    rows, query, onQueryChange, statusSel, onStatusChange, typeSel, onTypeChange,
    clusterSel = '', onClusterChange, nodefSel = '', onNodefChange, groupSel = '', onGroupChange,
    clusters = [], nodeOptions = [],
    sortKey, sortDir, onSortChange, selectedVm, onSelectVm,
  } = props;

  // V5 (19.3) — au retour du détail, faire défiler jusqu'à la ligne surlignée
  // (TableRow est forwardRef depuis 19.3).
  const selectedRowRef = useRef<HTMLTableRowElement>(null);
  useEffect(() => {
    if (!selectedVm) return;
    selectedRowRef.current?.scrollIntoView({ block: 'nearest' });
  }, [selectedVm?.endpointId, selectedVm?.vmid]);

  // Colonne Cluster : affichée dès que le périmètre (avant filtres) couvre
  // plusieurs endpoints — sinon elle est redondante (sélection = 1 cluster).
  const showCluster = useMemo(() => new Set(rows.map((r) => r.endpointId)).size >= 2, [rows]);
  const clusterLabel = useMemo(() => {
    const m = new Map(clusters.map((c) => [c.id, c.name] as const));
    return (epId: string) => m.get(epId) ?? epId;
  }, [clusters]);

  // 19.1 (V2) : filtre + tri DIRECTEMENT sur les lignes `{ vm, endpointId }` —
  // plus de jointure par vmid (`byVmid`), qui écrasait les doublons inter-clusters.
  // VMS-B : pré-filtre nœud (identité COMPLÈTE endpoint/nœud — deux clusters
  // peuvent partager un nom de nœud) puis filtre shared (cluster + statut +
  // type + recherche étendue), puis tri.
  const sorted = useMemo(() => {
    let base = rows;
    if (nodefSel) {
      const sep = nodefSel.indexOf('/');
      if (sep > 0) {
        const epId = nodefSel.slice(0, sep);
        const nodeName = nodefSel.slice(sep + 1);
        base = base.filter((r) => r.endpointId === epId && r.vm.node === nodeName);
      }
    }
    return sortVmRowsWithEp(
      filterVmRowsWithEp(
        base,
        query,
        {
          ...DEFAULT_VM_FILTER,
          cluster: clusterSel || 'all',
          status: (statusSel || 'all') as typeof DEFAULT_VM_FILTER.status,
          type: (typeSel || 'all') as typeof DEFAULT_VM_FILTER.type,
        },
      ),
      sortKey,
      sortDir,
    );
  }, [rows, nodefSel, query, clusterSel, statusSel, typeSel, sortKey, sortDir]);

  const running = sorted.filter((r) => r.vm.status === 'running').length;
  const stopped = sorted.length - running;

  // VMS-B (B1) — regroupement optionnel + repli local par groupe (transitoire).
  const mode = groupSel === 'cluster' || groupSel === 'node' ? groupSel : 'none';
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const toggleGroup = (key: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  // Corps aplati : en-têtes de groupe (mode ≠ none) + lignes VM indexées (la
  // pagination compte les VMs, pas les en-têtes). Un groupe PLIÉ ne contribue
  // aucune ligne mais son en-tête reste visible (ré-ancre pour le déplier).
  const items = useMemo<DisplayItem[]>(() => {
    const groups = groupVmRowsWithEp(sorted, mode);
    const out: DisplayItem[] = [];
    let vmIdx = 0;
    for (const g of groups) {
      const isCollapsed = mode !== 'none' && collapsed.has(g.key);
      const gStart = vmIdx;
      const label =
        mode === 'cluster'
          ? clusterLabel(g.key)
          : mode === 'node'
            ? g.key.slice(g.key.indexOf('/') + 1)
            : '';
      if (mode !== 'none') {
        out.push({ kind: 'header', gkey: g.key, label, running: g.runningCount, total: g.rows.length, collapsed: isCollapsed, gStart, gEnd: gStart + (isCollapsed ? 0 : g.rows.length) });
      }
      if (!isCollapsed) {
        for (const row of g.rows) out.push({ kind: 'row', row, vmIdx: vmIdx++ });
      }
    }
    return out;
  }, [sorted, mode, collapsed, clusterLabel]);

  const totalVms = useMemo(() => items.reduce((s, it) => s + (it.kind === 'row' ? 1 : 0), 0), [items]);

  // VMS-B (B2) — pagination transitoire (50/100/250/tout) ; reset à page 1 à
  // chaque changement de filtre / tri / recherche ; clamp si le périmètre rétrécit.
  const [page, setPage] = useState(0);
  const [pageSizeStr, setPageSizeStr] = useState('100');
  useEffect(() => {
    setPage(0);
  }, [query, statusSel, typeSel, clusterSel, nodefSel, groupSel, sortKey, sortDir]);
  const count = pageSizeStr === '0' ? Math.max(totalVms, 1) : Number(pageSizeStr);
  const maxPage = count >= totalVms ? 0 : Math.ceil(totalVms / count) - 1;
  const curPage = Math.min(page, maxPage);
  const start = curPage * count;
  const end = start + count;

  // Fenêtre courante : lignes dans [start, end) + en-têtes — ceux des groupes
  // PLIÉS (toujours) et ceux des groupes ouverts dont des lignes tombent dans
  // la fenêtre (y compris quand la fenêtre commence en milieu de groupe).
  const visible = useMemo(
    () =>
      items.filter((it) =>
        it.kind === 'row'
          ? it.vmIdx >= start && it.vmIdx < end
          : it.collapsed || (it.gEnd > it.gStart && it.gStart < end && it.gEnd > start),
      ),
    [items, start, end],
  );

  const colCount = showCluster ? 10 : 9;

  const header = (label: string, key: VmSortKey, className?: string) => (
    <TableHead className={cn('cursor-pointer select-none', className)} onClick={() => onSortChange(key, sortKey === key && sortDir === 'asc' ? 'desc' : 'asc')}>
      <span className="inline-flex items-center gap-1">
        {label}
        {sortKey === key ? (
          sortDir === 'asc' ? (
            <ArrowUp className="h-3 w-3" />
          ) : (
            <ArrowDown className="h-3 w-3" />
          )
        ) : (
          <ArrowUpDown className="h-3 w-3 opacity-40" />
        )}
      </span>
    </TableHead>
  );

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <select
          value={statusSel}
          onChange={(e) => onStatusChange(e.target.value)}
          aria-label={t('vm.filter.status')}
          className="max-w-[160px] rounded-md border bg-card px-2 py-1.5 text-xs font-medium text-foreground"
        >
          <option value="">{t('vm.filter.status')} : {t('vm.all')}</option>
          <option value="running">{t('vm.status.running')}</option>
          <option value="paused">{t('vm.status.paused')}</option>
          <option value="stopped">{t('vm.status.stopped')}</option>
        </select>

        <select
          value={typeSel}
          onChange={(e) => onTypeChange(e.target.value)}
          aria-label={t('vm.filter.type')}
          className="max-w-[160px] rounded-md border bg-card px-2 py-1.5 text-xs font-medium text-foreground"
        >
          <option value="">{t('vm.filter.type')} : {t('vm.all')}</option>
          <option value="qemu">VM</option>
          <option value="lxc">LXC</option>
        </select>

        {/* VMS-B (B1) — filtres cluster / nœud (le nœud porte l'identité COMPLÈTE
            endpoint/nœud : deux clusters peuvent partager un nom de nœud).
            Dropdowns masqués quand le handler est absent (tableau détail nœud). */}
        {onClusterChange && clusters.length > 1 && (
          <select
            value={clusterSel}
            onChange={(e) => onClusterChange(e.target.value)}
            aria-label={t('vm.filter.cluster')}
            className="max-w-[160px] rounded-md border bg-card px-2 py-1.5 text-xs font-medium text-foreground"
          >
            <option value="">{t('vm.filter.cluster')} : {t('vm.all')}</option>
            {clusters.map((c) => (
              <option key={c.id} value={c.id}>{c.name}</option>
            ))}
          </select>
        )}

        {onNodefChange && nodeOptions.length > 0 && (
          <select
            value={nodefSel}
            onChange={(e) => onNodefChange(e.target.value)}
            aria-label={t('vm.filter.node')}
            className="max-w-[160px] rounded-md border bg-card px-2 py-1.5 text-xs font-medium text-foreground"
          >
            <option value="">{t('vm.filter.node')} : {t('vm.all')}</option>
            {clusters.length > 1 ? (
              clusters.map((c) => {
                const opts = nodeOptions.filter((o) => o.epId === c.id);
                if (opts.length === 0) return null;
                return (
                  <optgroup key={c.id} label={c.name}>
                    {opts.map((o) => (
                      <option key={`${o.epId}/${o.node}`} value={`${o.epId}/${o.node}`}>{o.node}</option>
                    ))}
                  </optgroup>
                );
              })
            ) : (
              nodeOptions.map((o) => (
                <option key={`${o.epId}/${o.node}`} value={`${o.epId}/${o.node}`}>{o.node}</option>
              ))
            )}
          </select>
        )}

        {/* VMS-B (B1) — regroupement optionnel du tableau. */}
        {onGroupChange && (
          <select
            value={mode}
            onChange={(e) => onGroupChange(e.target.value)}
            aria-label={t('vm.group.label')}
            className="max-w-[170px] rounded-md border bg-card px-2 py-1.5 text-xs font-medium text-foreground"
          >
            <option value="none">{t('vm.group.label')} : {t('vm.group.none')}</option>
            <option value="cluster">{t('vm.group.cluster')}</option>
            <option value="node">{t('vm.group.node')}</option>
          </select>
        )}

        <div className="relative min-w-[200px] flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <input
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            placeholder={t('vm.search.placeholder')}
            title={t('vm.search.help')}
            aria-label={t('vm.search.placeholder')}
            className="w-full rounded-md border bg-background py-1.5 pl-8 pr-2.5 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
          />
        </div>

        <span className="text-[11px] tabular-nums text-muted-foreground">
          {t('vm.stats', { running, stopped, total: sorted.length })}
        </span>
      </div>

      <div className="overflow-x-auto rounded-xl border bg-card">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              {header(t('vm.col.name'), 'name')}
              {header(t('vm.col.id'), 'vmid', 'w-16')}
              {showCluster && <TableHead>{t('vm.col.cluster')}</TableHead>}
              {header(t('vm.col.node'), 'node')}
              {header(t('vm.col.type'), 'type')}
              {header(t('vm.col.status'), 'status')}
              {header(t('vm.col.agent'), 'agentActive')}
              {header(t('vm.col.cpu'), 'cpuPct', 'text-right')}
              {header(t('vm.col.mem'), 'memBytes', 'text-right')}
              {header(t('vm.col.disk'), 'diskBytes', 'text-right')}
            </TableRow>
          </TableHeader>
          <TableBody>
            {totalVms === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={colCount} className="py-10 text-center text-xs text-muted-foreground">
                  {t('vm.empty')}
                </TableCell>
              </TableRow>
            ) : (
              visible.map((it) =>
                it.kind === 'header' ? (
                  <TableRow key={`g:${it.gkey}`} className="bg-muted/30 hover:bg-muted/50">
                    <TableCell colSpan={colCount} className="py-1">
                      <button
                        type="button"
                        onClick={() => toggleGroup(it.gkey)}
                        aria-expanded={!it.collapsed}
                        className="flex w-full items-center gap-1.5 text-left text-xs font-semibold text-foreground"
                      >
                        {it.collapsed ? <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" /> : <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />}
                        <span className="min-w-0 flex-1 truncate">{it.label}</span>
                        <span className="shrink-0 font-normal text-muted-foreground">
                          {t('vm.group.subtotal', { running: it.running, total: it.total })}
                        </span>
                      </button>
                    </TableCell>
                  </TableRow>
                ) : (
                  <VmRowItem
                    key={`${it.row.endpointId}/${it.row.vm.vmid}`}
                    row={it.row}
                    selected={selectedVm != null && selectedVm.endpointId === it.row.endpointId && selectedVm.vmid === it.row.vm.vmid}
                    showCluster={showCluster}
                    clusterLabel={clusterLabel(it.row.endpointId)}
                    rowRef={selectedVm != null && selectedVm.endpointId === it.row.endpointId && selectedVm.vmid === it.row.vm.vmid ? selectedRowRef : undefined}
                    onSelect={onSelectVm}
                  />
                ),
              )
            )}
          </TableBody>
        </Table>
      </div>

      {/* VMS-B (B2) — pagination : compteur « 1–100 sur N » + taille + précédent/suivant. */}
      {totalVms > 0 && (
        <div className="flex flex-wrap items-center justify-end gap-2 text-xs text-muted-foreground">
          <label className="flex items-center gap-1.5">
            {t('vm.page.size')}
            <select
              value={pageSizeStr}
              onChange={(e) => {
                setPageSizeStr(e.target.value);
                setPage(0);
              }}
              aria-label={t('vm.page.size')}
              className="rounded-md border bg-card px-1.5 py-1 text-xs font-medium text-foreground"
            >
              <option value="50">50</option>
              <option value="100">100</option>
              <option value="250">250</option>
              <option value="0">{t('vm.page.all')}</option>
            </select>
          </label>
          <span className="tabular-nums">
            {t('vm.page.range', { from: start + 1, to: Math.min(end, totalVms), total: totalVms })}
          </span>
          <Button variant="outline" size="sm" disabled={curPage <= 0} onClick={() => setPage(curPage - 1)} aria-label={t('vm.page.prev')}>
            <ChevronLeft className="h-3.5 w-3.5" />
          </Button>
          <Button variant="outline" size="sm" disabled={curPage >= maxPage} onClick={() => setPage(curPage + 1)} aria-label={t('vm.page.next')}>
            <ChevronRight className="h-3.5 w-3.5" />
          </Button>
        </div>
      )}
    </div>
  );
}