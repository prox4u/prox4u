import { Profiler, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, ArrowRight, Info, Loader2, X, Library } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import type {
  BackupsResponse,
  EndpointSnapshot,
  MetricsTimeframe,
  PbsResponse,
  StaleEndpointRef,
  NodeSensorsResponse,
  NodeSystemRow,
  ProxmoxInventoryResponse,
  EndpointTableSortKey,
  OvercommitConfig,
  OvercommitMetric,
  OvercommitRiskResponse,
  OvercommitScale,
  OverviewScope,
  PageConfig,
  PoolAggregate,
  SeverityOrNa,
  WidgetItem,
} from '@prox4u/shared';
import {
  BACKUP_STALE_HOURS,
  addWidget,
  aggregateKpis,
  backupByCluster,
  backupByNode,
  backupFleetSummary,
  buildEndpointTableModel,
  matchNodeRef,
  mergePageConfig,
  nodeLossCapacityCheck,
  overcommitTone,
  pbsDatastoreRows,
  parseScopeParam,
  removeWidget,
  resolveScopeEndpoints,
  serializeScopeParam,
  topologySituation,
  usageSeverity,
  // 62 OVW-E (plan 62, arbitrage C) — filtrage des cartes par droits module.
  visibleWidgetSpecs,
  // 62 OVW-E (plan 62) — lot ⑥ : dispositions DSI / Exploitation.
  OVERVIEW_PRESETS,
  packPresetLayout,
  type WallPageConfig,
} from '@prox4u/shared';
import { useMulti, useOvercommitConfig } from '../../../core/data/use-endpoint';
// 62 OVW-E (plan 62, arbitrage C) — droits de module (filtre du catalogue).
import { useAuth } from '../../../store/auth';
import { useDashboard } from '../../../core/data/dashboard';
import { fetchBackups, fetchNodeSensors, fetchNodeSystem, fetchProxmoxInventory, fetchPbs, fetchTasks, type TasksResponse } from '../../../core/api/apiClient';
import { RecentTasksBody, LastMigrationsBody } from '../components/tasks-card';
import { ResourceChartBody, resourceCurrent } from '../components/resource-chart';
import { NodeMatrixBody } from '../components/node-matrix-card';
import { NodesHeatmapBody } from '../components/nodes-heatmap-card';
import { AlertsGroupsBody } from '../components/alerts-groups-card';
import { SystemNodesBody } from '../components/system-nodes-card';
import { TempNodesBody } from '../components/temp-nodes-card';
import { CveNodesBody } from '../components/cve-nodes-card';
import { PraPanelBody } from '../components/pra-panel';
import { SitesMapBody, sitesMapSummary } from '../components/sites-map-card';
// OVW-D (plan 49) — carte « Résilience » (fusion cluster-n1 + whatif-spof + RTO/RPO WIF-C).
import { ResilienceCard } from '../components/resilience-card';
import { PhysicalMapBody } from '../components/physical-map-card';
import { TopologyTreeBody } from '../components/topology-tree';
import { VmsByTagBody } from '../components/vms-by-tag-card';
import { InfluxDbBody } from '../components/influxdb-card';
import { InfluxFreshnessBody } from '../components/influx-freshness-body';
// Plan 27 — OVW-B : volet Backup (4 widgets add-only + réglages G1).
import { BackupKpiBody } from '../components/backup-kpi-card';
import { BackupClustersBody } from '../components/backup-clusters-card';
import { PbsDatastoresBody } from '../components/pbs-datastores-card';
import { BackupNightBody } from '../components/backup-night-card';
// DRF-D2 (plan 52) — carte « Dérive de configuration » (famille 'drift',
// bibliothèque par défaut — D3).
import { DriftSummaryBody } from '../components/drift-summary-card';
// 62 OVW-E (plan 62) — lot ① : corps top consommateurs (composant v5 existant).
import { TopConsumersBody } from '../components/top-consumers';
// 62 OVW-E (plan 62) — lot ② : score de configuration par cluster.
import { AuditSummaryBody } from '../components/audit-summary-card';
// 62 OVW-E (plan 62) — lot ③ : coûts du mois par cluster.
import { CostsSummaryBody } from '../components/costs-summary-card';
// 62 OVW-E (plan 62) — lot ④ : 10 derniers événements d'exploitation.
import { TimelineRecentBody } from '../components/timeline-recent-card';
// 62 OVW-E (plan 62) — lot ⑤ : homogénéité des versions PVE par cluster.
import { PveVersionsBody } from '../components/pve-versions-card';
import { ShowBackupColToggle, StaleHoursSetting, validStaleHours } from '../components/backup-settings';
import { Badge } from '../../../components/ui/badge';
import { Select } from '../../../components/ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader } from '../../../components/ui/table';
import { SortableHead, toggleSort, type SortState } from '../../../components/ui/sortable-head';
import { KpiCpuRamBody, KpiNodesBody, KpiStorageBody, KpiVmsBody } from '../components/kpi-row';
import { useUserConfig } from '../../../store/user-config';
import { WidgetGridLayout } from '../../../core/widgets/widget-grid';
import { WidgetLibraryPanel } from '../../../core/widgets/widget-library';
import { WidgetToolbar } from '../../../core/widgets/widget-toolbar';
import { RangeSelectorInline, TIME_RANGES } from '../../../core/widgets/range-selector';
import { useWidgetSetting } from '../../../core/widgets/use-widget-setting';
import { useLegacyConfigSeed } from '../../../core/widgets/use-legacy-config-seed';
import { MAX_GRID_CLUSTERS, overviewSpecs } from '../../../core/widgets/catalog';
import { ScopeBar } from '../components/scope-bar';
import { layoutsEqual, type CoreWidgetDef } from '../../../core/widgets/types';

/**
 * Vue d'ensemble v3 — grilles personnalisables par utilisateur :
 * drag/resize des cartes, retrait → bibliothèque, réinsertion, reset ;
 * persistance par user (GET/PUT/DELETE /api/user-config, page « overviewV5 »).
 *
 * Catalogue de widgets :
 *  - res-cpu / res-ram / res-storage : graphes ressources 7 j — DEUX niveaux de
 *    sélection de cluster (« Tous les clusters » / un cluster) :
 *    · EN-TÊTE DE PAGE (rétabli 2026-12-18 — parité v4) : pilote les 3
 *      graphiques à la fois ; « Personnalisé par graphique » si les 3 divergent ;
 *    · EN-TÊTE DE CHAQUE graphe (S6.3, persistés par carte) : réglage fin indépendant.
 *    Courbes, valeur courante et ligne d'allocation suivent le cluster choisi
 *    (API /api/metrics?endpoint=<id> déjà supportée — 100 % frontend) ;
 *  - kpi-nodes / kpi-cpu / kpi-storage / kpi-vms : cartes KPI ;
 *  - NOUVEAUTÉ v4 (production multi-clusters) :
 *    - nodes-matrix : matrice nœuds tous clusters (une ligne par nœud, groupés
 *      par cluster, usage CPU/RAM/disque teinté selon overcommit.json, VMs
 *      en marche/total, clic → page nœud — données du snapshot WS, zéro API) ;
 *  - sys-nodes : tableau Système cross-node (agent hôte Telegraf) ;
 *  - NOUVEAUTÉ v3 (bibliothèque complétée, référence ProxMenux) :
 *    - temp-nodes : températures par nœud (max capteurs + max disques SMART,
 *      live /api/node-sensors — équivalent de la jauge « Température » du
 *      dashboard ProxMenux, vue parc) ;
 *  - ep-<endpointId> : cartes endpoints (dynamiques — un nouveau endpoint est
 *    ajouté au layout par le merge, un endpoint retiré va en bibliothèque) ;
 *  - alerts / table : alertes + inventaire endpoints.
 *
 * Les positions persistées priment ; le layout par défaut est le « design
 * validé » v1 + la rangée temp-nodes v3 + la rangée nodes-matrix v4
 * (overviewDefaultLayout). Pour les layouts déjà sauvegardés (v2/v3), le
 * widget s'ajoute en bas par le merge. Les scopes user-config sont inchangés.
 * Plan 27 (OVW-B) : la rangée KPIs est suivie du KPI backup + de la table
 * backups par cluster (les layouts sauvegardés existants sont inchangés).
 */

/**
 * Layout par défaut de la vue d'ensemble : graphes ressources en tête (avec
 * sélecteur de cluster dans l'en-tête de page), rangée de KPIs, matrice nœuds
 * tous clusters (v4 — pleine largeur, h=4), rangée système (Système par nœud —
 * tableau cross-node agent hôte, pleine largeur, h=5), rangée températures par
 * nœud (v3 — capteurs + disques SMART, pleine largeur, h=4), cartes endpoints
 * (3/rangée), puis alertes + table. I/O disques par device et CPU par cœur
 * vivent dans le Monitor du nœud (Vue VM) — drill-down d'un nœud.
 * NB : v4 = v3 + la rangée nodes-matrix ; les positions persistées priment (le
 * widget s'ajoute en bas par le merge pour les layouts déjà sauvegardés).
 */
