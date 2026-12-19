import { BACKUP_STALE_HOURS } from './backups.js';
import type { BackupGuestState, BackupsResponse } from './backups.js';
import { pbsForecastDays, pbsJobFailed, pbsTaskTone, pbsUsagePct } from './pbs.js';
import type { PbsResponse } from './pbs.js';

/**
 * Volet Backup de la vue d'ensemble (plan 27 — OVW-B) : modèles PURS des
 * widgets backup de la Vue d'ensemble (hypervision v5) — résumé flotte
 * (carte KPI), lignes par cluster (table), couverture par nœud (colonne
 * matrice) et datastores PBS (table).
 *
 * Sources : GET /api/backups (`BackupsResponse`, cache serveur 15 min) et
 * GET /api/pbs (`PbsResponse`) — AUCUNE modification serveur (décision plan
 * 27 : appels API côté client toutes les 5 min, pattern `useTasks`).
 *
 * Règles héritées de la page /backups (validation « chiffres identiques ») :
 * - templates EXCLUS du comptage (pas de RPO) ;
 * - endpoint indisponible → ligne en erreur, JAMAIS de chiffre inventé ;
 * - âge = `ctime` du dernier fichier de backup (source fiable, cf. backups.ts) ;
 * - seuil d'ancienneté = `BACKUP_STALE_HOURS` (réglable par widget via G1).
 */

// ---------------------------------------------------------------------------
// Résumé flotte (carte `kpi-backup`)
// ---------------------------------------------------------------------------

export interface BackupFleetOpts {
  /**
   * endpointId → vmids des VMs EN MARCHE (inventaire consolidé / snapshot).
   * Absent ou null → `runningWithoutBackup` = null (inconnu — jamais de faux
   * zéro : on ne croise pas sans source).
   */
  runningVmidSets?: Record<string, number[]> | null;
  /** Seuil d'ancienneté (heures) — défaut `BACKUP_STALE_HOURS`. */
  staleHours?: number;
  /** Instant de référence (ms) — défaut `Date.now()` (déterminisme tests). */
  nowMs?: number;
}

export interface BackupFleetSummary {
  /** endpoints disponibles comptés (avec données guests). */
  endpoints: number;
  /** guests comptés (templates exclus). */
  totalGuests: number;
  withBackup: number;
  withoutBackup: number;
  /**
   * guests AYANT un backup mais plus vieux que `staleHours` (âge STRICTEMENT
   * supérieur — libellé source « VMs > 48 h »). Les guests jamais backupés
   * comptent dans `withoutBackup` — pas de double comptage.
   */
  staleGuests: number;
  /**
   * VMs EN MARCHE (croisement `runningVmidSets`) sans AUCUN fichier de backup
   * — condition « rouge » de la carte. Null si le set en marche n'est pas
   * fourni (inconnu).
   */
  runningWithoutBackup: number | null;
  /**
   * Jobs dont la DERNIÈRE exécution a échoué. Approximation documentée :
   * PVE n'expose pas l'état du dernier run d'un job — on prend la dernière
   * tentative vzdump (max `endtimeSec`) parmi les guests couverts
   * (`jobIds`, déjà résolu côté serveur avec le périmètre vmid/all/pool).
   * Un job sans aucune tentative attribuable n'est PAS compté (inconnu).
   */
  jobsFailed: number;
}

