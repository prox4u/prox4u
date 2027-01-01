import type {
  CapacityForecast,
  InfluxConsolidationState,
  MetricSource,
  MetricsResponse,
  NetworkTopology,
  OsSlice,
  OvercommitRiskResponse,
  TrendPoint,
} from '@prox4u/shared';

export interface CapacityResponse {
  cpu: CapacityForecast;
  ram: CapacityForecast;
  disk: CapacityForecast;
  source: MetricSource;
}

export interface TrendsResponse {
  trend7d: TrendPoint[];
  os: OsSlice[];
  source: MetricSource;
}

/** Échec de collecte d'un endpoint dans `/api/network-topology`. */
export interface NetworkTopologyError {
  endpointId: string;
  error: string;
  /** true si une topologie périmée est retournée à la place. */
  cached: boolean;
}

/** Réponse de GET /api/network-topology (tous les endpoints). */
export interface NetworkTopologyResponse {
  topologies: NetworkTopology[];
  /** Facultatif pour compatibilité avec les réponses legacy. */
  errors?: NetworkTopologyError[];
}

export type { MetricsResponse, OvercommitRiskResponse };

/** Réponses de GET /api/storage-inventory et /api/storage-datastore-history — re-export depuis shared. */
export type { StorageInventoryResponse, DatastoreHistoryResponse, DatastoreHistoryEntry } from '@prox4u/shared';
export type { VmDetailResponse, VmMetricsResponse } from '@prox4u/shared';

/**
 * Réponse de GET /api/influxdb (module InfluxDB 3 Core). `canAct` = la session
 * peut lancer les actions (admin ou groupe INFLUX_ACTION_GROUPS) — le front
 * masque/affiche le panneau Actions en conséquence.
 */
export interface InfluxDbResponse {
  enabled: boolean;
  ping: boolean;
  version: string | null;
  databases: Array<{ name: string; retention: string | null }>;
  write: {
    enabled: boolean;
    queueDepth: number;
    enqueued: number;
    flushed: number;
    dropped: number;
    failedBatches: number;
    lastDropAt: number | null;
    lastErrorAt: number | null;
  };
  query: {
    lastQueryMs: number | null;
    lastQueryAt: number | null;
    lastQueryError: string | null;
  };
  fileEstimate: {
    chunkDays: number;
    chunkFiles: number;
    yearFiles: number;
    fileLimit: number;
    headroom: 'ok' | 'warn' | 'crit';
  };
  /** état d'archivage (consolidated → CSV) — null si l'archiver n'est pas monté. */
  archive: { lastArchivedTs: number; archiveDir: string; fileCount: number; totalBytes: number } | null;
  canAct: boolean;
  /**
   * Chantier 31 lot 4a — état des sauvegardes automatiques InfluxDB (add-only) :
   * config effective + dernier/prochain cycle. null si le planificateur n'est
   * pas monté (mocks de tests). Détail complet : GET /api/admin/influx-backup.
   */
  autoBackup?: InfluxAutoBackupState | null;
  /**
   * INF-B/B1 (plan 33) — état du consolidateur (add-only) : borne consolidée,
   * retard, dernier cycle, échecs, état par instance. null si non monté.
   */
  consolidation?: InfluxConsolidationState | null;
}

export type { InfluxFreshnessResponse, FreshnessRow, FreshnessState, FreshnessSource } from '@prox4u/shared';

/** État du planificateur de sauvegardes automatiques (GET /api/influxdb.autoBackup). */
export interface InfluxAutoBackupState {
  enabled: boolean;
  intervalHours: number;
  keepPerDb: number;
  /** Un cycle est en cours (verrou anti-réentrance). */
  running: boolean;
  /** ISO du dernier cycle terminé (null = jamais dans ce process/fichier). */
  lastRunAt: string | null;
  /** Epoch ms du prochain cycle programmé (null = inactif). */
  nextRunAt: number | null;
  /** Détail du dernier cycle (process courant uniquement). */
  lastResult: { files: number; errors: string[]; pruned: number } | null;
}

/**
 * Ligne de tâche InfluxDB (GET /api/influxdb/tasks — socle K3, lot 20.4).
 * `kind` ∈ influxdb.backup | influxdb.restore | influxdb.export |
 * influxdb.archive.run ; UNE seule tâche active à la fois (verrou dans le
 * store — TaskBusyError côté serveur → 409 busy à la soumission).
 */
