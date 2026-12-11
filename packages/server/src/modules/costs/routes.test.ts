import { describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { DEFAULT_CHARGEBACK_RATES } from '@prox4u/shared';
import type { AppContext, Poller } from '../../core/poller.js';
import { ChargebackConfigStore } from '../../core/chargeback-config.js';
import { registerCosts } from './routes.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

function makeStore(): { store: ChargebackConfigStore; dir: string } {
  const dir = mkdtempSync(path.join(tmpdir(), 'costs-routes-'));
  return { store: new ChargebackConfigStore(path.join(dir, 'chargeback.json'), logger), dir };
}

function mockPoller(): Poller {
  return {
    getMulti: () => ({
      endpoints: [
        {
          id: 'e1',
          name: 'E1',
          snapshot: {
            vms: [
              { vmid: 101, name: 'srv', node: 'pve1', cpuAllocCores: 4, maxmemBytes: 8 * 1024 ** 3, memBytes: 4 * 1024 ** 3 },
            ],
            nodes: [{ node: 'pve1', memTotalBytes: 64 * 1024 ** 3 }],
          },
        },
      ],
    }),
  } as unknown as Poller;
}

function makeCtx(auditAppend: ReturnType<typeof vi.fn>): AppContext {
  return {
    config: { mock: true } as AppContext['config'], // mock → fetch* retourne [] (pas d'Influx en test)
    endpoints: [{ id: 'e1', name: 'E1' }, { id: 'e2', name: 'E2' }],
    logger,
    influx: { enabled: false } as AppContext['influx'],
    auth: {
      store: {} as AppContext['auth']['store'],
      sessions: {} as AppContext['auth']['sessions'],
      provider: {} as AppContext['auth']['provider'],
      audit: { append: auditAppend } as unknown as AppContext['auth']['audit'],
    },
    hub: {} as AppContext['hub'],
  } as unknown as AppContext;
}

async function buildApp(role: 'admin' | 'user' | undefined) {
  const auditAppend = vi.fn();
  const app = Fastify();
  app.addHook('preHandler', (req, _reply, done) => {
    if (role) (req as { authUser?: unknown }).authUser = { id: 'u1', username: role, role, groupIds: [] };
    done();
  });
  const { store, dir } = makeStore();
  registerCosts(app, makeCtx(auditAppend), mockPoller(), store);
  await app.ready();
  return { app, auditAppend, store, dir };
}

describe('GET /api/costs', () => {
  it('?endpoint=e1 → ventilation + verdicts + énergie (Influx mock → lignes vides)', async () => {
    const { app, dir } = await buildApp('user');
    const res = await app.inject({ method: 'GET', url: '/api/costs?endpoint=e1&range=30d' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { endpointId: string; range: string; vms: Array<{ vmid: string; lowData: boolean; verdict: { kind: string } }>; nodes: unknown[]; totals: { eur: number } };
    expect(body.endpointId).toBe('e1');
    expect(body.range).toBe('30d');
    expect(body.vms).toHaveLength(1);
    expect(body.vms[0]).toMatchObject({ vmid: '101', lowData: true, verdict: { kind: 'unknown' } });
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });

  it('range invalide → clamp 30 d ; sans endpoint → résumé par endpoint', async () => {
    const { app, dir } = await buildApp('user');
    const a = await app.inject({ method: 'GET', url: '/api/costs?endpoint=e1&range=bad' });
    expect((a.json() as { range: string }).range).toBe('30d');
    const b = await app.inject({ method: 'GET', url: '/api/costs' });
    const body = b.json() as { range: string; endpoints: Array<{ endpointId: string; eur: number | null }> };
    expect(body.endpoints).toHaveLength(2);
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });

  it('poller en échec → 503', async () => {
    const app = Fastify();
    const auditAppend = vi.fn();
    const ctx = makeCtx(auditAppend);
    const { store, dir } = makeStore();
    registerCosts(app, ctx, { getMulti: () => { throw new Error('boom'); } } as unknown as Poller, store);
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/api/costs?endpoint=e1' });
    expect(res.statusCode).toBe(503);
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });
});

describe('GET /api/costs/export', () => {
  it('CSV avec en-tête + ligne VM, Content-Disposition', async () => {
    const { app, dir } = await buildApp('user');
    const res = await app.inject({ method: 'GET', url: '/api/costs/export?endpoint=e1&range=7d' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.headers['content-disposition']).toContain('costs-e1-7d.csv');
    const lines = res.body.split('\n').filter(Boolean);
    expect(lines[0]).toContain('vmid');
    expect(lines[1]).toContain('101');
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });
});

describe('GET/PUT /api/admin/chargeback', () => {
  it('non admin → 403 (GET et PUT)', async () => {
    const { app, dir } = await buildApp('user');
    const g = await app.inject({ method: 'GET', url: '/api/admin/chargeback' });
    expect(g.statusCode).toBe(403);
    const p = await app.inject({ method: 'PUT', url: '/api/admin/chargeback', payload: { default: { pue: 2 } } });
    expect(p.statusCode).toBe(403);
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });

  it('GET admin → shape éditée + défauts + rateKeys', async () => {
    const { app, dir } = await buildApp('admin');
    const res = await app.inject({ method: 'GET', url: '/api/admin/chargeback' });
    const body = res.json() as { file: unknown; defaults: typeof DEFAULT_CHARGEBACK_RATES; rateKeys: string[] };
    expect(body.defaults).toEqual(DEFAULT_CHARGEBACK_RATES);
    expect(body.rateKeys).toContain('cpuCoreHourEur');
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });

  it('PUT admin → ok + audit HMAC chargeback.update + taux effectifs mis à jour', async () => {
    const { app, store, auditAppend, dir } = await buildApp('admin');
    const res = await app.inject({
      method: 'PUT',
      url: '/api/admin/chargeback',
      payload: { default: { pue: 2 }, endpoints: { e1: { cpuCoreHourEur: 0.01 } } },
    });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { ok: boolean }).ok).toBe(true);
    expect(store.ratesFor('e1').pue).toBe(2);
    expect(store.ratesFor('e1').cpuCoreHourEur).toBe(0.01);
    expect(auditAppend).toHaveBeenCalledWith({ id: 'u1', username: 'admin' }, 'chargeback.update', 'chargeback.json');
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });

  it('PUT taux invalides → 400 ; endpoint inconnu → 400', async () => {
    const { app, auditAppend, dir } = await buildApp('admin');
    const bad = await app.inject({ method: 'PUT', url: '/api/admin/chargeback', payload: { default: { pue: -1 } } });
    expect(bad.statusCode).toBe(400);
    const unknownKey = await app.inject({ method: 'PUT', url: '/api/admin/chargeback', payload: { default: { inconnu: 1 } } });
    expect(unknownKey.statusCode).toBe(400);
    const ep = await app.inject({ method: 'PUT', url: '/api/admin/chargeback', payload: { endpoints: { 'ep-inconnu': { pue: 2 } } } });
    expect(ep.statusCode).toBe(400);
    expect((ep.json() as { error: string }).error).toBe('unknown-endpoint');
    expect(auditAppend).not.toHaveBeenCalled();
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });
});