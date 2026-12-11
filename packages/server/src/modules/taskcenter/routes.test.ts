import { describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { AppContext, Poller } from '../../core/poller.js';
import type { PveTaskInfo } from '@prox4u/shared';
import { registerTaskCenter } from './routes.js';

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const NOW_SEC = Math.floor(Date.now() / 1000);

function task(over: Partial<PveTaskInfo> = {}): PveTaskInfo {
  return {
    upid: `UPID:pve1:1:67890000:abcd${Math.floor(Math.random() * 1e6)}:qmstart:101:root@pam:`,
    node: 'pve1',
    type: 'qmstart',
    id: '101',
    status: 'OK',
    starttime: NOW_SEC - 60,
    endtime: NOW_SEC - 30,
    ...over,
  };
}

function makeCtx(): AppContext {
  return {
    config: { mock: true } as AppContext['config'],
    endpoints: [
      { id: 'e1', name: 'E1', url: 'https://pve1:8006', source: {} as never, sites: [] },
      { id: 'e2', name: 'E2', url: 'https://pve2:8006', source: {} as never, sites: [] },
    ],
    logger,
    influx: { enabled: false } as AppContext['influx'],
    auth: {
      store: {} as AppContext['auth']['store'],
      sessions: {} as AppContext['auth']['sessions'],
      provider: {} as AppContext['auth']['provider'],
      audit: { append: vi.fn() } as unknown as AppContext['auth']['audit'],
    },
    hub: {} as AppContext['hub'],
  } as unknown as AppContext;
}

function mockPoller(tasksByEp: Record<string, PveTaskInfo[]>): Poller {
  return {
    getMulti: () => ({
      endpoints: [
        { id: 'e1', name: 'E1', snapshot: { vms: [{ vmid: 101, name: 'srv-web', node: 'pve1' }], nodes: [] } },
        { id: 'e2', name: 'E2', snapshot: { vms: [], nodes: [] } },
      ],
    }),
    getEndpointTasks: async (ep: string) => tasksByEp[ep] ?? [],
  } as unknown as Poller;
}

async function buildApp(tasksByEp: Record<string, PveTaskInfo[]>) {
  const app = Fastify();
  registerTaskCenter(app, makeCtx(), mockPoller(tasksByEp));
  await app.ready();
  return app;
}

describe('GET /api/tasks', () => {
  it('fusion multi-endpoints + jointure nom VM + tri descendant', async () => {
    const app = await buildApp({
      e1: [task({ id: '101' }), task({ type: 'vzdump', id: '', starttime: NOW_SEC - 120 })],
      e2: [task({ node: 'pve2', type: 'qmclone', id: '205', starttime: NOW_SEC - 300 })],
    });
    const res = await app.inject({ method: 'GET', url: '/api/tasks' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { endpoints: string[]; window: string; tasks: Array<{ vmid: number | null; vmName: string | null; endpointId: string; starttime: number }>; summary: { total: number } };
    expect(body.endpoints).toEqual(['e1', 'e2']);
    expect(body.window).toBe('24h');
    expect(body.summary.total).toBe(3);
    // Tri descendant par starttime.
    expect(body.tasks[0].starttime).toBeGreaterThanOrEqual(body.tasks[1].starttime);
    const vm = body.tasks.find((t) => t.vmid === 101);
    expect(vm?.vmName).toBe('srv-web');
    expect(body.tasks.find((t) => t.vmid === 205)?.vmName).toBeNull(); // VM inconnue du snapshot
    await app.close();
  });

  it('fenêtre 1h exclut les tâches plus anciennes ; fenêtre invalide → clamp 24h', async () => {
    const app = await buildApp({
      e1: [task({ starttime: NOW_SEC - 60 }), task({ type: 'old', starttime: NOW_SEC - 2 * 3_600_000 })],
    });
    const r1 = await app.inject({ method: 'GET', url: '/api/tasks?window=1h' });
    expect((r1.json() as { summary: { total: number } }).summary.total).toBe(1);
    const r2 = await app.inject({ method: 'GET', url: '/api/tasks?window=99x' });
    expect((r2.json() as { window: string }).window).toBe('24h');
    await app.close();
  });

  it('résumé : running (endtime null), failed24h (fenêtre figée), migrations (types *migrate*)', async () => {
    const app = await buildApp({
      e1: [
        task({ endtime: null }), // en cours
        task({ status: 'command failed: exit code 100', starttime: NOW_SEC - 120 }), // échec < 24 h
        task({ type: 'qmigrate', id: '102' }), // migration
        task({ type: 'qmigrateall', id: '', starttime: NOW_SEC - 180 }), // migration
      ],
      e2: [task({ node: 'pve2', status: 'apt failed', starttime: NOW_SEC - 600 })], // échec e2
    });
    const res = await app.inject({ method: 'GET', url: '/api/tasks' });
    const body = res.json() as { summary: { running: number; failed24h: number; migrations: number } };
    expect(body.summary.running).toBe(1);
    expect(body.summary.failed24h).toBe(2);
    expect(body.summary.migrations).toBe(2);
    await app.close();
  });

  it('failed24h compte AU-DELÀ de la fenêtre affichée (1h) — fenêtre figée 24 h', async () => {
    const app = await buildApp({
      e1: [task({ status: 'fail', starttime: NOW_SEC - 2 * 3_600_000 })], // échec il y a 2 h
    });
    const res = await app.inject({ method: 'GET', url: '/api/tasks?window=1h' });
    const body = res.json() as { summary: { total: number; failed24h: number } };
    expect(body.summary.total).toBe(0); // hors fenêtre affichée
    expect(body.summary.failed24h).toBe(1); // mais compté sur 24 h
    await app.close();
  });

  it('endpoint inconnu → 404 ; endpoint filtré → un seul endpoint', async () => {
    const app = await buildApp({ e1: [task()], e2: [task({ node: 'pve2' })] });
    expect((await app.inject({ method: 'GET', url: '/api/tasks?endpoint=nope' })).statusCode).toBe(404);
    const res = await app.inject({ method: 'GET', url: '/api/tasks?endpoint=e2' });
    const body = res.json() as { endpoints: string[]; summary: { total: number } };
    expect(body.endpoints).toEqual(['e2']);
    expect(body.summary.total).toBe(1);
    await app.close();
  });

  it('plafond 500 tâches (les plus récentes)', async () => {
    const many = Array.from({ length: 600 }, (_, i) => task({ starttime: NOW_SEC - i }));
    const app = await buildApp({ e1: many });
    const res = await app.inject({ method: 'GET', url: '/api/tasks?window=30d' });
    const body = res.json() as { summary: { total: number }; tasks: unknown[] };
    expect(body.summary.total).toBe(600);
    expect(body.tasks).toHaveLength(500);
    await app.close();
  });
});