function overviewDefaultLayout(eps: EndpointSnapshot[]): WidgetItem[] {
  // Plan 27 (OVW-B) — volet Backup : KPI backup (3×2 juste après la rangée
  // KPIs — « rangée KPIs » de la source) + table par cluster (12×4). Le reste
  // de la chaîne descend d'autant ; les layouts DÉJÀ sauvegardés sont
  // inchangés (le merge ajoute les widgets neufs en bas — pattern plans 23/24).
  const BACKUP_KPI_Y = 5;
  const BACKUP_KPI_H = 2;
  const BACKUP_CL_Y = BACKUP_KPI_Y + BACKUP_KPI_H;
  const BACKUP_CL_H = 4;
  const MATRIX_ROW_Y = BACKUP_CL_Y + BACKUP_CL_H;
  const MATRIX_ROW_H = 4;
  // Plan 24 — carte de chaleur des nœuds (rangée dérivée après la matrice ; les
  // layouts déjà sauvegardés sont inchangés — le merge ajoute le widget en bas).
  const HEAT_ROW_Y = MATRIX_ROW_Y + MATRIX_ROW_H;
  const HEAT_ROW_H = 4;
  const SYS_ROW_Y = HEAT_ROW_Y + HEAT_ROW_H;
  const SYS_ROW_H = 5;
  const TEMP_ROW_Y = SYS_ROW_Y + SYS_ROW_H;
  const TEMP_ROW_H = 4;
  const PRA_ROW_Y = TEMP_ROW_Y + TEMP_ROW_H;
  const PRA_ROW_H = 4;
  const SITES_ROW_Y = PRA_ROW_Y + PRA_ROW_H;
  const SITES_ROW_H = 4;
  const INFLUX_ROW_Y = SITES_ROW_Y + SITES_ROW_H;
  const INFLUX_ROW_H = 4;
  const epY = INFLUX_ROW_Y + INFLUX_ROW_H;
  const epItems = eps.map((ep, i) => ({
    widgetId: `ep-${ep.id}`,
    x: (i % 3) * 4,
    y: epY + Math.floor(i / 3) * 3,
    w: 4,
    h: 3,
  }));
  const bottomY = epY + Math.ceil(eps.length / 3) * 3;
  return [
    { widgetId: 'res-cpu', x: 0, y: 0, w: 4, h: 3 },
    { widgetId: 'res-ram', x: 4, y: 0, w: 4, h: 3 },
    { widgetId: 'res-storage', x: 8, y: 0, w: 4, h: 3 },
    { widgetId: 'kpi-nodes', x: 0, y: 3, w: 3, h: 2 },
    { widgetId: 'kpi-cpu', x: 3, y: 3, w: 3, h: 2 },
    { widgetId: 'kpi-storage', x: 6, y: 3, w: 3, h: 2 },
    { widgetId: 'kpi-vms', x: 9, y: 3, w: 3, h: 2 },
    // Plan 27 (OVW-B) — volet Backup : KPI parc + table par cluster (D2 :
    // dans la grille par défaut ; pbs-datastores / backup-night → bibliothèque).
    { widgetId: 'kpi-backup', x: 0, y: BACKUP_KPI_Y, w: 3, h: BACKUP_KPI_H },
    { widgetId: 'backup-clusters', x: 0, y: BACKUP_CL_Y, w: 12, h: BACKUP_CL_H },
    { widgetId: 'nodes-matrix', x: 0, y: MATRIX_ROW_Y, w: 12, h: MATRIX_ROW_H },
    { widgetId: 'nodes-heatmap', x: 0, y: HEAT_ROW_Y, w: 12, h: HEAT_ROW_H },
    { widgetId: 'sys-nodes', x: 0, y: SYS_ROW_Y, w: 12, h: SYS_ROW_H },
    { widgetId: 'temp-nodes', x: 0, y: TEMP_ROW_Y, w: 12, h: TEMP_ROW_H },
    { widgetId: 'pra-global', x: 0, y: PRA_ROW_Y, w: 12, h: PRA_ROW_H },
    // Carte des sites (G10, GitHub #67 — schématique) : blocs sites colorés
    // par santé des nœuds, absorption PRA, clic → endpoint.
    { widgetId: 'sites-map', x: 0, y: SITES_ROW_Y, w: 12, h: SITES_ROW_H },
    // InfluxDB 3 Core (santé de la base de métriques) — ligne pleine largeur
    // (pattern pra-global) ; visible par défaut, redimensionnable par l'user.
    { widgetId: 'influxdb', x: 0, y: INFLUX_ROW_Y, w: 12, h: INFLUX_ROW_H },
    ...epItems,
    // Tâches PVE (C2, GitHub #53) — rangée au-dessus d'alertes/table.
    { widgetId: 'recent-tasks', x: 0, y: bottomY, w: 6, h: 3 },
    { widgetId: 'last-migrations', x: 6, y: bottomY, w: 6, h: 3 },
    // CVE par nœud (F2, GitHub #56) — pleine largeur sous les tâches.
    { widgetId: 'cve-nodes', x: 0, y: bottomY + 3, w: 12, h: 3 },
    { widgetId: 'alerts', x: 0, y: bottomY + 6, w: 5, h: 3 },
    { widgetId: 'table', x: 5, y: bottomY + 6, w: 7, h: 3 },
  ];
}

/** Sévérité globale d'un endpoint = la plus sévère (cpu/ram/storage), « na » ignorée. */
function overallRisk(sevs: SeverityOrNa[]): SeverityOrNa {
  const list = sevs.filter((s) => s !== 'na');
  if (list.length === 0) return 'na';
  if (list.includes('crit')) return 'crit';
  if (list.includes('warn')) return 'warn';
  return 'ok';
}

/**
 * Bandeau « données datées » (OVW-A2) : quand au moins un endpoint est en
 * erreur ou au snapshot périmé, les KPIs globaux mélangent des valeurs datées —
 * on le DIT (nombre + heure du plus ancien snapshot périmé + détail par nom).
 * L'exclusion des agrégats reste une option V2 (opt-in) — pas de chiffres
 * changés en silence.
 */
function StaleBanner({ stale }: { stale: StaleEndpointRef[] }) {
  const { t } = useTranslation();
  const dated = stale.filter((s) => s.generatedAt > 0);
  const oldest = dated.length ? Math.min(...dated.map((s) => s.generatedAt)) : null;
  const time = oldest == null ? '—' : new Date(oldest).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const names = stale.map((s) => `${s.name} (${s.generatedAt > 0 ? new Date(s.generatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '—'})`).join(', ');
  return (
    <div className="mb-3 flex items-start gap-2 rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-sm text-warn" role="status">
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
      <div>
        <p>{t('overview.staleBanner', { count: stale.length, time })}</p>
        <p className="text-xs opacity-80">{t('overview.staleDetail', { names })}</p>
      </div>
    </div>
  );
}

function healthTone(label: 'nominal' | 'degraded' | 'critical'): 'ok' | 'warn' | 'crit' {
  return label === 'nominal' ? 'ok' : label === 'degraded' ? 'warn' : 'crit';
}

/** Teinte de la sévérité PRA (badge du widget « PRA global »). */
const PRA_SEV_TONE = { ok: 'ok', warn: 'warn', crit: 'crit', na: 'default' } as const;

/** Valeur interne du sélecteur d'en-tête quand les 3 graphiques divergent. */
const HEADER_EP_CUSTOM = '__custom__';

/** Teinte du score de configuration (audit) : ≥80 ok · 50–79 warn · <50 crit. */
function auditScoreTone(score: number): 'ok' | 'warn' | 'crit' {
  if (score >= 80) return 'ok';
  if (score >= 50) return 'warn';
  return 'crit';
}

/** Cellule du score d'audit (2ᵉ score de configuration) — teinte selon le score, lien vers /audit. */
function auditScoreCell(score: number | null) {
  if (score === null) return <span className="text-muted-foreground">—</span>;
  const tone = auditScoreTone(score);
  const color = tone === 'crit' ? 'text-crit' : tone === 'warn' ? 'text-warn' : 'text-ok';
  return <span className={`tabular-nums font-medium ${color}`}>{score}</span>;
}

/**
 * CORPS de la carte endpoint (score / erreur) — l'en-tête (nom + badge santé)
 * est porté par la frame du widget ; le badge de santé est rendu dans le slot
 * « extra » de l'en-tête (voir le catalogue).
 */
function EndpointHealthBody({ ep }: { ep: EndpointSnapshot }) {
  const { t } = useTranslation();
  const snap = ep.snapshot;
  return (
    <div className="relative flex h-full flex-col justify-end gap-2">
      {ep.ok && snap ? (
        // Corps entier cliquable vers le détail endpoint — la flèche est
        // l'affordance (décalage + coloration au survol), plus un ornement mort.
          <>
        <Link
          to={`/e/${encodeURIComponent(ep.id)}`}
          className="group flex w-full items-end justify-between gap-3"
        >
          <div>
                        <div className="whitespace-nowrap text-3xl font-bold tabular-nums">
              {Math.round(snap.health.score)}
              <span className="ml-1 text-sm font-normal text-muted-foreground">/ 100</span>
            </div>
            <div className="mt-1 text-xs text-muted-foreground">
              {snap.cluster.nodesOnline}/{snap.cluster.nodesTotal} {t('topbar.nodes')} · {snap.kpis.vmsRunning}/
              {snap.kpis.vmsTotal} VMs
              {snap.cluster.quorumState === 'lost' && (
                <span className="ml-1 font-medium text-crit">· {t('cluster.quorumLost')}</span>
              )}
            </div>
          </div>
          <ArrowRight className="h-4 w-4 text-muted-foreground transition-all group-hover:translate-x-0.5 group-hover:text-primary" />
        </Link>
          {snap.health.penalties.length > 0 && (
            <ul className="min-h-0 flex-1 space-y-0.5 overflow-y-auto text-xs text-muted-foreground">
              {snap.health.penalties.map((p) => (
                <li key={p.reasonKey} className="flex items-center justify-between gap-2">
                  <span className="truncate" title={t(p.reasonKey, p.params)}>{t(p.reasonKey, p.params)}</span>
                  <span className="shrink-0 font-medium text-crit">−{p.points}</span>
                </li>
              ))}
            </ul>
          )}
        </>
      ) : (
        <div className="flex items-start gap-2 text-xs text-crit">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span className="line-clamp-2">{ep.error ?? t('endpoint.noData')}</span>
        </div>
      )}
          {ep.ok && snap && (
            <span
              className="absolute right-0 top-0 text-muted-foreground"
              title={t('endpoint.score.info.tip')}
            >
              <Info className="h-3.5 w-3.5" />
            </span>
          )}
    </div>
  );
}

function pctCell(pct: number | null, config: OvercommitConfig) {
  if (pct === null) return <span className="text-muted-foreground">—</span>;
  const tone = usageSeverity(pct, config);
  const color = tone === 'crit' ? 'text-crit' : tone === 'warn' ? 'text-warn' : 'text-ok';
  return <span className={`tabular-nums ${color}`}>{pct.toFixed(0)} %</span>;
}

