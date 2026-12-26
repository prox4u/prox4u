import { Fragment, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight, Search } from 'lucide-react';
import type { EndpointSnapshot, NodeTrendRow, NodeTrendsResponse } from '@prox4u/shared';
import type { BackupNodeCoverage, BackupNodeMap, NodeMatrixSortKey } from '@prox4u/shared';
import { buildNodeMatrixModel, lastTrendValue, usageSeverity } from '@prox4u/shared';
import { Badge } from '../../../components/ui/badge';
import { Button } from '../../../components/ui/button';
import { Input } from '../../../components/ui/input';
import { Sparkline } from '../../../components/ui/sparkline';
import { SortableHead, toggleSort, type SortState } from '../../../components/ui/sortable-head';
import { Table, TableBody, TableCell, TableHead, TableHeader } from '../../../components/ui/table';
import { useWidgetSetting } from '../../../core/widgets/use-widget-setting';
import { fetchNodeTrends } from '../../../core/api/apiClient';
import { useOvercommitConfig } from '../../../core/data/use-endpoint';
import { NodeHaBadge, NodeMaintenanceIcon } from './node-state-badges';
import { ShowBackupColToggle } from './backup-settings';

/**
 * Vue d'ensemble — matrice nœuds tous clusters (plan 23, OVW-C C2) :
 * GROUPES REPLIABLES par cluster avec en-tête agrégé (nœuds en ligne, CPU/RAM
 * moyens, compteur d'alertes), tri par colonne (`SortableHead`, DANS les
 * groupes — D1), recherche de nœud, filtre « alertes / hors ligne ». Colonne
 * « Cluster » conservée par ligne (D3). usageSeverity (overcommit.json) teinte
 * les %, VMs en marche/total, sparklines « Tendance 7 j » (#63), clic → page
 * nœud. Source : snapshot WS (NodeHealth + VmSummary) + GET /api/node-trends.
 * Plan 27 (OVW-B, D4) : colonne « Sans backup » par nœud (modèle shared
 * `backupByNode`, GET /api/backups) — visible par défaut, masquable G1.
 *
 * Persistance (G1, `useWidgetSetting`) : tri (sortKey/sortDir), filtre
 * alertes (alertsOnly) et groupes repliés (collapsed — chaîne CSV d'ids,
 * limitée à 128 car. côté serveur → au-delà, dégradation gracieuse : les
 * groupes excédentaires restent dépliés au rechargement). La RECHERCHE est
 * transitoire (non persistée). Modèle pur : shared `buildNodeMatrixModel`.
 * Nœud hors ligne : badge crit + cellules « — » (jamais de valeur inventée).
 */

/** Classes STATIQUES (le JIT Tailwind ne génère pas les classes dynamiques). */
const HEALTH_DOT: Record<'ok' | 'warn' | 'crit', string> = { ok: 'bg-ok', warn: 'bg-warn', crit: 'bg-crit' };

/** Clés de tri valides (défensive : une valeur persistée inconnue → tri nominal). */
const SORT_KEYS: NodeMatrixSortKey[] = ['node', 'state', 'cpu', 'ram', 'disk', 'vms'];

/** Direction du 1er clic par colonne : nom A→Z, le reste « problèmes/plus d'abord ». */
const INITIAL_DIR: Record<NodeMatrixSortKey, 'asc' | 'desc'> = {
  node: 'asc',
  state: 'desc',
  cpu: 'desc',
  ram: 'desc',
  disk: 'desc',
  vms: 'desc',
};

/**
 * #63 — cellule « Tendance 7 j » : deux sparklines CPU (gauche) / RAM (droite),
 * teintées usageSeverity de la DERNIÈRE valeur connue (cohérent avec les
 * cellules %), tooltip avec les dernières valeurs. Sans données → « — ».
 */
