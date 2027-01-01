// ---------------------------------------------------------------------------
// Centreon NSCA — module d'alarmes & checks passifs (backend centreon-nsca).
//
// Fonctions pures partagées serveur/client :
// - types (règle d'alarme, config Centreon, mapping VM→hôte, pollers) ;
// - machine à états d'évaluation (seuil + fenêtre de confirmation) ;
// - construction de la trame NSCA (échappement `;` et retours à la ligne) ;
// - rendu du plugin_output (template {{vm}} {{metric}} {{value}} {{threshold}}) ;
// - génération du contenu send_nsca.cfg ;
// - séquence de commandes CLAPI de provisioning (documentée + testée).
//
// Conventions imposées : le mot de passe CLAPI / NSCA n'est JAMAIS loggué ;
// les noms d'hôte/service sont échappés avant insertion dans la trame NSCA.
// ---------------------------------------------------------------------------

import {
  effectiveSensorThreshold,
  type SensorAlarmData,
  type SensorThresholds,
} from './node-sensors.js';
import type { AuditFinding, AuditReplication } from './audit.js';
import { cephHealthCountersComplete, cephPgTone, type CephClusterPayload, type CephPayload } from './ceph.js';
import type { PveTaskInfo } from './types.js';

/** Sévérités d'une règle — mappées vers le return code NSCA. */
export type AlarmSeverity = 'ok' | 'warn' | 'crit' | 'unknown';

export type AlarmOperator = '>' | '<' | '=' | '!=';

/**
 * R4 (ALM-B.1, plan 17) — raison JUSTIFIÉE d'un état « pas de donnée » :
 * l'absence de donnée n'est jamais silencieuse, elle est expliquée.
 * - `target-missing` : VM / nœud absent du snapshot (endpoint joignable) ;
 * - `endpoint-down` : endpoint Proxmox injoignable (pas de snapshot) ;
 * - `source-silent` : source InfluxDB / Telegraf silencieuse (métriques capteurs) ;
 * - `metric-unavailable` : cible présente mais valeur indisponible (VM arrêtée,
 *   agent invité absent, capteur inconnu…) ;
 * - `target-replaced` : VM remplacée — empreinte (nom) différente (R5, ALM-B.3).
 */
export type NoDataReason =
  | 'target-missing'
  | 'endpoint-down'
  | 'source-silent'
  | 'metric-unavailable'
  | 'target-replaced';

/**
 * R4 (ALM-B.1) — comportement d'une règle quand la donnée manque au-delà de
 * `noDataSeconds` :
 * - `unknown` : bascule en état Inconnu (trame NSCA code 3) — défaut ;
 * - `keep` : état figé (comportement historique — ex. « ignorer les VM sans
 *   agent » pour les règles disque) ;
 * - `crit` : considéré comme CRITIQUE (trame code 2 — ex. « VM doit tourner »).
 */
export type NoDataState = 'unknown' | 'keep' | 'crit';

/** R4 — délai par défaut avant l'état « pas de donnée » (secondes). */
export const NO_DATA_SECONDS_DEFAULT = 600;

/**
 * R4 — borne le délai « pas de donnée » : 0 (ou négatif) = désactivé ; sinon
 * borné à [60, 86400] s (1 min … 1 jour) — évite une bascule instantanée
 * accidentelle et les délais déraisonnables. Valeurs non finies → défaut.
 */
export function clampNoDataSeconds(n: number): number {
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Math.max(Math.round(n), 60), 86_400);
}

/** Libellés FR des raisons « pas de donnée » (plugin_output + UI). */
const NO_DATA_REASON_LABELS: Record<NoDataReason, string> = {
  'target-missing': 'cible absente du snapshot (VM/nœud introuvable)',
  'endpoint-down': 'endpoint Proxmox injoignable',
  'source-silent': 'source InfluxDB/Telegraf silencieuse',
  'metric-unavailable': 'métrique indisponible (VM arrêtée, agent invité absent…)',
  'target-replaced': 'cible remplacée (nom différent)',
};

/** Libellé lisible d'une raison « pas de donnée » (inconnu → texte brut). */
export function noDataReasonLabel(reason: NoDataReason | string): string {
  return NO_DATA_REASON_LABELS[reason as NoDataReason] ?? String(reason);
}

/** Cible de la règle : une VM (vmid), un nœud Proxmox, ou le cluster (quorum). */
export type TargetKind = 'vm' | 'node' | 'cluster' | 'influx' | 'pbs' | 'group';

export interface AlarmTarget {
  kind: TargetKind;
  /** id de l'endpoint Proxmox surveillé (= le cluster si kind=cluster). */
  endpointId: string;
  /** Cluster Ceph explicite (optionnel) : lève l'ambiguïté d'un payload multi-clusters. */
  clusterId?: string;
  /** vmid si kind=vm. */
  vmid?: number;
  /** nom du nœud si kind=node. */
  node?: string;
  /** id du serveur PBS supervisé si kind=pbs (identité — config `pbs`). */
  serverId?: string;
  /** id du groupe si kind=group (ALM-F plan 57 F2 — store centreon-nsca). */
  groupId?: string;
  /** Disque SMART (métriques smart_temp_c / smart_health) — ex. `/dev/sda`. */
  device?: string;
  /** Capteur lm-sensors (métrique sensor_temp_c) — chip (ex. `amdgpu-pci-2300`). */
  chip?: string;
  /** Capteur lm-sensors (métrique sensor_temp_c) — feature (ex. `mem`). */
  feature?: string;
  /** Unité systemd (métrique systemd_unit_failed) — ex. `pve-firewall.service`. */
  unit?: string;
  /** Pool ZFS (métrique zfs_pool_state) — ex. `rpool`. */
  pool?: string;
  /** nom lisible (VM, nœud ou cluster) — affichage. */
  label: string;
}

/**
 * Métriques surveillables.
 * - Source snapshot poller (VmSummary / NodeHealth / cluster) : cpu_pct…
 *   cluster_qdevice. Les métriques de statut sont numérisées (1 = bon état,
 *   0 = mauvais) : vm_status (running=1), node_online (online=1),
 *   ip_reachable (1 IP atteignable), cluster_quorum (quorum ok=1, perdu=0 —
 *   cible « cluster »), cluster_qdevice (Qdevice up/absent=1, down=0,
 *   unknown=null — cible « cluster »).
 * - Source capteurs (InfluxDB raw via le module node-sensors, GitHub #4) :
 *   smart_temp_c / smart_health / sensor_temp_c / systemd_unit_failed /
 *   zfs_pool_state — cible « nœud » + identifiant du capteur (device,
 *   chip/feature, unit, pool). Statuts numérisés : 1 = bon état, 0 = mauvais,
 *   null = inconnu (pas d'échantillon).
 */
export type MetricId =
  | 'cpu_pct'
  | 'ram_pct'
  | 'disk_pct'
  | 'vm_status'
  | 'ip_reachable'
  | 'uptime_sec'
  | 'net_in_bps'
  | 'net_out_bps'
  | 'node_cpu_pct'
  | 'node_ram_pct'
  | 'node_disk_pct'
  | 'node_online'
  | 'cluster_quorum'
  | 'cluster_qdevice'
  | 'smart_temp_c'
  | 'smart_health'
  | 'sensor_temp_c'
  | 'systemd_unit_failed'
  | 'zfs_pool_state'
  | 'api_latency_ms'
  | 'task_failed'
  | 'task_failed_window'
  | 'replication_stale'
  | 'clock_drift'
  | 'backup_age'
  | 'backup_coverage'
  | 'config_drift'
  // 6.3 DRF (plan 57) — écartS critiques courants (driftSeverity 'crit', hors
  // planifiés ; les acceptés disparaissent de la baseline → déjà exclus).
  | 'config_drift_critical'
  // 6.5 WIF (plan 57) — VMs critiques (facteur ≥ 3) exposées down/protection-
  // lost au scénario panne de nœud (union par vmid sur tous les nœuds).
  | 'whatif_critical_exposed'
  // 6.2 BKP-A (plan 57) — serveurs PBS supervisés (cible kind=pbs).
  | 'pbs_backup_age_hours'
  | 'pbs_job_failures'
  | 'pbs_datastore_maintenance'
  // 6.1 ALM-F (plan 57 F2) — compteur de membres EN ALARME d'un groupe
  // (cible kind=group ; valeur agrégée, pas de collecte externe).
  | 'group_alarm_count'
  // 6.6 ALM-G (plan 57) — santé du moteur d'alarmes (fenêtre 24 h ; cibles
  // cluster, valeurs GLOBALES identiques pour toute cible — motif D9/influx).
  | 'alarm_send_failures_24h'
  | 'alarm_flaps_24h'
  // 63 lot 2b (ALM-G V2) — transitions « pas de donnée » sur 24 h (inconnu ≠ ok).
  | 'alarm_nodata_24h'
  // A3 lot 2 (GitHub #66) — fraîcheur collecte prox4u + boucle de redémarrages.
  | 'snapshot_age'
  | 'restart_loop'
  // INF-E (plan 54) — âge (h) de la dernière sauvegarde automatique InfluxDB réussie.
  | 'influx_backup_age_hours'
  // INF-G (plan 56, MASTER 6.4) — retard de consolidation (min) + silence de
  // la source d'écriture (min sans point dans raw). Cible `kind=influx`
  // (métriques serveur-GLOBALES).
  | 'influx_consolidation_lag_min'
  | 'influx_source_silent'
  // Point B (issue GitHub #8) — métriques Ceph (source InfluxDB raw via tables
  // ceph_* — script Telegraf prox4u-telegraf-ceph.sh). Cible kind=cluster
  // (Ceph est cluster-wide) ; `ceph_pool_usage` cible aussi un pool (target.pool).
  | 'ceph_health'
  | 'ceph_osd_out'
  | 'ceph_pg_degraded'
  | 'ceph_pool_usage';

