import {
  buildForecast,
  buildStorageVolumes,
  computeHealthScore,
  computePra,
  deriveQdeviceState,
  matchReplicationJob,
  mergeDiskFormats,
  deriveDiskFormats,
  DRIFT_SNAPSHOT_INTERVAL_MS,
  driftApplyToBaseline,
  driftEmptyState,
  driftFilterExcluded,
  driftMergeDiffs,
  // DRF-E2 (plan 52) — marquage « planifié » (fenêtres de maintenance actives).
  markPlannedDiffs,
  // DRF-E1 (plan 52) — journal d'événements + timeline (écarts critiques).
  driftObjectOf,
  driftSeverity,
  type DriftDiff,
  type DriftEvent,
  HA_PROBE_UNAVAILABLE,
  qdeviceStateFromCorosync,
  resolveNodeHa,
  runAudit,
  usageSeverity,
  backupGuestStates,
  backupHealthCounts,
  pbsBackupCountsByGuest,
  pbsGuestsToBackupFiles,
  pbsServerForStorage,
  type AgentFsUsage,
  type Alert,
  type AuditBond,
  type AuditBridge,
  type AuditCert,
  type AuditFailedUnit,
  type AuditNtpDrift,
  type AuditRebootPending,
  type AuditReplication,
  type AuditScore,
  type AuditSecurityUpdates,
  type AuditSmartDisk,
  type AuditZfsArc,
  type BackupGuestState,
  type BackupHealthCounts,
  type CephClusterPayload,
  type CephPayload,
  type CephPayloadV2,
  type DashboardSnapshot,
  type DriftState,
  type EndpointSnapshot,
  type InfluxStatus,
  type KpiSummary,
  type MultiDashboardSnapshot,
  type NodeHealth,
  type PoolAggregate,
  type PraReport,
  type PveBackupFile,
  type PveBackupJob,
  type PbsServerData,
  type PbsTaskCounts,
  type PveNodeStatus,
  type PveTaskInfo,
  type PveVmResource,
  type QdeviceState,
  type QuorumDetail,
  type QuorumState,
  type Site,
  type StorageDiskAlloc,
  type StorageVolume,
  type TopConsumer,
  type VmPressure,
  type HaVmState,
  type PveReplicationStatus,
} from '@prox4u/shared';
import { endpointMetaOf, reloadOvercommitConfig, reloadTunableConfigs, type AppConfig } from './config.js';
import type { CollectedData } from './collected-data.js';
import type { EventBus } from './bus.js';
import type { WorkerRole } from './worker-services.js';
import type { TaskStore } from './task-store.js';
import type { TaskRunner } from './task-runner.js';
import type { ArtifactStore } from './artifact-store.js';
import type { PveLimiter } from './pve-limiter.js';
import type { InfluxQueryGate } from './influx-gate.js';
import { createPbsClients } from './pbs-client.js';
import type { DataSource } from './data-source.js';
import type { TimelineEventStore } from './timeline-store.js';
import type { StatusPageStore } from '../modules/statuspage/store.js';
import type { ConfigDriftStore } from './config-drift-store.js';
import type { DriftConfigStore } from './drift-config.js';
import type { DriftAcceptJournal } from './drift-accept-journal.js';
import type { DriftEventJournal } from './drift-event-journal.js';
import type { ChargebackConfigStore } from './chargeback-config.js';
import type { WhatIfCriticalityStore } from './whatif-criticality.js';
import { collectDriftSnapshot, driftDiffWithNodeAttribution, type DriftGuest } from '../modules/configdrift/collect.js';
import { probeTlsCert } from './endpoint-probe.js';
import { AGENT_CONCURRENCY, mapLimit } from './prox4u-client.js';
import { buildLine, querySchemaTolerant, type InfluxClient } from './influx.js';
import { shardFor, type InfluxShardRouter, type InfluxShardStore } from './influx-shards.js';
import type { InfluxArchiver } from './influx-archiver.js';
import type { InfluxAutoBackup, InfluxBackupConfigStore } from './influx-auto-backup.js';
// 58c INV-F6 (plan 58) — exports programmés d'inventaire (store + worker K2).
import type { InventoryExportScheduleStore } from './inventory-export-schedule.js';
// 58d INV-F5 (plan 58) — journal des snapshots d'inventaire.
import type { InventoryHistoryStore } from './inventory-history.js';
import type { InfluxBackupPolicyStore } from './influx-backup-policy.js';
import type { InfluxConsolidator } from './influx-consolidator.js';
import type { WsHub } from './ws-hub.js';
import type { AuthContext } from '../modules/auth/runtime.js';
import type { UserConfigStore } from '../modules/userconfig/store.js';
import type { SensorThresholdStore } from '../modules/nodesensors/thresholds.js';
import type { AuditAckStore } from '../modules/audit/acks.js';
import { enrichRbdStorageWithCeph, fetchCephData } from '../modules/ceph/data.js';
import type { AuditWeightsStore } from '../modules/audit/weights.js';
import type { AnnouncementStore } from '../modules/announcements/store.js';
import type { MaintenanceWindowStore } from '../modules/maintenance/store.js';
import type { TimelineCountersStore } from './timeline-counters.js';
import type { NotifyChannelStore } from '../modules/notify/store.js';
import type { Notifier } from '../modules/notify/index.js';
import type { NscaStore } from '../modules/centreonnsca/store.js';

/** Endpoint surveillé : config + source de données + topologie (sites). */
export interface EndpointRuntime {
  id: string;
  name: string;
  /** URL API PVE (https://host:8006) — exposée au web pour les liens console */
  url: string;
  source: DataSource;
  sites: Site[];
}

export interface AppContext {
  config: AppConfig;
  endpoints: EndpointRuntime[];
  logger: Pick<Console, 'info' | 'warn' | 'error'>;
  /** client InfluxDB global (désactivé si INFLUX_TOKEN vide) */
  influx: InfluxClient;
  /**
   * Routeur de shards InfluxDB par endpoint (GitHub #18, Phase 0 dormant).
   * Absent des mocks de tests → les helpers `shardFor`/`fanOutQuery` retombent
   * sur `ctx.influx` (zéro changement de comportement). Posé en production
   * (index.ts) ; `forEndpoint()` retombe sur le global si aucun shard configuré.
   */
  influxShards?: InfluxShardRouter;
  /**
   * Store de la config des shards (data/influx-shards.json) — sert les routes
   * admin (GET/PUT/DELETE /api/admin/influx-shards). Optionnel : absent des
   * mocks de tests ; toujours posé en production (index.ts).
   */
  influxShardStore?: InfluxShardStore;
  /**
   * archiver InfluxDB (consolidated → CSV) — accessible aux routes d'actions
   * (POST /api/influxdb/actions/archive/*). Optionnel : absent des mocks de tests
   * qui ne testent pas les actions ; toujours posé en production (index.ts).
   */
  archiver?: InfluxArchiver;
  /**
   * Store de la config des sauvegardes automatiques (data/influx-backup.json) —
   * routes admin GET/PUT /api/admin/influx-backup (lot 4a). Optionnel : absent
   * des mocks de tests ; toujours posé en production (index.ts).
   */
  influxBackupStore?: InfluxBackupConfigStore;
  /**
   * INF-E (plan 54 — D2) — store de la POLITIQUE de sauvegarde par base
   * (data/influx-backup-policy.json : planification daily/weekly + rétention
   * count/days + tables). Optionnel : absent des mocks de tests ; toujours posé
   * en production (index.ts). Une base avec entrée est planifiée par sa
   * politique (exclue de l'intervalle global — pas de double sauvegarde).
   */
  influxBackupPolicy?: InfluxBackupPolicyStore;
  /**
   * Planificateur des sauvegardes automatiques InfluxDB (lot 4a) — état
   * (GET /api/influxdb.autoBackup) + reschedule après PUT admin. Optionnel.
   */
  autoBackup?: InfluxAutoBackup;
  /**
   * Consolidateur InfluxDB (INF-B/B1, plan 33) — état de consolidation
   * (GET /api/influxdb `consolidation`). Optionnel : absent des mocks de tests ;
   * posé en production (index.ts) après construction de ctx.
   */
  consolidator?: InfluxConsolidator;
  /**
   * 6.5 WIF (plan 57) — provider `whatif_critical_exposed` posé par le module
   * whatif à l'enregistrement (routes.ts) ; absent en mocks de tests → noData.
   */
  whatIfCriticalExposed?: (endpointId: string) => Promise<number | null>;
  /** runtime d'authentification (store data/auth.json, sessions, provider, journal d'audit) */
  auth: AuthContext;
  /** personnalisation d'interface par user (data/user-configs/<userId>.json) */
  userConfig: UserConfigStore;
  /** hub WebSocket (broadcast snapshots + messages ponctuels) */
  hub: WsHub;
  /**
   * Rôle du processus (règle K2 — S1.3) : `'all'` (défaut, mono-instance —
   * comportement actuel exact), `'edge'` (API + WS sans services de fond) ou
   * `'worker'` (services de fond sans serveur HTTP). Couture posée pour le
   * Lot 1 Kubernetes ; absent des mocks de tests.
   */
  role?: WorkerRole;
  /**
   * Bus d'événements en mémoire (règle K5 — S1.2) : événements ponctuels
   * (ex. `modules-changed`) entre producteurs (routes admin) et consommateurs
   * (hub WS…). Optionnel : absent des mocks de tests (→ publication no-op).
   * En Kubernetes : implémentation Redis pub/sub derrière la même interface.
   */
  bus?: EventBus;
  /**
   * Seuils capteurs personnalisés (data/sensor-thresholds.json, GitHub #4) —
   * partagé entre le module node-sensors (onglet admin « Seuils capteurs »)
   * et le moteur d'alarmes (seuil effectif perso ≤ firmware des règles
   * capteurs). Optionnel : absent des mocks de tests (les modules créent
   * alors leur propre instance).
   */
  sensorThresholds?: SensorThresholdStore;
  /**
   * « Acknowledged » d'audit (data/audit-acks.json) — les constats ackés sont
   * retirés du score (runAudit) et rendus dans `snapshot.audit.acknowledged`.
   * Optionnel : absent des mocks de tests (→ aucun ack, comportement classique).
   */
  auditAcks?: AuditAckStore;
  /**
   * Poids d'audit par check (data/audit-weights.json — onglet Administration
   * « Poids d'audit ») : une clé présente ÉCRASE la pénalité de sévérité pour
   * tous les constats du check (runAudit). Optionnel : absent des mocks de tests
   * (→ pénalités de sévérité, comportement classique).
   */
  auditWeights?: AuditWeightsStore;
  /**
   * Annonces in-app (data/announcements.json — bannières, piste G8) : créées
   * par les admins, visibles par les utilisateurs ciblés. Optionnel : absent
   * des mocks de tests (→ aucune annonce).
   */
  announcements?: AnnouncementStore;
  /**
   * Fenêtres de maintenance (data/maintenance-windows.json — socle S7, D4) :
   * CRUD admin + lecture pour toutes les sessions. Consommateurs futurs :
   * ALM-C (sourdine alarmes), DRF-E2 (« planifié »), page de statut.
   * Optionnel : absent des mocks de tests (→ aucune fenêtre).
   */
  maintenance?: MaintenanceWindowStore;
  /**
   * Canaux de notification webhook (data/notify-channels.json — piste A1) +
   * fan-out des alarmes (Notifier branché sur l'AlarmEngine). Optionnels :
   * absents des mocks de tests (→ aucun fan-out).
   */
  notifyStore?: NotifyChannelStore;
  notifier?: Notifier;
  /**
   * Store NSCA (règles d'alarme) — exposé pour le nettoyage des références de
   * canaux supprimés (DELETE /api/admin/notify/channels/:id). Posé par
   * registerAlarmNsca au démarrage. Optionnel (mocks).
   */
  nsca?: NscaStore;
  /**
   * Vue du module topologysync (sync AUTO de la topologie clusters.json) :
   * nœuds déclarés dans `topology.nodes[]` mais ABSENTS du cluster réel
   * (signalés — jamais supprimés automatiquement). Consommé par
   * GET /api/admin/endpoints (badge « obsolète »). Posé par
   * registerTopologySync ; absent des mocks de tests et en mode mock.
   */
  topologySync?: { getObsoleteNodes(endpointId: string): string[] };
  /**
   * Store timeline (data/timeline-events.jsonl — piste C1, GitHub #49) :
   * flips up/down des nœuds archivés par le poller ; transitions d'alarmes
   * archivées par l'AlarmEngine ; relu par GET /api/timeline. Optionnel
   * (mocks de tests → aucun archivage, comportement classique).
   */
  timeline?: TimelineEventStore;
  /**
   * Compteurs journaliers de la timeline (D8/S8.2 — data/timeline-YYYY-MM-DD.json) :
   * incrémentés à chaque append du store ci-dessus, lus par GET /api/timeline
   * (champ optionnel `daily`). Optionnel (mocks de tests → champ absent).
   */
  timelineCounters?: TimelineCountersStore;
  /**
   * Store de la status page publique (data/status-page.json — piste H3,
   * GitHub #58) : le poller y accumule les ticks par endpoint (up/down) à
   * chaque tick — flush throttled 60 s, purge 30 j. Optionnel (mocks de
   * tests → aucun comptage).
   */
  statusPage?: StatusPageStore;
  /**
   * Store de la dérive de configuration (data/config-drift/<endpoint>.json —
   * piste D1, GitHub #50) : snapshots 6 h vs baseline admin, relu par
   * GET /api/config-drift + métrique `config_drift`. Optionnel (mocks).
   */
  configDrift?: ConfigDriftStore;
  /**
   * Config de la dérive (data/drift.json — D8-lite, plan 29) : intervalle des
   * snapshots réglable (`intervalHours`, défaut 6 h, plancher 15 min),
   * hot-reload mtime. Optionnel (mocks → défaut 6 h).
   * DRF-C/C2 (plan 33) : gagne `exclusions` (motifs de chemins — les écarts
   * exclus ne sont ni comptés ni alarmés).
   */
  driftConfig?: DriftConfigStore;
  /**
   * Journal des acceptations d'écarts (DRF-C/C1, plan 33 — data/drift-accepts/
   * events.json, rétention bornée). Optionnel (mocks → pas de journalisation).
   */
  driftAccepts?: DriftAcceptJournal;
  /**
   * Journal des ÉVÉNEMENTS de dérive (DRF-E1, plan 52 — data/config-drift/
   * events-<endpoint>.jsonl : appeared/resolved émis par le tick, accepted par
   * la route d'acceptation — DOUBLE écriture avec `driftAccepts`, rétention
   * bornée 1000/endpoint). Optionnel (mocks → pas de journalisation).
   */
  driftEvents?: DriftEventJournal;
  /**
   * Config des taux chargeback/énergie (data/chargeback.json — lot 3,
   * GitHub #51) : hot-reload mtime, module `costs`. Optionnel (mocks).
   */
  chargebackConfig?: ChargebackConfigStore;
  /**
   * Config de criticité What-if / SPOF (data/whatif-criticality.json — E5,
   * GitHub #52) : poids par tag PVE + surcharges par VMID, hot-reload mtime,
   * module `whatif`. Optionnel (mocks).
   */
  whatifCriticality?: WhatIfCriticalityStore;
  /**
   * Store de tâches système (K3 — S2) : data/tasks/ (un document par tâche,
   * verrou « une tâche active à la fois », K10 au boot). Consommé en lecture
   * par le module `jobs` (GET /api/jobs) ; alimenté par le TaskRunner.
   * Optionnel (mocks de tests).
   */
  tasks?: TaskStore;
  /**
   * Exécuteur de tâches système (S2.2) — démarré uniquement par
   * startWorkerServices (jamais en rôle edge, K2). Optionnel (mocks).
   */
  tasksRunner?: TaskRunner;
  /**
   * 58c INV-F6 (plan 58) — store config des exports d'inventaire programmés
   * (`data/inventory-export-schedule.json`) + répertoire des artefacts
   * (`data/inventory-exports/`). Optionnel (mocks de tests).
   */
  invExportSchedule?: InventoryExportScheduleStore;
  invExportDir?: string;
  /** 58d INV-F5 (plan 58) — journal `data/inventory-history.jsonl`. Optionnel. */
  invHistory?: InventoryHistoryStore;
  /**
   * Store d'artefacts (K4 — S2) : data/artifacts/ (fichiers produits par les
   * tâches — ZIP, exports, rapports). Lu par GET /api/jobs/:id/artifact et
   * GET /api/artifacts. Optionnel (mocks de tests).
   */
  artifacts?: ArtifactStore;
  /**
   * Limiteur PVE GLOBAL PAR ENDPOINT (D7 — S4.2) : budget de concurrence
   * partagé entre tous les modules frappant un endpoint (poller, Inventaire,
   * Dérive, What-if…). Pilote S4 : supervision (RRD stockage). Optionnel
   * (mocks de tests).
   */
  pveLimiter?: PveLimiter;
  /**
   * Budget de requêtes InfluxDB (D7 — S4.3) : concurrence max + priorité
   * « interactif » (routes) > « fond » (poller/consolidateur/archiver).
   * Livré testé, branchement runtime = INF-B. Optionnel (mocks).
   */
  influxQueryGate?: InfluxQueryGate;
}

const DAY_MS = 86_400_000;
/**
 * TTL du ping InfluxDB dans le snapshot multi : le ping (timeout 3 s) est
 * relancé au plus toutes les 60 s, en fire-and-forget — le tick n'attend jamais.
 */
const INFLUX_PING_TTL_MS = 60_000;

/** TTL du cache réseau (ponts + bonds) pour l'audit — topologie quasi statique. */
const AUDIT_NETWORK_TTL_MS = 5 * 60 * 1000;
/** TTL du cache réplication pour l'audit (check `replication_state`). */
const AUDIT_REPLICATION_TTL_MS = 5 * 60 * 1000;
/** TTL du cache HA + réplication par VM (63 lot 0) — quasi statique comme l'audit. */
const HA_REPLICATION_TTL_MS = 5 * 60 * 1000;
/** TTL du cache des tâches PVE (règles événementielles A3, GitHub #47) — 60 s. */
const TASKS_TTL_MS = 60_000;
/** TTL du cache backups par endpoint (piste B1, GitHub #48) — 15 min (fichiers quasi figés entre deux vzdump). */
const BACKUPS_TTL_MS = 15 * 60_000;
/** TTL du cache PBS (collecte complète : datastores + jobs + forecast + tâches) — piste B2. */
const PBS_TTL_MS = 15 * 60_000;
/** TTL du cache ZFS ARC pour l'audit (check `zfs_arc_max`) — quasi statique. */
const AUDIT_ZFSARC_TTL_MS = 5 * 60 * 1000;
/** TTL du cache SMART pour l'audit (checks `disk_errors`/`disk_service_life`). */
const AUDIT_SMART_TTL_MS = 5 * 60 * 1000;
/** TTL du cache unités systemd pour l'audit (check `failed_units`). */
const AUDIT_UNITS_TTL_MS = 5 * 60 * 1000;
/** TTL du cache reboot en attente pour l'audit (check `pending_reboot`). */
const AUDIT_REBOOT_TTL_MS = 5 * 60 * 1000;
/** TTL du cache mises à jour sécurité pour l'audit (check `security_updates`). */
const AUDIT_UPDATES_TTL_MS = 5 * 60 * 1000;
/** TTL du cache certificats TLS pour l'audit (check `certificate_expiry`) — un certificat ne change pas en 30 min. */
const AUDIT_CERT_TTL_MS = 30 * 60 * 1000;
/** TTL du cache drift horloge pour l'audit (check `time_synchronisation`) — le drift évolue lentement. */
const AUDIT_NTP_TTL_MS = 5 * 60 * 1000;
/**
 * TTL du réchauffage des snapshots (check `stuck_snapshots`) : les appels API
 * (un par VM) ne se font qu'une fois par heure par VM, en background.
 */
