/**
 * Catalogue UNIQUE des cartes de la Vue d'ensemble (socle **S6.4**, plan 15 —
 * exigence `01-chevauchements` §3) : source unique des **ids / familles /
 * tailles par défaut / minW / minH / defaultInLibrary**.
 *
 * Les RENDUS (closures React) restent dans `hypervision_v5/pages/overview.tsx`
 * (indexés par id) — ce module ne dépend d'aucun composant (données pures,
 * testées par `catalog.test.ts` : garde « ids/tailles identiques avant/après
 * extraction » du catalogue en ligne de la v4).
 *
 * Les plans futurs (OVW-B backup…, nouvelles cartes) AJOUTENT leur spec ici →
 * « catalogue unique » : famille (regroupement bibliothèque OVW-G) + taille +
 * placement par défaut (defaultInLibrary) au même endroit.
 *
 * NB : `hypervision_v4` reste GELÉE (son catalogue en ligne est inchangé).
 */

/** Spec de carte — données statiques/dynamiques (rendu porté par la page). */
export interface WidgetSpec {
  id: string;
  /** Clé i18n du titre (cartes statiques) — ignorée si `title` est porté. */
  titleKey?: string;
  /** Titre littéral (cartes dynamiques — ex. nom d'endpoint) — prime sur titleKey. */
  title?: string;
  /** Clé i18n du sous-titre de carte. */
  subtitleKey?: string;
  /** Famille fonctionnelle (regroupement de la bibliothèque — OVW-G). */
  family?: string;
  /** Taille appliquée à l'ajout du widget / à sa première apparition. */
  default: { w: number; h: number };
  minW?: number;
  minH?: number;
  /** Carte « avancée » → bibliothèque par défaut (mergePageConfig, G.2/G.3). */
  defaultInLibrary?: boolean;
  /** 64 W2 — la carte rend un graphique (rotation du mur filtrée dessus). */
  chart?: boolean;
  /**
   * 62 OVW-E (plan 62, arbitrage C) — id de module requis pour voir la carte
   * (filtre `visibleWidgetSpecs` — un widget vers un module non autorisé
   * n'apparaît pas au catalogue de l'utilisateur). Absent = toujours visible.
   */
  module?: string;
}

/** Endpoint minimal pour les specs dynamiques `ep-<id>` (Snapshot WS). */
export interface OverviewEndpointRef {
  id: string;
  name: string;
}

/**
 * S6.3 (G.3) — au-delà de 6 clusters, les cartes endpoint `ep-<id>` passent en
 * bibliothèque par défaut (la carte de chaleur C3 les remplacera plus tard).
 */
export const MAX_GRID_CLUSTERS = 6;

/**
 * Specs STATIQUES de la Vue d'ensemble — ordre = ordre du catalogue historique
 * (v4/v5) : les specs dynamiques `ep-<id>` sont insérées après `influxdb`
 * (voir overviewSpecs).
 */
