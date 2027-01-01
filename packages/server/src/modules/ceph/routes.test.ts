import { rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

  it('GET /api/ceph refuse les nœuds partagés sans lire les tables legacy', async () => {
    const ctx = makeCtx(dir, () => [{ node: 'n1', status: 'HEALTH_OK', osd_total: 2, osd_in: 2, osd_out: 0, pg_total: 32, time: HEALTH_ROW.t }], sqlLog);
    ctx.endpoints.push(epRuntime('ep2', ['n1']));
    app = Fastify();
    registerCephRoutes(app, ctx);
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/api/ceph?endpoint=ep1' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { health: unknown; errors?: string[] };
    expect(body.health).toBeNull();
    expect(body.errors?.join(' ')).toContain('lecture refusée');
    expect(sqlLog).toEqual([]);
  });

  it('GET /api/ceph-history refuse les nœuds partagés sans lire les tables legacy', async () => {
    const ctx = makeCtx(dir, (sql) => sql.includes('FROM ceph_health') ? [HEALTH_ROW] : [POOL_ROW], sqlLog);
    ctx.endpoints.push(epRuntime('ep2', ['n1']));
    app = Fastify();
    registerCephRoutes(app, ctx);
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/api/ceph-history?endpoint=ep1' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ health: [], pools: [] });
    expect(sqlLog).toEqual([]);
  });

  it('valeurs non numériques → null (jamais de faux chiffre)', async () => {
    app = Fastify();
    registerCephRoutes(
      app,
      makeCtx(dir, (sql) =>
        sql.includes('FROM ceph_health') ? [{ t: null, usage: ' ', osd_total: '', pg_total: null }] : [],
      ),
    );
    await app.ready();
    const body = (await app.inject({ method: 'GET', url: '/api/ceph-history' })).json() as {
      health: Array<{ usagePct: number | null; osdTotal: number | null }>;
    };
    expect(body.health).toEqual([{ t: 0, usagePct: null, osdTotal: null, pgTotal: null }]);
  });
});