export const METRIC_IDS: MetricId[] = [
  'cpu_pct',
  'ram_pct',
  'disk_pct',
  'vm_status',
  'ip_reachable',
  'uptime_sec',
  'net_in_bps',
  'net_out_bps',
  'node_cpu_pct',
  'node_ram_pct',
  'node_disk_pct',
  'node_online',
  'cluster_quorum',
  'cluster_qdevice',
  'smart_temp_c',
  'smart_health',
  'sensor_temp_c',
  'systemd_unit_failed',
  'zfs_pool_state',
  'api_latency_ms',
  'task_failed',
  'task_failed_window',
  'replication_stale',
  'clock_drift',
  'backup_age',
  'backup_coverage',
  'config_drift',
  'config_drift_critical',
  'whatif_critical_exposed',
  'pbs_backup_age_hours',
  'pbs_job_failures',
  'pbs_datastore_maintenance',
  'group_alarm_count',
  'alarm_send_failures_24h',
  'alarm_flaps_24h',
  'alarm_nodata_24h',
  'snapshot_age',
  'restart_loop',
  'influx_backup_age_hours',
  'influx_consolidation_lag_min',
  'influx_source_silent',
  'ceph_health',
  'ceph_osd_out',
  'ceph_pg_degraded',
  'ceph_pool_usage',
];

/**
 * ALM-D (plan 32 vague 2) — UNITÉ d'affichage d'une métrique (colonne « valeur
 * actuelle » du tableau v2). Symboles neutres (FR==EN). Statuts numérisés
 * (vm_status, node_online, cluster_quorum, cluster_qdevice, smart_health,
 * systemd_unit_failed, zfs_pool_state) et comptages (task_failed,
 * task_failed_window, backup_coverage, config_drift, restart_loop,
 * ip_reachable) → '' (pas d'unité ; le statut est porté par la colonne état).
 * `net_*` = octets/seconde (PVE `netin`/`netout` — même convention que
 * `formatBytes(netInBps)/s` côté plugin réseau). `replication_stale` et
 * `backup_age` sont en HEURES (sentinelles 1e6 h).
 */
const METRIC_UNITS: Record<MetricId, string> = {
  cpu_pct: '%',
  ram_pct: '%',
  disk_pct: '%',
  vm_status: '',
  ip_reachable: '',
  uptime_sec: 's',
  net_in_bps: 'B/s',
  net_out_bps: 'B/s',
  node_cpu_pct: '%',
  node_ram_pct: '%',
  node_disk_pct: '%',
  node_online: '',
  cluster_quorum: '',
  cluster_qdevice: '',
  smart_temp_c: '°C',
  smart_health: '',
  sensor_temp_c: '°C',
  systemd_unit_failed: '',
  zfs_pool_state: '',
  api_latency_ms: 'ms',
  task_failed: '',
  task_failed_window: '',
  replication_stale: 'h',
  clock_drift: 's',
  backup_age: 'h',
  backup_coverage: '',
  config_drift: '',
  config_drift_critical: '',
  whatif_critical_exposed: '',
  pbs_backup_age_hours: 'h',
  pbs_job_failures: '',
  pbs_datastore_maintenance: '',
  group_alarm_count: '',
  alarm_send_failures_24h: '',
  alarm_flaps_24h: '',
  alarm_nodata_24h: '',
  snapshot_age: 's',
  restart_loop: '',
  influx_backup_age_hours: 'h',
  influx_consolidation_lag_min: 'min',
  influx_source_silent: 'min',
  ceph_health: '',
  ceph_osd_out: '',
  ceph_pg_degraded: '',
  ceph_pool_usage: '%',
};

/** Unité d'affichage d'une métrique ('' = statut/comptage, pas d'unité). */
export function metricUnit(metric: MetricId): string {
  return METRIC_UNITS[metric] ?? '';
}

/** Poller Centreon cible (liste configurable — page de config du module). */
export interface CentreonPoller {
  /** id stable (slug) — identifié dans Centreon. */
  id: string;
  /** nom affiché (Linux, Windows, Infra…). */
  name: string;
  /**
   * IP du poller (daemon NSCA). Si renseignée, les trames des règles de ce
   * poller sont envoyées directement à cette IP ; sinon repli sur le serveur
   * NSCA du central (config.nsca.server).
   */
  ip?: string;
}

/** Configuration NSCA client (serveur central, port, chiffré, mot de passe). */
export interface NscaConfig {
  server: string;
  port: number;
  encrypt: boolean;
  /** mot de passe NSCA — jamais loggué. */
  password: string;
  /**
   * Délai d'envoi d'un lot NSCA (secondes) — R2 (ALM-A.2, plan 16) : au-delà,
   * le processus `send_nsca` est tué (SIGKILL) et le lot compte en échec.
   * Absent → défaut 10 s ; borné 1–120 s. Un lot porte jusqu'à 200 trames
   * (UN processus par lot) — l'ancien délai codé en dur (20 s/trame) rendait
   * le tick responsable de sa propre mise en veille.
   */
  timeoutSeconds?: number;
}

export type ProvisionTransport = 'clapi' | 'rest';
export type ClapiMode = 'ssh' | 'local';

/**
 * Configuration du module (page « Centreon (NSCA) » de l'administration).
 * Prox4u n'est PAS sur le central Centreon : le CLAPI est exécuté par SSH
 * (clapiMode=ssh) ; local est conservé pour les déploiements sur le central.
 */
export interface CentreonConfig {
  /** module fonctionnel actif (l'engine évalue + envoie les trames). */
  enabled: boolean;
  transport: ProvisionTransport;
  // --- CLAPI ---
  clapiMode: ClapiMode;
  clapiHost: string;
  clapiUser: string;
  /** mot de passe CLAPI — jamais loggué. */
  clapiPassword: string;
  // --- REST v1 ---
  restUrl: string;
  restUser: string;
  /** token d'API Centreon (Basic) — jamais loggué. */
  restToken: string;
  nsca: NscaConfig;
  /**
   * Heartbeat OK des services (secondes) : pour chaque règle active dans l'état
   * `ok`, une trame OK (code 0) est envoyée toutes les N secondes — le service
   * Centreon reste à l'état OK (et hors `Pending`) même sans alerte, et survit
   * aux restarts de l'engine (services volatiles). `0` = désactivé.
   */
  okHeartbeatSeconds: number;
  /**
   * Heartbeat D'ÉTAT des services en alarme (secondes) — R1 (ALM-A.1, plan 16) :
   * pour chaque règle active dans un état firing (warn/crit/unknown), la DERNIÈRE
   * trame d'alarme (code sévérité) est renvoyée périodiquement — le central
   * Centreon reste juste même après son propre redémarrage ou une trame perdue
   * (UDP / TCP coupé). Absent → défaut = `okHeartbeatSeconds` (normalisé par le
   * store). `0` = désactivé. Jamais de nouvel événement (ni timeline, ni
   * webhook) — c'est la même trame, pas une transition.
   */
  stateHeartbeatSeconds?: number;
  /**
   * Check hôte (secondes) : pour chaque hôte Centreon provisionné, une trame
   * `PROCESS_HOST_CHECK_RESULT` est envoyée toutes les N secondes, l'état étant
   * dérivé du target Proxmox (VM running → UP / stopped → DOWN, nœud online →
   * UP / offline → DOWN). `0` = désactivé.
   */
  hostCheckSeconds: number;
  /**
   * Balayage des hôtes orphelins (minutes) : toutes les N minutes, l'engine
   * supprime les hôtes Centreon créés par Prox4u (`managedHosts`) qui ne sont
   * plus ciblés par aucune règle et n'ont plus aucun service. `0` = désactivé.
   * Filet de sécurité : rattrape les orphelins laissés par un échec de
   * suppression (central down) — mêmes garde-fous que la suppression de règle.
   */
  orphanSweepMinutes: number;
}

/** Mapping VM Proxmox → hôte Centreon (auto-suggestion + override manuel). */
export interface VmMapping {
  endpointId: string;
  vmid: number;
  vmName: string;
  /** nom de l'hôte dans Centreon (override manuel). */
  centreonHost: string;
}

/**
 * Hôte Centreon AUTO-CRÉÉ par Prox4u (provisioning REST, hôte absent + IP
 * fournie). Seuls ces hôtes sont éligibles à la suppression automatique
 * (orphelins) — un hôte créé à la main par l'admin Centreon n'y figure jamais
 * et est donc préservé. `pollerId` = poller sur lequel l'hôte a été provisionné
 * (nécessaire à la régénération/déploiement de la config à la suppression).
 */
export interface ManagedHost {
  host: string;
  pollerId: string;
}

export type ProvisionStatus = 'ok' | 'error' | 'pending';

/** État de transmission de la dernière trame envoyée. */
export type NscaSendState = 'ok' | 'error';

/**
 * Renvoi différé d'une trame NSCA dont l'envoi a échoué — R1 (ALM-A.1, plan 16).
 * La trame est renvoyée TELLE QUELLE au tick suivant échu (`nextAt`), avec
 * backoff croissant (15 s → 30 s → 1 min → 5 min max) jusqu'au succès. Pas de
 * nouvel événement côté Prox4u (ni timeline, ni webhook) : c'est la MÊME trame.
 */