const AUDIT_SNAPSHOT_TTL_MS = 60 * 60 * 1000;
/**
 * TTL de la collecte PSI par VM (piste E6) : un appel status/current par VM
 * toutes les 60 s (tick 5 s → 12 appels/min au lieu de 84), en background.
 */
const PSI_TTL_MS = 60 * 1000;

interface DailySample {
  time: number;
  cpuPct: number;
  ramPct: number;
  storagePct: number;
}

/** État interne d'un endpoint (snapshot courant + tampon journalier). */
interface EndpointState {
  rt: EndpointRuntime;
  snapshot: DashboardSnapshot | null;
  lastError: string | null;
  daily: DailySample[];
  lastDayKey: string | null;
  /**
   * Vivacité de l'agent invité (QGA) par vmid, mise à jour par le réchauffage
   * background (aucun appel API additionnel). true = QGA répond · false = agent non
   * démarré / injoignable. Absence d'entrée = inconnu (démarrage, cache pas réchauffé)
   * ou n/a (LXC, VM arrêtée → la clé est purgée).
   */
  agentActive: Map<number, boolean>;
  /**
   * Plan 71 (OVW récence) — epoch ms de la PREMIÈRE vue par id d'alerte
   * (cycle de vie EN MÉMOIRE : alerte absente un tick réussi → clé purgée,
   * une récurrence est « fraîche » ; RESET au redémarrage du process —
   * documenté). Consommé par `buildAlertGroups` (tri récence).
   */
  alertFirstSeen: Map<string, number>;
  /**
   * Âge du snapshot le plus vieux par vmid (jours), mis à jour par le réchauffage
   * background (check `stuck_snapshots`). `ageDays=null` = pas de snapshot.
   * Absence d'entrée = inconnu (1ers ticks) → le check ne produit pas de constat.
   */
  snapshotAge: Map<number, { at: number; ageDays: number | null }>;
  /**
   * Pression (PSI) par vmid, mise à jour par le réchauffage background
   * (refreshPsiData, TTL 60 s). `value=null` = PVE sans PSI / status en erreur
   * (mis en cache aussi : pas de martèlement). Absence d'entrée = jamais
   * collecté (1ers ticks) → le snapshot pose `pressure: null`.
   */
  psi: Map<number, { at: number; value: VmPressure | null }>;
  /**
   * Données brutes du dernier poll RÉUSSI (nœuds + VMs) — conservées pour le
   * PRA global cross-endpoints (tick) : un endpoint down garde son dernier état
   * connu (nœuds offline, VMs figées) au lieu de disparaître du calcul global.
   */
  lastNodes: PveNodeStatus[];
  lastVms: PveVmResource[];
  /**
   * Datastores à capacité du dernier poll réussi — conservés pour le calculateur
   * de dimensionnement (1 ligne/datastore/tick, cf. writeInflux).
   */
  lastStorages: Array<{ storage: string }>;
}

/**
 * Données de backups collectées pour un endpoint (piste B1, GitHub #48) —
 * agrégat mis en cache 15 min par `Poller.getEndpointBackups`. `null` =
 * collecte impossible (datastore backup illisible, endpoint down) → les
 * métriques `backup_age`/`backup_coverage` n'ont PAS d'échantillon.
 */
export interface EndpointBackups {
  /** jobs de backup déclarés (GET /cluster/backup — [] si aucun/illisible). */
  jobs: PveBackupJob[];
  /** état de backup par guest (fichiers + derniers essais vzdump + jobs couvrants). */
  states: BackupGuestState[];
  /** datastores à contenu backup scannés avec succès. */
  storagesScanned: string[];
  /** instant de la collecte (ms). */
  fetchedAt: number;
}

/**
 * Poller multi-endpoints : toutes les 5 s, interroge chaque endpoint en
 * parallèle (échecs isolés par endpoint), construit le MultiDashboardSnapshot
 * et le pousse via le WsHub.
 *
 * Maintient aussi un tampon d'échantillons journaliers par endpoint (30 j)
 * servant à la prévision de saturation du stockage (KPI + capacity planning).
 */
export class Poller implements CollectedData {
  private states = new Map<string, EndpointState>();
  /** Plan 71 (DRF-V2/E2(b)) — instantiation du process : borne BASSE des scans « fins de fenêtre » (pas de rétroactif). */
  private processStartedAt = Date.now();
  /** Plan 71 (DRF-V2/E2(b)) — horodatage du dernier scan « fins de fenêtre » PAR endpoint (ms). */
  private driftAutoAcceptScanAt = new Map<string, number>();
  /** Plan 71 — fenêtres déjà auto-acceptées (idempotence ; `acceptDriftPaths` est lui-même idempotent). */
  private driftAutoAcceptProcessed = new Set<string>();
  private multi: MultiDashboardSnapshot | null = null;
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  /**
   * Compteurs cumulés PVE (netin/netout/diskread/diskwrite) du poll précédent,
   * par VM. /cluster/resources renvoie des totaux depuis le boot (pas des débits) →
   * on en dérive le débit/s par delta avec ce snapshot. Clé : endpoint/nœud/vmid.
   */
  private ioPrev = new Map<string, Array<{ t: number; in: number; out: number; rd: number; wr: number }>>();
  /**
   * Guard single-flight du réchauffage des données agent (fsinfo/osinfo/interfaces), par
   * endpoint : un seul réchauffage en vol à la fois. Les CACHES DU CLIENT (fsinfo/osinfo 5 min,
   * interfaces 60 s) font le throttle réel — les vrais appels agent ne se font qu'aux fenêtres
   * de péremption. Le réchauffage tourne en BACKGROUND (hors du tick) et borne sa concurrence
   * à AGENT_CONCURRENCY : un guest lent n'entraîne pas le tick ni les autres VMs.
   */
  private agentRefreshing = new Set<string>();
  /**
   * Guard single-flight du réchauffage des snapshots (check `stuck_snapshots`), par
   * endpoint. Le TTL de 1 h (SNAPSHOT_TTL_MS) est vérifié par VM dans l'état : les
   * vrais appels API ne se font qu'une fois par heure par VM, en background.
   */
  private snapshotRefreshing = new Set<string>();
  /**
   * Guard single-flight de la collecte PSI par VM (piste E6), par endpoint.
   * Le TTL de 60 s (PSI_TTL_MS) est vérifié par VM dans l'état : un appel
   * status/current par VM par minute, en background (jamais dans le tick).
   */
  private psiRefreshing = new Set<string>();
  /**
   * Détail du quorum corosync (table Telegraf `quorum_detail`) par endpoint —
   * cache 30 s (donnée quasi statique, écrite toutes les 10 s par Telegraf).
   * `detail=null` est aussi mis en cache : pas de Qdevice / agent non déployé,
   * on ne martèle pas InfluxDB à chaque tick.
   */
  private quorumDetailCache = new Map<string, { at: number; detail: QuorumDetail | null }>();
  /**
   * Réseau par nœud pour l'audit (checks `bridge_without_ports` + `bond_members`) —
   * cache 5 min par endpoint : la topologie réseau est quasi statique, inutile de
   * rappeler getNetwork() à chaque tick de 5 s. `[]` (échec) est aussi mis en cache.
   */
  private networkCache = new Map<string, { at: number; bridges: AuditBridge[]; bonds: AuditBond[] }>();
  /**
   * Statut des jobs de réplication pour l'audit (check `replication_state`) —
   * cache 5 min par endpoint. `[]` (aucun job / échec) est aussi mis en cache.
   */
  private replicationCache = new Map<string, { at: number; replications: AuditReplication[] }>();

  /** 63 lot 0 — cache HA par ressource + jobs de réplication (5 min, par endpoint). */
  private haReplicationCache = new Map<string, { at: number; ha: Record<number, HaVmState>; jobs: PveReplicationStatus[] }>();

  /** 63 lot 1a — cache formats disque par VM + types de stockage (5 min, par endpoint). */
  private diskFormatCache = new Map<string, { at: number; formats: Map<number, string[]>; types: Map<string, string> }>();

  /**
   * 63 lot 1a — formats disque par VM : collecte `content=images` (source
   * autoritaire, Q4) + types de stockage (repli de dérivation par config VM).
   * `content=images` vide/invalide sur certains PVE → la dérivation prend le
   * relais (jamais de valeur inventée : null si rien de dérivable).
   */
  private async getDiskFormats(rt: EndpointRuntime): Promise<{ at: number; formats: Map<number, string[]>; types: Map<string, string> }> {
    const cached = this.diskFormatCache.get(rt.id);
    if (cached && Date.now() - cached.at < HA_REPLICATION_TTL_MS) return cached;
    try {
      const storages = await rt.source.getStorage();
      const types = new Map(storages.map((st) => [st.storage, st.type]));
      const images = await Promise.all(
        storages
          .filter((st) => (st.content ?? []).includes('images'))
          .map((st) => rt.source.getStorageImages(st.storage)),
      );
      const out = { at: Date.now(), formats: mergeDiskFormats(images.flat()), types };
      this.diskFormatCache.set(rt.id, out);
      return out;
    } catch {
      return { at: Date.now(), formats: new Map(), types: new Map() };
    }
  }

  /** 63 lot 0 — HA par VM + jobs de réplication (cache 5 min ; jamais d'erreur). */
  private async getHaReplications(rt: EndpointRuntime): Promise<{ ha: Record<number, HaVmState>; jobs: PveReplicationStatus[] }> {
    const cached = this.haReplicationCache.get(rt.id);
    if (cached && Date.now() - cached.at < HA_REPLICATION_TTL_MS) return cached;
    const [ha, jobs] = await Promise.all([rt.source.getHaResources(), rt.source.getReplicationStatus()]);
    const out = { at: Date.now(), ha, jobs };
    this.haReplicationCache.set(rt.id, out);
    return out;
  }
  /**
   * Tâches PVE récentes par endpoint (règle événementielle `task_failed`,
   * piste A3, GitHub #47) — cache 60 s (pattern SensorDataCache : 1 appel API
   * par minute et par endpoint, partagé entre toutes les règles). `[]` (échec)
   * est aussi mis en cache.
   */
  private taskCache = new Map<string, { at: number; tasks: PveTaskInfo[] }>();
  /**
   * Backups d'un endpoint (règles `backup_age`/`backup_coverage`, piste B1,
   * GitHub #48) — cache 15 min. `null` (collecte impossible : datastore
   * backup illisible / endpoint down) est aussi mis en cache : pas de
   * martèlement d'un datastore HS, et PAS d'échantillon (pas de fausse
   * « VM sans backup »).
   */
  private backupsCache = new Map<string, { at: number; data: EndpointBackups | null }>();
  /**
   * Données PBS par serveur (section `pbs` de clusters.json, piste B2,
   * GitHub #70) — cache 15 min. Clients créés paresseusement (config figée
   * au boot). `null` (serveur inconnu) n'est PAS mis en cache.
   */
  private pbsClients: Array<{ cfg: import('./config.js').PbsConfig; client: import('./pbs-client.js').PbsClient }> | null = null;
  private pbsCache = new Map<string, { at: number; data: PbsServerData | null }>();
  /**
   * Dernier état `online` connu par nœud (`${endpointId}/${node}`) — détection
   * des FLIPS up/down pour la timeline (piste C1, GitHub #49). Clé absente =
   * premier tick observé (pas de flip fictif au démarrage).
   */
  private nodeOnlineSeen = new Map<string, boolean>();
  /**
   * ZFS ARC max par nœud pour l'audit (check `zfs_arc_max`) — cache 5 min par
   * endpoint (table Telegraf `zfs`, quasi statique). `[]` (pas de données) mis en cache.
   */
  private zfsArcCache = new Map<string, { at: number; zfsArc: AuditZfsArc[] }>();
  /**
   * SMART des disques pour l'audit (checks `disk_errors`/`disk_service_life`) —
   * cache 5 min par endpoint (table Telegraf `smart_device`). `[]` mis en cache.
   */
  private smartDiskCache = new Map<string, { at: number; smartDisks: AuditSmartDisk[] }>();
  /**
   * Unités systemd en échec pour l'audit (check `failed_units`) — cache 5 min
   * par endpoint (table Telegraf `systemd_units`). `[]` mis en cache.
   */
  private failedUnitCache = new Map<string, { at: number; failedUnits: AuditFailedUnit[] }>();
  /**
   * Nœuds avec reboot en attente pour l'audit (check `pending_reboot`) — cache
   * 5 min par endpoint (table Telegraf `reboot_pending`). `[]` mis en cache.
   */
  private rebootCache = new Map<string, { at: number; rebootPending: AuditRebootPending[] }>();
  /**
   * Mises à jour sécurité en attente pour l'audit (check `security_updates`) —
   * cache 5 min par endpoint (table Telegraf `security_updates`). `[]` mis en cache.
   */
  private updatesCache = new Map<string, { at: number; securityUpdates: AuditSecurityUpdates[] }>();
  /**
   * Certificats TLS endpoints/nœuds pour l'audit (check `certificate_expiry`) —
   * cache 30 min par endpoint (sonde TLS par URL, quasi statique). `[]` mis en cache.
   */
  private certCache = new Map<string, { at: number; certificates: AuditCert[] }>();
  /**
   * Drifts horloge par nœud pour l'audit (check `time_synchronisation`) — cache
   * 5 min par endpoint (header Date de l'API de chaque nœud). `[]` mis en cache.
   */
  private ntpCache = new Map<string, { at: number; ntpDrift: AuditNtpDrift[] }>();
  /**
   * Ping InfluxDB mis en cache (INFLUX_PING_TTL_MS) : `at` = timestamp de la
   * dernière relance (s sert aussi de « génération » pour rejeter les résultats
   * de pings obsolètes), `ok` = dernier résultat connu (null = 1ʳᵉ mesure en cours).
   */
  private influxPing = { at: 0, ok: null as boolean | null };

  constructor(
    private ctx: AppContext,
    private hub: WsHub,
    private intervalMs = 5_000,
  ) {
    for (const rt of ctx.endpoints) {
      this.states.set(rt.id, {
        rt,
        snapshot: null,
        lastError: null,
        daily: [],
        lastDayKey: null,
        agentActive: new Map(),
        alertFirstSeen: new Map(),
        snapshotAge: new Map(),
        psi: new Map(),
        lastNodes: [],
        lastVms: [],
        lastStorages: [],
      });
    }
  }

