import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { AppContext } from '../../core/poller.js';
import type { InfluxWriteStats } from '../../core/influx.js';
import { InfluxShardStore } from '../../core/influx-shards.js';
import { registerInfluxShardAdminRoutes } from './shard-routes.js';

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

/** B5 — stats d'écriture factices (getStats est in-memory : trivial à stubber). */
function stats(over: Partial<InfluxWriteStats> = {}): InfluxWriteStats {
  return {
    enabled: true,
    queueDepth: 0,
    enqueued: 100,
    flushed: 100,
    dropped: 0,
    failedBatches: 0,
    lastDropAt: null,
    lastErrorAt: null,
    ...over,
  };
}

interface RouterMock {
  reload: ReturnType<typeof vi.fn>;
  forEndpoint: ReturnType<typeof vi.fn>;
  /** 70 W2 — allWithIds + shardEndpointIds (route statut par instance). */
  allWithIds?: ReturnType<typeof vi.fn>;
  shardEndpointIds?: ReturnType<typeof vi.fn>;
}

function makeCtx(over: {
  endpoints?: Array<{ id: string; name: string }>;
  router?: RouterMock;
  store?: InfluxShardStore;
  clientUrl?: string;
  ping?: boolean;
} = {}): AppContext {
  const endpoints = over.endpoints ?? [
    { id: 'proxmox', name: 'Proxmox' },
    { id: 'cluster-b', name: 'Cluster B' },
  ];
  const globalClient = {
    url: 'https://global:8181',
    ping: async () => over.ping ?? true,
    listDatabases: async () => [{ name: 'raw', retention: '31d' }, { name: 'consolidated', retention: null }],
    getStats: () => stats(),
  };
  const router: RouterMock = over.router ?? {
    reload: vi.fn(),
    forEndpoint: vi.fn((id?: string) => ({ url: id === 'proxmox' ? 'https://a:8181' : 'https://global:8181', ping: async () => over.ping ?? true })),
    allWithIds: vi.fn(() => [
      { client: globalClient, endpointId: null },
      {
        client: { url: 'https://a:8181', ping: async () => over.ping ?? true, listDatabases: async () => [{ name: 'raw', retention: '31d' }], getStats: () => stats() },
        endpointId: 'proxmox',
      },
    ]),
    shardEndpointIds: vi.fn(() => ['proxmox']),
  };
  const ctx = {
    config: {} as AppContext['config'],
    endpoints,
    logger,
    influx: {} as AppContext['influx'],
    influxShards: router as never,
    influxShardStore: over.store,
  } as unknown as AppContext;
  return ctx;
}

async function boot(ctx: AppContext): Promise<FastifyInstance> {
  const app = Fastify();
  app.addHook('onRequest', async (req) => {
    req.authUser = { id: 'u1', username: 'u1', role: 'admin', groupIds: [] };
  });
  registerInfluxShardAdminRoutes(app, ctx);
  await app.ready();
  return app;
}