export interface PendingResend {
  /** Trame complète à renvoyer (`host\tservice\tcode\toutput\n`). */
  frame: string;
  /** Nombre de tentatives déjà effectuées (pilote le backoff). */
  attempts: number;
  /** Timestamp (ms) du prochain renvoi. */
  nextAt: number;
}

/** Règle de surveillance (alarme → check passif NSCA). */
export interface AlarmRule {
  id: string;
  name: string;
  target: AlarmTarget;
  metric: MetricId;
  operator: AlarmOperator;
  threshold: number;
  /** la condition doit persister ce nombre de secondes avant l'alarme. */
  confirmSeconds: number;
  /** sévérité déclenchée (mappée vers return code NSCA 1/2/3). */
  severity: AlarmSeverity;
  /**
   * ALM-E (plan 47) — palier **WARN** d'une règle DEUX NIVEAUX : avec ce champ,
   * `threshold` devient le palier CRIT et la valeur est évaluée en deux paliers
   * (voir `twoTierSeverity` + machine d'états moteur). MÊME opérateur ; valide
   * uniquement pour `>`/`<` (validation à l'écriture). `null`/absent = règle
   * MONO-NIVEAU (sévérité figée `severity`, comportement historique INTACT).
   */
  warnThreshold?: number | null;
  /** id du poller Centreon cible (CentreonPoller.id). */
  pollerId: string;
  /** nom de l'hôte dans Centreon. */
  centreonHost: string;
  /** nom du service passif dans Centreon. */
  centreonService: string;
  /** template du plugin_output : {{vm}} {{metric}} {{value}} {{threshold}}. */
  messageTemplate: string;
  active: boolean;
  // --- Moteur v2 (hystérésis / suppression / ack) ---
  /**
   * Seuil de récupération (hystérésis) — null = même seuil que le déclenchement.
   * La règle ne récupère que si la valeur repasse de l'autre côté de CE seuil
   * (ex. op « > » : déclenche >90, récupère ≤80) → zone morte anti-flapping.
   */
  recoveryThreshold: number | null;
  /**
   * Durée minimale de firing en secondes (0 = off) : une fois en alarme, la règle
   * reste en alarme au moins cette durée avant de pouvoir récupérer (anti-boucle).
   */
  suppressSeconds: number;
  /** timestamp (ms) du dernier acknowledgment (null = non ack). */
  acknowledgedAt: number | null;
  /** user ayant acké l'alarme (null = non ack). */
  acknowledgedBy: string | null;
  // --- Statuts (jamais bloquants — robustesse) ---
  provisionStatus: ProvisionStatus;
  provisionMessage: string;
  /** état de la dernière trame NSCA envoyée. */
  lastSendState: NscaSendState | null;
  lastSendMessage: string;
  /** timestamp (ms) de la dernière alarme (transition vers firing). */
  lastAlarmAt: number | null;
  /** timestamp (ms) du dernier heartbeat OK envoyé (null = jamais). */
  lastOkSendAt: number | null;
  /** plugin_output de la dernière trame. */
  lastOutput: string;
  /**
   * Canaux de notification webhook (ids NotifyChannel — piste A1, GitHub #46).
   * Vide / absent (défaut) = NSCA uniquement. Les ids inconnus sont ignorés au
   * fan-out. Complété à `[]` par la migration du store (pattern #20).
   */
  notifyChannels?: string[];
  /** état courant de la machine à états (ok = nomimal). */
  currentState: 'ok' | AlarmSeverity;
  // --- Suppression en attente (GitHub #20) — cohérence Prox4u ↔ Centreon ---
  /**
   * Suppression demandée mais le service Centreon n'a pas pu être supprimé
   * (central injoignable) → la règle reste en place et est réessayée
   * automatiquement (engine) jusqu'à succès. `false`/absent = pas en attente.
   */
  pendingDeletion?: boolean;
  /**
   * Renvoi différé d'une trame en échec (R1, ALM-A.1) — posé par l'engine quand
   * send_nsca échoue, consommé (renvoi puis suppression) au tick échu.
   * `null`/absent = rien en attente. Champ optionnel (D6 — add-only).
   */
  pendingResend?: PendingResend | null;
  /** dernière erreur de tentative de suppression du service Centreon (null = aucune). */
  pendingDeletionError?: string | null;
  /** timestamp (ms) de la dernière tentative de suppression (throttle du réessai). */
  pendingDeletionAt?: number | null;
  /**
   * R4 (ALM-B.1, plan 17) — délai SANS échantillon (secondes) avant la bascule
   * « pas de donnée » : 0 = désactivé, défaut `NO_DATA_SECONDS_DEFAULT` (600 s),
   * borné [60, 86400] (`clampNoDataSeconds`). Optional (D6 — add-only) : le
   * store migre les règles existantes vers ce défaut au chargement.
   */
  noDataSeconds?: number;
  /**
   * R4 (ALM-B.1) — comportement en l'absence de donnée : `unknown` (défaut,
   * trame code 3) · `keep` (état figé — comportement historique) · `crit`
   * (trame code 2). Optional (D6 — add-only).
   */
  noDataState?: NoDataState;
  /**
   * R5 (ALM-B.3, plan 17) — EMPREINTE d'identité de la cible VM : le NOM de
   * la VM au moment de la création (le vmid seul ne suffit pas — c'est le
   * numéro qui est réattribué quand une VM est remplacée). Mémorisée par la
   * route de création (ou par l'engine au premier tick pour les règles
   * héritées — null). Mismatch au nom courant → état Inconnu
   * (`target-replaced`) ; « Rattacher » la recalcule. `null`/absent = non
   * mémorisée (règle node/cluster ou héritage). Optional (D6 — add-only).
   */
  targetFingerprint?: string | null;
  /**
   * R4 (ALM-B.1) — champs d'ÉTAT « pas de donnée » lus sur la règle fusionnée
   * (R3 — stockés dans alarm-runtime.json, jamais dans la définition) :
   * dernier échantillon non-null vu + raison de l'état courant (null = donnée
   * présente). Optional (D6 — add-only).
   */
  lastSampleAt?: number | null;
  lastUnknownReason?: NoDataReason | null;
  /**
   * ALM-D (plan 32 vague 2) — champs d'ÉTAT VIVANTS lus sur la règle fusionnée
   * (R3 — stockés dans alarm-runtime.json, écrits par le moteur seul) :
   * dernière valeur échantillonnée (colonne « valeur actuelle » du tableau v2),
   * epoch ms du dernier changement d'état (« depuis quand ») et epoch ms du
   * dernier envoi NSCA tenté (« dernier envoi »). Optional (D6 — add-only).
   */
  lastValue?: number | null;
  stateChangedAt?: number | null;
  lastSendAt?: number | null;
  /** 63 lot 2b (ALM-G V2) — ring d'échantillons persistés (voir AlarmRuntimeState). */
  samples?: Array<{ t: number; v: number }> | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * R3 (ALM-A.3, plan 16) — ÉTAT D'EXÉCUTION d'une règle, séparé de sa
 * définition : écrit par LE MOTEUR SEUL (règle K7) dans
 * data/alarm-runtime.json (UNE écriture par passage, async) — la définition
 * (centreon-nsca.json) n'est réécrite que par les actions utilisateur
 * (routes). Les champs d'état restent acceptés en LECTURE sur AlarmRule
 * (migration tolérante — le store fusionne définition + état).
 */
export interface AlarmRuntimeState {
  currentState: AlarmRule['currentState'];
  lastAlarmAt: number | null;
  lastOkSendAt: number | null;
  lastOutput: string;
  lastSendState: NscaSendState | null;
  lastSendMessage: string;
  pendingResend: PendingResend | null;
  /**
   * R4 (ALM-B.1) — timestamp (ms) du DERNIER échantillon non-null vu (persisté
   * à la bascule « pas de donnée » — sert au badge « pas de donnée depuis … »).
   * Optional (D6 — add-only) : absent sur les fichiers runtime antérieurs →
   * défaut `null` au chargement.
   */
  lastSampleAt?: number | null;
  /**
   * R4 (ALM-B.1) — raison de l'état « pas de donnée » COURANT (null = la règle
   * a de la donnée). Non-null ⇒ la règle est en état justifié Inconnu/crit.
   * Optional (D6 — add-only).
   */
  lastUnknownReason?: NoDataReason | null;
  /**
   * ALM-D (plan 32 vague 2) — DERNIÈRE valeur échantillonnée (non-null) de la
   * règle, écrite par le moteur à chaque échantillon (colonne « valeur
   * actuelle » du tableau v2). Optional (D6 — add-only) : absent sur les
   * fichiers runtime antérieurs → défaut `null` au chargement.
   */
  lastValue?: number | null;
  /**
   * ALM-D — epoch ms du DERNIER changement d'état (toute transition : alarme /
   * récupération / bascule « pas de donnée » / retour de donnée) — colonne
   * « depuis quand ». Optional (D6 — add-only).
   */
  stateChangedAt?: number | null;
  /**
   * ALM-D — epoch ms du DERNIER envoi NSCA tenté (succès OU échec — le détail
   * porte `lastSendState`/`lastSendMessage`) — colonne « dernier envoi ».
   * Optional (D6 — add-only).
   */
  lastSendAt?: number | null;
  /**
   * 63 lot 2b (ALM-G V2) — ring d'ÉCHANTILLONS persistés de la règle
   * (1 point/minute, 500 conservés ≈ 8 h ; `t` = epoch ms du bucket, `v` =
   * valeur) — la « preuve visible » de la valeur récente, lue par
   * `GET /api/alarms/rules/:id/samples` et le graphe du panneau détail.
   * Optional (D6 — add-only) : absent sur les fichiers runtime antérieurs.
   */
  samples?: Array<{ t: number; v: number }> | null;
}

/** Fichier data/alarm-runtime.json (chmod 600, gitignoré) — état par règle. */
export interface AlarmRuntimeFile {
  version: 1;
  states: Record<string, AlarmRuntimeState>;
}

/** Champs d'état d'AlarmRule (R3) — séparés de la définition par le store. */
export const ALARM_RUNTIME_KEYS = [
  'currentState',
  'lastAlarmAt',
  'lastOkSendAt',
  'lastOutput',
  'lastSendState',
  'lastSendMessage',
  'pendingResend',
  'lastSampleAt',
  'lastUnknownReason',
  // ALM-D (plan 32 vague 2) — état vivant du tableau v2 (colonnes valeur
  // actuelle / depuis quand / dernier envoi). Add-only (D6).
  'lastValue',
  'stateChangedAt',
  'lastSendAt',
  // 63 lot 2b (ALM-G V2) — ring d'échantillons persisté (preuve visible).
  'samples',
] as const;

/** Fichier data/centreon-nsca.json (gitignoré, chmod 600). */
export interface CentreonNscaFile {
  version: 1;
  config: CentreonConfig;
  pollers: CentreonPoller[];
  mappings: VmMapping[];
  rules: AlarmRule[];
  /**
   * Hôtes Centreon auto-créés par Prox4u (éligibles à la suppression
   * automatique d'orphelin). Absent sur les fichiers créés avant la gestion
   * des orphelins → migration défaut `[]`.
   */
  managedHosts: ManagedHost[];
  /**
   * ALM-F (plan 57 F2) — groupes de règles d'alarme (cible kind=group).
   * Absent sur les fichiers créés avant → migration défaut `[]`.
   */
  groups?: AlarmGroup[];
}

/** ALM-F (plan 57 F2) — groupe de règles : cible agrégée d'une règle `group`. */
export interface AlarmGroup {
  id: string;
  name: string;
  /** endpoint Proxmox du groupe (filtre de la vue ; pas une identité machine). */
  endpointId: string;
  /** règles membres (ids) — l'état agrégé = pire état / compteur en alarme. */
  ruleIds: string[];
}

export interface AlarmStats {
  activeRules: number;
  inactiveRules: number;
  /**
   * R6 (ALM-C, plan 29) : TRANSITIONS vers l'alarme (to ≠ ok) sur 24 h, lues
   * dans le store timeline (alimenté par le moteur à chaque transition réelle)
   * — et non plus le nombre de règles ayant alarmé (sémantique fausse d'origine).
   * Sans store timeline (mocks) → 0.
   */
  alarms24h: number;
  /** R6 (ALM-C) : idem sur 7 jours. */
  alarms7d: number;
  /** R6 (ALM-C) : règles actives en état warn/crit MAINTENANT. */
  inAlarmNow: number;
  /** R6 (ALM-C) : règles actives en état « inconnu » (pas de donnée justifié). */
  unknownNow: number;
  /** R6 (ALM-C) : règles actives acquittées (acknowledgedAt non null). */
  ackedNow: number;
  /** R7b (ALM-C) : règles actives couvertes par une fenêtre de maintenance ACTIVE (S7). */
  inMaintenance: number;
  provisionOk: number;
  provisionError: number;
  provisionPending: number;
}

/**
 * ALM-D (plan 32 vague 2, règle K5) — OVERLAY VIVANT d'une règle, publié par
 * l'engine sur le canal bus « alarms » à la fin de chaque tick puis relayé aux
 * clients WS. La page v2 le fusionne par `id` sur le GET /api/alarms — les
 * tampons internes du moteur ne sont JAMAIS lus par une route (K5/K6).
 */
export interface AlarmLiveRule {
  id: string;
  /** État courant de la machine à états (ok/warn/crit/unknown). */
  currentState: AlarmRule['currentState'];
  /** Dernière valeur échantillonnée (null = jamais / pas de donnée). */
  lastValue: number | null;
  /** Epoch ms du dernier changement d'état (null = inconnu — fichier antérieur). */
  stateChangedAt: number | null;
  /** Epoch ms du dernier envoi NSCA tenté (null = jamais). */
  lastSendAt: number | null;
  /** Résultat du dernier envoi ('ok'/'error' ; null = jamais envoyé). */
  lastSendState: NscaSendState | null;
  /** Règle acquittée (acknowledgedAt non null). */
  acknowledged: boolean;
  /** Règle en SOURDINE — une fenêtre de maintenance ACTIVE la couvre (S7). */
  muted: boolean;
}

/** Payload du canal bus « alarms » — overlay vivant de TOUTES les règles. */
export interface AlarmsLivePayload {
  /** Epoch ms de la publication (fin de tick engine). */
  generatedAt: number;
  rules: AlarmLiveRule[];
}

// ---------------------------------------------------------------------------
// Return codes NSCA
// ---------------------------------------------------------------------------

export const NSCA_OK = 0;
export const NSCA_WARNING = 1;
export const NSCA_CRITICAL = 2;
export const NSCA_UNKNOWN = 3;

/** Mappage sévérité → return code NSCA. */
export function nscaReturnCode(severity: AlarmSeverity): number {
  switch (severity) {
    case 'ok':
      return NSCA_OK;
    case 'warn':
      return NSCA_WARNING;
    case 'crit':
      return NSCA_CRITICAL;
    case 'unknown':
      return NSCA_UNKNOWN;
  }
}

// ---------------------------------------------------------------------------
// Échappement trame NSCA
// ---------------------------------------------------------------------------

/**
 * Échappe un champ de trame NSCA : les `;` et retours à la ligne cassent la
 * trame (séparateur Centreon / fin de ligne) → ils deviennent `\;` et `\n`
 * (séquence littérale). Tabulations → espace.
 */
export function escapeNscaField(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\t/g, ' ').replace(/;/g, '\\;').replace(/\r?\n/g, '\\n');
}