export const OVERVIEW_WIDGET_SPECS: WidgetSpec[] = [
  // Ressources (graphiques 7 j — réglages cluster/timeframe persistés par carte, S6.3)
  { id: 'res-cpu', titleKey: 'metrics.cpu', family: 'ressources', default: { w: 4, h: 3 }, minW: 3, minH: 2, chart: true },
  { id: 'res-ram', titleKey: 'metrics.ram', family: 'ressources', default: { w: 4, h: 3 }, minW: 3, minH: 2, chart: true },
  { id: 'res-storage', titleKey: 'metrics.disk', family: 'ressources', default: { w: 4, h: 3 }, minW: 3, minH: 2, chart: true },
  // KPIs
  { id: 'kpi-nodes', titleKey: 'kpi.nodes', family: 'kpis', default: { w: 3, h: 2 }, minW: 2, minH: 2 },
  { id: 'kpi-cpu', titleKey: 'kpi.cpuRam', family: 'kpis', default: { w: 3, h: 2 }, minW: 2, minH: 2 },
  { id: 'kpi-storage', titleKey: 'kpi.storage', family: 'kpis', default: { w: 3, h: 2 }, minW: 2, minH: 2 },
  { id: 'kpi-vms', titleKey: 'kpi.vms', family: 'kpis', default: { w: 3, h: 2 }, minW: 2, minH: 2 },
  // Nœuds
  { id: 'nodes-matrix', titleKey: 'overview.nodesMatrix', subtitleKey: 'overview.nodesMatrix.hint', family: 'noeuds', default: { w: 12, h: 4 }, minW: 6, minH: 3 },
  // Carte de chaleur des nœuds (plan 24 — OVW-C C3) : une tuile par nœud groupée par
  // cluster, teinte = pire sévérité ; widget NOUVEAU add-only (aucun remplacement —
  // la matrice et les cartes ep-<id> gardent leur comportement actuel, G3 inclus).
  { id: 'nodes-heatmap', titleKey: 'overview.nodesHeatmap', subtitleKey: 'overview.nodesHeatmap.hint', family: 'noeuds', default: { w: 12, h: 4 }, minW: 6, minH: 3 },
  { id: 'sys-nodes', titleKey: 'overview.system', family: 'noeuds', default: { w: 12, h: 5 }, minW: 6, minH: 3 },
  { id: 'temp-nodes', titleKey: 'overview.tempNodes', family: 'noeuds', default: { w: 12, h: 4 }, minW: 6, minH: 3 },
  // Situation physique (plan 21 21.4) — site → bâtiment → salle par cluster
  // (topologie clusters.json), scopée au périmètre global.
  { id: 'physical-map', titleKey: 'overview.physicalMap', subtitleKey: 'overview.physicalMap.hint', family: 'noeuds', default: { w: 12, h: 4 }, minW: 6, minH: 3 },
  // Arborescence topologique (plan 22 22.4, option 2) — explorateur repliable
  // cluster > site > bâtiment > salle > nœud, INDENTATION RENFORCÉE par niveau.
  // Widget « avancé » → MAGASIN (bibliothèque) par défaut, l'utilisateur l'ajoute.
  { id: 'topology-tree', titleKey: 'overview.topologyTree', subtitleKey: 'overview.topologyTree.hint', family: 'noeuds', defaultInLibrary: true, default: { w: 6, h: 4 }, minW: 4, minH: 3 },
  // PRA
  { id: 'pra-global', titleKey: 'pra.globalTitle', subtitleKey: 'pra.globalHint', family: 'pra', default: { w: 12, h: 4 }, minW: 6, minH: 3 },
  { id: 'sites-map', titleKey: 'overview.sitesMap', subtitleKey: 'overview.sitesMap.hint', family: 'pra', default: { w: 12, h: 4 }, minW: 6, minH: 3 },
  // Modules (cartes d'autres plugins)
  { id: 'influxdb', titleKey: 'influxdb.title', subtitleKey: 'influxdb.charts.title', family: 'modules', default: { w: 6, h: 4 }, minW: 4, minH: 3 },
  { id: 'recent-tasks', titleKey: 'overview.recentTasks', family: 'modules', default: { w: 6, h: 3 }, minW: 4, minH: 2 },
  { id: 'last-migrations', titleKey: 'overview.lastMigrations', family: 'modules', default: { w: 6, h: 3 }, minW: 4, minH: 2 },
  // Sécurité
  { id: 'cve-nodes', titleKey: 'overview.cveNodes', family: 'securite', default: { w: 12, h: 3 }, minW: 6, minH: 2 },
  { id: 'alerts', titleKey: 'overview.alerts', family: 'securite', default: { w: 5, h: 3 }, minW: 4, minH: 2 },
  // Endpoints
  { id: 'table', titleKey: 'overview.endpoints', family: 'endpoints', default: { w: 7, h: 3 }, minW: 6, minH: 2 },
  // VMs (plan 21 21.5 — la facet tag est servie au niveau VM, décision D2)
  { id: 'vms-by-tag', titleKey: 'overview.vmsByTag', subtitleKey: 'overview.vmsByTag.hint', family: 'vms', default: { w: 5, h: 3 }, minW: 4, minH: 2 },
  // Plan 27 — OVW-B : volet Backup (famille « backup », décision D2 — grille
  // allégée : kpi-backup + backup-clusters dans la grille par défaut ;
  // pbs-datastores + backup-night en bibliothèque, précedent topology-tree).
  { id: 'kpi-backup', titleKey: 'overview.backup.kpi', family: 'backup', default: { w: 3, h: 2 }, minW: 2, minH: 2 },
  { id: 'backup-clusters', titleKey: 'overview.backup.clusters', subtitleKey: 'overview.backup.clusters.hint', family: 'backup', default: { w: 12, h: 4 }, minW: 6, minH: 3 },
  { id: 'pbs-datastores', titleKey: 'overview.backup.pbs', subtitleKey: 'overview.backup.pbs.hint', family: 'backup', defaultInLibrary: true, default: { w: 12, h: 4 }, minW: 6, minH: 3 },
  { id: 'backup-night', titleKey: 'overview.backup.night', subtitleKey: 'overview.backup.night.hint', family: 'backup', defaultInLibrary: true, default: { w: 6, h: 3 }, minW: 4, minH: 2 },
  // INF-B/B4 (plan 33) — fraîcheur des sources par nœud (poller + Telegraf).
  // Widget NOUVEAU add-only ; MAGASIN par défaut (n'altère pas la grille par
  // défaut — l'utilisateur l'ajoute), comme topology-tree. En FIN de tableau
  // pour ne pas interférer avec l'insertion `ep-<id>` (entre influxdb et
  // recent-tasks — invariant du catalogue historique).
  { id: 'influx-freshness', titleKey: 'influxdb.freshness.widgetTitle', subtitleKey: 'influxdb.freshness.widgetHint', family: 'modules', defaultInLibrary: true, default: { w: 6, h: 4 }, minW: 4, minH: 3 },
  // OVW-D (plan 49) — carte « Résilience » : fusion cluster-n1 (verdict N+1
  // capacitaire, snapshot WS) + whatif-spof (top SPOF node_failure) + résumé
  // RTO/RPO par site (/api/whatif/resilience). Widget NOUVEAU add-only ;
  // bibliothèque par défaut (D1 — n'altère pas la grille par défaut) ; famille
  // 'pra' (à côté de pra-global/sites-map). En FIN de tableau (invariant
  // insertion `ep-<id>`).
  { id: 'resilience', titleKey: 'overview.resilience.title', subtitleKey: 'overview.resilience.hint', family: 'pra', defaultInLibrary: true, default: { w: 12, h: 5 }, minW: 6, minH: 3 },
  // DRF-D2 (plan 52) — carte « Dérive de configuration » : compteurs par
  // gravité + partiel + âges par cluster (/api/config-drift résumé enrichi,
  // 5 min, échec silencieux) ; clic ligne → /drift?ep=<id>. Widget NOUVEAU
  // add-only ; bibliothèque par défaut (D3 — n'altère pas la grille par défaut) ;
  // NOUVELLE famille 'drift'. En FIN de tableau (invariant insertion `ep-<id>`).
  { id: 'drift-summary', titleKey: 'overview.driftSummary.title', subtitleKey: 'overview.driftSummary.hint', family: 'drift', defaultInLibrary: true, default: { w: 12, h: 4 }, minW: 6, minH: 3 },
  // 62 OVW-E (plan 62) — lot ① : top VMs/pools CPU-RAM du périmètre
  // (snapshot WS `topVms`/`topPools` par endpoint — zéro API, zéro module
  // externe). Widget NOUVEAU add-only ; bibliothèque par défaut ; famille
  // 'ressources' (à côté des graphiques). En FIN de tableau (invariant
  // insertion `ep-<id>`).
  { id: 'top-consumers', titleKey: 'overview.topConsumers.title', subtitleKey: 'overview.topConsumers.hint', family: 'ressources', defaultInLibrary: true, default: { w: 6, h: 4 }, minW: 4, minH: 3 },
  // 62 OVW-E (plan 62) — lot ② : score de configuration par cluster
  // (snapshot.audit WS — zéro API) + pire constat, lien /audit. Gâtée par le
  // module 'audit' (arbitrage C — visibleWidgetSpecs). En FIN de tableau.
  { id: 'audit-summary', titleKey: 'overview.auditSummary.title', subtitleKey: 'overview.auditSummary.hint', family: 'securite', module: 'audit', defaultInLibrary: true, default: { w: 6, h: 3 }, minW: 4, minH: 2 },
  // 62 OVW-E (plan 62) — lot ③ : coût du mois / kWh par cluster
  // (/api/costs 30 j — fetch interne). Gâtée par le module 'costs'. En FIN.
  { id: 'costs-month', titleKey: 'overview.costsMonth.title', subtitleKey: 'overview.costsMonth.hint', family: 'securite', module: 'costs', defaultInLibrary: true, default: { w: 6, h: 3 }, minW: 4, minH: 2 },
  // 62 OVW-E (plan 62) — lot ④ : 10 derniers événements (tâches/alarmes/nœuds/
  // résilience, 24 h). Gâtée par le module 'timeline'. En FIN.
  { id: 'timeline-recent', titleKey: 'overview.timelineRecent.title', subtitleKey: 'overview.timelineRecent.hint', family: 'modules', module: 'timeline', defaultInLibrary: true, default: { w: 6, h: 4 }, minW: 4, minH: 3 },
  // 62 OVW-E (plan 62) — lot ⑤ : homogénéité des versions PVE par cluster
  // (snapshot WS — zéro API, aucune exigence de module). En FIN.
  { id: 'pve-versions', titleKey: 'overview.pveVersions.title', subtitleKey: 'overview.pveVersions.hint', family: 'securite', defaultInLibrary: true, default: { w: 6, h: 3 }, minW: 4, minH: 2 },
  // 66 W1 (plan 66, Q1=C) — famille « dashboard » pour le MUR : courbes FLEET
  // (agrégat pondéré tous clusters, SANS sélecteur par carte — l'intention
  // « dashboard général » est explicite) + une courbe par cluster (specs
  // dynamiques `dash-cluster-<id>`, cap MAX_GRID_CLUSTERS). MAGASIN par défaut
  // (n'altère pas la grille overview) ; EN FIN de tableau (invariant insertion
  // `ep-<id>` entre influxdb et recent-tasks).
  { id: 'dash-fleet-cpu', titleKey: 'dash.fleetCpu', subtitleKey: 'dash.fleetHint', family: 'dashboard', defaultInLibrary: true, default: { w: 4, h: 3 }, minW: 3, minH: 2, chart: true },
  { id: 'dash-fleet-ram', titleKey: 'dash.fleetRam', subtitleKey: 'dash.fleetHint', family: 'dashboard', defaultInLibrary: true, default: { w: 4, h: 3 }, minW: 3, minH: 2, chart: true },
  { id: 'dash-fleet-disk', titleKey: 'dash.fleetDisk', subtitleKey: 'dash.fleetHint', family: 'dashboard', defaultInLibrary: true, default: { w: 4, h: 3 }, minW: 3, minH: 2, chart: true },
];