/** Cellule de ratio de surallocation (×N.N) — teinte selon l'échelle de la ressource. */
function ratioCell(metric: OvercommitMetric | null) {
  if (metric === null || metric.ratio === null) return <span className="text-muted-foreground">—</span>;
  const color = metric.tone === 'crit' ? 'text-crit' : metric.tone === 'warn' ? 'text-warn' : 'text-foreground';
  return <span className={`tabular-nums ${color}`}>×{metric.ratio.toFixed(1)}</span>;
}

/**
 * Cellule de risque dynamique (pire cas p95 7 j) — la sévérité la plus forte
 * gagne. **COMPOSANT** (et non fonction appelée par ligne) : `useTranslation()`
 * dans une fonction appelée par ligne fait varier le nombre de hooks avec le
 * nombre d'endpoints (« Rendered more/fewer hooks » — bug OVW-A1, plan 02).
 */
function RiskCell({ r }: { r: OvercommitRiskResponse | undefined }) {
  const { t } = useTranslation();
  if (!r) return <span className="text-muted-foreground">—</span>;
  const sev = overallRisk([r.cpu.severity, r.ram.severity, r.storage.severity]);
  if (sev === 'na') return <span className="text-muted-foreground" title={t('overcommit.insufficientData')}>—</span>;
  return <Badge tone={sev}>{t(`risk.${sev}`)}</Badge>;
}

/** Clés de tri valides (défensive : valeur persistée inconnue → ordre d'entrée). */
const TABLE_SORT_KEYS: EndpointTableSortKey[] = [
  'endpoint',
  'state',
  'nodes',
  'vms',
  'cpu',
  'ram',
  'disk',
  'ocCpu',
  'ocRam',
  'ocDisk',
  'risk',
  'health',
  'audit',
];

/** Direction du 1er clic par colonne (C5) : nom A→Z, le reste « problèmes/plus d'abord ». */
const TABLE_INITIAL_DIR: Record<EndpointTableSortKey, 'asc' | 'desc'> = {
  endpoint: 'asc',
  state: 'desc',
  nodes: 'desc',
  vms: 'desc',
  cpu: 'desc',
  ram: 'desc',
  disk: 'desc',
  ocCpu: 'desc',
  ocRam: 'desc',
  ocDisk: 'desc',
  risk: 'desc',
  health: 'desc',
  audit: 'desc',
};

/** Métrique d'agrégat (moyenne de ratios) — tone via les mêmes échelles que les lignes. */
function aggRatio(ratio: number | null, scale: OvercommitScale): OvercommitMetric | null {
  return ratio === null ? null : { ratio, tone: overcommitTone(ratio, scale) };
}

/** Cellule « Backup » (couverture %) : 100 % ok · partiel warn · 0 % crit — null → « — ». */
function backupCoverageCell(pct: number | null) {
  if (pct === null) return <span className="text-muted-foreground">—</span>;
  const rounded = Math.round(pct);
  const color = rounded >= 100 ? 'text-ok' : rounded > 0 ? 'text-warn' : 'text-crit';
  return <span className={`tabular-nums ${color}`}>{rounded} %</span>;
}

/**
 * CORPS du tableau endpoints (l'en-tête est porté par la frame du widget).
 * Plan 26 (OVW-C C5) : TRI par colonne sur les 13 colonnes (`SortableHead`, état
 * persisté G1, null toujours en dernier — modèle pur shared `buildEndpointTableModel`)
 * + LIGNE D'AGRÉGAT en pied (sommes / moyennes / pire risque, indépendants du tri).
 * Plan 27 (OVW-B, D4) : colonne « Backup » (couverture % par endpoint) en DERNIER
 * — visible par défaut, masquable G1 (bouton dans l'en-tête de carte) ; NON triable
 * (donnée asynchrone hors modèle shared — backlog documenté).
 */
function EndpointsTableBody({ eps, backupCoverage }: { eps: EndpointSnapshot[]; backupCoverage?: Record<string, number | null> }) {
  const { t } = useTranslation();
  const config = useOvercommitConfig();
  const risk = useDashboard((s) => s.risk);

  // Plan 27 (D4) : colonne « Backup » visible par défaut, masquable (G1).
  const [showBackupCol] = useWidgetSetting<boolean>('overviewV5', 'table', 'showBackupCol', true);

  // Tri persisté par carte (G1) ; valeur inconnue/corrompue → ordre d'entrée.
  const [sortKeyRaw, setSortKey] = useWidgetSetting<string>('overviewV5', 'table', 'sortKey', '');
  const [sortDirRaw, setSortDir] = useWidgetSetting<string>('overviewV5', 'table', 'sortDir', 'asc');
  const sort = useMemo<SortState<EndpointTableSortKey> | null>(() => {
    if (!TABLE_SORT_KEYS.includes(sortKeyRaw as EndpointTableSortKey)) return null;
    return { key: sortKeyRaw as EndpointTableSortKey, dir: sortDirRaw === 'desc' ? 'desc' : 'asc' };
  }, [sortKeyRaw, sortDirRaw]);
  const onSort = (key: EndpointTableSortKey) => {
    const next = toggleSort(sort, key, TABLE_INITIAL_DIR[key]);
    setSortKey(next.key);
    setSortDir(next.dir);
  };

  // Sévérité globale overcommit-risk par endpoint (store async) — clé de tri « risque ».
  const riskSev = useMemo(() => {
    const out: Record<string, SeverityOrNa | undefined> = {};
    for (const [id, r] of Object.entries(risk)) {
      out[id] = overallRisk([r.cpu.severity, r.ram.severity, r.storage.severity]);
    }
    return out;
  }, [risk]);

  const model = useMemo(() => buildEndpointTableModel(eps, { sort, riskSev }), [eps, sort, riskSev]);
  const agg = model.agg;

  return (
    <div className="h-full overflow-x-auto">
      <Table>
        <TableHeader>
          <tr>
            <SortableHead label={t('overview.col.endpoint')} sortKey="endpoint" sort={sort} onSort={onSort} />
            <SortableHead label={t('common.state')} sortKey="state" sort={sort} onSort={onSort} />
            <SortableHead label={t('topbar.nodes')} sortKey="nodes" sort={sort} onSort={onSort} />
            <SortableHead label="VMs" sortKey="vms" sort={sort} onSort={onSort} />
            <SortableHead label="CPU" sortKey="cpu" sort={sort} onSort={onSort} />
            <SortableHead label="RAM" sortKey="ram" sort={sort} onSort={onSort} />
            <SortableHead label={t('metrics.disk')} sortKey="disk" sort={sort} onSort={onSort} />
            <SortableHead label={t('overview.col.overcommitCpu')} sortKey="ocCpu" sort={sort} onSort={onSort} title={t('overcommit.hint')} />
            <SortableHead label={t('overview.col.overcommitRam')} sortKey="ocRam" sort={sort} onSort={onSort} title={t('overcommit.hint')} />
            <SortableHead label={t('overview.col.overcommitDisk')} sortKey="ocDisk" sort={sort} onSort={onSort} title={t('overcommit.hint')} />
            <SortableHead label={t('overview.col.risk')} sortKey="risk" sort={sort} onSort={onSort} title={t('overcommit.riskHint')} />
            <SortableHead label={t('health.score')} sortKey="health" sort={sort} onSort={onSort} />
            <SortableHead label={t('audit.scoreCol')} sortKey="audit" sort={sort} onSort={onSort} title={t('audit.scoreDesc')} />
            {showBackupCol && <TableHead title={t('overview.backup.col.coverageEp')}>{t('overview.backup.col.coverageEp')}</TableHead>}
          </tr>
        </TableHeader>
        <TableBody>
          {model.rows.map((row) => (
            <tr key={row.endpointId}>
              <TableCell>
                <Link to={`/e/${encodeURIComponent(row.endpointId)}`} className="font-medium hover:text-primary hover:underline">
                  {row.endpointName}
                </Link>
              </TableCell>
              <TableCell>
                {row.state === 'error' ? (
                  <Badge tone="crit">{t('common.error')}</Badge>
                ) : row.state === 'nodata' ? (
                  <Badge>{t('common.noData')}</Badge>
                ) : (
                  <Badge tone={healthTone(row.state)}>{t(`health.${row.state}`)}</Badge>
                )}
              </TableCell>
              <TableCell className="tabular-nums">
                {row.nodesTotal !== null ? `${row.nodesOnline}/${row.nodesTotal}` : '—'}
              </TableCell>
              <TableCell className="tabular-nums">
                {row.vmsTotal !== null ? `${row.vmsRunning}/${row.vmsTotal}` : '—'}
              </TableCell>
              <TableCell>{pctCell(row.cpuPct, config)}</TableCell>
              <TableCell>{pctCell(row.ramPct, config)}</TableCell>
              <TableCell>{pctCell(row.diskPct, config)}</TableCell>
              <TableCell>{ratioCell(row.ocCpu)}</TableCell>
              <TableCell>{ratioCell(row.ocRam)}</TableCell>
              <TableCell>{ratioCell(row.ocDisk)}</TableCell>
              <TableCell><RiskCell r={risk[row.endpointId]} /></TableCell>
              <TableCell className="tabular-nums">{row.healthScore !== null ? Math.round(row.healthScore) : '—'}</TableCell>
              <TableCell>{auditScoreCell(row.auditScore)}</TableCell>
              {showBackupCol && <TableCell>{backupCoverageCell(backupCoverage?.[row.endpointId] ?? null)}</TableCell>}
            </tr>
          ))}
        </TableBody>
        {/* Ligne d'agrégat en pied (C5/D3) : sommes + moyennes + pire risque, tous clusters. */}
        <tfoot>
          <tr className="border-t bg-muted/40 font-medium">
            <TableCell>{t('overview.table.v2.agg')}</TableCell>
            <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
              {t('overview.table.v2.aggClusters', { count: agg.clusterCount })}
            </TableCell>
            <TableCell className="tabular-nums">{agg.nodesTotal > 0 ? `${agg.nodesOnline}/${agg.nodesTotal}` : '—'}</TableCell>
            <TableCell className="tabular-nums">{agg.vmsTotal > 0 ? `${agg.vmsRunning}/${agg.vmsTotal}` : '—'}</TableCell>
            <TableCell>{pctCell(agg.avgCpuPct, config)}</TableCell>
            <TableCell>{pctCell(agg.avgRamPct, config)}</TableCell>
            <TableCell>{pctCell(agg.avgDiskPct, config)}</TableCell>
            <TableCell>{ratioCell(aggRatio(agg.avgOcCpu, config.cpu))}</TableCell>
            <TableCell>{ratioCell(aggRatio(agg.avgOcRam, config.ram))}</TableCell>
            <TableCell>{ratioCell(aggRatio(agg.avgOcDisk, config.disk))}</TableCell>
            <TableCell>
              {agg.worstRisk ? (
                <Badge tone={agg.worstRisk}>{t(`risk.${agg.worstRisk}`)}</Badge>
              ) : (
                <span className="text-muted-foreground">—</span>
              )}
            </TableCell>
            <TableCell className="tabular-nums">{agg.avgHealth !== null ? Math.round(agg.avgHealth) : '—'}</TableCell>
            <TableCell>{auditScoreCell(agg.avgAudit !== null ? Math.round(agg.avgAudit) : null)}</TableCell>
            {showBackupCol && <TableCell><span className="text-muted-foreground">—</span></TableCell>}
          </tr>
        </tfoot>
      </Table>
    </div>
  );
}