/**
 * Construit la trame NSCA : `<host>\t<service>\t<code>\t<output>\n`.
 * Le nom d'hôte et le service sont échappés (injection `;` impossible).
 *
 * ALM-E (plan 47, D3) — `perfdata` (voir `nscaPerfdata`) : suffixe NAGIOS BRUT
 * ajouté APRÈS l'output échappé (`...⇥output|'metric'=value;warn;crit;;\n`).
 * Les `;` de la perfdata NE sont PAS échappées : c'est le format que le parser
 * Centreon/Nagios lit pour alimenter les graphes. GATE labo validé sur le
 * Centreon réel (sinon repli documenté — STATUS.md). Trames SERVICE uniquement.
 */
export function buildNscaFrame(host: string, service: string, code: number, output: string, perfdata?: string | null): string {
  const pd = perfdata != null && perfdata !== '' ? `|${perfdata}` : '';
  return `${escapeNscaField(host)}\t${escapeNscaField(service)}\t${code}\t${escapeNscaField(output)}${pd}\n`;
}

/**
 * ALM-E (plan 47, D3) — perfdata Nagios d'une trame de service :
 * `'metric'=value;warn;crit;;` (label entre apostrophes simples, valeur
 * arrondie au centième, limites absentes = champ vide). Séparateurs `;` BRUTS
 * (format attendu par le parser Centreon pour les graphes — voir
 * `buildNscaFrame`). `value` null/NaN → chaîne vide (pas de perfdata).
 */
export function nscaPerfdata(label: string, value: number | null, warnThreshold: number | null, critThreshold: number | null): string {
  if (value == null || !Number.isFinite(value)) return '';
  const v = Math.round(value * 100) / 100;
  const w = warnThreshold != null && Number.isFinite(warnThreshold) ? warnThreshold : '';
  const c = critThreshold != null && Number.isFinite(critThreshold) ? critThreshold : '';
  return `'${label}'=${v};${w};${c};;`;
}

/**
 * Construit la trame NSCA de CHECK HÔTE : `<host>\t<code>\t<output>\n` — 3 champs,
 * SANS le service (format documenté de send_nsca/nsca-ng : « host check results
 * are expected in the same format, just without the service description »). Le
 * daemon en génère un `PROCESS_HOST_CHECK_RESULT`. Le nom d'hôte et l'output
 * sont échappés (injection `;` impossible).
 */
export function buildNscaHostFrame(host: string, code: number, output: string): string {
  return `${escapeNscaField(host)}\t${code}\t${escapeNscaField(output)}\n`;
}

/**
 * Quoting d'un argument shell (guillemets simples) : TOUT est littéral, seul le
 * guillemet simple est échappé (`'` → `'\''`). Utilisé pour passer host/service/
 * poller/utilisateur aux commandes CLAPI exécutées par un shell : aucun
 * métacaractère shell (`"` `` ` `` `$` `|` `&` …) n'est interprété, même si le
 * nom provient d'une règle d'alarme saisie par un utilisateur.
 */
export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

// ---------------------------------------------------------------------------
// Rendu du plugin_output
// ---------------------------------------------------------------------------

/**
 * Rend le template de message : remplace `{{clé}}` par la valeur.
 * Variables : {{vm}}, {{metric}}, {{value}}, {{threshold}} (+ toute autre
 * clé passée). Les variables absentes restent telles quelles (débogage).
 */
export function renderOutput(template: string, vars: Record<string, string | number | null | undefined>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (whole, key: string) => {
    const v = vars[key];
    return v === undefined || v === null ? whole : String(v);
  });
}

// ---------------------------------------------------------------------------
// Nommage par défaut
// ---------------------------------------------------------------------------

