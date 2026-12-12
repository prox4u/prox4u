/**
 * Supervision PBS (Proxmox Backup Server) — piste B2, GitHub #70.
 *
 * Types + fonctions PURES (aucun HTTP ici — le client vit côté serveur,
 * `pbs-client.ts`). Contrat API PBS vérifié dans le code source
 * proxmox/proxmox-backup (v3.2.2 ≡ master) :
 * - `GET /admin/datastore` → config des datastores (kebab-case) ;
 * - `GET /admin/datastore/{store}/status` → `{ total, used, avail }` ;
 * - `GET /admin/datastore/{store}/groups` → un groupe (guest) par entrée avec
 *   `last-backup` + `backup-count` → âge du dernier backup par guest ;
 * - `GET /admin/prune|sync|verify` → jobs planifiés + `last-run-state` ;
 * - `GET /status/datastore` → historique d'usage (30 j) + `estimated-full-date`
 *   (régression linéaire CALCULÉE PAR PBS → forecast free-space gratuit) ;
 * - `GET /nodes/localhost/tasks` → tâches (le nœud PBS s'appelle « localhost »).
 *
 * Lecture seule : rôles PBS `Audit` + `DatastoreAudit` (script
 * deploiement/12-pbs-token.sh).
 */

/** Type de backup PBS (BackupType PBS : vm / ct / host). */
export type PbsBackupType = 'vm' | 'ct' | 'host';

/** Un guest (groupe de snapshots) dans un datastore PBS. */
export interface PbsGuestBackup {
  backupType: PbsBackupType;
  backupId: string;
  /** unix secondes du dernier backup terminé (champ `last-backup` PBS). */
  lastBackupAtSec: number;
  /** nombre de snapshots conservés (`backup-count`). */
  backupCount: number;
  /** première ligne des notes du groupe (PBS `comment`) — null si absente. */
  comment: string | null;
  /**
   * Taille (octets) du DERNIER snapshot (endpoint PBS `/snapshots`, champ
   * `size` du snapshot au `backup-time` max) — null si PBS ne la rapporte
   * pas (endpoint absent des vieilles versions → 404 toléré). Sert la
   * colonne « Taille » de la table PVE pour les storages de type `pbs`.
   */
  lastBackupSizeBytes: number | null;
}

/** Un datastore PBS : config + capacité + guests (âge par guest). */
export interface PbsDatastore {
  name: string;
  path: string | null;
  comment: string | null;
  /** planning garbage collection (chaîne calendaire PBS) — null si absent. */
  gcSchedule: string | null;
  /** mode maintenance PBS (« offline » / « read-only »…) — null si actif normal. */
  maintenanceMode: string | null;
  /** capacité totale (octets) — null si status illisible. */
  totalBytes: number | null;
  usedBytes: number | null;
  availBytes: number | null;
  /** guests du datastore triés par âge décroissant (plus vieux d'abord). */
  guests: PbsGuestBackup[];
  /** erreur de collecte pour CE datastore (null = OK). */
  error: string | null;
}

/** Kind d'un job PBS (prune / sync / verify). */
export type PbsJobKind = 'prune' | 'sync' | 'verify';

/** État du dernier run d'un job PBS (chaîne PBS : « OK », « Error: … »…). */
export type PbsJobTone = 'ok' | 'warn' | 'crit' | null;

/** Un job planifié PBS (prune / sync / verify). */
export interface PbsJob {
  kind: PbsJobKind;
  id: string;
  store: string;
  /** chaîne calendaire PBS (`schedule`) — null si job manuel. */
  schedule: string | null;
  /** job désactivé (PBS `disable`, prune uniquement). */
  disabled: boolean;
  /** état du dernier run — null si jamais exécuté. */
  lastRunState: string | null;
  /** fin du dernier run (unix s) — null si jamais exécuté. */
  lastRunEndtimeSec: number | null;
  /** prochain run estimé (unix s) — null si désactivé / jamais planifié. */
  nextRunSec: number | null;
}

/** Une tâche PBS récente (`/nodes/localhost/tasks`). */
export interface PbsTask {
  upid: string;
  /** type du worker (`garbage_collection`, `prunejob`, `syncjob`, `backup`…). */
  workerType: string;
  workerId: string | null;
  user: string;
  starttimeSec: number;
  /** fin (unix s) — null si encore en cours. */
  endtimeSec: number | null;
  /** état de fin (« OK », « Error: … », « Warning: … ») — null si en cours. */
  status: string | null;
}

/**
 * Forecast d'un datastore (`GET /status/datastore`) : historique d'usage +
 * date de saturation estimée par PBS (régression linéaire des 30 derniers
 * jours — champ `estimated-full-date`).
 */
export interface PbsUsageForecast {
  store: string;
  totalBytes: number | null;
  usedBytes: number | null;
  availBytes: number | null;
  /** usage relatif (0..1) par pas — dernier mois (PBS `history`). */
  history: Array<number | null> | null;
  historyStartSec: number | null;
  historyDeltaSec: number | null;
  /** estimation PBS de la saturation (unix s) — null si données insuffisantes. */
  estimatedFullSec: number | null;
  /** erreur PBS pour ce datastore (null = OK). */
  error: string | null;
}

