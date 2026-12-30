import { rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AppContext, EndpointRuntime } from '../../core/poller.js';
import { registerCephRoutes } from './routes.js';

const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, child: () => logger } as never;

/** EndpointRuntime minimal : id + sites/nodes (utilisés par le filtre node SQL). */
const epRuntime = (id: string, nodes: string[] = ['n1']): EndpointRuntime =>
  ({ id, name: id, url: 'https://x', sites: [{ id: 'site1', nodes }] } as unknown as EndpointRuntime);

function makeCtx(dir: string, querySql: (sql: string) => unknown[], sqlLog?: string[]): AppContext {
  return {
    config: { authFile: path.join(dir, 'auth.json'), defaultEndpointId: 'ep1' } as AppContext['config'],
    endpoints: [epRuntime('ep1')],
    logger,
    influx: {
      enabled: true,
      rawDb: 'raw',
      querySql: async (_db: string, sql: string) => {
        sqlLog?.push(sql);
        return querySql(sql);
      },
    } as unknown as AppContext['influx'],
    auth: {} as AppContext['auth'],
    userConfig: {} as AppContext['userConfig'],
    hub: {} as AppContext['hub'],
  };
}

const HEALTH_ROW = { t: '2026-12-31T00:00:00Z', usage: 1.8, osd_total: 2, pg_total: 33 };
const POOL_ROW = { t: '2026-12-31T00:00:00Z', pool: 'lab-rbd', used_pct: 4.2 };

describe('GET /api/ceph-history (point C — issue #8)', () => {
  let dir: string;
  let app: FastifyInstance;
  let sqlLog: string[];

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'ceph-history-'));
    sqlLog = [];
  });
  afterEach(async () => {
    await app?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('défaut : contrat SQL (date_bin 3 h, 7 jours) + séries health et pools', async () => {
    app = Fastify();
    registerCephRoutes(
      app,
      makeCtx(
        dir,
        (sql) => (sql.includes('FROM ceph_health') ? [HEALTH_ROW] : sql.includes('FROM ceph_pool') ? [POOL_ROW] : []),
        sqlLog,
      ),
    );
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/api/ceph-history?endpoint=ep1' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      days: number;
      binMs: number;
      health: Array<{ t: number; usagePct: number | null }>;
      pools: Array<{ pool: string; points: unknown[] }>;
    };
    expect(body.days).toBe(7);
    expect(body.binMs).toBe(10_800_000);
    expect(body.health).toEqual([
      { t: Math.floor(Date.parse('2026-12-31T00:00:00Z') / 1000), usagePct: 1.8, osdTotal: 2, pgTotal: 33 },
    ]);
    expect(body.pools.map((p) => p.pool)).toEqual(['lab-rbd']);
    const sql = sqlLog.find((s) => s.includes('FROM ceph_health'))!;
    expect(sql).toContain("INTERVAL '3 hours'");
    expect(sql).toContain("time >= now() - INTERVAL '7 days'");
    expect(sql).toContain("node IN ('n1')");
    expect(sqlLog.find((s) => s.includes('FROM ceph_pool'))!).toContain("node IN ('n1')");
  });

  it('endpoint inconnu → 404', async () => {
    app = Fastify();
    registerCephRoutes(app, makeCtx(dir, () => []));
    await app.ready();
    expect((await app.inject({ method: 'GET', url: '/api/ceph-history?endpoint=nope' })).statusCode).toBe(404);
  });

  it('bornage days : 1 → bin 1 h ; 30 → bin 1 j ; 999 → clampé à 30', async () => {
    app = Fastify();
    registerCephRoutes(app, makeCtx(dir, () => []));
    await app.ready();
    expect((await app.inject({ method: 'GET', url: '/api/ceph-history?days=1' })).json()).toMatchObject({ days: 1, binMs: 3_600_000 });
    expect((await app.inject({ method: 'GET', url: '/api/ceph-history?days=30' })).json()).toMatchObject({ days: 30, binMs: 86_400_000 });
    expect((await app.inject({ method: 'GET', url: '/api/ceph-history?days=999' })).json()).toMatchObject({ days: 30 });
  });

  it('tables absentes (querySql lève) → séries vides, jamais de 500', async () => {
    app = Fastify();
    registerCephRoutes(
      app,
      makeCtx(dir, () => {
        throw new Error('table not found');
      }),
    );
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/api/ceph-history?days=7' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ days: 7, health: [], pools: [] });
  });

  it('valeurs non numériques → null (jamais de faux chiffre)', async () => {
    app = Fastify();
    registerCephRoutes(
      app,
      makeCtx(dir, (sql) =>
        sql.includes('FROM ceph_health') ? [{ t: null, usage: '', osd_total: 'x', pg_total: null }] : [],
      ),
    );
    await app.ready();
    const body = (await app.inject({ method: 'GET', url: '/api/ceph-history' })).json() as {
      health: Array<{ usagePct: number | null; osdTotal: number | null }>;
    };
    expect(body.health).toEqual([{ t: 0, usagePct: null, osdTotal: null, pgTotal: null }]);
  });
});