/** Raccourci lisible d'une métrique pour le nom de service Centreon. */
const METRIC_SHORT: Record<MetricId, string> = {
  cpu_pct: 'CPU',
  ram_pct: 'RAM',
  disk_pct: 'DISK',
  vm_status: 'VM-STATUS',
  ip_reachable: 'IP-REACHABLE',
  uptime_sec: 'UPTIME',
  net_in_bps: 'NET-IN',
  net_out_bps: 'NET-OUT',
  node_cpu_pct: 'NODE-CPU',
  node_ram_pct: 'NODE-RAM',
  node_disk_pct: 'NODE-DISK',
  node_online: 'NODE-ONLINE',
  cluster_quorum: 'CLUSTER-QUORUM',
  cluster_qdevice: 'CLUSTER-QDEVICE',
  smart_temp_c: 'SMART-TEMP',
  smart_health: 'SMART-HEALTH',
  sensor_temp_c: 'SENSOR-TEMP',
  systemd_unit_failed: 'SYSTEMD-UNIT',
  zfs_pool_state: 'ZFS-POOL',
  api_latency_ms: 'API-LATENCY',
  task_failed: 'TASK-FAILED',
  task_failed_window: 'TASK-FAILED-WINDOW',
  replication_stale: 'REPL-STALE',
  clock_drift: 'CLOCK-DRIFT',
  backup_age: 'BACKUP-AGE',
  backup_coverage: 'BACKUP-COVERAGE',
  config_drift: 'CONFIG-DRIFT',
  config_drift_critical: 'CONFIG-DRIFT-CRIT',
  whatif_critical_exposed: 'WHATIF-EXPOSED',
  pbs_backup_age_hours: 'PBS-BKP-AGE',
  pbs_job_failures: 'PBS-JOB-FAIL',
  pbs_datastore_maintenance: 'PBS-DS-MAINT',
  group_alarm_count: 'GROUP-ALARM',
  alarm_send_failures_24h: 'ENGINE-SEND-FAIL',
  alarm_flaps_24h: 'ENGINE-FLAPS',
  alarm_nodata_24h: 'ENGINE-NODATA',
  snapshot_age: 'SNAPSHOT-AGE',
  restart_loop: 'RESTART-LOOP',
  influx_backup_age_hours: 'INFLUX-BKP-AGE',
  influx_consolidation_lag_min: 'INFLUX-CONS-LAG',
  influx_source_silent: 'INFLUX-SRC-SILENT',
  ceph_health: 'CEPH-HEALTH',
  ceph_osd_out: 'CEPH-OSD-OUT',
  ceph_pg_degraded: 'CEPH-PG-DEG',
  ceph_pool_usage: 'CEPH-POOL-USE',
};

// ---------------------------------------------------------------------------
// Métriques capteurs (source InfluxDB raw — module node-sensors, GitHub #4)
// ---------------------------------------------------------------------------

/**
 * Métriques capteurs : leur source est InfluxDB raw (agent Telegraf sur le
 * nœud), PAS le snapshot poller. Toutes ciblent un NŒUD + un identifiant
 * (device / chip+feature / unit / pool).
 */
export const SENSOR_METRICS: MetricId[] = [
  'smart_temp_c',
  'smart_health',
  'sensor_temp_c',
  'systemd_unit_failed',
  'zfs_pool_state',
];

export function isSensorMetric(metric: MetricId): boolean {
  return (SENSOR_METRICS as MetricId[]).includes(metric);
}

/**
 * Champs de cible REQUIS par une métrique capteur (validation serveur +
 * sélecteurs du formulaire). Toutes les métriques capteurs exigent aussi
 * `node` (kind=node) — c'est le champ commun, pas dans la liste.
 */
export function sensorTargetFields(metric: MetricId): string[] {
  switch (metric) {
    case 'smart_temp_c':
    case 'smart_health':
      return ['device'];
    case 'sensor_temp_c':
      return ['chip', 'feature'];
    case 'systemd_unit_failed':
      return ['unit'];
    case 'zfs_pool_state':
      return ['pool'];
    default:
      return [];
  }
}

/**
 * Valeur NUMÉRIQUE d'une métrique capteur depuis les données node-sensors
 * (InfluxDB raw — dernier point par cible). Convention statut : 1 = bon état,
 * 0 = mauvais état, null = inconnu (pas d'échantillon — ni alarme ni récup).
 *
 * - smart_temp_c        : température disque (°C) — 0 = pas de capteur → null.
 * - smart_health        : 1 = PASSED, 0 = FAILED, null = inconnue (pas un échec).
 * - sensor_temp_c       : température capteur (°C), null si pas de lecture.
 * - systemd_unit_failed : 1 = saine (unité connue et non échouée), 0 = failed/error ;
 *                         null si l'unité est INCONNUE (agent down / mauvais nom)
 *                         — pas de faux OK.
 * - zfs_pool_state      : 1 = ONLINE, 0 = DEGRADED/OFFLINE, null = pool inconnue.
 */
export function sensorMetricValue(metric: MetricId, target: AlarmTarget, data: SensorAlarmData): number | null {
  switch (metric) {
    case 'smart_temp_c': {
      const d = data.smart.find((s) => s.node === target.node && s.device === target.device);
      if (!d || d.tempC == null || d.tempC === 0) return null; // 0 = pas de capteur
      return d.tempC;
    }
    case 'smart_health': {
      const d = data.smart.find((s) => s.node === target.node && s.device === target.device);
      if (!d || d.healthOk == null) return null; // inconnue ≠ échec (RAID, disque virtuel)
      return d.healthOk ? 1 : 0;
    }
    case 'sensor_temp_c': {
      const r = data.sensors.find((s) => s.node === target.node && s.chip === target.chip && s.feature === target.feature);
      return r?.tempInput ?? null;
    }
    case 'systemd_unit_failed': {
      const known = data.units.find((u) => u.node === target.node && u.name === target.unit);
      if (!known) return null; // unité inconnue → pas d'échantillon (pas de faux OK)
      const failed = data.failedUnits.find((u) => u.node === target.node && u.name === target.unit);
      return failed ? 0 : 1;
    }
    case 'zfs_pool_state': {
      const z = data.zfsPools.find((p) => p.node === target.node && p.poolName === target.pool);
      if (!z || z.poolState == null) return null;
      return z.poolState === 'ONLINE' ? 1 : 0;
    }
    default:
      return null;
  }
}

/**
 * Seuils EFFECTIFS d'une règle capteur (GitHub #4) :
 * - `sensor_temp_c` : le seuil effectif du capteur (perso ≤ firmware, onglet
 *   admin « Seuils capteurs ») PRIME sur le seuil de la règle — l'alarme suit
 *   le seuil effectif même après modification. Le seuil de la règle sert de
 *   REPLI si aucun seuil n'est défini (ni perso ni firmware).
 * - Cohérence hystérésis : si le seuil de récupération se retrouve du mauvais
 *   côté du seuil effectif (seuil perso modifié après création de la règle),
 *   repli sur le seuil de déclenchement (pas de zone morte inversée).
 */
export function resolveSensorThresholds(
  metric: MetricId,
  target: AlarmTarget,
  data: SensorAlarmData | null,
  thresholds: SensorThresholds,
  rule: { threshold: number; recoveryThreshold: number | null; operator: AlarmOperator },
): { threshold: number; recoveryThreshold: number | null } {
  let threshold = rule.threshold;
  if (metric === 'sensor_temp_c' && data) {
    const reading = data.sensors.find((s) => s.node === target.node && s.chip === target.chip && s.feature === target.feature);
    const eff = reading ? effectiveSensorThreshold(reading, thresholds) : null;
    if (eff !== null) threshold = eff;
  }
  let recoveryThreshold = rule.recoveryThreshold;
  if (recoveryThreshold !== null) {
    if (rule.operator === '>' && recoveryThreshold >= threshold) recoveryThreshold = threshold;
    if (rule.operator === '<' && recoveryThreshold <= threshold) recoveryThreshold = threshold;
  }
  return { threshold, recoveryThreshold };
}

// ---------------------------------------------------------------------------
// Métriques Ceph (point B — issue GitHub #8 — source InfluxDB raw, tables ceph_*)
// ---------------------------------------------------------------------------

/**
 * Métriques Ceph : leur source est InfluxDB raw (script Telegraf
 * `prox4u-telegraf-ceph.sh` — CLI `ceph` sur le nœud mon), PAS le snapshot
 * poller. Cibles `kind=cluster` (Ceph est cluster-wide) ; `ceph_pool_usage`
 * exige en plus `target.pool`. Convention statut : 1 = bon état, 0 = mauvais,
 * null = inconnu (aucune donnée Ceph collectée → pas d'échantillon, jamais de
 * faux OK).
 */
export const CEPH_METRICS: MetricId[] = ['ceph_health', 'ceph_osd_out', 'ceph_pg_degraded', 'ceph_pool_usage'];

export function isCephMetric(metric: MetricId): boolean {
  return (CEPH_METRICS as MetricId[]).includes(metric);
}

/**
 * Champs de cible REQUIS par une métrique Ceph (validation serveur +
 * formulaire). `ceph_pool_usage` exige `pool` (nom du pool Ceph, ex. `lab-rbd`) ;
 * les autres n'ont pas de champ supplémentaire (cible cluster seule).
 */
export function cephTargetFields(metric: MetricId): string[] {
  switch (metric) {
    case 'ceph_pool_usage':
      return ['pool'];
    default:
      return [];
  }
}

