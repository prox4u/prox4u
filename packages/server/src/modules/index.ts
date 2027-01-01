import type { FastifyInstance } from 'fastify';
import type { AppContext, Poller } from '../core/poller.js';
import { registerAuth } from './auth/index.js';
import { registerAlarmNsca } from './centreonnsca/index.js';
import { registerBackupsModule } from './backups/index.js';
import { registerPbsModule } from './pbs/index.js';
import { registerTimelineModule } from './timeline/index.js';
import { registerConfigDriftModule } from './configdrift/index.js';
import { registerCostsModule } from './costs/index.js';
import { registerWhatIfModule } from './whatif/index.js';
import { registerTaskCenterModule } from './taskcenter/index.js';
import { registerJobsModule } from './jobs/index.js';
import { registerApiLatencyModule } from './apilatency/index.js';
import { registerNodeCveModule } from './cve/index.js';
import { registerNodeTrendsModule } from './nodetrends/index.js';
import { registerDashboard } from './dashboard/routes.js';
import { registerProxInventory } from './proxinventory/routes.js';
import { registerSupervision } from './supervision/routes.js';
import { registerNetworkV2 } from './network-v2/routes.js';
import { registerVmInventory } from './vmview/routes.js';
import { registerNodeSensorsModule } from './nodesensors/index.js';
import { registerCephModule } from './ceph/index.js';
import { registerAuditModule } from './audit/index.js';
import { registerUserConfig } from './userconfig/index.js';
import { registerInfluxDbModule } from './influxdb/index.js';
import { registerOvercommitModule } from './overcommit/index.js';
import { registerHealthModule } from './health/index.js';
import { registerAnnouncementsModule } from './announcements/index.js';
import { registerMaintenanceModule } from './maintenance/index.js';
import { registerNotifyModule } from './notify/index.js';
import { registerStatusPageModule } from './statuspage/index.js';
import { registerPromExportModule } from './promexport/index.js';
import { registerEndpointsAdminModule } from './endpointsadmin/index.js';
import { registerTopologySync } from './topologysync/index.js';
import { registerEnvAdminModule } from './envadmin/index.js';

/**
 * Manifeste des modules : chaque module enregistre ses routes REST.
 * - auth : guard global + /api/auth/* + /api/admin/* (TOUJOURS enregistré en
 *   premier — le hook onRequest ne s'applique qu'aux routes enregistrées après)
 * - dashboard : phase 1 (KPIs, PRA, capacity planning…)
 * - supervision : phase 1B (topologie réseau), storage, backups, alarms
 * - vmview : GET /api/vm-config (détail VM)
 * - proxinventory : GET /api/proxmox-inventory (inventaire consolidé multi-endpoints)
 * - centreonnsca : /api/alarms/* (règles, cibles, config) + engine d'alarmes
 *   (tick 15 s) + provisioning Centreon (CLAPI/REST) + envoi send_nsca
 * - backups : GET /api/backups (jobs vzdump + état de backup par guest +
 *   résumé « VMs sans backup », piste B1 GitHub #48 — cache poller 15 min)
 * - pbs : GET /api/pbs (supervision PBS — datastores/capacity/âge par guest/
 *   jobs prune·sync·verify/forecast saturation, piste B2 GitHub #70 —
 *   cache poller 15 min)
 * - timeline : GET /api/timeline (flight recorder unifié — tâches PVE +
 *   transitions d'alarmes + flips nœuds + audit admin, piste C1 GitHub #49)
 * - configdrift : GET /api/config-drift + POST /api/admin/config-drift/baseline
 *   (dérive de configuration — snapshots 6 h vs baseline admin, piste D1 GitHub #50)
 * - costs : GET /api/costs + /api/costs/export + GET/PUT /api/admin/chargeback
 *   (analytics coûts/énergie/right-sizing — lot 3 GitHub #51)
 * - whatif : GET /api/whatif + /api/whatif/spof + /api/whatif/elements +
 *   GET/PUT /api/admin/whatif-criticality (simulateur de panne / SPOF —
 *   E5 GitHub #52, outcomes typés par VM + affirmations)
 * - taskcenter : GET /api/tasks (task center PVE — tâches récentes/échouées/
 *   migrations, C2 GitHub #53, source cache poller 60 s d'A3)
 * - jobs : GET /api/jobs + /api/jobs/:id(/artifact) + GET /api/artifacts
 *   (lecture des tâches SYSTÈME Prox4u et de leurs artefacts — S2, K3/K4)
 * - apilatency : GET /api/api-latency (latences PVE mesurées par le poller —
 *   table Influx pve_api_latency, G5 GitHub #55)
 * - nodecves : GET /api/node-cves (CVE par nœud via debsecan — tables Telegraf
 *   node_cve/cve_packages, script exec prox4u-telegraf-cve.sh, F2 GitHub #56)
 * - nodetrends : GET /api/node-trends (tendances CPU/RAM par nœud — sparklines
 *   « Tendance 7 j » de la matrice nœuds tous clusters, table Telegraf
 *   node_metrics, G4 GitHub #63)
 * - audit : GET /api/audit (audit best-practices — 2ᵉ score de configuration,
 *   checks purs shared/audit.ts, cache 5 min)
 * - ceph : GET /api/ceph (santé du cluster Ceph — HEALTH/checks, monitors,
 *   OSDs, PGs, pools, I/O clients, réseaux, versions, CephFS/RGW ; tables
 *   Telegraf `ceph_*` écrites par prox4u-telegraf-ceph.sh, issue GitHub #8)
 * - userconfig : GET/PUT/DELETE /api/user-config (personnalisation d'interface
 *   par utilisateur — data/user-configs/<userId>.json, session obligatoire)
 * - influxdb : GET /api/influxdb (auto-monitoring InfluxDB 3 Core — état,
 *   compteurs d'écriture, stats lecture, headroom fichiers — P4)
 * - overcommit : GET/PUT /api/admin/overcommit (onglet Administration
 *   « Seuils d'usage » — overcommit.json, validation zod + audit + rechargement
 *   immédiat poussé en WS)
 * - health : GET/PUT /api/admin/health-backup (onglet Administration
 *   « Health Score » — plan 28, health.json section `backup` : pénalité
 *   « Backup » du Health Score désactivée par défaut, fusion SANS toucher
 *   thresholds/pénalités, validation zod + audit + rechargement immédiat)
 * - announcements : GET/POST /api/announcements (user) + CRUD
 *   /api/admin/announcements (bannières in-app, piste G8)
 * - maintenance : GET /api/maintenance (toutes sessions) + CRUD
 *   /api/admin/maintenance (fenêtres de maintenance — socle S7 D4 ; pas d'UI,
 *   consommateurs futurs ALM-C / DRF-E2 / page de statut)
 * - notify : GET /api/notify/channels + CRUD /api/admin/notify/channels
 *   (canaux webhook d'alarmes, piste A1 — fan-out branché sur l'AlarmEngine)
 * - statuspage : GET /api/status (PUBLIC — clé en query param, piste H3
 *   GitHub #58) + GET/PUT /api/admin/status-page (toggle/maintenance/clé
 *   générée une fois — uptime 30 j accumulé par le poller)
 * - endpointsadmin : CRUD clusters.json (Serveurs Proxmox) + sondes + reload
 * - topologysync : service de fond (aucune route) — sync AUTO de
 *   `topology.nodes[]` de clusters.json avec les nœuds réels des clusters PVE
 *   (ajout auto + reload à chaud ; obsolètes signalés via ctx.topologySync)
 * - envadmin : GET/PUT /api/admin/env — éditeur `.env` write-only TOTAL
 *   (plan 74, lot ③ du plan 73 reporté) : catalogue des clés + patch ligne à
 *   ligne, valeurs jamais lues/renvoyées, restart requis (boot-seul)
 * `register` peut être asynchrone (initialisation de dépendances).
 */