/**
 * Dernier point système par nœud (Telegraf) — alimente la carte « Système » cross-node
 * (tick 60 s, cache serveur 60 s). La même route sert aussi le Monitor du nœud (Vue VM
 * : sections Système / CPU par cœur) avec un fetch indépendant de chaque vue.
 */
function useNodeSystem(): { rows: NodeSystemRow[]; loading: boolean } {
  const [rows, setRows] = useState<NodeSystemRow[]>([]);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let cancelled = false;
    const load = () => {
      fetchNodeSystem()
        .then((r) => {
          if (!cancelled) setRows(r.nodes);
        })
        .catch((err) => console.warn('chargement node-system en échec', err))
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    };
    load();
    const id = setInterval(load, 60_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, []);
  return { rows, loading };
}

/**
 * Métriques locales Telegraf (SMART, capteurs, ZFS, unités) — live, tick 60 s,
 * cache serveur 1 min : alimente le widget « Températures — par nœud » (v3).
 */
function useNodeSensors(): { data: NodeSensorsResponse | null; loading: boolean } {
  const [data, setData] = useState<NodeSensorsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let cancelled = false;
    const load = () => {
      fetchNodeSensors()
        .then((r) => {
          if (!cancelled) setData(r);
        })
        .catch((err) => console.warn('chargement node-sensors en échec', err))
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    };
    load();
    const id = setInterval(load, 60_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, []);
  return { data, loading };
}

/**
 * Tâches PVE (C2, GitHub #53) — live, tick 60 s (cache serveur 60 s, fenêtre
 * figée 24 h) : alimente les widgets « Recent tasks » / « Last migrations ».
 * Le détail complet vit sur la page /tasks (plugin task-center).
 */
function useTasks(): { data: TasksResponse | null; loading: boolean } {
  const [data, setData] = useState<TasksResponse | null>(null);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let cancelled = false;
    const load = () => {
      fetchTasks(undefined, '24h')
        .then((r) => {
          if (!cancelled) setData(r);
        })
        .catch((err) => console.warn('chargement tasks en échec', err))
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    };
    load();
    const id = setInterval(load, 60_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, []);
  return { data, loading };
}

/**
 * Inventaire Proxmox consolidé (tags VM — plan 21 21.5) : tick 60 s, cache
 * serveur 5 min — alimente le widget « VMs par tag » (la facet tag vit au
 * niveau VM, décision D2).
 */