/**
 * Valeur NUMÉRIQUE d'une métrique Ceph depuis le payload Ceph (InfluxDB raw —
 * dernier point par clé, fenêtre 10 min — `fetchCephData`). Convention statut :
 * 1 = bon état, 0 = mauvais, null = inconnu (pas d'échantillon).
 *
 * - ceph_health       : 1 = HEALTH_OK, 0 = HEALTH_WARN/HEALTH_ERR ; null si pas
 *                       de donnée santé (table ceph_health vide).
 * - ceph_osd_out      : 1 = tous les OSDs in+up, 0 = au moins un OSD out ou down ;
 *                       null si aucun OSD connu (table ceph_osd vide).
 * - ceph_pg_degraded  : 1 = tous les PGs active+clean, 0 = au moins un PG dans un
 *                       autre état ; null si aucun PG connu (table ceph_pg vide).
 * - ceph_pool_usage   : % utilisé du pool ciblé (target.pool) ; null si le pool
 *                       est inconnu ou sans lecture used_pct.
 *
 * En payload v2 multi-clusters, `target.clusterId` lève l'ambiguïté ; sans
 * identifiant, un payload ambigu ou plusieurs clusters donnent null.
 */
type CephAlarmPayload = CephPayload & {
  /** Champs v2 optionnels : le payload legacy reste accepté sans eux. */
  clusters?: CephClusterPayload[];
  ambiguous?: boolean;
};

/**
 * Sélectionne UNE source Ceph sans jamais deviner le FSID.
 *
 * - payload legacy (pas de `clusters`) : la projection top-level reste utilisée
 *   uniquement si elle n'est pas explicitement ambiguë ;
 * - `clusters` présent : un seul cluster peut être utilisé sans `clusterId`,
 *   plusieurs clusters exigent `target.clusterId` ;
 * - `target.clusterId` présent : seul ce FSID est sélectionné, même si le
 *   payload global est marqué ambigu ; un identifiant absent/doublon → null.
 */
function cephMetricSource(target: AlarmTarget, data: CephAlarmPayload): CephPayload | CephClusterPayload | null {
  const clusters = data.clusters;
  if (clusters !== undefined) {
    if (!Array.isArray(clusters)) return null;
    if (target.clusterId !== undefined) {
      const requested = target.clusterId.trim();
      // `unknown` est une absence d'identité, pas un FSID sélectionnable.
      if (!requested || requested.toLowerCase() === 'unknown') return null;
      const matches = clusters.filter((c) => c.clusterId === requested);
      return matches.length === 1 && matches[0].clusterId !== 'unknown' ? matches[0] : null;
    }
    if (data.ambiguous || clusters.length !== 1) return null;
    const only = clusters[0];
    return only && only.clusterId !== 'unknown' ? only : null;
  }
  if (target.clusterId !== undefined || data.ambiguous) return null;
  return data;
}

