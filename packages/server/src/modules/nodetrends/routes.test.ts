import { rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NODE_TREND_BIN_MS, NODE_TREND_DAYS, NODE_TREND_SLOTS } from '@prox4u/shared';
import type { AppContext, EndpointRuntime, Poller } from '../../core/poller.js';
import { registerNodeTrends } from './routes.js';

const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, child: () => logger } as never;

function makeCtx(
  dir: string,
  routes: Record<string, () => unknown[]>,
  sqlLog?: string[],
  endpoints: EndpointRuntime[] = [],
  influxEnabled = true,
): AppContext {
  return {
    config: { authFile: path.join(dir, 'auth.json'), defaultEndpointId: 'ep1' } as AppContext['config'],
    endpoints,
    logger,
    influx: {
      enabled: influxEnabled,
      rawDb: 'raw',
      querySql: async (_db: string, sql: string) => {
        for (const [frag, fn] of Object.entries(routes)) {
          if (sql.includes(frag)) {
            sqlLog?.push(sql);
            return fn();
          }
        }
        return [];
      },
    } as unknown as AppContext['influx'],
    auth: {} as AppContext['auth'],
    userConfig: {} as AppContext['userConfig'],
    hub: {} as AppContext['hub'],
  };
}

/** Poller factice : getMulti() → snapshots avec les nœuds attendu·s. */
function fakePoller(endpoints: Array<{ id: string; nodes: string[] | null }>): Poller {
  return {
    getMulti: () => ({
      endpoints: endpoints.map((e) => ({
        id: e.id,
        snapshot: e.nodes === null ? null : { nodes: e.nodes.map((n) => ({ node: n })) },
      })),
    }),
  } as unknown as Poller;
}

const epRuntime = (id: string): EndpointRuntime => ({ id, name: id, url: 'https://x' } as EndpointRuntime);

/** Timestamp du bin courant (toujours dans la fenêtre 7 j, quel que soit l'heure du run). */
const nowBinIso = (): string =>
  new Date(Math.floor(Date.now() / NODE_TREND_BIN_MS) * NODE_TREND_BIN_MS).toISOString();

const metricRow = (cluster: string | null, node: string, cpu: number, ram: number, t = nowBinIso()) => ({
  t,
  cluster,
  node,
  cpu,
  ram,
});

