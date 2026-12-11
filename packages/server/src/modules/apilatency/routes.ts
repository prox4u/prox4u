import type { FastifyInstance } from 'fastify';
import { fanOutQuery } from '../../core/influx-shards.js';
import { influxTsToUnix } from '../../core/influx.js';
import type { AppContext } from '../../core/poller.js';

/**
 * Module Latence API PVE (piste G5, GitHub #55) :
 * `GET /api/api-latency?endpoint=[&range=1h|24h|7d|30d]` (session) — historique
 * des latences mesurées par le poller (table Influx `pve_api_latency`, 1
 * ligne/tick) : PAR NŒUD (`kind='node'`, ms du `/nodes/{n}/status`) et PAR
 * ENDPOINT (`kind='endpoint'`, mur du poll principal — complète `apiVia`).
 *
 * 100 % lecture seule. Cache 5 min (les ticks font 15 s — la granularité utile
 * est bien au-delà de 1 min).
 */

const RANGES: Record<string, { window: string; bucket: string; ms: number }> = {
  '1h': { window: '1 hour', bucket: '1 minute', ms: 3_600_000 },
  '24h': { window: '24 hours', bucket: '5 minutes', ms: 86_400_000 },
  '7d': { window: '7 days', bucket: '30 minutes', ms: 604_800_000 },
  '30d': { window: '30 days', bucket: '2 hours', ms: 2_592_000_000 },
};
const CACHE_TTL_MS = 5 * 60 * 1000;

export interface ApiLatencyPoint {
  time: number;
  ms: number;
}

/** une série = un nœud (`node` nommé) OU le poll endpoint (`node: null`). */
export interface ApiLatencySeries {
  endpointId: string;
  node: string | null;
  points: ApiLatencyPoint[];
}

export interface ApiLatencyResponse {
  range: string;
  windowMs: number;
  series: ApiLatencySeries[];
  fetchedAt: number;
}

interface LatencyRow extends Record<string, string | number | null> {
  t: string | number | null;
  cluster: string | null;
  node: string | null;
  kind: string | null;
  ms: number | string | null;
}

function influxReady(ctx: AppContext): boolean {
  return !!ctx.influx && ctx.influx.enabled;
}

function sqlStr(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

/** Regroupe les lignes date_bin en séries (endpointId × nœud) triées par heure. */
export function latencyRowsToSeries(rows: LatencyRow[], defaultEndpointId: string): ApiLatencySeries[] {
  const byKey = new Map<string, ApiLatencySeries>();
  for (const r of rows) {
    const time = influxTsToUnix(r.t);
    if (time == null) continue;
    const ms = r.ms == null ? Number.NaN : Number(r.ms);
    if (!Number.isFinite(ms)) continue;
    const endpointId = r.cluster ?? defaultEndpointId; // lignes legacy sans tag
    const node = r.kind === 'node' ? r.node : null; // kind=endpoint → node null
    const key = `${endpointId}|${node ?? ''}`;
    let s = byKey.get(key);
    if (!s) {
      s = { endpointId, node, points: [] };
      byKey.set(key, s);
    }
    s.points.push({ time, ms: Math.round(ms) });
  }
  const series = [...byKey.values()];
  // endpoints d'abord (repère visuel), puis nœuds par endpoint (ordre alpha).
  series.sort((a, b) => {
    if (a.node === null && b.node !== null) return -1;
    if (b.node === null && a.node !== null) return 1;
    if (a.endpointId !== b.endpointId) return a.endpointId.localeCompare(b.endpointId);
    return (a.node ?? '').localeCompare(b.node ?? '');
  });
  for (const s of series) s.points.sort((x, y) => x.time - y.time);
  return series;
}

export function registerApiLatency(app: FastifyInstance, ctx: AppContext): void {
  const cache = new Map<string, { at: number; value: ApiLatencyResponse }>();

  app.get('/api/api-latency', async (req, reply) => {
    const q = req.query as { endpoint?: string; range?: string };
    const rangeKey = typeof q.range === 'string' && q.range in RANGES ? q.range : '24h';
    const { window, bucket, ms } = RANGES[rangeKey]!;
    const endpointFilter = typeof q.endpoint === 'string' && q.endpoint !== '' ? q.endpoint : undefined;
    if (endpointFilter && !ctx.endpoints.some((e) => e.id === endpointFilter)) {
      reply.code(404).send({ error: 'endpoint-inconnu' });
      return;
    }
    const key = `${endpointFilter ?? 'all'}/${rangeKey}`;
    const cached = cache.get(key);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
      reply.send(cached.value);
      return;
    }
    let series: ApiLatencySeries[] = [];
    if (influxReady(ctx)) {
      try {
        const clusterFilter = endpointFilter
          ? ` AND COALESCE("cluster", ${sqlStr(ctx.config.defaultEndpointId)}) = ${sqlStr(endpointFilter)}`
          : '';
        const rows = await fanOutQuery<LatencyRow>(
          ctx,
          'raw',
          `SELECT date_bin(INTERVAL '${bucket}', time) AS t, "cluster", node, kind,
                  AVG(latency_ms) AS ms
           FROM pve_api_latency
           WHERE time >= now() - INTERVAL '${window}'${clusterFilter}
           GROUP BY t, "cluster", node, kind
           ORDER BY t`,
        );
        series = latencyRowsToSeries(rows, ctx.config.defaultEndpointId);
      } catch (err) {
        ctx.logger.warn(`api-latency(${key}) : InfluxDB indisponible (${(err as Error).message})`);
      }
    }
    const body: ApiLatencyResponse = { range: rangeKey, windowMs: ms, series, fetchedAt: Date.now() };
    cache.set(key, { at: Date.now(), value: body });
    reply.send(body);
  });
}