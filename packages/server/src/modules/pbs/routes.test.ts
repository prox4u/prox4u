import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { PbsResponse, PbsServerData } from '@prox4u/shared';
import type { Poller } from '../../core/poller.js';
import { registerPbs } from './routes.js';

const NOW_SEC = 1_800_000_000;

function server(over: Partial<PbsServerData> = {}): PbsServerData {
  return {
    id: 'pbs1',
    name: 'PBS Labo',
    url: 'https://pbs:8007',
    fetchedAtSec: NOW_SEC,
    datastores: [
      {
        name: 'ds1',
        path: '/data/ds1',
        comment: null,
        gcSchedule: 'sun@22:00',
        maintenanceMode: null,
        totalBytes: 1000,
        usedBytes: 400,
        availBytes: 600,
        guests: [
          { backupType: 'vm', backupId: '101', lastBackupAtSec: NOW_SEC - 5 * 3600, backupCount: 4, comment: null, lastBackupSizeBytes: 4000 },
          { backupType: 'vm', backupId: '102', lastBackupAtSec: NOW_SEC - 50 * 3600, backupCount: 2, comment: null, lastBackupSizeBytes: 2000 },
        ],
        snapshots: [],
        error: null,
      },
    ],
    jobs: [
      { kind: 'prune', id: 'prune1', store: 'ds1', schedule: 'daily', disabled: false, lastRunState: 'OK', lastRunEndtimeSec: NOW_SEC - 3600, nextRunSec: NOW_SEC + 3600 },
      { kind: 'verify', id: 'verify1', store: 'ds1', schedule: null, disabled: false, lastRunState: 'Error: boom', lastRunEndtimeSec: NOW_SEC - 7200, nextRunSec: null },
    ],
    tasks: [],
    forecasts: [
      { store: 'ds1', totalBytes: 1000, usedBytes: 400, availBytes: 600, history: null, historyStartSec: null, historyDeltaSec: null, estimatedFullSec: NOW_SEC + 86400 * 12, error: null },
    ],
    error: null,
    ...over,
  };
}

function mockPoller(servers: PbsServerData[], calls?: boolean[]): Poller {
  return {
    getPbsServers: async (force?: boolean) => {
      calls?.push(force === true);
      return servers;
    },
  } as unknown as Poller;
}

describe('GET /api/pbs', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = Fastify();
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
  });

  it('serveur PBS → données + résumé calculé', async () => {
    app = Fastify();
    registerPbs(app, mockPoller([server()]));
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/api/pbs' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as PbsResponse;
    expect(body.servers).toHaveLength(1);
    const s = body.servers[0]!;
    expect(s).toMatchObject({ id: 'pbs1', name: 'PBS Labo' });
    expect(s.datastores).toHaveLength(1);
    expect(s.summary).toEqual({
      datastores: 1,
      totalBytes: 1000,
      usedBytes: 400,
      usagePct: 40,
      guests: 2,
      oldestAgeHours: 50,
      failedJobs: 1,
      fullInDays: 12,
      // BKP-F — historique du fixture < 3 pas → régime inconnu (jamais de faux verdict).
      fullInRegime: 'unknown',
    });
  });

  it('?refresh=1 → force la re-collecte (court-circuite le cache 15 min)', async () => {
    const calls: boolean[] = [];
    app = Fastify();
    registerPbs(app, mockPoller([server()], calls));
    await app.ready();
    await app.inject({ method: 'GET', url: '/api/pbs' });
    const refreshed = await app.inject({ method: 'GET', url: '/api/pbs?refresh=1' });
    expect(refreshed.statusCode).toBe(200);
    expect(calls).toEqual([false, true]);
  });

  it('aucun serveur PBS configuré → servers vide (200, jamais d\'erreur)', async () => {
    app = Fastify();
    registerPbs(app, mockPoller([]));
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/api/pbs' });
    expect(res.statusCode).toBe(200);
    expect((res.json() as PbsResponse).servers).toEqual([]);
  });

  it('collecte impossible → serveur servi avec error + résumé vide (pas d\'exception)', async () => {
    app = Fastify();
    registerPbs(app, mockPoller([server({ datastores: [], jobs: [], forecasts: [], error: 'PBS 403 sur /admin/datastore' })]));
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/api/pbs' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as PbsResponse;
    expect(body.servers[0]!.error).toBeTruthy();
    expect(body.servers[0]!.summary.datastores).toBe(0);
  });
});