describe('admin /api/admin/influx-shards', () => {
  let dir: string;
  let store: InfluxShardStore;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'shard-routes-'));
    store = new InfluxShardStore(path.join(dir, 'influx-shards.json'), logger);
    store.init();
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('GET : liste vide (dormant) + endpoints valides', async () => {
    const ctx = makeCtx({ store });
    const app = await boot(ctx);
    const res = await app.inject({ method: 'GET', url: '/api/admin/influx-shards' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      shards: [],
      endpoints: [
        { id: 'proxmox', name: 'Proxmox' },
        { id: 'cluster-b', name: 'Cluster B' },
      ],
    });
    await app.close();
  });

  it('POST : upsert un shard → persisté + router rechargé', async () => {
    const ctx = makeCtx({ store });
    const app = await boot(ctx);
    const res = await app.inject({
      method: 'POST',
      url: '/api/admin/influx-shards',
      payload: { endpointId: 'proxmox', url: 'https://a:8181' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().shards).toEqual([{ endpointId: 'proxmox', url: 'https://a:8181' }]);
    expect(ctx.influxShards!.reload).toHaveBeenCalledWith([{ endpointId: 'proxmox', url: 'https://a:8181' }]);
    // persisté sur disque
    expect(store.getShards()).toEqual([{ endpointId: 'proxmox', url: 'https://a:8181' }]);
    await app.close();
  });

  it('POST : endpoint inconnu → 404', async () => {
    const ctx = makeCtx({ store });
    const app = await boot(ctx);
    const res = await app.inject({
      method: 'POST',
      url: '/api/admin/influx-shards',
      payload: { endpointId: 'inconnu', url: 'https://a:8181' },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('unknown-endpoint');
    await app.close();
  });

  it('POST : url invalide → 400', async () => {
    const ctx = makeCtx({ store });
    const app = await boot(ctx);
    const res = await app.inject({
      method: 'POST',
      url: '/api/admin/influx-shards',
      payload: { endpointId: 'proxmox', url: 'pas une url' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('bad-url');
    await app.close();
  });

  it('POST : slash final de l’URL normalisé', async () => {
    const ctx = makeCtx({ store });
    const app = await boot(ctx);
    const res = await app.inject({
      method: 'POST',
      url: '/api/admin/influx-shards',
      payload: { endpointId: 'proxmox', url: 'https://a:8181/' },
    });
    expect(res.json().shards).toEqual([{ endpointId: 'proxmox', url: 'https://a:8181' }]);
    await app.close();
  });

  it('DELETE /:endpointId : retire un shard + router rechargé', async () => {
    const ctx = makeCtx({ store });
    store.upsertShard({ endpointId: 'proxmox', url: 'https://a:8181' });
    store.upsertShard({ endpointId: 'cluster-b', url: 'https://b:8181' });
    const app = await boot(ctx);
    const res = await app.inject({ method: 'DELETE', url: '/api/admin/influx-shards/proxmox' });
    expect(res.statusCode).toBe(200);
    expect(res.json().shards).toEqual([{ endpointId: 'cluster-b', url: 'https://b:8181' }]);
    expect(ctx.influxShards!.reload).toHaveBeenCalledWith([{ endpointId: 'cluster-b', url: 'https://b:8181' }]);
    await app.close();
  });

  it('DELETE (tout) : vide la liste + router rechargé []', async () => {
    const ctx = makeCtx({ store });
    store.upsertShard({ endpointId: 'proxmox', url: 'https://a:8181' });
    const app = await boot(ctx);
    const res = await app.inject({ method: 'DELETE', url: '/api/admin/influx-shards' });
    expect(res.statusCode).toBe(200);
    expect(res.json().shards).toEqual([]);
    expect(ctx.influxShards!.reload).toHaveBeenCalledWith([]);
    await app.close();
  });

  it('POST /:endpointId/test : ping du shard configuré', async () => {
    const ctx = makeCtx({ store, ping: true });
    store.upsertShard({ endpointId: 'proxmox', url: 'https://a:8181' });
    const app = await boot(ctx);
    const res = await app.inject({ method: 'POST', url: '/api/admin/influx-shards/proxmox/test' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ endpointId: 'proxmox', url: 'https://a:8181', ping: true });
    await app.close();
  });

  it('POST /:endpointId/test : shard non configuré → 404 (pas de ping global trompeur)', async () => {
    const ctx = makeCtx({ store });
    const app = await boot(ctx);
    const res = await app.inject({ method: 'POST', url: '/api/admin/influx-shards/proxmox/test' });
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('no-shard');
    await app.close();
  });
});

describe('70 W2 — GET /api/admin/influx-shards/status (G4 D2)', () => {
  it('état par instance : globale + shards (ping + bases) ; échec isolé → ok:false', async () => {
    const failing = {
      client: { url: 'https://bad:8181', ping: async () => { throw new Error('connexion refusée'); }, listDatabases: async () => [], getStats: () => stats() },
      endpointId: 'cluster-b',
    };
    const ctx = makeCtx({
      router: {
        reload: vi.fn(),
        forEndpoint: vi.fn(),
        allWithIds: vi.fn(() => [
          { client: { url: 'https://global:8181', ping: async () => true, listDatabases: async () => [{ name: 'raw', retention: '31d' }], getStats: () => stats() }, endpointId: null },
          failing,
        ]),
        shardEndpointIds: vi.fn(() => ['cluster-b']),
      },
    });
    const app = await boot(ctx);
    const res = await app.inject({ method: 'GET', url: '/api/admin/influx-shards/status' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { instances: Array<{ endpointId: string | null; ok: boolean; error?: string; databases: Array<{ name: string }> }> };
    expect(body.instances).toHaveLength(2);
    expect(body.instances[0]).toMatchObject({ endpointId: null, ok: true });
    expect(body.instances[0].databases.map((d) => d.name)).toEqual(['raw']);
    expect(body.instances[1]).toMatchObject({ endpointId: 'cluster-b', ok: false });
    expect(body.instances[1].error).toContain('connexion refusée');
    await app.close();
  });
});

describe('B5 — stats d’écriture + capacité disque hôte (fan-out Instances)', () => {
  let dir: string;
  let store: InfluxShardStore;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'shard-routes-b5-'));
    store = new InfluxShardStore(path.join(dir, 'influx-shards.json'), logger);
    store.init();
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** Client factice complet (ping + bases + stats + querySql disque optionnel). */
  function fakeClient(url: string, over: { pingOk?: boolean; statsOver?: Partial<InfluxWriteStats>; diskRows?: Array<Record<string, unknown>>; diskFails?: boolean } = {}) {
    return {
      url,
      rawDb: 'raw',
      ping: async () => {
        if (over.pingOk === false) throw new Error('connexion refusée');
        return true;
      },
      listDatabases: async () => [{ name: 'raw', retention: '31d' }],
      getStats: () => stats(over.statsOver),
      querySql: async () => {
        if (over.diskFails) throw new Error('InfluxDB query_sql raw → HTTP 404: table disk absente');
        return (over.diskRows ?? []) as never;
      },
    };
  }

  function statusRouter(clients: Array<{ client: ReturnType<typeof fakeClient>; endpointId: string | null }>) {
    return {
      reload: vi.fn(),
      forEndpoint: vi.fn(),
      all: () => clients.map((c) => c.client),
      allWithIds: vi.fn(() => clients),
      shardEndpointIds: vi.fn(() => clients.filter((c) => c.endpointId !== null).map((c) => c.endpointId as string)),
    } as never;
  }

  it('stats d’écriture par instance (queueDepth + compteurs) — même instance injoignable', async () => {
    const global = fakeClient('https://global:8181', { statsOver: { queueDepth: 5, enqueued: 10, flushed: 5 } });
    const bad = fakeClient('https://bad:8181', { pingOk: false, statsOver: { queueDepth: 42, dropped: 3, failedBatches: 2 } });
    const ctx = makeCtx({ router: statusRouter([
      { client: global, endpointId: null },
      { client: bad, endpointId: 'cluster-b' },
    ]) });
    const app = await boot(ctx);
    const res = await app.inject({ method: 'GET', url: '/api/admin/influx-shards/status' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { instances: Array<{ ok: boolean; stats: InfluxWriteStats; hostDisk: unknown }> };
    expect(body.instances[0].stats).toMatchObject({ queueDepth: 5, enqueued: 10, flushed: 5 });
    // Instance KO : ping en échec MAIS stats locales exposées (mémoire du client).
    expect(body.instances[1].ok).toBe(false);
    expect(body.instances[1].stats).toMatchObject({ queueDepth: 42, dropped: 3, failedBatches: 2 });
    await app.close();
  });

  it('hostDisk : match exact (hostname = nœud) + premier label (pve2.lab → pve2)', async () => {
    const diskRows = [
      { node: 'pve1', total: 100, used: 40, free: 60 },
      { node: 'pve2', total: 200, used: 50, free: 150 },
    ];
    const global = fakeClient('https://global:8181', { diskRows });
    const s1 = fakeClient('https://pve1:8181', { diskRows });
    const s2 = fakeClient('https://pve2.lab:8181', { diskRows });
    const s3 = fakeClient('https://inconnu:8181', { diskRows });
    const ctx = makeCtx({ router: statusRouter([
      { client: global, endpointId: null },
      { client: s1, endpointId: 'ep-1' },
      { client: s2, endpointId: 'ep-2' },
      { client: s3, endpointId: 'ep-3' },
    ]) });
    const app = await boot(ctx);
    const res = await app.inject({ method: 'GET', url: '/api/admin/influx-shards/status' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { instances: Array<{ hostDisk: { node: string; usedBytes: number; totalBytes: number } | null }> };
    expect(body.instances[0].hostDisk).toBeNull(); // « global » ne matche aucun nœud
    expect(body.instances[1].hostDisk).toMatchObject({ node: 'pve1', usedBytes: 40, totalBytes: 100 });
    expect(body.instances[2].hostDisk).toMatchObject({ node: 'pve2', usedBytes: 50, totalBytes: 200 });
    expect(body.instances[3].hostDisk).toBeNull();
    await app.close();
  });

  it('hostDisk : ambigu (2 nœuds matchent — exact ET premier label) → null (« — »)', async () => {
    const diskRows = [
      { node: 'pve1', total: 100, used: 40, free: 60 },
      { node: 'pve1.lab', total: 200, used: 50, free: 150 },
    ];
    const global = fakeClient('https://global:8181', { diskRows });
    const amb = fakeClient('https://pve1.lab:8181', { diskRows }); // « pve1 » (1er label) ET « pve1.lab » (exact)
    const ctx = makeCtx({ router: statusRouter([
      { client: global, endpointId: null },
      { client: amb, endpointId: 'ep-1' },
    ]) });
    const app = await boot(ctx);
    const res = await app.inject({ method: 'GET', url: '/api/admin/influx-shards/status' });
    const body = res.json() as { instances: Array<{ hostDisk: unknown }> };
    expect(body.instances[1].hostDisk).toBeNull();
    await app.close();
  });

  it('hostDisk : hostLabel explicite du shard → priorité sur l’URL ; inconnu → null', async () => {
    const diskRows = [{ node: 'pve2', total: 200, used: 50, free: 150 }];
    const global = fakeClient('https://global:8181', { diskRows });
    const labelled = fakeClient('https://inconnu:8181', { diskRows }); // URL ne matche rien
    const ghost = fakeClient('https://fantome:8181', { diskRows });
    store.upsertShard({ endpointId: 'ep-1', url: 'https://inconnu:8181', hostLabel: 'pve2' });
    store.upsertShard({ endpointId: 'ep-2', url: 'https://fantome:8181', hostLabel: 'noeud-inexistant' });
    const ctx = makeCtx({ router: statusRouter([
      { client: global, endpointId: null },
      { client: labelled, endpointId: 'ep-1' },
      { client: ghost, endpointId: 'ep-2' },
    ]), store });
    const app = await boot(ctx);
    const res = await app.inject({ method: 'GET', url: '/api/admin/influx-shards/status' });
    const body = res.json() as { instances: Array<{ hostDisk: { node: string } | null }> };
    expect(body.instances[1].hostDisk).toMatchObject({ node: 'pve2' }); // hostLabel prime
    expect(body.instances[2].hostDisk).toBeNull(); // hostLabel inconnu → « — » (pas de repli URL)
    await app.close();
  });

  it('hostDisk : table disk absente (query en échec) → null partout, route 200', async () => {
    const global = fakeClient('https://global:8181', { diskFails: true });
    const s1 = fakeClient('https://pve1:8181', { diskFails: true });
    const ctx = makeCtx({ router: statusRouter([
      { client: global, endpointId: null },
      { client: s1, endpointId: 'ep-1' },
    ]) });
    const app = await boot(ctx);
    const res = await app.inject({ method: 'GET', url: '/api/admin/influx-shards/status' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { instances: Array<{ ok: boolean; hostDisk: unknown }> };
    expect(body.instances.every((i) => i.ok)).toBe(true);
    expect(body.instances.every((i) => i.hostDisk === null)).toBe(true);
    await app.close();
  });

  it('POST : hostLabel accepté (trim) + rejeté si non-chaîne', async () => {
    const ctx = makeCtx({ store });
    const app = await boot(ctx);
    const ok = await app.inject({ method: 'POST', url: '/api/admin/influx-shards', payload: { endpointId: 'proxmox', url: 'https://a:8181', hostLabel: '  pve1.lab  ' } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().shards).toEqual([{ endpointId: 'proxmox', url: 'https://a:8181', hostLabel: 'pve1.lab' }]);
    const ko = await app.inject({ method: 'POST', url: '/api/admin/influx-shards', payload: { endpointId: 'cluster-b', url: 'https://b:8181', hostLabel: 42 } });
    expect(ko.statusCode).toBe(400);
    expect(ko.json().code).toBe('bad-hostLabel');
    await app.close();
  });
});