export function cephMetricValue(
  metric: MetricId,
  target: AlarmTarget,
  data: (CephPayload & { clusters?: CephClusterPayload[]; ambiguous?: boolean }) | null,
): number | null {
  if (!data) return null;
  const source = cephMetricSource(target, data);
  if (!source) return null;
  // Une vue v2 obsolète conserve les dernières valeurs pour l'affichage, mais
  // ne peut jamais produire une récupération Centreon ou un faux OK.
  if ('stale' in source && source.stale) return null;
  switch (metric) {
    case 'ceph_health': {
      if (!source.health) return null;
      const st = (source.health.status || '').toUpperCase();
      // Une mauvaise nouvelle reste une alarme même si une autre section est
      // incomplète ; seul un OK ne peut pas être déduit d'une lecture partielle.
      if (st === 'HEALTH_WARN' || st === 'HEALTH_ERR') return 0;
      if (st === 'HEALTH_OK') {
        const incomplete = source.incompleteSections ?? [];
        if (incomplete.includes('health') || incomplete.includes('checks') ||
            !cephHealthCountersComplete(source.health) || source.health.checks.length > 0) {
          return null;
        }
        return 1;
      }
      return null; // statut inconnu (vide / autre) → pas d'échantillon
    }
    case 'ceph_osd_out': {
      if (source.osds.length === 0) return null;
      let unknown = false;
      for (const o of source.osds) {
        if (o.state === 'out' || o.up === false) return 0;
        // `in` + up inconnu ne permet pas de conclure « tous in+up ».
        if (o.state === 'unknown' || o.up == null) unknown = true;
      }
      if (source.incompleteSections?.includes('osds')) return null;
      return unknown ? null : 1;
    }
    case 'ceph_pg_degraded': {
      if (source.pgs.length === 0) return null;
      let unknown = false;
      let hasBadPg = false;
      for (const p of source.pgs) {
        const tone = cephPgTone(p.state ?? '');
        const count = typeof p.count === 'number' && Number.isFinite(p.count) && p.count > 0 ? p.count : null;
        // Un compteur absent, nul, négatif ou non fini ne permet pas de savoir
        // si cet état représente un PG réel. Une mauvaise nouvelle avec un
        // compteur valide reste prioritaire ; sinon le résultat est inconnu.
        if (count == null || tone === 'unknown') {
          unknown = true;
          continue;
        }
        if (tone !== 'ok') hasBadPg = true;
      }
      if (hasBadPg) return 0;
      if (unknown || source.incompleteSections?.includes('pgs')) return null;
      return 1;
    }
    case 'ceph_pool_usage': {
      if (!target.pool) return null;
      if (source.incompleteSections?.includes('pools')) return null;
      const matches = source.pools.filter((x) => x.pool === target.pool);
      if (matches.length === 0) return null;
      // Plusieurs collecteurs peuvent exposer le même pool : une valeur
      // différente ne doit pas être choisie par ordre de tableau.
      const values = [...new Set(matches.map((x) => x.usedPct))];
      if (values.length !== 1) return null;
      const value = values[0];
      return typeof value === 'number' && Number.isFinite(value) ? value : null;
    }
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// Métriques ÉVÉNEMENTIELLES (piste A3, GitHub #47 — lot 1 ; piste B1, GitHub
// #48 — backup_age / backup_coverage, valeurs dans `backups.ts`)
//
// Valeurs dérivées d'événements PVE (tâches, réplication, backups) ou de
// constats d'audit (dérive d'horloge) — PAS le snapshot poller ni InfluxDB. Sémantique
// « fire-once / clear-once » par COMPTAGE FENÊTRÉ 1/0 : la valeur reste à 1
// tant que l'événement est présent dans la fenêtre (ex. tâche échouée < 1 h),
// retombe à 0 quand il en sort → la machine à états existante déclenche une
// fois (trigger tenu confirmSeconds) et résout une fois (recover = condition
// absente confirmSeconds). Hystérésis / suppression / ack / fan-out webhook
// s'appliquent tels quels — zéro nouvelle machine à états.
// ---------------------------------------------------------------------------

export const EVENT_METRICS: MetricId[] = ['task_failed', 'task_failed_window', 'replication_stale', 'clock_drift', 'backup_age', 'backup_coverage', 'config_drift', 'config_drift_critical', 'whatif_critical_exposed', 'pbs_backup_age_hours', 'pbs_job_failures', 'pbs_datastore_maintenance', 'group_alarm_count', 'alarm_send_failures_24h', 'alarm_flaps_24h', 'alarm_nodata_24h', 'snapshot_age', 'restart_loop', 'influx_backup_age_hours', 'influx_consolidation_lag_min', 'influx_source_silent'];

// INF-E (plan 54 — D9) : `influx_backup_age_hours` = valeur CONTINUE (comme
// `backup_age`/`clock_drift`) — âge en HEURES de la dernière sauvegarde
// automatique InfluxDB réussie, MAILLON FAIBLE (max des groupes activés) ;
// null si le planificateur est désactivé ou jamais de réussite (état noData).
// Cible `kind=cluster` (valeur serveur-globale — identique pour toute cible).

export function isEventMetric(metric: MetricId): boolean {
  return (EVENT_METRICS as MetricId[]).includes(metric);
}

/**
 * Sentinelle « âge effectif infini » (heures) pour `replicationStaleValue` :
 * un job en échec (ou jamais exécuté) compte comme si sa dernière
 * synchronisation datait d'un million d'heures → toute règle
 * `> <seuil raisonnable>` déclenche.
 */
export const REPLICATION_STALE_SENTINEL_HOURS = 1_000_000;

/**
 * `task_failed` (vm / nœud) — NOMBRE de tâches PVE en échec sur la cible dans
 * la fenêtre [now − windowMs, now] (fenêtrage figé côté appelant, ex. 1 h) :
 * - **échec = tâche TERMINÉE (`endtime` renseigné) avec `status ≠ 'OK'`** —
 *   PVE 9.1 met le message d'erreur BRUT dans `status` (ex. « command …
 *   failed: exit code 100 »), pas le littéral « FAILED » ; les tâches en
 *   cours (endtime null) sont ignorées ;
 * - instant de référence = `endtime` ;
 * - cible vm : `id` PVE (= vmid en CHAÎNE) · cible nœud : `node` (tâches
 *   EXÉCUTÉES sur le nœud) · cible cluster : 0 (n/a).
 *
 * Retourne 0 si aucune tâche en échec (règle typique : op « > » seuil 0).
 */
export function filterFailedTasks(tasks: PveTaskInfo[], target: AlarmTarget, nowMs: number, windowMs: number): number {
  if (target.kind === 'cluster' || target.kind === 'influx') return 0;
  const sinceSec = (nowMs - windowMs) / 1000;
  let count = 0;
  for (const t of tasks) {
    if (t.endtime == null || t.status === 'OK') continue; // en cours ou succès
    if (!(t.endtime >= sinceSec)) continue; // hors fenêtre
    if (target.kind === 'vm') {
      if (String(t.id) !== String(target.vmid ?? '')) continue; // `id` = vmid (chaîne)
    } else if (t.node !== target.node) continue;
    count += 1;
  }
  return count;
}

/**
 * `task_failed_window` (C2, GitHub #53) — NOMBRE de tâches PVE en échec dans
 * la fenêtre [now − windowMs, now] (fenêtre figée 24 h côté appelant), vue
 * **cluster** (complément de `task_failed` 1 h par vm/nœud) :
 * - mêmes critères d'échec que `filterFailedTasks` (endtime renseigné +
 *   `status ≠ 'OK'`, instant de référence = `endtime`) ;
 * - `node` fourni → seules les tâches EXÉCUTÉES sur ce nœud comptent ;
 *   `node` omis → toutes les tâches du endpoint (cible cluster).
 *
 * Retourne 0 si aucune tâche en échec (règle typique : op « > » seuil 0).
 */
export function failedTaskCount(tasks: PveTaskInfo[], nowMs: number, windowMs: number, node?: string): number {
  const sinceSec = (nowMs - windowMs) / 1000;
  let count = 0;
  for (const t of tasks) {
    if (t.endtime == null || t.status === 'OK') continue; // en cours ou succès
    if (!(t.endtime >= sinceSec)) continue; // hors fenêtre
    if (node != null && t.node !== node) continue;
    count += 1;
  }
  return count;
}

/**
 * `replication_stale` (nœud) — ÂGE EFFECTIF MAX (heures) des jobs de
 * réplication du nœud :
 * - aucun job sur le nœud (ou cache vide) → 0 (rien à surveiller) ;
 * - job en échec (`lastResult !== 'ok'`) OU jamais exécuté (âge null) →
 *   SENTINELLE (âge « infini » : le RPO est déjà violé) ;
 * - sinon âge max de la dernière fin (`lastEndAgeHours`).
 *
 * Règle typique : op « > » seuil = âge max toléré en heures (ex. 24).
 */
export function replicationStaleValue(replications: AuditReplication[], node: string): number {
  const jobs = replications.filter((r) => r.node === node);
  if (jobs.length === 0) return 0;
  let max = 0;
  for (const j of jobs) {
    if (j.lastResult !== 'ok' || j.lastEndAgeHours == null) return REPLICATION_STALE_SENTINEL_HOURS;
    if (j.lastEndAgeHours > max) max = j.lastEndAgeHours;
  }
  return max;
}

/**
 * `clock_drift` (nœud) — DÉRIVE D'HORLOGE (secondes, valeur absolue) du nœud,
 * lue dans les constats d'audit `system.time_synchronisation` (calculés par le
 * poller via le header `Date` des réponses API — précision 1 s) :
 * - constat présent (|drift| ≥ seuil warn de l'audit, ≥ 1 s par défaut) →
 *   `params.driftSec` en valeur absolue ;
 * - aucun constat → 0 (nœud synchronisé sous le seuil de détection).
 *
 * Règle typique : op « > » seuil 0,5 (déclenche dès qu'un constat existe,
 * récupère quand le drift repasse sous le seuil de détection de l'audit).
 */
export function clockDriftValue(findings: AuditFinding[], node: string): number {
  for (const f of findings) {
    if (f.check !== 'system.time_synchronisation') continue;
    if (f.target.kind !== 'node' || f.target.node !== node) continue;
    const d = f.params?.driftSec;
    if (typeof d === 'number' && Number.isFinite(d)) return Math.abs(d);
  }
  return 0;
}

/**
 * `snapshot_age` (A3 lot 2, GitHub #66) — ÂGE EN SECONDES du dernier snapshot
 * RÉUSSI de l'endpoint (fraîcheur de la collecte prox4u elle-même — complément
 * de `node_online`/`vm_status` qui mesurent l'état PVE, pas la collecte) :
 * - `generatedAt` absent/null (endpoint jamais sondé avec succès) → `null`
 *   (pas d'échantillon — posture honnête : « jamais mesuré » ≠ « trop vieux ») ;
 * - sinon `(now - generatedAt) / 1000` borné ≥ 0.
 *
 * Règle typique : op « > » seuil 600 (collecte figée depuis 10 min), cible
 * cluster. L'endpoint DOWN fait VIEILLIR la valeur (le snapshot garde le
 * dernier réussi) → l'alerte se déclenche bien pendant la panne.
 */
export function snapshotAgeValue(generatedAt: number | null | undefined, now: number): number | null {
  if (generatedAt == null || !Number.isFinite(generatedAt)) return null;
  return Math.max(0, Math.floor((now - generatedAt) / 1000));
}

/**
 * `restart_loop` (A3 lot 2, GitHub #66) — détecteur de BOUCLE DE
 * REDÉMARRAGES par reset d'uptime. Un reset = `uptimeSec` en DIMINUTION par
 * rapport à l'échantillon précédent de la même cible (vm/nœud). La valeur est
 * le NOMBRE DE RESETS sur la fenêtre glissante (par défaut 1 h) :
 * - ≥ 2 resets dans la fenêtre → boucle probable (règle typique : op « > »
 *   seuil 0 sur une valeur fire-once — ici on expose le comptage brut, le
 *   seuil reste libre : > 1 = « au moins 2 redémarrages sur 1 h ») ;
 * - 0/1 reset → 0 (un seul redémarrage n'est pas une boucle).
 *
 * État EN MÉMOIRE (par cible) : purgé au restart serveur = ré-apprentissage
 * de la fenêtre (cohérent avec la sémantique fire-once du moteur). Limite
 * assumée v1 : une MIGRATION de vm change l'uptime → possible faux reset ;
 * 2 migrations en 1 h = faux positif rare, documenté.
 */
export const RESTART_LOOP_LOOKBACK_MS = 3_600_000;
export const RESTART_LOOP_MIN_RESETS = 2;

export class RestartTracker {
  /** Dernier uptime vu par cible + horodatages des resets dans la fenêtre. */
  private last = new Map<string, number>();
  private resets = new Map<string, number[]>();

  /**
   * Note un échantillon d'uptime pour `key` (ex. `ep1|vm|101`) et renvoie le
   * nombre de resets dans la fenêtre terminant à `now`. Premier échantillon
   * d'une cible = référence (jamais un reset). `uptimeSec` non fini ignoré.
   */
  observe(key: string, uptimeSec: number, now: number, lookbackMs = RESTART_LOOP_LOOKBACK_MS): number {
    if (!Number.isFinite(uptimeSec)) return this.countInWindow(key, now, lookbackMs);
    const prev = this.last.get(key);
    if (prev !== undefined && uptimeSec < prev) {
      const list = this.resets.get(key) ?? [];
      list.push(now);
      this.resets.set(key, list);
    }
    this.last.set(key, uptimeSec);
    return this.countInWindow(key, now, lookbackMs);
  }

  private countInWindow(key: string, now: number, lookbackMs: number): number {
    const list = (this.resets.get(key) ?? []).filter((t) => t >= now - lookbackMs);
    if (list.length === 0) this.resets.delete(key);
    else this.resets.set(key, list);
    return list.length;
  }

  /** Nombre de resets actuellement dans la fenêtre pour une cible (tests/UI). */
  resetsFor(key: string, now: number, lookbackMs = RESTART_LOOP_LOOKBACK_MS): number {
    return this.countInWindow(key, now, lookbackMs);
  }
}

/**
 * Nom de service Centreon auto-généré : `Prox4u-Alarm-<METRIQUE>`.
 * Ex. `Prox4u-Alarm-CPU`, `Prox4u-Alarm-DISK`. Si un nom de règle est fourni,
 * il est ajouté en suffixe (sanitisé) pour distinguer plusieurs règles sur la
 * même métrique : `Prox4u-Alarm-CPU-CPU_prod`.
 */
export function defaultServiceName(metric: MetricId, ruleName = ''): string {
  const metricPart = METRIC_SHORT[metric] ?? metric.toUpperCase();
  const suffix = ruleName.trim() ? `-${ruleName.replace(/\s+/g, '_').slice(0, 24)}` : '';
  return `Prox4u-Alarm-${metricPart}${suffix}`;
}

/**
 * Auto-suggestion du nom d'hôte Centreon depuis une VM Proxmox :
 * hostname (config) si présent, sinon nom de la VM — minuscules, sans espaces.
 */
export function suggestCenteronHost(vmName: string, hostname?: string | null): string {
  const base = (hostname && hostname.trim()) || vmName.trim() || 'vm';
  return base.toLowerCase().replace(/[^a-z0-9.-]+/g, '-').replace(/^-+|-+$/g, '') || 'vm';
}

// ---------------------------------------------------------------------------
// Évaluation (machine à états)
// ---------------------------------------------------------------------------

/** Échantillon de métrique (timestamp ms + valeur numérique). */
export interface MetricSample {
  t: number;
  value: number;
}

/** Le test seuil est-il vérifié pour une valeur donnée ? */
export function conditionMet(operator: AlarmOperator, threshold: number, value: number): boolean {
  switch (operator) {
    case '>':
      return value > threshold;
    case '<':
      return value < threshold;
    case '=':
      return value === threshold;
    case '!=':
      return value !== threshold;
  }
}

/**
 * ALM-E (plan 47) — palier atteint par une valeur sur une règle DEUX NIVEAUX
 * (D1/D2) : `crit` si le seuil CRIT est franchi, sinon `warn` si le seuil WARN
 * est franchi, sinon `null` (sous les deux paliers). Les opérateurs `=`/`!=`
 * n'ont PAS de sémantique deux paliers (validation à l'écriture) — ici repli
 * mono-palier CRIT défensif.
 */
export function twoTierSeverity(
  operator: AlarmOperator,
  critThreshold: number,
  warnThreshold: number | null,
  value: number,
): 'crit' | 'warn' | null {
  if (conditionMet(operator, critThreshold, value)) return 'crit';
  if (operator !== '=' && operator !== '!=' && warnThreshold != null && conditionMet(operator, warnThreshold, value)) {
    return 'warn';
  }
  return null;
}

export interface AlarmEvalResult {
  /** true si la condition tient sur TOUTE la fenêtre de confirmation. */
  firing: boolean;
  /** valeur la plus récente (affichage), null si aucun échantillon. */
  value: number | null;
}

/**
 * Évaluation d'une règle sur son historique d'échantillons.
 * `firing` = tous les échantillons de la fenêtre [now - confirmSeconds, now]
 * vérifient le test seuil (et au moins un échantillon existe dans la fenêtre).
 * Une fenêtre vide (pas d'échantillons récents) ne déclenche PAS — la règle
 * passe en UNKNOWN (value null) côté moteur.
 */
export function evaluateAlarm(
  operator: AlarmOperator,
  threshold: number,
  confirmSeconds: number,
  samples: MetricSample[],
  now: number,
): AlarmEvalResult {
  if (samples.length === 0) return { firing: false, value: null };
  const windowStart = now - confirmSeconds * 1000;
  const recent = samples.filter((s) => s.t >= windowStart);
  if (recent.length === 0) return { firing: false, value: samples[samples.length - 1].value };
  const firing = recent.every((s) => conditionMet(operator, threshold, s.value));
  return { firing, value: recent[recent.length - 1].value };
}

export interface AlarmHysteresisResult {
  /** true si la condition de DÉCLENCHEMENT tient sur toute la fenêtre (ok → firing). */
  trigger: boolean;
  /** true si la condition de RÉCUPÉRATION tient sur toute la fenêtre (firing → ok). */
  recover: boolean;
  /** valeur la plus récente (affichage), null si aucun échantillon. */
  value: number | null;
}

/**
 * Évaluation avec HYSTÉRÉSIS (moteur v2, GitHub #5) : le seuil de récupération
 * est distinct (et plus sûr) du seuil de déclenchement → zone morte anti-flapping.
 *
 * - `trigger` : tous les échantillons de la fenêtre [now - confirmSeconds, now]
 *   vérifient `conditionMet(operator, threshold, v)` (comme `evaluateAlarm`).
 * - `recover` : tous les échantillons vérifient `!conditionMet(operator,
 *   recoveryThreshold ?? threshold, v)` — la valeur est repassée du côté SÛR du
 *   seuil de récupération. Ex. op « > » seuil 90 / récupération 80 : déclenche
 *   à >90 soutenu, récupère à ≤80 soutenu ; entre 80 et 90 = zone morte (aucun
 *   basculement). `recoveryThreshold = null` → comportement d'origine (récupère
 *   dès que la valeur ne dépasse plus le seuil de déclenchement).
 *
 * Une fenêtre vide (pas d'échantillons récents) ne déclenche NI ne récupère.
 */
export function evaluateAlarmHysteresis(
  operator: AlarmOperator,
  threshold: number,
  recoveryThreshold: number | null,
  confirmSeconds: number,
  samples: MetricSample[],
  now: number,
): AlarmHysteresisResult {
  if (samples.length === 0) return { trigger: false, recover: false, value: null };
  const windowStart = now - confirmSeconds * 1000;
  const recent = samples.filter((s) => s.t >= windowStart);
  const value = recent.length > 0 ? recent[recent.length - 1].value : samples[samples.length - 1].value;
  if (recent.length === 0) return { trigger: false, recover: false, value };
  const recThreshold = recoveryThreshold ?? threshold;
  const trigger = recent.every((s) => conditionMet(operator, threshold, s.value));
  const recover = recent.every((s) => !conditionMet(operator, recThreshold, s.value));
  return { trigger, recover, value };
}

// ---------------------------------------------------------------------------
// Configuration NSCA (fichier send_nsca.cfg généré par l'app)
// ---------------------------------------------------------------------------

export interface NscaCfgOptions {
  /**
   * true si le binaire send_nsca installé supporte la variable `encrypt` dans
   * le cfg. À auto-détecter (certains builds, ex. le fork Debian, ne la
   * connaissent pas et rejettent le fichier). Défaut true.
   */
  encryptSupported?: boolean;
}

/**
 * Génère le contenu du fichier `send_nsca.cfg`. Le format NSCA impose le
 * séparateur ` = ` (pas un espace simple) : `server = hôte`, `port = 5668`…
 * La variable `encrypt` n'est émise que si le build la supporte (sinon le
 * binaire rejette tout le fichier). Le mot de passe y figure — le fichier est
 * chmod 600 et jamais loggué.
 */
export function nscaCfgContent(cfg: NscaConfig, opts: NscaCfgOptions = {}): string {
  const encryptSupported = opts.encryptSupported ?? true;
  const lines = [
    `server = ${cfg.server}`,
    `port = ${cfg.port}`,
    ...(encryptSupported ? [`encrypt = ${cfg.encrypt ? 1 : 0}`] : []),
    `password = ${cfg.password}`,
    'timeout = 15',
    '',
  ];
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Provisioning CLAPI — séquence de commandes (testée + documentée)
// ---------------------------------------------------------------------------

/**
 * Séquence CLAPI de création d'un service passif + déploiement.
 * Chaque ligne est l'argument `-v` d'un appel `centreon -u <u> -p <p>` :
 *   centreon -o SERVICE -a add -v "<host>;<service>"
 *   centreon -o SERVICE -a setparam -v "<host>;<service>;passive_checks_enabled;1"
 *   …
 *   centreon -o POLLERGENERATE -v "<poller>"
 *   centreon -o CFGMOVE -v "<poller>"
 * Les noms host/service sont échappés (pas de `;` ni retour à la ligne).
 */
export function clapiProvisionCommands(host: string, service: string, poller: string): string[] {
  const h = escapeNscaField(host);
  const s = escapeNscaField(service);
  const target = `${h};${s}`;
  return [
    `SERVICE -a add -v ${shellQuote(target)}`,
    `SERVICE -a setparam -v ${shellQuote(`${target};passive_checks_enabled;1`)}`,
    `SERVICE -a setparam -v ${shellQuote(`${target};active_checks_enabled;0`)}`,
    `SERVICE -a setparam -v ${shellQuote(`${target};is_volatile;1`)}`,
    `SERVICE -a setparam -v ${shellQuote(`${target};max_check_attempts;1`)}`,
    `SERVICE -a setparam -v ${shellQuote(`${target};check_command;check_dummy!0`)}`,
    `POLLERGENERATE -v ${shellQuote(poller)}`,
    `CFGMOVE -v ${shellQuote(poller)}`,
  ];
}

/**
 * Commande CLAPI de SUPPRESSION d'un service (nettoyage), si utilisée.
 */
export function clapiDeleteCommand(host: string, service: string): string {
  return `SERVICE -a del -v ${shellQuote(`${escapeNscaField(host)};${escapeNscaField(service)}`)}`;
}

/**
 * Séquence CLAPI de SUPPRESSION d'un service (GitHub #20) : `SERVICE -a del`
 * + régénération/déploiement de la config du poller (mêmes fin de séquence que
 * `clapiProvisionCommands`). La règle Prox4u n'est retirée qu'après succès
 * (cohérence Prox4u ↔ Centreon).
 */
export function clapiDeleteCommands(host: string, service: string, poller: string): string[] {
  return [
    clapiDeleteCommand(host, service),
    `POLLERGENERATE -v ${shellQuote(poller)}`,
    `CFGMOVE -v ${shellQuote(poller)}`,
  ];
}

/**
 * Commande CLAPI de SUPPRESSION d'un HÔTE (nettoyage orphelin) :
 * `HOST -a del -v '<host>'`. Le nom d'hôte est échappé.
 */
export function clapiDeleteHostCommand(host: string): string {
  return `HOST -a del -v ${shellQuote(escapeNscaField(host))}`;
}

/**
 * Séquence CLAPI de SUPPRESSION d'un hôte orphelin : `HOST -a del` +
 * régénération/déploiement de la config du poller (mêmes fin de séquence que
 * `clapiDeleteCommands`). La suppression ne se fait que si l'hôte est dans
 * `managedHosts` (créé par Prox4u) + aucune règle ne le cible + 0 service.
 */
export function clapiDeleteHostCommands(host: string, poller: string): string[] {
  return [
    clapiDeleteHostCommand(host),
    `POLLERGENERATE -v ${shellQuote(poller)}`,
    `CFGMOVE -v ${shellQuote(poller)}`,
  ];
}

// ---------------------------------------------------------------------------
// Configuration par défaut (seed du 1er démarrage)
// ---------------------------------------------------------------------------

/** Pollers par défaut (modifiables depuis la page de config). */
export const DEFAULT_POLLERS: CentreonPoller[] = [
  { id: 'linux', name: 'Linux' },
  { id: 'windows', name: 'Windows' },
  { id: 'infra', name: 'Infra' },
];

/** Config initiale : module désactivé, transport CLAPI en SSH. */
export function defaultCenteronConfig(): CentreonConfig {
  return {
    enabled: false,
    transport: 'clapi',
    clapiMode: 'ssh',
    clapiHost: '',
    clapiUser: '',
    clapiPassword: '',
    restUrl: '',
    restUser: '',
    restToken: '',
    nsca: { server: '', port: 5668, encrypt: true, password: '' },
    okHeartbeatSeconds: 300,
    hostCheckSeconds: 60,
    orphanSweepMinutes: 30,
  };
}