export interface Module {
  name: string;
  register(app: FastifyInstance, ctx: AppContext, poller: Poller): void | Promise<void>;
}

export const modules: Module[] = [
  { name: 'auth', register: registerAuth },
  { name: 'dashboard', register: registerDashboard },
  { name: 'supervision', register: registerSupervision },
  { name: 'network-v2', register: registerNetworkV2 },
  { name: 'vmview', register: registerVmInventory },
  { name: 'proxinventory', register: registerProxInventory },
  { name: 'centreonnsca', register: registerAlarmNsca },
  { name: 'backups', register: registerBackupsModule },
  { name: 'pbs', register: registerPbsModule },
  { name: 'timeline', register: registerTimelineModule },
  { name: 'configdrift', register: registerConfigDriftModule },
  { name: 'costs', register: registerCostsModule },
  { name: 'whatif', register: registerWhatIfModule },
  { name: 'taskcenter', register: registerTaskCenterModule },
  { name: 'jobs', register: registerJobsModule },
  { name: 'apilatency', register: registerApiLatencyModule },
  { name: 'nodecves', register: registerNodeCveModule },
  { name: 'nodetrends', register: registerNodeTrendsModule },
  { name: 'nodesensors', register: registerNodeSensorsModule },
  { name: 'ceph', register: registerCephModule },
  { name: 'audit', register: registerAuditModule },
  { name: 'userconfig', register: registerUserConfig },
  { name: 'influxdb', register: registerInfluxDbModule },
  { name: 'overcommit', register: (app, ctx) => registerOvercommitModule(app, ctx) },
  { name: 'health', register: (app, ctx) => registerHealthModule(app, ctx) },
  { name: 'announcements', register: (app, ctx) => registerAnnouncementsModule(app, ctx) },
  { name: 'maintenance', register: (app, ctx) => registerMaintenanceModule(app, ctx) },
  { name: 'notify', register: (app, ctx) => registerNotifyModule(app, ctx) },
  { name: 'statuspage', register: (app, ctx, poller) => registerStatusPageModule(app, ctx, poller) },
  { name: 'promexport', register: (app, ctx, poller) => registerPromExportModule(app, ctx, poller) },
  { name: 'endpointsadmin', register: (app, ctx, poller) => registerEndpointsAdminModule(app, ctx, poller) },
  { name: 'topologysync', register: (app, ctx, poller) => registerTopologySync(app, ctx, poller) },
  { name: 'envadmin', register: (app, ctx) => registerEnvAdminModule(app, ctx) },
];
