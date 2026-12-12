import { describe, expect, it } from 'vitest';
import {
  pbsForecastDays,
  pbsGuestAgeHours,
  pbsJobFailed,
  pbsStateTone,
  pbsSummary,
  pbsUsagePct,
  type PbsJob,
  type PbsServerData,
} from './pbs.js';

const NOW = 1_800_000_000; // unix s (référence figée)

function job(over: Partial<PbsJob> = {}): PbsJob {
  return {
    kind: 'prune',
    id: 'job1',
    store: 'ds1',
    schedule: 'daily',
    disabled: false,
    lastRunState: 'OK',
    lastRunEndtimeSec: NOW - 3600,
    nextRunSec: NOW + 3600,
    ...over,
  };
}

function server(over: Partial<PbsServerData> = {}): PbsServerData {
  return {
    id: 'pbs1',
    name: 'PBS',
    url: 'https://pbs:8007',
    fetchedAtSec: NOW,
    datastores: [],
    jobs: [],
    tasks: [],
    forecasts: [],
    error: null,
    ...over,
  };
}

describe('pbsUsagePct', () => {
  it('calcule le pourcentage', () => {
    expect(pbsUsagePct(25, 100)).toBe(25);
    expect(pbsUsagePct(0, 100)).toBe(0);
  });

  it('null si capacity inconnue ou totale ≤ 0', () => {
    expect(pbsUsagePct(null, 100)).toBeNull();
    expect(pbsUsagePct(50, null)).toBeNull();
    expect(pbsUsagePct(50, 0)).toBeNull();
  });

  it('borne à [0, 100]', () => {
    expect(pbsUsagePct(150, 100)).toBe(100);
    expect(pbsUsagePct(-5, 100)).toBe(0);
  });
});

describe('pbsGuestAgeHours', () => {
  it('âge en heures', () => {
    expect(pbsGuestAgeHours({ backupType: 'vm', backupId: '101', lastBackupAtSec: NOW - 7200, backupCount: 3, comment: null }, NOW)).toBe(2);
  });

  it('jamais négatif (horloge décalée)', () => {
    expect(pbsGuestAgeHours({ backupType: 'vm', backupId: '101', lastBackupAtSec: NOW + 600, backupCount: 1, comment: null }, NOW)).toBe(0);
  });
});

describe('pbsStateTone', () => {
  it('mappe les états PBS', () => {
    expect(pbsStateTone('OK')).toBe('ok');
    expect(pbsStateTone('Warning: disk nearly full')).toBe('warn');
    expect(pbsStateTone('Error: verification failed')).toBe('crit');
    expect(pbsStateTone('Unknown')).toBeNull();
    expect(pbsStateTone(null)).toBeNull();
    expect(pbsStateTone('bidon')).toBeNull();
  });
});

describe('pbsJobFailed', () => {
  it('seulement sur Error', () => {
    expect(pbsJobFailed(job({ lastRunState: 'Error: boom' }))).toBe(true);
    expect(pbsJobFailed(job({ lastRunState: 'OK' }))).toBe(false);
    expect(pbsJobFailed(job({ lastRunState: 'Warning: x' }))).toBe(false);
    expect(pbsJobFailed(job({ lastRunState: null }))).toBe(false);
  });
});

describe('pbsForecastDays', () => {
  it('jours avant saturation', () => {
    expect(pbsForecastDays({ store: 'ds', totalBytes: null, usedBytes: null, availBytes: null, history: null, historyStartSec: null, historyDeltaSec: null, estimatedFullSec: NOW + 86400 * 10, error: null }, NOW)).toBe(10);
  });

  it('null sans estimation ou dans le passé (PBS : usage en déclin)', () => {
    const base = { store: 'ds', totalBytes: null, usedBytes: null, availBytes: null, history: null, historyStartSec: null, historyDeltaSec: null, error: null };
    expect(pbsForecastDays({ ...base, estimatedFullSec: null }, NOW)).toBeNull();
    expect(pbsForecastDays({ ...base, estimatedFullSec: NOW - 86400 }, NOW)).toBeNull();
  });
});

describe('pbsSummary', () => {
  it('serveur vide', () => {
    const s = pbsSummary(server(), NOW);
    expect(s).toEqual({ datastores: 0, totalBytes: null, usedBytes: null, usagePct: null, guests: 0, oldestAgeHours: null, failedJobs: 0, fullInDays: null });
  });

  it('agrège capacity, guests, âge le plus vieux, jobs échoués, forecast le plus proche', () => {
    const s = pbsSummary(
      server({
        datastores: [
          {
            name: 'ds1',
            path: '/data/ds1',
            comment: null,
            gcSchedule: 'sun@22:00',
            maintenanceMode: null,
            totalBytes: 1000,
            usedBytes: 250,
            availBytes: 750,
            guests: [
              { backupType: 'vm', backupId: '101', lastBackupAtSec: NOW - 3600, backupCount: 5, comment: null },
              { backupType: 'vm', backupId: '102', lastBackupAtSec: NOW - 86400 * 3, backupCount: 2, comment: null },
            ],
            error: null,
          },
          {
            name: 'ds2',
            path: null,
            comment: null,
            gcSchedule: null,
            maintenanceMode: null,
            totalBytes: null,
            usedBytes: null,
            availBytes: null,
            guests: [{ backupType: 'ct', backupId: '200', lastBackupAtSec: NOW - 7200, backupCount: 1, comment: null }],
            error: 'status illisible',
          },
        ],
        jobs: [job(), job({ id: 'job2', lastRunState: 'Error: x' }), job({ id: 'job3', lastRunState: null })],
        forecasts: [
          { store: 'ds1', totalBytes: 1000, usedBytes: 250, availBytes: 750, history: null, historyStartSec: null, historyDeltaSec: null, estimatedFullSec: NOW + 86400 * 30, error: null },
          { store: 'ds2', totalBytes: null, usedBytes: null, availBytes: null, history: null, historyStartSec: null, historyDeltaSec: null, estimatedFullSec: NOW + 86400 * 5, error: null },
        ],
      }),
      NOW,
    );
    expect(s.datastores).toBe(2);
    expect(s.totalBytes).toBe(1000);
    expect(s.usedBytes).toBe(250);
    expect(s.usagePct).toBe(25);
    expect(s.guests).toBe(3);
    expect(s.oldestAgeHours).toBe(72); // 3 jours
    expect(s.failedJobs).toBe(1);
    expect(s.fullInDays).toBe(5); // la plus proche
  });

  it('datastore en erreur sans capacity : capacity globale null', () => {
    const s = pbsSummary(
      server({
        datastores: [
          { name: 'dsX', path: null, comment: null, gcSchedule: null, maintenanceMode: null, totalBytes: null, usedBytes: null, availBytes: null, guests: [], error: 'boom' },
        ],
      }),
      NOW,
    );
    expect(s.totalBytes).toBeNull();
    expect(s.usagePct).toBeNull();
  });
});