describe('GET /api/node-trends (G4 #63)', () => {
  let dir: string;
  let app: FastifyInstance;
  let sqlLog: string[];

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'node-trends-'));
    sqlLog = [];
  });
  afterEach(async () => {
    await app?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('défaut : contrat SQL (date_bin 3 h, node_metrics, 7 jours) + corps paginé', async () => {
    app = Fastify();
    registerNodeTrends(
      app,
      makeCtx(dir, { 'FROM node_metrics': () => [metricRow('ep1', 'pve1', 40, 60)] }, sqlLog, [epRuntime('ep1')]),
      fakePoller([{ id: 'ep1', nodes: ['pve1'] }]),
    );
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/api/node-trends' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { days: number; binMs: number; rows: Array<{ endpoint: string; node: string; points: unknown[] }> };
    expect(body.days).toBe(NODE_TREND_DAYS);
    expect(body.binMs).toBe(NODE_TREND_BIN_MS);
    expect(body.rows.map((r) => `${r.endpoint}/${r.node}`)).toEqual(['ep1/pve1']);
    expect(body.rows[0]!.points).toHaveLength(NODE_TREND_SLOTS);
    const sql = sqlLog.find((s) => s.includes('FROM node_metrics'))!;
    expect(sql).toContain("INTERVAL '3 hours'");
    expect(sql).toContain("time >= now() - INTERVAL '7 days'");
    expect(sql).toContain('GROUP BY t, "cluster", node');
  });

  it('endpoint inconnu → 404 ; endpoint connu → filtre COALESCE("cluster", défaut)', async () => {
    app = Fastify();
    registerNodeTrends(
      app,
      makeCtx(dir, { 'FROM node_metrics': () => [metricRow('ep1', 'pve1', 1, 2)] }, sqlLog, [epRuntime('ep1')]),
      fakePoller([{ id: 'ep1', nodes: ['pve1'] }]),
    );
    await app.ready();
    expect((await app.inject({ method: 'GET', url: '/api/node-trends?endpoint=nope' })).statusCode).toBe(404);
    const res = await app.inject({ method: 'GET', url: '/api/node-trends?endpoint=ep1' });
    expect(res.statusCode).toBe(200);
    expect(sqlLog.at(-1)).toContain(`COALESCE("cluster", 'ep1') = 'ep1'`);
  });

  it('filtrage snapshot poller : nœud fantôme absent des rows ; endpoint down → rows []', async () => {
    app = Fastify();
    registerNodeTrends(
      app,
      makeCtx(
        dir,
        {
          'FROM node_metrics': () => [
            metricRow('ep1', 'pve1', 10, 20),
            metricRow('ep1', 'fantome', 30, 40), // pas dans le snapshot poller
          ],
        },
        sqlLog,
        [epRuntime('ep1')],
      ),
      fakePoller([{ id: 'ep1', nodes: ['pve1'] }]),
    );
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/api/node-trends' });
    const body = res.json() as { rows: Array<{ node: string }> };
    expect(body.rows.map((r) => r.node)).toEqual(['pve1']);

    // endpoint down (snapshot null) → aucune paire attendue → rows [] (conservateur)
    const app2 = Fastify();
    registerNodeTrends(
      app2,
      makeCtx(dir, { 'FROM node_metrics': () => [metricRow('ep1', 'pve1', 10, 20)] }, sqlLog, [epRuntime('ep1')]),
      fakePoller([{ id: 'ep1', nodes: null }]),
    );
    await app2.ready();
    const body2 = (await app2.inject({ method: 'GET', url: '/api/node-trends?endpoint=ep1' })).json() as { rows: unknown[] };
    expect(body2.rows).toEqual([]);
    await app2.close();
  });

  it('InfluxDB désactivé → rows [] (pas d\'erreur)', async () => {
    app = Fastify();
    registerNodeTrends(app, makeCtx(dir, {}, sqlLog, [epRuntime('ep1')], false), fakePoller([{ id: 'ep1', nodes: ['pve1'] }]));
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/api/node-trends' });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { rows: unknown[] }).rows).toEqual([]);
  });

  it('table absente (script pas déployé) → rows [] (tolérant au schéma)', async () => {
    app = Fastify();
    registerNodeTrends(
      app,
      makeCtx(dir, {
        'FROM node_metrics': () => {
          throw new Error("table 'public.iox.node_metrics' not found");
        },
      }, sqlLog, [epRuntime('ep1')]),
      fakePoller([{ id: 'ep1', nodes: ['pve1'] }]),
    );
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/api/node-trends' });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { rows: unknown[] }).rows).toEqual([]);
  });

  it('days : borné 1–30 (999 → 30, valeur invalide → 7) + SQL au pluriel', async () => {
    app = Fastify();
    registerNodeTrends(
      app,
      makeCtx(dir, { 'FROM node_metrics': () => [] }, sqlLog, [epRuntime('ep1')]),
      fakePoller([{ id: 'ep1', nodes: ['pve1'] }]),
    );
    await app.ready();
    expect(((await app.inject({ method: 'GET', url: '/api/node-trends?days=999' })).json() as { days: number }).days).toBe(30);
    expect(sqlLog.at(-1)).toContain("INTERVAL '30 days'");
    expect(((await app.inject({ method: 'GET', url: '/api/node-trends?days=abc' })).json() as { days: number }).days).toBe(7);
    expect(((await app.inject({ method: 'GET', url: '/api/node-trends?days=1' })).json() as { days: number }).days).toBe(1);
    expect(sqlLog.at(-1)).toContain("INTERVAL '1 day'"); // pas de « s » au singulier
  });

  it('cache 5 min : seconde requête → même SQL non rejoué', async () => {
    app = Fastify();
    registerNodeTrends(
      app,
      makeCtx(dir, { 'FROM node_metrics': () => [metricRow('ep1', 'pve1', 5, 6)] }, sqlLog, [epRuntime('ep1')]),
      fakePoller([{ id: 'ep1', nodes: ['pve1'] }]),
    );
    await app.ready();
    await app.inject({ method: 'GET', url: '/api/node-trends' });
    const n1 = sqlLog.length;
    await app.inject({ method: 'GET', url: '/api/node-trends' });
    expect(sqlLog.length).toBe(n1); // servie depuis le cache
  });
});