/** Résumé de couverture backup du parc (carte KPI `kpi-backup`). */
export function backupFleetSummary(backups: BackupsResponse | null, opts: BackupFleetOpts = {}): BackupFleetSummary {
  const staleHours = opts.staleHours ?? BACKUP_STALE_HOURS;
  const nowMs = opts.nowMs ?? Date.now();
  const out: BackupFleetSummary = {
    endpoints: 0,
    totalGuests: 0,
    withBackup: 0,
    withoutBackup: 0,
    staleGuests: 0,
    runningWithoutBackup: opts.runningVmidSets ? 0 : null,
    jobsFailed: 0,
  };
  if (!backups) return out;
  for (const ep of backups.endpoints) {
    if (!ep.available || !ep.vms || ep.vms.length === 0) continue;
    out.endpoints += 1;
    const running = opts.runningVmidSets?.[ep.endpointId];
    const runningSet = running ? new Set(running) : null;
    // Dernière tentative par job (approximation du dernier run du job).
    const latestByJob = new Map<string, { ok: boolean; endtimeSec: number }>();
    for (const s of ep.vms) {
      if (s.isTemplate) continue; // templates exclus (pas de RPO)
      out.totalGuests += 1;
      if (s.lastBackupAtSec == null) {
        out.withoutBackup += 1;
        if (runningSet?.has(s.vmid)) out.runningWithoutBackup = (out.runningWithoutBackup ?? 0) + 1;
      } else {
        out.withBackup += 1;
        const ageHours = Math.max(0, (nowMs / 1000 - s.lastBackupAtSec) / 3600);
        if (ageHours > staleHours) out.staleGuests += 1; // STRICTEMENT > (libellé « > 48 h »)
      }
      if (s.lastAttempt != null) {
        for (const jobId of s.jobIds) {
          const cur = latestByJob.get(jobId);
          if (cur == null || s.lastAttempt.endtimeSec > cur.endtimeSec) {
            latestByJob.set(jobId, { ok: s.lastAttempt.ok, endtimeSec: s.lastAttempt.endtimeSec });
          }
        }
      }
    }
    for (const job of ep.jobs ?? []) {
      const latest = latestByJob.get(job.id);
      if (latest != null && !latest.ok) out.jobsFailed += 1;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Lignes par cluster (carte `backup-clusters`)
// ---------------------------------------------------------------------------

export interface BackupClusterRow {
  endpointId: string;
  name: string;
  available: boolean;
  /** raison d'indisponibilité (datastore illisible / endpoint down) — null si OK. */
  error: string | null;
  /** guests comptés (templates exclus) — null si indisponible. */
  total: number | null;
  withBackup: number | null;
  withoutBackup: number | null;
  /** couverture % (withBackup/total) — null si total = 0 ou indisponible. */
  coveragePct: number | null;
  /** âge (h) du backup le plus vieux — null si jamais / indisponible. */
  oldestAgeHours: number | null;
  /** true si `oldestAgeHours` ≥ seuil (coloriages — parité page /backups `>= 48`). */
  oldestStale: boolean;
  /** instant (unix s) de la tentative ÉCHOUÉE la plus récente — null si aucune. */
  lastFailureSec: number | null;
  /** instant de la collecte (ms) — null si non rapportée. */
  fetchedAt: number | null;
}

/** Lignes « backups par cluster » (une par endpoint de la réponse). */
export function backupByCluster(backups: BackupsResponse | null, staleHours = BACKUP_STALE_HOURS): BackupClusterRow[] {
  if (!backups) return [];
  return backups.endpoints.map((ep) => {
    const summary = ep.available ? ep.summary : undefined;
    let lastFailureSec: number | null = null;
    for (const s of ep.vms ?? []) {
      const a = s.lastAttempt;
      if (a != null && !a.ok && (lastFailureSec == null || a.endtimeSec > lastFailureSec)) {
        lastFailureSec = a.endtimeSec;
      }
    }
    return {
      endpointId: ep.endpointId,
      name: ep.name,
      available: ep.available,
      error: ep.available ? null : (ep.error ?? null),
      total: summary?.total ?? null,
      withBackup: summary?.withBackup ?? null,
      withoutBackup: summary?.withoutBackup ?? null,
      coveragePct: summary != null && summary.total > 0 ? (summary.withBackup / summary.total) * 100 : null,
      oldestAgeHours: summary?.oldestAgeHours ?? null,
      oldestStale: summary?.oldestAgeHours != null && summary.oldestAgeHours >= staleHours,
      lastFailureSec,
      fetchedAt: ep.fetchedAt ?? null,
    };
  });
}

// ---------------------------------------------------------------------------
// Couverture par nœud (colonne « Sans backup » de la matrice)
// ---------------------------------------------------------------------------

export interface BackupNodeCoverage {
  /** guests du nœud SANS aucun fichier de backup (templates exclus). */
  withoutBackup: number;
  /** âge (h) du backup le plus vieux du nœud — null si aucun fichier. */
  oldestAgeHours: number | null;
}

/** endpointId → nodeName → couverture (endpoints disponibles avec guests). */
export type BackupNodeMap = Record<string, Record<string, BackupNodeCoverage>>;

/** Couverture backup par nœud (templates exclus) — alimente la matrice nœuds. */
export function backupByNode(backups: BackupsResponse | null, nowMs = Date.now()): BackupNodeMap {
  const out: BackupNodeMap = {};
  if (!backups) return out;
  for (const ep of backups.endpoints) {
    if (!ep.available || !ep.vms) continue;
    const byNode: Record<string, BackupNodeCoverage> = {};
    for (const s of ep.vms) {
      if (s.isTemplate) continue;
      const cur = byNode[s.node] ?? { withoutBackup: 0, oldestAgeHours: null };
      if (s.lastBackupAtSec == null) {
        cur.withoutBackup += 1;
      } else {
        const age = Math.max(0, (nowMs / 1000 - s.lastBackupAtSec) / 3600);
        if (cur.oldestAgeHours == null || age > cur.oldestAgeHours) cur.oldestAgeHours = age;
      }
      byNode[s.node] = cur;
    }
    out[ep.endpointId] = byNode;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Datastores PBS (carte `pbs-datastores`)
// ---------------------------------------------------------------------------

export interface PbsDatastoreRow {
  serverId: string;
  serverName: string;
  datastore: string;
  /** usage % (used/total) — null si capacité illisible (jamais de faux 0). */
  usagePct: number | null;
  usedBytes: number | null;
  totalBytes: number | null;
  /** jours avant saturation (forecast PBS) — null si pas d'estimation (PBS < 3.x). */
  fullInDays: number | null;
  /** jobs prune/sync/verify dont le dernier run a échoué (attributs fiables : `job.store`). */
  failedJobs: number;
  /**
   * Tâches garbage collection en échec (workerId == nom du datastore —
   * convention PBS vérifiée ; une tâche GC non attribuable n'est comptée
   * nulle part plutôt que sur le mauvais datastore).
   */
  failedGcTasks: number;
  /** mode maintenance PBS (« offline » / « read-only »…) — null si actif normal. */
  maintenanceMode: string | null;
  /** erreur de collecte (datastore d'abord, puis serveur) — null si OK. */
  error: string | null;
}

/**
 * Lignes serveur×datastore PBS (carte `pbs-datastores`). Les échecs de
 * maintenance combine DEUX sources sans double comptage : jobs
 * prune/sync/verify (`server.jobs`, état du dernier run — fiable) et tâches
 * `garbage_collection` en échec (`server.tasks`, workerId == datastore).
 */
export function pbsDatastoreRows(pbs: PbsResponse | null, nowSec = Math.floor(Date.now() / 1000)): PbsDatastoreRow[] {
  const out: PbsDatastoreRow[] = [];
  if (!pbs) return out;
  for (const server of pbs.servers) {
    for (const ds of server.datastores) {
      const forecast = server.forecasts.find((f) => f.store === ds.name) ?? null;
      let failedJobs = 0;
      for (const job of server.jobs) {
        if (job.store === ds.name && pbsJobFailed(job)) failedJobs += 1;
      }
      let failedGcTasks = 0;
      for (const task of server.tasks) {
        if (task.workerType !== 'garbage_collection') continue;
        if (pbsTaskTone(task) !== 'error') continue;
        if (task.workerId != null && task.workerId === ds.name) failedGcTasks += 1;
      }
      out.push({
        serverId: server.id,
        serverName: server.name,
        datastore: ds.name,
        usagePct: pbsUsagePct(ds.usedBytes, ds.totalBytes),
        usedBytes: ds.usedBytes,
        totalBytes: ds.totalBytes,
        fullInDays: forecast != null ? pbsForecastDays(forecast, nowSec) : null,
        failedJobs,
        failedGcTasks,
        maintenanceMode: ds.maintenanceMode,
        error: ds.error ?? server.error,
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Compteurs « santé backup » (pénalité Health Score — plan 28, chantiers B)
// ---------------------------------------------------------------------------

export interface BackupHealthCounts {
  /** guests EN MARCHE sans AUCUN fichier de backup (templates exclus). */
  runningWithoutBackup: number;
  /**
   * guests EN MARCHE ayant un backup plus vieux que `staleHours` (âge
   * STRICTEMENT supérieur) ; les jamais-backupées comptent déjà dans
   * `runningWithoutBackup` — pas de double comptage (D4 plan 28).
   */
  staleRunning: number;
}

/**
 * Compteurs de la pénalité « Backup » du Health Score (plan 28) : VMs
 * DÉMARRÉES sans backup / dont le backup dépasse le seuil. Les deux
 * conditions sont limitées aux VMs EN MARCHE (une VM arrêtée avec un vieux
 * backup n'est pas un risque RPO tant qu'elle est éteinte) ; templates
 * EXCLUS. Consommé par `computeHealthScore` (6ᵉ argument) via le poller.
 */
export function backupHealthCounts(
  states: BackupGuestState[],
  runningVmids: number[] | Set<number>,
  staleHours: number,
  nowMs: number,
): BackupHealthCounts {
  const running = runningVmids instanceof Set ? runningVmids : new Set(runningVmids);
  let runningWithoutBackup = 0;
  let staleRunning = 0;
  for (const s of states) {
    if (s.isTemplate) continue;
    if (!running.has(s.vmid)) continue;
    if (s.lastBackupAtSec == null) {
      runningWithoutBackup += 1;
    } else {
      const age = Math.max(0, (nowMs / 1000 - s.lastBackupAtSec) / 3600);
      if (age > staleHours) staleRunning += 1; // STRICTEMENT > (frontière exclue)
    }
  }
  return { runningWithoutBackup, staleRunning };
}