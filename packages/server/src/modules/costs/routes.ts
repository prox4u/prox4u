import type { FastifyInstance } from 'fastify';
import {
  DEFAULT_CHARGEBACK_RATES,
  buildCsv,
  costRangeMs,
  type ChargebackRates,
  type CostRange,
} from '@prox4u/shared';
import type { AppContext, Poller } from '../../core/poller.js';
import type { ChargebackConfigStore, ChargebackFile } from '../../core/chargeback-config.js';
import { computeCosts, fetchNodeStats, fetchVmStats } from './aggregate.js';

const CACHE_TTL_MS = 5 * 60_000;

interface CacheEntry {
  at: number;
  value: ReturnType<typeof computeCosts> | null;
}

/** Champs taux éditables (PUT admin) — tout est optionnel, bornes [0, 1e6]. */
const RATE_KEYS = Object.keys(DEFAULT_CHARGEBACK_RATES) as Array<keyof ChargebackRates>;

function sanitizeRates(v: unknown): Partial<ChargebackRates> | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const out: Record<string, number> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (!RATE_KEYS.includes(k as keyof ChargebackRates)) return null;
    if (typeof val !== 'number' || !Number.isFinite(val) || val < 0 || val > 1_000_000) return null;
    out[k] = val;
  }
  return out as Partial<ChargebackRates>;
}

/**
 * Module Analytics coûts / énergie / right-sizing (lot 3 « pistes PegaProx »,
 * GitHub #51 — E1+E2+E3) :
 * - GET  /api/costs[?endpoint=&range=7d|30d|90d]  (session) — coûts + énergie
 *   + verdicts, cache 5 min par endpoint+fenêtre ;
 * - GET  /api/costs/export[?…]  (session) — CSV (`;`, anti-injection) ;
 * - GET  /api/admin/chargeback  (ADMIN) — shape éditée + défauts ;
 * - PUT  /api/admin/chargeback  (ADMIN, audit HMAC) — écriture atomique.
 */
