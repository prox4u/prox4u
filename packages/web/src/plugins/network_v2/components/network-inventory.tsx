import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ChevronRight, Download, ExternalLink, Search } from 'lucide-react';
import {
  buildNetworkInventoryV2,
  buildNetworkInventoryAllV2,
  decodeNetSel,
  encodeNetSel,
  filterNetworkRows,
  csvCell,
  migrationNetworkGaps,
  networkRedundancyGaps,
  networkRowKey,
  segmentKey,
  vmLink,
  type MigrationGap,
  type NetworkRowAll,
  type NetworkSeverity,
  type NetworkTopology,
} from '@prox4u/shared';
import { Badge } from '../../../components/ui/badge';
import { SortableHead, toggleSort, type SortState } from '../../../components/ui/sortable-head';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../../components/ui/table';
import { cn, formatBytes } from '../../../lib/utils';

interface Props {
  topologies: NetworkTopology[];
  endpointNames: Record<string, string>;
  /** 'all' = vue agrégée multi-endpoints (A) · sinon id d'endpoint. */
  view: string;
  onViewChange: (view: string) => void;
  query: string;
  onQueryChange: (q: string) => void;
  /** null = paramètre absent ; chaîne (éventuellement vide) = `net` présent dans l’URL. */
  netSel: string | null;
  onNetChange: (sel: string) => void;
}

const SEVERITY_TONE: Record<NetworkSeverity, 'ok' | 'warn' | 'crit' | 'default'> = {
  ok: 'ok',
  warn: 'warn',
  crit: 'crit',
  na: 'default',
};

/**
 * TOP-D (plan 33 vague 3 — spec 09 §D) : tri LOCAL mémoïsé de l'inventaire
 * (state du composant, pas d'URL — éphémère comme la recherche libre).
 * Clés : réseau (pont+VLAN) · type · nb VMs · trafic · état · impact — plus
 * « Serveur » en vue agrégée. La colonne « Nœuds » reste non triable (liste
 * de noms, pas de valeur unique).
 */
type InvSortKey = 'server' | 'network' | 'kind' | 'vms' | 'traffic' | 'state' | 'impact';

/** Rang de sévérité pour le tri (crit le « pire » — desc = pires d'abord). */
const SEVERITY_RANK: Record<NetworkSeverity, number> = { na: 0, ok: 1, warn: 2, crit: 3 };

function compareInvRows(a: NetworkRowAll, b: NetworkRowAll, key: InvSortKey): number {
  let c = 0;
  switch (key) {
    case 'server':
      c = a.endpointName.localeCompare(b.endpointName);
      break;
    case 'network':
      c = a.bridge.localeCompare(b.bridge) || (a.vlan ?? -1) - (b.vlan ?? -1);
      break;
    case 'kind':
      c = a.kind.localeCompare(b.kind);
      break;
    case 'vms':
      c = a.running + a.stopped - (b.running + b.stopped);
      break;
    case 'traffic':
      c = a.trafficIn + a.trafficOut - (b.trafficIn + b.trafficOut);
      break;
    case 'state':
      c = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
      break;
    case 'impact':
      c = a.impactedCount + a.degradedCount - (b.impactedCount + b.degradedCount);
      break;
  }
  // Déterminisme : à égalité, ordre du tri par défaut (pont, puis VLAN).
  return c || a.bridge.localeCompare(b.bridge) || (a.vlan ?? -1) - (b.vlan ?? -1) || a.endpointId.localeCompare(b.endpointId);
}

/**
 * Inventaire réseaux → VMs (hypervision). Table au-dessus du graphe : une ligne par
 * réseau (segment pont+VLAN) avec agrégats (état, trafic, impact, stats) et, dépliée,
 * les VMs qui l'utilisent. Recherche unifiée (filtre aussi le graphe, piloté par la page).
 * Export CSV de l'inventaire complet. Vue « Tous les serveurs » (A) ou par endpoint.
 * TOP-D : tri local mémoïsé par colonne (`SortableHead`, `aria-sort`, tri clavier).
 */