function TrendCell({ row }: { row: NodeTrendRow | undefined }) {
  const config = useOvercommitConfig();
  if (!row) return <span className="text-muted-foreground">—</span>;
  const cpu = lastTrendValue(row.points, 'cpu');
  const ram = lastTrendValue(row.points, 'ram');
  if (cpu == null && ram == null) return <span className="text-muted-foreground">—</span>;
  const toneCls = (v: number | null) => {
    if (v == null) return 'text-muted-foreground';
    const tone = usageSeverity(v, config);
    return tone === 'crit' ? 'text-crit' : tone === 'warn' ? 'text-warn' : 'text-ok';
  };
  const fmt = (v: number | null) => (v == null ? '—' : `${v.toFixed(0)} %`);
  return (
    <span className="inline-flex items-center gap-2 whitespace-nowrap">
      <span className={toneCls(cpu)} title={`CPU — ${fmt(cpu)}`}>
        <Sparkline values={row.points.map((p) => p.cpu)} ariaLabel="CPU" />
      </span>
      <span className={toneCls(ram)} title={`RAM — ${fmt(ram)}`}>
        <Sparkline values={row.points.map((p) => p.ram)} ariaLabel="RAM" />
      </span>
    </span>
  );
}

/**
 * Cellule « Sans backup » (plan 27 OVW-B, D4) — guests du nœud sans AUCUN
 * fichier de backup (templates exclus) : > 0 → warn (risque RPO), 0 → ok,
 * non chargé / inconnu → « — » (jamais de faux zéro). Nœud hors ligne → « — »
 * (convention de la matrice).
 */
function BackupCell({ cov }: { cov: BackupNodeCoverage | undefined }) {
  if (!cov) return <span className="text-muted-foreground">—</span>;
  if (cov.withoutBackup > 0) return <span className="font-medium text-warn">{cov.withoutBackup}</span>;
  return <span className="text-ok">0</span>;
}

