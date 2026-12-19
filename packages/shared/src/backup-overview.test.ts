import { describe, expect, it } from 'vitest';
import { backupByCluster, backupByNode, backupFleetSummary, backupHealthCounts, pbsDatastoreRows } from './backup-overview.js';
import { BACKUP_STALE_HOURS } from './backups.js';
import type { BackupGuestState, BackupsEndpointData, BackupsResponse } from './backups.js';
import type { PbsDatastore, PbsJob, PbsResponse, PbsServerData, PbsTask, PbsUsageForecast } from './pbs.js';

const NOW_MS = 1_700_000_000_000;
const NOW_SEC = NOW_MS / 1000;
const H = 3600;

/** Guest minimal (champs lus par les modèles backup-overview). */
function guest(over: Partial<BackupGuestState> & { vmid: number }): BackupGuestState {
  return {
    name: `vm${over.vmid}`,
    node: 'pve1',
    type: 'qemu',
    isTemplate: false,
    lastBackupAtSec: null,
    lastBackupSize: null,
    lastBackupVolid: null,
    lastAttempt: null,
    jobIds: [],
    pbsRuns30d: null,
    ...over,
  };
}

function ep(over: Partial<BackupsEndpointData> & { endpointId: string }): BackupsEndpointData {
  return { name: over.endpointId, available: true, ...over };
}

function resp(endpoints: BackupsEndpointData[]): BackupsResponse {
  return { endpoints };
}

describe('backupFleetSummary', () => {
  it('templates exclus ; avec/sans backup comptés ; endpoints disponibles seulement', () => {
    const r = backupFleetSummary(
      resp([
        ep({
          endpointId: 'e1',
          vms: [
            guest({ vmid: 1, lastBackupAtSec: NOW_SEC - 2 * H }), // avec, récent
            guest({ vmid: 2, lastBackupAtSec: null }), // sans
            guest({ vmid: 3, isTemplate: true, lastBackupAtSec: null }), // template exclu
          ],
        }),
        ep({ endpointId: 'e2', available: false, error: 'down' }), // exclu
      ]),
      { nowMs: NOW_MS },
    );
    expect(r.endpoints).toBe(1);
    expect(r.totalGuests).toBe(2);
    expect(r.withBackup).toBe(1);
    expect(r.withoutBackup).toBe(1);
    expect(r.runningWithoutBackup).toBeNull(); // pas de set fourni → inconnu
  });

  it('staleGuests : âge STRICTEMENT > seuil ; frontière éggale NON stale ; seuil perso', () => {
    const r = backupFleetSummary(
      resp([
        ep({
          endpointId: 'e1',
          vms: [
            guest({ vmid: 1, lastBackupAtSec: NOW_SEC - (BACKUP_STALE_HOURS - 1) * H }), // 47 h → non
            guest({ vmid: 2, lastBackupAtSec: NOW_SEC - BACKUP_STALE_HOURS * H }), // 48 h pile → non (strict >)
            guest({ vmid: 3, lastBackupAtSec: NOW_SEC - (BACKUP_STALE_HOURS + 1) * H }), // 49 h → oui
          ],
        }),
      ]),
      { nowMs: NOW_MS },
    );
    expect(r.staleGuests).toBe(1);
    const r2 = backupFleetSummary(
      resp([ep({ endpointId: 'e1', vms: [guest({ vmid: 2, lastBackupAtSec: NOW_SEC - BACKUP_STALE_HOURS * H })] })]),
      { nowMs: NOW_MS, staleHours: 24 },
    );
    expect(r2.staleGuests).toBe(1); // 48 h > 24 h
  });

  it('runningWithoutBackup : croisement avec les vmids en marche ; null si set absent', () => {
    const r = backupFleetSummary(
      resp([
        ep({
          endpointId: 'e1',
          vms: [
            guest({ vmid: 1, lastBackupAtSec: null }), // sans backup + en marche → compté
            guest({ vmid: 2, lastBackupAtSec: null }), // sans backup + arrêté → non
            guest({ vmid: 3, lastBackupAtSec: NOW_SEC - H }), // avec backup + en marche → non
          ],
        }),
      ]),
      { nowMs: NOW_MS, runningVmidSets: { e1: [1, 3] } },
    );
    expect(r.runningWithoutBackup).toBe(1);
    expect(backupFleetSummary(null).runningWithoutBackup).toBeNull();
    expect(backupFleetSummary(resp([]), { runningVmidSets: {} }).runningWithoutBackup).toBe(0);
  });

  it('jobsFailed : dernière tentative du job échouée ; run réussi postérieur → OK ; sans tentative → pas compté', () => {
    const failed = guest({
      vmid: 1,
      jobIds: ['j-all'],
      lastAttempt: { status: 'backup failed', ok: false, endtimeSec: NOW_SEC - 10 * H },
    });
    const laterOk = guest({
      vmid: 2,
      jobIds: ['j-all'],
      lastAttempt: { status: 'OK', ok: true, endtimeSec: NOW_SEC - 2 * H },
    });
    const r = backupFleetSummary(
      resp([
        ep({ endpointId: 'e1', vms: [failed, laterOk], jobs: [{ id: 'j-all', enabled: true, all: 1 }] }),
        ep({ endpointId: 'e2', vms: [guest({ vmid: 9, jobIds: ['j-orphan'] })], jobs: [{ id: 'j-orphan', enabled: true, all: 1 }] }),
      ]),
      { nowMs: NOW_MS },
    );
    // j-all : dernière tentative (vmid 2, plus récente) = OK → job sain ;
    // j-orphan : aucune tentative attribuable → non compté.
    expect(r.jobsFailed).toBe(0);

    const r2 = backupFleetSummary(
      resp([ep({ endpointId: 'e1', vms: [failed], jobs: [{ id: 'j-all', enabled: true, all: 1 }] })]),
      { nowMs: NOW_MS },
    );
    expect(r2.jobsFailed).toBe(1);
  });

  it('backups null → résumé à zéro (runningWithoutBackup null sans set)', () => {
    const r = backupFleetSummary(null);
    expect(r).toMatchObject({ endpoints: 0, totalGuests: 0, withBackup: 0, withoutBackup: 0, staleGuests: 0, jobsFailed: 0 });
    expect(r.runningWithoutBackup).toBeNull();
  });
});

