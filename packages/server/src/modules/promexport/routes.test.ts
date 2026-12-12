import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { DEFAULT_OVERCOMMIT_CONFIG } from '@prox4u/shared';
import type { AppContext, Poller } from '../../core/poller.js';
import { registerPromExportRoutes, safeEqual } from './routes.js';
import { PromExportStore } from './store.js';

/**
 * Tests des routes export Prometheus (H1 #69) : scrape (404 désactivé/sans
 * clé/mauvaise clé, 200 payload OpenMetrics, 503 snapshot pas prêt) + admin
 * (vue sanitisée, clé une fois, audit HMAC, 400 payload vide).
 */

function fakePoller(multi: unknown): Poller {
  return { getMulti: () => multi } as unknown as Poller;
}

function multiFixture() {
  return {
    generatedAt: Date.now(),
    mock: false,
    defaultEndpointId: 'e1',
    globalPra: null,
    influx: null,
    endpoints: [
      {
        id: 'e1',
        name: 'E1',
        ok: true,
        apiLatencyMs: 42,
        snapshot: {
          health: { score: 82, label: 'nominal', penalties: [] },
          audit: { score: 71 },
          cluster: { quorumState: 'ok' },
          nodes: [{ node: 'n1', online: true, cpuPct: 10, ramPct: 20, diskPct: 30 }],
          vms: [{ vmid: 101, name: 'vm-a', status: 'running' }],
          kpis: {
            nodes: { online: 1, total: 1 },
            cpuTotalCores: 8,
            cpuUsedCores: 2,
            cpuPct: 25,
            cpuAllocatedCores: 4,
            ramUsedBytes: 8 * 1024 ** 3,
            ramTotalBytes: 32 * 1024 ** 3,
            ramPct: 25,
            ramAllocatedBytes: 16 * 1024 ** 3,
            diskAllocatedBytes: 0,
            diskThinTotalBytes: 0,
            diskThinAllocatedBytes: 0,
          },
        },
      },
    ],
  };
}

describe('routes prom-export (H1 #69)', () => {
  let dir: string;
  let app: FastifyInstance;
  let store: PromExportStore;
  let appended: Array<{ action: string; target?: string }>;
  let multi: unknown;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'promexport-routes-'));
    appended = [];
    multi = multiFixture();
    store = new PromExportStore(path.join(dir, 'prom-export.json'), { warn: () => {} } as never);
    store.init();
    const ctx = {
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      config: { overcommit: DEFAULT_OVERCOMMIT_CONFIG },
      auth: {
        store: { userById: () => ({ username: 'test-admin' }) },
        audit: { append: (_actor: unknown, action: string, target?: string) => appended.push({ action, target }) },
      },
    } as unknown as AppContext;
    app = Fastify();
    app.addHook('preHandler', (req, _reply, done) => {
      (req as unknown as { authUser?: unknown }).authUser = { id: 'u1', username: 'test-admin', role: 'admin', groupIds: [] };
      done();
    });
    registerPromExportRoutes(app, ctx, fakePoller(multi), store);
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('safeEqual : longueurs différentes → false, égalité → true', () => {
    expect(safeEqual('abc', 'ab')).toBe(false);
    expect(safeEqual('abc', 'abc')).toBe(true);
  });

  it('GET /metrics désactivé → 404 (ne fuite pas l\'existence)', async () => {
    const res = await app.inject({ method: 'GET', url: '/metrics' });
    expect(res.statusCode).toBe(404);
  });

  it('activé SANS clé → 404 ; clé posée mais mauvais Bearer → 404', async () => {
    store.update({ enabled: true });
    let res = await app.inject({ method: 'GET', url: '/metrics' });
    expect(res.statusCode).toBe(404);
    store.update({ regenerateKey: true });
    res = await app.inject({ method: 'GET', url: '/metrics', headers: { authorization: 'Bearer wrong' } });
    expect(res.statusCode).toBe(404);
    res = await app.inject({ method: 'GET', url: '/metrics', headers: { authorization: 'wrong' } }); // pas de préfixe Bearer
    expect(res.statusCode).toBe(404);
  });

  it('GET /metrics avec bon Bearer → 200 OpenMetrics + payload des KPIs', async () => {
    const key = store.update({ enabled: true, regenerateKey: true })!;
    const res = await app.inject({ method: 'GET', url: '/metrics', headers: { authorization: `Bearer ${key}` } });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('application/openmetrics-text');
    expect(res.body).toContain('# TYPE prox4u_endpoint_up gauge');
    expect(res.body).toContain('prox4u_endpoint_up{endpoint="e1"} 1');
    expect(res.body).toContain('prox4u_node_cpu_pct{endpoint="e1",node="n1"} 10');
    expect(res.body).toContain('prox4u_vm_up{endpoint="e1",vmid="101",name="vm-a"} 1');
    expect(res.body).toContain('prox4u_endpoint_api_latency_ms{endpoint="e1"} 42');
  });

  it('GET /metrics snapshot pas prêt (poller null) → 503', async () => {
    const key = store.update({ enabled: true, regenerateKey: true })!;
    multi = null;
    // ré-enregistre avec le poller null
    await app.close();
    app = Fastify();
    const ctx = {
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      config: { overcommit: DEFAULT_OVERCOMMIT_CONFIG },
      auth: { store: { userById: () => ({ username: 'u' }) }, audit: { append: () => {} } },
    } as unknown as AppContext;
    registerPromExportRoutes(app, ctx, fakePoller(null), store);
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/metrics', headers: { authorization: `Bearer ${key}` } });
    expect(res.statusCode).toBe(503);
  });

  it('admin GET → vue sanitisée ; PUT regenerateKey → clé UNE fois + masquée ensuite ; audit tracé', async () => {
    let res = await app.inject({ method: 'GET', url: '/api/admin/prom-export' });
    expect(res.json()).toEqual({ enabled: false, keySet: false, keyMasked: null });

    res = await app.inject({ method: 'PUT', url: '/api/admin/prom-export', payload: { enabled: true, regenerateKey: true } });
    expect(res.statusCode).toBe(200);
    const first = res.json();
    expect(first.key).toMatch(/^[0-9a-f]{32}$/);
    expect(first.enabled).toBe(true);
    expect(first.keySet).toBe(true);

    res = await app.inject({ method: 'GET', url: '/api/admin/prom-export' });
    const view = res.json();
    expect(view.keySet).toBe(true);
    expect(view.keyMasked).toBe(`••••${first.key.slice(-4)}`);
    expect(view.key).toBeUndefined(); // jamais de clair à la relecture

    expect(appended.some((a) => a.action === 'promexport.update')).toBe(true);
  });

  it('admin PUT vide → 400 ; PUT enabled seul sans régénération → pas de clé en réponse', async () => {
    const res = await app.inject({ method: 'PUT', url: '/api/admin/prom-export', payload: {} });
    expect(res.statusCode).toBe(400);
    const res2 = await app.inject({ method: 'PUT', url: '/api/admin/prom-export', payload: { enabled: true } });
    expect(res2.statusCode).toBe(200);
    expect(res2.json().key).toBeUndefined();
    expect(res2.json().keySet).toBe(false); // activé sans clé → /metrics 404 jusqu'à régénération
  });

  it('store : la clé survit à un rechargement depuis le disque', () => {
    const key = store.update({ enabled: true, regenerateKey: true })!;
    const store2 = new PromExportStore(path.join(dir, 'prom-export.json'), { warn: () => {} } as never);
    store2.init();
    expect(store2.get().key).toBe(key);
    expect(store2.get().enabled).toBe(true);
  });
});