  start(): void {
    if (this.ctx.config.mock) this.seedMockHistory();
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * Plan 73 — rechargement à chaud des endpoints (`POST /api/admin/endpoints/reload`,
   * module endpointsadmin) : reconstruit la map `states` depuis les nouveaux
   * runtimes SANS toucher au timer ni au hub.
   *
   * Politique de conservation PAR IDENTIFIANT : un endpoint présent avant et
   * après GARDE son état (historique `daily`, `alertFirstSeen`, `psi`…) — seul
   * son `rt` (runtime : source/sites/nom) est remplacé ; les ids disparus sont
   * purgés ; les nouveaux entrent comme au ctor. Le prochain tick (≤ 5 s)
   * rafraîchit snapshots/erreurs. Appelé APRÈS construction réussie des
   * nouveaux runtimes (atomicité côté route : rien n'est muté en cas d'échec).
   */
  reloadEndpoints(rts: EndpointRuntime[]): void {
    const next = new Map<string, EndpointState>();
    for (const rt of rts) {
      const prev = this.states.get(rt.id);
      if (prev) next.set(rt.id, { ...prev, rt });
      else
        next.set(rt.id, {
          rt,
          snapshot: null,
          lastError: null,
          daily: [],
          lastDayKey: null,
          agentActive: new Map(),
          alertFirstSeen: new Map(),
          snapshotAge: new Map(),
          psi: new Map(),
          lastNodes: [],
          lastVms: [],
          lastStorages: [],
        });
    }
    this.states = next;
    // PBS : clients construits paresseusement UNE fois (cache) → invalidés ici
    // pour que le prochain tick recolde depuis ctx.config.pbs (mis à jour par
    // la route de reload AVANT cet appel).
    this.pbsClients = null;
  }

  getMulti(): MultiDashboardSnapshot | null {
    return this.multi;
  }

  /** Historique journalier du stockage (%) d'un endpoint, pour la prévision. */
  getDiskHistory(endpointId: string): { time: number; value: number }[] {
    const st = this.states.get(endpointId);
    return st ? st.daily.map((d) => ({ time: d.time, value: Math.round(d.storagePct * 10) / 10 })) : [];
  }

  private seedMockHistory(): void {
    for (const st of this.states.values()) {
      const start =
        this.ctx.config.mockScenario === 'nominal' ? 38 : this.ctx.config.mockScenario === 'degraded' ? 55 : 76;
      const now = Date.now();
      for (let i = 29; i >= 0; i--) {
        const t = now - i * DAY_MS;
        const progress = (29 - i) / 29;
        st.daily.push({
          time: t,
          cpuPct: start * 0.7 + progress * 6,
          ramPct: start * 0.85 + progress * 8,
          storagePct: start + progress * (start * 0.12),
        });
      }
      st.lastDayKey = dayKey(now);
    }
  }

  private async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      reloadOvercommitConfig(this.ctx.config, this.ctx.logger);
      reloadTunableConfigs(this.ctx.config, this.ctx.logger);
      const endpoints = await Promise.all([...this.states.values()].map((st) => this.pollEndpoint(st)));
      // Uptime status page publique (H3 #58) : 1 comptage par endpoint par tick
      // (tick réussi = up). Fire-and-forget, flush throttled côté store.
      for (const ep of endpoints) this.ctx.statusPage?.recordTick(ep.id, ep.ok);
      this.multi = {
        generatedAt: Date.now(),
        mock: this.ctx.config.mock,
        defaultEndpointId: this.ctx.config.defaultEndpointId,
        overcommit: this.ctx.config.overcommit,
        endpoints,
        globalPra: this.computeGlobalPra(),
        influx: this.computeInfluxStatus(),
        // Plan 21 — métadonnées clusters.json (périmètre global + carte
        // physique) et ressources backup déclarées (multi-clusters, D1).
        endpointMeta: endpointMetaOf(this.ctx.config.endpoints),
        backupResources: this.ctx.config.pbs.map((p) => ({ id: p.id, name: p.name, serves: p.serves, shares: p.shares })),
      };
      this.hub.broadcast(this.multi);
      this.writeSelfTelemetry();
    } finally {
      this.ticking = false;
    }
  }

  /**
   * Self-telemetry InfluxDB (P4) : 1 ligne/tick dans `influxdb_self` (base raw) —
   * on surveille InfluxDB avec InfluxDB (file d'écriture, abandons, latence lecture).
   * Non bloquant (enqueue), négligeable au volume (~1 ligne / ~1 450 à 500 VMs).
   */
  private writeSelfTelemetry(): void {
    const influx = this.ctx.influx;
    if (!influx.enabled || this.ctx.config.mock) return;
    const s = influx.getStats();
    const q = influx.getQueryStats();
    influx.enqueue(
      buildLine(
        'influxdb_self',
        {},
        {
          queue_depth: s.queueDepth,
          enqueued_total: s.enqueued,
          flushed_total: s.flushed,
          dropped_total: s.dropped,
          failed_batches_total: s.failedBatches,
          last_query_ms: q.lastQueryMs ?? 0,
        },
        Math.floor(Date.now() / 1000),
      ),
    );
  }

  /**
   * Santé InfluxDB 3 Core (globale — ressource unique, non par endpoint) :
   * compteurs d'écriture en mémoire (getStats) + headroom fichiers (fileEstimate)
   * + ping mis en cache (INFLUX_PING_TTL_MS).
   *
   * Le ping est FIRE-AND-FORGET : s'il est périmé, on le relance sans attendre —
   * le tick ne bloque jamais sur InfluxDB. Entre deux pings, la dernière valeur
   * connue est servie. `null` si InfluxDB est désactivé (repli RRD) ou en mock.
   */
  private computeInfluxStatus(): InfluxStatus | null {
    const influx = this.ctx.influx;
    if (!influx.enabled || this.ctx.config.mock) return null;
    const s = influx.getStats();
    const fe = influx.fileEstimate();
    const now = Date.now();
    if (now - this.influxPing.at >= INFLUX_PING_TTL_MS) {
      const gen = now;
      this.influxPing.at = gen;
      void influx
        .ping()
        .then((ok) => {
          if (this.influxPing.at === gen) this.influxPing.ok = ok;
        })
        .catch(() => {
          if (this.influxPing.at === gen) this.influxPing.ok = false;
        });
    }
    return {
      enabled: true,
      ping: this.influxPing.ok,
      queueDepth: s.queueDepth,
      enqueued: s.enqueued,
      flushed: s.flushed,
      dropped: s.dropped,
      failedBatches: s.failedBatches,
      headroom: fe.headroom,
      chunkFiles: fe.chunkFiles,
      fileLimit: fe.fileLimit,
    };
  }

  /**
   * Entrée du calculateur de dimensionnement InfluxDB 3 Core (P3, GitHub #19) :
   * parc réel (VMs/nœuds/datastores du dernier poll réussi par endpoint) + tick
   * du poller. Sert GET /api/influxdb/sizing. Les endpoints jamais pollés
   * (pas de données) contribuent 0 — le calculateur reste honnête.
   */
  getSizingInput(): {
    vms: number;
    nodes: number;
    datastores: number;
    endpoints: number;
    tickSeconds: number;
  } {
    let vms = 0;
    let nodes = 0;
    let datastores = 0;
    for (const st of this.states.values()) {
      vms += st.lastVms.length;
      nodes += st.lastNodes.length;
      datastores += st.lastStorages.length;
    }
    return {
      vms,
      nodes,
      datastores,
      endpoints: this.states.size,
      tickSeconds: Math.max(1, Math.round(this.intervalMs / 1000)),
    };
  }

  /**
   * PRA GLOBAL cross-endpoints (niveau 3) : si un bâtiment/site tombe, les
   * AUTRES sites de TOUS les endpoints peuvent absorber (prérequis : stockage
   * identique d'un site à l'autre — le disque est exclu du calcul).
   *
   * Les noms de nœuds sont préfixés par l'endpoint (`clusterproxmox/ProxSite1`)
   * pour éviter les collisions de noms entre clusters ET clarifier l'origine
   * des VMs affectées. Les ids de sites sont préfixés aussi (clés uniquement —
   * le nom d'affichage, le bâtiment, reste intact).
   *
   * Un endpoint jamais pollé (pas de snapshot) est exclu : son état est inconnu.
   * Un endpoint down garde son dernier état connu (nœuds offline, VMs figées).
   * null si aucun site défini (sites.json absent/vide).
   */
  private computeGlobalPra(): PraReport | null {
    const allSites: Site[] = [];
    const allNodes: PveNodeStatus[] = [];
    const allVms: PveVmResource[] = [];
    for (const st of this.states.values()) {
      if (!st.snapshot) continue;
      const ep = st.rt.id;
      for (const s of st.rt.sites) {
        allSites.push({ ...s, id: `${ep}/${s.id}`, nodes: s.nodes.map((n) => `${ep}/${n}`) });
      }
      for (const n of st.lastNodes) allNodes.push({ ...n, node: `${ep}/${n.node}` });
      for (const v of st.lastVms) allVms.push({ ...v, node: `${ep}/${v.node}` });
    }
    if (allSites.length === 0) return null;
    return computePra(allSites, allNodes, allVms, this.ctx.config.health.thresholds);
  }

  /**
   * Ponts par nœud pour l'audit (check `bridge_without_ports`) — cache 5 min
   * (topologie quasi statique). `[]` si getNetwork() indisponible (endpoint down)
   * → le check est simplement sans objet, pas de faux positifs.
   */
  /**
   * Réseau pour l'audit (ponts + bonds) — cache 5 min par endpoint. Les deux
   * checks réseau (`bridge_without_ports`, `bond_members`) partagent le même
   * getNetwork() : un seul appel, deux vues.
   */
  private async getAuditNetwork(st: EndpointState): Promise<{ bridges: AuditBridge[]; bonds: AuditBond[] }> {
    const cached = this.networkCache.get(st.rt.id);
    if (cached && Date.now() - cached.at < AUDIT_NETWORK_TTL_MS) return { bridges: cached.bridges, bonds: cached.bonds };
    let bridges: AuditBridge[] = [];
    let bonds: AuditBond[] = [];
    try {
      const network = await st.rt.source.getNetwork();
      bridges = network.flatMap((n) => n.bridges.map((b) => ({ node: n.node, name: b.name, ports: b.ports })));
      bonds = network.flatMap((n) => n.bonds.map((b) => ({ node: n.node, name: b.name, slaves: b.slaves })));
    } catch {
      bridges = [];
      bonds = [];
    }
    this.networkCache.set(st.rt.id, { at: Date.now(), bridges, bonds });
    return { bridges, bonds };
  }

  /**
   * Statut des jobs de réplication pour l'audit (check `replication_state`) —
   * cache 5 min. L'âge (heures) est calculé ici (le check reste pur) ; le nom de
   * la VM est joint depuis /cluster/resources.
   */
  private async getAuditReplications(st: EndpointState, vms: PveVmResource[]): Promise<AuditReplication[]> {
    const cached = this.replicationCache.get(st.rt.id);
    if (cached && Date.now() - cached.at < AUDIT_REPLICATION_TTL_MS) return cached.replications;
    const replications = await this.fetchReplications(st.rt.source, vms);
    this.replicationCache.set(st.rt.id, { at: Date.now(), replications });
    return replications;
  }

  /** GET /cluster/replication + jointure vmid→(nœud, nom) depuis les resources. */
  private async fetchReplications(source: DataSource, vms: PveVmResource[]): Promise<AuditReplication[]> {
    try {
      const jobs = await source.getReplicationStatus();
      const nowSec = Date.now() / 1000;
      const vmByVmid = new Map(vms.map((v) => [v.vmid, v]));
      return jobs.map((j) => {
        const vm = vmByVmid.get(j.vmid);
        return {
          vmid: j.vmid,
          node: vm?.node ?? '',
          name: vm?.name || `VM ${j.vmid}`,
          lastResult: j.lastResult,
          lastEndAgeHours: j.lastEndTime != null ? (nowSec - j.lastEndTime) / 3600 : null,
        };
      });
    } catch {
      return [];
    }
  }

  /**
   * Jobs de réplication d'un endpoint (règle événementielle `replication_stale`,
   * piste A3, GitHub #47) — RÉUTILISE le cache 5 min de l'audit ; à péremption,
   * fetch + jointure avec les dernières resources connues (st.lastVms, aucun
   * appel /cluster/resources supplémentaire). `[]` si endpoint inconnu.
   */
  async getEndpointReplications(endpointId: string): Promise<AuditReplication[]> {
    const st = this.states.get(endpointId);
    if (!st) return [];
    const cached = this.replicationCache.get(endpointId);
    if (cached && Date.now() - cached.at < AUDIT_REPLICATION_TTL_MS) return cached.replications;
    const replications = await this.fetchReplications(st.rt.source, st.lastVms);
    this.replicationCache.set(endpointId, { at: Date.now(), replications });
    return replications;
  }

  /**
   * Tâches PVE récentes d'un endpoint (règle événementielle `task_failed`,
   * piste A3, GitHub #47) — cache 60 s par endpoint (1 appel /cluster/tasks
   * par minute, partagé entre toutes les règles). PVE 9.1 n'accepte AUCUN
   * paramètre sur cet endpoint → fetch COMPLET du log (rétention PVE), le
   * filtrage 1 h figé se fait dans l'engine (`filterFailedTasks`) ; `[]` si
   * endpoint inconnu ou échec.
   */
  async getEndpointTasks(endpointId: string): Promise<PveTaskInfo[]> {
    const st = this.states.get(endpointId);
    if (!st) return [];
    const cached = this.taskCache.get(endpointId);
    if (cached && Date.now() - cached.at < TASKS_TTL_MS) return cached.tasks;
    let tasks: PveTaskInfo[] = [];
    try {
      tasks = await st.rt.source.getTasks();
    } catch {
      tasks = [];
    }
    this.taskCache.set(endpointId, { at: Date.now(), tasks });
    return tasks;
  }

  /**
   * Backups d'un endpoint (règles `backup_age`/`backup_coverage`, piste B1,
   * GitHub #48) — cache 15 min par endpoint (jobs + datastores backup +
   * fichiers + tâches vzdump réutilisées + guests). `null` si endpoint
   * inconnu ou collecte impossible (datastore backup illisible → PAS
   * d'échantillon plutôt qu'un faux « VM sans backup »).
   *
   * `force=true` (bouton « Rafraîchir » de la page /backups, `?refresh=1`)
   * court-circuite le TTL : une sauvegarde faite juste avant doit être
   * visible immédiatement, pas dans 15 min.
   */
  async getEndpointBackups(endpointId: string, force = false): Promise<EndpointBackups | null> {
    const st = this.states.get(endpointId);
    if (!st) return null;
    const cached = this.backupsCache.get(endpointId);
    if (cached && !force && Date.now() - cached.at < BACKUPS_TTL_MS) return cached.data;
    let data: EndpointBackups | null = null;
    try {
      data = await this.fetchEndpointBackups(st, force);
    } catch (err) {
      this.ctx.logger.warn(`backups(${endpointId}) : collecte impossible — ${(err as Error).message}`);
      data = null;
    }
    this.backupsCache.set(endpointId, { at: Date.now(), data });
    return data;
  }

  /**
   * INF-E (plan 54 — D9) — âge MAX (heures) de la dernière sauvegarde
   * AUTOMATIQUE réussie InfluxDB, parmi les groupes (instance × base) dont la
   * sauvegarde est ACTIVÉE — le « maillon faible » (mauvaise nouvelle : si un
   * groupe est en retard, l'alarme tombe). Valeur serveur-GLOBALE (les
   * sauvegardes InfluxDB ne dépendent PAS d'un endpoint PVE) — identique pour
   * toute cible cluster.
   *
   * `null` (état noData, jamais d'alarme) : planificateur désactivé
   * (`enabled:false` — interrupteur maître) OU jamais de réussite automatique
   * (aucun manifeste `auto` sur disque). Les groupes SANS réussite ne
   * contribuent pas (âge indéfini — l'état carte `never` les couvre) ; une
   * entrée de politique `enabled:false` EXCLUT son groupe.
   *
   * Source : manifestes compagnons sur DISQUE (via `listBackups` — même source
   * de vérité que le planificateur, survit aux redémarrages). Consommé par
   * `eventMetricValue` (métrique `influx_backup_age_hours`).
   */
  /**
   * INF-G (plan 56, MASTER 6.4) — retard de CONSOLIDATION en minutes
   * (`lagSec` / 60 du consolidateur). `null` = noData (jamais consolidé —
   * pas de faux « à jour »). Consommé par `eventMetricValue`.
   */
  getInfluxConsolidationLagMin(): number | null {
    const lagSec = this.ctx.consolidator?.getState().lagSec ?? null;
    return lagSec == null ? null : lagSec / 60;
  }

  /** Cache 5 min de `getInfluxSourceSilentMin` (évite une requête par tick 15 s). */
  private silentCacheAt = 0;
  private silentCacheVal: number | null = null;

  /**
   * INF-G (plan 56, MASTER 6.4) — minutes DEPUIS le dernier point de la base
   * raw globale (`max("time")`) : silence de la source d'écriture (Telegraf +
   * poller couverts d'un coup, Q2). Cache 5 min ; requête en échec ou base
   * vide → `null` (noData — jamais de fausse récupération).
   */
  async getInfluxSourceSilentMin(now = Date.now()): Promise<number | null> {
    if (now - this.silentCacheAt < 300_000) return this.silentCacheVal;
    this.silentCacheAt = now;
    if (!this.ctx.influx.enabled) return null;
    try {
      // IOx : `FROM <base>` n'est pas une table — le max se calcule PAR TABLE
      // de la base raw (SHOW TABLES puis max(time) par table, le plus récent
      // gagne). Cache 5 min → coût borné.
      const tables = await this.ctx.influx.querySql<Record<string, string | number | null>>(this.ctx.config.influx.rawDb, 'SHOW TABLES');
      let maxTs = -Infinity; // NaN eut cassé la comparaison `ts > maxTs` (toujours faux)
      for (const row of tables) {
        // SHOW TABLES (IOx) : {table_catalog, table_schema, table_name, table_type}
        // — la 1re valeur est le CATALOGUE, pas le nom : table_name explicite.
        const name = row.table_name ?? Object.values(row)[0];
        if (typeof name !== 'string' || name === '') continue;
        // Tables système/catalogue IOx (distinct_caches, views, …) non
        // interrogeables en max(time) → ÉCHEC INDIVIDUEL ignoré (le max des
        // tables de données suffit ; si TOUTES échouent → null via maxTs).
        let rows: Array<{ max: string | number | null }>;
        try {
          rows = await this.ctx.influx.querySql<{ max: string | number | null }>(
            this.ctx.config.influx.rawDb,
            `SELECT max("time") AS max FROM "${name}"`,
          );
        } catch {
          continue;
        }
        const raw = rows[0]?.max;
        // IOx renvoie les horodatages SANS suffixe de fuseau (toujours UTC en
        // stockage) — Date.parse les prendrait pour des heures LOCALES (piège
        // recette : +1 h en CET → faux « silence »). On force UTC.
        const ts =
          typeof raw === 'string'
            ? Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/.test(raw) ? raw : `${raw}Z`)
            : typeof raw === 'number'
              ? raw
              : NaN;
        if (Number.isFinite(ts) && ts > maxTs) maxTs = ts;
      }
      if (!Number.isFinite(maxTs)) {
        this.silentCacheVal = null;
        return null;
      }
      this.silentCacheVal = Math.max(0, (now - maxTs) / 60_000);
      return this.silentCacheVal;
    } catch (err) {
      this.ctx.logger.warn(`poller : influx_source_silent indisponible (${(err as Error).message})`);
      this.silentCacheVal = null;
      return null;
    }
  }

  /**
   * 6.5 WIF (plan 57) — délègue au provider what-if (module whatif) ; `null`
   * = module absent / topologie indisponible (noData — jamais de faux 0).
   */
  async getWhatIfCriticalExposed(endpointId: string): Promise<number | null> {
    const fn = this.ctx.whatIfCriticalExposed;
    if (!fn) return null;
    try {
      return await fn(endpointId);
    } catch (err) {
      this.ctx.logger.warn(`poller : whatif_critical_exposed indisponible (${(err as Error).message})`);
      return null;
    }
  }

  getInfluxBackupAgeHours(now = Date.now()): number | null {
    const cfg = this.ctx.influxBackupStore?.get();
    if (!cfg?.enabled) return null; // interrupteur maître éteint → noData
    const policies = new Map((this.ctx.influxBackupPolicy?.get() ?? []).map((e) => [e.db, e]));
    // Dernière réussite AUTO par groupe (le plus récent gagne).
    const lastByGroup = new Map<string, number>();
    for (const b of this.ctx.archiver?.listBackups() ?? []) {
      if (b.auto !== true) continue; // manuelles/importées → hors métrique
      const entry = policies.get(b.db);
      if (entry && entry.enabled === false) continue; // groupe désactivé par politique
      const t = Date.parse(b.createdAt);
      if (!Number.isFinite(t)) continue;
      const key = `${b.endpointId ?? ''}|${b.db}`;
      const cur = lastByGroup.get(key);
      if (cur == null || t > cur) lastByGroup.set(key, t);
    }
    let maxAgeH: number | null = null;
    for (const t of lastByGroup.values()) {
      const ageH = (now - t) / 3_600_000;
      if (maxAgeH == null || ageH > maxAgeH) maxAgeH = ageH;
    }
    return maxAgeH; // null = jamais de réussite (noData)
  }

  /**
   * Serveurs PBS supervisés (section `pbs` de clusters.json, piste B2,
   * GitHub #70) — collecte complète (datastores + capacity + guests + jobs
   * prune/sync/verify + forecast + tâches) avec cache 15 min par serveur.
   *
   * Erreur de collecte → objet `error` (données partielles vides) plutôt que
   * `null` : l'UI affiche « collecte impossible » par serveur sans faire
   * disparaître les autres. `null` uniquement si le id est inconnu.
   *
   * `force=true` (bouton « Rafraîchir » de la page /backups, `?refresh=1`)
   * court-circuite le TTL : un backup PBS fait juste avant doit être visible
   * immédiatement, pas dans 15 min.
   */
  async getPbsServer(id: string, force = false): Promise<PbsServerData | null> {
    const entry = this.pbsClientList().find((e) => e.cfg.id === id);
    if (!entry) return null;
    const cached = this.pbsCache.get(id);
    if (cached && !force && Date.now() - cached.at < PBS_TTL_MS) return cached.data;
    let data: PbsServerData;
    try {
      data = await entry.client.collect();
    } catch (err) {
      this.ctx.logger.warn(`pbs(${id}) : collecte impossible — ${(err as Error).message}`);
      data = {
        id: entry.cfg.id,
        name: entry.cfg.name,
        url: entry.cfg.url,
        fetchedAtSec: Math.floor(Date.now() / 1000),
        datastores: [],
        jobs: [],
        tasks: [],
        forecasts: [],
        error: (err as Error).message,
      };
    }
    this.pbsCache.set(id, { at: Date.now(), data });
    return data;
  }

  /** Tous les serveurs PBS configurés (ordre clusters.json), collectés en parallèle. `force` → ignore le TTL. */
  async getPbsServers(force = false): Promise<PbsServerData[]> {
    const list = this.pbsClientList();
    const all = await Promise.all(list.map((e) => this.getPbsServer(e.cfg.id, force)));
    return all.filter((d): d is PbsServerData => d != null);
  }

  /** Clients PBS créés paresseusement depuis la config (figée au boot). */
  private pbsClientList(): Array<{ cfg: import('./config.js').PbsConfig; client: import('./pbs-client.js').PbsClient }> {
    if (this.pbsClients == null) {
      this.pbsClients = createPbsClients(this.ctx.config.pbs ?? [], this.ctx.config.tlsRejectUnauthorized);
    }
    return this.pbsClients;
  }

  /**
   * Collecte backups d'un endpoint :
   * 1. jobs (GET /cluster/backup) + définitions de storages (GET /storage léger) ;
   * 2. pour chaque storage à contenu `backup` : liste des fichiers sur CHAQUE
   *    nœud l'exposant (un `local` dir est PAR nœud ; dédup par volid pour les
   *    storages partagés). Tout échec de liste → throw (conservatif) ;
   * 3. tâches vzdump : cache 60 s d'A3 (`getEndpointTasks`) ;
   * 4. guests : dernières resources connues (`st.lastVms`).
   *
   * Storages de type `pbs` (issue #72) : l'API content PVE ne liste RIEN —
   * si le couple serveur+datastore correspond à un serveur PBS supervisé
   * (section `pbs` de clusters.json), les guests PBS (groups → `last-backup`)
   * sont synthétisés en fichiers et fusionnés dans la table ; sans
   * correspondance, repli sur l'API PVE (comportement actuel).
   */
  private async fetchEndpointBackups(st: EndpointState, force = false): Promise<EndpointBackups> {
    const src = st.rt.source;
    const [jobs, defs] = await Promise.all([src.getBackupJobs(), src.getStorageDefs()]);
    const onlineNodes = st.lastNodes.filter((n) => n.online).map((n) => n.node);
    const files: PveBackupFile[] = [];
    const seen = new Set<string>();
    const scanned: string[] = [];
    // Compteurs des tâches de backup PBS 30 j par vmid (colonne « Backups
    // 30 j » de la table fusionnée) — cumulé si plusieurs datastores PBS
    // couvrent le même guest.
    const pbsRuns = new Map<number, PbsTaskCounts>();
    const mergePbsRuns = (tasks: PbsServerData['tasks']) => {
      const nowSec = Math.floor(Date.now() / 1000);
      for (const [key, counts] of pbsBackupCountsByGuest(tasks, nowSec)) {
        const m = /^(?:vm|ct)\/(\d+)$/.exec(key);
        if (m == null) continue;
        const vmid = Number(m[1]);
        const cur = pbsRuns.get(vmid);
        if (cur == null) pbsRuns.set(vmid, { ...counts });
        else {
          cur.ok += counts.ok;
          cur.warn += counts.warn;
          cur.error += counts.error;
          cur.running += counts.running;
        }
      }
    };
    for (const def of defs.filter((d) => d.content.includes('backup'))) {
      if (def.type === 'pbs') {
        const pbsId = pbsServerForStorage(
          def.server,
          this.pbsClientList().map((e) => ({ id: e.cfg.id, url: e.cfg.url })),
        );
        const pdata = pbsId != null ? await this.getPbsServer(pbsId, force) : null;
        const ds = pdata?.datastores.find((d) => d.name === def.datastore);
        if (ds != null) {
          files.push(...pbsGuestsToBackupFiles(def.storage, ds.guests));
          if (pdata != null) mergePbsRuns(pdata.tasks);
          scanned.push(def.storage);
          continue;
        }
        // Pas de serveur PBS supervisé appairé (ou datastore absent) → repli
        // sur l'API content PVE (renvoie [] en pratique pour un storage PBS).
      }
      // Storages dir PAR nœud (`local`…) : scanner tous les nœuds exposants
      // (ou tous les nœuds en ligne si le champ `nodes` est absent).
      const nodes = def.nodes && def.nodes.length > 0 ? def.nodes.filter((n) => onlineNodes.includes(n)) : onlineNodes;
      if (nodes.length === 0) throw new Error(`datastore « ${def.storage} » exposé sur aucun nœud en ligne`);
      for (const node of nodes) {
        const list = await src.getStorageContent(node, def.storage);
        if (list == null) throw new Error(`datastore « ${def.storage} » illisible sur le nœud « ${node} »`);
        for (const f of list) {
          if (seen.has(f.volid)) continue; // storage partagé : même volid vu depuis plusieurs nœuds
          seen.add(f.volid);
          files.push(f);
        }
      }
      scanned.push(def.storage);
    }
    const tasks = await this.getEndpointTasks(st.rt.id);
    return { jobs, states: backupGuestStates(st.lastVms, files, tasks, jobs, pbsRuns), storagesScanned: scanned, fetchedAt: Date.now() };
  }

  /**
   * Archive les FLIPS up/down des nœuds dans le store timeline (piste C1,
   * GitHub #49) — appelé après chaque poll RÉUSSI. Premier tick observé par
   * nœud (clé absente) → état initialisé SANS événement (pas de flip fictif au
   * démarrage). Endpoint down → aucun appel (pas d'observation).
   */
  private recordNodeFlips(endpointId: string, nodes: PveNodeStatus[], now: number): void {
    const store = this.ctx.timeline;
    for (const n of nodes) {
      const key = `${endpointId}/${n.node}`;
      const seen = this.nodeOnlineSeen.get(key);
      this.nodeOnlineSeen.set(key, n.online);
      if (seen === undefined || seen === n.online) continue; // premier tick ou pas de flip
      store?.append({ t: now, kind: 'node', endpointId, node: n.node, online: n.online });
      this.ctx.logger.info(`timeline : nœud « ${n.node} » (${endpointId}) ${n.online ? 'EN LIGNE' : 'HORS LIGNE'}`);
    }
  }

  /**
   * DRF-E1 (plan 52 — D6/D8) — émission des événements `appeared`/`resolved`
   * vers le journal de dérive (delta prev vs current — clé de fusion
   * `driftMergeDiffs` : même path + même `after` persiste ; un `after` modifié
   * = resolved + appeared) ET vers la timeline pour les écarts **CRITIQUES
   * SEULS** (D8 — pas de bruit : medium/low restent dans l'onglet Historique
   * de /drift). Best-effort : ne lève JAMAIS (journal + timeline optionnels —
   * mocks → aucune émission).
   */
  private emitDriftEvents(endpointId: string, prev: DriftDiff[], next: DriftDiff[], t: number): void {
    try {
      const key = (d: DriftDiff) => `${d.path}\u0000${d.after}`;
      const prevKeys = new Set(prev.map(key));
      const nextKeys = new Set(next.map(key));
      const events: DriftEvent[] = [];
      const timeline = (d: DriftDiff, ev: 'appeared' | 'resolved') => {
        // D8 — critiques SEULS dans la timeline (vmid/node pour les filtres).
        if (driftSeverity(d.path, d.category) !== 'crit') return;
        const obj = driftObjectOf(d.path);
        this.ctx.timeline?.append({
          t,
          kind: 'drift',
          endpointId,
          driftPath: d.path,
          driftEvent: ev,
          ...(obj.vmid != null ? { vmid: obj.vmid } : {}),
          ...(d.node ? { node: d.node } : {}),
        });
      };
      for (const d of next) {
        if (!prevKeys.has(key(d))) {
          events.push({ t, endpointId, type: 'appeared', path: d.path, category: d.category, op: d.op, before: d.before, after: d.after });
          timeline(d, 'appeared');
        }
      }
      for (const p of prev) {
        if (!nextKeys.has(key(p))) {
          events.push({ t, endpointId, type: 'resolved', path: p.path, category: p.category, op: p.op, before: p.before, after: p.after });
          timeline(p, 'resolved');
        }
      }
      this.ctx.driftEvents?.append(endpointId, events);
    } catch (err) {
      this.ctx.logger.warn(`config-drift ${endpointId} : émission d'événements impossible — ${(err as Error).message}`);
    }
  }

  /**
   * Dérive de configuration (piste D1, GitHub #50) — snapshot à l'intervalle
   * RÉGLABLE (`ctx.driftConfig` — D8-lite plan 29 : data/drift.json
   * `intervalHours`, défaut 6 h, plancher 15 min) par endpoint, comparé à la
   * baseline :
   * - premier snapshot → **baseline auto** (décision utilisateur 2026-12-11,
   *   pas de diff au démarrage) ;
   * - snapshots suivants → diffs `{path, op, before, after}` (sécrets déjà
   *   hachés par la collecte), journal FUSIONNÉ (D6-lite : `driftMergeDiffs`
   *   — un écart connu conserve son `firstSeenAt`, un écart résolu sort) ;
   * - snapshot vide (endpoint down / rien ne répond) → PAS d'écrasement ;
   * - purge par âge RÉEL des diffs à chaque snapshot (30 j — `purgeAged`
   *   filtre sur `lastSeenAt`, repli `lastSnapshotAt`).
   * Fire-and-forget depuis le tick (le poller n'attend pas la collecte).
   */
  private async driftTick(st: EndpointState, now: number): Promise<void> {
    const store = this.ctx.configDrift;
    if (!store) return;
    const rt = st.rt;
    // Plan 71 (DRF-V2/E2(b)) — acceptation STRICTE auto des fins de fenêtre
    // « planned » (indépendante de l'intervalle de collecte — toujours scan).
    await this.autoAcceptEndedDriftWindows(st, now);
    try {
      const state = store.load(rt.id);
      const intervalMs = this.ctx.driftConfig?.getIntervalMs() ?? DRIFT_SNAPSHOT_INTERVAL_MS;
      if (state.lastSnapshotAt != null && now - state.lastSnapshotAt < intervalMs) return;
      const guests: DriftGuest[] = st.lastVms.map((v) => ({ vmid: v.vmid, node: v.node, type: v.type }));
      // D1 (plan 29) : `prev` = dernier snapshot (ou baseline) — les éléments
      // non lus de ce passage sont repris de `prev` (aucun faux « tout supprimé »).
      // 61 DRF-F1 (plan 61) : catégories désactivées via drift.json.
      const snap = await collectDriftSnapshot(
        { source: rt.source, guests, disabledCategories: this.ctx.driftConfig?.getDisabledCategories?.() },
        now,
        state.lastSnapshot ?? state.baseline,
      );
      if (snap == null) return; // endpoint down / rien ne répond → pas d'écrasement
      store.purgeAged(rt.id, now);
      // D6-lite : la purge peut avoir retiré des diffs figés du fichier — la
      // fusion démarre du journal purgé.
      const purged = store.load(rt.id);
      const next: DriftState = {
        baselineAt: state.baselineAt,
        baseline: state.baseline,
        lastSnapshotAt: snap.collectedAt,
        lastSnapshot: snap,
        diffs: state.diffs,
        // Plan 71 (DRF-V2/E1) — historique borné (plus récent EN DERNIER ;
        // plafond appliqué par le store). Add-only : état legacy sans clé → la
        // clé apparaît ici (premier point d'historique).
        snapshots: [...(state.snapshots ?? []), snap],
      };
      if (state.baseline == null || state.baselineAt == null) {
        next.baseline = snap;
        next.baselineAt = snap.collectedAt;
        next.diffs = [];
        this.ctx.logger.info(`config-drift ${rt.id} : baseline auto-posée (${Object.keys(snap.categories).join(', ')})`);
      } else {
        const raw = driftDiffWithNodeAttribution(state.baseline, snap, guests);
        // DRF-C/C2 (plan 33) — exclusions `drift.json` (hot-reload) : les écarts
        // exclus ne sont PAS journalisés (le nombre d'écarts peut baisser — les
        // anciens exclus du journal disparaissent au tick suivant : driftMergeDiffs
        // ne conserve que ce que `current` reconfirme).
        const exclusions = this.ctx.driftConfig?.getExclusions() ?? [];
        const raw2 = driftFilterExcluded(raw, exclusions);
        next.diffs = driftMergeDiffs(purged.diffs, raw2, snap.collectedAt);
        // DRF-E2 (plan 52 — D10) — marquage « planifié » : écart dont firstSeenAt
        // tombe dans une fenêtre de maintenance ACTIVE (scope cluster, même
        // endpoint, effet drift:'planned' strict). Aucune fenêtre candidate →
        // marques RETIRÉES (fenêtre expirée → l'écart redevient compté).
        next.diffs = markPlannedDiffs(next.diffs, this.ctx.maintenance?.list() ?? [], now, rt.id);
        if (next.diffs.length > 0) {
          this.ctx.logger.info(`config-drift ${rt.id} : ${next.diffs.length} écart(s) vs baseline`);
        }
      }
      store.save(rt.id, next);
      // DRF-E1 (plan 52 — D6/D8) — événements appeared/resolved (delta du
      // journal) + timeline des écarts CRITIQUES. Baseline auto-posée = PAS
      // d'événements de dérive (la référence est posée, pas un changement).
      if (state.baseline != null && state.baselineAt != null) {
        this.emitDriftEvents(rt.id, purged.diffs, next.diffs, snap.collectedAt);
      }
    } catch (err) {
      this.ctx.logger.warn(`config-drift ${rt.id} : snapshot impossible — ${(err as Error).message}`);
    }
  }

  /**
   * État de dérive d'un endpoint (route GET /api/config-drift + métrique
   * `config_drift` du moteur). `node` filtre les diffs de config VM sur le
   * nœud (les diffs hors VM — sans attribution — sont exclus du décompte
   * nœud, comptés uniquement au niveau cluster).
   *
   * DRF-C/C2 (plan 33) — les exclusions `drift.json` sont appliquées EN LECTURE
   * (effet immédiat au hot-reload, sans attendre le tick suivant) : UI et
   * métrique d'alarme voient le même décompte filtré. `diffTotal` (total
   * pré-troncature) devient le total POST-exclusion quand le filtre retire
   * quelque chose — borne honnête (le pré-troncature post-exclusion n'est pas
   * reconnecté au moment de la lecture).
   */
  getEndpointDrift(endpointId: string, node?: string): DriftState {
    const st = this.ctx.configDrift?.load(endpointId) ?? driftEmptyState();
    if (node != null && node !== '') st.diffs = st.diffs.filter((d) => d.node === node);
    const exclusions = this.ctx.driftConfig?.getExclusions() ?? [];
    if (exclusions.length > 0) {
      const before = st.diffs.length;
      st.diffs = driftFilterExcluded(st.diffs, exclusions);
      if (st.diffs.length !== before) st.diffTotal = st.diffs.length;
    }
    return st;
  }

  /**
   * Réinitialise la baseline de dérive d'un endpoint (route
   * POST /api/admin/config-drift/baseline — piste D1, GitHub #50) : collecte
   * un snapshot FRAÎSCH et le pose en baseline (diffs purgés). Endpoint down /
   * rien ne répond → `ok: false` (la baseline existante n'est PAS écrasée).
   */
  async resetDriftBaseline(endpointId: string): Promise<{ ok: boolean; message: string }> {
    const store = this.ctx.configDrift;
    if (!store) return { ok: false, message: 'store config-drift indisponible' };
    const st = this.states.get(endpointId);
    if (!st) return { ok: false, message: `endpoint « ${endpointId} » inconnu` };
    const now = Date.now();
    const guests: DriftGuest[] = st.lastVms.map((v) => ({ vmid: v.vmid, node: v.node, type: v.type }));
    // D1 (plan 29) : `prev` = dernier snapshot (ou baseline) — une catégorie en
    // échec pendant la remise à zéro est REPRISE (baseline complète) plutôt que
    // omise (qui parserait en « catégorie supprimée » au prochain écart).
    const prevState = store.load(endpointId);
    const snap = await collectDriftSnapshot(
      // 61 DRF-F1 (plan 61) : catégories désactivées via drift.json.
      { source: st.rt.source, guests, disabledCategories: this.ctx.driftConfig?.getDisabledCategories?.() },
      now,
      prevState.lastSnapshot ?? prevState.baseline,
    );
    if (snap == null) return { ok: false, message: 'endpoint injoignable ou aucune réponse — baseline non modifiée' };
    store.purgeAged(endpointId, now);
    store.save(endpointId, {
      baselineAt: snap.collectedAt,
      baseline: snap,
      lastSnapshotAt: snap.collectedAt,
      lastSnapshot: snap,
      diffs: [],
      // Plan 71 (DRF-V2/E1) — la baseline réinitialisée EST un point d'historique.
      snapshots: [...(prevState.snapshots ?? []), snap],
    });
    this.ctx.logger.info(`config-drift ${endpointId} : baseline réinitialisée (${Object.keys(snap.categories).join(', ')})`);
    return { ok: true, message: `baseline posée (${Object.keys(snap.categories).join(', ')})` };
  }

  /**
   * D8-lite (plan 29) — instantané À LA DEMANDE (route POST
   * /api/admin/config-drift/snapshot, admin + audit HMAC) : prend un
   * snapshot FRAIS SANS toucher la référence (baseline conservée). Premier
   * instantané (pas de baseline) → baseline auto-posée comme driftTick
   * (message explicite). N'applique PAS l'intervalle périodique (requête
   * admin explicite). Endpoint down / rien ne répond → `ok: false` (état
   * inchangé, comme `resetDriftBaseline`).
   */
  async takeDriftSnapshot(endpointId: string): Promise<{ ok: boolean; message: string; diffCount?: number }> {
    const store = this.ctx.configDrift;
    if (!store) return { ok: false, message: 'store config-drift indisponible' };
    const st = this.states.get(endpointId);
    if (!st) return { ok: false, message: `endpoint « ${endpointId} » inconnu` };
    const now = Date.now();
    const guests: DriftGuest[] = st.lastVms.map((v) => ({ vmid: v.vmid, node: v.node, type: v.type }));
    // D1 (plan 29) : `prev` = dernier snapshot (ou baseline) — reprise des
    // éléments non lus (aucun faux « tout supprimé »).
    const prevState = store.load(endpointId);
    const snap = await collectDriftSnapshot(
      // 61 DRF-F1 (plan 61) : catégories désactivées via drift.json.
      { source: st.rt.source, guests, disabledCategories: this.ctx.driftConfig?.getDisabledCategories?.() },
      now,
      prevState.lastSnapshot ?? prevState.baseline,
    );
    if (snap == null) return { ok: false, message: 'endpoint injoignable ou aucune réponse — instantané non pris' };
    store.purgeAged(endpointId, now);
    const purged = store.load(endpointId);
    const next: DriftState = {
      baselineAt: prevState.baselineAt,
      baseline: prevState.baseline,
      lastSnapshotAt: snap.collectedAt,
      lastSnapshot: snap,
      diffs: prevState.diffs,
      // Plan 71 (DRF-V2/E1) — « Vérifier maintenant » = point d'historique.
      snapshots: [...(prevState.snapshots ?? []), snap],
    };
    let message: string;
    if (prevState.baseline == null || prevState.baselineAt == null) {
      // D8-lite : pas de baseline → auto-posée comme driftTick (message explicite).
      next.baseline = snap;
      next.baselineAt = snap.collectedAt;
      next.diffs = [];
      message = `instantané pris — première collecte : baseline auto-posée (${Object.keys(snap.categories).join(', ')}), aucun écart au démarrage`;
    } else {
      const raw = driftDiffWithNodeAttribution(prevState.baseline, snap, guests);
      // DRF-C/C2 — exclusions `drift.json` (même décompte que driftTick).
      const raw2 = driftFilterExcluded(raw, this.ctx.driftConfig?.getExclusions() ?? []);
      next.diffs = driftMergeDiffs(purged.diffs, raw2, snap.collectedAt);
      // DRF-E2 (plan 52 — D10) — même marquage « planifié » que driftTick
      // (snapshot à la demande = état recalculé ; fenêtre expirée → marques
      // retirées, l'écart redevient compté).
      next.diffs = markPlannedDiffs(next.diffs, this.ctx.maintenance?.list() ?? [], now, endpointId);
      message = `instantané pris — ${next.diffs.length} écart(s) vs baseline`;
    }
    store.save(endpointId, next);
    // DRF-E1 (plan 52 — D6/D8) — même émission que driftTick (snapshot à la
    // demande = transition d'état du journal) ; baseline auto = pas d'événement.
    if (prevState.baseline != null && prevState.baselineAt != null) {
      this.emitDriftEvents(endpointId, purged.diffs, next.diffs, snap.collectedAt);
    }
    this.ctx.logger.info(`config-drift ${endpointId} : instantané à la demande (${Object.keys(snap.categories).join(', ')})`);
    return { ok: true, message, diffCount: next.diffs.length };
  }

  /**
   * Plan 71 (DRF-V2/E2(b) — décision utilisateur 2026-12-29) — acceptation
   * STRICTE automatique en fin de fenêtre de maintenance « planned ».
   *
   * Pour chaque fenêtre `scope:'cluster'` + `effects.drift === 'planned'` (même
   * endpoint) TERMINÉE depuis le dernier scan (`end ∈ (scannedAt, now]`), jamais
   * traitée : les diffs du journal dont `firstSeenAt ∈ [start, end)` ET encore
   * marqués `planned` (double condition STRICTE) sont acceptés via
   * `acceptDriftPaths` (réécriture baseline CES chemins uniquement) + audit
   * dédié `config-drift.auto-accept` (acteur système).
   *
   * Garde-fous (le « (b) ») : fenêtre sans effet `planned` → RIEN ; écart dont
   * `firstSeenAt` hors fenêtre → reste humain ; écart résolu → absent du journal,
   * rien à accepter. Idempotence : Set<windowId> en mémoire + `acceptDriftPaths`
   * idempotent lui-même (chemins déjà dans la baseline → skipped). Le scan
   * démarre AU DÉMARRAGE DU PROCESS (une fenêtre terminée avant ne est PAS
   * acceptée rétroactivement — honnête) ; endpoint down au scan → l'acceptation
   * se fait au tick suivant réussi (la condition `firstSeenAt` protège toujours).
   * Ne lève JAMAIS (fire-and-forget du tick, comme la collecte).
   */
  private async autoAcceptEndedDriftWindows(st: EndpointState, now: number): Promise<void> {
    const store = this.ctx.configDrift;
    if (!store) return;
    const endpointId = st.rt.id;
    // Premier scan de cet endpoint = instantation du process (pas de fenêtre
    // antérieure acceptée rétroactivement).
    const from = this.driftAutoAcceptScanAt.get(endpointId) ?? this.processStartedAt;
    this.driftAutoAcceptScanAt.set(endpointId, now);
    const windows = this.ctx.maintenance?.list() ?? [];
    const ended = windows.filter(
      (w) =>
        w.scope === 'cluster' &&
        w.effects?.drift === 'planned' &&
        w.endpointId === endpointId &&
        w.end <= now &&
        w.end > from &&
        !this.driftAutoAcceptProcessed.has(w.id),
    );
    for (const w of ended) {
      this.driftAutoAcceptProcessed.add(w.id);
      try {
        const state = store.load(endpointId);
        const targets = state.diffs.filter(
          (d) => d.planned === true && d.firstSeenAt != null && d.firstSeenAt >= w.start && d.firstSeenAt < w.end,
        );
        if (targets.length === 0) {
          this.ctx.logger.info(`config-drift ${endpointId} : fenêtre « ${w.motif} » terminée — aucun écart planned dans la fenêtre, rien à accepter`);
          continue;
        }
        const res = await this.acceptDriftPaths(
          endpointId,
          targets.map((d) => d.path),
          { id: 'system', username: 'system' },
          `acceptation auto — fenêtre « ${w.motif} »${w.ticket ? ` (${w.ticket})` : ''}`,
        );
        if (!res.ok) {
          this.ctx.logger.warn(`config-drift ${endpointId} : acceptation auto fenêtre « ${w.motif} » en échec — ${res.message}`);
          continue;
        }
        this.ctx.auth.audit.append(
          { id: 'system', username: 'system' },
          'config-drift.auto-accept',
          endpointId,
          { windowId: w.id, paths: targets.length, applied: res.applied?.length ?? 0, skipped: res.skipped?.length ?? 0 },
        );
        this.ctx.logger.info(
          `config-drift ${endpointId} : acceptation auto — fenêtre « ${w.motif} » terminée, ${res.applied?.length ?? 0} écart(s) planned accepté(s)`,
        );
      } catch (err) {
        this.ctx.logger.warn(`config-drift ${endpointId} : acceptation auto fenêtre « ${w.motif} » impossible — ${(err as Error).message}`);
      }
    }
  }

  /**
   * DRF-C/C1 (plan 33 vague 3 — spec 11 §C) — acceptation À L'UNITÉ : applique
   * la valeur actuelle (DU DERNIER SNAPSHOT — celle que l'admin a reviewée dans
   * l'UI, pas une collecte fraîche) sur les seuls `paths` demandés dans la
   * référence (`driftApplyToBaseline`, pur). Les écarts acceptés sont retirés du
   * journal immédiatement (retour visuel direct) ; la référence évolue SANS
   * perte d'historique (baselineAt posé à l'instant de l'acceptation).
   *
   * Journal « accepté » (auteur + commentaire, rétention bornée) + audit HMAC
   * côté route. Aucune collecte PVE (lecture seule du snapshot stocké) — l'opération
   * fonctionne même endpoint injoignable AU MOMENT DE L'ACCEPTATION.
   */
  async acceptDriftPaths(
    endpointId: string,
    paths: string[],
    actor: { id: string; username: string },
    comment: string | null,
  ): Promise<{ ok: boolean; message: string; applied?: string[]; skipped?: Array<{ path: string; reason: string }> }> {
    const store = this.ctx.configDrift;
    if (!store) return { ok: false, message: 'store config-drift indisponible' };
    const st = this.states.get(endpointId);
    if (!st) return { ok: false, message: `endpoint « ${endpointId} » inconnu` };
    const prevState = store.load(endpointId);
    if (prevState.baseline == null || prevState.baselineAt == null) {
      return { ok: false, message: 'aucune référence (baseline) pour cet endpoint — posez-la d’abord' };
    }
    const current = prevState.lastSnapshot;
    if (current == null) {
      return { ok: false, message: 'aucun instantané — aucun écart à accepter' };
    }
    const { baseline, outcome } = driftApplyToBaseline(prevState.baseline, current, paths);
    // Retrait immédiat des écarts acceptés du journal (même path = même écart).
    const appliedSet = new Set(outcome.applied);
    const diffs = prevState.diffs.filter((d) => !appliedSet.has(d.path));
    const now = Date.now();
    store.save(endpointId, {
      baselineAt: now, // la référence a évolué — horodatée à l'acceptation
      baseline,
      lastSnapshotAt: prevState.lastSnapshotAt,
      lastSnapshot: current,
      diffs,
      // Plan 71 (DRF-V2/E1) — PRÉSERVER l'historique borné (sinon chaque
      // acceptation effacerait les snapshots du fichier au save suivant).
      ...(prevState.snapshots != null ? { snapshots: prevState.snapshots } : {}),
    });
    this.ctx.driftAccepts?.append({
      at: now,
      endpointId,
      actorId: actor.id,
      username: actor.username,
      comment,
      paths,
      applied: outcome.applied,
      skipped: outcome.skipped,
    });
    // DRF-E1 (plan 52 — D6) — DOUBLE écriture « accepted » vers le journal
    // d'événements de dérive (`DriftAcceptJournal` reste INCHANGÉ — compat
    // rollback) : un événement par écart appliqué, avec ses métadonnées.
    const acceptedEvents: DriftEvent[] = [];
    for (const p of outcome.applied) {
      const d = prevState.diffs.find((x) => x.path === p);
      if (d == null) continue;
      acceptedEvents.push({
        t: now,
        endpointId,
        type: 'accepted',
        path: d.path,
        category: d.category,
        op: d.op,
        before: d.before,
        after: d.after,
        author: actor.username,
        ...(comment != null ? { comment } : {}),
      });
    }
    this.ctx.driftEvents?.append(endpointId, acceptedEvents);
    this.ctx.logger.info(
      `config-drift ${endpointId} : ${outcome.applied.length} écart(s) accepté(s) dans la référence par ${actor.username}` +
        (outcome.skipped.length > 0 ? ` (${outcome.skipped.length} ignoré(s))` : ''),
    );
    return {
      ok: true,
      message:
        `${outcome.applied.length} écart(s) accepté(s) dans la référence` +
        (outcome.skipped.length > 0 ? ` — ${outcome.skipped.length} ignoré(s) (chaîne absente ou hors périmètre)` : ''),
      applied: outcome.applied,
      skipped: outcome.skipped,
    };
  }

  /**
   * ZFS ARC max par nœud pour l'audit (check `zfs_arc_max`) — cache 5 min. Lit la
   * table Telegraf `zfs` (arcstats_c_max, quasi statique) sur une fenêtre de 1 h ;
   * la RAM vient du poll courant (nodeHealth). Pas de données (agent non déployé)
   * → `[]` (le check n'a rien à signaler).
   */
  private async getAuditZfsArc(st: EndpointState, nodes: NodeHealth[]): Promise<AuditZfsArc[]> {
    const cached = this.zfsArcCache.get(st.rt.id);
    if (cached && Date.now() - cached.at < AUDIT_ZFSARC_TTL_MS) return cached.zfsArc;
    const influx = this.ctx.influx;
    let zfsArc: AuditZfsArc[] = [];
    if (influx.enabled && !this.ctx.config.mock && nodes.length > 0) {
      try {
        const inList = nodes.map((n) => `'${n.node.replace(/'/g, "''")}'`).join(', ');
        const rows = await influx.querySql<Record<string, string | number | null>>(
          influx.rawDb,
          `SELECT node, max(arcstats_c_max) AS arc_max
           FROM zfs
           WHERE node IN (${inList}) AND time >= now() - INTERVAL '1 hour'
           GROUP BY node`,
        );
        const memByNode = new Map(nodes.map((n) => [n.node, n.memTotalBytes ?? 0]));
        zfsArc = rows
          .map((r) => ({ node: String(r.node), arcMaxBytes: Number(r.arc_max) || 0, memTotalBytes: memByNode.get(String(r.node)) ?? 0 }))
          .filter((z) => z.arcMaxBytes > 0 && z.memTotalBytes > 0);
      } catch (err) {
        // Table absente (agent non déployé) = état attendu → silencieux.
        const msg = (err as Error).message;
        if (!/not found/i.test(msg)) {
          this.ctx.logger.warn(`zfs (audit) : lecture InfluxDB échouée pour ${st.rt.id} (${msg})`);
        }
      }
    }
    this.zfsArcCache.set(st.rt.id, { at: Date.now(), zfsArc });
    return zfsArc;
  }

  /**
   * SMART des disques pour l'audit (checks `disk_errors`/`disk_service_life`) —
   * cache 5 min. Lit la table Telegraf `smart_device` (dernier point par
   * (node, device), fenêtre 1 h) sur les nœuds de l'endpoint. Pas de données
   * (agent non déployé) → `[]` (les checks n'ont rien à signaler).
   */
  private async getAuditSmartDisks(st: EndpointState, nodes: NodeHealth[]): Promise<AuditSmartDisk[]> {
    const cached = this.smartDiskCache.get(st.rt.id);
    if (cached && Date.now() - cached.at < AUDIT_SMART_TTL_MS) return cached.smartDisks;
    const influx = this.ctx.influx;
    let smartDisks: AuditSmartDisk[] = [];
    if (influx.enabled && !this.ctx.config.mock && nodes.length > 0) {
      try {
        const inList = nodes.map((n) => `'${n.node.replace(/'/g, "''")}'`).join(', ');
        // Robuste au schéma : les attributs détaillés peuvent être absents selon la
        // config du plugin smart (prod = résumé de santé sans reallocated_sectors_count).
        const rows = await querySchemaTolerant<Record<string, string | number | null>>(
          (cols) =>
            influx.querySql(
              influx.rawDb,
              `SELECT ${cols.join(', ')} FROM smart_device
               WHERE node IN (${inList}) AND time >= now() - INTERVAL '1 hour'
               ORDER BY time DESC`,
            ),
          ['node', 'device', 'model', 'health_ok', 'reallocated_sectors_count', 'pending_sector_count', 'uncorrectable_sector_count', 'udma_crc_errors', 'percentage_used'],
          ['node', 'device', 'model', 'health_ok'],
        );
        const map = new Map<string, AuditSmartDisk>();
        for (const r of rows) {
          const key = `${r.node}/${r.device}`;
          if (map.has(key)) continue;
          map.set(key, {
            node: String(r.node ?? ''),
            device: String(r.device ?? ''),
            model: (r.model as string) ?? null,
            // NULL (pas de SMART : disque virtuel / RAID) → null (inconnu), pas false.
            healthOk: r.health_ok == null ? null : Boolean(r.health_ok),
            reallocatedSectors: (r.reallocated_sectors_count as number) ?? null,
            pendingSectors: (r.pending_sector_count as number) ?? null,
            uncorrectableSectors: (r.uncorrectable_sector_count as number) ?? null,
            udmaCrcErrors: (r.udma_crc_errors as number) ?? null,
            percentageUsed: (r.percentage_used as number) ?? null,
          });
        }
        smartDisks = [...map.values()];
      } catch (err) {
        // Table absente (agent non déployé) = état attendu → silencieux.
        const msg = (err as Error).message;
        if (!/not found/i.test(msg)) {
          this.ctx.logger.warn(`smart_device (audit) : lecture InfluxDB échouée pour ${st.rt.id} (${msg})`);
        }
      }
    }
    this.smartDiskCache.set(st.rt.id, { at: Date.now(), smartDisks });
    return smartDisks;
  }

  /**
   * Unités systemd en échec pour l'audit (check `failed_units`) — cache 5 min.
   * Lit la table Telegraf `systemd_units` (SEULES les vraies alertes :
   * `active='failed'` ou `load='error'` — jamais `sub='dead'`, état de repos
   * normal), dernier point par (node, name), fenêtre 1 h.
   */
  private async getAuditFailedUnits(st: EndpointState, nodes: NodeHealth[]): Promise<AuditFailedUnit[]> {
    const cached = this.failedUnitCache.get(st.rt.id);
    if (cached && Date.now() - cached.at < AUDIT_UNITS_TTL_MS) return cached.failedUnits;
    const influx = this.ctx.influx;
    let failedUnits: AuditFailedUnit[] = [];
    if (influx.enabled && !this.ctx.config.mock && nodes.length > 0) {
      try {
        const inList = nodes.map((n) => `'${n.node.replace(/'/g, "''")}'`).join(', ');
        const rows = await influx.querySql<Record<string, string | number | null>>(
          influx.rawDb,
          `SELECT node, name
           FROM systemd_units
           WHERE node IN (${inList}) AND time >= now() - INTERVAL '1 hour'
             AND (active = 'failed' OR load = 'error')
           ORDER BY time DESC`,
        );
        const map = new Map<string, AuditFailedUnit>();
        for (const r of rows) {
          const key = `${r.node}/${r.name}`;
          if (map.has(key)) continue;
          map.set(key, { node: String(r.node ?? ''), name: String(r.name ?? '') });
        }
        failedUnits = [...map.values()];
      } catch (err) {
        const msg = (err as Error).message;
        if (!/not found/i.test(msg)) {
          this.ctx.logger.warn(`systemd_units (audit) : lecture InfluxDB échouée pour ${st.rt.id} (${msg})`);
        }
      }
    }
    this.failedUnitCache.set(st.rt.id, { at: Date.now(), failedUnits });
    return failedUnits;
  }

  /**
   * Nœuds avec un redémarrage en attente pour l'audit (check `pending_reboot`) —
   * cache 5 min. Lit la table Telegraf `reboot_pending` (script exec,
   * `pending=1` si /var/run/reboot-required existe), dernier point par nœud,
   * fenêtre 1 h. Ne renvoie QUE les nœuds en attente.
   */
  private async getAuditReboot(st: EndpointState, nodes: NodeHealth[]): Promise<AuditRebootPending[]> {
    const cached = this.rebootCache.get(st.rt.id);
    if (cached && Date.now() - cached.at < AUDIT_REBOOT_TTL_MS) return cached.rebootPending;
    const influx = this.ctx.influx;
    let rebootPending: AuditRebootPending[] = [];
    if (influx.enabled && !this.ctx.config.mock && nodes.length > 0) {
      try {
        const inList = nodes.map((n) => `'${n.node.replace(/'/g, "''")}'`).join(', ');
        const rows = await influx.querySql<Record<string, string | number | null>>(
          influx.rawDb,
          `SELECT node, pending
           FROM reboot_pending
           WHERE node IN (${inList}) AND time >= now() - INTERVAL '1 hour'
           ORDER BY time DESC`,
        );
        const map = new Map<string, number>();
        for (const r of rows) {
          const key = String(r.node ?? '');
          if (map.has(key)) continue;
          map.set(key, Number(r.pending) || 0);
        }
        rebootPending = [...map.entries()].filter(([, p]) => p === 1).map(([node]) => ({ node }));
      } catch (err) {
        const msg = (err as Error).message;
        if (!/not found/i.test(msg)) {
          this.ctx.logger.warn(`reboot_pending (audit) : lecture InfluxDB échouée pour ${st.rt.id} (${msg})`);
        }
      }
    }
    this.rebootCache.set(st.rt.id, { at: Date.now(), rebootPending });
    return rebootPending;
  }

  /**
   * Mises à jour de sécurité en attente pour l'audit (check `security_updates`)
   * — cache 5 min. Lit la table Telegraf `security_updates` (script exec,
   * `updates` = nb de paquets de sécurité en attente), dernier point par nœud,
   * fenêtre 1 h.
   */
  private async getAuditUpdates(st: EndpointState, nodes: NodeHealth[]): Promise<AuditSecurityUpdates[]> {
    const cached = this.updatesCache.get(st.rt.id);
    if (cached && Date.now() - cached.at < AUDIT_UPDATES_TTL_MS) return cached.securityUpdates;
    const influx = this.ctx.influx;
    let securityUpdates: AuditSecurityUpdates[] = [];
    if (influx.enabled && !this.ctx.config.mock && nodes.length > 0) {
      try {
        const inList = nodes.map((n) => `'${n.node.replace(/'/g, "''")}'`).join(', ');
        const rows = await influx.querySql<Record<string, string | number | null>>(
          influx.rawDb,
          `SELECT node, updates
           FROM security_updates
           WHERE node IN (${inList}) AND time >= now() - INTERVAL '1 hour'
           ORDER BY time DESC`,
        );
        const map = new Map<string, number>();
        for (const r of rows) {
          const key = String(r.node ?? '');
          if (map.has(key)) continue;
          map.set(key, Number(r.updates) || 0);
        }
        securityUpdates = [...map.entries()].map(([node, count]) => ({ node, count }));
      } catch (err) {
        const msg = (err as Error).message;
        if (!/not found/i.test(msg)) {
          this.ctx.logger.warn(`security_updates (audit) : lecture InfluxDB échouée pour ${st.rt.id} (${msg})`);
        }
      }
    }
    this.updatesCache.set(st.rt.id, { at: Date.now(), securityUpdates });
    return securityUpdates;
  }

  /**
   * Certificats TLS pour l'audit (check `certificate_expiry`) — cache 30 min.
   * Sonde le certificat présenté par chaque nœud (IP du poll courant) + l'URL
   * primaire (si son host n'est pas une IP de nœud — ex. nom DNS / VIP).
   * `[]` (mock, endpoint down, sondes en échec) mis en cache — pas de faux
   * positifs : un endpoint injoignable est déjà alerté ailleurs.
   */
  private async getAuditCerts(st: EndpointState, nodes: NodeHealth[]): Promise<AuditCert[]> {
    const cached = this.certCache.get(st.rt.id);
    if (cached && Date.now() - cached.at < AUDIT_CERT_TTL_MS) return cached.certificates;
    let certificates: AuditCert[] = [];
    if (!this.ctx.config.mock) {
      const port = (() => {
        try {
          return new URL(st.rt.url).port || '443';
        } catch {
          return '443';
        }
      })();
      const nodeIps = new Set(nodes.map((n) => n.ip).filter((ip): ip is string => Boolean(ip)));
      const targets: Array<{ url: string; node: string | null }> = nodes
        .filter((n) => n.ip)
        .map((n) => ({ url: `https://${n.ip}:${port}`, node: n.node }));
      // URL primaire : ajoutée seulement si son host n'est pas une IP de nœud
      // (sinon doublon du même certificat — ex. URL primaire = IP du nœud).
      const primaryHost = (() => {
        try {
          return new URL(st.rt.url).hostname;
        } catch {
          return '';
        }
      })();
      if (primaryHost && !nodeIps.has(primaryHost)) targets.push({ url: st.rt.url, node: null });
      certificates = (
        await Promise.all(
          targets.map(async (t) => {
            const info = await probeTlsCert(t.url);
            return info
              ? { node: t.node, url: t.url, daysLeft: info.daysLeft, validTo: info.validTo, subjectCn: info.subjectCn, selfSigned: info.selfSigned }
              : null;
          }),
        )
      ).filter((c): c is AuditCert => c !== null);
    }
    this.certCache.set(st.rt.id, { at: Date.now(), certificates });
    return certificates;
  }

  /**
   * Drifts horloge par nœud pour l'audit (check `time_synchronisation`) —
   * cache 5 min. Sonde le header `Date` de l'API de chaque nœud (source
   * `probeNtpDrift`, absente des mocks). `[]` (mock, pas d'IP, endpoint down)
   * mis en cache.
   */
  private async getAuditNtpDrift(st: EndpointState, nodes: NodeHealth[]): Promise<AuditNtpDrift[]> {
    const cached = this.ntpCache.get(st.rt.id);
    if (cached && Date.now() - cached.at < AUDIT_NTP_TTL_MS) return cached.ntpDrift;
    let ntpDrift: AuditNtpDrift[] = [];
    if (!this.ctx.config.mock && typeof st.rt.source.probeNtpDrift === 'function') {
      ntpDrift = (
        await Promise.all(
          nodes
            .filter((n) => n.ip)
            .map(async (n) => {
              const driftMs = await st.rt.source.probeNtpDrift!(n.ip as string);
              return driftMs != null ? { node: n.node, driftMs } : null;
            }),
        )
      ).filter((d): d is AuditNtpDrift => d !== null);
    }
    this.ntpCache.set(st.rt.id, { at: Date.now(), ntpDrift });
    return ntpDrift;
  }

  /** Poll un endpoint ; en cas d'échec, conserve le dernier snapshot connu. */
  private async pollEndpoint(st: EndpointState): Promise<EndpointSnapshot> {
    const { rt } = st;
    try {
      // Latence du poll PVE principal (piste G5, GitHub #55) — mur du Promise.all
      // des appels API du tick (= latence endpoint la plus défavorable : le plus
      // lent des appels). Complète apiVia (qui a servi) par « combien de temps ».
      const pollT0 = Date.now();
      const [cluster, vms, storagesRaw, haProbe] = await Promise.all([
        rt.source.getNodes(),
        rt.source.getResources(),
        rt.source.getStorage(),
        rt.source.getHaStates?.() ?? Promise.resolve(HA_PROBE_UNAVAILABLE),
      ]);
      const apiLatencyMs = Date.now() - pollT0;
      const nodes = cluster.nodes;
      let storages = storagesRaw;
      let cephPayload: CephPayloadV2 | null = null;
      const rbdEnrichment = await enrichRbdStorageWithCeph(this.ctx, {
        nodes: nodes.map((n) => n.node),
        endpointId: rt.id,
      }, storagesRaw);
      storages = rbdEnrichment.storages;
      cephPayload = rbdEnrichment.payload;
      // Latences par nœud du poll courant (G5, GitHub #55) — vide si la source
      // ne les mesure pas (mock).
      const nodeLatencies = rt.source.getNodeLatencies?.() ?? new Map<string, number>();

      // Réchauffage BACKGROUND des données agent (fsinfo/osinfo/interfaces) — source unique
      // partagée avec la route proxmox-inventory. `void` (hors du tick) + single-flight : le
      // tick ne bloque JAMAIS derrière un appel agent, quelle que soit la taille du parc.
      void this.refreshAgentData(rt, vms);

      // Réchauffage BACKGROUND des snapshots (check `stuck_snapshots`, TTL 1 h) —
      // un appel API par VM, une fois par heure, hors du tick.
      void this.refreshSnapshotData(rt, vms);

      // Réchauffage BACKGROUND de la PSI par VM (piste E6, TTL 60 s) — un appel
      // status/current par VM par minute, hors du tick.
      void this.refreshPsiData(rt, vms);

      // Allocations VMs (templates exclus) : par nœud et au total — ratios de surallocation
      const allocVms = vms.filter((v) => !v.template);
      const cpuAllocByNode = new Map<string, number>();
      const ramAllocByNode = new Map<string, number>();
      for (const v of allocVms) {
        cpuAllocByNode.set(v.node, (cpuAllocByNode.get(v.node) ?? 0) + (v.cpuAlloc ?? 0));
        ramAllocByNode.set(v.node, (ramAllocByNode.get(v.node) ?? 0) + (v.maxmem ?? 0));
      }
      const totalCpuAlloc = allocVms.reduce((s, v) => s + (v.cpuAlloc ?? 0), 0);
      const totalRamAlloc = allocVms.reduce((s, v) => s + (v.maxmem ?? 0), 0);
      const totalDiskAlloc = allocVms.reduce((s, v) => s + (v.maxdisk ?? 0), 0);
      // Allocation de disques VM par datastore (Σ `size=` de la config, jointe en cache 1 h) —
      // base de la cartographie et du ratio thin. Une VM multi-disques compte sur chacun.
      const diskAllocMap = new Map<string, number>();
      for (const v of allocVms) for (const d of v.disks ?? []) diskAllocMap.set(d.storage, (diskAllocMap.get(d.storage) ?? 0) + d.sizeBytes);
      const diskAllocByStorage: StorageDiskAlloc[] = [...diskAllocMap.entries()].map(([storage, allocatedBytes]) => ({ storage, allocatedBytes }));

      const nodeHealth = nodes.map((n) => {
        // Le champ `cpu` du status nœud est déjà une fraction 0–1 du CPU total
        // (pas des unités de cœur) → on ne divise PAS par n.cpus.
        const cpuPct = n.online ? (n.cpu ?? 0) * 100 : 0;
        const ramPct = n.online && n.memTotal ? ((n.memUsed ?? 0) / n.memTotal) * 100 : 0;
        const diskPct = n.online && n.rootfsTotal ? ((n.rootfsUsed ?? 0) / n.rootfsTotal) * 100 : 0;
        return {
          node: n.node,
          online: n.online,
          siteId: rt.sites.find((s) => s.nodes.includes(n.node))?.id ?? null,
          cpuPct: round1(cpuPct),
          ramPct: round1(ramPct),
          diskPct: round1(diskPct),
          uptimeSec: n.uptime,
          severity: !n.online ? 'crit' : usageSeverity(Math.max(cpuPct, ramPct, diskPct), this.ctx.config.overcommit),
          ip: n.ip,
          cpus: n.cpus,
          memUsedBytes: n.memUsed,
          memTotalBytes: n.memTotal,
          rootfsUsedBytes: n.rootfsUsed,
          rootfsTotalBytes: n.rootfsTotal,
          loadavg: n.loadavg,
          version: n.version,
          cpuAllocCores: cpuAllocByNode.get(n.node) ?? 0,
          ramAllocBytes: ramAllocByNode.get(n.node) ?? 0,
          // État HA (CRM + LRM) — null si HA indisponible ; état `off` si le HA
          // manager répond mais qu'aucun nœud n'est membre (badge « HA désactivé »).
          ha: resolveNodeHa(n.node, haProbe),
          // Latence /nodes/{n}/status du poll courant (G5, GitHub #55) — null si
          // nœud hors ligne, en échec ou source sans mesure (mock).
          apiLatencyMs: n.online ? nodeLatencies.get(n.node) ?? null : null,
        } satisfies NodeHealth;
      });

      const online = nodes.filter((n) => n.online);
      const totalCpus = online.reduce((s, n) => s + (n.cpus ?? 0), 0);
      // `n.cpu` est une fraction 0–1 → conversion en unités de cœur (× cpus)
      const usedCpus = online.reduce((s, n) => s + (n.cpu ?? 0) * (n.cpus ?? 0), 0);
      const totalRam = online.reduce((s, n) => s + (n.memTotal ?? 0), 0);
      const usedRam = online.reduce((s, n) => s + (n.memUsed ?? 0), 0);
      // Hiérarchie iSCSI → LVM : le LUN iSCSI est le volume physique compté ; ses VG enfants
      // (listés dans `duplicateOf` du LUN) sont exclus des sommes — sinon le volume est compté
      // deux fois (LUN + VG). C'est l'inverse de l'ancien dédoublonnage (on comptait le VG et
      // on écartait le LUN) : on compte désormais le LUN, on écarte les VG enfants.
      const childVgNames = new Set(storages.flatMap((s) => s.duplicateOf ?? []));
      // Taille d'autorité des LUN (config storage-volumes.json) : appliquée aux totaux iSCSI
      // avant les sommes — un LUN sans taille connue reste une borne basse (Σ VG).
      const lunSizes = this.ctx.config.lunSizes;
      const storagesWithLun = storages.map((s) => (s.type === 'iscsi' && lunSizes[s.storage] ? { ...s, total: lunSizes[s.storage] } : s));
      const storWithCap = storagesWithLun.filter((s) => s.total && s.total > 0 && !childVgNames.has(s.storage));
      const totalDisk = storWithCap.reduce((s, x) => s + (x.total ?? 0), 0);
      const usedDisk = storWithCap.reduce((s, x) => s + (x.used ?? 0), 0);
      // Cartographie des volumes physiques (arbre iSCSI → LVM, classe thin/thick). Source unique
      // du ratio disk : les KPI thin en sont dérivés — les disques sur du thick (lvm/dir/iscsi)
      // ne gonflent plus un dénominateur thin → plus de faux 916 %.
      const { volumes: storageVolumes } = buildStorageVolumes(storagesWithLun, diskAllocByStorage, this.ctx.config.overcommit, lunSizes);
      // KPI thin : on aplatit l'arbre (un VG thin enfant compte ; son LUN parent est thick).
      const volumeNodes: StorageVolume[] = [];
      const collectVolumes = (vs: StorageVolume[]): void => {
        for (const v of vs) {
          volumeNodes.push(v);
          collectVolumes(v.children);
        }
      };
      collectVolumes(storageVolumes);
      const thinWithDisks = volumeNodes.filter((v) => v.thinCapable && v.hasDisks);
      const diskThinAllocatedBytes = thinWithDisks.reduce((s, v) => s + v.allocatedBytes, 0);
      const diskThinTotalBytes = thinWithDisks.reduce((s, v) => s + (v.totalBytes ?? 0), 0);

      // VMs QEMU en cours dont l'agent invité est inactif (alerte critique UI)
      const vmsAgentDown = vms.filter((v) => v.type === 'qemu' && v.status === 'running' && st.agentActive.get(v.vmid) === false).length;

      const kpis: KpiSummary = {
        nodes: { online: online.length, total: nodes.length },
        cpuTotalCores: totalCpus,
        cpuUsedCores: Math.round(usedCpus * 10) / 10,
        cpuPct: round1(totalCpus ? (usedCpus / totalCpus) * 100 : 0),
        cpuAllocatedCores: totalCpuAlloc,
        ramUsedBytes: usedRam,
        ramTotalBytes: totalRam,
        ramPct: round1(totalRam ? (usedRam / totalRam) * 100 : 0),
        ramAllocatedBytes: totalRamAlloc,
        diskAllocatedBytes: totalDiskAlloc,
        diskThinAllocatedBytes,
        diskThinTotalBytes,
        storageUsedBytes: usedDisk,
        storageTotalBytes: totalDisk,
        storagePct: round1(totalDisk ? (usedDisk / totalDisk) * 100 : 0),
        storageDaysToFull: null, // rempli après mise à jour du tampon journalier
        vmsRunning: vms.filter((v) => v.status === 'running').length,
        vmsStopped: vms.length - vms.filter((v) => v.status === 'running').length,
        vmsTotal: vms.length,
        vmsAgentDown,
      };

      this.updateDaily(st, kpis);
      kpis.storageDaysToFull = buildForecast('disk', this.getDiskHistory(rt.id)).daysTo90;

      const pra = computePra(rt.sites, nodes, vms, this.ctx.config.health.thresholds);
      // État RÉEL du Qdevice (corosync, table Telegraf quorum_detail) — prime
      // sur la déduction API (l'API PVE ne l'expose pas). null si agent non
      // déployé / pas de données → repli sur la déduction.
      const quorumDetail = await this.readQuorumDetail(rt, nodes.map((n) => n.node));
      const clusterInfo = {
        name: rt.name,
        nodesOnline: online.length,
        nodesTotal: nodes.length,
        quorum: cluster.quorum,
        quorumState: cluster.quorumState,
        // Qdevice : état réel corosync si dispo ('up'/'down'/'absent'), sinon
        // déduit de l'API ('up' quand les nœuds seuls ne suffisent pas mais le
        // cluster est quorate, 'down' sinon, 'unknown' quand les nœuds suffisent).
        qdevice: quorumDetail
          ? qdeviceStateFromCorosync(quorumDetail.hasQdevice, quorumDetail.qdeviceOnline)
          : deriveQdeviceState(nodes.length, online.length, cluster.quorumState),
        quorumDetail,
      };
      const alerts = [...buildAlerts(nodeHealth, kpis, pra, clusterInfo), ...influxAlerts(this.ctx.influx)];
      // Plan 71 (OVW récence) — cycle de vie : première vue par id (mémoire,
      // reset au restart documenté) ; absente un tick réussi → purgée.
      const alertNow = Date.now();
      const alertSeen = new Set<string>();
      for (const a of alerts) {
        alertSeen.add(a.id);
        const first = st.alertFirstSeen.get(a.id);
        if (first == null) st.alertFirstSeen.set(a.id, alertNow);
        a.firstSeenAt = first ?? alertNow;
      }
      for (const id of [...st.alertFirstSeen.keys()]) {
        if (!alertSeen.has(id)) st.alertFirstSeen.delete(id);
      }
      // Plan 28 — pénalité « Backup » du Health Score (health.json `backup`,
      // DÉSACTIVÉE par défaut — onglet Administration « Health Score ») : VMs
      // DÉMARRÉES sans backup / dont le backup dépasse le seuil. Source :
      // getEndpointBackups (cache 15 min — partagé avec /api/backups) ;
      // collecte impossible → null → AUCUNE pénalité (jamais de chiffre
      // inventé). Désactivé : zéro appel (coût nul).
      let backupCounts: BackupHealthCounts | null = null;
      const bkCfg = this.ctx.config.health.backup;
      if (bkCfg.enabled) {
        const bk = await this.getEndpointBackups(rt.id);
        if (bk) {
          backupCounts = backupHealthCounts(
            bk.states,
            vms.filter((v) => v.status === 'running').map((v) => v.vmid),
            bkCfg.staleHours,
            Date.now(),
          );
        }
      }
      // Point A (2026-12-31) — pénalité « Ceph » du Health Score (health.json
      // `ceph`, activée par défaut) : HEALTH_WARN/ERR + OSDs out. Source :
      // fetchCephData (même cache 1 min que GET /api/ceph). Le même agrégat
      // alimente l'audit Ceph ; si les deux checks sont désactivés, aucune lecture.
      // Aucune donnée fiable → null → AUCUNE pénalité inventée.
      let cephInfo: { status: string; osdOut: number } | null = null;
      const auditCephEnabled = this.ctx.config.audit.checks['storage.ceph_health'].enabled;
      if (this.ctx.config.health.ceph.enabled || auditCephEnabled) {
        try {
          const cp = cephPayload ?? await fetchCephData(this.ctx, {
            nodes: nodes.map((n) => n.node),
            endpointId: rt.id,
          });
          cephInfo = aggregateCephInfo(cp);
        } catch {
          /* dégradation douce — pas de pénalité */
        }
      }
      const health = computeHealthScore(nodeHealth, kpis, pra, clusterInfo, this.ctx.config.health, backupCounts, cephInfo);

      const storageInfos = storWithCap.map((s) => ({
        storage: s.storage,
        type: s.type,
        usedBytes: s.used ?? 0,
        totalBytes: s.total ?? 0,
        pct: round1(((s.used ?? 0) / (s.total ?? 1)) * 100),
      }));
      // Séries d'occupation par datastore (`datastore_metrics`) : TOUTES les vues à capacité
      // connue — y compris les VG enfants du LUN. Le dédoublonnage ne s'applique qu'aux SOMMES
      // KPI (pas de LUN + VG deux fois dans storageTotalBytes) ; chaque vue a sa propre courbe
      // indépendante (le VG est la vue où sont les disques VM — son graphique est le plus utile).
      // Sans ceci, l'inversion du dédoublonnage aurait privé les VG de tout historique.
      const storagesForMetrics = storagesWithLun
        .filter((s) => s.total && s.total > 0)
        .map((s) => ({
          storage: s.storage,
          type: s.type,
          usedBytes: s.used ?? 0,
          totalBytes: s.total ?? 0,
          pct: round1(((s.used ?? 0) / (s.total ?? 1)) * 100),
          ...(rbdEnrichment.rbdRawUsedBytes[s.storage] != null
            ? { raw_used_bytes: rbdEnrichment.rbdRawUsedBytes[s.storage] }
            : {}),
        }));

      const running = vms.filter((v) => v.status === 'running');
      const network = {
        rxBps: Math.round(running.reduce((sum, v) => sum + (v.netin ?? 0), 0)),
        txBps: Math.round(running.reduce((sum, v) => sum + (v.netout ?? 0), 0)),
      };

      // 63 lot 0 — HA par VM + jobs de réplication (cache 5 min ; parallèle du tick).
      const haRep = await this.getHaReplications(rt);
      // 63 lot 1a — formats disque par VM (cache 5 min).
      const diskFmt = await this.getDiskFormats(rt);

      const vmSummaries = vms.map((v) => {
        // Occupation disque RÉELLE (V6) — fonction partagée avec writeInflux : LXC = PVE,
        // QEMU = cache agent invité, sinon inconnu (null, jamais le 0 trompeur du RRD PVE).
        const du = vmDiskUsage(v, rt.source);
        return {
          vmid: v.vmid,
          name: v.name,
          type: v.type,
          status: v.status,
          node: v.node,
          cpuPct: round1(vmCpuPct(v)),
          memBytes: Math.round(v.mem ?? 0),
          maxmemBytes: v.maxmem,
          diskBytes: du.used,
          diskSource: du.diskSource,
          fsTotalBytes: du.total,
          maxdiskBytes: v.maxdisk,
          cpuAllocCores: v.cpuAlloc ?? 0,
          os: v.os ?? null,
          uptimeSec: v.uptime,
          netInBps: v.netin != null ? Math.round(v.netin) : null,
          netOutBps: v.netout != null ? Math.round(v.netout) : null,
          diskReadBps: v.diskread != null ? Math.round(v.diskread) : null,
          diskWriteBps: v.diskwrite != null ? Math.round(v.diskwrite) : null,
          ipAddresses: v.ipAddresses ?? [],
          // Tags (config `tags`) — fenêtres de maintenance scope=tag (R7b, ALM-C).
          tags: v.tags,
          // Pool + nom d'hôte invité (config, cache 1 h) — recherche et regroupement
          // d'arbre de la vue VMs (VMS-B). Absents si config inconnue.
          pool: v.pool ?? null,
          hostname: v.hostname ?? null,
          // PSI (piste E6) — null si arrêtée ou pas encore collectée (1ers ticks,
          // TTL 60 s) ou PVE sans PSI.
          pressure: v.status === 'running' ? st.psi.get(v.vmid)?.value ?? null : null,
          // null = n/a (LXC/arrêtée) ou inconnu (1ers ticks, avant le réchauffage agent)
          agentActive: v.type === 'qemu' && v.status === 'running' ? st.agentActive.get(v.vmid) ?? null : null,
          // Audit / best-practices (config, cache 1 h) — absents si config inconnue.
          unprivileged: v.unprivileged,
          cpuHost: v.cpuHost,
          autostart: v.autostart,
          // null = pas de snapshot ou inconnu (1ers ticks, avant le réchauffage) — le
          // check `stuck_snapshots` ne produit pas de constat sur null.
          oldestSnapshotAgeDays: st.snapshotAge.get(v.vmid)?.ageDays ?? null,
          // 63 lot 0 — HA + réplication par VM (cache 5 min ; null = inconnu).
          haState: haRep.ha[v.vmid] ?? null,
          replication: matchReplicationJob(v.vmid, haRep.jobs),
          // 63 lot 1a — formats disque distincts : collecte autoritaire d'abord,
          // dérivation par type de stockage en repli (Q4), null sinon.
          diskFormats: diskFmt.formats.get(v.vmid) ?? deriveDiskFormats(v.disks ?? [], diskFmt.types),
        };
      });

      // Audit / best-practices (P3+P5) — 2ᵉ score de CONFIGURATION. Checks purs
      // (shared/audit.ts) ; réseau (ponts+bonds) cache 5 min, réplication cache
      // 5 min, ZFS ARC cache 5 min (table Telegraf), snapshots réchauffés 1 h,
      // certificats TLS sondés 30 min + drifts horloge (header Date) 5 min (P5).
      const { bridges, bonds } = await this.getAuditNetwork(st);
      const [replications, zfsArc, smartDisks, failedUnits, rebootPending, securityUpdates, certificates, ntpDrift] =
        await Promise.all([
          this.getAuditReplications(st, vms),
          this.getAuditZfsArc(st, nodeHealth),
          this.getAuditSmartDisks(st, nodeHealth),
          this.getAuditFailedUnits(st, nodeHealth),
          this.getAuditReboot(st, nodeHealth),
          this.getAuditUpdates(st, nodeHealth),
          this.getAuditCerts(st, nodeHealth),
          this.getAuditNtpDrift(st, nodeHealth),
        ]);
      const audit: AuditScore = runAudit({
        endpointId: rt.id,
        nodes: nodeHealth,
        vms: vmSummaries,
        storages: storageInfos,
        storageVolumes,
        bridges,
        bonds,
        replications,
        zfsArc,
        smartDisks,
        failedUnits,
        rebootPending,
        securityUpdates,
        certificates,
        ntpDrift,
        ceph: cephInfo,
        overcommit: this.ctx.config.overcommit,
        // Poids par check : audit.json (réglage ops fichier) + store admin
        // (data/audit-weights.json — onglet Administration « Poids d'audit »,
        // qui PRIME). Fusionnés ici, consommés par runAudit ; absent → pénalité
        // de sévérité (comportement classique).
        config: {
          ...this.ctx.config.audit,
          weights: {
            ...this.ctx.config.audit.weights,
            ...this.ctx.auditWeights?.getWeights(),
          },
        },
        // « Acknowledged » (écarts connus/acceptés, data/audit-acks.json) :
        // les constats ackés sont retirés du score et rendus dans
        // `snapshot.audit.acknowledged` (section dédiée de la page Audit).
        acknowledged: this.ctx.auditAcks?.list() ?? [],
      });

      const snap: DashboardSnapshot = {
        generatedAt: Date.now(),
        mock: rt.source.isMock,
        cluster: clusterInfo,
        sites: rt.sites,
        health,
        audit,
        kpis,
        pra,
        nodes: nodeHealth,
        vms: vmSummaries,
        storages: storageInfos,
        storageVolumes,
        network,
        topVms: topConsumers(vms),
        topPools: poolAggregates(vms),
        alerts,
      };
      st.snapshot = snap;
      st.lastError = null;
      // Timeline unifiée (piste C1, GitHub #49) — flips up/down des nœuds
      // archivés (premier tick observé : PAS de flip fictif ; endpoint down =
      // pas d'observation = pas d'événement — posture conservatrice).
      this.recordNodeFlips(rt.id, nodes, Date.now());
      // Données brutes du poll réussi — servent au PRA global cross-endpoints
      // (tick) : un endpoint down conserve son dernier état connu.
      st.lastNodes = nodes;
      st.lastVms = vms;
      st.lastStorages = storagesForMetrics.map((s) => ({ storage: s.storage }));
      // Dérive de configuration (piste D1, GitHub #50) — snapshot toutes les
      // 6 h vs baseline, en fire-and-forget : le tick n'attend PAS la dizaine
      // de lectures PVE de la collecte (premier tick = baseline auto).
      void this.driftTick(st, Date.now());
      // Failover : si l'API a été servie par un autre nœud que l'URL configurée,
      // on l'expose (transparence) — le nœud endpoint est down, l'app bascule.
      const apiVia = rt.source.activeUrl && rt.source.activeUrl !== rt.url ? rt.source.activeUrl : undefined;
      // Séries par datastore = toutes les vues à capacité (VG compris) — pas la liste dédoublonnée.
      await this.writeInflux(rt.id, rt.source, nodes, nodeHealth, vms, kpis, storagesForMetrics, apiLatencyMs);
      return { id: rt.id, name: rt.name, url: rt.url, ok: true, apiVia, apiLatencyMs, snapshot: snap };
    } catch (err) {
      st.lastError = (err as Error).message;
      this.ctx.logger.error(`poller endpoint ${rt.id} en échec : ${st.lastError}`);
      return { id: rt.id, name: rt.name, url: rt.url, ok: false, error: st.lastError, snapshot: st.snapshot };
    }
  }

  /**
   * Réchauffe en background les données agent (fsinfo, osinfo, interfaces) de toutes les VMs
   * de l'endpoint, en les stockant dans les CACHES PARTAGÉS du client (source unique avec la
   * route proxmox-inventory). Single-flight par endpoint (un réchauffage en vol à la fois) et
   * concurrence bornée à AGENT_CONCURRENCY : un guest lent (timeout 8 s) retient au plus
   * AGENT_CONCURRENCY appels, pas N — et le pool undici n'est jamais épuisé. Les caches du
   * client font le throttle (fsinfo/osinfo 5 min, interfaces 60 s) → les vrais appels agent ne
   * se font qu'aux fenêtres de péremption, pas à chaque tick.
   */
  private async refreshAgentData(rt: EndpointRuntime, vms: PveVmResource[]): Promise<void> {
    if (this.agentRefreshing.has(rt.id)) return;
    this.agentRefreshing.add(rt.id);
    try {
      const st = this.states.get(rt.id)!;
      await mapLimit(vms, AGENT_CONCURRENCY, async (v) => {
        const { fs } = await rt.source.getAgentBundle(v.node, v.vmid, v.type, v.status);
        // `fs !== null` = le QGA répond (y compris [] : agent vivant, aucun fs sur disque VM).
        if (v.type === 'qemu' && v.status === 'running') st.agentActive.set(v.vmid, fs !== null);
        else st.agentActive.delete(v.vmid); // LXC / arrêtée / template : n/a
      });
    } finally {
      this.agentRefreshing.delete(rt.id);
    }
  }

  /**
   * Réchauffe en background l'âge du snapshot le plus vieux par VM (check
   * `stuck_snapshots`). Single-flight par endpoint + concurrence bornée à
   * AGENT_CONCURRENCY. Le TTL de 1 h (vérifié par VM dans l'état) fait que les
   * vrais appels API (un par VM) ne se font qu'une fois par heure par VM — le
   * tick de 5 s ne déclenche rien tant que le cache est frais.
   */
  private async refreshSnapshotData(rt: EndpointRuntime, vms: PveVmResource[]): Promise<void> {
    if (this.snapshotRefreshing.has(rt.id)) return;
    this.snapshotRefreshing.add(rt.id);
    try {
      const st = this.states.get(rt.id)!;
      const now = Date.now();
      const targets = vms.filter((v) => !v.template);
      await mapLimit(targets, AGENT_CONCURRENCY, async (v) => {
        const cached = st.snapshotAge.get(v.vmid);
        if (cached && now - cached.at < AUDIT_SNAPSHOT_TTL_MS) return; // frais
        const snaps = await rt.source.getVmSnapshots(v.node, v.vmid, v.type);
        // snapshot le plus vieux = min(snaptime) ; null si aucun snapshot.
        let oldest: number | null = null;
        for (const s of snaps) {
          if (s.time != null && (oldest == null || s.time < oldest)) oldest = s.time;
        }
        const ageDays = oldest != null ? (now / 1000 - oldest) / 86400 : null;
        st.snapshotAge.set(v.vmid, { at: now, ageDays });
      });
      // purge des VMs disparues (supprimées / migrées)
      const current = new Set(targets.map((v) => v.vmid));
      for (const vmid of st.snapshotAge.keys()) if (!current.has(vmid)) st.snapshotAge.delete(vmid);
    } finally {
      this.snapshotRefreshing.delete(rt.id);
    }
  }

  /**
   * Réchauffe en background la PSI (pressions CPU/mémoire/I/O) par VM — piste
   * E6. Un appel status/current par VM (QEMU + LXC tournants), TTL 60 s vérifié
   * par VM dans l'état, single-flight par endpoint, concurrence bornée à
   * AGENT_CONCURRENCY. Le tick de 5 s ne déclenche JAMAIS d'appel direct.
   * `value=null` (PVE sans PSI / status en erreur) est mis en cache : pas de
   * martèlement d'un endpoint qui ne supporte pas la PSI.
   */
  private async refreshPsiData(rt: EndpointRuntime, vms: PveVmResource[]): Promise<void> {
    if (!rt.source.getVmPressure) return; // source sans PSI (mock sans méthode, etc.)
    if (this.psiRefreshing.has(rt.id)) return;
    this.psiRefreshing.add(rt.id);
    try {
      const st = this.states.get(rt.id)!;
      const now = Date.now();
      const targets = vms.filter((v) => !v.template && v.status === 'running');
      await mapLimit(targets, AGENT_CONCURRENCY, async (v) => {
        const cached = st.psi.get(v.vmid);
        if (cached && now - cached.at < PSI_TTL_MS) return; // frais
        const value = await rt.source.getVmPressure!(v.node, v.vmid, v.type);
        st.psi.set(v.vmid, { at: now, value });
      });
      // purge des VMs disparues / arrêtées (la PSI n'a pas de sens arrêtée)
      const current = new Set(targets.map((v) => v.vmid));
      for (const vmid of st.psi.keys()) if (!current.has(vmid)) st.psi.delete(vmid);
    } finally {
      this.psiRefreshing.delete(rt.id);
    }
  }

  private updateDaily(st: EndpointState, kpis: KpiSummary): void {
    const now = Date.now();
    const key = dayKey(now);
    if (key === st.lastDayKey) return;
    st.lastDayKey = key;
    st.daily.push({ time: now - (now % DAY_MS), cpuPct: kpis.cpuPct, ramPct: kpis.ramPct, storagePct: kpis.storagePct });
    if (st.daily.length > 30) st.daily = st.daily.slice(-30);
  }

  /**
   * Convertit les compteurs cumulés PVE (octets totaux depuis le boot) en débits/s.
   * PVE rafraîchit ses compteurs ~toutes les 10 s alors que l'app poll toutes les 5 s :
   * un delta simple (÷ intervalle de poll) produit des pics surestimés et des zéros.
   * On divise donc par le temps RÉEL écoulé sur une fenêtre glissante (30 s) : le
   * débit = (cumul_fin − cumul_début) / (t_fin − t_début), ce qui lisse les zéros/pics
   * et restaure le débit moyen réel. Reset de compteur (reboot) borné à 0.
   */
  private deltaCounters(
    endpointId: string,
    node: string,
    vmid: number,
    cur: { in: number; out: number; rd: number; wr: number },
    now: number,
    windowMs = 30_000,
  ): { in: number; out: number; rd: number; wr: number } {
    const key = `${endpointId}/${node}/${vmid}`;
    const buf = this.ioPrev.get(key) ?? [];
    buf.push({ t: now, ...cur });
    while (buf.length > 2 && now - buf[0].t > windowMs) buf.shift();
    this.ioPrev.set(key, buf);
    if (buf.length < 2) return { in: 0, out: 0, rd: 0, wr: 0 };
    const first = buf[0];
    const last = buf[buf.length - 1];
    const dt = (last.t - first.t) / 1000; // temps réel sur la fenêtre
    if (dt <= 0) return { in: 0, out: 0, rd: 0, wr: 0 };
    const rate = (c: number, p: number) => Math.max(0, (c - p) / dt);
    return { in: rate(last.in, first.in), out: rate(last.out, first.out), rd: rate(last.rd, first.rd), wr: rate(last.wr, first.wr) };
  }

  /**
   * Détail du quorum corosync (état réel du Qdevice + votes) — lu depuis la
   * table Telegraf `quorum_detail` (base raw, écrite par le script
   * `prox4u-telegraf-quorum.sh` qui parse `pvecm status`). Cache 30 s par
   * endpoint (donnée quasi statique). Renvoie null si InfluxDB désactivé,
   * agent non déployé, ou pas de données récentes → le poller replie sur la
   * déduction API (`deriveQdeviceState`).
   *
   * Fenêtre 10 min : les points Telegraf arrivent toutes les 10 s ; au-delà,
   * l'agent est considéré muet (nœud arrêté / Telegraf arrêté).
   */
  private async readQuorumDetail(rt: EndpointRuntime, nodeNames: string[]): Promise<QuorumDetail | null> {
    const influx = this.ctx.influx;
    if (!influx.enabled || this.ctx.config.mock || nodeNames.length === 0) return null;
    const now = Date.now();
    const cached = this.quorumDetailCache.get(rt.id);
    if (cached && now - cached.at < 30_000) return cached.detail;

    let detail: QuorumDetail | null = null;
    try {
      const inList = nodeNames.map((n) => `'${n.replace(/'/g, "''")}'`).join(', ');
      const rows = await influx.querySql<Record<string, string | number | null>>(
        influx.rawDb,
        `SELECT expected_votes, total_votes, quorum_threshold, quorate, has_qdevice, qdevice_online
         FROM quorum_detail
         WHERE node IN (${inList}) AND time >= now() - INTERVAL '10 minutes'
         ORDER BY time DESC
         LIMIT 1`,
      );
      const r = rows[0];
      if (r) {
        detail = {
          expectedVotes: Number(r.expected_votes) || 0,
          totalVotes: Number(r.total_votes) || 0,
          quorumThreshold: Number(r.quorum_threshold) || 0,
          quorate: Number(r.quorate) === 1,
          hasQdevice: Number(r.has_qdevice) === 1,
          qdeviceOnline: Number(r.qdevice_online) === 1,
        };
      }
    } catch (err) {
      // Table absente (agent Telegraf non déployé) = état attendu → silencieux.
      // Autre erreur (InfluxDB injoignable, timeout) → warning. Dans les deux
      // cas on garde le dernier détail connu (ou null) : la déduction API reste
      // le repli.
      const msg = (err as Error).message;
      if (!/not found/i.test(msg)) {
        this.ctx.logger.warn(`quorum_detail : lecture InfluxDB échouée pour ${rt.id} (${msg})`);
      }
      if (cached) detail = cached.detail;
    }
    this.quorumDetailCache.set(rt.id, { at: now, detail });
    return detail;
  }

  /**
   * Écrit les mesures du tick dans InfluxDB (base raw, précision seconde),
   * avec le tag `cluster` = id de l'endpoint. Mode mock exclu : les données
   * simulées ne doivent pas polluer l'historique.
   */
  private async writeInflux(
    clusterId: string,
    source: DataSource,
    nodes: PveNodeStatus[],
    nodeHealth: NodeHealth[],
    vms: PveVmResource[],
    kpis: KpiSummary,
    storages: { storage: string; usedBytes: number; totalBytes: number; raw_used_bytes?: number }[],
    /** Latence du poll principal (ms) — ligne `pve_api_latency` kind=endpoint (G5, GitHub #55). */
    apiLatencyMs?: number | null,
  ): Promise<void> {
    // Sharding (GitHub #18) : les métriques API PVE de l'endpoint sont écrites
    // dans le shard de cet endpoint (repli sur le global si aucun shard configuré).
    const influx = shardFor(this.ctx, clusterId);
    if (!influx.enabled || this.ctx.config.mock) return;
    const ts = Math.floor(Date.now() / 1000);
    // Latence API PVE (piste G5, GitHub #55) — 1 ligne/nœud (kind=node) + 1 ligne
    // endpoint (kind=endpoint) par tick. Nœuds hors ligne / sans mesure → omit.
    if (apiLatencyMs != null) {
      influx.enqueue(buildLine('pve_api_latency', { cluster: clusterId, kind: 'endpoint' }, { latency_ms: apiLatencyMs }, ts));
    }
    for (const h of nodeHealth) {
      if (h.apiLatencyMs == null) continue;
      influx.enqueue(buildLine('pve_api_latency', { cluster: clusterId, node: h.node, kind: 'node' }, { latency_ms: h.apiLatencyMs }, ts));
    }
    // Stockage VM au niveau endpoint (used/total, toutes capacités confondues) :
    // série de référence pour les graphiques « Disque » — pondérée par capacité
    // à la lecture (contrairement à disk_pct = rootfs, qui reste pour la santé nœud).
    if (kpis.storageTotalBytes > 0) {
      influx.enqueue(
        buildLine(
          'storage_metrics',
          { cluster: clusterId },
          {
            used_bytes: Math.round(kpis.storageUsedBytes),
            total_bytes: Math.round(kpis.storageTotalBytes),
          },
          ts,
        ),
      );
    }
    // Occupation par datastore (used/total) — séries temporelles du graphique
    // d'occupation et du capacity planning par datastore (vue stockage).
    for (const s of storages) {
      if (!s.totalBytes || s.totalBytes <= 0) continue;
      influx.enqueue(
        buildLine(
          'datastore_metrics',
          { cluster: clusterId, storage: s.storage },
          {
            used_bytes: Math.round(s.usedBytes),
            total_bytes: Math.round(s.totalBytes),
            ...(s.raw_used_bytes != null ? { raw_used_bytes: Math.round(s.raw_used_bytes) } : {}),
          },
          ts,
        ),
      );
    }
    // PVE ≥ 9 : /nodes/{n}/status n'expose plus netin/netout → le trafic réseau du
    // nœud est dérivé de la somme des débits des VMs en marche, écrit dans `node_net`.
    // ATTENTION : netin/netout/diskread/diskwrite de /cluster/resources sont des
    // CUMULATIFS (octets totaux depuis le boot), pas des débits/s → conversion par
    // delta avec le poll précédent (deltaCounters). Le 1er poll renvoie 0.
    const now = Date.now();
    const vmIo = new Map<number, { in: number; out: number; rd: number; wr: number }>();
    for (const v of vms) {
      if (v.status !== 'running') continue;
      vmIo.set(
        v.vmid,
        this.deltaCounters(clusterId, v.node, v.vmid, {
          in: v.netin ?? 0,
          out: v.netout ?? 0,
          rd: v.diskread ?? 0,
          wr: v.diskwrite ?? 0,
        }, now),
      );
    }
    const nodeNetByNode = new Map<string, { in: number; out: number }>();
    for (const v of vms) {
      if (v.status !== 'running') continue;
      const r = vmIo.get(v.vmid);
      if (!r) continue;
      const e = nodeNetByNode.get(v.node) ?? { in: 0, out: 0 };
      e.in += r.in;
      e.out += r.out;
      nodeNetByNode.set(v.node, e);
    }
    for (const n of nodes) {
      if (!n.online) continue;
      const h = nodeHealth.find((x) => x.node === n.node);
      if (!h) continue;
      influx.enqueue(
        buildLine(
          'node_metrics',
          { cluster: clusterId, node: n.node },
          {
            cpu_pct: h.cpuPct,
            ram_pct: h.ramPct,
            disk_pct: h.diskPct,
          },
          ts,
        ),
      );
      const net = nodeNetByNode.get(n.node);
      influx.enqueue(
        buildLine(
          'node_net',
          { cluster: clusterId, node: n.node },
          {
            net_in_bps: Math.round(net?.in ?? 0),
            net_out_bps: Math.round(net?.out ?? 0),
          },
          ts,
        ),
      );
    }
    // Occupation disque (réelle) PAR FILESYSTEM : QEMU via l'agent invité (get-fsinfo),
    // LXC via /cluster/resources (disk = rootfs utilisé, maxdisk = alloué — déjà réels).
    // Le RRD `disk` vaut 0 pour les QEMU → l'agent est la seule source fiable par VM.
    // Lecture SEULE des CACHES PARTAGÉS du client (chauffés en background par
    // refreshAgentData) : writeInflux ne relance JAMAIS l'agent ici — zéro fetch sur le
    // chemin d'écriture, et la même source alimente la route proxmox-inventory.
    // filesystems par VM (une entrée par point de montage) → mesure vm_fs.
    // Même fonction que le snapshot (`vmDiskUsage`, V6) : les deux vues ne divergent pas.
    const fsByVm = new Map<number, AgentFsUsage[]>();
    // agrégat pour vm_metrics (disk_bytes = somme used, disk_alloc_bytes = somme total).
    const diskByVm = new Map<number, { used: number | null; alloc: number | null }>();
    for (const v of vms) {
      if (v.status !== 'running') continue;
      const du = vmDiskUsage(v, source);
      if (du.fs && du.fs.length > 0) fsByVm.set(v.vmid, du.fs);
      diskByVm.set(v.vmid, { used: du.used, alloc: du.alloc });
    }
    for (const v of vms) {
      if (v.status !== 'running') continue;
      const r = vmIo.get(v.vmid) ?? { in: 0, out: 0, rd: 0, wr: 0 };
      const du = diskByVm.get(v.vmid) ?? { used: null, alloc: null };
      const fields: Record<string, number> = {
        // QEMU : cpu en unités de cœur → ÷ cpuAlloc × 100. LXC : fraction 0–1 → × 100.
        cpu_pct: round1(vmCpuPct(v)),
        mem_bytes: Math.round(v.mem ?? 0),
        // I/O par VM : débits/s calculés par delta des compteurs cumulés PVE
        disk_read_bps: Math.round(r.rd),
        disk_write_bps: Math.round(r.wr),
        net_in_bps: Math.round(r.in),
        net_out_bps: Math.round(r.out),
      };
      // Occupation disque (agrégat) : omise si inconnue (graphe démarre plus tard, comme l'I/O).
      if (du.used != null) fields.disk_bytes = Math.round(du.used);
      if (du.alloc != null) fields.disk_alloc_bytes = Math.round(du.alloc);
      influx.enqueue(
        buildLine('vm_metrics', { cluster: clusterId, node: v.node, vmid: String(v.vmid), name: v.name }, fields, ts),
      );
      // Occupation disque PAR FILESYSTEM → mesure vm_fs (une ligne par point de montage).
      for (const f of fsByVm.get(v.vmid) ?? []) {
        influx.enqueue(
          buildLine(
            'vm_fs',
            { cluster: clusterId, node: v.node, vmid: String(v.vmid), name: v.name, mountpoint: f.mountpoint, dev: f.dev },
            { used_bytes: Math.round(f.usedBytes), total_bytes: Math.round(f.totalBytes) },
            ts,
          ),
        );
      }
    }
  }
}