describe('backupByCluster', () => {
  it('ligne disponible : chiffres du résumé, couverture %, flag stale (>= seuil), dernier échec, collecte', () => {
    const rows = backupByCluster(
      resp([
        ep({
          endpointId: 'e1',
          name: 'Cluster A',
          summary: { total: 8, withBackup: 6, withoutBackup: 2, oldestAgeHours: 60 },
          vms: [
            guest({ vmid: 1, lastAttempt: { status: 'Error', ok: false, endtimeSec: NOW_SEC - 30 * H } }),
            guest({ vmid: 2, lastAttempt: { status: 'Error', ok: false, endtimeSec: NOW_SEC - 5 * H } }),
            guest({ vmid: 3, lastAttempt: { status: 'OK', ok: true, endtimeSec: NOW_SEC - H } }),
          ],
          fetchedAt: 1234,
        }),
      ]),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      endpointId: 'e1',
      name: 'Cluster A',
      available: true,
      error: null,
      total: 8,
      withBackup: 6,
      withoutBackup: 2,
      oldestAgeHours: 60,
      oldestStale: true, // 60 >= 48
      lastFailureSec: NOW_SEC - 5 * H, // échec le plus récent
      fetchedAt: 1234,
    });
    expect(rows[0].coveragePct).toBeCloseTo(75);
  });

  it('flag oldestStale : frontière >= seuil ; total = 0 → couverture null', () => {
    const rows = backupByCluster(
      resp([
        ep({ endpointId: 'e1', summary: { total: 4, withBackup: 4, withoutBackup: 0, oldestAgeHours: BACKUP_STALE_HOURS } }),
        ep({ endpointId: 'e2', summary: { total: 0, withBackup: 0, withoutBackup: 0, oldestAgeHours: null } }),
      ]),
    );
    expect(rows[0].oldestStale).toBe(true); // 48 >= 48
    expect(rows[1].coveragePct).toBeNull();
    expect(rows[1].oldestStale).toBe(false);
  });

  it('endpoint indisponible : erreur, chiffres null, pas de dernier échec', () => {
    const rows = backupByCluster(resp([ep({ endpointId: 'e1', name: 'Down', available: false, error: 'datastore illisible' })]));
    expect(rows[0]).toMatchObject({
      available: false,
      error: 'datastore illisible',
      total: null,
      withBackup: null,
      coveragePct: null,
      oldestAgeHours: null,
      oldestStale: false,
      lastFailureSec: null,
    });
  });

  it('aucun échec → lastFailureSec null ; backups null → []', () => {
    const rows = backupByCluster(resp([ep({ endpointId: 'e1', vms: [guest({ vmid: 1, lastAttempt: { status: 'OK', ok: true, endtimeSec: 5 } })] })]));
    expect(rows[0].lastFailureSec).toBeNull();
    expect(backupByCluster(null)).toEqual([]);
  });
});