function useInventory(): { data: ProxmoxInventoryResponse | null } {
  const [data, setData] = useState<ProxmoxInventoryResponse | null>(null);
  useEffect(() => {
    let cancelled = false;
    const load = () => {
      fetchProxmoxInventory()
        .then((r) => {
          if (!cancelled) setData(r);
        })
        .catch((err) => console.warn('chargement inventaire en échec', err));
    };
    load();
    const id = setInterval(load, 60_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, []);
  return { data };
}

/**
 * Volet Backup (plan 27 OVW-B) — GET /api/backups + GET /api/pbs au montage,
 * caches serveur 15 min, ÉCHECS SILENCIEUX (cartes « — » + message — jamais de
 * chiffre inventé). Aucune modification serveur (décision source : les deux
 * routes existent déjà). PBS n'est PAS scopé par cluster (serveurs indépendants
 * de PVE).
 *
 * OVW-D (plan 49, spec 02 §D.3) : l'intervalle 5 min interne a DISPARU — le
 * rafraîchissement périodique est porté par le coordinateur unique de la page
 * (`reload` exposé ici) ; le hook ne charge qu'au montage.
 */
function useBackupsOverview(): { backups: BackupsResponse | null; pbs: PbsResponse | null; loading: boolean; reload: () => void } {
  const [backups, setBackups] = useState<BackupsResponse | null>(null);
  const [pbs, setPbs] = useState<PbsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const alive = useRef(true);
  useEffect(() => () => {
    alive.current = false;
  }, []);
  const reload = useCallback(() => {
    fetchBackups()
      .then((r) => {
        if (alive.current) setBackups(r);
      })
      .catch((err) => {
        console.warn('chargement backups en échec', err);
        if (alive.current) setBackups(null);
      })
      .finally(() => {
        if (alive.current) setLoading(false);
      });
    fetchPbs()
      .then((r) => {
        if (alive.current) setPbs(r);
      })
      .catch((err) => {
        console.warn('chargement PBS en échec', err);
        if (alive.current) setPbs(null);
      });
  }, []);
  useEffect(() => {
    reload();
  }, [reload]);
  return { backups, pbs, loading, reload };
}

export function OverviewPage({ kiosk = false }: { kiosk?: boolean } = {}) {
  const navigate = useNavigate(); // 63 lot 3c — entrée mur d'écrans
  // 63 lot 3c (kiosk) — Échap sort du mur d'écrans.
  useEffect(() => {
    if (!kiosk) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') navigate('/');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [kiosk, navigate]);

  const { t } = useTranslation();
  // 62 OVW-E (plan 62, arbitrage C) — droits de module : filtre du catalogue.
  const { visibleModuleIds } = useAuth();
  const multi = useMulti();
  // 67 W0 — banc de mesure (plan 67, gated `?prof=1` — neutre en prod) :
  // Profiler React + compteurs reconstructions/durée catalogue + long-tasks.
  const prof = useMemo(
    () => typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('prof'),
    [],
  );
  const profOnRender = useCallback((_id: string, phase: string, actual: number) => {
    const w = window as unknown as { __prof?: Array<{ phase: string; actual: number; at: number }> };
    (w.__prof ??= []).push({ phase, actual: Math.round(actual * 100) / 100, at: Math.round(performance.now()) });
  }, []);
  useEffect(() => {
    if (!prof) return;
    const w = window as unknown as { __longTasks?: number[] };
    w.__longTasks ??= [];
    const po = new PerformanceObserver((list) => {
      for (const e of list.getEntries()) w.__longTasks?.push(Math.round(e.duration));
    });
    po.observe({ entryTypes: ['longtask'] });
    return () => po.disconnect();
  }, [prof]);
  const { rows: sysRows, loading: sysLoading } = useNodeSystem();
  const { data: invData } = useInventory();
  const { data: sensorsData, loading: sensorsLoading } = useNodeSensors();
  const { data: tasksData, loading: tasksLoading } = useTasks();
  // Plan 27 (OVW-B) — volet Backup : /api/backups + /api/pbs (5 min, silencieux).
  const { backups: backupsData, pbs: pbsData, loading: backupsLoading, reload: reloadBackups } = useBackupsOverview();
  const config = useOvercommitConfig();

  // Personnalisation par utilisateur : config stockée (null = jamais personnalisé)
  // + actions sur la page « overviewV5 » (layout unique, pas de scope).
  // CLÉ PROPRE v5 (plan 02 G.4 option b — décision 2026-12-18) : les réglages
  // v5 n'écrivent PLUS la clé `overview` partagée avec v2/v3/v4 (gelées) —
  // initialisée une fois depuis `overview` au premier accès (seed ci-dessous).
  const stored = useUserConfig((s) => s.config?.pages.overviewV5 ?? null);
  const updatePage = useUserConfig((s) => s.updatePage);
  const clearPage = useUserConfig((s) => s.clearPage);
  useLegacyConfigSeed({ page: 'overviewV5', legacyPage: 'overview', marker: 'prox4u.seed.overviewV5' });
  const [libraryOpen, setLibraryOpen] = useState(false);

  const eps = multi?.endpoints ?? [];
  // Clés stables pour les memo (pas l'identité des tableaux — les pushes WS
  // reconstruisent les arrays à chaque seconde).
  const epIdsKey = eps.map((e) => e.id).join(',');

  // Plan 21 (C1) — périmètre GLOBAL : l'URL `?scope=` prime (vue partageable),
  // sinon le périmètre mémorisé (user-config `overviewV5.scope`). Add-only :
  // le sélecteur d'en-tête (réglage fin par graphique) et `globalPra` restent.
  const [searchParams, setSearchParams] = useSearchParams();
  const urlScope = useMemo(() => parseScopeParam(searchParams.get('scope')), [searchParams]);
  const scope: OverviewScope | null = urlScope ?? stored?.scope ?? null;
  const scopeActive = scope !== null;
  const scoped = useMemo(() => resolveScopeEndpoints(eps, scope, multi?.endpointMeta), [eps, scope, multi?.endpointMeta]);
  const scopedEps = scoped.endpoints;
  const scopedIdsKey = scopedEps.map((e) => e.id).join(',');
  const scopedIdSet = useMemo(() => new Set(scopedEps.map((e) => e.id)), [scopedIdsKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // Widgets Telegraf + tâches scopés au périmètre (identité nœud PAR cluster —
  // matchNodeRef, jamais de devinette : homonymes/inconnus exclus si facet active).
  const scopedNodeRefs = useMemo(
    () => scopedEps.flatMap((ep) => (ep.snapshot?.nodes ?? []).map((n) => ({ cluster: ep.id, node: n.node }))),
    [scopedIdsKey], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const inScope = (host: string): boolean => !scopeActive || matchNodeRef(host, scopedNodeRefs) !== null;
  const sysRowsScoped = useMemo(
    () => (scopeActive ? sysRows.filter((r) => inScope(r.node)) : sysRows),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sysRows, scopeActive, scopedNodeRefs],
  );
  const sensorsScoped = useMemo(() => {
    if (!scopeActive || !sensorsData) return sensorsData;
    const f = <T extends { node: string }>(arr: T[]): T[] => arr.filter((x) => inScope(x.node));
    return {
      ...sensorsData,
      nodes: (sensorsData.nodes ?? []).filter((n) => inScope(n)),
      smart: f(sensorsData.smart ?? []),
      sensors: f(sensorsData.sensors ?? []),
      zfs: f(sensorsData.zfs ?? []),
      failedUnits: f(sensorsData.failedUnits ?? []),
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sensorsData, scopeActive, scopedNodeRefs]);
  const tasksScoped = useMemo(() => {
    if (!scopeActive || !tasksData) return tasksData;
    return { ...tasksData, tasks: tasksData.tasks.filter((task) => scopedIdSet.has(task.endpointId)) };
  }, [tasksData, scopeActive, scopedIdSet]);

  // Plan 27 (OVW-B) — modèles backup scopés au périmètre (backups PVE ; PBS
  // non scopé — serveurs indépendants). `runningVmidSets` vient de l'inventaire
  // consolidé DÉJÀ chargé (vms-by-tag) : null = inconnu (jamais de faux zéro).
  const backupsScoped = useMemo(() => {
    if (!backupsData) return null;
    if (!scopeActive) return backupsData;
    return { endpoints: backupsData.endpoints.filter((e) => scopedIdSet.has(e.endpointId)) };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [backupsData, scopeActive, scopedIdsKey]);
  const runningVmidSets = useMemo(() => {
    if (!invData) return null;
    const out: Record<string, number[]> = {};
    for (const invEp of invData.endpoints) {
      out[invEp.endpointId] = (invEp.vms ?? []).filter((vm) => vm.status === 'running').map((vm) => vm.vmid);
    }
    return out;
  }, [invData]);
  // Seuils d'ancienneté (G1, D3) — UN par widget ; valeur corrompue → défaut partagé.
  const [kpiStaleRaw] = useWidgetSetting<number>('overviewV5', 'kpi-backup', 'staleHours', BACKUP_STALE_HOURS);
  const [clustersStaleRaw] = useWidgetSetting<number>('overviewV5', 'backup-clusters', 'staleHours', BACKUP_STALE_HOURS);
  const kpiStale = validStaleHours(kpiStaleRaw);
  const clustersStale = validStaleHours(clustersStaleRaw);
  const backupFleet = useMemo(
    () => backupFleetSummary(backupsScoped, { runningVmidSets, staleHours: kpiStale }),
    [backupsScoped, runningVmidSets, kpiStale],
  );
  const backupClusters = useMemo(() => backupByCluster(backupsScoped, clustersStale), [backupsScoped, clustersStale]);
  const pbsRows = useMemo(() => pbsDatastoreRows(pbsData), [pbsData]);
  const backupNodeMap = useMemo(() => backupByNode(backupsScoped), [backupsScoped]);
  // Colonne « Backup » de la table endpoints : couverture % par endpoint.
  const backupCoverageByEp = useMemo(() => {
    const out: Record<string, number | null> = {};
    for (const row of backupClusters) out[row.endpointId] = row.coveragePct;
    return out;
  }, [backupClusters]);
  // endpointId → nom (libellé cluster de la liste d'échecs de backup-night).
  const epNames = useMemo(
    () => Object.fromEntries(eps.map((e) => [e.id, e.name])),
    [epIdsKey], // eslint-disable-line react-hooks/exhaustive-deps
  );

  // KPIs agrégés : recalculés à chaque push WS (référence eps) — le set d'ids
  // seul (epIdsKey) laisserait des valeurs figées tant que les endpoints ne changent pas.
  // `agg.staleEndpoints` alimente le bandeau « données datées » (OVW-A2).
  // Plan 21 — agrégat calculé sur le PÉRIMÈTRE (facettes cluster/site/env).
  const agg = useMemo(() => aggregateKpis(scopedEps), [scopedEps]);
  const kpis = agg.kpis;

  // S6.3 (OVW-G) — réglages PAR graphe, indépendants et PERSISTÉS
  // (PageConfig.settings, schéma 2 — clés 'endpoint' / 'timeframe' par widget) :
  // chaque graphique ressource a son sélecteur de cluster + son échelle de temps
  // (auparavant : useState non persistés — perdus au rechargement). Fallback si
  // un endpoint disparaît : id non résoluble → agrégat affiché ('all') jusqu'au
  // prochain changement utilisateur (la valeur persistée n'est pas écrasée).
  const [cpuEp, setCpuEp] = useWidgetSetting<string>('overviewV5', 'res-cpu', 'endpoint', 'all');
  const [ramEp, setRamEp] = useWidgetSetting<string>('overviewV5', 'res-ram', 'endpoint', 'all');
  const [storageEp, setStorageEp] = useWidgetSetting<string>('overviewV5', 'res-storage', 'endpoint', 'all');
  const [cpuTf, setCpuTf] = useWidgetSetting<string>('overviewV5', 'res-cpu', 'timeframe', 'week');
  const [ramTf, setRamTf] = useWidgetSetting<string>('overviewV5', 'res-ram', 'timeframe', 'week');
  const [storageTf, setStorageTf] = useWidgetSetting<string>('overviewV5', 'res-storage', 'timeframe', 'week');
  const resEpIds: Record<'cpu' | 'ram' | 'storage', string> = { cpu: cpuEp, ram: ramEp, storage: storageEp };
  const resSetEp: Record<'cpu' | 'ram' | 'storage', (v: string) => void> = { cpu: setCpuEp, ram: setRamEp, storage: setStorageEp };
  const resSetTf: Record<'cpu' | 'ram' | 'storage', (v: string) => void> = { cpu: setCpuTf, ram: setRamTf, storage: setStorageTf };
  /** Échelle de temps validée (donnée corrompue / schéma futur → 'week'). */
  const resTfOf = (metric: 'cpu' | 'ram' | 'storage'): MetricsTimeframe => {
    const v = { cpu: cpuTf, ram: ramTf, storage: storageTf }[metric];
    return (TIME_RANGES as readonly string[]).includes(v) ? (v as MetricsTimeframe) : 'week';
  };

  // Catalogue de widgets — S6.4 : CATALOGUE UNIQUE. Les ids / familles / tailles
  // par défaut / minW / minH / defaultInLibrary viennent de
  // core/widgets/catalog.ts (OVERVIEW_WIDGET_SPECS + overviewDynamicSpecs —
  // source unique testée ; les plans futurs OVW-B… ajoutent leur spec là-bas).
  // Les RENDUS / closures restent ici, indexés par id dans `parts`.
  // 62 OVW-E (plan 62) — lots ③/④ : mémoïsation HORS du callback du catalogue
  // (un hook dans un callback useMemo = ordre de hooks conditionnel → crash
  // React). Les ids du périmètre sont stables entre deux recomputations.
  const costsEps = useMemo(() => scopedEps.map((ep) => ({ id: ep.id, name: ep.name })), [scopedEps]);
  const timelineEpIds = useMemo(() => scopedEps.map((ep) => ep.id), [scopedEps]);

  const catalog = useMemo<CoreWidgetDef[]>(() => {
    const profT0 = prof ? performance.now() : 0;
    type WidgetParts = { extra?: CoreWidgetDef['extra']; render: CoreWidgetDef['render'] };
    const parts = new Map<string, WidgetParts>();
    for (const metric of ['cpu', 'ram', 'storage'] as const) {
      const epId = resEpIds[metric];
      // Plan 21 — repli « jamais inventer » : valeur persistée HORS périmètre →
      // agrégat du périmètre jusqu'au prochain changement utilisateur.
      const resEp = epId === 'all' ? null : (scopedEps.find((e) => e.id === epId) ?? null);
      // KPIs du cluster choisi (valeur courante + ligne d'allocation) — null si
      // l'endpoint n'a pas de snapshot (jamais de valeur inventée) ; agrégat pour 'all'.
      const resKpis = resEp ? (resEp.snapshot?.kpis ?? null) : kpis;
      const tf = resTfOf(metric);
      parts.set(`res-${metric}`, {
        extra: () => {
          let valueEl = <span className="text-sm text-muted-foreground">—</span>;
          if (resKpis) {
            const current = resourceCurrent(metric, resKpis);
            const sev = usageSeverity(current, config);
            valueEl = (
              <span className={`shrink-0 whitespace-nowrap text-sm font-semibold tabular-nums ${sev === 'crit' ? 'text-crit' : sev === 'warn' ? 'text-warn' : 'text-ok'}`}>
                {current.toFixed(0)} %
              </span>
            );
          }
          return (
            <>
              {/* S6.3 — sélecteur de cluster PAR graphique (persisté, clé 'endpoint') */}
              <Select
                value={resEp ? resEp.id : 'all'}
                onChange={(e) => resSetEp[metric](e.target.value)}
                className="w-32 text-xs"
                title={t('overview.cluster')}
                aria-label={t('overview.cluster')}
              >
                <option value="all">{t('overview.allClusters')}</option>
                {scopedEps.map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.name}
                  </option>
                ))}
              </Select>
              <RangeSelectorInline value={tf} onChange={(r) => resSetTf[metric](r)} />
              {valueEl}
            </>
          );
        },
        render: () => <ResourceChartBody metric={metric} endpointId={resEp?.id} kpis={resKpis} timeframe={tf} />,
      });
    }
    // 66 W1 (plan 66, Q1=C) — famille « dashboard » (MUR) : courbes FLEET
    // (agrégat pondéré, endpointId=null) SANS sélecteur par carte — l'intention
    // « dashboard général » est explicite ; timeframe fixe 7 j.
    for (const metric of ['cpu', 'ram', 'storage'] as const) {
      parts.set(`dash-fleet-${metric === 'storage' ? 'disk' : metric}`, {
        render: () => <ResourceChartBody metric={metric} endpointId={undefined} kpis={kpis} timeframe="week" />,
      });
    }
    // 66 W1 — une courbe CPU par cluster (id porté, figé — pas de réglage).
    for (const ep of scopedEps) {
      parts.set(`dash-cluster-${ep.id}`, {
        render: () => <ResourceChartBody metric="cpu" endpointId={ep.id} kpis={ep.snapshot?.kpis ?? null} timeframe="week" />,
      });
    }
    parts.set('kpi-nodes', { render: () => <KpiNodesBody kpis={kpis} /> });
    parts.set('kpi-cpu', { render: () => <KpiCpuRamBody kpis={kpis} spark={[]} /> });
    parts.set('kpi-storage', { render: () => <KpiStorageBody kpis={kpis} spark={[]} /> });
    parts.set('kpi-vms', { render: () => <KpiVmsBody kpis={kpis} spark={[]} /> });
    // v4 : matrice nœuds tous clusters (snapshot WS — zéro API supplémentaire).
    // Plan 27 (D4) : colonne « Sans backup » par nœud (masquable G1, lue par
    // le corps) — modèle shared `backupByNode`.
    parts.set('nodes-matrix', { render: () => <NodeMatrixBody eps={scopedEps} backupNodes={backupNodeMap} refreshSignal={refreshSignal} /> });
    // Plan 24 (OVW-C C3) : carte de chaleur des nœuds — widget NOUVEAU add-only
    // (la matrice et les cartes ep-<id> gardent leur comportement actuel).
    parts.set('nodes-heatmap', { render: () => <NodesHeatmapBody eps={scopedEps} /> });
    parts.set('sys-nodes', { render: () => <SystemNodesBody rows={sysRowsScoped} loading={sysLoading} /> });
    // v3 : températures par nœud (live — capteurs + disques SMART).
    parts.set('temp-nodes', { render: () => <TempNodesBody data={sensorsScoped} loading={sensorsLoading} /> });
    // PRA GLOBAL cross-endpoints (niveau 3) : si un bâtiment tombe, les autres
    // sites de TOUS les clusters peuvent absorber (prérequis stockage iso).
    // Données du snapshot multi WS (multi.globalPra) — zéro API.
    // Plan 21 21.3 — PRA sous périmètre : périmètre à UN cluster → le PRA de ce
    // cluster (`snapshot.pra`, calculé sur ses propres nœuds) ; périmètre
    // multi / parc entier → `globalPra` avec badge explicite (add-only : le
    // widget « résilience parc entier » est CONSERVÉ, le badge indique l'origine).
    const scopedSingle = scopedEps.length === 1 ? scopedEps[0] : null;
    const scopedPra = scopedSingle?.snapshot?.pra ?? null;
    const praShown = scopedPra ?? multi?.globalPra ?? null;
    parts.set('pra-global', {
      extra: () => {
        const g = praShown;
        if (!g || g.globalSeverity === 'na') return null;
        return (
          <Badge tone={PRA_SEV_TONE[g.globalSeverity]}>
            {scopedPra ? t('pra.perCluster') : t('pra.wholePark')} · {g.globalSeverity === 'ok' ? t('pra.ok') : t('pra.alert')}
          </Badge>
        );
      },
      render: () => {
        if (!praShown) return <p className="p-3 text-sm text-muted-foreground">—</p>;
        return <PraPanelBody pra={praShown} />;
      },
    });
    // Plan 21 21.4 — carte de situation PHYSIQUE (site → bâtiment → salle) par
    // cluster, scopée au périmètre ; bucket « non mappés » = filet de sécurité.
    const situation = topologySituation(scopedEps, multi?.endpointMeta);
    parts.set('physical-map', {
      extra: () => {
        const n = situation.endpoints.reduce((a, e) => a + e.unmappedNodes.length, 0);
        return n > 0 ? <Badge tone="warn">{t('overview.physicalMap.unmappedCount', { n })}</Badge> : null;
      },
      render: () => <PhysicalMapBody model={situation} />,
    });
    // Arborescence topologique (plan 22 22.4, option 2) — explorateur repliable
    // cluster > site > bâtiment > salle > nœud (magasin par défaut). Même modèle
    // pur que la carte des sites ; suit le périmètre global (D1).
    parts.set('topology-tree', {
      render: () => <TopologyTreeBody eps={scopedEps} meta={multi?.endpointMeta} pra={multi?.globalPra} />,
    });
    // Carte des sites (G10 #67 + plan 22 22.2) : modèle ALIGNED cluster →
    // site → bâtiment → salle → nœud (blocs par cluster, box salle, badges PRA,
    // risque corrélé). Suit le périmètre global (D1) ; données snapshot WS
    // (endpointMeta + globalPra) — zéro API, zéro géolocalisation.
    parts.set('sites-map', {
      extra: () => {
        const s = sitesMapSummary(scopedEps, multi?.endpointMeta, multi?.globalPra);
        if (s.total === 0) return null;
        if (s.crit > 0) return <Badge tone="crit">{t('overview.sitesMap.critSites', { n: s.crit })}</Badge>;
        if (s.warn > 0) return <Badge tone="warn">{t('overview.sitesMap.warnSites', { n: s.warn })}</Badge>;
        return <Badge tone="ok">{t('overview.sitesMap.allOk')}</Badge>;
      },
      render: () => <SitesMapBody eps={scopedEps} meta={multi?.endpointMeta} pra={multi?.globalPra} />,
    });
    // OVW-D (plan 49) — carte « Résilience » : N+1 capacitaire par cluster
    // (snapshot WS), top SPOF node_failure + résumé RTO/RPO (API what-if,
    // caches serveur). Bibliothèque par défaut (D1) — la carte ne fetch que si
    // l'utilisateur l'ajoute. extra = pire verdict N+1 du périmètre.
    parts.set('resilience', {
      extra: () => {
        let crit = 0;
        let ok = 0;
        for (const ep of scopedEps) {
          const v = nodeLossCapacityCheck(ep.snapshot?.nodes ?? []).verdict;
          if (v === 'crit') crit += 1;
          else if (v === 'ok') ok += 1;
        }
        if (crit > 0) return <Badge tone="crit">N+1 ✗ {crit}</Badge>;
        if (ok > 0) return <Badge tone="ok">N+1 ✓ {ok}</Badge>;
        return null;
      },
      render: () => <ResilienceCard endpoints={scopedEps} refreshSignal={refreshSignal} />,
    });
    // InfluxDB 3 Core (santé de la base de métriques) : live multi.influx (WS)
    // + mini-graphe 24 h (file + abandons). Clic → page /influxdb.
    parts.set('influxdb', {
      extra: () => {
        const s = multi?.influx;
        if (!s) return null;
        const tone = s.ping === null ? 'default' : s.ping ? 'ok' : 'crit';
        const label = s.ping === null ? '…' : s.ping ? '🟢' : '🔴';
        return <Badge tone={tone}>{label}</Badge>;
      },
      render: () => <InfluxDbBody status={multi?.influx ?? null} />,
    });
    // INF-B/B4 (plan 33) — fraîcheur des sources par nœud (poller + Telegraf).
    // Widget add-only (magasin par défaut) : KPIs d'état + nœuds en problème,
    // liens node-ref. Refresh 60 s (cache serveur /api/influxdb/freshness).
    parts.set('influx-freshness', { render: () => <InfluxFreshnessBody /> });
    // Cartes endpoint dynamiques (ep-<id>) — rendu + badge santé par endpoint.
    // Plan 21 — seules les cartes du PÉRIMÈTRE sont rendues (hors périmètre →
    // bibliothèque via mergePageConfig ; elles reviennent au changement de scope).
    for (const ep of scopedEps) {
      parts.set(`ep-${ep.id}`, {
        extra: () =>
          ep.ok && ep.snapshot ? (
            <Badge tone={healthTone(ep.snapshot.health.label)}>{t(`health.${ep.snapshot.health.label}`)}</Badge>
          ) : (
            <Badge tone="crit">{t('common.error')}</Badge>
          ),
        render: () => <EndpointHealthBody ep={ep} />,
      });
    }
    // Tâches PVE (C2, GitHub #53) — vignettes du task center (fenêtre 24 h).
    parts.set('recent-tasks', { render: () => <RecentTasksBody data={tasksScoped} loading={tasksLoading} /> });
    parts.set('last-migrations', { render: () => <LastMigrationsBody data={tasksScoped} loading={tasksLoading} /> });
    // CVE par nœud via debsecan (F2, GitHub #56) — comptages par urgence.
    parts.set('cve-nodes', { render: () => <CveNodesBody endpointIds={scopedEps.map((e) => e.id)} /> });
    // Plan 25 (OVW-C C4) : alertes groupées par cluster (repliable, filtres,
    // compteurs, limite + « voir tout » → timeline) — modèle pur buildAlertGroups.
    parts.set('alerts', { render: () => <AlertsGroupsBody eps={scopedEps} /> });
    // Plan 26 (C5) : tri par colonne + ligne d'agrégat. Plan 27 (D4) : colonne
    // « Backup » (couverture % — masquable G1, bouton dans l'en-tête de carte ;
    // colonne NON triable : donnée asynchrone hors modèle shared — backlog).
    parts.set('table', {
      extra: () => <ShowBackupColToggle widgetId="table" />,
      render: () => <EndpointsTableBody eps={scopedEps} backupCoverage={backupCoverageByEp} />,
    });
    // Plan 27 (OVW-B) — volet Backup : 4 widgets add-only (famille « backup »).
    // Seuils d'ancienneté (G1, D3) réglés dans l'en-tête de carte
    // (StaleHoursSetting) ; pbs-datastores / backup-night en bibliothèque (D2).
    parts.set('kpi-backup', {
      extra: () => <StaleHoursSetting widgetId="kpi-backup" />,
      render: () => <BackupKpiBody summary={backupFleet} loading={backupsLoading} staleHours={kpiStale} />,
    });
    parts.set('backup-clusters', {
      extra: () => <StaleHoursSetting widgetId="backup-clusters" />,
      render: () => <BackupClustersBody rows={backupClusters} loading={backupsLoading} />,
    });
    parts.set('pbs-datastores', { render: () => <PbsDatastoresBody rows={pbsRows} loading={backupsLoading} /> });
    parts.set('backup-night', { render: () => <BackupNightBody data={tasksScoped} loading={tasksLoading} epNames={epNames} /> });
    // DRF-D2 (plan 52) — carte « Dérive de configuration » : résumé enrichi
    // /api/config-drift (fetch 5 min interne à la carte, échec silencieux).
    parts.set('drift-summary', { render: () => <DriftSummaryBody eps={scopedEps} /> });
    // Plan 21 21.5 (D2) — VMs par tag sur le périmètre : la facet tag est servie
    // au niveau VM (inventaire = vue filtrante complète).
    parts.set('vms-by-tag', { render: () => <VmsByTagBody data={invData} scopeIds={scopedIdSet} /> });

  // 62 OVW-E (plan 62) — lot ① : top consommateurs du PÉRIMÈTRE (fusion des
  // snapshots WS `topVms`/`topPools` par endpoint — zéro API). Tri CPU desc.
  parts.set('top-consumers', {
    render: () => {
      const vms = scopedEps
        .flatMap((ep) => ep.snapshot?.topVms ?? [])
        .sort((a, b) => b.cpuPct - a.cpuPct || b.memBytes - a.memBytes)
        .slice(0, 10);
      const pools = new Map<string, PoolAggregate>();
      for (const ep of scopedEps) {
        for (const p of ep.snapshot?.topPools ?? []) {
          const cur = pools.get(p.pool);
          if (cur == null || p.cpuPct > cur.cpuPct) pools.set(p.pool, p);
        }
      }
      return <TopConsumersBody topVms={vms} topPools={[...pools.values()].sort((a, b) => b.cpuPct - a.cpuPct).slice(0, 6)} />;
    },
  });

  // 62 OVW-E (plan 62) — lot ② : score de configuration par cluster
  // (snapshot WS `audit` — zéro API ; gaté module 'audit' au catalogue).
  parts.set('audit-summary', {
    render: () => (
      <AuditSummaryBody
        eps={scopedEps.map((ep) => ({ id: ep.id, name: ep.name, audit: ep.snapshot?.audit ?? null }))}
      />
    ),
  });

  // 62 OVW-E (plan 62) — lot ③ : coûts du mois par cluster (/api/costs 30 j,
  // fetch interne échec silencieux ; gaté module 'costs' au catalogue).
  parts.set('costs-month', { render: () => <CostsSummaryBody eps={costsEps} /> });

  // 62 OVW-E (plan 62) — lot ④ : 10 derniers événements d'exploitation
  // (/api/timeline 24 h — fetch interne ; gaté module 'timeline' au catalogue).
  parts.set('timeline-recent', { render: () => <TimelineRecentBody endpointIds={timelineEpIds} /> });

  // 62 OVW-E (plan 62) — lot ⑤ : homogénéité des versions PVE par cluster
  // (snapshot WS nodes[].version — zéro API ; modèle PUR pveVersionSummary).
  parts.set('pve-versions', {
    render: () => (
      <PveVersionsBody
        eps={scopedEps.map((ep) => ({ id: ep.id, name: ep.name, nodes: ep.snapshot?.nodes ?? [] }))}
      />
    ),
  });

    // Catalogue = specs (catalogue unique) + rendus — une spec sans rendu est
    // ignorée (sécurité : jamais de crash si une spec est ajoutée sans corps).
    // 62 OVW-E (plan 62, arbitrage C) — filtrage par droits de module : une
    // carte exigeant un module non autorisé n'apparaît pas au catalogue.
    const defs: CoreWidgetDef[] = [];
    for (const spec of visibleWidgetSpecs(overviewSpecs(scopedEps), visibleModuleIds)) {
      const p = parts.get(spec.id);
      if (!p) continue;
      defs.push({
        id: spec.id,
        title: spec.title ?? (spec.titleKey ? t(spec.titleKey) : spec.id),
        subtitle: spec.subtitleKey ? t(spec.subtitleKey) : undefined,
        family: spec.family,
        default: spec.default,
        minW: spec.minW,
        minH: spec.minH,
        defaultInLibrary: spec.defaultInLibrary,
        chart: spec.chart,
        extra: p.extra,
        render: p.render,
      });
    }
    if (prof) {
      const w = window as unknown as { __catMs?: number[] };
      (w.__catMs ??= []).push(Math.round((performance.now() - profT0) * 100) / 100);
    }
    return defs;
  }, [scopedEps, kpis, cpuEp, ramEp, storageEp, cpuTf, ramTf, storageTf, sysRowsScoped, sysLoading, sensorsScoped, sensorsLoading, tasksScoped, tasksLoading, invData, scopedIdSet, t, config, multi, multi?.endpointMeta, backupsLoading, backupFleet, kpiStale, backupClusters, clustersStale, pbsRows, backupNodeMap, backupCoverageByEp, epNames, visibleModuleIds, costsEps, timelineEpIds]);

  const catalogKey = useMemo(() => catalog.map((c) => c.id).join(','), [catalog]);
  // 67 W0 — banc : nombre de reconstructions du catalogue (gated ?prof=1).
  useEffect(() => {
    if (!prof) return;
    const w = window as unknown as { __catBuilds?: number };
    w.__catBuilds = (w.__catBuilds ?? 0) + 1;
  }, [catalog, prof]);
  const defaultLayout = useMemo(() => overviewDefaultLayout(scopedIdsKey ? scopedEps : []), [scopedIdsKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // FUSION « utilisateurs présents et futurs » : positions stockées priment ;
  // endpoint retiré → bibliothèque ; endpoint ajouté → layout (taille par défaut).
  const merged = useMemo(
    () => mergePageConfig(stored, catalog, defaultLayout),
    [stored, catalogKey, defaultLayout],
    // eslint-disable-next-line react-hooks/exhaustive-deps
  );

  // OVW-D (plan 49, spec 02 §D.3) — COORDINATEUR 5 min unique : risque groupé
  // (UN appel `?endpoints=`), backups/PBS, signal de refresh de la carte
  // Résilience. Les ticks sont SAUTÉS quand l'onglet est caché
  // (`document.hidden`) — aucun appel inutile en arrière-plan. (Avant : un
  // minuteur par flux + un appel risque PAR endpoint.)
  const loadRisks = useDashboard((s) => s.loadRisks);
  const [refreshSignal, setRefreshSignal] = useState(0);
  useEffect(() => {
    if (!epIdsKey) return;
    const ids = epIdsKey.split(',');
    let first = true;
    const tick = () => {
      if (document.hidden) return; // suspension onglet caché
      void loadRisks(ids);
      if (!first) {
        reloadBackups();
        setRefreshSignal((n) => n + 1);
      }
      first = false;
    };
    tick();
    const timer = setInterval(tick, 5 * 60 * 1000);
    return () => clearInterval(timer);
  }, [epIdsKey, loadRisks, reloadBackups]);

  const onLayoutChange = (layout: WidgetItem[]) => {
    // Garde : RGL rappelle onLayoutChange sur les compactations parent-driven
    // (retrait d'un widget, changement de breakpoint) — on n'enregistre que les
    // vrais changements (drag/resize utilisateur).
    if (layoutsEqual(layout, merged.layout)) return;
    // Plan 21 — spread de `merged` : le périmètre mémorisé (scope) survit au drag/resize.
    updatePage('overviewV5', undefined, { ...merged, layout });
  };
  const onRemove = (widgetId: string) => updatePage('overviewV5', undefined, removeWidget(merged, widgetId));
  const onAdd = (widgetId: string) => {
    const def = catalog.find((c) => c.id === widgetId);
    if (def) updatePage('overviewV5', undefined, addWidget(merged, def));
  };
  const onReset = () => clearPage('overviewV5', undefined);

  // ── 64 W2 — mur d'écrans MULTI-PAGES (kiosk) : config dédiée racine
  // `wall` ; seed unique depuis overviewV5 (page 1) — miroir tant qu'aucune
  // modification n'a lieu sur le mur ; rotation UNIQUEMENT sur les pages à
  // graphiques (drapeau catalogue `chart`).
  const wallCfg = useUserConfig((s) => s.config?.wall ?? null);
  const setWall = useUserConfig((s) => s.setWall);
  const wallPages = useMemo<WallPageConfig[]>(() => {
    if (wallCfg?.pages && wallCfg.pages.length > 0) return wallCfg.pages;
    // 66 W2 — seed premier accès (config `wall` ABSENTE uniquement — migration
    // tolérante : une config existante n'est JAMAIS réécrite) : « Overview »
    // (miroir overviewV5) + « Général » (courbes fleet) + « Clusters » (une
    // courbe CPU par cluster, cap MAX_GRID_CLUSTERS comme le catalogue).
    return [
      { id: 'p-overview', name: 'Overview', layout: stored?.layout ?? [], library: stored?.library ?? [] },
      {
        id: 'p-fleet',
        name: 'Général',
        layout: [
          { widgetId: 'dash-fleet-cpu', x: 0, y: 0, w: 4, h: 3 },
          { widgetId: 'dash-fleet-ram', x: 4, y: 0, w: 4, h: 3 },
          { widgetId: 'dash-fleet-disk', x: 8, y: 0, w: 4, h: 3 },
        ],
        library: [],
      },
      {
        id: 'p-clusters',
        name: 'Clusters',
        layout: scopedEps.slice(0, MAX_GRID_CLUSTERS).map((ep, i) => ({
          widgetId: `dash-cluster-${ep.id}`,
          x: (i % 3) * 4,
          y: Math.floor(i / 3) * 3,
          w: 4,
          h: 3,
        })),
        library: [],
      },
    ];
  }, [wallCfg, stored, scopedEps]);
  const [wallIdx, setWallIdx] = useState(0);
  const chartIds = useMemo(() => new Set(catalog.filter((c) => c.chart === true).map((c) => c.id)), [catalog]);
  const wallRotatable = useMemo(
    () => wallPages.map((_, i) => i).filter((i) => wallPages[i].layout.some((it) => chartIds.has(it.widgetId))),
    [wallPages, chartIds],
  );
  const wallIdxSafe = Math.min(wallIdx, wallPages.length - 1);
  const wallPage = wallPages[wallIdxSafe] ?? wallPages[0];
  const wallMerge = useMemo(() => mergePageConfig(wallPage, catalog, defaultLayout), [wallPage, catalogKey, defaultLayout]);
  const writeWallPages = (pages: WallPageConfig[]) => setWall({ schema: 1, pages });
  const onWallLayoutChange = (layout: WidgetItem[]) => {
    if (layoutsEqual(layout, wallMerge.layout)) return;
    writeWallPages(wallPages.map((pg, i) => (i === wallIdxSafe ? { ...pg, layout } : pg)));
  };
  const onWallAdd = (widgetId: string) => {
    const def = catalog.find((c) => c.id === widgetId);
    if (def) writeWallPages(wallPages.map((pg, i) => (i === wallIdxSafe ? { ...pg, ...addWidget(pg, def) } : pg)));
  };
  const onWallRemove = (widgetId: string) =>
    writeWallPages(wallPages.map((pg, i) => (i === wallIdxSafe ? { ...pg, ...removeWidget(pg, widgetId) } : pg)));
  // 64 W2 — flèches ←/→ : navigation manuelle entre TOUTES les pages du mur.
  useEffect(() => {
    if (!kiosk) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowRight') setWallIdx((i) => (i + 1) % wallPages.length);
      else if (e.key === 'ArrowLeft') setWallIdx((i) => (i - 1 + wallPages.length) % wallPages.length);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [kiosk, wallPages.length]);

  // Rotation 15 s sur les pages À GRAPHIQUES uniquement (retour utilisateur).
  useEffect(() => {
    if (!kiosk || wallRotatable.length < 2) return;
    const id = setInterval(() => {
      setWallIdx((cur) => {
        const pos = wallRotatable.indexOf(cur);
        return wallRotatable[(pos + 1) % wallRotatable.length];
      });
    }, 15_000);
    return () => clearInterval(id);
  }, [kiosk, wallRotatable]);

  // 62 OVW-E (plan 62) — lot ⑥ : dispositions prêtes à l'emploi (spec 02 §E).
  // Appliquent un PageConfig prédéfini (packing PUR shared) ; l'utilisateur
  // remodifie ensuite — c'est SA disposition qui persiste (confirmation :
  // la disposition courante est remplacée).
  const onPreset = (presetId: 'dsi' | 'exploitation') => {
    const preset = OVERVIEW_PRESETS.find((p) => p.id === presetId);
    if (preset == null) return;
    if (!window.confirm(t('overview.preset.confirm'))) return;
    const packed = packPresetLayout(preset.widgetIds, catalog.map((c) => ({ id: c.id, default: c.default })));
    const inPreset = new Set(packed.map((p) => p.widgetId));
    updatePage('overviewV5', undefined, {
      ...merged,
      layout: packed.map((p) => ({ widgetId: p.widgetId, x: p.x, y: p.y, w: p.w, h: p.h })),
      library: catalog.filter((c) => !inPreset.has(c.id)).map((c) => c.id),
    });
  };

  // Plan 21 — changement de périmètre : URL (vue partageable `?scope=`) +
  // mémorisation dans user-config (`overviewV5.scope`, add-only).
  const applyScope = (next: OverviewScope | null) => {
    const param = serializeScopeParam(next);
    if (param) setSearchParams({ scope: param });
    else setSearchParams({});
    if (next) {
      updatePage('overviewV5', undefined, { ...merged, scope: next });
    } else {
      const rest: PageConfig = { layout: merged.layout, library: merged.library };
      if (merged.settings) rest.settings = merged.settings;
      updatePage('overviewV5', undefined, rest);
    }
  };

  // Sélecteur de cluster EN-TÊTE DE PAGE (rétabli 2026-12-18 — parité v4,
  // demande utilisateur) : pilote les 3 graphiques ressources À LA FOIS (écrit
  // le réglage 'endpoint' des 3 cartes). Les sélecteurs par graphique (S6.3,
  // persistés) restent pour un réglage fin indépendant ; si les 3 divergent →
  // option dédiée « Personnalisé par graphique » (désactivée — ré-sync au
  // choix d'une valeur). Pas de persistance supplémentaire : valeur DÉRIVÉE
  // des 3 settings. Ne pas entrer en conflit avec le futur filtre global C1
  // (plan 02 — ce sélecteur sera alors remplacé).
  const headerEpAgree = cpuEp === ramEp && ramEp === storageEp;
  const headerEpKnown = headerEpAgree && (cpuEp === 'all' || scopedEps.some((e) => e.id === cpuEp));
  const headerEpValue = headerEpKnown ? cpuEp : HEADER_EP_CUSTOM;
  const onHeaderEpChange = (v: string) => {
    setCpuEp(v);
    setRamEp(v);
    setStorageEp(v);
  };

  if (!multi) {
    return (
      <div className="flex h-64 items-center justify-center gap-3 text-muted-foreground">
        <Loader2 className="h-5 w-5 animate-spin" />
        {t('topbar.reconnecting')}
      </div>
    );
  }

  const profBody = (
    <div className={kiosk ? 'fixed inset-0 z-50 overflow-y-auto bg-background p-4' : 'space-y-4'}>
      {/* 64 W2 — kiosk (mur d'écrans) : barre HAUTE — retour app + pages +
          ajout (duplication de la page courante). Rappel clavier en pied. */}
      {kiosk && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2">
          <Button variant="ghost" size="sm" onClick={() => navigate('/')}>
            <X className="h-3.5 w-3.5" />
            {t('overview.wall.exit')}
          </Button>
          <div className="flex flex-wrap items-center gap-1">
            {wallPages.map((pg, i) => (
              <button
                key={pg.id}
                onClick={() => setWallIdx(i)}
                className={`rounded-full px-2.5 py-1 text-[11px] ${i === wallIdxSafe ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:bg-muted'}`}
              >
                {pg.name}
              </button>
            ))}
            <Button
              variant="ghost"
              size="sm"
              onClick={() =>
                writeWallPages([
                  ...wallPages,
                  { id: `p-${Date.now()}`, name: t('overview.wall.newPage', { n: wallPage.name ? wallPages.length + 1 : 1 }), layout: wallPage.layout, library: wallPage.library },
                ])
              }
            >
              + {t('overview.wall.addPage')}
            </Button>
            {/* 64 W2 — bibliothèque des graphiques pour la page active du mur. */}
            <Button variant="ghost" size="sm" onClick={() => setLibraryOpen((o) => !o)}>
              <Library className="h-3.5 w-3.5" />
              {t('widgets.library')}
            </Button>
          </div>
          <span className="text-[10px] text-muted-foreground">{t('overview.wall.hint')}</span>
        </div>
      )}
      {!kiosk && (
      /* Titre de page à gauche, barre d'outils de personnalisation à droite. */
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold tracking-tight">{t('nav.overview')}</h1>
          <p className="mt-1 max-w-3xl text-xs leading-relaxed text-muted-foreground">{t('overview.hint')}</p>
          <p className="mt-1 max-w-3xl text-[11px] leading-relaxed text-muted-foreground/80">{t('widgets.customize.hint')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {/* Sélecteur de cluster des graphes 7 j (res-cpu / res-ram / res-storage)
              — rétabli en en-tête (parité v4) : pilote les 3 graphiques à la fois ;
              les sélecteurs par graphique (en-tête de chaque carte) restent pour le
              réglage fin indépendant (persistés — S6.3). */}
          <label className="text-xs text-muted-foreground" htmlFor="overview-cluster-select">
            {t('overview.cluster')}
          </label>
          <Select
            id="overview-cluster-select"
            value={headerEpValue}
            onChange={(e) => onHeaderEpChange(e.target.value)}
            className="w-44"
          >
            {!headerEpKnown && (
              <option value={HEADER_EP_CUSTOM} disabled>
                {t('overview.clusterCustom')}
              </option>
            )}
            <option value="all">{t('overview.allClusters')}</option>
            {scopedEps.map((e) => (
              <option key={e.id} value={e.id}>
                {e.name}
              </option>
            ))}
          </Select>
          <WidgetToolbar
            libraryOpen={libraryOpen}
            onToggleLibrary={() => setLibraryOpen((o) => !o)}
            onReset={onReset}
            libraryCount={merged.library.length}
            // 62 OVW-E (plan 62) — lot ⑥ : dispositions DSI / Exploitation.
            presets={[
              { id: 'dsi', label: t('overview.preset.dsi'), onApply: () => onPreset('dsi') },
              { id: 'exploitation', label: t('overview.preset.exploitation'), onApply: () => onPreset('exploitation') },
            ]}
          />
        </div>
      </div>
      )}

      {/* Plan 21 C1 — périmètre GLOBAL : tous les widgets suivent (clusters/site/env).
          Add-only : le sélecteur d'en-tête (ci-dessus) reste le réglage fin par
          graphique, et `globalPra` reste le widget « parc entier ». */}
      {!kiosk && <ScopeBar eps={eps} meta={multi?.endpointMeta} scope={scope} onChange={applyScope} unresolved={scoped.unresolved} />}

      {/* OVW-A2 — si un endpoint est en erreur ou au snapshot périmé, on affiche
          l'âge des données (les agrégats ne changent pas — exclusion = option V2). */}
      {agg.staleEndpoints.length > 0 && <StaleBanner stale={agg.staleEndpoints} />}

      <div className="flex items-start gap-4">
        <div className="min-w-0 flex-1">
          <WidgetGridLayout
            catalog={catalog}
            config={kiosk ? wallMerge : merged}
            ctx={{ endpointId: 'all' }}
            onLayoutChange={kiosk ? onWallLayoutChange : onLayoutChange}
            onRemove={kiosk ? onWallRemove : onRemove}
          />
        </div>
        {libraryOpen && (
          <WidgetLibraryPanel
            catalog={catalog}
            config={kiosk ? wallMerge : merged}
            onAdd={kiosk ? onWallAdd : onAdd}
            onRemove={kiosk ? onWallRemove : onRemove}
            onClose={() => setLibraryOpen(false)}
          />
        )}
      </div>
    </div>
  );

  // 67 W0 — banc (gated ?prof=1) : Profiler sur toute la sous-arbre de la page.
  if (!prof) return profBody;
  return (
    <Profiler id="ovw" onRender={profOnRender}>
      {profBody}
    </Profiler>
  );
}
