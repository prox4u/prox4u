---
name: hypervision
description: Base de connaissance du plugin Hypervision de Prox4u — vue d'ensemble du parc multi-endpoints, détail endpoint (dashboard 17 blocs), détail nœud ; KPIs, graphiques ressources 7 jours (dont stockage VM), Health Score, PRA N-1, capacity planning, surallocation, alertes ; hypervision_v2 = vue d'ensemble en grille personnalisable par user (drag/resize/bibliothèque, persistance /api/user-config) ; hypervision_v3 = + widget « Températures — par nœud » (max capteurs + max disques SMART, live /api/node-sensors) ; hypervision_v4 = bibliothèque de graphiques étendue à TOUTES les pages (page cluster 17 blocs + page nœud unifiée KPIs/table VMs/graphiques, KPIs et table aussi déplaçables/retraitables, réemploi cross-plugin des corps du Monitor nœud vm-view_v4) + graphiques métriques unitaires du cluster (CPU / RAM / Réseau — 1 série, export CSV) et tooltip date/heure (et non timestamp unix brut) + page nœud : cartes « Détails hôte » (identification hôte + matériel CPU/DMI via /api/node-hardware) et « Capacité et utilisation » (barres used vs capacité CPU/Mémoire/Stockage) + vue d'ensemble production multi-clusters : sélecteur de cluster sur les 3 graphiques 7 j (« Tous les clusters »/[cluster] — courbes, valeur courante et ligne d'allocation suivent le cluster, /api/metrics?endpoint= déjà supportée, 100 % frontend) + carte « Nœuds — tous les clusters » (matrice : une ligne par nœud groupés par cluster, État/CPU/RAM/Disque/VMs, teintes usageSeverity overcommit.json, clic → page nœud, snapshot WS zéro API) + capacity planning par élément (3 widgets capacity-cpu/ram/disk 1 série + 1 projection + 1 badge, réemployés dans le détail VM vm-view_v4) + badge quorum cluster (page cluster + vue d'ensemble, pénalité Health Score −25, issue #3/P1, E2E validé — lit `quorate` PVE 9, note Qdevice) + badge failover « API via … » (nœud endpoint injoignable → bascule sur l'autre nœud du cluster, champ `apiVia`) + surveillance du Qdevice (état réel corosync via table Telegraf `quorum_detail`/`pvecm status`, repli déduction API `deriveQdeviceState`, badge 🟢/🔴 up/down + alerte warn `qdevice-down` + pénalité Health Score −10 si down, métrique Centreon `cluster_qdevice`, `cluster.quorumDetail` votes) + score de configuration audit (P3, issue #6) : colonne « Audit » du tableau overview + widget jauge « Score de configuration » du détail endpoint (lit `snapshot.audit` calculé par le poller, zéro API — moteur + page `/audit` + constats cliquables dans la skill `audit`) + PRA global cross-endpoints (niveau 3, widget `pra-global` de la vue d'ensemble — si un bâtiment tombe, les autres sites de TOUS les clusters peuvent absorber ; calcul serveur `computeGlobalPra()` poussé via WS `snapshot.globalPra`, sites préfixés par endpoint, condition ≥ 2 sites répartis sinon `na`, prérequis stockage ISO documenté) ; hypervision_v5 (canonique, v4 gelée en rollback) = socle S6 : OVW-A (3 bugs corrigés — `<RiskCell/>` en composant, `aggregateKpis` pur shared + bandeau « données datées » `StaleBanner`, matrice nœuds par `ep.id`) + OVW-G (réglages par carte PERSISTÉS — `PageConfig.settings` schéma 2 avec migration tolérante 1→2, `useWidgetSetting`, sélecteur cluster+timeframe par graphique ressource, bibliothèque groupée par famille, `defaultInLibrary` pour `ep-<id>` au-delà de 6 clusters) + catalogue unique des cartes (`core/widgets/catalog.ts` — specs id/familles/tailles, premier test vitest du package web) + hotfix 2026-12-18 (§12.5 : sélecteur cluster d'en-tête rétabli — pilote les 3 graphiques res à la fois, « Personnalisé par graphique » si divergence — + clés user-config PROPREMENT v5 `overviewV5`/`endpointViewV5`/`nodePageV5` avec seed unique depuis les clés legacy, v2/v3/v4 gelées intactes + fix `useWidgetSetting` écritures même tick + sidebar : `ProxmoxNavTree` déplié par défaut (migration `navTreeExpandedV2`), clic-ligne bascule/déploie, colonne w-68, barre de défilement fine) + plan 21 (2026-12-19 : ScopeBar périmètre global clusters/site/env partageable ?scope=, carte physical-map site→bâtiment→salle, PRA par cluster scopé, widget vms-by-tag, add-only strict) + plan 22 (2026-12-19 : hiérarchie cluster→site→bâtiment→salle→nœud — carte des sites alignée blocs par cluster avec box salle, schéma SVG page cluster `cluster-schema`, arborescence `topology-tree` au magasin avec indentation renforcée, modèle pur shared `buildSitesMapAligned`, risque corrélé D2, périmètre global D1) + plan 23 (2026-12-19 : OVW-C C2 — matrice des nœuds v5 en groupes REPLIABLES par cluster avec en-tête agrégé (n/total, CPU/RAM moyens, compteur d'alertes), tri par colonne DANS les groupes via SortableHead (aria-sort), recherche transitoire, filtre « alertes/hors ligne », état persisté via useWidgetSetting (tri + filtre + groupes repliés en CSV ≤ 128 car.), colonne Cluster conservée par ligne, modèle pur shared `buildNodeMatrixModel` add-only) + plan 24 (2026-12-19 : OVW-C C3 — carte de chaleur des nœuds `nodes-heatmap` : une tuile par nœud groupée par cluster, teinte = pire sévérité tous facteurs (hors ligne crit, maintenance warn + clé, sinon pire usage CPU/RAM/disque), métrique affichée au choix persistée, survol = détail, clic = page nœud, lisible 100+ nœuds ; widget NOUVEAU add-only sans remplacement (D2 utilisateur), réemploie buildNodeMatrixModel + usageSeverity + isNodeInMaintenance — zéro nouveau module shared) + plan 25 (2026-12-19 : OVW-C C4 — alertes groupées par cluster : sections repliables avec compteurs crit/warn, segment sévérité avec compteurs globaux + filtre cluster, limite 5/groupe + « voir tout » → /timeline, tri crit>warn/id (récence reportée — Alert sans horodatage), filtres + repli persistés, modèle pur shared buildAlertGroups add-only) + plan 26 (2026-12-19 : OVW-C C5 — table des endpoints : tri par colonne sur 13 colonnes via SortableHead (persisté G1, null toujours en dernier), ligne d'agrégat tfoot (sommes/moyennes/pire risque), risque triable via overallRisk du store overcommit-risk, colonne « couverture backup » reportée (aucun champ dans le snapshot WS) — modèle pur shared buildEndpointTableModel add-only ; SÉRIE OVW-C COMPLÈTE) + plan 27 (2026-12-19 : OVW-B — volet Backup de la vue d'ensemble : 4 widgets NEUFS famille « backup » (kpi-backup couverture parc + bandeau rouge VM démarrée sans backup, backup-clusters table triable → /backups?ep=, pbs-datastores usage/saturation/échecs maintenance GC+prune/sync/verify, backup-night tâches vzdump 24 h via useTasks — zéro appel en plus), hook useBackupsOverview (5 min, échecs silencieux, AUCUNE modification serveur), modèle pur shared backup-overview.ts (backupFleetSummary/backupByCluster/backupByNode/pbsDatastoreRows), constante BACKUP_STALE_HOURS (les >= 48 en dur du plugin backups remplacés), colonnes « Sans backup » (matrice) + « Backup » (table endpoints) masquables G1, seuil staleHours réglable par widget G1, pénalité Health Score reportée plan 28 + plan 28 (2026-12-19 : pénalité « Backup » du Health Score — health.json section `backup` DÉSACTIVÉE par défaut, VMs EN MARCHE sans backup −20 / backup > seuil −10, points FIXES par condition, backupHealthCounts shared + 6ᵉ argument optionnel computeHealthScore, GET/PUT /api/admin/health-backup fusion DISQUE, onglet Administration « Health Score »). Use when working on the hypervision plugin (packages/web/src/plugins/hypervision/, hypervision_v2/, hypervision_v3/, hypervision_v4/ ou hypervision_v5/), the /, /e/:endpointId or /e/:endpointId/n/:nodeId routes, or its components (resource-chart, kpi-row, metrics-panel, pra-panel, capacity-chart, overcommit-card, system-nodes-card, temp-nodes-card, node-widgets…).
---

# Hypervision — Base de connaissance

> 📖 **Notice utilisateur** : module « Documentation » de l'app — route `/docs/hypervision`, source `packages/web/src/plugins/docs/content/hypervision.md`.

Plugin principal de Prox4u : **vue d'ensemble du parc** (multi-endpoints), **détail endpoint**, **détail nœud**. Migrated from legacy (Strangler Fig, étape 2).

> Architecture globale (contrat plugin, flux de données, design system) : voir le skill `general`.

## 1. Manifest (`index.tsx`)
- id `hypervision`, version 0.1.0, aucune dépendance.
- Routes : `/` → OverviewPage · `/e/:endpointId` → EndpointPage · `/e/:endpointId/n/:nodeId` → NodePage.
- Menu : `nav.overview` (icône LayoutDashboard), order 10 — première entrée de la sidebar. **Porte le sous-menu Proxmox** : `submenu: <ProxmoxNavTree />` (arbre endpoints→nœuds, replié par défaut, chevron dédié) + `statusDot: EndpointFleetDot` (pastille de santé agrégée de tous les endpoints, visible même repliée). L'ancienne section « PROXMOX » du sidebar a été supprimée — l'arbre vit maintenant sous « Vue d'ensemble ».
- `init()` : log uniquement (les données transitent par le store WS du host + le client API partagé).
- **Le manifest est en `.tsx`** (pas `.ts`) : il contient du JSX (`submenu: <ProxmoxNavTree />`). Renommé depuis `index.ts` quand le sous-menu a été ajouté — l'import par dossier (`import … from '../../plugins/hypervision'`) sans extension est sans impact.

## 2. Arborescence (18 fichiers)
```
hypervision/
├── index.tsx                    # manifest (JSX : submenu + statusDot) + init
├── pages/
│   ├── overview.tsx             # vue d'ensemble multi-endpoints (titre + grille dynamique)
│   ├── endpoint.tsx             # détail cluster : titre + retour + dashboard 17 blocs
│   └── node.tsx                 # détail nœud : titre + stats, métriques, VMs
└── components/                  # 13 fichiers
    ├── proxmox-nav-tree.tsx     # ProxmoxNavTree (sous-menu sidebar) + EndpointFleetDot (pastille agrégée)
    ├── resource-chart.tsx       # graphiques ressources 7 j (ECharts)
    ├── kpi-row.tsx              # exporte 5 composants : Sparkline, KpiNodesCard,
    │                            #   KpiCpuRamCard, KpiStorageCard, KpiVmsCard
    ├── metrics-panel.tsx        # historique par timeframe (+ scope nœud)
    ├── health-gauge.tsx         # jauge Health Score
    ├── pra-panel.tsx            # PRA N-1 par site
    ├── capacity-chart.tsx       # prévision de capacité
    ├── storage-card.tsx         # stockage + barres d'usage
    ├── network-card.tsx         # trafic cluster rx/tx + spark
    ├── alerts-list.tsx          # alertes endpoint
    ├── top-consumers.tsx        # top VMs + pools
    ├── nodes-table.tsx          # nœuds (sévérité, lien détail)
    ├── overcommit-card.tsx      # rapport surallocation + risque dynamique
    └── system-nodes-card.tsx    # carte « Système — par nœud » (cross-node, Telegraf)
```

## 3. OverviewPage (`/`) — parc multi-endpoints
- **Titre de page** (convention §5 du skill `general`) : `h1` « Vue d'ensemble » (`nav.overview`) + ligne d'aide (`overview.hint`) en tête, au-dessus de la grille.
- `ResponsiveGridLayout` (breakpoints lg 1200 / md 800 / sm 400, cols 12/8/4, rowHeight 90, margin 16).
- Layout par défaut : graphes ressources en tête (`res-cpu`/`res-ram`/`res-storage` w4 h3), rangée KPIs (w3 h2 ×4), **rangée système** (`sys-nodes` **w12 h5** : carte « Système — par nœud » cross-node, agent hôte Telegraf — load/iowait/swap/uptime ; les vues I/O par device et CPU par cœur sont dans le Monitor du nœud de la Vue VM v2, skill `node-sensors` §3.3), cartes endpoints (w4 h3, 3/rangée), puis alertes (w5) + table endpoints (w7).
- **Layout persisté** (`store/layout`, `overviewLayout.lg`) : les positions drag/resize utilisateur priment ; les nouveaux endpoints reprennent leur emplacement calculé. Clé de memo = ids des endpoints (stable entre deux pushes WS).
- **Compteur « agents PVE » sur la carte VMs** (`KpiVmsCard`) : sous-ligne de la carte « VMs & conteneurs » — **rouge « N VM(s) sans agent PVE »** si `vmsAgentDown > 0` (VMs QEMU en cours sans QGA, critique), sinon « agents PVE OK ». Agrégé par `aggregateKpis` (`sum(k => k.vmsAgentDown ?? 0)`). Pas de nouvelle carte (le layout persisté l'aurait masquée) — sous-ligne dans la carte existante.
- Données : `useMulti()` (WS). Agrégats locaux : `aggregateKpis` (pondération par capacité), `overallRisk` (la sévérité la plus forte gagne, `na` ignorée).
- **EndpointHealthCard** : score de santé, badge nominal/degraded/critical, lien `/e/:id` ; état d'erreur si endpoint down.
- **EndpointsTable** : état, nœuds x/y, VMs, CPU/RAM/disque % (teinte `usageSeverity`), ratios surallocation ×N.N (`computeOvercommit`), risque dynamique (badge, `loadRisk` au montage + toutes les 5 min), score de santé.
- **OverviewAlerts** : alertes inter-endpoints, crit d'abord.

## 4. EndpointPage (`/e/:endpointId`) — dashboard 17 blocs
- **Titre de page** : bouton retour (←) vers la Vue d'ensemble + `h1` = **nom du cluster** (`ep.name`) + ligne d'aide (`endpoint.hint`).
- Grille identique à l'overview ; layout persisté dans `store/layout.layout`.
- Données lourdes : `loadHeavy(id)` + `loadRisk(id)` au montage puis toutes les 5 min (capacity, trends, risque dynamique).
- Blocs : `res-cpu`/`res-ram`/`res-storage` (`ResourceChart` avec endpointId → historique 7 j), `kpi-nodes`/`kpi-cpu`/`kpi-storage`/`kpi-vms` (avec sparklines), `metrics` (`MetricsPanel`), `health` (`HealthGauge`), `pra` (`PraPanel`), `capacity` (`CapacityChart`), `storage` (`StorageCard`), `network` (`NetworkCard` + spark trafic), `alerts` (`AlertsList`), `top` (`TopConsumers` VMs+pools), `nodes` (`NodesTable` → lien détail nœud), `overcommit` (`OvercommitCard`).
- Endpoint inconnu → `Navigate /` ; endpoint stale (`!ep.ok`) → bannière d'avertissement.

## 5. NodePage (`/e/:endpointId/n/:nodeId`)
- **En-tête** : bouton retour (←) vers le cluster + **titre `h1`** (nom du nœud, convention §5 du skill `general`) + badge online/offline + badges ratios surallocation CPU/RAM (RAM inclut `hostRamProvisionPct`) ; sous-titre IP · version PVE · uptime.
- 4 cartes stats : CPU (% + cœurs utilisés/total), RAM (utilisée/total), **disque = rootfs %** (`nodes.disk`, sous-titre `node.kpi.rootfs`), load (loadavg 1/5/15).
- `MetricsPanel` scopé au nœud (prop `node`) — **exclu de la fusion stockage VM** (métrique d'endpoint, voir §9).
- Table VMs : vmid, nom, KVM/LXC, état, CPU %, RAM utilisée/max.

## 6. Données consommées
- Store WS : `useMulti`, `useEndpoint`, `useOvercommitConfig` (`core/data`).
- REST : `fetchCapacity`, `fetchTrends`, `fetchMetrics(timeframe, endpoint)`, `fetchOvercommitRisk` (`core/api/apiClient`).
- Fonctions pures shared : `computeOvercommit`, `usageSeverity`, `overcommitTone`.
- InfluxDB (via `/api/metrics`) : `node_metrics` (cpu/ram/disk rootfs) + `node_net` (trafic réseau = somme des VMs en marche — PVE ≥ 9 ne renvoie plus netin/netout dans `/nodes/{n}/status`), `storage_metrics` (stockage VM used/total).

## 7. i18n
Préfixes : `nav.overview`, `overview.*`, `endpoint.*`, `node.*`, `nodes.*`, `kpi.*`, `metrics.*`, `health.*`, `risk.*`, `overcommit.*`, `alerts.*`, `common.*`, `topbar.*`.

## 8. Décisions & pièges
- **Sous-menu Proxmox sous « Vue d'ensemble » (menu déroulant)** : l'ancienne section « PROXMOX » du sidebar (endpoints→nœuds) a été **supprimée** et transformée en **sous-menu repliable** niché sous l'item « Vue d'ensemble ». Mécanique générique sur `PluginMenuItem` : `submenu` (ReactNode) + `statusDot` (composant pastille) — validées zod (`pluginMenuItemSchema`). **Chevron dédié** à droite du label : clic sur le **label** = navigation (inchangé), clic sur le **chevron** = repli/dépliage sans naviguer. **État persisté** `navTreeExpanded` dans `store/layout` (replié par défaut, mémorisé — même mécanique que le layout drag&drop). `EndpointFleetDot` = pastille de santé **agrégée** de tous les endpoints (la sévérité la plus forte gagne : crit > warn > ok > neutre) — l'alerte reste visible même sous-menu replié. Liens du sous-menu = les mêmes routes que l'ancienne sidebar (`/e/:endpointId`, `/e/:endpointId/n/:nodeId`), zéro changement de route.
- **Manifest en `.tsx` (piège)** : ajouter `submenu: <ProxmoxNavTree />` (du JSX) dans le manifest exige de **renommer `index.ts` → `index.tsx`**, sinon `tsc` : `error TS1005: '>' expected`. L'import par dossier sans extension est sans impact.
- **`agentActive` / `vmsAgentDown` (colonne + alerte + compteur agent PVE)** : la vivacité de l'agent invité QEMU est capturée **dans le réchauffage agent déjà existant du poller** (`refreshAgentData`) — **zéro appel API additionnel**. `EndpointState.agentActive: Map<vmid, boolean>` : `true` = QGA répond (`fs !== null`, y compris `[]`) · `false` = VM QEMU en cours, agent inactif (**critique**) ; LXC/arrêtée/template → clé purgée (`null` = n/a ou inconnu au démarrage). Le snapshot expose `agentActive` sur chaque `VmSummary` et `vmsAgentDown` dans `KpiSummary` (compté avant la construction des `vmSummaries`). La route inventaire dérive le sien de `fs !== null` qu'elle reçoit déjà dans le bundle. Voir skill `proxmox-inventory` §7 pour la sémantique complète.
- **Courbe disque (corrigée)** : le graphique « Disque — 7 jours » traçait l'usage rootfs des nœuds (`disk_pct`) au lieu de l'usage du stockage VM. Correction : série `storage_metrics` écrite par le poller, lecture pondérée Σused/Σtotal ; bucket sans série → `null` (gap) ; repli rootfs seulement si la série est absente au total. Après pointage sur l'InfluxDB prod, la courbe s'accumule depuis le 1er tick (7 jours pour une vue complète).
- **Courbe réseau nœud (corrigée, PVE ≥ 9)** : `/nodes/{n}/status` ne renvoie plus `netin`/`netout` → graphique à zéro. Le trafic nœud = somme des VMs en marche, écrit dans la mesure dédiée `node_net` (bits/s) ; `metricsFromInflux` fait 2 requêtes (`node_metrics` + `node_net`) jointes par `(bucket, nœud)`. Les lignes `node_metrics` historiques à net=0 restent en base (pas de DELETE en InfluxDB 3 Core) mais ne sont plus lues pour le réseau.
- **Timeframe `month` = base `consolidated`** : requête 30 j → le service InfluxDB doit tourner avec `--query-file-limit=10000` (défaut 432 ≈ 72 h, voir skill general §4.6).
- **Nœuds de test pas toujours allumés** : les trous de données quand un nœud est éteint sont attendus (pas un défaut du pipeline) ; le repli RRD ne sert que si InfluxDB est indisponible.
- La vue nœud (`?node=`) est exclue de la fusion stockage (métrique d'endpoint).
- Grilles : layout persisté par vue (overview vs endpoint) ; `key={gridVersion}` force le remontage au reset.
- Rafraîchissement des données lourdes toutes les 5 min — ne pas ajouter de polling par seconde (le WS fournit déjà le temps réel).

## 9. `hypervision_v2` (v0.2.0) — Vue d'ensemble personnalisable par user

Copie de la v1 (`plugins/hypervision_v2/`, mêmes 3 routes + même menu — même famille = même surface, rule `_vN` du skill `general` §2.5). La v1 reste en rollback A/B (`/?v=hypervision` ; v2 = `/?v=hypervision_v2` ou canonique). Socle de grille : skill `general` §12.

- **Manifest** : id `hypervision_v2`, version `0.2.0`.
- **OverviewPage (`/`) = `WidgetGridLayout`** (framework `core/widgets`), **catalogue 12 widgets** (2 endpoints en prod) :
  - `res-cpu` / `res-ram` / `res-storage` (w4 h3) — `ResourceChartBody` (graphe 7 j seul, sans carte)
  - `kpi-nodes` / `kpi-cpu` / `kpi-storage` / `kpi-vms` (w3 h2, minW 2) — `KpiNodesBody` / `KpiCpuRamBody` / `KpiStorageBody` / `KpiVmsBody`
  - `sys-nodes` (w12 h5, minW 6) — `SystemNodesBody` (Système par nœud, Telegraf)
  - `ep-<endpointId>` (**dynamique**, un par endpoint, w4 h3) — `EndpointHealthBody` (copié local de la carte v1)
  - `alerts` (w5 h3) — `OverviewAlertsBody` · `table` (w7 h3) — `EndpointsTableBody`
- **Extraction des corps** : la v2 exporte des `*Body` (contenu sans `Card`/en-tête) dans `resource-chart.tsx`, `kpi-row.tsx`, `system-nodes-card.tsx` — c'est la **frame du socle** (`WidgetFrame`) qui fournit l'en-tête (handle drag, titre, bouton retirer) ; le corps remplit la cellule (`min-h` + `flex-1`). Les pages endpoint/nœud v2 gardent les cartes complètes v1.
- **Toolbar + bibliothèque** : `WidgetToolbar` (Bibliothèque + compteur, Réinitialiser avec confirmation, indicateur de sauvegarde) + `WidgetLibraryPanel` (`w-64` inline). Le bouton de reset v1 de la topbar est **masqué** sur cette page (drapeau `useCustomizablePage`) — sinon deux « Réinitialiser la disposition » dont l'un no-op.
- **Persistance** : `store/user-config` (zustand) → `GET/PUT/DELETE /api/user-config`, scope **`overview`** (layout unique, pas de scope). Merge « présents et futurs » : un nouveau widget du code est **ajouté en bas** du layout au chargement ; un widget retiré du code bascule dans la **bibliothèque** ; jamais de layout cassé. Drag/resize persistés uniquement en fin d'interaction (cf. piège RGL v2, skill `general` §10).
- **Endpoint/Node pages** : identiques à la v1 (layout persisté `store/layout`, pas de personnalisation user) — la topbar v1 y reste visible et active.
- **Validation livrée** : Playwright stage 1 (36 assertions) — 12 widgets, aucune sauvegarde fantôme au montage ni à l'ouverture/fermeture du panneau bibliothèque, drag/resize/retrait/réinsertion/reload/reset persistés, A/B v1 sans toolbar.

## 10. `hypervision_v3` (v0.3.0) — + widget « Températures — par nœud »

Copie de la v2 (`plugins/hypervision_v3/`, manifest id `hypervision_v3`, version `0.3.0`,
export `hypervisionPluginV3`, enregistré dans `core/plugin/plugins.ts`). v1/v2 intactes →
rollback A/B (`/?v=hypervision_v2` / `?v=hypervision`). Un seul ajout : le widget
**`temp-nodes`** (bibliothèque complétée, référence ProxMenux — la jauge « Température » du
dashboard ProxMenux, en vue parc).

- **Composant** : `components/temp-nodes-card.tsx` → `TempNodesBody` (+ helpers locaux
  `nodeChipsMax` / `nodeDisksMax`). Tableau (UI `Table`) : une ligne par **nœud connu**
  (`data.nodes` de `/api/node-sensors`), colonnes « Capteurs (max) » + « Disques (max) » —
  valeur max + **compteur en discret** (`· 20`, tooltip `{{n}} capteur(s)`).
  - **Capteurs** : max `tempInput` des `SensorReading` du nœud ; **ton = le pire** parmi les
    capteurs (un capteur critique colore la cellule même si le max vient d'un autre) via
    `effectiveSensorThreshold` (perso ≤ firmware) + `tempTone` (repli 80/60 °C) — helpers
    partagés, même sémantique que la page `/node-sensors`.
  - **Disques** : max `tempC > 0` (0 °C = pas de capteur, exclu), seuils **fixes 80/60 °C**.
  - Nœud sans mesure → « — » (jamais de valeur inventée) ; aucun nœud avec temp → état vide
    `overview.tempNodes.none`.
- **Hook** `useNodeSensors` dans `overview.tsx` (fetch `/api/node-sensors`, tick 60 s — cache
  serveur 1 min), hoisté au niveau page comme `useNodeSystem`.
- **Catalogue** : entrée `temp-nodes` (w12 h4, minW 6, minH 3) après `sys-nodes` ; deps du
  `useMemo` mises à jour (`sensorsData`, `sensorsLoading`).
- **Layout par défaut** : **`temp-nodes` est DANS `overviewDefaultLayout` v3** (rangée pleine
  largeur h4 après `sys-nodes`, `epY` décalé) — PIÈGE : `mergePageConfig(null, …)` ne renvoie
  que le `defaultLayout` pour un **nouvel utilisateur** (l'ajout des widgets manquants ne
  s'exécute qu'avec un layout **déjà sauvegardé**) → un widget absent du default layout serait
  invisible tant que l'user n'aurait rien sauvegardé. Les layouts v2 déjà sauvegardés reçoivent
  le widget **en bas par le merge** (scope user-config inchangé entre v2 et v3).
- **i18n** : `overview.tempNodes{,.hint,.chips,.disks,.count,.none}` (fr/en) ; le reste réutilise
  `topbar.nodes`.
- **Validation livrée** : Playwright — carte présente dans le default layout (nouvel user),
  valeurs réelles (proxmox ≈ 81 °C/20 capteurs — amdgpu junction — 39 °C/3 disques ;
  ProxSite1/2 « — »), A/B v2 (carte absente).

## 11. `hypervision_v4` (v0.4.0) — Bibliothèque de graphiques sur TOUTES les pages

Copie de la v3 (`plugins/hypervision_v4/`, manifest id `hypervision_v4`, version `0.4.0`,
export `hypervisionPluginV4`, enregistré dans `core/plugin/plugins.ts`). v1/v2/v3 intactes →
rollback A/B (`/?v=hypervision_v3` etc.). La vue d'ensemble est initialement inchangée
(identique à la v3) — voir **§11.7** pour l'évolution production multi-clusters (sélecteur de
cluster sur les graphiques 7 j + matrice nœuds tous clusters). La nouveauté : la
**Bibliothèque de graphiques** (grille personnalisable drag/resize/bibliothèque/persistance par
user — socle `core/widgets`, skill `general` §12) est étendue à **deux pages supplémentaires** :

- **Page CLUSTER** (`/e/:endpointId`) : les **17 blocs** du dashboard deviennent des widgets
  déplaçables/retraitables. Persistance par compte, scope user-config **`endpointView`**
  (un layout par cluster, clé = `endpointId`).
- **Page NŒUD** (`/e/:endpointId/n/:nodeId`) : **grille unifiée** — les **4 KPIs** d'état
  courant + la **table VMs** + **TOUS les graphiques du Monitor nœud** (système, CPU par cœur,
  I/O par disque, réseau par interface, températures, SMART, ZFS ARC, charge, swap) sont
  déplaçables/retraitables — **KPIs et table aussi** (exigence explicite). Persistance par
  compte, scope **`nodePage`** (un layout par `endpointId/nomDuNœud`).

### 11.1. Nouveaux scopes user-config (shared)
- `UserConfigPage` += `'endpointView' | 'nodePage'` ; `UserConfig.pages` +=
  `endpointView?: Record<string, PageConfig>` + `nodePage?: Record<string, PageConfig>`.
- `parseUserConfig` : la boucle de validation passe de `['vmView','nodeView']` à
  `['vmView','nodeView','endpointView','nodePage']`. `getScopePage` / `setScopePage` /
  `clearScopePage` gèrent les deux nouvelles clés (même mécanique que vmView/nodeView).
- **Pas de bump `USER_CONFIG_SCHEMA_VERSION`** (rétro-compatible : une config sans ces clés
  est valide, une config avec est acceptée).
- **PIÈGE MAJEUR (bug rencontré)** : le serveur charge `@prox4u/shared` **depuis le dist**
  (`main: ./dist/index.js`) **au démarrage** (pas de hot-reload). Après avoir ajouté
  `endpointView`/`nodePage` à shared, il faut **rebuild shared** (`pnpm --filter @prox4u/shared
  build`) **ET redémarrer le serveur en cours** — sinon l'ancien `parseUserConfig` (sans ces
  clés) **jette silencieusement la page** au PUT → le serveur répond `pages: {}` vide → le
  client adopte la réponse vide (`saveNow` fait `set({ config: res.config })`) → la grille
  repasse aux défauts. Symptôme : le PUT a le bon corps mais la réponse/le GET suivant sont
  vides. (Le web consomme aussi le dist shared → rebuild obligatoire avant le typecheck web.)

### 11.2. Page cluster — 17 widgets (scope `endpointView`)
- `pages/endpoint.tsx` convertie en `WidgetGridLayout` (framework `core/widgets`).
- **Catalogue 20 widgets** = les 17 blocs v1/v3, dans l'ordre de `DEFAULT_LAYOUT`
  (`store/layout.ts`) : `res-cpu`/`res-ram`/`res-storage`, `kpi-nodes`/`kpi-cpu`/`kpi-storage`/
  `kpi-vms`, `metrics`, `health`, `pra`, `capacity`, `storage`, `network`, `alerts`, `top`,
  `nodes`, `overcommit` **+ 3 graphiques métriques unitaires** `metrics-cpu`/`metrics-ram`/
  `metrics-net` (voir §11.5).
- **Layout par défaut** = `ENDPOINT_DEFAULT_LAYOUT` = `DEFAULT_LAYOUT.map(i → widgetId)`
  (les `i` de `DEFAULT_LAYOUT` correspondent exactement aux ids de widgets). `mergePageConfig`
  gère le catalogue vide (cas `!snapshot`) → grille non rendue avant le snapshot.
- **Données inchangées** : snapshot WS (5 s) + `loadHeavy`/`loadRisk` (5 min).
- **Extraction des 10 corps** : chaque composant a un `*Body` exporté (contenu sans
  `Card`/en-tête) ; la version carte est **refactorisée pour wrapper le corps** (zéro
  duplication) : `MetricsPanelBody`, `HealthGaugeBody`, `PraPanelBody`, `CapacityChartBody`,
  `StorageCardBody`, `NetworkCardBody`, `AlertsListBody`, `TopConsumersBody`,
  `NodesTableBody`, `OvercommitCardBody`. (+ `ResourceChartBody` / `Kpi*Body` déjà présents
  depuis la v2.) Badges/compteurs d'en-tête → **slot `extra`** du widget (ex. badge Health
  Score, sévérité PRA, compteur stockage, « 5 min » réseau, « données insuffisantes »
  surallocation, valeur courante % des `res-*`).
- `MetricsPanelBody` est **autonome** (son propre état de timeframe + fetch `fetchMetrics`) —
  le switcher 1h/24h/7j/30j + le badge source vivent dans le corps (l'en-tête de carte ne
  porte que le titre).
- **Règle des hooks** : TOUS les hooks avant les early returns — le snapshot est lu avec guard
  optionnel (`ep?.snapshot`), le catalogue renvoie `[]` si `!snapshot || !ep`.

### 11.3. Page nœud — grille unifiée (scope `nodePage`)
- `pages/node.tsx` : grille **unifiée** — 4 KPIs + table VMs + tous les graphiques du Monitor
  nœud, **tous déplaçables/retraitables**.
- **Réemploi cross-plugin (vm-view_v4)** : les corps de graphiques du Monitor nœud sont
  **importés statiquement** de `vm-view_v4/components/node-monitor.tsx` (28 exports :
  `TIMEFRAMES`, `ALL_COLS`, 7 hooks `useNode*`, 9 exports CSV, 10 corps `*Body`) +
  `CpuCoresBody` (`cpu-cores-card.tsx`) + `FwDecodeBlock` (`node-net-card.tsx`). **Pas de
  `dependencies: ['vm-view']` dans le manifest** : le loader évalue les dépendances à
  l'initialisation (ordre sensible — hypervision se charge avant vm-view → échouerait) ;
  l'import statique est **bundlé** → fonctionne quel que soit l'état de vm-view. **Piège
  versionnement** : un fix futur de ces corps → vm-view_v5 + hypervision_v5.
- **Corps KPIs/table/cartes locaux** : `components/node-widgets.tsx` → `StatBody` (KPI),
  `VmTableBody` (table VMs), `CapacityBody` + `CapacityRow` (barres used vs capacité),
  `HostDetailsBody` (+ helper `pveVersionLabel`), `nodeDefaultLayout` (rangée 4 KPIs w3 h2
  + rangée `host-details`/`capacity` w6 h4 côte à côte + table VMs w12 h4 + graphiques
  empilés w12, ordre catalogue — voir §11.6).
- **Titres KPIs différenciés des graphiques** : nouvelles clés i18n
  `node.kpi.{cpuLive,ramLive,diskLive,loadLive}` (fr « … (instantané) » / en « … (live) ») —
  évite la collision « CPU » (KPI) vs « CPU » (graphe historique) dans la bibliothèque.
- **Compteur VMs** : le « N en marche sur M » de l'en-tête v3 de la table est porté par le
  **slot `extra`** du widget `vms`.
- **Layout par défaut calculé seulement quand `ready`** : la grille ne se monte qu'après le
  **premier chargement `node-net`** (`netDone`) — les ids dynamiques `netif-*` (un widget par
  interface hôte) ne sont connus qu'à ce moment. `defaultLayout`/`merged` = `[]`/`null` avant.
- **Règle des hooks (bugs corrigés)** : `EChartsOption` importé de **`'echarts'`** (pas
  `@prox4u/shared`) ; TOUS les useMemos **avant** les early returns (dérivés snapshot avec
  guards `ep?.snapshot?.…`).

### 11.4. Validation livrée
- Playwright : page cluster 17 widgets (bons titres), toolbar (Bibliothèque + Réinitialiser),
  retrait→bibliothèque→réinsertion→reset persistés, **persistance après restart serveur**,
  A/B v3 (page cluster sans toolbar/boutons retirer, page nœud = ancien design statique sans
  grille). Page nœud : 21 widgets (4 KPIs + table VMs + 13 graphiques + 3 `netif-*`
  dynamiques), KPIs/table avec données réelles, retrait persisté (scope `nodePage`).
- typecheck (shared+server+web) + tests (shared 303, server 215) + vite build OK.

### 11.5. Évolution v4 (en place) — graphiques métriques unitaires + tooltip date/heure
Modification de la v4 **en place** (dérogation à la règle `_vN` — pas de v5 ; la v4 reste la
version courante, rollback A/B `?v=hypervision_v3`). Deux ajouts sur `MetricsPanelBody`
(`components/metrics-panel.tsx`, local à hypervision — pas de couplage cross-plugin) :

- **Graphiques métriques unitaires du cluster** : `MetricsPanelBody` reçoit une prop
  `metric: 'all' | 'cpu' | 'ram' | 'net'` (défaut `'all'` = combiné, comportement inchangé).
  - `'cpu'` / `'ram'` → une seule série, axe unique en % (0–100).
  - `'net'` → rx/tx, axe unique en o/s (`formatBps` : Ko/s, Mo/s, Go/s).
  - `'all'` → combiné (CPU + RAM + réseau, double axe) — inchangé.
  - Séries/axes construits conditionnellement (`LineSeriesOption[]`, `yAxis[]`) ; `grid.right`
    56 seulement en combiné (axe droit), 40 sinon.
  - **3 nouveaux widgets** au catalogue `endpoint.tsx` : `metrics-cpu` / `metrics-ram` /
    `metrics-net` (w4 h3, minW 3, minH 2), titres i18n `metrics.titleCpu` / `titleRam` /
    `titleNet` (fr « Métriques du cluster — CPU/RAM/Réseau » / en « Cluster metrics — … »).
    **Pas dans `DEFAULT_LAYOUT`** → nouvel utilisateur : dans la **bibliothèque** ; utilisateur
    existant : ajoutés **en bas de grille par le merge** (comportement `mergePageConfig` §3).
- **Export CSV (unitaires uniquement)** : bouton `ExportCsvButton` (slot du corps, à côté du
  switcher de timeframe) + fonction locale `exportClusterCsv` via `downloadCsvFile`
  (`lib/monitor-charts.ts` — **pas** d'import cross-plugin de `exportNodeCsv`). Fichier
  `cluster-metrics-<endpointId>-<metric>-<tf>-<date>.csv`, header `timestamp,<colonnes>`
  (cpu_pct / ram_pct / net_in_bps+net_out_bps). Le combiné (`'all'`) n'a **pas** de bouton
  export (exigence : unitaires uniquement).
- **Tooltip date/heure** (fix) : `tooltip.formatter` (remplace `valueFormatter`) — en-tête =
  `tooltipTimeLabel` (1h/24h → `JJ/MM/AAAA HH:MM`, 7j/30j → `JJ/MM/AAAA`) **au lieu du
  timestamp unix brut** ; valeurs formatées **par série** (CPU/RAM en %, RX/TX en o/s via
  `formatBps` — corrige le bug du combiné qui affichait le réseau en %). Pattern identique au
  `tooltipFormatter` du Monitor nœud vm-view_v4.
- **Piège canvas ECharts après resize de viewport** : si un widget est ajouté puis le viewport
  redimensionné, le canvas peut rester à la taille initiale (23 px) — le `ResizeObserver` du
  hook `useEChart` propage le resize, mais un **re-navigation** (remontage) garantit la bonne
  taille. Vérifier la taille du canvas avant de tester le tooltip au survol.
- **Validation livrée** : Playwright — 3 widgets unitaires dans la bibliothèque, ajout→grille,
  rendu (CPU % bleu, RAM % violet, Réseau o/s Ko/s RX vert/TX jaune), **tooltip date/heure**
  (`19/11/2026 12:23` + `CPU : 16.9 %` ; combiné : CPU/RAM en % + RX/TX en Ko/s), export CSV
  (`cluster-metrics-proxmox-cpu-hour-*.csv`, 60 lignes), combiné inchangé (4 séries, double
  axe, sans export), 0 erreur console, page nœud v4 intacte. typecheck + tests (shared 303,
  server 215) + vite build OK.

### 11.6. Évolution v4 (en place) — « Détails hôte » + « Capacité et utilisation » (page nœud)
Deux cartes inspirées d'une capture vCenter, sur la **page nœud** (`/e/:endpointId/n/:nodeId`),
implémentées **en place** dans `hypervision_v4` (dérogation à la règle `_vN`).

- **2 nouveaux widgets** au catalogue `node.tsx` : `host-details` + `capacity` (w6 h4,
  minW 4, minH 3) **côte à côte** après les KPIs (y2) ; `vms` décalé y6, graphiques depuis
  y10 dans `nodeDefaultLayout` (`TOP_IDS` mis à jour). Nouvel user → position défaut ; user
  existant → ajout en bas par le merge `mergePageConfig`.
- **`HostDetailsBody`** : identification hôte (hyperviseur, IP, état, uptime, cœurs, NIC,
  VMs) + empreinte matérielle (modèle CPU + DMI : product/vendor/board). La version PVE brute
  `pve-manager/9.1.1/42dba46cf33dac83` est parsée en **« Proxmox VE 9.1.1 »** par le helper
  `pveVersionLabel` (le champ `version` du snapshot est la valeur brute de `pveversion`).
  Contenu aligné en haut (`content-start`).
- **`CapacityBody`** + `CapacityRow` : 3 barres used vs capacité — CPU en **cœurs** (pas de
  fréquence collectée), Mémoire + Stockage **rootfs** en octets — tons `usageSeverity`
  (seuils `overcommit.json`). Données 100 % snapshot nœud (PVE), aucune requête supplémentaire.
- **Données manquantes (Phase 2)** : modèle CPU + modèle matériel DMI collectés par Telegraf
  (script `exec` `prox4u-telegraf-hw-info.sh` → table quasi-statique `node_hardware`) et servis
  par **`GET /api/node-hardware`** (dernier point par nœud, fenêtre 1 h, cache 5 min,
  `strOrNull` mappe `unknown` → null). `source: 'empty'` si la table est absente (agent pas
  encore (re)déployé) → les modèles s'affichent « — ». Voir skill `node-sensors`.
- **`NodeHealth`** : `rootfsUsedBytes`/`rootfsTotalBytes` ajoutés (requis `number | null`) +
  mapping poller → la barre Stockage = rootfs (disque système).
- **i18n** : `node.capacity.*` (10 clés) + `node.hostDetails.*` (10 clés) fr/en.
- **Validation livrée** : Playwright — 2 widgets présents et bien positionnés (après KPIs,
  avant table VMs), 0 erreur console ; Détails hôte (IP, ● en ligne, Uptime, Cœurs 24, NIC 13,
  VMs 7, « Proxmox VE 9.1.1 », modèles « — ») + Capacité (CPU 6.3/24 cœurs, Mémoire 34.7/126 Go,
  Stockage 13.9/93.9 Go, barres teintées). typecheck + tests (shared 303, server 217) + vite
  build OK.

### 11.7. Évolution v4 (en place) — Vue d'ensemble production multi-clusters (sélecteur de cluster + matrice nœuds)
La vue d'ensemble (`/`) est adaptée à la production **multi-clusters multi-nœuds** : les 3
graphiques 7 j agrégés perdaient leur sens (moyenne de clusters hétérogènes — la ligne
« allocation 150 % » agrégée ne correspond à aucun cluster réel). Deux ajouts, **100 %
frontend** (zéro nouvelle API, zéro changement serveur) :

- **A — Sélecteur de cluster sur les graphiques 7 j** : `Select` (ui/input) dans l'**en-tête
  de page** (à côté de `WidgetToolbar`), label `overview.cluster` — options « Tous les
  clusters » (`'all'`) + un item par endpoint. État **page** `resEndpointId` (non persisté —
  la personnalisation user-config ne stocke que le layout) :
  - `resEp = eps.find(e => e.id === resEndpointId)` → **fallback auto** « Tous » si
    l'endpoint disparaît (le select redébarque sur `'all'` au rendu suivant) ;
  - `resKpis = resEp ? (resEp.snapshot?.kpis ?? null) : kpis` (agrégat pour `'all'`) → les 3
    widgets `res-*` passent `endpointId={resEp?.id}` + `kpis={resKpis}` à
    `ResourceChartBody` : les **courbes** (`/api/metrics?endpoint=<id>` déjà supportée), la
    **valeur courante** (slot `extra`) et la **ligne d'allocation** suivent le cluster choisi ;
  l'échelle de temps est aussi dans cet en-tête (`RangeSelectorInline` — état remonté par métrique,
  prop `timeframe` contrôlée sur `ResourceChartBody`, #37) ;
  - `ResourceChartBody.kpis` devient **optionnel** (`KpiSummary | null | undefined`) :
    cluster sans snapshot (endpoint en erreur) → pas de valeur courante / pas de ligne
    d'allocation, couleur neutre (jamais de valeur inventée).
  - **Les KPIs restent agrégés** (par design — le sélecteur ne pilote que les 3 graphiques 7 j).
- **C — Matrice nœuds tous clusters** (`components/node-matrix-card.tsx` →
  `NodeMatrixBody`) : une ligne par nœud, **groupés par cluster** (clusters ET nœuds triés
  par nom, le nom du cluster n'est affiché que sur la **première ligne** du groupe), colonnes
  Cluster · Nœud (**lien** `/e/:endpointId/n/:nodeId`) · État (● `nodes.online` / badge crit
  `nodes.offline`) · CPU · RAM · Disque (teintes `usageSeverity` — seuils d'usage
  `overcommit.json`) · VMs (en marche/total depuis `snapshot.vms` filtrées par nœud). Nœud
  hors ligne → cellules « — ». `overflow-y-auto` (production : 50+ nœuds). **Données :
  snapshot WS uniquement** (`NodeHealth` + `VmSummary`) — zéro requête supplémentaire.
- **Layout par défaut** : `nodes-matrix` (w12 h4, minW 6, minH 3) inséré à **y5** (après la
  rangée KPIs — la vue « qui chauffe en ce moment ») ; `sys-nodes`/`temp-nodes`/endpoints/
  alertes/table décalés de 4. User existant → ajout **en bas par le merge** (comportement
  inchangé, cf. piège §10/§11.3).
- **i18n** : `overview.allClusters`, `overview.cluster`, `overview.nodesMatrix{,.hint,.none}`
  (fr/en) ; le reste réutilise `topbar.nodes`, `common.state`, `metrics.disk`, `nodes.online`,
  `nodes.offline`.
- **Validation livrée** : Playwright (2 endpoints, 3 nœuds) — sélecteur présent (3 options),
  bascule sur ClusterProxmox → valeurs courantes = celles du cluster (CPU 1 %/RAM 10 %/
  Disque 98 % = table endpoints) + courbes du cluster (disque 98 % rouge, allocation 42 %
  CPU/20 % RAM au lieu de l'agrégat) ; retour « Tous » → agrégat ; matrice : 3 lignes groupées
  (nom de cluster sur 1re ligne du groupe), teintes (89 % disque ProxSite1 warn), VMs
  6/7·0/1·0/1, clic → `/e/proxmox/n/proxmox` ; 0 erreur console. typecheck + tests
  (shared 303, server 217) + vite build OK.

### 11.8. Évolution v4 (en place) — Capacity planning par élément (page cluster) + réemploi dans le détail VM
Le graphe de capacité de la page cluster traçait **CPU + RAM + disque ensemble** (3 lignes
historiques + 3 projections + 3 badges) — illisible en production. Ajout de **3 graphiques
par élément** (un par métrique), **100 % frontend** (zéro nouvelle API — `CapacityResponse`
déjà chargée par `loadHeavy`), implémentés **en place dans `hypervision_v4`** (dérogation à
la règle `_vN`).

- **`CapacityChartBody`** (`components/capacity-chart.tsx`) reçoit une prop
  **`metric?: CapacityMetric`** :
  - **absente** → les 3 combinées (historique + projection, légende, 3 badges) —
    comportement **inchangé** (le widget `capacity` du layout par défaut reste tel quel) ;
  - **présente** → **UNE seule métrique** : 1 série historique + 1 projection en pointillés,
    1 couleur (`COLORS[metric]`), **pas de légende** (`grid.top` réduit 32→12), **1 seul
    badge** (« à 90 % dans ~N j » / « tendance stable ») + pente.
  - **Garde-fous de projection (GitHub #43, 2026-12-11)** : le badge affiche aussi
    **« projection non fiable »** (`capacity.unreliable` + hint `capacity.unreliableHint`)
    quand `!fc.reliable` — `buildForecast` (shared) ne renvoie ETA + projection que si
    R² ≥ 0.5 (`FORECAST_MIN_R2`) **et** pente ≥ 1 %/jour **relative** à la valeur courante
    (`FORECAST_MIN_SLOPE_RATIO` × max(last,1)) ; sinon `reliable: false` + daysTo80/90 null
    + projection vide (fonction pure `forecastReliable`, testable). Garde-fou **global**
    (calcul poller/serveur) → legacy v1–v3 en bénéficient (badge « stable » au lieu d'un
    faux ETA) sans changement de code ; `buildDatastoreForecast` (storage) couvert aussi.
- **3 nouveaux widgets** au catalogue `endpoint.tsx` : `capacity-cpu` / `capacity-ram` /
  `capacity-disk` (w4 h3, minW 3, minH 2) — **pas dans `DEFAULT_LAYOUT`** (même pattern que
  `metrics-cpu`/`metrics-ram`/`metrics-net` §11.5) : nouvel user → **bibliothèque** ; user
  existant → ajoutés **en bas par le merge** `mergePageConfig`.
- **Réemploi cross-plugin dans le détail VM** (skill `vm-inventory`) : le corps est importé
  **statiquement** depuis `vm-view_v4/components/vm-detail.tsx`
  (`import { CapacityChartBody } from '../../hypervision_v4/components/capacity-chart'`) —
  même pattern que l'import inverse existant (`node.tsx` → `node-monitor.tsx`), **pas de
  cycle de modules** (modules distincts), bundlé au build → fonctionne quel que soit l'ordre
  de chargement des plugins. Voir skill `vm-inventory` § (détail VM — Capacité du cluster).
- **i18n** : `capacity.titleCpu` / `capacity.titleRam` / `capacity.titleDisk` (fr/en).
- **Validation livrée** : Playwright — page cluster : 3 widgets dans la grille (ajoutés en bas
  par le merge, user existant), chacun **1 série + 1 projection + 1 badge** (CPU « à 90 % dans
  ~49 j » pente +1.38 %/j, RAM « tendance stable » pente −0.59 %/j, Disque « à 90 % dans
  ~280 j » pente +0.21 %/j), widget combiné inchangé ; détail VM (LXC #103) : section
  « Capacité du cluster » dans l'onglet Résumé avec les 3 graphiques (données du cluster) ;
  0 erreur console. typecheck + tests (shared 303, server 217) + vite build OK.

### 11.9. Évolution v4 (en place) — Badge quorum cluster (issue #3 / P1)
Le quorum du cluster est désormais **collecté** (entrée cluster de `/cluster/status` via
`getNodes()` → `PveClusterStatus { nodes, quorum, quorumState }`) et **affiché** :

- **Champ snapshot** : `DashboardSnapshot.cluster` += `quorum: number | null` +
  `quorumState: 'ok' | 'lost' | null` (null = inconnu). **PVE 9 expose `quorate` (1/0) — c'est
  la vérité, lue en priorité** (spec officielle `PVE/API2/Cluster.pm` : `quorate` = « majority
  of nodes online to make decisions », `nodes` = « count, including offline nodes » ; pas de
  champ `quorum`/`quorum_state` en 9). Fallback : `quorum_state` ('ok'/'lost') sinon dérivé
  `en ligne < quorum → lost` (fonction pure `deriveQuorumState` dans shared, testée). Le mock
  force `quorumState: 'lost'` en scénario `critical`.
  - **Note Qdevice** : un cluster 2 nœuds + **Qdevice** a 3 votes (quorum=2). 1 nœud down seul
    **ne perd pas** le quorum (le Qdevice le maintient : 1 nœud + 1 Qdevice = 2 ≥ 2) ; il faut
    nœud down **+** Qdevice down (ou les 2 nœuds down). L'app lit `quorate` → comportement
    correct dans les deux cas. Le badge « Quorum X/Y » affiche le **nombre de nœuds** (pas les
    votes — l'API n'expose pas les votes), l'état ok/lost vient de `quorate`.
- **Badge page cluster** (`pages/endpoint.tsx`, en-tête à côté du `h1`) : `Badge tone="crit"`
  « Quorum perdu » si `lost`, `Badge tone="ok"` « Quorum {{online}}/{{total}} » si `ok`,
  rien si inconnu (null). **+ badge failover** `Badge tone="warn"` « API via {{host}} (nœud
  endpoint injoignable) » si `EndpointSnapshot.apiVia` est définie (voir skill `api` §failover).
- **Carte endpoint vue d'ensemble** (`pages/overview.tsx`, `EndpointHealthBody`) : suffixe
  rouge « · Quorum perdu » dans la ligne `x/y nœuds · …` si `lost` (compact, pas de badge).
- **Health Score** : pénalité **−25** (`health.penalty.quorumLost`, params online/total) si
  `quorumState === 'lost'` — même poids qu'un nœud down (guests actifs mais cluster en
  lecture seule). `computeHealthScore` reçoit un 4ᵉ param optionnel
  `cluster?: { quorum, quorumState }` (rétro-compatible). La health-gauge rend les pénalités
  génériquement → rien à changer côté jauge.
- **Alerte dashboard** : `buildAlerts` (poller) += alerte `crit` `alerts.quorumLost` si lost.
- **i18n** : `cluster.quorumOk` / `cluster.quorumLost` + `health.penalty.quorumLost` +
  `alerts.quorumLost` (fr/en).
- **Règle d'alarme** : voir skill `centreon-nsca` (métrique `cluster_quorum` + cible
  `kind: 'cluster'`).
- **Validation** : tests shared (quorum.test.ts 3, health 2, centreon-nsca 2) + tests server
  (helpers failover `clusterAltUrls`/`promoteUrl` dans prox4u-client.test.ts) + typecheck
  shared/server/web + vite build.
- **E2E validé** (2026-11-20, lab nested — cluster 2 nœuds ProxSite1/ProxSite2 + Qdevice sur la
  VM NFS 192.168.1.190) :
  - **Perte + failover** : nœud endpoint (.202) arrêté + Qdevice (NFS) déconnecté → `quorate=0`
    → `quorumState=lost`, health **30 critical** (nodeDown −25 + quorumLost −25 + praCrit −20),
    alerte crit, **badge rouge « Quorum perdu »** + **badge failover « API via 192.168.1.201:8006
    (nœud endpoint injoignable) »** (l'app a basculé sur l'autre nœud) — screenshot
    `docs/screenshots/quorum-lost-failover.png`.
  - **Récupération** : nœud relancé + NFS reconnectée → `quorate=1` → `state=ok`, badge vert
    « Quorum 2/2 », `apiVia` disparu (retour auto sur l'endpoint configuré).

### 11.10. Surveillance du Qdevice (état réel corosync, P1)

L'API PVE n'expose **que** `quorate` + `nodes` (vérifié dans le code source PVE :
`PVE/API2/Cluster.pm`, grep des 25 modules API2) — l'état du Qdevice (en ligne / hors ligne)
et le détail des votes n'existent qu'au niveau **corosync** (`pvecm status`). Deux sources,
en cascade :

- **Source 1 — corosync (réelle, prioritaire)** : script Telegraf `exec`
  `prox4u-telegraf-quorum.sh` (installé par `deploiement/60-telegraf-nodes.sh`, section 5e)
  parse `pvecm status` → table `quorum_detail` (base `raw`) :
  `expected_votes`, `total_votes`, `quorum_threshold`, `quorate`, `has_qdevice` (0/1),
  `qdevice_online` (0/1). Le membre Qdevice est matché par son **nodeid `0x00000000`**
  (constante corosync) — PAS par le nom « Qdevice » en dernier champ : quand le Qdevice est
  hors ligne, la ligne porte un suffixe (`0x00000000  0  Qdevice (votes 1)`) et le dernier
  champ n'est plus « Qdevice ». `qdevice_online` = votes (colonne 2) > 0 ; `has_qdevice` =
  Flags contient « Qdevice » OU ligne nodeid `0x00000000` présente. Silencieux si `pvecm`
  absent (nœud hors cluster).
- **Source 2 — déduction API (repli)** : `deriveQdeviceState(nodesTotal, nodesOnline,
  quorumState)` (shared, pure) — seuil sans Qdevice `floor(N/2)+1` ; nœuds insuffisants +
  quorate → `up`, sinon `down` ; nœuds suffisants → `unknown`.

**Chaîne** : poller `readQuorumDetail()` (querySql InfluxDB `raw`, **cache 30 s**/endpoint,
fenêtre 10 min, filtré par nœuds de l'endpoint, `ORDER BY time DESC LIMIT 1`) → si données
`qdeviceStateFromCorosync(hasQdevice, qdeviceOnline)` (`up`/`down`/`absent`), sinon repli
`deriveQdeviceState`. Résultat dans `DashboardSnapshot.cluster` :
- `qdevice: 'up' | 'down' | 'absent' | 'unknown'`
- `quorumDetail: QuorumDetail | null` (expectedVotes, totalVotes, quorumThreshold, quorate,
  hasQdevice, qdeviceOnline) — null si agent non déployé.

**UI** (page cluster `endpoint.tsx`) : badge 🟢 `cluster.qdeviceUp` « Qdevice en ligne » si
`up`, badge 🔴 `cluster.qdeviceDown` « Qdevice hors ligne » si `down` ; `absent`/`unknown`
masqués (rien à surveiller / indéterminé).

**Alerte** : `buildAlerts` += `qdevice-down` **warn** `alerts.qdeviceDown` si `qdevice ===
'down'` (le quorum n'est plus protégé si un nœud tombe — pas d'incident immédiat tant que le
quorum tient).

**Health Score** : pénalité **−10** si `qdevice === 'down'` (`health.penalty.qdeviceDown`) —
même poids que `praWarn` (risque, pas incident). Cumulable avec `quorumLost` (−25) si le
quorum est aussi perdu. `up`/`absent`/`unknown` → aucune pénalité.

**Centreon NSCA** : métrique `cluster_qdevice` (cible `kind: 'cluster'`) — Qdevice
up/absent=1, down=0, unknown=null ; service auto-nommé `Prox4u-Alarm-CLUSTER-QDEVICE`.
cf. skill `centreon-nsca`.

**i18n** : `cluster.qdeviceUp` / `cluster.qdeviceDown` + `alerts.qdeviceDown` +
`health.penalty.qdeviceDown` + `alarm.metric.cluster_qdevice` (fr/en).

**Tests** : shared quorum.test.ts 15 (3 deriveQuorumState + 9 deriveQdeviceState + 3
qdeviceStateFromCorosync) + health.test.ts 3 (pénalité qdevice down / up-absent-unknown /
cumul quorumLost) + centreon-nsca.test.ts 2 (defaultServiceName + METRIC_IDS cluster_qdevice).
**E2E validé avec données réelles** (2026-11-20, lab nested) : `systemctl stop corosync-qnetd`
sur la VM Qdevice → `qdevice_online=0` → badge 🔴 + alerte warn + **Health Score −10**
(quorum maintenu par les 2 nœuds, `quorumState=ok`) ; `systemctl start corosync-qnetd` →
`qdevice_online=1, total_votes=3` → badge 🟢, alerte disparue, score restauré. Screenshot
`docs/screenshots/qdevice-online-badge.png`.

**Déployé** (2026-11-20) sur les nœuds ProxSite1/ProxSite2 (re-run
`deploiement/60-telegraf-nodes.sh` sur un nœud = idempotent, ajoute le script + la section
`[[inputs.exec]]`). Le Qdevice (VM NFS) n'a PAS besoin de Telegraf — l'état du Qdevice se lit
depuis n'importe quel nœud du cluster (`pvecm status`).

### 11.11. Évolution v4 (en place) — Score de configuration (audit, P3) : colonne overview + widget endpoint

> **2026-11-20** — P3 (issue #6) : un **2ᵉ score de configuration** (complément du health score
> ressources). Le moteur d'audit vit dans `shared/audit.ts` et est **calculé par le poller** à
> chaque tick → posé dans le **snapshot WS** (`snapshot.audit`) — hypervision_v4 le lit **en
> direct, zéro API**. Détail complet du module : **skill `audit`**. Implémenté **en place dans
> `hypervision_v4`** (dérogation à la règle `_vN`).

- **Vue d'ensemble** (`pages/overview.tsx`) : **colonne « Audit »** dans le tableau endpoints —
  `auditScoreCell` (score coloré ≥80 ok / 50–79 warn / <50 crit, `—` si null) + `auditScoreTone`.
  Lit `ep.snapshot.audit.score`. (Le widget `table` est étroit w7 → la colonne est en fin de
  tableau, défilement horizontal — comportement existant du tableau 13 colonnes.)
- **Détail endpoint** (`pages/endpoint.tsx`) : **widget « Score de configuration »** —
  `components/audit-gauge.tsx` (`AuditGaugeBody` : jauge ECharts + liste des constats, **miroir
  de `HealthGaugeBody`**) + slot `extra` = badge état (Conforme/À améliorer/À revoir). Ajouté au
  **catalogue** (→ 21 widgets) + à **`ENDPOINT_DEFAULT_LAYOUT`** (y19, sous la surallocation) —
  **pas** dans `DEFAULT_LAYOUT` (store/layout.ts) pour éviter un **slot vide** sur les pages
  legacy v1/v2/v3 qui l'utilisent en fallback.
- **i18n** : `audit.scoreCol` (en-tête colonne) + `audit.*` (skill `audit` §9).

**Vérifications** : typecheck + build OK ; **shared 366** (dont 35 audit) + **server 240** verts ;
Playwright — colonne « Audit » dans le tableau overview (`hasAudit: true`) + widget audit dans le
détail endpoint (jauge 87 + badge Conforme + constats) ; constats cliquables (clic VM →
`/vms?tree=…&vm=…`).

### 11.12. Évolution v4 (en place) — PRA global cross-endpoints (niveau 3, widget `pra-global`)

> **2026-11-20** — PRA **multi-sites niveau 3** : le PRA par endpoint (bascule N-1 intra-cluster)
> est complété par un **PRA global** — si un **bâtiment (site)** tombe, les **autres sites de TOUS
> les clusters** (tous les endpoints) peuvent absorber. Complément, pas remplacement : le PRA par
> endpoint (détail cluster, §4) reste inchangé. Implémenté **en place dans `hypervision_v4`**
> (dérogation à la règle `_vN`).

**Sémantique** (validée utilisateur) :
- **PRA seulement si nœuds répartis** : « les clusters mono-nœud ou sur le même site, non pas de
  PRA. Seule les clusters avec des nœuds répartis sont dans le PRA » → condition **≥ 2 sites avec
  ≥ 1 nœud présent**, sinon `na` (non applicable).
- **Stockage ISO** : « le stockage pour le PRA doit être iso d'un site à l'autre » → **prérequis
  documenté** (affiché dans le hint du widget), **pas de flag de config**.

**Calcul côté serveur** (`core/poller.ts`) :
- `computeGlobalPra()` appelé à chaque `tick()` — agrège les nœuds/VMs de **tous** les endpoints
  (`lastNodes`/`lastVms` conservés par le tick), construit une topologie de sites
  **cross-endpoints** et appelle `computePra` (shared) avec les sites préfixés par endpoint.
- Résultat poussé via WS dans **`MultiDashboardSnapshot.globalPra`** (champ **requis**
  `PraReport | null` — null = aucun endpoint avec snapshot).
- **Noms préfixés par endpoint** : les **ids de sites** sont préfixés (`clusterproxmox/ProxSite1`)
  pour désambiguïser les bâtiments homonymes entre clusters ; les **noms de bâtiments** restent
  intacts (affichés tels quels).

**`computePra`** (`shared/pra.ts`) :
- `multiSite` = **≥ 2 sites avec nœuds présents** (condition de PRA, sinon `na`).
- `unmappedNodes: string[]` — nœuds sans site mappable (orphelins), calculé et exposé.
- `SitePra.nodes: string[]` — mapping visible (les nœuds de chaque site).

**Widget `pra-global`** (vue d'ensemble `pages/overview.tsx`) :
- Entrée au **catalogue** (w12 h4, minW 6, minH 3) après `temp-nodes` ; **dans
  `overviewDefaultLayout`** (rangée pleine largeur `PRA_ROW_Y`, `epY` décalé) — cf. piège
  §10/§11.3 (un widget absent du default layout serait invisible pour un nouvel user).
- Rendu : **`PraPanelBody`** (composant partagé `components/pra-panel.tsx`, **enrichi**) —
  badge sévérité globale + hint (prérequis stockage ISO) + une ligne par site (nom bâtiment +
  **badge endpoint** + % de capacité libre utilisée + **ligne nœuds** `SitePra.nodes` + VMs à
  basculer / capacité libre des autres sites) + section **VMs concernées** + encart **orphelins**
  (`unmappedNodes`, masqué si vide).
- **Réemploi** : le même `PraPanelBody` sert le **PRA par endpoint** (détail cluster, §4) — la
  différence est dans les données (global = cross-endpoints préfixés ; endpoint = intra-cluster
  sans préfixe).

**i18n** : `pra.globalTitle` / `pra.globalHint` / `pra.nodes` / `pra.unmapped` (fr/en).

**Tests** : shared `pra.test.ts` +4 (multiSite, unmappedNodes, SitePra.nodes) + server
`poller.test.ts` +3 (`computeGlobalPra` : null sans snapshot, cross-endpoints, préfixe endpoint).
**shared 393** + **server 255** verts, web typecheck OK.

**E2E validé** (2026-11-20, lab) :
- **API** `/api/dashboard` → `globalPra` : `globalSeverity: crit`, `unmappedNodes: []`, sites
  `proxmox/site-principal` **700 % crit** (49c/120G, cap 7c/34G), `clusterproxmox/proxsite1`
  **75 % warn** (3c/2G, cap 4c/22G), `clusterproxmox/proxsite2` **66,7 % ok** (2c/2G, cap 3c/22G).
- **UI** (vue d'ensemble v4, widget `pra-global`) : badge « Bascule à risque » (crit) + 3 lignes
  sites (700 %/75 %/67 %) + **badge endpoint** (proxmox / clusterproxmox) + **ligne nœuds**
  (`proxmox/proxmox`, `clusterproxmox/ProxSite1`, `clusterproxmox/ProxSite2`) + VMs concernées
  (AMD-IA, ProxSite1, ProxSite2, ia-u24-01, Centreon) + encart orphelins masqué (vide).
- **PRA par endpoint inchangé** : proxmox (1 site) → `na` « Bascule N-1 non applicable » ;
  clusterproxmox (2 sites) → 75 %/67 % (capacité libre **intra-cluster** 17.1G, ≠ global 22.4G).

> **Note visibilité** : le widget est une fonctionnalité **v4** — visible uniquement si l'utilisateur
> a sélectionné `hypervision_v4` dans « Mon profil → Modules » (le module est globalement activé,
> mais la sélection par user contrôle la visibilité — cf. skill `general` §auth). Un user sur v2/v3
> ne le voit pas (il voit la 1ʳᵉ version visible de la famille).

### 11.13. Évolution v4 (en place) — Widget « InfluxDB 3 Core » (santé de la base de métriques)

> **2026-11-23** — Widget `influxdb` sur la vue d'ensemble v4 : **santé live de la base
> InfluxDB 3 Core** (file d'écriture, abandons, headroom fichiers) + mini-graphe 24 h.
> Détail complet : **skill `api` § /api/influxdb** + RFC `docs/plan-module-influxdb.md`.
> Page dédiée `/influxdb` (plugin `influxdb`) : KPIs, 4 graphiques 24h/7j/30j, bases,
> archivage, 7 actions (réservées groupes `INFLUX_ACTION_GROUPS`).

**Données** :
- **Live** : `multi.influx: InfluxStatus | null` dans le snapshot WS (zéro API) — calculée par le
  poller (`computeInfluxStatus()`) : compteurs d'écriture (file/enqueued/flushed/dropped) +
  headroom fichiers (`fileEstimate`) + ping 60 s **fire-and-forget** (ne bloque jamais le tick).
  `null` si InfluxDB désactivé/mock → widget affiche « InfluxDB désactivé ».
- **Mini-graphe 24 h** : `GET /api/influxdb/history?range=24h` (cache serveur 5 min, refresh
  client 5 min — `useInfluxHistory24h()`). 2 séries : `queueDepth` + `dropped` (cumul).
  Source : self-telemetry `influxdb_self` (base raw, 1 ligne/tick poller).

**Définition du widget** (`overview.tsx`) :
- Catalogue : `id: 'influxdb'`, `default: { w: 6, h: 4 }`, `minW: 4`, `minH: 3`,
  badge `extra` = ping (🟢 ok / 🔴 ko / `…` si `null`).
- **Layout par défaut** : **ligne pleine largeur** `w: 12, h: 4` à `y = PRA_ROW_Y + PRA_ROW_H`
  (constantes `INFLUX_ROW_Y` / `INFLUX_ROW_H`, après `pra-global`) — les widgets endpoints
  (`epY`) sont décalés en conséquence.
- Rendu : `InfluxDbBody` (`components/influxdb-card.tsx`) — 3 KPIs (File / Abandonnées
  (cumul) en warn si > 0 / Headroom badge ok-warn-crit) + ECharts 24 h + lien → `/influxdb`.

**i18n** : 60 clés `influxdb.*` (fr/en) — `influxdb.title`, `influxdb.kpi.*`, `influxdb.charts.*`,
`influxdb.headroom.*`, etc.

**E2E validé** (2026-11-23, lab, compte test-admin) : badge 🟢 + KPIs live (file 21, abandonnées 0,
headroom OK) + mini-graphe 24 h (courbe visible) + clic → `/influxdb`. Après « Réinitialiser la
disposition », le widget apparaît à sa position par défaut (après PRA global) — validé screenshot.

> **Note visibilité** : fonctionnalité **v4** (comme §11.12). Piège rencontré : un module
> `globallyEnabled` n'est **pas** auto-sélectionné dans les préférences d'un user existant
> (visible = autorisés ∩ préférences, `ModuleRoute` → `visibleModuleIds`) → `/influxdb` redirige
> vers `/profile` tant que le module n'est pas coché dans « Mon profil → Modules ».

---

## 12. `hypervision_v5` (v0.5.0) — OVW-A (bugs) + OVW-G (réglages par carte) + catalogue unique

> **Livré 2026-12-17** (socle S6, plan `15-socle-s6-hypervision-v5-detail.md` — commits
> `b2b2317` → docs ; **hotfix 2026-12-18** — §12.5 : sélecteur cluster d'en-tête rétabli +
> **clés user-config PROPREMENT v5** `overviewV5`/`endpointViewV5`/`nodePageV5`). Copie
> intégrale de la v4 (`plugins/hypervision_v5/`, manifest `hypervision_v5`/0.5.0) —
> **tous les correctifs vivent ici, la v4 reste GELÉE** en rollback (`?v=hypervision_v4` ;
> un retour à v4 rouvre les bugs A1–A3). v5 = version **canonique** (tri `_vN`) ;
> sélection manuelle requise dans Mon profil → Modules (comportement établi pour toute
> nouvelle version).

### 12.1. OVW-A — 3 bugs corrigés (v5 only)

- **A1** `riskCell()` (fonction appelant `useTranslation()` **par ligne** du tableau
  endpoints → nombre de hooks variable) → composant **`<RiskCell r={…}/>`** —
  « Rendered more/fewer hooks » éliminé (console 0 erreur/0 warning en E2E).
- **A2** agrégation des KPIs extraite en fonction **pure shared**
  `aggregateKpis(eps, opts?)` (`packages/shared/src/overview-kpis.ts`, 6 tests) →
  `{ kpis, staleEndpoints }`. Les snapshots datés (endpoint `ok === false` OU plus périmé
  que `maxSnapshotAgeMs` — option V2 opt-in, défaut `Infinity`) sont TOUJOURS agrégés
  (pas de chiffres changés en silence) mais **listés** → composant `<StaleBanner/>`
  (« N cluster(s) en erreur ou aux données périmées — données du HH:MM » + détail par nom,
  clés i18n `overview.staleBanner`/`overview.staleDetail`). Source de l'âge :
  `DashboardSnapshot.generatedAt` (existent déjà — zéro changement poller).
- **A3** matrice nœuds (`node-matrix-card.tsx`) : `firstOfCluster` comparait `ep.name`
  → deux clusters homonymes fusionnaient ; maintenant comparé par **`ep.id`**.

### 12.2. OVW-G — réglages par carte persistés (`PageConfig.settings`, schéma 2)

- **Shared user-config (schéma 2)** : `PageConfig.settings?:
  Record<widgetId, Record<clé, string|number|boolean>>` — bornes
  `MAX_SETTINGS_KEYS_PER_WIDGET = 32` / `MAX_SETTING_VALUE_LEN = 128` (strings clampées,
  nombres finis, booléens) ; `parseWidgetSettings` **tolérant par clé** (jamais null sur
  une seule clé mauvaise). `USER_CONFIG_SCHEMA_VERSION = 2` avec **migration tolérante
  1→2** : `parseUserConfig` accepte 1 ET 2 (dispositions existantes jamais perdues) et
  écrit TOUJOURS 2 — le prochain PUT migre le fichier. `mergePageConfig` : settings des
  ids survivants (layout ∪ bibliothèque) conservés (**G.1** : un widget retiré revient
  tel qu'il était), orphelins écartés ; cas « **settings-seule** » (layout+bibliothèque
  vides — premier réglage avant personnalisation) → layout par défaut design (jamais de
  pile verticale). `removeWidget`/`addWidget` propagent `settings`.
- **`WidgetDef.family?` / `defaultInLibrary?`** (optionnels — D6 add-only) : `family`
  alimente le regroupement de bibliothèque ; `defaultInLibrary: true` → le def va en
  **bibliothèque** (merge + config absente) au lieu du bas de grille.
- **`useWidgetSetting(page, widgetId, key, défaut)`**
  (`packages/web/src/core/widgets/use-widget-setting.ts`) → `[valeur, setter]` — lit/écrit
  via le store user-config (PUT débridé 800 ms) ; typé pour les pages **à scope unique**
  (`'overview'` pour v2/v3/v4, **`'overviewV5'`** pour v5 — hotfix 2026-12-18) —
  surcharge avec `scope` si besoin futur ; type inattendu (corruption /
  schéma futur) → défaut. **Piège corrigé le 2026-12-18** : le setter construisait sa
  base depuis le `stored` **capturé en closure** → plusieurs écritures dans le même tick
  s'écrasaient mutuellement (seule la dernière survivait) ; il lit désormais l'état
  COURANT du store (`useUserConfig.getState()` — `set` zustand synchrone). Règle :
  **tout setter persisté qui peut écrire plusieurs fois par tick relit le store**.
- **v5 overview** : les 3 graphiques ressource ont **chacun leur** sélecteur de
  **cluster** + **timeframe** persistés (clés `endpoint`/`timeframe` de
  `res-cpu`/`res-ram`/`res-storage` — indépendants, réglage fin) ; **en plus**, le
  sélecteur cluster **partagé de l'en-tête a été rétabli le 2026-12-18** (parité v4 —
  §12.5) : il pilote les 3 graphiques **à la fois** (écrit le réglage `endpoint` des
  3 cartes), valeur **dérivée** (pas de persistance propre) ; si les 3 divergent →
  option « Personnalisé par graphique » désactivée (i18n `overview.clusterCustom`).
  Timeframe validé contre `TIME_RANGES` (donnée corrompue → `week`). `ep-<id>` au-delà
  de **6 clusters** (`MAX_GRID_CLUSTERS`) → `defaultInLibrary` (G.3 — la carte de
  chaleur C3 les remplacera plus tard).
- **Bibliothèque groupée par famille** (`core/widgets/widget-library.tsx`, partagé) :
  en-têtes de section, ordre `ressources → kpis → noeuds → pra → securite → modules →
  endpoints → autres` (i18n `widgets.family.*`) ; **visuel uniquement** — liste plate si
  < 2 familles (v4/vm-view/storage inchangés visuellement).

### 12.3. Catalogue unique (`core/widgets/catalog.ts`)

`OVERVIEW_WIDGET_SPECS` (18 specs statiques : id, `titleKey`/`subtitleKey` i18n, famille,
taille défaut, minW/minH) + `overviewDynamicSpecs(eps)` (`ep-<id>`, titre = nom de
l'endpoint) + `overviewSpecs(eps)` (ordre historique : `ep-<id>` après `influxdb`).
Module **pur** (testé — `catalog.test.ts`, 7 tests, premier test du package web : vitest
ajouté au web). La page v5 construit ses `CoreWidgetDef` **depuis les specs** (rendus /
closures restent dans la page, indexés par id — une spec sans rendu est ignorée).
**Toute nouvelle carte** (OVW-B backup…) ajoute sa spec ici + son rendu dans la page.

### 12.4. Validation livrée (E2E 2026-12-17, compte test-admin, données réelles)

v4/v5 identiques (20 headings) · réglage cluster+timeframe → fichier `settings` →
reload + **relogin réel** → conservés · retirer → ré-ajouter → settings appliqués (G.1) ·
bibliothèque v5 groupée (7 familles) / v4 plate · Reset → défauts · migration schéma 1→2
sur disque (`data/user-configs/<id>.json`) avec `endpointView` préservé · console 0/0.
Tests : 969 shared + 943 serveur + 7 web verts, typecheck = baseline, build web OK.

### 12.5. Hotfix 2026-12-18 — sélecteur cluster d'en-tête + configs user par version

**Signalé par l'utilisateur** : le sélecteur de cluster avait disparu de la vue
d'ensemble v5 (les 3 graphiques res avaient été passés en bibliothèque dans sa
config pendant les tests v5 du 17/12 — retrait **manuel**, aucune raison
documentée dans les plans) ; et les changements v5 partageaient la **même clé
user-config** que v2/v3/v4 (gelées) — « interd » selon la règle de versionnement.

- **Sélecteur d'en-tête rétabli** (parité v4, `#overview-cluster-select`) : pilote
  les 3 graphiques res **à la fois** (écrit le réglage `endpoint` de `res-cpu` /
  `res-ram` / `res-storage` via `useWidgetSetting('overviewV5', …)`) ; valeur
  **dérivée** des 3 settings (aucune persistance propre) ; divergence → option
  `__custom__` « Personnalisé par graphique » **désactivée** (ré-sync au choix
  d'une valeur). Les sélecteurs **par carte** (S6.3) restent pour le réglage fin
  indépendant. Pensé pour ne pas entrer en conflit avec le futur filtre global
  **C1** (plan 02 — ce sélecteur sera alors remplacé).
- **Clés user-config PROPREMENT v5** (plan 02 G.4 « option b », décision
  2026-12-18) : `overviewV5` / `endpointViewV5` / `nodePageV5` (add-only au type
  `UserConfigPage`, schéma 2 inchangé) — v5 lit/écrit SES clés, v2/v3/v4 lisent
  toujours `overview`/`endpointView`/`nodePage`. **Seed unique** au premier accès
  v5 : `useLegacyConfigSeed` (`core/widgets/use-legacy-config-seed.ts`) copie la
  clé legacy vers la clé propre (marqueur `localStorage` `prox4u.seed.*` par
  page/scope → un « Réinitialiser la disposition » v5 ne re-seed PAS ; écriture
  seulement si clé propre absente + legacy présente ; attend `status='ready'` ;
  copie défensive). Détail partagé : skill `general` §12.
- **Bug `useWidgetSetting` corrigé** (latent depuis S6.3) : le setter écrivait
  depuis le `stored` **capturé** → 3 écritures dans le même tick (le sélecteur
  d'en-tête) s'écrasaient mutuellement, seule la dernière survivait. Le setter
  lit désormais `useUserConfig.getState()` (état courant, `set` zustand
  synchrone). Révélé par l'E2E du hotfix.
- **Données** : config admin réparée à la main (les 3 graphiques ré-insérés en
  tête de grille — positions par défaut x 0/4/8 w4 h3, reste décalé de 3 rangées,
  bibliothèque vidée) pendant l'arrêt du serveur (**cache mémoire** du store →
  édition fichier impossible à chaud ; relance systemd `Restart=always` ~5 s).
  Backup avant édition : `/tmp/opencode/`.
- **E2E validé** (test-admin, Playwright) : sélecteur d'en-tête synchronise les
  3 cartes ; divergence → « Personnalisé par graphique » ; persistance reload ;
  serveur : seule `overviewV5` écrite (legacy intacte) ; seed overview +
  endpointView (scope/scope) ; reset → défauts sans re-seed ; **v4 inchangée**
  (lit la clé legacy, en-tête intact). Config test-admin remise à zéro après.
  Tests : 990 shared (+2 round-trip/isolation clés v5, +2 parse) + 23 web +
  1047 serveur ; typecheck sans erreur nouvelle.
- **Complément UX sidebar — `ProxmoxNavTree` visible sans clic** (même jour,
  commit `736d53e`, demandé par l'utilisateur : « il n'y a plus de menu » —
  l'arbre était replié par défaut ET le chevron ▶ **illisible** dans la colonne
  w-60) : (1) `navTreeExpanded` (`store/layout.ts`) **déplié par défaut** +
  migration (marqueur `navTreeExpandedV2` dans le persist : états antérieurs
  sans marqueur forcés dépliés UNE fois, puis le choix « replier » est respecté) ;
  (2) **clic sur toute la ligne** de l'entrée à `submenu` (`PluginMenu.tsx`) :
  déjà sur la page → `toggleNavTree` (pas de re-navigation, `preventDefault`) ;
  depuis une autre page → navigue + `setNavTreeExpanded(true)` (clusters visibles
  à l'arrivée) ; le **chevron est conservé** (indicateur + cible dédiée,
  accessible clavier) ; (3) colonne sidebar **w-60 → w-68** (272 px — Tailwind v4
  espacement dynamique, pas de config) + chevron `shrink-0` icône 18 px ;
  (4) **barre de défilement fine** `.nav-scroll` (6 px + `scrollbar-gutter:
  stable`, `index.css`) — plus de rognure ni de décalage quand l'arbre s'allonge.
  E2E Playwright : déplié sans clic (état vierge), migration ancien état injecté,
  clic-ligne bascule ×2, depuis /storage → navigue + déplie, chevron seul.

### 12.6. Plan 21 — périmètre global, PRA par cluster, carte physique (2026-12-19)

Suite du chantier C du plan 02 (OVW-C), révisé par décisions utilisateur
2026-12-18/19 ; principe transverse **add-only** (rien n'est supprimé :
sélecteur d'en-tête et `globalPra` conservés). Plan :
`21-ovw-c-scope-pra-carte.md`.
- **21.1 shared+server** : `OverviewScope` (facettes clusters/sites/env — la facet
  TAG est hors périmètre : tags = niveau VM, décision D2) + `resolveScopeEndpoints`
  (jamais inventer : `unresolved`, facet site exige une topologie déclarée) ;
  `parse/serializeScopeParam` (`?scope=ep:|site:|env:`, tolérant) ;
  `topologySituation` (site→bâtiment→salle, santé ok/warn/crit, bucket non-mappés) ;
  `sharedBackupRisk` (parts déclarées bornées [0,100], répartition égale sinon) +
  `sharedSitesByTopology` (risque corrélé). clusters.json add-only `env` +
  `pbs.serves`/`shares` (validation ids) ; poller pousse `endpointMeta` +
  `backupResources` (config statique, chaque tick). Note modèle : l'absorption
  PRA CPU/RAM reste intra-cluster (disque exclu — un PBS n'ajoute pas de CPU/RAM).
- **21.2 web** : `ScopeBar` (clusters multi `<details>` + site + env + reset +
  avertissement ids inconnus) ; règle **URL > mémorisé > tous** ; persistance
  add-only `PageConfig.scope` (survit à merge/remove/add/useWidgetSetting) ;
  propagation à TOUS les widgets (KPIs, matrice, alertes, table, CVE, `ep-<id>`
  hors périmètre → bibliothèque, sélecteurs par carte avec repli agrégé, widgets
  Telegraf scopés via `matchNodeRef`, tâches via `endpointId`).
- **21.3** : widget `pra-global` add-only — périmètre à 1 cluster → `snapshot.pra`
  du cluster (badge « PRA du cluster »), sinon `globalPra` « Parc entier ».
- **21.4** : carte `physical-map` (famille `noeuds`) — `PhysicalMapBody` sur
  `topologySituation(scopedEps, meta)`, groupes `<details>` par bâtiment, bucket
  non-mappés, clic → page nœud ; catalogue 18→19.
- **21.5** : widget `vms-by-tag` (famille bibliothèque `vms`) — facet tag au
  niveau VM : source = **inventaire** (`GET /api/proxmox-inventory`, hook 60 s)
  car `VmSummary` du snapshot WS ne porte PAS les tags ; compteurs total/en-cours
  + bucket « Sans tag » ; catalogue 19→20.
- **Recette** : shared 1016/1016, web 23/23, server 1050/1050 ; E2E Playwright
  complet ; docs DEPLOY §6.2 + notices FR/EN (sous-section 5).

### 12.7. Plan 22 — hiérarchie physique cluster → site → bâtiment → salle → nœud (2026-12-19)

Alignement de la carte des sites sur le modèle plan 21 + visualisation de la
hiérarchie physique sur l'overview **et** la page cluster. Add-only strict ;
v1–v4 gelées ; **trois rendus = un modèle pur shared unique**. Plan :
`22-sites-map-alignement-plan21.md`.
- **22.1 shared** (`b67bc0c`) : `buildSitesMapAligned(endpoints, meta, pra?)` dans
  `sites-map.ts` (`buildSitesMap` INCHANGÉ — garde v4) + types add-only
  `SitesMapRoom/Building/SiteAligned/ModelAligned`. Hiérarchie via `topologySituation`
  (réemploi testé) ; **absorption PRA croisée par ENSEMBLE DE NŒUDS** du bâtiment (le
  PRA groupe par site+bâtiment — `sitesFromTopology`) ; agrégat site = **pire bâtiment**
  (max absorption, sévérité la plus haute — conservateur) ; `sharedWith`/`sharedSites`
  via `sharedSitesByTopology` ; endpoint DOWN (`ok=false`) → crit ; **endpoint SANS
  topologie → blocs plats** depuis les sites PRA (repli sites.json — historique
  conservé, `buildings: []`) ; unmappedNodes préfixés `endpoint/nœud`. Piège : le JIT
  Tailwind ne génère PAS les classes dynamiques → maps statiques (`HEALTH_FILL`…).
- **22.2 web overview** (`acb6223`) : `SitesMapBody` v5 (copie PROPRE — la v4 a la
  sienne) consomme `buildSitesMapAligned` : **un bloc séparé par cluster** (nom + santé
  agrégée + badge « PRA du cluster » + clic → détail), site → bâtiment (`<details>`) →
  **box salle avec nœud(s) dedans** (tuiles → page nœud), badges PRA par niveau, risque
  corrélé D2 (badge « Partagé » + infobulle + ligne de synthèse), suit le **périmètre
  global** D1 (`scopedEps` + `endpointMeta` + `globalPra`) ; `sitesMapSummary` aligné.
- **22.3 web page cluster** (`9726439`) : widget `cluster-schema` (catalogue
  `endpointViewV5` + `ENDPOINT_DEFAULT_LAYOUT` y=22, comme audit/api-latency — pas de
  slot vide sur pages legacy) : `ClusterSchemaBody` = **diagramme SVG arborescent**
  (layout MAISON déterministe : colonnes = niveaux, feuilles empilées `ROW_H`, parents
  centrés, connecteurs Bézier ; `COL_W=150/BOX_W=132/BOX_H=26`) + métriques option 1 ;
  absorption depuis `snapshot.pra` (PRA du cluster) ; conteneur `overflow-auto` (le SVG
  752 px défile si viewport étroit).
- **22.4 web magasin** (`2b0e357`) : widget `topology-tree` (`defaultInLibrary: true` →
  MAGASIN) : `TopologyTreeBody` explorateur `<details>` + chevron `group-open:rotate-90`,
  **indentation renforcée** (imbrication `ml-3 border-l pl-3` = 24 px/niveau + guide
  vertical), métriques par niveau (comptes, PRA, **CPU/RAM nœuds** via snapshot, clé
  `endpointId/nœud`) ; catalogue overview **20→21** specs (`catalog.test.ts` gardé).
- **Recette** : shared 1027/1027, web 23/23, server 1050/1050 ; E2E labo (topologie
  déclarée 19/12) : hiérarchie complète sur les 3 rendus, 0 erreur console ; docs
  notices FR/EN §6 + STATUS + cette skill.
- **Correctifs affichage (retours utilisateur, `4793042` + `346d278`)** : (1) `physical-map`
  restructuré en arborescence **indentée** (site→bâtiment→salle, `ml-3 border-l pl-3`
  + guides, bâtiments empilés au lieu de `flex-wrap`) — les niveaux étaient alignés à
  gauche ; (2) connecteurs du SVG `cluster-schema` en `stroke-muted-foreground/40`
  (étaient `stroke-border` ≈ fond → **invisibles**) ; (3) **chevauchement nom/indicateur**
  dans les boîtes SVG (nom long + « PRA x % ») → troncature **adaptative** `fitLabel`
  (budget = largeur boîte − indicateur) + boîtes élargies, nom complet en `<title>`.
  Pièges généraux : une couleur de trait trop proche du fond ne se voit pas (vérifier
  `getComputedStyle().stroke` en E2E, pas la seule présence du `<path>`) ; une largeur
  de boîte fixe ne réserve PAS la place d'un texte aligné à droite → trancher le texte
  gauche selon la largeur estimée du texte droit.

### 12.8. Plan 23 — OVW-C C2 : matrice des nœuds en groupes repliables (2026-12-19)

Suite de la série OVW-C (C1 = §12.6 plan 21, hiérarchie = §12.7 plan 22). Enrichissement
**add-only** du widget existant `nodes-matrix` (v5) — v4 gelée (copie distincte intacte).

- **Shared `node-matrix.ts` (NEUF)** : `buildNodeMatrixModel(eps, opts?)` →
  `{ groups: NodeMatrixGroup[] }`. Groupes par **identifiant** d'endpoint (OVW-A3), ordre
  déterministe (nom de cluster) ; en-tête agrégé `onlineCount/totalCount`,
  `avgCpuPct`/`avgRamPct` (moyenne des nœuds **en ligne**, null sinon), `alertCount`
  (sévérité != ok OU hors ligne), `health` = pire sévérité ; **agrégats calculés AVANT
  filtres** (l'en-tête décrit le cluster, les lignes décrivent la vue filtrée) ; filtres
  `search` (sous-chaîne insensible à la casse) puis `alertsOnly`, groupe vidé **omis** ;
  tri **dans** les groupes (D1) : `node`/`state`/`cpu`/`ram`/`disk`/`vms`, valeurs null
  (hors ligne) **toujours en dernier sans inversion**, départage par nom = déterminisme.
  15 tests vitest (shared 1042/1042).
- **Web v5 `node-matrix-card.tsx`** : en-têtes de groupe repliables (`<tr>` colSpan +
  bouton `aria-expanded`, chevron + pastille santé + agrégats + badge alertes), état
  replié **persisté** en CSV d'ids (`useWidgetSetting('overviewV5','nodes-matrix',
  'collapsed','')` — limite 128 car. → au-delà, dégradation gracieuse : id tronqué ne
  correspond à aucun groupe → reste déplié) ; tri par colonne via `SortableHead`/
  `toggleSort` (S5) avec `INITIAL_DIR` par colonne (nom `asc`, usage/état `desc` =
  « problèmes d'abord »), état tri persisté (`sortKey`+`sortDir`, valeur inconnue → tri
  nominal) ; recherche **transitoire** (useState) ; filtre `alertsOnly` persisté
  (`aria-pressed`) ; colonne « Cluster » **conservée par ligne** (D3) ; tendances 7 j /
  teintes `usageSeverity` / badges HA+maintenance / clic → page nœud conservés.
- **Pièges / leçons** : (1) deux `useWidgetSetting` écrits dans le même tick
  CUMULENT (store synchrone) — mais un clic pendant l'hydratation de la page peut
  produire un état intermédiaire trompeur en E2E : attendre la stabilisation (WS + grid)
  avant de tester un tri ; (2) les classes Tailwind de santé restent des **maps
  statiques** (JIT) ; (3) un `td colSpan` avec bouton `flex w-full` + nom `flex-1
  truncate` : le contenu droite (comptes/moyennes/badge) se trouve hors champ quand la
  table est scrollée horizontalement — vérifier le DOM, pas seulement le screenshot.
- **Recette** : shared 1042/1042, web 23/23, server 1050/1050 ; E2E labo : agrégats
  d'en-tête, tri dans les groupes (ordre des lignes vérifié), recherche, filtre alertes
  + état no-match, persistance tri + repli après reload, 0 erreur console ; docs notices
  FR/EN §7 + STATUS + cette skill + MASTER.

### 12.9. Plan 24 — OVW-C C3 : carte de chaleur des nœuds `nodes-heatmap` (2026-12-19)

Widget **NOUVEAU add-only** de la vue d'ensemble v5 — décision utilisateur D2 : « on
garde l'ancien graphique et on crée un nouveau » (matrice + cartes `ep-<id>` + G3 intacts,
**aucun remplacement codé**).

- **Catalogue / layout** : spec `nodes-heatmap` (famille `noeuds`, 12×4 min 6×3) après
  `nodes-matrix` ; rangée `HEAT_ROW_Y` **dérivée** dans `overviewDefaultLayout` (chaîne de
  constantes Y — ne pas recopier les Y absolus) ; les layouts **sauvegardés** sont
  inchangés (le merge ajoute le widget en bas pour eux) ; catalogue.test : 21→22 specs.
- **Composant** `nodes-heatmap-card.tsx` : sections par cluster (pastille `HEALTH_DOT` +
  nom + n/total — réutilise `buildNodeMatrixModel(eps)` du plan 23, **zéro nouveau module
  shared**) ; tuiles fixes `w-[76px]` en `flex-wrap` + conteneur `overflow-y-auto`
  (lisible 100+) ; teinte = **pire sévérité tous facteurs** (D1) : hors ligne crit →
  maintenance warn + icône `Wrench` (D3) → sinon pire des `usageSeverity` CPU/RAM/disque ;
  métrique affichée au choix (CPU/RAM/Disque) **persistée** `useWidgetSetting('overviewV5',
  'nodes-heatmap', 'metric', 'cpu')` avec garde valeur inconnue → cpu ; survol = `title` +
  `aria-label` détaillés (état, maintenance, 3 % , VMs) ; clic = `Link` page nœud.
- **Helper pur** `heatmapTone(node, config)` exporté depuis le composant + 4 tests vitest
  (web 27/27) — importable dans un test node-environnement (le composant n'importe ni CSS
  ni DOM au top level).
- **Pièges / leçons** : (1) `overviewDefaultLayout` utilise une **chaîne de constantes Y
  dérivées** — insérer une rangée = étendre la chaîne, jamais recopier des Y figés ;
  (2) les sélecteurs `querySelectorAll` avec classes Tailwind contenant `.` (ex. `mb-1.5`)
  exigent l'échappement — préférer des sélecteurs structurels en E2E ; (3) réutiliser le
  modèle shared du plan voisin évite un second module à tester.
- **Recette** : shared 1042/1042, web 27/27, server 1050/1050 ; E2E labo : tuiles + liens,
  détail survol, sélecteur métrique (valeur qui suit), persistance après reload, sections
  par cluster, 0 erreur console ; docs notices FR/EN §8 + STATUS + cette skill + MASTER.

### 12.10. Plan 25 — OVW-C C4 : alertes groupées par cluster (2026-12-19)

Enrichissement **add-only** du widget existant `alerts` (v5) — v4 gelée (propre copie du
corps, intacte) ; corps local `OverviewAlertsBody` de overview.tsx supprimé (code mort),
remplacé par `components/alerts-groups-card.tsx`.

- **Shared `alert-groups.ts` (NEUF)** : `buildAlertGroups(eps, opts?)` → sections par
  identifiant (OVW-A3) avec `critCount/warnCount/totalCount` + `health` **avant filtre
  sévérité** (l'en-tête décrit le cluster — principe C2) ; **totaux modèle après filtre
  cluster, avant sévérité** (les compteurs du segment décrivent ce qu'il affiche) ; tri
  lignes crit>warn puis `id` localeCompare ; ordre sections = nom ; groupes vidés omis.
  8 tests vitest (shared 1050/1050).
- **Web** : sections repliables (bouton `aria-expanded` + pastille + badges compteurs),
  segment sévérité `Toutes/Crit/Warn` avec compteurs (`aria-pressed`), `Select` cluster
  dans le périmètre, limite `MAX_PER_GROUP = 5` + « Voir tout (N) » → `Link to="/timeline"`,
  badge endpoint par ligne RETIRÉ (D3 — redondant en section) ; filtres `severity` +
  `cluster` + `collapsed` **persistés** `useWidgetSetting('overviewV5','alerts',…)`
  (CSV ≤ 128 car. — dégradation gracieuse C2) ; cluster persisté hors périmètre → « tous »
  (garde `eps.some(e => e.id === clusterRaw)`).
- **D1 récence reportée (documenté notice + plan)** : `Alert { id, severity, messageKey,
  params }` ne porte **aucun horodatage** (poller : ids stables `node-down-<n>`,
  `cpu-high`…) — la récence exigerait un état serveur « première vue » (cycle de vie
  d'alerte) = chantier distinct ; tri secondaire = id (déterminisme).
- **Pièges / leçons** : (1) deux widgets peuvent produire le **même aria-label**
  (« Replier / déplier X » matrice vs alertes) → sélecteur E2E ambigu — distinguer le
  libellé par contexte (« les alertes de {{name}} ») ; (2) compteur segment = totaux
  AVANT sévérité mais APRÈS cluster — décisions de périmètre à figer dans le plan avant
  de coder (les tests shared l'ont attrapé) ; (3) nom de section `flex-1 min-w-0 truncate`
  : en colonne très étroite le nom s'efface AVANT les badges (priorité volontaire : les
  compteurs priment).
- **Recette** : shared 1050/1050, web 27/27, server 1050/1050 ; E2E labo (2 alertes
  réelles : crit stockage 94 % + warn) : badges 1+1, segment 2/1/1, filtre sévérité
  (en-tête inchangé), filtre cluster → noMatch, repli persisté après reload, tri crit
  d'abord, 0 erreur console ; docs notices FR/EN §9 + STATUS + cette skill + MASTER.

### 12.11. Plan 26 — OVW-C C5 : table des endpoints triable + agrégat (2026-12-19)

**Dernier morceau d'OVW-C** — enrichissement add-only du widget `table` (v5) ; édition
**en place** du corps local `EndpointsTableBody` de overview.tsx (D2 : helpers `pctCell`/
`ratioCell`/`healthTone`/`auditScoreCell`/`overallRisk` partagés avec d'autres corps →
pas de nouveau composant, éviter les copies).

- **Shared `endpoint-table.ts` (NEUF)** : `buildEndpointTableModel(eps, opts?)` → lignes
  null-safe (`state: 'error'|'nodata'|'nominal'|'degraded'|'critical'`, champs null sans
  snapshot — pas de 0/0 trompeur) + `agg` (sommes/moyennes/pire risque sur TOUTES les
  lignes, **indépendant du tri**) ; tri 13 clés (`EndpointTableSortKey`) avec null
  TOUJOURS en dernier sans inversion (règle C2), rang état nominal→error, départage nom ;
  ratios surco via `computeOvercommit` (métriques complètes passées telles quelles à
  `ratioCell`). 10 tests vitest (shared 1060/1060).
- **Web** : en-têtes `SortableHead` ×13, tri persisté `useWidgetSetting('overviewV5',
  'table', 'sortKey'/'sortDir')` + garde valeur inconnue → ordre d'entrée ; `INITIAL_DIR`
  par colonne (endpoint asc, le reste desc) ; clé de tri risque = sévérité globale
  `overallRisk([cpu,ram,storage].severity)` du store async `useDashboard(s => s.risk)`
  (`na`/absent → null → dernier) ; pied `<tfoot>` « Agrégat — N clusters » (sommes
  nœuds/VMs, `pctCell` moyennes, `ratioCell(aggRatio(...))` via `overcommitTone`,
  Badge pire risque, moyennes scores arrondies) ; `ratioCell` passé en null-safe.
- **D1 couverture backup REPORTÉE (documenté notice + plan)** : `DashboardSnapshot` ne
  porte AUCUN champ backup par endpoint (types `BackupJob`/`BackupFile` = plugin backups
  via API séparée) — l'ajouter briserait le « zéro API » du tableau (snapshot WS) ou
  exigerait un champ poller = chantier serveur distinct (backlog).
- **Pièges / leçons** : (1) sélecteurs E2E `has-text("CPU")` ambiguïté sur la page
  (matrice + table + « CPU × ») → restreindre (`table:has(tfoot)`) + `:text-is()` ;
  (2) imports devenus morts après refacto (`computeOvercommit`, `TableHead`) + doublon
  d'import `useWidgetSetting` déjà présent → tsc noUnusedLocals/no-duplicate attrape tout
  au premier passage ; (3) `OvercommitMetric` vit dans overcommit.ts (pas types.ts) —
  erreur DTS tsup seulement au build shared, pas au tsc web.
- **Recette** : shared 1060/1060, web 27/27, server 1050/1050 ; E2E labo : 13 en-têtes
  triables, agrégat 2 clusters (3/3, 7/11, ×1.6/×0.9/×0.6, Modéré, 88, 85), tri Health
  Score + CPU (desc + ordre lignes), persistance après reload, 0 erreur console ; docs
  notices FR/EN §10 + STATUS + cette skill + MASTER.

### 12.12. Plan 27 — OVW-B : volet Backup de la vue d'ensemble (2026-12-19)

Après la série OVW-C : **volet Backup** — 4 widgets NEUFS (add-only) + 2 colonnes
masquables. **AUCUNE modification serveur** (GET /api/backups + /api/pbs existent déjà —
décision source : appels API client toutes les 5 min, pattern `useTasks`).

- **Shared `backup-overview.ts` (NEUF)** + `BACKUP_STALE_HOURS = 48` (backups.ts) :
  `backupFleetSummary(backups, opts)` (couverture / sans backup / stale — âge STRICTEMENT
  > seuil (« VMs > 48 h »), jamais-backupés comptés dans withoutBackup (pas de double
  comptage) / **runningWithoutBackup** — croisement avec les sets en marche (inventaire
  consolidé déjà chargé pour vms-by-tag), null = inconnu, jamais de faux zéro /
  jobsFailed — approximation documentée : dernière tentative vzdump (max endtimeSec)
  parmi les guests couverts via `jobIds` (PVE n'expose pas l'état du dernier run d'un
  job), `backupByCluster` (couverture %, plus vieux + flag ≥ seuil — parité rouge
  /backups, lastFailureSec = max endtimeSec des tentatives échouées, fetchedAt,
  indisponible → erreur sans chiffre), `backupByNode` (couverture par nœud, templates
  exclus), `pbsDatastoreRows` (usagePct via pbsUsagePct, fullInDays via forecast appairé
  par store, **échecs maintenance sans double comptage** = jobs prune/sync/verify
  (job.store + pbsJobFailed) + tâches garbage_collection en error (workerId == nom du
  datastore — convention PBS vérifiée), maintenanceMode, error = ds.error ?? server.error).
  16 tests vitest (shared 1076/1076).
- **Web v5** : hook `useBackupsOverview` (fetchBackups + fetchPbs au montage puis 5 min,
  catch par promesse → null + console.warn — échecs silencieux, cartes « — ») ;
  composants `backup-kpi-card` (4 tuiles + **bandeau rouge** runningWithoutBackup > 0),
  `backup-clusters-card` (SortableHead + tri persisté G1, null toujours en dernier,
  clic → `/backups?ep=<id>` déjà supporté par la page), `pbs-datastores-card` (Progress +
  forecast warn < 14 j + badge échecs avec décomposition au survol), `backup-night-card`
  (tâches vzdump 24 h depuis `useTasks` — **zéro appel en plus**, liste d'échecs ≤ 6 avec
  VM/cluster/nœud/message) ; `backup-settings.tsx` : `StaleHoursSetting` (G1 'staleHours',
  défaut BACKUP_STALE_HOURS, garde `validStaleHours`) + `ShowBackupColToggle` (G1
  'showBackupCol', défaut true — D4) — des **composants** (pas des fonctions en ligne) :
  le slot `extra` du cadre les rend tels quels, leurs hooks leur appartiennent.
- **Catalogue** : 4 specs famille `backup` (26 specs statiques) — D2 : kpi-backup +
  backup-clusters dans la grille (layout par défaut : la rangée KPIs s'élargit — ligne
  backup y=5 (3×2) + y=7 (12×4), chaîne décalée ; layouts sauvegardés inchangés, le merge
  ajoute en bas), pbs-datastores + backup-night `defaultInLibrary`.
- **Colonnes D4** : matrice « Sans backup » (`BackupCell` — > 0 warn, 0 ok, inconnu /
  nœud hors ligne → « — » ; colSpan du groupe 8→9 dynamique) + table endpoints « Backup »
  (`backupCoverageCell` — 100 ok / partiel warn / 0 crit ; **non triable** : donnée
  asynchrone hors modèle shared — backlog documenté ; tfoot agrégat « — »).
- **Plugin backups** : les `>= 48` en dur (backups.tsx L174, pbs-section L129/L246) →
  `BACKUP_STALE_HOURS` (comportement inchangé) ; `fmtAge` (coupures < 48 h/j) INCHANGÉ
  (unité d'affichage, pas seuil métier).
- **Décisions** : D1 pénalité Health Score « Backup » REPORTÉE plan 28 (change scores +
  alarmes — risque à isoler du add-only) ; D2 grille allégée ; D3 seuil par widget ;
  D4 colonnes visibles par défaut + masquables (réglage INDÉPENDANT par carte).
- **Pièges / leçons** : (1) deux clics « Afficher » bibliothèque dans le MÊME tick
  synchrone → le second écrase le premier (closure `merged` du rendu — `useWidgetSetting`
  est protégé par getState() mais pas l'onAdd de page) → un ajout par evaluate ;
  (2) `window.__saved*` perdu au browser_navigate (rechargement complet) → ne pas
  snapshotter dans un global window entre navigations ; (3) DELETE
  /api/user-config?page=X a vidé TOUTE la config test-admin (config null = défauts purs —
  acceptable pour un compte de test, mais à faire conscemment) ; (4) sélecteur E2E
  ambigu « Sans backup » (matrice + table clusters) → identifier la carte par son h3 puis
  remonter aux ancêtres jusqu'au react-grid-item.
- **Recette** : shared 1076/1076, web 27/27, server 1050/1050 ; E2E labo : KPI parc
  données réelles (couverture 2/11 · 18 %, bandeau « 5 VM(s) en marche sans aucun
  backup »), **validation croisée /backups** (cluster proxmox : 2/9 · 7 · 7 j identiques
  widget ↔ page), tri desc, seuil 48→24 (label + recalcul + persistance), masquage
  colonnes persisté + indépendant par carte, bibliothèque (PBS réel 3 % / « dans 1587 j »,
  backup-night état vide honnête), layout par défaut nouvel user (positions px), 0 erreur
  console ; test-admin remis aux défauts.

### 12.13. Plan 28 — pénalité « Backup » du Health Score (2026-12-19)

D1 reportée du plan 27 — pénalité Health Score « Backup » **isolée** (change les
scores). Add-only strict : 6ᵉ argument **optionnel**, section config à défauts z,
module routes NEUF ; **DÉSACTIVÉE par défaut** ; vue d'ensemble / détail endpoint à
**zéro changement** (rendu générique des pénalités — jauge + carte `ep-<id>`).

- **Shared** : `HealthBackupConfig` + `HealthConfig.backup` (défauts `{ enabled:
  false, staleHours: 48, runningNoBackup: 20, stale: 10 }` — `DEFAULT_HEALTH_CONFIG`) ;
  `backupHealthCounts(states, runningVmids, staleHours, nowMs)` (backup-overview.ts —
  VMs **EN MARCHE** sans backup / backup d'âge STRICTEMENT > seuil ; templates exclus ;
  D4 : jamais-backupée → `runningWithoutBackup` SEUL, pas de double comptage) ;
  `computeHealthScore(..., backupCounts?)` : null = pas de données → **aucune** pénalité
  (D2 — jamais de chiffre inventé) ; 2 pénalités `health.penalty.backupRunningNoBackup`
  / `backupStale` — points FIXES par condition (D1 : 20 / 10, max −30 borné, PAS par VM
  — effondrement du score sur un parc) ; i18n FR/EN ×2. 10 tests → shared 1086/1086.
- **Server** : `healthSchema` + section `backup` (défauts par clé — fichier/PUT partiel
  complété) ; `healthBackupSchema` (avant healthSchema — TDZ), `healthWritePath()`,
  `parseHealthBackupPayload()` (pattern parseOvercommitPayload) ; module NEUF
  `modules/health/` — `GET/PUT /api/admin/health-backup` : PUT **fusionne** la section
  backup dans health.json DISQUE (source d'écriture — thresholds/pénalités PRÉSERVÉS,
  absent → repli config effective ; fichier invalide → 400 `bad-health-file` sans
  écrasement), zod → 400 `bad-health-backup`, écriture atomique tmp+rename,
  `reloadTunableConfigs` immédiat, audit HMAC `healthBackup.update` (backupBefore/After).
  Poller (tick) : si `enabled` → `getEndpointBackups(rt.id)` (cache 15 min PARTAGÉ avec
  /api/backups — D3 coût zéro désactivé) → `backupHealthCounts` → 6ᵉ argument.
  6 tests (fusion-clé préservée, PUT partiel, 400 ×4, bad-health-file) → server 1056/1056.
- **Web** : `admin/health-backup.tsx` (NEUF — pattern overcommit-config : request<T>,
  formulaire enabled/staleHours/points, Save/Recharger, erreurs serveur sans écraser le
  formulaire, validation locale miroir) ; page admin : onglet **« Health Score »**
  (icône HeartPulse, autonome) ; i18n `admin.tab.health` + `admin.health.*` (parité).
- **Décisions** : D1 points FIXES ; D2 pas de données → aucune pénalité ; D3 réutilisation
  getEndpointBackups ; D4 staleRunning strictement > seuil ; D5 UI admin — nouvel onglet
  « Health Score » (PAS l'onglet « audit » = journal, ni « backup » = sauvegardes système).
- **Recette** : shared 1086/1086, server 1056/1056, web 27/27 ; E2E labo : défauts
  affichés → activer + 24 h → health.json fusionné → pénalités « 5 VM(s) en marche sans
  aucun backup » (−20) + « 2 VM(s) … dépasse 24 h » (−10) → score 100→70 (endpoint à
  0 VM en marche inchangé) → désactiver → **scores exactement d'avant** (preuve impact
  zéro) → PUT invalide → 400 + fichier intact (md5) → audit tracé → git checkout +
  hot-reload défauts → 0 erreur console.