describe('backupByNode', () => {
  it('par nœud : templates exclus, sans backup comptés, âge le plus vieux', () => {
    const map = backupByNode(
      resp([
        ep({
          endpointId: 'e1',
          vms: [
            guest({ vmid: 1, node: 'pve1', lastBackupAtSec: NOW_SEC - 10 * H }),
            guest({ vmid: 2, node: 'pve1', lastBackupAtSec: NOW_SEC - 100 * H }),
            guest({ vmid: 3, node: 'pve1', lastBackupAtSec: null }),
            guest({ vmid: 4, node: 'pve2', lastBackupAtSec: null }),
            guest({ vmid: 5, node: 'pve2', isTemplate: true, lastBackupAtSec: null }), // exclu
          ],
        }),
        ep({ endpointId: 'e2', available: false }),
      ]),
      NOW_MS,
    );
    expect(map.e1.pve1).toEqual({ withoutBackup: 1, oldestAgeHours: 100 });
    expect(map.e1.pve2).toEqual({ withoutBackup: 1, oldestAgeHours: null });
    expect(map.e2).toBeUndefined();
  });

  it('backups null → {} ; ne mute pas la réponse', () => {
    expect(backupByNode(null)).toEqual({});
    const r = resp([ep({ endpointId: 'e1', vms: [guest({ vmid: 1 })] })]);
    backupByNode(r, NOW_MS);
    expect(r.endpoints[0].vms).toHaveLength(1);
  });
});

// --- Fabriques PBS ----------------------------------------------------------

function ds(over: Partial<PbsDatastore> & { name: string }): PbsDatastore {
  return {
    path: null,
    comment: null,
    gcSchedule: null,
    maintenanceMode: null,
    totalBytes: null,
    usedBytes: null,
    availBytes: null,
    guests: [],
    snapshots: [],
    error: null,
    ...over,
  };
}

function job(over: Partial<PbsJob> & { kind: PbsJob['kind']; store: string }): PbsJob {
  return {
    id: `${over.kind}-1`,
    schedule: null,
    disabled: false,
    lastRunState: null,
    lastRunEndtimeSec: null,
    nextRunSec: null,
    ...over,
  };
}

function task(over: Partial<PbsTask> & { workerType: string }): PbsTask {
  return {
    upid: `UPID:x:${over.workerType}`,
    workerId: null,
    user: 'root@pam',
    starttimeSec: NOW_SEC - H,
    endtimeSec: NOW_SEC,
    status: 'OK',
    ...over,
  };
}

function forecast(over: Partial<PbsUsageForecast> & { store: string }): PbsUsageForecast {
  return {
    totalBytes: null,
    usedBytes: null,
    availBytes: null,
    history: null,
    historyStartSec: null,
    historyDeltaSec: null,
    estimatedFullSec: null,
    error: null,
    ...over,
  };
}

function server(over: Partial<PbsServerData> & { id: string }): PbsServerData {
  return {
    name: over.id,
    url: `https://${over.id}:8007`,
    fetchedAtSec: NOW_SEC,
    datastores: [],
    jobs: [],
    tasks: [],
    forecasts: [],
    error: null,
    ...over,
  };
}

function pbsResp(servers: Array<PbsServerData & { summary: unknown }>): PbsResponse {
  return { servers: servers.map((s) => ({ ...s, summary: {} })) as PbsResponse['servers'] };
}

