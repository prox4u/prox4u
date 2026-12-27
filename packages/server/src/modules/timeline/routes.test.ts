import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import type { TimelineResponse } from '@prox4u/shared';
import type { AppContext, Poller } from '../../core/poller.js';
import { TimelineEventStore } from '../../core/timeline-store.js';
import type { TimelineCountersStore } from '../../core/timeline-counters.js';
import { registerTimeline } from './routes.js';

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const NOW = Date.now();

function makeCtx(
  endpoints: Array<{ id: string; name: string }>,
  timeline: TimelineEventStore | undefined,
  auditEntries: Array<Record<string, unknown>>,
  role: 'admin' | 'user',
): AppContext {
  return {
    config: {} as AppContext['config'],
    endpoints,
    logger,
    auth: {
      store: {} as AppContext['auth']['store'],
      sessions: {} as AppContext['auth']['sessions'],
      provider: {} as AppContext['auth']['provider'],
      audit: { readAll: () => auditEntries } as unknown as AppContext['auth']['audit'],
    },
    hub: {} as AppContext['hub'],
    timeline,
    _role: role,
  } as unknown as AppContext;
}

function mockPoller(tasksByEndpoint: Record<string, Array<Record<string, unknown>>>): Poller {
  return {
    getEndpointTasks: async (id: string) => (tasksByEndpoint[id] ?? []) as never,
  } as unknown as Poller;
}