export function registerCosts(app: FastifyInstance, ctx: AppContext, poller: Poller, config: ChargebackConfigStore): void {
  const cache = new Map<string, CacheEntry>();

  async function build(endpointId: string, range: CostRange) {
    const windowMs = costRangeMs(range);
    const multi = poller.getMulti();
    const ep = multi?.endpoints.find((e) => e.id === endpointId);
    const snap = ep?.snapshot ?? null;
    const vms = (snap?.vms ?? []).map((v) => ({
      vmid: String(v.vmid),
      name: v.name,
      node: v.node,
      maxcpu: v.cpuAllocCores || 1,
      maxmemBytes: v.maxmemBytes ?? v.memBytes ?? 0,
    }));
    const nodeRamGb: Record<string, number> = {};
    for (const n of snap?.nodes ?? []) {
      if (n.memTotalBytes != null) nodeRamGb[n.node] = n.memTotalBytes / (1024 ** 3);
    }
    const [vmRows, nodeRows] = await Promise.all([fetchVmStats(ctx, endpointId, windowMs), fetchNodeStats(ctx, endpointId, windowMs)]);
    return computeCosts({
      endpointId,
      range,
      vmRows,
      nodeRows,
      vms,
      nodeRamGb,
      allowedNodes: new Set((snap?.nodes ?? []).map((n) => n.node)),
      rates: config.ratesFor(endpointId),
      nodeRates: (node) => config.ratesForNode(endpointId, node),
    });
  }

  async function getCosts(endpointId: string, rangeRaw: unknown) {
    const range: CostRange = rangeRaw === '7d' || rangeRaw === '90d' ? rangeRaw : '30d';
    const key = `${endpointId}:${range}`;
    const cached = cache.get(key);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.value;
    try {
      const value = await build(endpointId, range);
      cache.set(key, { at: Date.now(), value });
      return value;
    } catch (err) {
      ctx.logger.warn(`costs ${endpointId} : agrégation impossible — ${(err as Error).message}`);
      cache.set(key, { at: Date.now(), value: null });
      return null;
    }
  }

  app.get('/api/costs', async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const endpointId = typeof q.endpoint === 'string' && q.endpoint !== '' ? q.endpoint : undefined;
    const rangeRaw = q.range;
    if (endpointId) {
      const value = await getCosts(endpointId, rangeRaw);
      if (!value) return reply.code(503).send({ error: 'influx-indisponible', message: 'InfluxDB désactivé ou agrégation en échec' });
      reply.send({ ...value, endpointId, fetchedAt: Date.now() });
      return;
    }
    // Sans paramètre → résumé par endpoint (fenêtre demandée).
    const range: CostRange = rangeRaw === '7d' || rangeRaw === '90d' ? rangeRaw : '30d';
    const endpoints: Array<{ endpointId: string; eur: number | null; monthEur: number | null; lowDataCount: number }> = [];
    for (const ep of ctx.endpoints) {
      const value = await getCosts(ep.id, range);
      endpoints.push({
        endpointId: ep.id,
        eur: value ? value.totals.eur : null,
        monthEur: value ? value.totals.monthEur : null,
        lowDataCount: value ? value.totals.lowDataCount : 0,
      });
    }
    reply.send({ range, endpoints, fetchedAt: Date.now() });
  });

  app.get('/api/costs/export', async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const endpointId = typeof q.endpoint === 'string' && q.endpoint !== '' ? q.endpoint : ctx.endpoints[0]?.id;
    if (!endpointId) return reply.code(400).send({ error: 'endpoint requis' });
    const rangeRaw = q.range;
    const range: CostRange = rangeRaw === '7d' || rangeRaw === '90d' ? rangeRaw : '30d';
    const value = await getCosts(endpointId, range);
    if (!value) return reply.code(503).send({ error: 'influx-indisponible' });
    const rows: Array<Array<string | number>> = [
      ['vmid', 'nom', 'nœud', 'cpu €', 'ram €', 'stockage €', 'total €', 'extrapolation mois €', 'low data', 'verdict', 'suggestion', 'heures actives'],
    ];
    for (const c of value.vms) {
      rows.push([
        c.vmid,
        c.name,
        c.node,
        c.cpuEur,
        c.ramEur,
        c.storageEur,
        c.totalEur,
        c.monthEur ?? '',
        c.lowData ? 'oui' : 'non',
        c.verdict.kind,
        c.verdict.suggestion ?? '',
        c.activeHours,
      ]);
    }
    const csv = buildCsv(rows);
    reply.header('Content-Type', 'text/csv; charset=utf-8');
    reply.header('Content-Disposition', `attachment; filename="costs-${endpointId}-${range}.csv"`);
    reply.send(csv);
  });

  app.get('/api/admin/chargeback', async (req, reply) => {
    const user = req.authUser;
    if (!user || user.role !== 'admin') return reply.code(403).send({ error: 'admin-only' });
    reply.send({
      file: config.getFile(),
      defaults: DEFAULT_CHARGEBACK_RATES,
      rateKeys: RATE_KEYS,
    });
  });

  app.put('/api/admin/chargeback', async (req, reply) => {
    const user = req.authUser;
    if (!user || user.role !== 'admin') return reply.code(403).send({ error: 'admin-only' });
    const body = (req.body ?? {}) as { default?: unknown; endpoints?: unknown; nodes?: unknown };
    const next: ChargebackFile = {};
    if (body.default !== undefined) {
      const r = sanitizeRates(body.default);
      if (!r) return reply.code(400).send({ error: 'bad-rates', message: 'champs taux invalides (nombres ≥ 0)' });
      next.default = r;
    }
    for (const section of ['endpoints', 'nodes'] as const) {
      const raw = body[section];
      if (raw === undefined) continue;
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return reply.code(400).send({ error: 'bad-rates' });
      const out: Record<string, Partial<ChargebackRates>> = {};
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (section === 'endpoints' && !ctx.endpoints.some((ep) => ep.id === k)) {
          return reply.code(400).send({ error: 'unknown-endpoint', message: `endpoint « ${k} » inconnu` });
        }
        const r = sanitizeRates(v);
        if (!r) return reply.code(400).send({ error: 'bad-rates', message: `section ${section} : « ${k} » invalide` });
        out[k] = r;
      }
      next[section] = out;
    }
    if (!config.save(next)) return reply.code(500).send({ error: 'save-failed' });
    ctx.auth.audit.append({ id: user.id, username: user.username }, 'chargeback.update', 'chargeback.json');
    reply.send({ ok: true, file: next });
  });
}