describe('pbsDatastoreRows', () => {
  it('usage % + saturation estimée (forecast appairé par nom) ; pas de forecast → null', () => {
    const rows = pbsDatastoreRows(
      pbsResp([
        server({
          id: 'pbs1',
          datastores: [ds({ name: 'store-a', totalBytes: 1000, usedBytes: 250 }), ds({ name: 'store-b' })],
          forecasts: [forecast({ store: 'store-a', estimatedFullSec: NOW_SEC + 30 * 86400 })],
        }),
      ]),
      NOW_SEC,
    );
    expect(rows[0].usagePct).toBe(25);
    expect(rows[0].fullInDays).toBeCloseTo(30);
    expect(rows[1].usagePct).toBeNull(); // capacité illisible → jamais de faux 0
    expect(rows[1].fullInDays).toBeNull();
  });

  it('forecast dans le passé → null (pbsForecastDays) ; PBS < 3.x (forecasts vides) → null', () => {
    const rows = pbsDatastoreRows(
      pbsResp([server({ id: 'pbs1', datastores: [ds({ name: 's' })], forecasts: [forecast({ store: 's', estimatedFullSec: NOW_SEC - 86400 })] })]),
      NOW_SEC,
    );
    expect(rows[0].fullInDays).toBeNull();
  });

  it('échecs maintenance : jobs prune/sync/verify (job.store) + tâches GC (workerId == datastore), sans double comptage', () => {
    const rows = pbsDatastoreRows(
      pbsResp([
        server({
          id: 'pbs1',
          datastores: [ds({ name: 'store-a' }), ds({ name: 'store-b' })],
          jobs: [
            job({ kind: 'prune', store: 'store-a', lastRunState: 'Error: boom' }),
            job({ kind: 'verify', store: 'store-a', lastRunState: 'OK' }),
            job({ kind: 'sync', store: 'store-b', lastRunState: 'Warning: x' }), // warn ≠ échec
          ],
          tasks: [
            task({ workerType: 'garbage_collection', workerId: 'store-a', status: 'Error: gc' }),
            task({ workerType: 'garbage_collection', workerId: 'store-b', status: 'Error: gc' }),
            task({ workerType: 'garbage_collection', workerId: 'store-a', status: 'OK' }),
            task({ workerType: 'garbage_collection', workerId: null, status: 'Error: inconnu' }), // non attribuable
            task({ workerType: 'backup', workerId: 'store-a', status: 'Error: backup' }), // pas maintenance
          ],
        }),
      ]),
      NOW_SEC,
    );
    expect(rows[0]).toMatchObject({ datastore: 'store-a', failedJobs: 1, failedGcTasks: 1 });
    expect(rows[1]).toMatchObject({ datastore: 'store-b', failedJobs: 0, failedGcTasks: 1 });
  });

  it('mode maintenance + erreur : ds.error prime sur server.error ; serveur en erreur → propagée', () => {
    const rows = pbsDatastoreRows(
      pbsResp([
        server({
          id: 'pbs1',
          error: 'erreur serveur',
          datastores: [ds({ name: 'a', maintenanceMode: 'offline', error: 'erreur datastore' }), ds({ name: 'b' })],
        }),
      ]),
      NOW_SEC,
    );
    expect(rows[0].maintenanceMode).toBe('offline');
    expect(rows[0].error).toBe('erreur datastore');
    expect(rows[1].error).toBe('erreur serveur');
  });

  it('pbs null → []', () => {
    expect(pbsDatastoreRows(null)).toEqual([]);
  });
});
describe('backupHealthCounts (plan 28 — pénalité Health Score « Backup »)', () => {
  it('seules les VMs EN MARCHE comptent (arrêtées ignorées) ; templates exclus', () => {
    const states = [
      guest({ vmid: 1, lastBackupAtSec: null }), // en marche, sans backup → compté
      guest({ vmid: 2, lastBackupAtSec: NOW_SEC - H }), // en marche, récent → non
      guest({ vmid: 3, lastBackupAtSec: null }), // ARRÊTÉ sans backup → non (pas en marche)
      guest({ vmid: 4, isTemplate: true, lastBackupAtSec: null }), // template en marche → exclu
    ];
    const r = backupHealthCounts(states, [1, 2, 4], BACKUP_STALE_HOURS, NOW_MS);
    expect(r).toEqual({ runningWithoutBackup: 1, staleRunning: 0 });
  });

  it('stale : âge STRICTEMENT > seuil (48 h pile → non, 49 h → oui)', () => {
    const states = [
      guest({ vmid: 1, lastBackupAtSec: NOW_SEC - BACKUP_STALE_HOURS * H }),
      guest({ vmid: 2, lastBackupAtSec: NOW_SEC - (BACKUP_STALE_HOURS + 1) * H }),
    ];
    const r = backupHealthCounts(states, [1, 2], BACKUP_STALE_HOURS, NOW_MS);
    expect(r.staleRunning).toBe(1);
    expect(r.runningWithoutBackup).toBe(0);
  });

  it('D4 : jamais-backupée en marche → runningWithoutBackup SEUL (pas de double comptage)', () => {
    const r = backupHealthCounts([guest({ vmid: 1, lastBackupAtSec: null })], [1], BACKUP_STALE_HOURS, NOW_MS);
    expect(r).toEqual({ runningWithoutBackup: 1, staleRunning: 0 });
  });

  it('Set ET tableau acceptés ; states vides → 0/0 ; ne mute pas les états', () => {
    const states = [guest({ vmid: 1, lastBackupAtSec: null })];
    expect(backupHealthCounts(states, new Set([1]), BACKUP_STALE_HOURS, NOW_MS)).toEqual({
      runningWithoutBackup: 1,
      staleRunning: 0,
    });
    expect(backupHealthCounts([], [], BACKUP_STALE_HOURS, NOW_MS)).toEqual({ runningWithoutBackup: 0, staleRunning: 0 });
    expect(states).toHaveLength(1);
  });
});
