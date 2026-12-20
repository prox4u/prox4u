import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { BackupsResponse, BackupGuestState } from '@prox4u/shared';
import type { AppContext, Poller } from '../../core/poller.js';
import { backupSummary, registerBackups } from './routes.js';

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const NOW_MS = 1_765_450_000_000;

function state(over: Partial<BackupGuestState> = {}): BackupGuestState {
  return {
    vmid: 101,
    name: 'vm-101',
    node: 'pve1',
    type: 'qemu',
    isTemplate: false,
    lastBackupAtSec: NOW_MS / 1000 - 5 * 3600,
    lastBackupSize: 1000,
    lastBackupVolid: 'local:backup/vzdump-qemu-101-x.vma.zst',
    lastAttempt: { status: 'OK', ok: true, endtimeSec: NOW_MS / 1000 - 5 * 3600 },
    jobIds: ['nightly'],
    pbsRuns30d: null,
    ...over,
  };
}

describe('backupSummary', () => {
  it('total / avec / sans backup + âge le plus vieux (templates exclus)', () => {
    const states = [
      state({ vmid: 101, lastBackupAtSec: NOW_MS / 1000 - 5 * 3600 }),
      state({ vmid: 102, lastBackupAtSec: NOW_MS / 1000 - 30 * 3600 }), // le plus vieux
      state({ vmid: 103, lastBackupAtSec: null }), // sans backup
      state({ vmid: 200, name: 'template', isTemplate: true, lastBackupAtSec: null }), // template exclu
    ];
    const s = backupSummary(states, NOW_MS);
    expect(s).toEqual({ total: 3, withBackup: 2, withoutBackup: 1, oldestAgeHours: 30 });
  });

  it('aucun fichier → oldestAgeHours null, tout « sans backup »', () => {
    const s = backupSummary([state({ lastBackupAtSec: null }), state({ vmid: 102, lastBackupAtSec: null })], NOW_MS);
    expect(s).toEqual({ total: 2, withBackup: 0, withoutBackup: 2, oldestAgeHours: null });
  });
});

describe('GET /api/backups', () => {
  let app: FastifyInstance;

  function makeCtx(endpoints: Array<{ id: string; name: string }>): AppContext {
    return { config: {} as AppContext['config'], endpoints: endpoints as AppContext['endpoints'], logger, influx: {} as AppContext['influx'], auth: {} as AppContext['auth'], userConfig: {} as AppContext['userConfig'], hub: {} as AppContext['hub'] };
  }

  function mockPoller(dataByEndpoint: Record<string, unknown | null>, calls?: Array<{ id: string; force: boolean }>): Poller {
    return {
      getEndpointBackups: async (id: string, force?: boolean) => {
        calls?.push({ id, force: force === true });
        return dataByEndpoint[id] ?? null;
      },
    } as unknown as Poller;
  }

  beforeEach(async () => {
    app = Fastify();
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
  });

  it('endpoint disponible → jobs + vms + résumé + storages scannés', async () => {
    const poller = mockPoller({
      e1: {
        jobs: [{ id: 'nightly', enabled: true, schedule: '02:00', storage: 'local', all: 1 }],
        states: [state(), state({ vmid: 102, lastBackupAtSec: null })],
        storagesScanned: ['local'],
        fetchedAt: NOW_MS,
      },
    });
    app = Fastify();
    registerBackups(app, makeCtx([{ id: 'e1', name: 'Endpoint 1' }]), poller);
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/api/backups' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as BackupsResponse;
    expect(body.endpoints).toHaveLength(1);
    const ep = body.endpoints[0]!;
    expect(ep).toMatchObject({ endpointId: 'e1', name: 'Endpoint 1', available: true, storagesScanned: ['local'], fetchedAt: NOW_MS });
    expect(ep.jobs).toHaveLength(1);
    expect(ep.vms).toHaveLength(2);
    expect(ep.summary).toEqual({ total: 2, withBackup: 1, withoutBackup: 1, oldestAgeHours: 5 });
  });

  it('collecte impossible → available false + error (jamais d\'exception)', async () => {
    const poller = mockPoller({ e1: null });
    app = Fastify();
    registerBackups(app, makeCtx([{ id: 'e1', name: 'Endpoint 1' }]), poller);
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/api/backups' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as BackupsResponse;
    expect(body.endpoints[0]).toMatchObject({ endpointId: 'e1', available: false });
    expect(body.endpoints[0]!.error).toBeTruthy();
    expect(body.endpoints[0]!.vms).toBeUndefined();
  });

  it('?refresh=1 → force la re-collecte par endpoint (court-circuite le cache 15 min)', async () => {
    const calls: Array<{ id: string; force: boolean }> = [];
    const poller = mockPoller({ e1: { jobs: [], states: [], storagesScanned: [], fetchedAt: NOW_MS } }, calls);
    app = Fastify();
    registerBackups(app, makeCtx([{ id: 'e1', name: 'E1' }]), poller);
    await app.ready();
    await app.inject({ method: 'GET', url: '/api/backups' });
    const refreshed = await app.inject({ method: 'GET', url: '/api/backups?refresh=1' });
    expect(refreshed.statusCode).toBe(200);
    expect(calls).toEqual([
      { id: 'e1', force: false },
      { id: 'e1', force: true },
    ]);
  });

  it('plusieurs endpoints en parallèle (mélange dispo/indispo)', async () => {
    const poller = mockPoller({
      e1: { jobs: [], states: [state()], storagesScanned: [], fetchedAt: NOW_MS },
      e2: null,
    });
    app = Fastify();
    registerBackups(app, makeCtx([{ id: 'e1', name: 'E1' }, { id: 'e2', name: 'E2' }]), poller);
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/api/backups' });
    const body = res.json() as BackupsResponse;
    expect(body.endpoints.map((e) => e.available)).toEqual([true, false]);
  });
});