export function NetworkInventory({ topologies, endpointNames, view, onViewChange, query, onQueryChange, netSel, onNetChange }: Props) {
  const { t } = useTranslation();
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [sort, setSort] = useState<SortState<InvSortKey> | null>(null);
  const isAll = view === 'all';

  const allRows = useMemo(() => buildNetworkInventoryAllV2(topologies, endpointNames), [topologies, endpointNames]);
  // TOP-F2 (plan 48) — symétrie de migration : gaps par endpoint, indexés par
  // segmentKey (clé de ligne d'inventaire) — badge « asymétrie » sur la ligne.
  const gapByKey = useMemo(() => {
    const m = new Map<string, MigrationGap>();
    for (const topo of topologies) {
      for (const g of migrationNetworkGaps(topo)) m.set(`${topo.endpointId}\u0000${segmentKey(g.bridge, g.vlan)}`, g);
    }
    return m;
  }, [topologies]);
  // TOP-F3 (plan 48) — VMs mono-NIC par endpoint (badge sur la puce VM dépliée).
  const singleNicByEp = useMemo(() => {
    const m = new Map<string, Set<number>>();
    for (const topo of topologies) m.set(topo.endpointId, new Set(networkRedundancyGaps(topo).singleNicVms.map((v) => v.vmid)));
    return m;
  }, [topologies]);
  const scoped = useMemo<NetworkRowAll[]>(() => {
    if (isAll) return allRows;
    const topo = topologies.find((x) => x.endpointId === view);
    if (!topo) return [];
    return buildNetworkInventoryV2(topo).map((r) => ({
      ...r,
      endpointId: topo.endpointId,
      endpointName: endpointNames[topo.endpointId] ?? topo.endpointId,
    }));
  }, [isAll, view, topologies, endpointNames, allRows]);

  // Déroulé : liste dédoublonnée des réseaux de la vue courante (200 VLAN → 200 options, scrollable).
  const netOptions = useMemo(() => {
    const seen = new Map<string, { bridge: string; vlan: number | null }>();
    for (const r of scoped) {
      const sel = encodeNetSel(r.bridge, r.vlan);
      if (!seen.has(sel)) seen.set(sel, { bridge: r.bridge, vlan: r.vlan });
    }
    return [...seen.entries()];
  }, [scoped]);

  const netFilter = useMemo(() => {
    const net = decodeNetSel(netSel ?? '');
    return net ? { network: net } : undefined;
  }, [netSel]);
  const invalidNet = netSel != null && netFilter == null;

  const rows = useMemo(
    () => (invalidNet ? [] : filterNetworkRows(scoped, query, netFilter)),
    [scoped, query, netFilter, invalidNet],
  );

  // TOP-D — tri local mémoïsé (null = ordre de construction : pont, puis VLAN).
  const sorted = useMemo(() => {
    if (!sort) return rows;
    const dir = sort.dir === 'asc' ? 1 : -1;
    return [...rows].sort((a, b) => dir * compareInvRows(a, b, sort.key));
  }, [rows, sort]);

  // Le réseau sélectionné est toujours déplié (voir ses VMs immédiatement).
  const netSelKeys = useMemo(
    () => (netFilter ? new Set(rows.filter((r) => r.bridge === netFilter.network!.bridge && r.vlan === netFilter.network!.vlan).map(networkRowKey)) : new Set<string>()),
    [rows, netFilter],
  );

  const exportCsv = () => {
    // Inventaire plat : une ligne par interface VM sur un réseau (le vrai « qui est branché où »).
    // TOP-D : l'export suit la VUE affichée (filtre + tri).
    const header = ['serveur', 'reseau', 'vlan', 'type', 'sous_reseau', 'noeud', 'vmid', 'vm', 'iface', 'ip', 'mac', 'etat'];
    const lines: string[][] = [];
    for (const r of sorted) {
      for (const v of r.vms) {
        lines.push([
          r.endpointName,
          r.bridge,
          r.vlan === null ? 'natif' : String(r.vlan),
          r.kind === 'management' ? 'interne_proxmox' : 'externe',
          r.subnets.join(' '),
          v.node,
          String(v.vmid),
          v.name,
          v.iface,
          v.ips?.join(';') ?? v.ip ?? '',
          v.mac ?? '',
          v.status,
        ]);
      }
    }
    const csv = [header, ...lines].map((l) => l.map(csvCell).join(',')).join('\n');
    const url = URL.createObjectURL(new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `inventaire-reseaux-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="rounded-xl border bg-card">
      {/* En-tête : vue · recherche · export */}
      <div className="flex flex-wrap items-center gap-2 border-b p-3">
        <div className="flex rounded-lg border p-0.5">
          <button
            onClick={() => onViewChange('all')}
            className={cn(
              'rounded-md px-3 py-1.5 text-xs font-medium transition-colors',
              isAll ? 'bg-primary/10 text-primary' : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {t('topo.inv.view.all')}
          </button>
          {topologies.map((tp) => (
            <button
              key={tp.endpointId}
              onClick={() => onViewChange(tp.endpointId)}
              className={cn(
                'rounded-md px-3 py-1.5 text-xs font-medium transition-colors',
                view === tp.endpointId ? 'bg-primary/10 text-primary' : 'text-muted-foreground hover:text-foreground',
              )}
            >
              {endpointNames[tp.endpointId] ?? tp.endpointId}
            </button>
          ))}
        </div>

        <select
          value={netSel ?? ''}
          onChange={(e) => onNetChange(e.target.value)}
          aria-label={t('topo.inv.col.network')}
          className="max-w-[220px] rounded-md border bg-card px-2 py-1.5 text-xs font-medium text-foreground"
        >
          <option value="">{t('topo.inv.select.all')}</option>
          {netOptions.map(([sel, { bridge, vlan }]) => (
            <option key={sel} value={sel}>
              {bridge} · {vlan === null ? t('topo.vlan.native') : `${t('topo.vlan.label')} ${vlan}`}
            </option>
          ))}
        </select>

        <div className="relative min-w-[200px] flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <input
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            placeholder={t('topo.inv.search.placeholder')}
            className="w-full rounded-md border bg-background py-1.5 pl-8 pr-2.5 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
          />
        </div>

        <button
          onClick={exportCsv}
          disabled={rows.length === 0}
          className="flex items-center gap-1.5 rounded-md border bg-card px-2.5 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
        >
          <Download className="h-3 w-3" />
          {t('topo.inv.export')}
        </button>
      </div>

      {/* Tableau */}
      {rows.length === 0 ? (
        <div className="p-6 text-center text-xs text-muted-foreground">{t('topo.inv.empty')}</div>
      ) : (
        <Table>
          <TableHeader>
            <tr>
              <th className="w-6" />
              {/* TOP-D — en-têtes triables (`SortableHead`, socle S5 : aria-sort + clavier).
                  Colonnes alignées à droite : `[&_button]:justify-end` conserve l'alignement. */}
              {isAll && (
                <SortableHead label={t('topo.inv.col.server')} sortKey="server" sort={sort} onSort={(k) => setSort(toggleSort(sort, k))} />
              )}
              <SortableHead label={t('topo.inv.col.network')} sortKey="network" sort={sort} onSort={(k) => setSort(toggleSort(sort, k))} />
              <SortableHead label={t('topo.inv.col.kind')} sortKey="kind" sort={sort} onSort={(k) => setSort(toggleSort(sort, k))} />
              <TableHead>{t('topo.inv.col.subnet')}</TableHead>
              <TableHead>{t('topo.inv.col.nodes')}</TableHead>
              <SortableHead
                label={t('topo.inv.col.vms')}
                sortKey="vms"
                sort={sort}
                onSort={(k) => setSort(toggleSort(sort, k))}
                className="text-right [&_button]:justify-end"
              />
              <SortableHead
                label={t('topo.inv.col.traffic')}
                sortKey="traffic"
                sort={sort}
                onSort={(k) => setSort(toggleSort(sort, k))}
                className="text-right [&_button]:justify-end"
              />
              <SortableHead label={t('topo.inv.col.state')} sortKey="state" sort={sort} onSort={(k) => setSort(toggleSort(sort, k))} />
              <SortableHead label={t('topo.inv.col.impact')} sortKey="impact" sort={sort} onSort={(k) => setSort(toggleSort(sort, k))} />
            </tr>
          </TableHeader>
          <TableBody>
            {sorted.map((r) => {
              const rowKey = networkRowKey(r);
              const open = expandedKey === rowKey || netSelKeys.has(rowKey);
              const impacted = r.impactedCount + r.degradedCount;
              return (
                <FragmentRow
                  key={rowKey}
                  row={r}
                  isAll={isAll}
                  open={open}
                  onToggle={() => setExpandedKey(open ? null : rowKey)}
                  impacted={impacted}
                  gap={gapByKey.get(`${r.endpointId}\u0000${r.key}`)}
                  singleNic={singleNicByEp.get(r.endpointId)}
                />
              );
            })}
          </TableBody>
        </Table>
      )}
    </div>
  );
}

function FragmentRow({ row, isAll, open, onToggle, impacted, gap, singleNic }: { row: NetworkRowAll; isAll: boolean; open: boolean; onToggle: () => void; impacted: number; gap?: MigrationGap; singleNic?: Set<number> }) {
  const { t } = useTranslation();
  return (
    <>
      <TableRow
        className="cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        role="button"
        tabIndex={0}
        aria-expanded={open}
        onClick={onToggle}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onToggle();
          }
        }}
      >
        <TableCell className="w-6 px-1">
          <ChevronRight className={cn('h-3.5 w-3.5 text-muted-foreground transition-transform', open && 'rotate-90')} />
        </TableCell>
        {isAll && <TableCell className="text-xs text-muted-foreground">{row.endpointName}</TableCell>}
        <TableCell>
          <div className="flex items-center gap-2 text-xs font-medium">
            {row.bridge}
            <Badge tone={row.vlan === null ? 'default' : 'primary'}>{row.vlan === null ? t('topo.vlan.native') : row.vlan}</Badge>
            {/* TOP-F2 (plan 48) — pont absent d'un nœud cible de migration à chaud. */}
            {gap && (
              <Badge
                tone="warn"
                title={t('topo.migration.gap.tip', { nodes: gap.missingOnNodes.join(', '), vms: gap.vms.map((v) => v.name).join(', ') })}
              >
                {t('topo.migration.gap')}
              </Badge>
            )}
          </div>
        </TableCell>
        <TableCell>
          <Badge tone={row.kind === 'management' ? 'primary' : 'default'} title={t(`topo.inv.kind.${row.kind}.tip`)}>
            {t(`topo.inv.kind.${row.kind}`)}
          </Badge>
        </TableCell>
        <TableCell className="font-mono text-[11px] text-muted-foreground">{row.subnets.join(' ') || '—'}</TableCell>
        {/* Nœuds = nœuds hébergeant réellement des VMs du segment (≠ nœuds du pont — ex. OVS) ;
            segment sur TOUS les nœuds à VMs (> 1) → nom du cluster plutôt que la liste. */}
        <TableCell className="text-xs text-muted-foreground">
          {row.onAllNodes ? row.endpointName : row.vmNodes.join(', ') || '—'}
        </TableCell>
        <TableCell className="text-right text-xs">
          <span className="font-medium">{row.running + row.stopped}</span>
          <span className="ml-1 text-[10px] text-muted-foreground">
            {t('topo.inv.stats', { running: row.running, stopped: row.stopped })}
          </span>
        </TableCell>
        <TableCell className="text-right font-mono text-[11px] text-muted-foreground">
          {formatBytes(row.trafficIn)}/s ↓ · {formatBytes(row.trafficOut)}/s ↑
        </TableCell>
        <TableCell>
          <Badge tone={SEVERITY_TONE[row.severity]}>{t(`topo.inv.state.${row.severity}`)}</Badge>
        </TableCell>
        <TableCell>
          {impacted > 0 ? (
            <Badge tone={row.impactedCount > 0 ? 'crit' : 'warn'} title={t('topo.inv.impact.tip')}>
              {t('topo.inv.impact', { impacted: row.impactedCount, degraded: row.degradedCount })}
            </Badge>
          ) : (
            <span className="text-[11px] text-muted-foreground">—</span>
          )}
        </TableCell>
      </TableRow>
      {open && (
        <tr className="bg-muted/30">
          <td colSpan={isAll ? 10 : 9} className="px-6 py-2">
            {row.vms.length === 0 ? (
              <div className="text-[11px] text-muted-foreground">{t('topo.inv.noVms')}</div>
            ) : (
              <Table>
                <TableHeader>
                  <tr>
                    <TableHead>{t('topo.iface.col.iface')}</TableHead>
                    <TableHead>{t('topo.iface.col.vm')}</TableHead>
                    <TableHead>{t('topo.iface.col.ip')}</TableHead>
                    <TableHead>{t('topo.iface.col.mac')}</TableHead>
                    <TableHead>{t('topo.legend.node')}</TableHead>
                    <TableHead>{t('common.state')}</TableHead>
                  </tr>
                </TableHeader>
                <TableBody>
                  {row.vms.map((v) => (
                    <tr key={`${v.vmid}-${v.iface}`}>
                      <TableCell className="text-xs font-medium">{v.iface}</TableCell>
                      <TableCell className="text-xs">
                        <Link
                          to={vmLink({ endpointId: row.endpointId, vmid: v.vmid })}
                          title={t('topo.inv.vmLink')}
                          onClick={(e) => e.stopPropagation()}
                          className="inline-flex items-center gap-1 font-medium hover:text-primary hover:underline"
                        >
                          {v.name}
                          <ExternalLink className="h-3 w-3 shrink-0 text-muted-foreground" />
                        </Link>
                        <span className="ml-1 text-[10px] text-muted-foreground">{v.vmid}</span>
                        {/* TOP-F3 (plan 48, D3) — VM à une seule interface : pas de
                            redondance réseau (affichage seul, pas d'alarme). */}
                        {singleNic?.has(v.vmid) && (
                          <Badge tone="warn" title={t('topo.health.singleNic.tip')} className="ml-1">
                            {t('topo.health.singleNic')}
                          </Badge>
                        )}
                      </TableCell>
                      <TableCell className="font-mono text-[11px]">{v.ips?.join(', ') ?? v.ip ?? (v.ipMode ? t(`common.ip.${v.ipMode}`) : '—')}</TableCell>
                      <TableCell className="font-mono text-[10px] text-muted-foreground">{v.mac ?? '—'}</TableCell>
                      <TableCell className="text-xs text-muted-foreground">{v.node}</TableCell>
                      <TableCell>
                        <Badge tone={v.status === 'running' ? 'ok' : 'default'}>{t(`topo.status.${v.status}`)}</Badge>
                      </TableCell>
                    </tr>
                  ))}
                </TableBody>
              </Table>
            )}
          </td>
        </tr>
      )}
    </>
  );
}