describe('Ceph v2 routes', () => {
  let dir: string;
  let app: FastifyInstance;
  let sqlLog: string[];

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-12-31T00:00:00Z'), toFake: ['Date'] });
    dir = mkdtempSync(path.join(tmpdir(), 'ceph-v2-'));
    sqlLog = [];
  });
  afterEach(async () => {
    await app?.close();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  it('GET /api/ceph/v2 expose les clusters et ne lit pas les tables legacy', async () => {
    app = Fastify();
    registerCephRoutes(
      app,
      makeCtx(
        dir,
        (sql) => {
          if (sql.includes('FROM ceph_health_v2')) {
            return [{ cluster_id: 'fsid-a', collector_node: 'n1', status: 'HEALTH_OK', osd_total: 1, osd_in: 1, osd_out: 0, pg_total: 32, usage_pct: 10, time: '2026-12-31T00:00:00Z' }];
          }
          if (sql.includes('FROM ceph_osd_v2')) {
            return [{ cluster_id: 'fsid-a', collector_node: 'n1', osd_host_name: 'node-a', osd: 0, state: 'in', up: 1, time: '2026-12-31T00:00:00Z' }];
          }
          return [];
        },
        sqlLog,
      ),
    );
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/api/ceph/v2?endpoint=ep1' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      mode: string;
      ambiguous: boolean;
      clusters: Array<{ clusterId: string; health: { status: string } | null; osds: unknown[] }>;
    };
    expect(body.mode).toBe('v2');
    expect(body.ambiguous).toBe(false);
    expect(body.clusters[0].clusterId).toBe('fsid-a');
    expect(body.clusters[0].health?.status).toBe('HEALTH_OK');
    expect(body.clusters[0].osds).toHaveLength(1);
    expect(sqlLog.some((sql) => sql.includes('FROM ceph_health_v2'))).toBe(true);
    expect(sqlLog.some((sql) => /FROM ceph_health\s/.test(sql))).toBe(false);
  });

  it('GET /api/ceph-history/v2 filtre le FSID et groupe par cluster', async () => {
    app = Fastify();
    registerCephRoutes(
      app,
      makeCtx(
        dir,
        (sql) => {
          if (sql.includes('FROM ceph_health_v2')) {
            return [{ t: '2026-12-31T00:00:00Z', cluster_id: 'fsid-a', usage: 1.8, osd_total: 2, pg_total: 33 }];
          }
          if (sql.includes('FROM ceph_pool_v2')) {
            return [{ t: '2026-12-31T00:00:00Z', cluster_id: 'fsid-a', pool: 'lab-rbd', used_pct: 4.2 }];
          }
          return [];
        },
        sqlLog,
      ),
    );
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/api/ceph-history/v2?endpoint=ep1&days=7&cluster=fsid-a' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      clusterId: string;
      health: Array<{ usagePct: number; osdTotal: number }>;
      pools: Array<{ pool: string }>;
    };
    expect(body.clusterId).toBe('fsid-a');
    expect(body.health[0]).toMatchObject({ usagePct: 1.8, osdTotal: 2 });
    expect(body.pools.map((p) => p.pool)).toEqual(['lab-rbd']);
    const healthSql = sqlLog.find((sql) => sql.includes('FROM ceph_health_v2'))!;
    expect(healthSql).toContain("cluster_id = 'fsid-a'");
    expect(healthSql).toContain('GROUP BY t, cluster_id');
    expect(sqlLog.some((sql) => /FROM ceph_health\s/.test(sql))).toBe(false);
  });

  it('historique v2 sans cluster conserve deux FSID séparés', async () => {
    app = Fastify();
    registerCephRoutes(
      app,
      makeCtx(dir, (sql) => {
        if (sql.includes('FROM ceph_health_v2')) {
          return [
            { t: '2026-12-31T00:00:00Z', cluster_id: 'fsid-a', usage: 10, osd_total: 1, pg_total: 32 },
            { t: '2026-12-31T00:00:00Z', cluster_id: 'fsid-b', usage: 90, osd_total: 2, pg_total: 64 },
          ];
        }
        if (sql.includes('FROM ceph_pool_v2')) {
          return [
            { t: '2026-12-31T00:00:00Z', cluster_id: 'fsid-a', pool: 'lab-rbd', used_pct: 10 },
            { t: '2026-12-31T00:00:00Z', cluster_id: 'fsid-b', pool: 'lab-rbd', used_pct: 90 },
          ];
        }
        return [];
      }),
    );
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/api/ceph-history/v2?endpoint=ep1' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      ambiguous: boolean;
      health: unknown[];
      clusters: Array<{ clusterId: string; health: Array<{ usagePct: number }>; pools: Array<{ pool: string; points: Array<{ usedPct: number }> }> }>;
    };
    expect(body.ambiguous).toBe(true);
    expect(body.health).toEqual([]);
    expect(body.clusters.map((c) => c.clusterId)).toEqual(['fsid-a', 'fsid-b']);
    expect(body.clusters[0].health[0].usagePct).toBe(10);
    expect(body.clusters[1].health[0].usagePct).toBe(90);
    expect(body.clusters[0].pools[0].points[0].usedPct).toBe(10);
    expect(body.clusters[1].pools[0].points[0].usedPct).toBe(90);
  });

  it('historique v2 sans cluster → séries isolées, jamais de moyenne inter-clusters', async () => {
    app = Fastify();
    registerCephRoutes(app, makeCtx(dir, () => []));
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/api/ceph-history/v2?endpoint=ep1' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ clusterId: null, clusters: [], ambiguous: false, health: [], pools: [] });
  });

  it('historique v2 écarte les lignes d’un autre endpoint_id', async () => {
    app = Fastify();
    registerCephRoutes(
      app,
      makeCtx(dir, (sql) => {
        if (sql.includes('FROM ceph_health_v2')) {
          return [
            { t: '2026-12-31T00:00:00Z', cluster_id: 'fsid-a', endpoint_id: 'ep1', usage: 10 },
            { t: '2026-12-31T00:00:00Z', cluster_id: 'fsid-b', endpoint_id: 'ep2', usage: 90 },
          ];
        }
        if (sql.includes('FROM ceph_pool_v2')) {
          return [
            { t: '2026-12-31T00:00:00Z', cluster_id: 'fsid-a', endpoint_id: 'ep1', pool: 'lab-rbd', used_pct: 10 },
            { t: '2026-12-31T00:00:00Z', cluster_id: 'fsid-b', endpoint_id: 'ep2', pool: 'lab-rbd', used_pct: 90 },
          ];
        }
        return [];
      }, sqlLog),
    );
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/api/ceph-history/v2?endpoint=ep1' });
    expect(res.statusCode).toBe(200);
    expect(sqlLog.some((sql) => sql.includes("endpoint_id = 'ep1'"))).toBe(true);
    const body = res.json() as {
      clusters: Array<{ clusterId: string; health: Array<{ usagePct: number }> }>;
      errors: string[];
    };
    expect(body.clusters.map((c) => c.clusterId)).toEqual(['fsid-a']);
    expect(body.clusters[0].health[0].usagePct).toBe(10);
    expect(body.errors.join(' ')).toContain("d'historique d'autres endpoints");
  });

  it('historique v2 lit les mesures anciennes sans colonne endpoint_id', async () => {
    app = Fastify();
    registerCephRoutes(
      app,
      makeCtx(
        dir,
        (sql) => {
          // Simule une table v2 ancienne : toute référence à endpoint_id est
          // une erreur de schéma, mais les mesures et collector_node existent.
          if (sql.includes('endpoint_id')) throw new Error('No field named endpoint_id');
          if (sql.includes('FROM ceph_health_v2')) {
            return [{ t: '2026-12-31T00:00:00Z', cluster_id: 'fsid-a', collector_node: 'n1', usage: 1.8, osd_total: 2, pg_total: 33 }];
          }
          if (sql.includes('FROM ceph_pool_v2')) {
            return [{ t: '2026-12-31T00:00:00Z', cluster_id: 'fsid-a', collector_node: 'n1', pool: 'lab-rbd', used_pct: 4.2 }];
          }
          return [];
        },
        sqlLog,
      ),
    );
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/api/ceph-history/v2?endpoint=ep1&cluster=fsid-a' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      clusterId: string;
      health: Array<{ usagePct: number; osdTotal: number; pgTotal: number }>;
      pools: Array<{ points: Array<{ usedPct: number }> }>;
      errors: string[];
    };
    expect(body.clusterId).toBe('fsid-a');
    expect(body.health[0]).toMatchObject({ usagePct: 1.8, osdTotal: 2, pgTotal: 33 });
    expect(body.pools[0].points[0].usedPct).toBe(4.2);
    expect(body.errors).toEqual([]);
    const fallbackSql = sqlLog.find((sql) => sql.includes('FROM ceph_health_v2') && !sql.includes('endpoint_id'));
    expect(fallbackSql).toContain('collector_node');
    expect(fallbackSql).toContain('AVG(usage_pct)');
    expect(fallbackSql).toContain('1=1');
  });

  it('erreur partielle v2 → réponse 200 avec erreurs et sections disponibles', async () => {
    app = Fastify();
    registerCephRoutes(
      app,
      makeCtx(dir, (sql) => {
        if (sql.includes('FROM ceph_health_v2')) throw new Error('table missing');
        if (sql.includes('FROM ceph_pool_v2')) {
          return [{ t: '2026-12-31T00:00:00Z', cluster_id: 'fsid-a', pool: 'lab-rbd', used_pct: 4.2 }];
        }
        return [];
      }),
    );
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/api/ceph-history/v2?cluster=fsid-a' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ clusterId: 'fsid-a', health: [] });
    expect((res.json() as { errors: string[] }).errors.join(' ')).toContain('ceph_health_v2');
    expect((res.json() as { pools: unknown[] }).pools).toHaveLength(1);
  });

  it('fusionne les agrégats de shards par FSID/bin avec leurs compteurs', async () => {
    const healthRow = (usage: number, count: number, osd: number, pg: number) => ({
      t: '2026-12-31T00:00:00Z', cluster_id: 'fsid-a', endpoint_id: 'ep1',
      usage, usage_count: count, osd_total: osd, osd_total_count: count, pg_total: pg, pg_total_count: count,
    });
    const poolRow = (used: number, count: number) => ({
      t: '2026-12-31T00:00:00Z', cluster_id: 'fsid-a', endpoint_id: 'ep1', pool: 'lab-rbd',
      used_pct: used, used_pct_count: count,
    });
    const query = (health: ReturnType<typeof healthRow>, pool: ReturnType<typeof poolRow>) => (sql: string) => {
      if (sql.includes('FROM ceph_health_v2')) return [health];
      if (sql.includes('FROM ceph_pool_v2')) return [pool];
      return [];
    };
    const ctx = makeCtx(dir, query(healthRow(10, 1, 2, 32), poolRow(10, 1)), sqlLog);
    const shard = {
      enabled: true,
      rawDb: 'raw',
      url: 'https://shard-b',
      querySql: async (_db: string, sql: string) => query(healthRow(30, 3, 4, 64), poolRow(30, 3))(sql),
    };
    ctx.influxShards = { all: () => [ctx.influx, shard] } as never;
    app = Fastify();
    registerCephRoutes(app, ctx);
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/api/ceph-history/v2?endpoint=ep1' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      health: Array<{ usagePct: number; osdTotal: number; pgTotal: number }>;
      pools: Array<{ pool: string; points: Array<{ usedPct: number }> }>;
    };
    expect(body.health).toHaveLength(1);
    expect(body.health[0]).toMatchObject({ usagePct: 25, osdTotal: 4, pgTotal: 56 });
    expect(body.pools).toHaveLength(1);
    expect(body.pools[0].points).toHaveLength(1);
    expect(body.pools[0].points[0].usedPct).toBe(25);
  });

  it('remonte une erreur de shard partiel dans l’historique', async () => {
    const ctx = makeCtx(dir, (sql) => {
      if (sql.includes('FROM ceph_health_v2')) {
        return [{ t: '2026-12-31T00:00:00Z', cluster_id: 'fsid-a', endpoint_id: 'ep1', usage: 10, usage_count: 1 }];
      }
      return [];
    }, sqlLog);
    const shard = {
      enabled: true,
      rawDb: 'raw',
      url: 'https://shard-down',
      querySql: async (_db: string, sql: string) => {
        if (sql.includes('FROM ceph_health_v2')) throw new Error('history shard down');
        return [];
      },
    };
    ctx.influxShards = { all: () => [ctx.influx, shard] } as never;
    app = Fastify();
    registerCephRoutes(app, ctx);
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/api/ceph-history/v2?endpoint=ep1' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { errors: string[]; health: Array<{ usagePct: number | null }> };
    expect(body.errors.join(' ')).toContain('history shard down');
    expect(body.health).toHaveLength(1);
    expect(body.health[0].usagePct).toBeNull();
  });

  it('historique v2 exécute scoped puis unscoped et fusionne leurs agrégats', async () => {
    app = Fastify();
    registerCephRoutes(
      app,
      makeCtx(
        dir,
        (sql) => {
          const population = sql.includes("endpoint_id = 'ep1'")
            ? 'scoped'
            : sql.includes('endpoint_id IS NULL') ? 'unscoped' : null;
          if (!population) return [];
          const scoped = population === 'scoped';
          const endpointId = scoped ? 'ep1' : null;
          const weight = scoped ? 1 : 3;
          if (sql.includes('FROM ceph_health_v2')) {
            return [{
              t: '2026-12-31T00:00:00Z', cluster_id: 'fsid-a', collector_node: 'n1', endpoint_id: endpointId,
              usage: scoped ? 10 : 30, usage_count: weight,
              osd_total: scoped ? 2 : 4, osd_total_count: weight,
              pg_total: scoped ? 32 : 64, pg_total_count: weight,
            }];
          }
          if (sql.includes('FROM ceph_pool_v2')) {
            return [{
              t: '2026-12-31T00:00:00Z', cluster_id: 'fsid-a', collector_node: 'n1', endpoint_id: endpointId,
              pool: 'lab-rbd', used_pct: scoped ? 10 : 30, used_pct_count: weight,
            }];
          }
          return [];
        },
        sqlLog,
      ),
    );
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/api/ceph-history/v2?endpoint=ep1' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      health: Array<{ usagePct: number; osdTotal: number; pgTotal: number }>;
      pools: Array<{ pool: string; points: Array<{ usedPct: number }> }>;
      errors: string[];
    };
    expect(body.health[0]).toMatchObject({ usagePct: 25, osdTotal: 4, pgTotal: 56 });
    expect(body.pools[0].points[0].usedPct).toBe(25);
    expect(body.errors).toEqual([]);
    for (const table of ['ceph_health_v2', 'ceph_pool_v2']) {
      expect(sqlLog.some((sql) => sql.includes(`FROM ${table}`) && sql.includes("endpoint_id = 'ep1'"))).toBe(true);
      expect(sqlLog.some((sql) => sql.includes(`FROM ${table}`) && sql.includes('endpoint_id IS NULL'))).toBe(true);
    }
    expect(sqlLog.some((sql) => sql.includes('SELECT endpoint_id, collector_node') && sql.includes('GROUP BY t, cluster_id, endpoint_id, collector_node'))).toBe(true);
  });

  it('historique v2 conserve les autres métriques si une colonne optionnelle est absente', async () => {
    app = Fastify();
    registerCephRoutes(
      app,
      makeCtx(
        dir,
        (sql) => {
          const scoped = sql.includes("endpoint_id = 'ep1'");
          const unscoped = sql.includes('endpoint_id IS NULL');
          if (!scoped && !unscoped) return [];
          if (sql.includes('FROM ceph_health_v2')) {
            if (sql.includes('AVG(osd_total)')) throw new Error("No field named 'osd_total'");
            if (scoped && sql.includes('AVG(usage_pct)') && sql.includes('AVG(pg_total)')) {
              return [{
                t: '2026-12-31T00:00:00Z', cluster_id: 'fsid-a', collector_node: 'n1', endpoint_id: 'ep1',
                usage: 10, usage_count: 1, pg_total: 32, pg_total_count: 1,
              }];
            }
            return [];
          }
          if (sql.includes('FROM ceph_pool_v2')) {
            if (sql.includes('AVG(used_pct)')) throw new Error("No field named 'used_pct'");
            if (scoped && !sql.includes('AVG(')) {
              return [{
                t: '2026-12-31T00:00:00Z', cluster_id: 'fsid-a', collector_node: 'n1', endpoint_id: 'ep1', pool: 'lab-rbd',
              }];
            }
          }
          return [];
        },
        sqlLog,
      ),
    );
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/api/ceph-history/v2?endpoint=ep1&cluster=fsid-a' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      health: Array<{ usagePct: number | null; osdTotal: number | null; pgTotal: number | null }>;
      pools: Array<{ pool: string; points: Array<{ usedPct: number | null }> }>;
      errors: string[];
    };
    expect(body.health[0]).toMatchObject({ usagePct: 10, osdTotal: null, pgTotal: 32 });
    expect(body.pools).toHaveLength(1);
    expect(body.pools[0].points[0].usedPct).toBeNull();
    expect(body.errors).toEqual([]);
    expect(sqlLog.some((sql) => sql.includes('FROM ceph_health_v2') && !sql.includes('AVG(osd_total)') && sql.includes('AVG(pg_total)'))).toBe(true);
    expect(sqlLog.some((sql) => sql.includes('FROM ceph_pool_v2') && !sql.includes('AVG(used_pct)'))).toBe(true);
  });

  it('historique v2 nullifie les valeurs si des lignes unscoped sont ambiguës', async () => {
    const ctx = makeCtx(
      dir,
      (sql) => {
        const scoped = sql.includes("endpoint_id = 'ep1'");
        const unscoped = sql.includes('endpoint_id IS NULL');
        if (sql.includes('FROM ceph_health_v2')) {
          if (scoped) {
            return [{
              t: '2026-12-31T00:00:00Z', cluster_id: 'fsid-a', collector_node: 'n1', endpoint_id: 'ep1',
              usage: 10, usage_count: 1, osd_total: 2, osd_total_count: 1, pg_total: 32, pg_total_count: 1,
            }];
          }
          if (unscoped) {
            return [{
              t: '2026-12-31T00:00:00Z', cluster_id: 'fsid-a', collector_node: 'n1', endpoint_id: null,
              usage: 90, usage_count: 1, osd_total: 20, osd_total_count: 1, pg_total: 320, pg_total_count: 1,
            }];
          }
        }
        return [];
      },
      sqlLog,
    );
    // Les deux endpoints partagent n1 : le mapping endpoint/collecteur n'est pas prouvé unique.
    ctx.endpoints.push(epRuntime('ep2', ['n1']));
    app = Fastify();
    registerCephRoutes(app, ctx);
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/api/ceph-history/v2?endpoint=ep1&cluster=fsid-a' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      health: Array<{ usagePct: number | null; osdTotal: number | null; pgTotal: number | null }>;
      errors: string[];
    };
    expect(body.health[0]).toMatchObject({ usagePct: null, osdTotal: null, pgTotal: null });
    expect(body.errors.join(' ')).toContain('mapping endpoint/collecteurs ambigu ou vide');
    expect(body.errors.join(' ')).toContain('historique incomplet');
    expect(sqlLog.some((sql) => sql.includes("endpoint_id = 'ep1'"))).toBe(true);
    expect(sqlLog.some((sql) => sql.includes('endpoint_id IS NULL'))).toBe(true);
  });

  it('historique v2 accepte un collecteur non scopé prouvé unique', async () => {
    const ctx = makeCtx(
      dir,
      (sql) => {
        if (sql.includes('FROM ceph_health_v2') && sql.includes('endpoint_id IS NULL')) {
          return [{
            t: '2026-12-31T00:00:00Z', cluster_id: 'fsid-a', collector_node: 'n1', endpoint_id: null,
            usage: 10, usage_count: 1, osd_total: 2, osd_total_count: 1, pg_total: 32, pg_total_count: 1,
          }];
        }
        return [];
      },
      sqlLog,
    );
    ctx.endpoints[0] = epRuntime('ep1', ['n1', 'shared']);
    ctx.endpoints.push(epRuntime('ep2', ['shared']));
    app = Fastify();
    registerCephRoutes(app, ctx);
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/api/ceph-history/v2?endpoint=ep1&cluster=fsid-a' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { health: Array<{ usagePct: number | null }>; errors: string[] };
    expect(body.health[0]).toMatchObject({ usagePct: 10 });
    expect(body.errors).toEqual([]);
  });

  it('historique v2 table absente confirmée → absence sans erreur', async () => {
    app = Fastify();
    registerCephRoutes(
      app,
      makeCtx(dir, (sql) => {
        if (sql.includes('FROM ceph_health_v2')) throw new Error('relation ceph_health_v2 does not exist');
        if (sql.includes('FROM ceph_pool_v2')) throw new Error('table ceph_pool_v2 does not exist');
        return [];
      }),
    );
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/api/ceph-history/v2?endpoint=ep1&cluster=fsid-a' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ health: [], pools: [], errors: [] });
  });

  it('historique v2 ne transforme pas un COUNT nul en poids arbitraire', async () => {
    app = Fastify();
    registerCephRoutes(app, makeCtx(dir, (sql) => {
      if (sql.includes('FROM ceph_health_v2') && sql.includes("endpoint_id = 'ep1'")) {
        return [{
          t: '2026-12-31T00:00:00Z', cluster_id: 'fsid-a', collector_node: 'n1', endpoint_id: 'ep1',
          usage: 10, usage_count: null, osd_total: 2, osd_total_count: 1, pg_total: 32, pg_total_count: 1,
        }];
      }
      return [];
    }));
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/api/ceph-history/v2?endpoint=ep1&cluster=fsid-a' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { health: Array<{ usagePct: number | null; osdTotal: number | null }> };
    expect(body.health[0]).toMatchObject({ usagePct: null, osdTotal: 2 });
  });
});