/** Specs dynamiques : une carte endpoint `ep-<id>` par endpoint (S6.3 G.3). */
export function overviewDynamicSpecs(eps: OverviewEndpointRef[]): WidgetSpec[] {
  return eps.map((ep) => ({
    id: `ep-${ep.id}`,
    title: ep.name,
    family: 'endpoints',
    // Au-delà de 6 clusters : bibliothèque par défaut (ré-ajoutables une par une).
    defaultInLibrary: eps.length > MAX_GRID_CLUSTERS ? true : undefined,
    default: { w: 4, h: 3 },
    minW: 3,
    minH: 2,
  }));
}

/**
 * 66 W1 — specs dynamiques « dashboard » : UNE courbe CPU par cluster
 * (`dash-cluster-<id>`, id porté = pas de réglage par carte). Au-delà de
 * MAX_GRID_CLUSTERS clusters : MAGASIN par défaut (ré-ajoutables une par
 * une), même règle que `ep-<id>` (S6.3 G.3).
 */
export function dashboardDynamicSpecs(eps: OverviewEndpointRef[]): WidgetSpec[] {
  return eps.map((ep) => ({
    id: `dash-cluster-${ep.id}`,
    title: `${ep.name} · CPU`,
    family: 'dashboard',
    defaultInLibrary: eps.length > MAX_GRID_CLUSTERS ? true : undefined,
    default: { w: 4, h: 3 },
    minW: 3,
    minH: 2,
    chart: true,
  }));
}

/** Id de la spec statique après laquelle les specs `ep-<id>` sont insérées. */
const EP_SPECS_AFTER = 'influxdb';

/**
 * Catalogue COMPLET (stats + dynamiques) dans l'ordre historique du catalogue
 * en ligne v4/v5 : `ep-<id>` entre `influxdb` et `recent-tasks`.
 */
export function overviewSpecs(eps: OverviewEndpointRef[]): WidgetSpec[] {
  const out: WidgetSpec[] = [];
  for (const spec of OVERVIEW_WIDGET_SPECS) {
    out.push(spec);
    if (spec.id === EP_SPECS_AFTER) out.push(...overviewDynamicSpecs(eps));
  }
  // 66 W1 — les specs dynamiques `dashboard` ferment le catalogue (fin de
  // tableau, invariant d'insertion `ep-<id>` préservé).
  out.push(...dashboardDynamicSpecs(eps));
  return out;
}