type CephPayloadWithClusters = CephPayload & {
  clusters?: CephClusterPayload[];
  ambiguous?: boolean;
};

function validCephOsdOut(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/**
 * Agrège le statut Ceph pour les scores health/audit sans changer leur contrat.
 *
 * Le payload legacy (sans `clusters`) garde son comportement historique. Si
 * `clusters` est présent, tous les FSID sont parcourus et le statut le plus
 * défavorable gagne : ERR > WARN > OK > unknown. Un statut inconnu ne devient
 * jamais OK ; sans statut connu, un OSD out/down connu permet encore de
 * conserver `osdOut` avec le statut `unknown`, sinon `cephInfo` est null.
 *
 * `osdOut` est la somme des compteurs numériques connus par FSID. Si ce
 * compteur est absent, les OSD out/down explicitement connus sont comptés ;
 * les lignes inconnues ne sont jamais comptées comme saines. Les compteurs
 * inconnus ne sont donc pas transformés en preuve de santé.
 */
export function aggregateCephInfo(cp: CephPayloadWithClusters | null): { status: string; osdOut: number } | null {
  if (!cp) return null;
  if (cp.clusters === undefined) {
    if (cp.ambiguous || !cp.health) return null;
    return { status: cp.health.status, osdOut: cp.health.osdOut };
  }
  if (!Array.isArray(cp.clusters) || cp.clusters.length === 0) return null;

  const ranks: Record<string, number> = { HEALTH_ERR: 3, HEALTH_WARN: 2, HEALTH_OK: 1 };
  let bestRank = 0;
  let status = 'unknown';
  let osdOut = 0;
  let hasUnknown = false;

  for (const cluster of cp.clusters) {
    const incomplete = new Set(cluster.incompleteSections ?? []);
    if (incomplete.has('health') || incomplete.has('osds')) hasUnknown = true;
    // Les dernières valeurs d'un FSID obsolète restent consultables dans l'UI,
    // mais ne sont pas une preuve de santé pour les scores ou l'audit.
    if (cluster.stale) {
      hasUnknown = true;
      continue;
    }
    const normalized = cluster.health?.status?.trim().toUpperCase() ?? '';
    const rank = ranks[normalized] ?? 0;
    if (rank === 0) hasUnknown = true;
    if (rank > bestRank) {
      bestRank = rank;
      status = normalized;
    }

    if (validCephOsdOut(cluster.health?.osdOut)) {
      osdOut += cluster.health.osdOut;
      continue;
    }
    // Repli uniquement sur des faits OSD explicites. Si toutes les lignes sont
    // connues, zéro est fiable ; sinon seul un out/down connu compte (minimum).
    const knownOut = cluster.osds.filter((o) => o.state === 'out' || o.up === false).length;
    const complete = cluster.osds.length > 0 && cluster.osds.every((o) =>
      (o.state === 'in' || o.state === 'out') && o.up != null,
    );
    if (complete || knownOut > 0) osdOut += knownOut;
  }

  // Aucun statut fiable et aucun OSD out connu : pas de santé inventée.
  if (bestRank === 0 && osdOut === 0) return null;
  // OK + cluster inconnu ne doit pas produire un OK global. ERR/WARN reste
  // prioritaire sur l'inconnu d'un autre FSID.
  const effectiveStatus = bestRank === 0 || (bestRank === 1 && hasUnknown) ? 'unknown' : status;
  return { status: effectiveStatus, osdOut };
}

function buildAlerts(
  nodes: NodeHealth[],
  kpis: KpiSummary,
  pra: DashboardSnapshot['pra'],
  cluster?: { quorumState: QuorumState | null; qdevice?: QdeviceState },
): Alert[] {
  const alerts: Alert[] = [];
  if (cluster?.quorumState === 'lost') {
    alerts.push({
      id: 'quorum-lost',
      severity: 'crit',
      messageKey: 'alerts.quorumLost',
      params: { online: nodes.filter((n) => n.online).length, total: nodes.length },
    });
  }
  // Qdevice configuré mais hors ligne : le quorum n'est plus protégé (si un
  // nœud tombe ensuite, le quorum est perdu). 'warn' — pas d'incident immédiat
  // tant que le quorum tient, mais risque concret.
  if (cluster?.qdevice === 'down') {
    alerts.push({ id: 'qdevice-down', severity: 'warn', messageKey: 'alerts.qdeviceDown' });
  }
  for (const n of nodes) {
    if (!n.online) alerts.push({ id: `node-down-${n.node}`, severity: 'crit', messageKey: 'alerts.nodeDown', params: { node: n.node } });
  }
  if (kpis.cpuPct > 90) alerts.push({ id: 'cpu-high', severity: 'crit', messageKey: 'alerts.cpuHigh', params: { pct: kpis.cpuPct } });
  else if (kpis.cpuPct >= 80) alerts.push({ id: 'cpu-high', severity: 'warn', messageKey: 'alerts.cpuHigh', params: { pct: kpis.cpuPct } });
  if (kpis.ramPct > 90) alerts.push({ id: 'ram-high', severity: 'crit', messageKey: 'alerts.ramHigh', params: { pct: kpis.ramPct } });
  else if (kpis.ramPct >= 80) alerts.push({ id: 'ram-high', severity: 'warn', messageKey: 'alerts.ramHigh', params: { pct: kpis.ramPct } });
  if (kpis.storagePct > 90) alerts.push({ id: 'disk-high', severity: 'crit', messageKey: 'alerts.diskHigh', params: { pct: kpis.storagePct } });
  else if (kpis.storagePct >= 80) alerts.push({ id: 'disk-high', severity: 'warn', messageKey: 'alerts.diskHigh', params: { pct: kpis.storagePct } });

  for (const s of pra.sites) {
    if (s.severity === 'crit' || s.severity === 'warn') {
      alerts.push({
        id: `pra-${s.severity}-${s.siteId}`,
        severity: s.severity,
        messageKey: s.severity === 'crit' ? 'alerts.praCrit' : 'alerts.praWarn',
        params: { site: s.siteName, pct: Math.min(Math.round(s.absorptionPct ?? 0), 999) },
      });
    }
  }
  return alerts;
}

/**
 * Alertes InfluxDB (P4, plan-limites-influxdb3.md) — globales (ressource unique),
 * ajoutées au snapshot de chaque endpoint. Calculées depuis les compteurs du client
 * (lecture seule, pas de fetch) :
 *  - influxdb-down        (crit) : erreurs d'écriture récentes (< 60 s) → repli RRD actif
 *  - influxdb-write-drops (warn) : abandons de lignes récents (file saturée / dead-letter)
 *  - influxdb-file-limit  (warn/crit) : headroom fichiers < 80 % / < 100 %
 */
export function influxAlerts(influx: InfluxClient): Alert[] {
  const alerts: Alert[] = [];
  if (!influx.enabled) return alerts;
  const s = influx.getStats();
  const now = Date.now();
  if (s.lastErrorAt !== null && now - s.lastErrorAt < 60_000) {
    alerts.push({ id: 'influxdb-down', severity: 'crit', messageKey: 'alerts.influxdbDown' });
  }
  if (s.dropped > 0 && s.lastDropAt !== null && now - s.lastDropAt < 60_000) {
    alerts.push({
      id: 'influxdb-write-drops',
      severity: 'warn',
      messageKey: 'alerts.influxdbDrops',
      params: { dropped: s.dropped },
    });
  }
  const fe = influx.fileEstimate();
  if (fe.headroom !== 'ok') {
    alerts.push({
      id: 'influxdb-file-limit',
      severity: fe.headroom,
      messageKey: 'alerts.influxdbFileLimit',
      params: { files: fe.chunkFiles, limit: fe.fileLimit },
    });
  }
  return alerts;
}

/**
 * Occupation disque RÉELLE par VM (V6) — source unique partagée entre le snapshot
 * (`vmSummaries`) et InfluxDB (`writeInflux`) pour que les deux vues ne divergent jamais.
 *
 * - LXC : champ `disk` de /cluster/resources (rootfs utilisé) / `maxdisk` (alloué) —
 *   réels EN MARCHE uniquement ; arrêtée / en pause → PVE renvoie disk=0 → inconnu.
 * - QEMU : le RRD `disk` vaut TOUJOURS 0 côté PVE → seule la source fiable est le cache
 *   agent invité (`cachedFsUsage`, chauffé en background par `refreshAgentData`) — lecture
 *   SEULE, aucun fetch ici. Sans agent / cache froid / VM arrêtée → inconnu (`null`, jamais 0).
 */
export function vmDiskUsage(
  v: PveVmResource,
  source: DataSource,
): {
  /** filesystems par point de montage (QEMU agent ; LXC : entrée rootfs synthétique) — null si inconnu */
  fs: AgentFsUsage[] | null;
  /** octets utilisés — null si inconnu (jamais 0 trompeur) */
  used: number | null;
  /** total vu par l'agent (somme totalBytes) — null hors source agent */
  total: number | null;
  /** alloué (`maxdisk` PVE, ou total agent si connu) — null si inconnu */
  alloc: number | null;
  diskSource: 'agent' | 'pve' | 'none';
} {
  if (v.type !== 'qemu') {
    // LXC : un seul filesystem rootfs (pas d'agent). VM arrêtée / en pause → PVE
    // renvoie disk=0 → inconnu (« — »), jamais un 0 trompeur (V6bis). En marche,
    // `disk` / `maxdisk` sont réels.
    const usedRaw = v.status === 'running' && v.disk != null ? Math.round(v.disk) : null;
    const allocRaw = v.maxdisk ?? 0;
    const hasAlloc = allocRaw > 0;
    // Un usage à 0 n'a de sens que si l'allocation est connue ; sinon → inconnu.
    const used = usedRaw != null && usedRaw === 0 && !hasAlloc ? null : usedRaw;
    return {
      fs: used != null && hasAlloc ? [{ mountpoint: '/', dev: 'rootfs', usedBytes: used, totalBytes: allocRaw }] : null,
      used,
      total: null,
      alloc: hasAlloc ? allocRaw : null,
      diskSource: 'pve',
    };
  }
  // QEMU : arrêtée ou cache agent absent au 1er tick → inconnu (comme l'I/O qui démarre
  // au 2e poll) — writeInflux omet vm_fs pour ce tick, le snapshot affiche « — ».
  if (v.status !== 'running') {
    return { fs: null, used: null, total: null, alloc: v.maxdisk ?? null, diskSource: 'none' };
  }
  const fs = source.cachedFsUsage(v.node, v.vmid);
  if (fs && fs.length > 0) {
    const used = fs.reduce((s, f) => s + f.usedBytes, 0);
    const tot = fs.reduce((s, f) => s + f.totalBytes, 0);
    return {
      fs,
      used: used > 0 ? used : null,
      total: tot > 0 ? tot : null,
      alloc: tot > 0 ? tot : (v.maxdisk ?? null),
      diskSource: 'agent',
    };
  }
  return { fs: null, used: null, total: null, alloc: v.maxdisk ?? null, diskSource: 'none' };
}

function topConsumers(vms: PveVmResource[]): TopConsumer[] {
  return vms
    .filter((v) => v.status === 'running')
    .map((v) => ({
      vmid: v.vmid,
      name: v.name,
      node: v.node,
      pool: v.pool ?? null,
      cpuPct: round1(vmCpuPct(v)),
      memBytes: v.mem ?? 0,
      memPct: round1(v.maxmem ? ((v.mem ?? 0) / v.maxmem) * 100 : 0),
    }))
    .sort((a, b) => b.cpuPct - a.cpuPct || b.memBytes - a.memBytes)
    .slice(0, 5);
}

function poolAggregates(vms: PveVmResource[]): PoolAggregate[] {
  const byPool = new Map<string, PoolAggregate>();
  for (const v of vms) {
    const name = v.pool ?? 'Sans pool';
    const agg = byPool.get(name) ?? { pool: name, vmCount: 0, runningCount: 0, cpuPct: 0, memBytes: 0 };
    agg.vmCount += 1;
    if (v.status === 'running') {
      agg.runningCount += 1;
      agg.memBytes += v.mem ?? 0;
    }
    byPool.set(name, agg);
  }
  // cpuPct par pool : somme des utilisations / somme des allocations
  const alloc = new Map<string, number>();
  const used = new Map<string, number>();
  for (const v of vms) {
    const name = v.pool ?? 'Sans pool';
    if (v.cpuAlloc) {
      alloc.set(name, (alloc.get(name) ?? 0) + v.cpuAlloc);
      // LXC : cpu est un % d'allocation → converti en unités de cœur avant la somme
      used.set(name, (used.get(name) ?? 0) + vmCpuCores(v));
    }
  }
  const result = [...byPool.values()].map((a) => ({
    ...a,
    cpuPct: round1(alloc.get(a.pool) ? ((used.get(a.pool) ?? 0) / alloc.get(a.pool)!) * 100 : 0),
  }));
  return result.sort((a, b) => b.cpuPct - a.cpuPct || b.memBytes - a.memBytes).slice(0, 5);
}

function dayKey(t: number): string {
  return new Date(t).toDateString();
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/**
 * % d'allocation CPU d'une VM. Les échelles PVE diffèrent selon le type :
 *  - QEMU : `cpu` en unités de CŒUR (1.0 = 100 % d'UN cœur) → ÷ cpuAlloc × 100.
 *  - LXC  : `cpu` en FRACTION 0–1 de l'allocation (0.08 = 8 % des cœurs alloués)
 *           → × 100 (même nature que le CPU nœud, abstrait du nb de cœurs).
 * Vérifié : LXC à 8.5 % (top interne) → cpu(field) ≈ 0.08, RRD cpu ≈ 0.08 (= 8 %).
 */
function vmCpuPct(v: { type: string; cpu?: number | null; cpuAlloc?: number }): number {
  if (v.type === 'lxc') return (v.cpu ?? 0) * 100;
  return v.cpuAlloc ? ((v.cpu ?? 0) / v.cpuAlloc) * 100 : 0;
}

/** Usage CPU d'une VM en unités de cœur (pour les sommes/pools) : % d'allocation × cœurs / 100. */
function vmCpuCores(v: { type: string; cpu?: number | null; cpuAlloc?: number }): number {
  return (vmCpuPct(v) * (v.cpuAlloc ?? 0)) / 100;
}
