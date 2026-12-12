import type { FastifyInstance } from 'fastify';
import type { NodeTrendRawRow, NodeTrendsResponse } from '@prox4u/shared';
import { NODE_TREND_BIN_MS, NODE_TREND_DAYS, nodeTrendsFromRows } from '@prox4u/shared';
import { fanOutQuery } from '../../core/influx-shards.js';
import { influxTsToUnix } from '../../core/influx.js';
import type { AppContext, Poller } from '../../core/poller.js';

/**
 * Module Tendances nœuds (piste G4, GitHub #63) — `GET /api/node-trends?endpoint=[&days=1..30]`
 * (session) : sparklines CPU/RAM « Tendance 7 j » de la matrice « Nœuds — tous
 * les clusters » (vue d'ensemble hypervision_v4).
 *
 * Source : table Telegraf `node_metrics` (bins 5 min, tag `"cluster"`) — zéro
 * nouvelle collecte. Requête UNIQUE fanOutQuery avec date_bin 3 h (~56 points
 * par nœud/semaine), attribution endpoint par COALESCE("cluster", défaut)
 * (modèle apilatency #55), filtrage par les paires (endpoint, nœud) du
 * snapshot poller (modèle cve #56 — pas de nœud fantôme). Cache 5 min.
 * Tolérant au schéma : table absente (script pas déployé) → `rows: []`,
 * jamais de 500.
 */

const CACHE_TTL_MS = 5 * 60 * 1000;
const BIN = '3 hours';

/** Ligne SQL brute (t = timestamp date_bin, non converti — influxTsToUnix au mapping). */
interface NodeMetricRow extends Record<string, string | number | null> {
  t: string | number | null;
  cluster: string | null;
  node: string | null;
  cpu: number | string | null;
  ram: number | string | null;
}

function influxReady(ctx: AppContext): boolean {
  return !!ctx.influx && ctx.influx.enabled;
}

function sqlStr(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

export function registerNodeTrends(app: FastifyInstance, ctx: AppContext, poller: Poller): void {
  const cache = new Map<string, { at: number; value: NodeTrendsResponse }>();

  app.get('/api/node-trends', async (req, reply) => {
    const q = req.query as { endpoint?: string; days?: string };
    const endpointFilter = typeof q.endpoint === 'string' && q.endpoint !== '' ? q.endpoint : undefined;
    if (endpointFilter && !ctx.endpoints.some((e) => e.id === endpointFilter)) {
      reply.code(404).send({ error: 'endpoint-inconnu' });
      return;
    }
    // days : 1–30 (défaut 7 — fenêtre UI fixe, paramètre réservé à l'avenir).
    const daysRaw = Number(q.days);
    const days = Number.isFinite(daysRaw) ? Math.min(30, Math.max(1, Math.round(daysRaw))) : NODE_TREND_DAYS;
    const key = `${endpointFilter ?? 'all'}/${days}`;
    const cached = cache.get(key);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
      reply.send(cached.value);
      return;
    }
    let raw: NodeTrendRawRow[] = [];
    if (influxReady(ctx)) {
      try {
        const clusterFilter = endpointFilter
          ? ` AND COALESCE("cluster", ${sqlStr(ctx.config.defaultEndpointId)}) = ${sqlStr(endpointFilter)}`
          : '';
        const rows = await fanOutQuery<NodeMetricRow>(
          ctx,
          'raw',
          `SELECT date_bin(INTERVAL '${BIN}', time) AS t, "cluster", node,
                  AVG(cpu_pct) AS cpu, AVG(ram_pct) AS ram
           FROM node_metrics
           WHERE time >= now() - INTERVAL '${days} day${days > 1 ? 's' : ''}'${clusterFilter}
           GROUP BY t, "cluster", node
           ORDER BY t`,
        );
        raw = rows.map((r) => ({
          t: r.t == null ? null : influxTsToUnix(r.t),
          cluster: r.cluster,
          node: r.node,
          cpu: r.cpu,
          ram: r.ram,
        }));
      } catch (err) {
        const msg = (err as Error).message;
        // Table absente = schéma pas encore déployé → silencieux (comme cve #56).
        if (!/not found/i.test(msg)) {
          ctx.logger.warn(`node-trends(${key}) : InfluxDB indisponible (${msg})`);
        }
      }
    }
    // Paires attendues : snapshot poller (endpoint down → pas de liste → rows [],
    // posture conservatrice comme le check audit security_updates).
    const multi = poller.getMulti();
    const expected = new Set<string>();
    for (const e of multi?.endpoints ?? []) {
      if (endpointFilter && e.id !== endpointFilter) continue;
      for (const n of e.snapshot?.nodes ?? []) expected.add(`${e.id}|${n.node}`);
    }
    const body: NodeTrendsResponse = {
      days,
      binMs: NODE_TREND_BIN_MS,
      generatedAt: Date.now(),
      rows: nodeTrendsFromRows(raw, ctx.config.defaultEndpointId, { days, expected }),
    };
    cache.set(key, { at: Date.now(), value: body });
    reply.send(body);
  });
}