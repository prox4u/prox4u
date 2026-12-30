import type { MetricId, NodeHealth, QdeviceState, QuorumState, VmSummary } from '@prox4u/shared';

/**
 * Extraction de la valeur NUMÉRIQUE d'une métrique depuis le snapshot poller
 * (VmSummary / NodeHealth / cluster). C'est cette valeur que l'engine compare
 * au seuil.
 *
 * Convention : les métriques de statut sont 1 = bon état, 0 = mauvais état :
 * - vm_status       : running = 1, sinon 0
 * - ip_reachable    : au moins une IP détectée = 1, sinon 0
 * - node_online     : online = 1, sinon 0
 * - cluster_quorum  : quorum ok = 1, perdu = 0 (null si inconnu)
 * - cluster_qdevice : Qdevice up/absent = 1, down = 0 (null si inconnu)
 *
 * Retourne null si la valeur est indisponible (VM arrêtée pour cpu/ram/net,
 * null pour disk…) — l'engine gère le null (pas d'échantillon).
 */

/** % RAM d'une VM (memBytes / maxmemBytes × 100). */
function vmRamPct(v: VmSummary): number | null {
  if (v.memBytes == null || !v.maxmemBytes || v.maxmemBytes === 0) return null;
  return Math.round((v.memBytes / v.maxmemBytes) * 1000) / 10;
}

/**
 * % disque d'une VM (R4b, ALM-B.2, plan 17) — dénominateur :
 * `fsTotalBytes` (total vu par l'agent invité, QEMU via V6) quand présent,
 * sinon `maxdiskBytes` (alloué — LXC / source 'pve'). Avant le plan 17 le
 * dénominateur était TOUJOURS `maxdiskBytes` → « % disque VM » faux/à 0 sur
 * les VM QEMU (constat 2026-12-15, chantier 05 R4b).
 * `diskBytes == null` → null : PAS d'échantillon (l'engine signale alors
 * « pas de donnée » après noDataSeconds — R4, raison « agent invité absent »).
 */
function vmDiskPct(v: VmSummary): number | null {
  if (v.diskBytes == null) return null;
  const total = v.fsTotalBytes != null && v.fsTotalBytes > 0 ? v.fsTotalBytes : v.maxdiskBytes;
  if (total == null || total === 0) return null;
  return Math.round((v.diskBytes / total) * 1000) / 10;
}

/** Valeur d'une métrique VM. */
export function vmMetricValue(metric: MetricId, v: VmSummary): number | null {
  switch (metric) {
    case 'cpu_pct':
      return v.status === 'running' ? v.cpuPct : null;
    case 'ram_pct':
      return v.status === 'running' ? vmRamPct(v) : null;
    case 'disk_pct':
      return vmDiskPct(v);
    case 'vm_status':
      return v.status === 'running' ? 1 : 0;
    case 'ip_reachable':
      return v.ipAddresses.length > 0 ? 1 : 0;
    case 'uptime_sec':
      return v.uptimeSec;
    case 'net_in_bps':
      return v.netInBps;
    case 'net_out_bps':
      return v.netOutBps;
    // métriques nœud demandées sur une VM → non disponibles
    default:
      return null;
  }
}

/** Valeur d'une métrique nœud. */
export function nodeMetricValue(metric: MetricId, n: NodeHealth): number | null {
  switch (metric) {
    case 'node_cpu_pct':
      return n.cpuPct;
    case 'node_ram_pct':
      return n.ramPct;
    case 'node_disk_pct':
      return n.diskPct;
    case 'node_online':
      return n.online ? 1 : 0;
    case 'uptime_sec':
      return n.uptimeSec;
    // Latence API PVE du nœud (G5, GitHub #55) — ms du /nodes/{n}/status du
    // poll courant ; null si hors ligne / sans mesure (pas d'échantillon).
    case 'api_latency_ms':
      return n.apiLatencyMs ?? null;
    default:
      return null;
  }
}

/**
 * Valeur d'une métrique cluster. Convention statut : 1 = bon état, 0 = mauvais.
 * cluster_quorum : quorum ok = 1, perdu = 0 ; null si l'état est inconnu.
 * cluster_qdevice : Qdevice up = 1, absent = 1 (rien à surveiller), down = 0 ;
 * null si inconnu (agent non déployé / indétérminé).
 */
export function clusterMetricValue(
  metric: MetricId,
  c: { quorumState: QuorumState | null; qdevice?: QdeviceState },
  /** Latence du poll endpoint (ms) — cible `api_latency_ms` au niveau cluster (G5, GitHub #55). */
  apiLatencyMs?: number | null,
): number | null {
  switch (metric) {
    case 'cluster_quorum':
      return c.quorumState == null ? null : c.quorumState === 'ok' ? 1 : 0;
    case 'cluster_qdevice':
      if (c.qdevice == null || c.qdevice === 'unknown') return null;
      return c.qdevice === 'down' ? 0 : 1;
    // Latence API de l'endpoint (G5, GitHub #55) — null = pas d'échantillon.
    case 'api_latency_ms':
      return apiLatencyMs ?? null;
    default:
      return null;
  }
}

