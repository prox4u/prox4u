import { rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AppContext } from '../../core/poller.js';
import type { EndpointRuntime } from '../../core/poller.js';
import { latencyRowsToSeries, registerApiLatency } from './routes.js';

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

const epRow = (cluster: string | null, kind: string, node: string | null, t: string, ms: number | null) =>
  ({ t, cluster, kind, node, ms });

describe('latencyRowsToSeries (G5 #55)', () => {
  it('regroupe par endpoint × nœud : kind=node → série nommée, kind=endpoint → node null', () => {
    const rows = [
      epRow('ep1', 'node', 'pve2', '2026-12-11T12:00:00Z', 80),
      epRow('ep1', 'endpoint', null, '2026-12-11T12:00:00Z', 200),
      epRow('ep1', 'node', 'pve2', '2026-12-11T12:05:00Z', 90),
    ];
    const series = latencyRowsToSeries(rows, 'ep1');
    // endpoints d'abord (repère visuel), puis nœuds alpha.
    expect(series.map((s) => s.node)).toEqual([null, 'pve2']);
    expect(series[0]!.endpointId).toBe('ep1');
    expect(series[1]!.points).toEqual([
      { time: Date.parse('2026-12-11T12:00:00Z') / 1000, ms: 80 },
      { time: Date.parse('2026-12-11T12:05:00Z') / 1000, ms: 90 },
    ]);
  });

  it('tri : endpoints d\'abord, puis nœuds par endpoint en ordre alpha ; points triés par heure', () => {
    const rows = [
      epRow('ep1', 'node', 'b-node', '2026-12-11T12:05:00Z', 2),
      epRow('ep1', 'node', 'a-node', '2026-12-11T12:00:00Z', 3),
      epRow('ep2', 'endpoint', null, '2026-12-11T12:00:00Z', 4),
      epRow('ep1', 'endpoint', null, '2026-12-11T12:00:00Z', 5),
      epRow('ep1', 'node', 'a-node', '2026-12-11T12:10:00Z', 6),
    ];
    const series = latencyRowsToSeries(rows, 'ep1');
    expect(series.map((s) => `${s.endpointId}/${s.node ?? 'ENDPOINT'}`)).toEqual(['ep1/ENDPOINT', 'ep2/ENDPOINT', 'ep1/a-node', 'ep1/b-node']);
    // points d'une même série triés par heure (ligne « b » entrée avant « a »)
    const a = series.find((s) => s.node === 'a-node')!;
    expect(a.points.map((p) => p.time)).toEqual([...a.points.map((p) => p.time)].sort((x, y) => x - y));
  });

  it('lignes legacy sans tag cluster → endpointId par défaut ; arrondi + ms non numériques ignorés', () => {
    const rows = [
      epRow(null, 'node', 'pve1', '2026-12-11T12:00:00Z', 12.6), // arrondi → 13
      epRow('ep1', 'node', 'pve1', '2026-12-11T12:05:00Z', null), // ms null → ignoré
    ];
    const series = latencyRowsToSeries(rows, 'ep1');
    expect(series).toHaveLength(1);
    expect(series[0]!.endpointId).toBe('ep1');
    expect(series[0]!.points).toEqual([{ time: Date.parse('2026-12-11T12:00:00Z') / 1000, ms: 13 }]);
  });

  it('rows vides → aucune série', () => {
    expect(latencyRowsToSeries([], 'ep1')).toEqual([]);
  });
});

describe('GET /api/api-latency (G5 #55)', () => {
  let dir: string;
  let app: FastifyInstance;
  let sqlLog: string[];

  const latencyRows = [
    epRow('ep1', 'node', 'pve1', '2026-12-11T12:00:00Z', 75),
    epRow('ep1', 'endpoint', null, '2026-12-11T12:00:00Z', 210),
  ];

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'api-latency-'));
    sqlLog = [];
    app = Fastify();
    registerApiLatency(app, makeCtx(dir, { 'FROM pve_api_latency': () => latencyRows }, sqlLog, []));
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('défaut : range 24h, séries endpoint + nœud, contrat SQL (bucket 5 minutes)', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/api-latency' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { range: string; windowMs: number; series: Array<{ node: string | null }> };
    expect(body.range).toBe('24h');
    expect(body.windowMs).toBe(86_400_000);
    expect(body.series.map((s) => s.node)).toEqual([null, 'pve1']);
    expect(sqlLog.find((s) => s.includes('FROM pve_api_latency'))).toContain("INTERVAL '5 minutes'");
    expect(sqlLog.find((s) => s.includes('FROM pve_api_latency'))).toContain("time >= now() - INTERVAL '24 hours'");
  });

  it('range invalide → repli 24h silencieux (pas de 400)', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/api-latency?range=decade' });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { range: string }).range).toBe('24h');
  });

  it('endpoint inconnu → 404', async () => {
    const app2 = Fastify();
    registerApiLatency(
      app2,
      makeCtx(dir, { 'FROM pve_api_latency': () => latencyRows }, sqlLog, [{ id: 'ep1', name: 'ep1', url: 'https://x' } as EndpointRuntime]),
    );
    await app2.ready();
    expect((await app2.inject({ method: 'GET', url: '/api/api-latency?endpoint=nope' })).statusCode).toBe(404);
    // endpoint connu → filtre cluster inséré dans le SQL
    const res = await app2.inject({ method: 'GET', url: '/api/api-latency?endpoint=ep1' });
    expect(res.statusCode).toBe(200);
    await app2.close();
    expect(sqlLog.at(-1)).toContain(`COALESCE("cluster", 'ep1') = 'ep1'`);
  });

  it('InfluxDB désactivé → series [] (pas d\'erreur)', async () => {
    const app2 = Fastify();
    registerApiLatency(app2, makeCtx(dir, {}, sqlLog, [], false));
    await app2.ready();
    const res = await app2.inject({ method: 'GET', url: '/api/api-latency' });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { series: unknown[] }).series).toEqual([]);
    await app2.close();
  });

  it('table absente (poller pas encore rempli) → series []', async () => {
    const app2 = Fastify();
    registerApiLatency(
      app2,
      makeCtx(dir, {
        'FROM pve_api_latency': () => {
          throw new Error("table 'public.iox.pve_api_latency' not found");
        },
      }, sqlLog, []),
    );
    await app2.ready();
    const res = await app2.inject({ method: 'GET', url: '/api/api-latency' });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { series: unknown[] }).series).toEqual([]);
    await app2.close();
  });
});