export interface InfluxTaskRow {
  id: string;
  kind: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  /** ISO 8601. */
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  progress?: { current: number; total: number; label?: string };
  /** Paramètres du handler (JSON libre — validés côté serveur). */
  params?: unknown;
  /** Résultat du handler : backup { file, … }, export { filename, artifactId, … }. */
  result?: unknown;
  error?: string;
  actor?: string;
}

/** Réponse GET /api/influxdb/sizing (P3 — calculateur de dimensionnement, GitHub #19). */
export interface InfluxSizingResponse {
  /** parc réel (VMs/nœuds/datastores du dernier poll) + tick du poller. */
  input: {
    vms: number;
    nodes: number;
    datastores: number;
    endpoints: number;
    tickSeconds: number;
  };
  sizing: {
    linesPerTick: number;
    linesPerMinute: number;
    linesPerDay: number;
    queueMax: number;
    flushMaxLines: number;
    flushDelayMs: number;
    queryFileLimit: number;
    maxQueryWindowDays: number;
    chunkDays: number;
    rawRetention: string;
    consolidatedRetention: string;
    chunkFiles: number;
    fileHeadroom: 'ok' | 'warn' | 'crit';
    justification: string[];
    warnings: string[];
  };
}

/**
 * Chantier 30 (module InfluxDB V2) — diagnostic « Réparation & redémarrage »
 * (GET /api/influxdb/repair-status, gate canAct). Lecture seule : sonde docker +
 * état du conteneur + WAL corrompus (logs) / 0 octet (scan FS) + quarantaine.
 */
export interface InfluxRepairStatus {
  docker: { available: boolean; version?: string; reason?: string };
  container: { status: string; health?: string; restartCount?: number; startedAt?: string } | null;
  /** WAL déclarés corrompus par les logs du conteneur (chemins absolus). */
  corruptWals: string[];
  /** WAL de 0 octet (scan FS — disponible même sans docker). */
  zeroByteWals: string[];
  quarantined: Array<{ dir: string; files: number }>;
  dataDir: string;
  containerName: string;
  /** Chantier 31 — mode de déploiement actif + cible (conteneur/unité/pod). */
  mode: 'docker' | 'systemd' | 'ssh-systemd' | 'ssh-docker' | 'k8s';
  target: string;
}

/** Rapport de redémarrage/réparation (POST /api/influxdb/actions/restart|repair — admin strict). */
export interface InfluxRestartReport {
  ok: boolean;
  message: string;
  durationMs: number;
  /** null = santé non vérifiée (client influx désactivé). */
  healthy: boolean | null;
  container: { status: string; health?: string; restartCount?: number; startedAt?: string } | null;
  /** Dernières lignes de logs si échec (diagnostic). */
  logExcerpt?: string[];
  /** Chantier 31 — mode de déploiement actif + cible (add-only). */
  mode?: string;
  target?: string;
}

/** Rapport de réparation : en plus du redémarrage, les WAL mis en quarantaine. */
export interface InfluxRepairReport extends InfluxRestartReport {
  quarantined: string[];
  /** Fichiers détectés mais NON déplaçables (permissions…) — traitement manuel. */
  failed: string[];
}

/**
 * Réponse GET /api/api-latency (piste G5, GitHub #55) — latences PVE mesurées
 * par le poller (table Influx pve_api_latency). Types dupliqués côté web (comme
 * TasksResponse) pour éviter une dépendance shared du seul front.
 */
export interface ApiLatencyPoint {
  /** unix seconds */
  time: number;
  /** millisecondes */
  ms: number;
}

/** Une série = un nœud (`node` nommé) OU le poll endpoint (`node: null`). */
export interface ApiLatencySeries {
  endpointId: string;
  node: string | null;
  points: ApiLatencyPoint[];
}

export interface ApiLatencyResponse {
  range: string;
  windowMs: number;
  series: ApiLatencySeries[];
  fetchedAt: number;
}

/** Réponse GET /api/node-cves (F2, GitHub #56) — re-export shared (types NodeCves*). */
export type { NodeCvesResponse, NodeCvesNode, NodeCveSummary, NodeCvePackage, DebsecanUrgency } from '@prox4u/shared';
export type { NodeTrendsResponse, NodeTrendRow, NodeTrendPoint } from '@prox4u/shared';