describe('GET /api/timeline', () => {
  let dir: string;
  let file: string;
  let store: TimelineEventStore;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'timeline-routes-'));
    file = path.join(dir, 'timeline-events.jsonl');
    store = new TimelineEventStore(file, logger);
    store.init();
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  async function buildApp(role: 'admin' | 'user', ctx?: Partial<AppContext>, tasks: Record<string, Array<Record<string, unknown>>> = {}, entries: Array<Record<string, unknown>> = []) {
    const app = Fastify();
    const full = makeCtx([{ id: 'e1', name: 'E1' }], store, entries, role);
    app.addHook('preHandler', (req, _reply, done) => {
      (req as { authUser?: unknown }).authUser = { id: 'u1', role, groupIds: [] };
      done();
    });
    registerTimeline(app, { ...full, ...ctx } as AppContext, mockPoller(tasks));
    await app.ready();
    return app;
  }

  const task = (over: Record<string, unknown> = {}) => ({
    upid: 'UPID:pve1:1:2:3:qmstart:101:',
    node: 'pve1',
    type: 'qmstart',
    id: '101',
    status: 'OK',
    starttime: (NOW - 120_000) / 1000,
    endtime: (NOW - 60_000) / 1000,
    ...over,
  });

  it('fusion des 3 sources + tri desc + pagination', async () => {
    store.append({ t: NOW - 30_000, kind: 'alarm', ruleId: 'r1', ruleName: 'CPU', metric: 'cpu_pct', targetKind: 'vm', endpointId: 'e1', vmid: 101, label: 'vm-101', from: 'ok', to: 'warn', value: 95, threshold: 90 });
    store.append({ t: NOW - 90_000, kind: 'node', endpointId: 'e1', node: 'pve1', online: false });
    const app = await buildApp('user', undefined, { e1: [task()] });
    const res = await app.inject({ method: 'GET', url: '/api/timeline' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as TimelineResponse;
    expect(body.total).toBe(3);
    // tri desc : alarm (-30 s) → task (-60 s) → node (-90 s)
    expect(body.events.map((e) => e.kind)).toEqual(['alarm', 'task', 'node']);
    expect(body.adminVisible).toBe(false);
    await app.close();
  });

  it('DRF-E1 (plan 52 — D8) : événements dérive CRITIQUES stockés + filtrables kinds=drift', async () => {
    store.append({ t: NOW - 30_000, kind: 'drift', endpointId: 'e1', vmid: 101, driftPath: 'storage[nfs1].content', driftEvent: 'appeared' });
    store.append({ t: NOW - 60_000, kind: 'drift', endpointId: 'e1', driftPath: 'dc.mailentry', driftEvent: 'resolved' });
    const app = await buildApp('user');
    const rAll = (await app.inject({ method: 'GET', url: '/api/timeline' })).json() as TimelineResponse;
    expect(rAll.total).toBe(2); // sans tâches : les 2 events dérive
    expect(rAll.events.every((e) => e.kind === 'drift')).toBe(true);
    const rDrift = (await app.inject({ method: 'GET', url: '/api/timeline?kinds=drift' })).json() as TimelineResponse;
    expect(rDrift.events).toHaveLength(2);
    // tri desc : appeared (-30 s) puis resolved (-60 s) — champs passés tels quels.
    expect(rDrift.events[0]).toMatchObject({ driftPath: 'storage[nfs1].content', driftEvent: 'appeared', vmid: 101 });
    expect(rDrift.events[1]).toMatchObject({ driftPath: 'dc.mailentry', driftEvent: 'resolved' });
    // kinds=task → les événements dérive sont EXCLUS.
    const rTask = (await app.inject({ method: 'GET', url: '/api/timeline?kinds=task' })).json() as TimelineResponse;
    expect(rTask.total).toBe(0);
    await app.close();
  });

  it('audit admin : visible admin uniquement (adminVisible + événements)', async () => {
    const entries = [{ t: new Date(NOW - 10_000).toISOString(), actor: { id: 'u1', username: 'jerome' }, action: 'user.create', target: 'test-user' }];
    const appAdmin = await buildApp('admin', undefined, {}, entries);
    const rAdmin = (await appAdmin.inject({ method: 'GET', url: '/api/timeline' })).json() as TimelineResponse;
    expect(rAdmin.adminVisible).toBe(true);
    expect(rAdmin.events.some((e) => e.kind === 'admin' && e.action === 'user.create' && e.actor === 'jerome')).toBe(true);
    await appAdmin.close();

    const appUser = await buildApp('user', undefined, {}, entries);
    const rUser = (await appUser.inject({ method: 'GET', url: '/api/timeline' })).json() as TimelineResponse;
    expect(rUser.adminVisible).toBe(false);
    expect(rUser.events.some((e) => e.kind === 'admin')).toBe(false);
    await appUser.close();
  });

  it('filtres : kinds, endpoint (exclut admin global), vmid, nœud partiel', async () => {
    store.append({ t: NOW - 30_000, kind: 'alarm', ruleId: 'r1', ruleName: 'CPU', metric: 'cpu_pct', targetKind: 'vm', endpointId: 'e1', vmid: 101, label: 'vm-101', from: 'ok', to: 'warn', value: 95, threshold: 90 });
    const entries = [{ t: new Date(NOW - 10_000).toISOString(), actor: { id: 'u1', username: 'x' }, action: 'module.toggle' }];
    const app = await buildApp('admin', undefined, { e1: [task(), task({ id: '202', node: 'pve2' })] }, entries);

    const rKinds = (await app.inject({ method: 'GET', url: '/api/timeline?kinds=alarm' })).json() as TimelineResponse;
    expect(rKinds.events.map((e) => e.kind)).toEqual(['alarm']);

    const rEp = (await app.inject({ method: 'GET', url: '/api/timeline?endpoint=e1' })).json() as TimelineResponse;
    expect(rEp.events.every((e) => e.kind !== 'admin')).toBe(true); // admin = global, exclu par filtre endpoint

    const rVmid = (await app.inject({ method: 'GET', url: '/api/timeline?vmid=202' })).json() as TimelineResponse;
    expect(rVmid.events).toHaveLength(1);
    expect(rVmid.events[0]!.vmid).toBe(202);

    const rNode = (await app.inject({ method: 'GET', url: '/api/timeline?node=PVE' })).json() as TimelineResponse;
    expect(rNode.total).toBe(2); // les 2 tâches pve1/pve2 (l'alarme n'a pas de node)
    await app.close();
  });

  it('fenêtre : défaut 24 h, clamp 30 j, bornes from/to', async () => {
    store.append({ t: NOW - 40 * 24 * 3_600_000, kind: 'node', endpointId: 'e1', node: 'pve1', online: false }); // 40 j → purgé (maxAge 30 j du store)
    const app = await buildApp('user', undefined, { e1: [task({ endtime: (NOW - 2 * 24 * 3_600_000) / 1000 })] });
    const rDefault = (await app.inject({ method: 'GET', url: '/api/timeline' })).json() as TimelineResponse;
    expect(rDefault.total).toBe(0); // tâche à J-2 hors fenêtre 24 h par défaut
    const r48 = (await app.inject({ method: 'GET', url: `/api/timeline?from=${NOW - 48 * 3_600_000}&to=${NOW}` })).json() as TimelineResponse;
    expect(r48.total).toBe(1);
    await app.close();
  });

  it('pagination : limit/offset + total avant pagination', async () => {
    const tasks = Array.from({ length: 5 }, (_, i) => task({ id: String(100 + i), endtime: (NOW - (i + 1) * 1000) / 1000 }));
    const app = await buildApp('user', undefined, { e1: tasks });
    const r = (await app.inject({ method: 'GET', url: '/api/timeline?limit=2&offset=2' })).json() as TimelineResponse;
    expect(r.total).toBe(5);
    expect(r.events).toHaveLength(2);
    expect(r.limit).toBe(2);
    expect(r.offset).toBe(2);
    await app.close();
  });

  it('corrélation nearby : événements proches comptés (±10 min)', async () => {
    // alarme à -30 s + tâche à -60 s → chacun a 1 proche ; tâche à -2 h → 0
    store.append({ t: NOW - 30_000, kind: 'alarm', ruleId: 'r1', ruleName: 'CPU', metric: 'cpu_pct', targetKind: 'vm', endpointId: 'e1', vmid: 101, label: 'vm-101', from: 'ok', to: 'warn', value: 95, threshold: 90 });
    const app = await buildApp('user', undefined, {
      e1: [task({ endtime: (NOW - 60_000) / 1000 }), task({ id: '999', endtime: (NOW - 2 * 3_600_000) / 1000 })],
    });
    const r = (await app.inject({ method: 'GET', url: '/api/timeline?from=' + (NOW - 3 * 3_600_000) })).json() as TimelineResponse;
    const byVm = new Map(r.events.map((e) => [e.t, e.nearby]));
    expect(byVm.get(NOW - 60_000)).toBe(1); // proche de l'alarme (-30 s)
    expect(byVm.get(NOW - 30_000)).toBe(1); // proche de la tâche (-60 s)
    expect(byVm.get(NOW - 2 * 3_600_000)).toBe(0); // isolé
    await app.close();
  });

  it('endpoint inconnu filtré → 0 événement (pas d\'exception)', async () => {
    const app = await buildApp('user');
    const res = await app.inject({ method: 'GET', url: '/api/timeline?endpoint=inexistant' });
    expect(res.statusCode).toBe(200);
    expect((res.json() as TimelineResponse).total).toBe(0);
    await app.close();
  });

  // --- S8.2 : champ optionnel `daily` (D6 — ajouts seulement) ----------------

  it('compteurs branchés → champ `daily` (compteurs du jour)', async () => {
    const stub = { today: () => ({ alarmFire: 2, alarmClear: 1, nodeUp: 0, nodeDown: 0 }) } as unknown as TimelineCountersStore;
    const app = await buildApp('user', { timelineCounters: stub });
    const r = (await app.inject({ method: 'GET', url: '/api/timeline' })).json() as TimelineResponse;
    expect(r.daily).toEqual({ alarmFire: 2, alarmClear: 1, nodeUp: 0, nodeDown: 0 });
    await app.close();
  });

  it('compteurs absents (mocks v1) → champ `daily` ABSENT (contrat v1 inchangé)', async () => {
    const app = await buildApp('user');
    const r = (await app.inject({ method: 'GET', url: '/api/timeline' })).json() as TimelineResponse;
    expect('daily' in r).toBe(false);
    await app.close();
  });
});