/** Métriques applicables à un type de cible (pour le formulaire). */
export const VM_METRICS: MetricId[] = [
  'cpu_pct',
  'ram_pct',
  'disk_pct',
  'vm_status',
  'ip_reachable',
  'uptime_sec',
  'net_in_bps',
  'net_out_bps',
  // Événementielle (piste A3, GitHub #47) : tâches PVE échouées de la VM
  // (fenêtre figée 1 h — op « > » seuil 0 typique).
  'task_failed',
  // Événementielle (piste B1, GitHub #48) : âge du dernier backup de la VM
  // (h — sentinelle si jamais backupé ; op « > » seuil = RPO typique).
  'backup_age',
  // Événementielle (A3 lot 2, GitHub #66) : boucle de redémarrages par reset
  // d'uptime (1 = ≥ 2 resets sur 1 h — op « > » seuil 0 typique).
  'restart_loop',
];

/**
 * Métriques nœud : snapshot poller (node_cpu_pct…node_online) + métriques
 * CAPTEURS (GitHub #4, source InfluxDB raw via node-sensors — ciblent un nœud
 * + un identifiant : device / chip+feature / unit / pool) + métriques
 * ÉVÉNEMENTIELLES (piste A3, GitHub #47 : tâches du nœud, réplication,
 * dérive d'horloge — aucune cible capteur requise).
 */
export const NODE_METRICS: MetricId[] = [
  'node_cpu_pct',
  'node_ram_pct',
  'node_disk_pct',
  'node_online',
  'smart_temp_c',
  'smart_health',
  'sensor_temp_c',
  'systemd_unit_failed',
  'zfs_pool_state',
  // Latence API PVE (piste G5, GitHub #55) : ms du /nodes/{n}/status du poll
  // courant (échantillonnée — machine à états standard hystérésis/ack).
  'api_latency_ms',
  'task_failed',
  // Événementielle (piste C2, GitHub #53) : tâches du nœud en échec sur la
  // fenêtre figée 24 h (vue cluster via CLUSTER_METRICS — complément de
  // task_failed 1 h).
  'task_failed_window',
  'replication_stale',
  'clock_drift',
  // Événementielle (piste B1, GitHub #48) : guests du nœud SANS fichier de
  // backup (templates exclus — op « > » seuil 0 typique).
  'backup_coverage',
  // Événementielle (piste D1, GitHub #50) : écarts de config VM du nœud vs
  // baseline (op « > » seuil 0 typique).
  'config_drift',
  // 6.3 DRF (plan 57) : dont les CRITIQUES seulement (firewall/acl/ha/storage
  // + options dc — driftSeverity 'crit').
  'config_drift_critical',
  // Événementielle (A3 lot 2, GitHub #66) : boucle de redémarrages du nœud
  // par reset d'uptime (1 = ≥ 2 resets sur 1 h — op « > » seuil 0 typique).
  'restart_loop',
];

/** INF-G (plan 56, MASTER 6.4) — métriques serveur-GLOBALES InfluxDB (cible `kind=influx`). */
export const INFLUX_METRICS: MetricId[] = ['influx_consolidation_lag_min', 'influx_source_silent', 'influx_backup_age_hours'];

/** 6.2 BKP-A (plan 57) — métriques des serveurs PBS supervisés (cible `kind=pbs`). */
export const PBS_METRICS: MetricId[] = ['pbs_backup_age_hours', 'pbs_job_failures', 'pbs_datastore_maintenance'];

/** 6.1 ALM-F (plan 57 F2) — métrique agrégée des groupes (cible `kind=group`). */
export const GROUP_METRICS: MetricId[] = ['group_alarm_count'];

export const CLUSTER_METRICS: MetricId[] = ['cluster_quorum', 'cluster_qdevice', 'backup_coverage', 'config_drift', 'config_drift_critical', 'whatif_critical_exposed', 'alarm_send_failures_24h', 'alarm_flaps_24h', 'alarm_nodata_24h', 'task_failed_window', 'api_latency_ms', 'snapshot_age',
  // INF-E (plan 54 — D9) : âge de la dernière sauvegarde InfluxDB réussie (h) —
  // métrique serveur-GLOBALE, cible cluster uniquement (engine `eventMetricValue`),
  // échantillonnée même endpoint down. Oubliée à ④ : la route de création
  // (whitelist metric) la rejetait — vue en recette §5 étape 7.
  'influx_backup_age_hours',
  // Point B (issue GitHub #8) — métriques Ceph (tables Telegraf ceph_*, cible
  // kind=cluster ; `ceph_pool_usage` exige target.pool — validation routes).
  'ceph_health',
  'ceph_osd_out',
  'ceph_pg_degraded',
  'ceph_pool_usage'];