export function NodeMatrixBody({ eps, backupNodes, refreshSignal = 0 }: { eps: EndpointSnapshot[]; backupNodes?: BackupNodeMap | null; refreshSignal?: number }) {
  const { t } = useTranslation();
  const config = useOvercommitConfig();

  // #63 — tendances 7 j (CPU/RAM par nœud) : montage + repli silencieux
  // (offline → « — », jamais de blocage de la carte).
  // OVW-D (plan 49, spec 02 §D.3) : le rafraîchissement 5 min est porté par le
  // coordinateur unique de la page (`refreshSignal`) — plus d'intervalle interne.
  const [trends, setTrends] = useState<NodeTrendsResponse | null>(null);
  useEffect(() => {
    let alive = true;
    fetchNodeTrends()
      .then((r) => {
        if (alive) setTrends(r);
      })
      .catch(() => {
        if (alive) setTrends(null);
      });
    return () => {
      alive = false;
    };
  }, [refreshSignal]);

  // OVW-D (plan 49, spec 02 §D.1) — tendances indexées par `endpoint\u0000nœud`
  // (UNE passe Map) au lieu de `trends.rows.find` PAR ligne de la matrice
  // (O(lignes × tendances) → O(lignes + tendances)). Comportement identique.
  const trendByKey = useMemo(() => {
    const m = new Map<string, NodeTrendRow>();
    for (const r of trends?.rows ?? []) m.set(`${r.endpoint}\u0000${r.node}`, r);
    return m;
  }, [trends]);

  // C2 — réglages PERSISTÉS par carte (G1). Défauts = rendu nominal (tri par
  // nom, pas de filtre, tout déplié) → add-only : rien n'est masqué par défaut.
  const [alertsOnly, setAlertsOnly] = useWidgetSetting<boolean>('overviewV5', 'nodes-matrix', 'alertsOnly', false);
  // Plan 27 (D4) : colonne « Sans backup » visible par défaut, masquable (G1).
  const [showBackupCol] = useWidgetSetting<boolean>('overviewV5', 'nodes-matrix', 'showBackupCol', true);
  const [sortKeyRaw, setSortKey] = useWidgetSetting<string>('overviewV5', 'nodes-matrix', 'sortKey', '');
  const [sortDirRaw, setSortDir] = useWidgetSetting<string>('overviewV5', 'nodes-matrix', 'sortDir', 'asc');
  const [collapsedRaw, setCollapsedRaw] = useWidgetSetting<string>('overviewV5', 'nodes-matrix', 'collapsed', '');
  // Recherche : transitoire (non persistée — filtre d'écran, pas un réglage).
  const [search, setSearch] = useState('');

  // Tri validé (valeur persistée inconnue/corrompue → null = tri nominal).
  const sort = useMemo<SortState<NodeMatrixSortKey> | null>(() => {
    if (!SORT_KEYS.includes(sortKeyRaw as NodeMatrixSortKey)) return null;
    return { key: sortKeyRaw as NodeMatrixSortKey, dir: sortDirRaw === 'desc' ? 'desc' : 'asc' };
  }, [sortKeyRaw, sortDirRaw]);

  const onSort = (key: NodeMatrixSortKey) => {
    const next = toggleSort(sort, key, INITIAL_DIR[key]);
    setSortKey(next.key);
    setSortDir(next.dir);
  };

  // Groupes repliés : chaîne CSV d'ids (D2). Un id tronqué par la limite de
  // 128 car. ne correspond à aucun groupe → ce groupe reste déplié (gracieux).
  const collapsed = useMemo(
    () => new Set(collapsedRaw.split(',').map((s) => s.trim()).filter(Boolean)),
    [collapsedRaw],
  );
  const toggleGroup = (epId: string) => {
    const next = new Set(collapsed);
    if (next.has(epId)) next.delete(epId);
    else next.add(epId);
    setCollapsedRaw([...next].join(','));
  };

  const model = useMemo(
    () => buildNodeMatrixModel(eps, { search, alertsOnly, sort }),
    [eps, search, alertsOnly, sort],
  );

  const pctCell = (pct: number | null) => {
    if (pct === null) return <span className="text-muted-foreground">—</span>;
    const tone = usageSeverity(pct, config);
    const color = tone === 'crit' ? 'text-crit' : tone === 'warn' ? 'text-warn' : 'text-ok';
    return <span className={`tabular-nums ${color}`}>{pct.toFixed(0)} %</span>;
  };
  const dash = <span className="text-muted-foreground">—</span>;
  const fmtAvg = (v: number | null) => (v == null ? '—' : `${v.toFixed(0)} %`);

  const totalVisible = model.groups.reduce((s, g) => s + g.rows.length, 0);
  const filtersActive = search.trim() !== '' || alertsOnly;

  return (
    <div className="flex h-full flex-col">
      {/* Barre d'outils C2 : recherche (transitoire) + filtre alertes (persisté). */}
      <div className="flex shrink-0 items-center gap-2 border-b px-3 py-2">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t('overview.nodesMatrix.v2.search')}
            aria-label={t('overview.nodesMatrix.v2.search')}
            className="h-7 w-44 pl-7 text-xs"
          />
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-pressed={alertsOnly}
          onClick={() => setAlertsOnly(!alertsOnly)}
          className={alertsOnly ? 'border-warn/40 bg-warn/15 text-warn hover:bg-warn/20' : undefined}
        >
          {t('overview.nodesMatrix.v2.alertsOnly')}
        </Button>
        {/* Plan 27 (D4) — affichage de la colonne « Sans backup » (persisté G1). */}
        <ShowBackupColToggle widgetId="nodes-matrix" />
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {totalVisible === 0 ? (
          <div className="flex h-full items-center justify-center px-4 text-center text-xs text-muted-foreground">
            {filtersActive ? t('overview.nodesMatrix.v2.noMatch') : t('overview.nodesMatrix.none')}
          </div>
        ) : (
          <Table>
            <TableHeader>
              <tr>
                <TableHead>{t('overview.cluster')}</TableHead>
                <SortableHead label={t('topbar.nodes')} sortKey="node" sort={sort} onSort={onSort} />
                <SortableHead label={t('common.state')} sortKey="state" sort={sort} onSort={onSort} />
                <SortableHead label="CPU" sortKey="cpu" sort={sort} onSort={onSort} />
                <SortableHead label="RAM" sortKey="ram" sort={sort} onSort={onSort} />
                <SortableHead label={t('metrics.disk')} sortKey="disk" sort={sort} onSort={onSort} />
                <SortableHead label="VMs" sortKey="vms" sort={sort} onSort={onSort} />
                {/* Plan 27 (D4) — colonne « Sans backup » (masquable G1, non triable :
                    donnée asynchrone hors modèle shared — backlog documenté). */}
                {showBackupCol && <TableHead>{t('backups.summary.withoutBackup')}</TableHead>}
                <TableHead>{t('overview.nodesMatrix.trend')}</TableHead>
              </tr>
            </TableHeader>
            <TableBody>
              {model.groups.map((group) => {
                const isCollapsed = collapsed.has(group.endpointId);
                return (
                  <Fragment key={group.endpointId}>
                    {/* En-tête de groupe (cluster) : santé, nom, agrégats, alertes, repli. */}
                    <tr className="bg-muted/40">
                      <td colSpan={showBackupCol ? 9 : 8} className="p-0">
                        <button
                          type="button"
                          onClick={() => toggleGroup(group.endpointId)}
                          aria-expanded={!isCollapsed}
                          aria-label={t('overview.nodesMatrix.v2.collapse', { name: group.endpointName })}
                          className="flex w-full items-center gap-2 overflow-hidden px-3 py-1.5 text-left text-xs font-medium hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                        >
                          {isCollapsed ? (
                            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
                          ) : (
                            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
                          )}
                          <span className={`h-2 w-2 shrink-0 rounded-full ${HEALTH_DOT[group.health]}`} aria-hidden />
                          <span className="min-w-0 flex-1 truncate">{group.endpointName}</span>
                          <span className="shrink-0 tabular-nums text-muted-foreground">
                            {t('overview.nodesMatrix.v2.nodesOnline', { online: group.onlineCount, total: group.totalCount })}
                          </span>
                          <span className="hidden shrink-0 whitespace-nowrap text-muted-foreground lg:inline">
                            {t('overview.nodesMatrix.v2.avgCpu')} {fmtAvg(group.avgCpuPct)} ·{' '}
                            {t('overview.nodesMatrix.v2.avgRam')} {fmtAvg(group.avgRamPct)}
                          </span>
                          {group.alertCount > 0 && (
                            <Badge
                              tone={group.health === 'crit' ? 'crit' : 'warn'}
                              className="shrink-0"
                              title={t('overview.nodesMatrix.v2.alertsCount', { count: group.alertCount })}
                            >
                              {group.alertCount}
                            </Badge>
                          )}
                        </button>
                      </td>
                    </tr>
                    {!isCollapsed &&
                      group.rows.map(({ node, vmsRunning, vmsTotal }) => (
                        <tr key={`${group.endpointId}-${node.node}`}>
                          {/* Colonne « Cluster » conservée par ligne (D3). */}
                          <TableCell className="whitespace-nowrap text-muted-foreground">{group.endpointName}</TableCell>
                          <TableCell>
                            <span className="inline-flex items-center gap-1.5">
                              <Link
                                to={`/e/${encodeURIComponent(group.endpointId)}/n/${encodeURIComponent(node.node)}`}
                                className="font-medium hover:text-primary hover:underline"
                              >
                                {node.node}
                              </Link>
                              <NodeMaintenanceIcon node={node} />
                              <NodeHaBadge node={node} />
                            </span>
                          </TableCell>
                          <TableCell>
                            {node.online ? (
                              <span className="whitespace-nowrap text-ok">● {t('nodes.online')}</span>
                            ) : (
                              <Badge tone="crit">{t('nodes.offline')}</Badge>
                            )}
                          </TableCell>
                          <TableCell>{node.online ? pctCell(node.cpuPct) : dash}</TableCell>
                          <TableCell>{node.online ? pctCell(node.ramPct) : dash}</TableCell>
                          <TableCell>{node.online ? pctCell(node.diskPct) : dash}</TableCell>
                          <TableCell className="tabular-nums">{node.online ? `${vmsRunning}/${vmsTotal}` : dash}</TableCell>
                          {showBackupCol && (
                            <TableCell className="tabular-nums">
                              {node.online ? <BackupCell cov={backupNodes?.[group.endpointId]?.[node.node]} /> : dash}
                            </TableCell>
                          )}
                          <TableCell>
                            {node.online ? (
                              <TrendCell row={trendByKey.get(`${group.endpointId}\u0000${node.node}`)} />
                            ) : (
                              dash
                            )}
                          </TableCell>
                        </tr>
                      ))}
                  </Fragment>
                );
              })}
            </TableBody>
          </Table>
        )}
      </div>
    </div>
  );
}