/** Données collectées pour UN serveur PBS (un objet par entrée `pbs` de clusters.json). */
export interface PbsServerData {
  id: string;
  name: string;
  /** URL API (https://hote:8007) — sans secret. */
  url: string;
  /** unix secondes de la collecte. */
  fetchedAtSec: number;
  datastores: PbsDatastore[];
  jobs: PbsJob[];
  /** tâches récentes (ordre antéchronologique PBS), bornées. */
  tasks: PbsTask[];
  /** forecast par datastore (PEUT être vide si PBS < 3.x). */
  forecasts: PbsUsageForecast[];
  /** erreur de collecte globale (null = OK) — les données partielles restent servies. */
  error: string | null;
}

/** Résumé agrégé d'un serveur PBS (cartes KPI de la page /backups). */
export interface PbsSummary {
  datastores: number;
  /** capacité totale des datastores (octets) — null si aucune lisible. */
  totalBytes: number | null;
  usedBytes: number | null;
  /** usage % global (used/total) — null si capacity inconnue. */
  usagePct: number | null;
  /** guests distincts (somme par datastore). */
  guests: number;
  /** âge (heures) du backup LE PLUS VIEUX de tous les datastores. */
  oldestAgeHours: number | null;
  /** jobs dont le dernier run a échoué. */
  failedJobs: number;
  /** saturation la plus proche (jours) — null si aucune estimation. */
  fullInDays: number | null;
}

/** Réponse de GET /api/pbs. */
export interface PbsResponse {
  servers: Array<PbsServerData & { summary: PbsSummary }>;
}

/**
 * Usage % d'une capacité (0..100) — null si capacity inconnue ou totale ≤ 0.
 */
export function pbsUsagePct(usedBytes: number | null, totalBytes: number | null): number | null {
  if (usedBytes == null || totalBytes == null || totalBytes <= 0) return null;
  return Math.min(100, Math.max(0, (usedBytes / totalBytes) * 100));
}

/**
 * Âge (heures) du dernier backup d'un guest — 0 si futur (horloge décalée).
 */
export function pbsGuestAgeHours(guest: PbsGuestBackup, nowSec: number): number {
  return Math.max(0, (nowSec - guest.lastBackupAtSec) / 3600);
}

/**
 * Ton d'un état de job/tâche PBS (chaîne brute PBS) :
 * « OK » → ok · « Warning: … » → warn · « Error: … » → crit ·
 * null/« Unknown » → null (jamais exécuté — ni bon ni mauvais).
 */
export function pbsStateTone(state: string | null): PbsJobTone {
  if (state == null) return null;
  if (state === 'OK') return 'ok';
  if (state.startsWith('Warning')) return 'warn';
  if (state.startsWith('Error')) return 'crit';
  return null; // « Unknown » et toute variante inconnue : neutre
}

/** Un job PBS a échoué si son dernier run est à l'état « Error ». */
export function pbsJobFailed(job: PbsJob): boolean {
  return pbsStateTone(job.lastRunState) === 'crit';
}

/**
 * Jours avant saturation d'un datastore (forecast PBS `estimated-full-date`).
 * Null si pas d'estimation OU estimation dans le PASSÉ (PBS : usage en
 * déclin — « full in the past » n'a pas de sens comme forecast).
 */
export function pbsForecastDays(forecast: PbsUsageForecast, nowSec: number): number | null {
  if (forecast.estimatedFullSec == null) return null;
  const days = (forecast.estimatedFullSec - nowSec) / 86400;
  return days > 0 ? days : null;
}

/**
 * Résumé agrégé d'un serveur PBS (`PbsSummary`) — pur, testé.
 * `oldestAgeHours` = âge du backup LE PLUS VIEUX tous datastores confondus
 * (null si aucun guest backupé). `fullInDays` = la saturation la plus proche.
 */
export function pbsSummary(server: PbsServerData, nowSec: number): PbsSummary {
  let totalBytes: number | null = null;
  let usedBytes: number | null = null;
  let guests = 0;
  let oldest: number | null = null;
  for (const ds of server.datastores) {
    if (ds.totalBytes != null) totalBytes = (totalBytes ?? 0) + ds.totalBytes;
    if (ds.usedBytes != null) usedBytes = (usedBytes ?? 0) + ds.usedBytes;
    guests += ds.guests.length;
    for (const g of ds.guests) {
      const age = pbsGuestAgeHours(g, nowSec);
      if (oldest == null || age > oldest) oldest = age;
    }
  }
  let fullInDays: number | null = null;
  for (const f of server.forecasts) {
    const d = pbsForecastDays(f, nowSec);
    if (d != null && (fullInDays == null || d < fullInDays)) fullInDays = d;
  }
  return {
    datastores: server.datastores.length,
    totalBytes,
    usedBytes,
    usagePct: pbsUsagePct(usedBytes, totalBytes),
    guests,
    oldestAgeHours: oldest,
    failedJobs: server.jobs.filter(pbsJobFailed).length,
    fullInDays,
  };
}