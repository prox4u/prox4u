import type { FastifyInstance } from 'fastify';
import { emptyCephPayload, type CephPayload, type CephHistoryResponse } from '@prox4u/shared';
import { fanOutQuery } from '../../core/influx-shards.js';
import { influxTsToUnix } from '../../core/influx.js';
import type { AppContext } from '../../core/poller.js';
import { fetchCephData } from './data.js';

const CACHE_TTL_MS = 60_000; // 1 min — le script Telegraf échantillonne ~60 s
const HISTORY_CACHE_TTL_MS = 5 * 60 * 1000; // 5 min — historique (point C)

interface CacheEntry {
  at: number;
  value: CephPayload;
}

interface HistoryCacheEntry {
  at: number;
  value: CephHistoryResponse;
}

interface RawPointRow extends Record<string, string | number | null> {
  t: string | number | null;
  pool: string | null;
  usage: number | string | null;
  osd_total: number | string | null;
  pg_total: number | string | null;
  used_pct: number | string | null;
}

function numOrNull(v: unknown): number | null {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Arrondi à 2 décimales (les AVG InfluxDB crachent des flottages type 1.7999…). */
function round2(v: number | null): number | null {
  return v == null ? null : Math.round(v * 100) / 100;
}

/** Arrondi à l'entier (comptages : osd_total, pg_total). */
function roundInt(v: number | null): number | null {
  return v == null ? null : Math.round(v);
}

/** InfluxDB actif pour ce contexte ? (même pattern que nodetrends). */
function influxReady(ctx: AppContext): boolean {
  return !!ctx.influx && ctx.influx.enabled;
}

/**
 * GET /api/ceph?endpoint= — santé du cluster Ceph (issue GitHub #8) :
 * HEALTH + checks + flags, monitors, OSDs (usage/état/latences), PGs, pools,
 * I/O clients, réseaux configurés, versions, CephFS/RGW si présents.
 * Cache 1 min par endpoint ; `source:'empty'` si rien n'est collecté
 * (dégradation douce — l'UI masque alors les blocs Ceph).
 */
export function registerCephRoutes(app: FastifyInstance, ctx: AppContext): void {
  const cache = new Map<string, CacheEntry>();

  app.get('/api/ceph', async (req, reply) => {
    const q = req.query as { endpoint?: string };
    const wanted = q.endpoint ?? ctx.config.defaultEndpointId ?? ctx.endpoints[0]?.id ?? '';
    const ep = ctx.endpoints.find((e) => e.id === wanted);
    if (!ep) {
      reply.code(404).send({ error: `unknown endpoint: ${wanted}` });
      return;
    }
    const cached = cache.get(ep.id);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
      reply.send(cached.value);
      return;
    }
    const nodes = ep.sites.flatMap((s) => s.nodes ?? []);
    let body: CephPayload;
    try {
      body = await fetchCephData(ctx, { nodes });
    } catch (err) {
      ctx.logger.warn(`ceph : données indisponibles (${(err as Error).message})`);
      body = emptyCephPayload();
    }
    cache.set(ep.id, { at: Date.now(), value: body });
    reply.send(body);
  });

  /**
   * GET /api/ceph-history?endpoint=&days=1..30 — tendance Ceph (point C) :
   * usage cluster (`ceph_health.usage_pct`) + usage par pool (`ceph_pool.used_pct`),
   * bins adaptatifs (1 h / 3 h / 1 j selon la fenêtre). Cache 5 min ; tables
   * absentes (collecte pas lancée) → séries vides, jamais de 500.
   */
  const histCache = new Map<string, HistoryCacheEntry>();
  app.get('/api/ceph-history', async (req, reply) => {
    const q = req.query as { endpoint?: string; days?: string };
    const wanted = q.endpoint ?? ctx.config.defaultEndpointId ?? ctx.endpoints[0]?.id ?? '';
    const ep = ctx.endpoints.find((e) => e.id === wanted);
    if (!ep) {
      reply.code(404).send({ error: `unknown endpoint: ${wanted}` });
      return;
    }
    const daysRaw = Number(q.days);
    const days = Number.isFinite(daysRaw) ? Math.min(30, Math.max(1, Math.round(daysRaw))) : 7;
    const bin = days <= 1 ? '1 hour' : days <= 7 ? '3 hours' : '1 day';
    const binMs = days <= 1 ? 3_600_000 : days <= 7 ? 10_800_000 : 86_400_000;
    const key = `${ep.id}/${days}`;
    const cached = histCache.get(key);
    if (cached && Date.now() - cached.at < HISTORY_CACHE_TTL_MS) {
      reply.send(cached.value);
      return;
    }
    const nodes = ep.sites.flatMap((s) => s.nodes ?? []);
    const nodeFilter =
      nodes.length > 0
        ? ` AND node IN (${nodes.map((n) => `'${n.replace(/'/g, "''")}'`).join(', ')})`
        : '';
    const empty: CephHistoryResponse = { days, binMs, generatedAt: Date.now(), health: [], pools: [] };
    if (!influxReady(ctx)) {
      reply.send(empty);
      return;
    }
    const body: CephHistoryResponse = { ...empty };
    try {
      const healthRows = await fanOutQuery<RawPointRow>(
        ctx,
        'raw',
        `SELECT date_bin(INTERVAL '${bin}', time) AS t,
                AVG(usage_pct) AS usage, AVG(osd_total) AS osd_total, AVG(pg_total) AS pg_total
         FROM ceph_health
         WHERE time >= now() - INTERVAL '${days} day${days > 1 ? 's' : ''}'${nodeFilter}
         GROUP BY t ORDER BY t`,
      ).catch(() => [] as RawPointRow[]);
      body.health = healthRows.map((r) => ({
        t: r.t == null ? 0 : influxTsToUnix(r.t),
        usagePct: round2(numOrNull(r.usage)),
        osdTotal: roundInt(numOrNull(r.osd_total)),
        pgTotal: roundInt(numOrNull(r.pg_total)),
      }));
    } catch {
      /* table absente → série vide */
    }
    try {
      const poolRows = await fanOutQuery<RawPointRow>(
        ctx,
        'raw',
        `SELECT date_bin(INTERVAL '${bin}', time) AS t, pool, AVG(used_pct) AS used_pct
         FROM ceph_pool
         WHERE time >= now() - INTERVAL '${days} day${days > 1 ? 's' : ''}'${nodeFilter}
         GROUP BY t, pool ORDER BY t`,
      ).catch(() => [] as RawPointRow[]);
      const byPool = new Map<string, { t: number; usedPct: number | null }[]>();
      for (const r of poolRows) {
        const pool = String(r.pool ?? '');
        if (!pool) continue;
        if (!byPool.has(pool)) byPool.set(pool, []);
        byPool.get(pool)!.push({ t: r.t == null ? 0 : influxTsToUnix(r.t), usedPct: round2(numOrNull(r.used_pct)) });
      }
      body.pools = [...byPool.entries()].map(([pool, points]) => ({ pool, points }));
    } catch {
      /* table absente → séries vides */
    }
    body.generatedAt = Date.now();
    histCache.set(key, { at: Date.now(), value: body });
    reply.send(body);
  });
}