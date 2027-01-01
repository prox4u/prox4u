import type { FastifyInstance } from 'fastify';
import {
  emptyCephPayload,
  emptyCephPayloadV2,
  type CephPayload,
  type CephPayloadV2,
  type CephHistoryResponse,
  type CephClusterHistoryResponse,
  type CephHistoryResponseV2,
} from '@prox4u/shared';
import { fanOutQuery, fanOutQueryDetailed } from '../../core/influx-shards.js';
import { influxTsToUnix } from '../../core/influx.js';
import type { AppContext } from '../../core/poller.js';
import { canUseUnscopedCephRow, fetchCephData, fetchCephLegacyData, hasUniqueEndpointCollectorMapping } from './data.js';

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
  usage_count: number | string | null;
  osd_total_count: number | string | null;
  pg_total_count: number | string | null;
  used_pct_count: number | string | null;
  cluster_id: string | null;
  endpoint_id: string | null;
  collector_node: string | null;
  /** Métriques effectivement demandées par la variante de schéma de ce shard. */
  __history_metrics: string | null;
}

type HistoryMetric = 'usage' | 'osd_total' | 'pg_total' | 'used_pct';
type HistoryPopulation = 'scoped' | 'unscoped';

const HISTORY_METRIC_COLUMNS: Record<HistoryMetric, string> = {
  usage: 'usage_pct',
  osd_total: 'osd_total',
  pg_total: 'pg_total',
  used_pct: 'used_pct',
};
const HEALTH_HISTORY_METRICS: HistoryMetric[] = ['usage', 'osd_total', 'pg_total'];
const POOL_HISTORY_METRICS: HistoryMetric[] = ['used_pct'];

function numOrNull(v: unknown): number | null {
  if (v == null || (typeof v === 'string' && v.trim() === '')) return null;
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

interface WeightedValue {
  sum: number;
  count: number;
  /** Une ligne de ce bin ne permet pas de calculer cette métrique. */
  incomplete: boolean;
}

function emptyWeightedValue(): WeightedValue {
  return { sum: 0, count: 0, incomplete: false };
}

function historyMetricAvailable(row: RawPointRow, metric: HistoryMetric): boolean {
  // Les lignes des routes legacy n'ont pas ce marqueur ; elles conservent
  // l'ancien comportement. Les lignes v2 sont toujours annotées par queryHistoryV2.
  if (row.__history_metrics == null) return true;
  return row.__history_metrics.split(',').includes(metric);
}

/** Fusionne des AVG/COUNT provenant de shards sans donner plus de poids à un shard. */
function addWeighted(target: WeightedValue, value: unknown, count: unknown, available = true, requireCount = false): void {
  if (!available) {
    target.incomplete = true;
    return;
  }
  const n = numOrNull(value);
  if (n == null) return;
  const c = numOrNull(count);
  // Pour les lignes v2 annotées, COUNT est une preuve de poids : un COUNT nul
  // ne doit pas devenir arbitrairement 1. Les lignes legacy sans annotation
  // conservent leur repli historique.
  if (requireCount && count !== undefined && (c == null || c <= 0)) {
    target.incomplete = true;
    return;
  }
  const weight = c != null && c > 0 ? c : 1;
  target.sum += n * weight;
  target.count += weight;
}

function weightedMean(value: WeightedValue): number | null {
  return !value.incomplete && value.count > 0 ? value.sum / value.count : null;
}

/** Une seul série par FSID/bin, même si les collecteurs sont sur plusieurs shards. */
function weightedHealthPoints(rows: RawPointRow[]): CephHistoryResponse['health'] {
  const buckets = new Map<number, { usage: WeightedValue; osdTotal: WeightedValue; pgTotal: WeightedValue }>();
  for (const row of rows) {
    const t = row.t == null ? 0 : influxTsToUnix(row.t);
    let bucket = buckets.get(t);
    if (!bucket) {
      bucket = { usage: emptyWeightedValue(), osdTotal: emptyWeightedValue(), pgTotal: emptyWeightedValue() };
      buckets.set(t, bucket);
    }
    const requireCount = row.__history_metrics != null;
    addWeighted(bucket.usage, row.usage, row.usage_count, historyMetricAvailable(row, 'usage'), requireCount);
    addWeighted(bucket.osdTotal, row.osd_total, row.osd_total_count, historyMetricAvailable(row, 'osd_total'), requireCount);
    addWeighted(bucket.pgTotal, row.pg_total, row.pg_total_count, historyMetricAvailable(row, 'pg_total'), requireCount);
  }
  return [...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([t, bucket]) => ({
    t,
    usagePct: round2(weightedMean(bucket.usage)),
    osdTotal: roundInt(weightedMean(bucket.osdTotal)),
    pgTotal: roundInt(weightedMean(bucket.pgTotal)),
  }));
}

function weightedPoolPoints(rows: RawPointRow[]): CephHistoryResponse['pools'] {
  const buckets = new Map<string, Map<number, WeightedValue>>();
  for (const row of rows) {
    const pool = String(row.pool ?? '');
    if (!pool) continue;
    const t = row.t == null ? 0 : influxTsToUnix(row.t);
    let byTime = buckets.get(pool);
    if (!byTime) {
      byTime = new Map<number, WeightedValue>();
      buckets.set(pool, byTime);
    }
    const value = byTime.get(t) ?? emptyWeightedValue();
    addWeighted(value, row.used_pct, row.used_pct_count, historyMetricAvailable(row, 'used_pct'), row.__history_metrics != null);
    byTime.set(t, value);
  }
  return [...buckets.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([pool, byTime]) => ({
    pool,
    points: [...byTime.entries()].sort((a, b) => a[0] - b[0]).map(([t, value]) => ({
      t,
      usedPct: round2(weightedMean(value)),
    })),
  }));
}

/** InfluxDB actif pour ce contexte ? (même pattern que nodetrends). */
function influxReady(ctx: AppContext): boolean {
  return !!ctx.influx && ctx.influx.enabled;
}

function sqlQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** Toutes les variantes de métriques, de la plus complète à la plus réduite. */
function historyMetricVariants(metrics: HistoryMetric[]): HistoryMetric[][] {
  const variants: HistoryMetric[][] = [];
  for (let mask = 0; mask < (1 << metrics.length); mask += 1) {
    variants.push(metrics.filter((_, index) => (mask & (1 << index)) !== 0));
  }
  return variants.sort((a, b) => b.length - a.length || a.join(',').localeCompare(b.join(',')));
}

function missingHistoryColumn(message: string): string | null {
  const match = message.match(/No field named\s+['"`]?([A-Za-z_][A-Za-z0-9_]*)['"`]?/i);
  return match?.[1] ?? null;
}

/** Une table absente est une absence confirmée, pas une erreur de lecture. */
function missingHistoryTable(message: string): boolean {
  return /cannot find table|relation\s+[^\s]+\s+does not exist|table\s+[^\s]+\s+does not exist|table not found/i.test(message);
}

function historyMetricForColumn(column: string): HistoryMetric | null {
  return (Object.keys(HISTORY_METRIC_COLUMNS) as HistoryMetric[]).find((metric) =>
    metric === column || HISTORY_METRIC_COLUMNS[metric] === column,
  ) ?? null;
}

function buildHistorySql(
  table: string,
  bin: string,
  window: string,
  endpointId: string,
  population: HistoryPopulation,
  metrics: HistoryMetric[],
  pool: boolean,
  /** false pour le repli des anciennes tables v2 qui n'ont pas endpoint_id. */
  withEndpoint = true,
): string {
  const aggregates = metrics.flatMap((metric) => {
    const column = HISTORY_METRIC_COLUMNS[metric];
    return [`AVG(${column}) AS ${metric}`, `COUNT(${column}) AS ${metric}_count`];
  });
  const select = [
    ...(withEndpoint ? ['endpoint_id'] : []),
    'collector_node',
    `date_bin(INTERVAL '${bin}', time) AS t`,
    'cluster_id',
    ...(pool ? ['pool'] : []),
    ...aggregates,
  ];
  const groupBy = [
    't',
    'cluster_id',
    ...(withEndpoint ? ['endpoint_id'] : []),
    'collector_node',
    ...(pool ? ['pool'] : []),
  ];
  const populationFilter = population === 'scoped'
    ? `endpoint_id = ${sqlQuote(endpointId)}`
    : withEndpoint ? 'endpoint_id IS NULL' : '1=1';
  return `SELECT ${select.join(', ')}\n         FROM ${table}\n         WHERE ${window} AND ${populationFilter}\n         GROUP BY ${groupBy.join(', ')} ORDER BY t`;
}

/**
 * Lecture d'une population historique v2. Chaque shard choisit indépendamment
 * sa variante de schéma ; aucune ligne des deux populations n'est mélangée dans
 * une même requête. L'annotation des métriques permet ensuite de nullifier un
 * agrégat si un shard ne peut pas le fournir.
 */
async function queryHistoryV2(
  ctx: AppContext,
  table: string,
  bin: string,
  window: string,
  endpointId: string,
  population: HistoryPopulation,
  metrics: HistoryMetric[],
  pool = false,
): Promise<{ rows: RawPointRow[]; error: string | null }> {
  const result = await fanOutQueryDetailed(ctx, 'raw', async (client, db) => {
    const variants = historyMetricVariants(metrics);
    const skippedMetrics = new Set<HistoryMetric>();
    let lastError = 'requête non exécutée';
    let unscopedWithoutEndpoint = false;
    for (const variant of variants) {
      if (variant.some((metric) => skippedMetrics.has(metric))) continue;
      const endpointAttempts = population === 'unscoped'
        ? unscopedWithoutEndpoint ? [false] : [true, false]
        : [true];
      for (const withEndpoint of endpointAttempts) {
        const sql = buildHistorySql(table, bin, window, endpointId, population, variant, pool, withEndpoint);
        try {
          const rows = await client.querySql<RawPointRow>(db, sql);
          return rows.map((row) => ({
            ...row,
            // Sur le repli sans colonne, toutes les lignes sont non taguées.
            endpoint_id: withEndpoint ? row.endpoint_id : null,
            __history_metrics: variant.join(','),
          }));
        } catch (err) {
          lastError = (err as Error).message;
          if (missingHistoryTable(lastError)) return [];
          const missingColumn = missingHistoryColumn(lastError);
          if (missingColumn === 'endpoint_id') {
            if (population === 'scoped') {
              // endpoint_id étant optionnel dans v2, une ancienne table n'a
              // simplement aucune population scoped lisible.
              return [];
            }
            if (withEndpoint) {
              // Ne plus référencer endpoint_id dans les variantes suivantes :
              // les mesures anciennes sont alors lues avec endpoint_id = null.
              unscopedWithoutEndpoint = true;
              continue;
            }
            break;
          }
          const missingMetric = missingColumn ? historyMetricForColumn(missingColumn) : null;
          if (missingMetric) {
            skippedMetrics.add(missingMetric);
            break;
          }
          if (!/No field named/i.test(lastError)) {
            // Une panne de shard ou une erreur SQL réelle n'est pas un repli de schéma.
            throw new Error(lastError);
          }
          break;
        }
      }
    }
    throw new Error(lastError);
  });
  const errors = result.errors.map(({ client, clientIndex, error }) =>
    `[${client.url ?? `client-${clientIndex + 1}`}] (${population}): ${(error as Error).message}`,
  );
  return { rows: result.rows, error: errors.length > 0 ? errors.join('; ') : null };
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
      body = await fetchCephLegacyData(ctx, { nodes, endpointId: ep.id });
    } catch (err) {
      ctx.logger.warn(`ceph : données indisponibles (${(err as Error).message})`);
      body = emptyCephPayload();
    }
    cache.set(ep.id, { at: Date.now(), value: body });
    reply.send(body);
  });

  /** GET /api/ceph/v2?endpoint= — vue multi-FSID, avec repli legacy explicite. */
  const v2Cache = new Map<string, CacheEntry>();
  app.get('/api/ceph/v2', async (req, reply) => {
    const q = req.query as { endpoint?: string };
    const wanted = q.endpoint ?? ctx.config.defaultEndpointId ?? ctx.endpoints[0]?.id ?? '';
    const ep = ctx.endpoints.find((e) => e.id === wanted);
    if (!ep) {
      reply.code(404).send({ error: `unknown endpoint: ${wanted}` });
      return;
    }
    const cached = v2Cache.get(ep.id);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
      reply.send(cached.value);
      return;
    }
    const nodes = ep.sites.flatMap((s) => s.nodes ?? []);
    let body: CephPayloadV2;
    try {
      body = await fetchCephData(ctx, { nodes, endpointId: ep.id });
    } catch (err) {
      ctx.logger.warn(`ceph v2 : données indisponibles (${(err as Error).message})`);
      body = emptyCephPayloadV2();
    }
    v2Cache.set(ep.id, { at: Date.now(), value: body });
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
    const empty: CephHistoryResponse = { days, binMs, generatedAt: Date.now(), health: [], pools: [] };
    if (!influxReady(ctx)) {
      reply.send(empty);
      return;
    }
    // Les tables legacy n'ont pas endpoint_id : un périmètre non prouvé
    // unique ne doit jamais lire un nœud partagé par deux endpoints.
    if (nodes.length === 0 || !hasUniqueEndpointCollectorMapping(ctx, ep.id, nodes)) {
      ctx.logger.warn(`ceph-history : lecture legacy refusée pour ${ep.id} (mapping ambigu ou vide)`);
      reply.send(empty);
      return;
    }
    const nodeFilter = ` AND node IN (${nodes.map((n) => `'${n.replace(/'/g, "''")}'`).join(', ')})`;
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

  /**
   * GET /api/ceph-history/v2?endpoint=&days=&cluster= — historique par FSID.
   * Sans cluster, chaque FSID a sa propre série dans clusters[] ; le top-level
   * reste vide si plusieurs clusters sont présents. Aucun AVG inter-clusters.
   */
  const v2HistCache = new Map<string, { at: number; value: CephHistoryResponseV2 }>();
  app.get('/api/ceph-history/v2', async (req, reply) => {
    const q = req.query as { endpoint?: string; days?: string; cluster?: string };
    const wanted = q.endpoint ?? ctx.config.defaultEndpointId ?? ctx.endpoints[0]?.id ?? '';
    const ep = ctx.endpoints.find((e) => e.id === wanted);
    if (!ep) {
      reply.code(404).send({ error: `unknown endpoint: ${wanted}` });
      return;
    }
    const cluster = q.cluster?.trim() || null;
    const daysRaw = Number(q.days);
    const days = Number.isFinite(daysRaw) ? Math.min(30, Math.max(1, Math.round(daysRaw))) : 7;
    const bin = days <= 1 ? '1 hour' : days <= 7 ? '3 hours' : '1 day';
    const binMs = days <= 1 ? 3_600_000 : days <= 7 ? 10_800_000 : 86_400_000;
    const key = `${ep.id}/${days}/${cluster ?? 'all'}`;
    const cached = v2HistCache.get(key);
    if (cached && Date.now() - cached.at < HISTORY_CACHE_TTL_MS) {
      reply.send(cached.value);
      return;
    }
    const generatedAt = Date.now();
    const emptyCluster = (clusterId: string): CephClusterHistoryResponse => ({
      days,
      binMs,
      generatedAt,
      health: [],
      pools: [],
      clusterId,
      errors: [],
    });
    const empty: CephHistoryResponseV2 = {
      days,
      binMs,
      generatedAt,
      health: [],
      pools: [],
      clusterId: cluster,
      clusters: cluster ? [emptyCluster(cluster)] : [],
      ambiguous: false,
      errors: [],
    };
    if (!influxReady(ctx)) {
      reply.send(empty);
      return;
    }
    const nodes = ep.sites.flatMap((s) => s.nodes ?? []);
    const nodeFilter = nodes.length > 0
      ? ` AND collector_node IN (${nodes.map((n) => sqlQuote(n)).join(', ')})`
      : '';
    const clusterFilter = cluster ? ` AND cluster_id = ${sqlQuote(cluster)}` : '';
    const window = `time >= now() - INTERVAL '${days} day${days > 1 ? 's' : ''}'${nodeFilter}${clusterFilter}`;
    const body: CephHistoryResponseV2 = { ...empty, errors: [] };
    const errors: string[] = [];
    const canUseUnscopedGlobal = hasUniqueEndpointCollectorMapping(ctx, ep.id, nodes);

    // Les deux populations sont lues explicitement, même si la première réussit.
    // Cela distingue les mesures taguées de celles qui n'ont pas endpoint_id.
    const healthScoped = await queryHistoryV2(
      ctx, 'ceph_health_v2', bin, window, ep.id, 'scoped', HEALTH_HISTORY_METRICS,
    );
    const healthUnscoped = await queryHistoryV2(
      ctx, 'ceph_health_v2', bin, window, ep.id, 'unscoped', HEALTH_HISTORY_METRICS,
    );
    const poolScoped = await queryHistoryV2(
      ctx, 'ceph_pool_v2', bin, window, ep.id, 'scoped', POOL_HISTORY_METRICS, true,
    );
    const poolUnscoped = await queryHistoryV2(
      ctx, 'ceph_pool_v2', bin, window, ep.id, 'unscoped', POOL_HISTORY_METRICS, true,
    );

    const rowCluster = (r: RawPointRow): string | null => {
      const id = String(r.cluster_id ?? cluster ?? 'unknown') || 'unknown';
      return cluster && id !== cluster ? null : id;
    };

    type HistoryResult = { rows: RawPointRow[]; error: string | null };
    const combineHistoryRows = (table: string, scoped: HistoryResult, unscoped: HistoryResult): RawPointRow[] => {
      let incomplete = false;
      if (scoped.error) {
        errors.push(`${table}: ${scoped.error}`);
        incomplete = true;
      }
      if (unscoped.error) {
        errors.push(`${table}: ${unscoped.error}`);
        incomplete = true;
      }

      // Les prédicats SQL sont la source de vérité. Le filtrage ci-dessous
      // protège aussi contre un shard ou un mock qui renverrait d'autres tags.
      const scopedRows = scoped.rows.filter((row) => String(row.endpoint_id ?? '') === ep.id);
      const otherScoped = scoped.rows.length - scopedRows.length;
      if (otherScoped > 0) {
        errors.push(`${otherScoped} ligne(s) d'historique d'autres endpoints ignorées (endpoint_id=${ep.id})`);
      }
      let unscopedRows = unscoped.rows.filter((row) => row.endpoint_id == null || String(row.endpoint_id).length === 0);
      const otherUnscoped = unscoped.rows.length - unscopedRows.length;
      if (otherUnscoped > 0) {
        errors.push(`${otherUnscoped} ligne(s) d'historique d'autres endpoints ignorées (endpoint_id IS NULL)`);
      }
      const acceptedUnscopedRows = unscopedRows.filter((row) =>
        canUseUnscopedGlobal || canUseUnscopedCephRow(ctx, ep.id, nodes, row),
      );
      const rejectedUnscoped = unscopedRows.length - acceptedUnscopedRows.length;
      if (rejectedUnscoped > 0) {
        incomplete = true;
        errors.push(`${rejectedUnscoped} ligne(s) sans endpoint_id ignorée(s) : mapping endpoint/collecteurs ambigu ou vide`);
      }
      unscopedRows = acceptedUnscopedRows;
      if (incomplete) {
        errors.push(`${table}: historique incomplet ; les valeurs concernées sont null`);
        // Conserver les bins/pool identities avec des valeurs null est plus
        // utile qu'une moyenne partielle, et reste explicitement incomplet.
        return [...scopedRows, ...unscopedRows].map((row) => ({ ...row, __history_metrics: '' }));
      }
      return [...scopedRows, ...unscopedRows];
    };

    const healthRows = combineHistoryRows('ceph_health_v2', healthScoped, healthUnscoped);
    const poolRows = combineHistoryRows('ceph_pool_v2', poolScoped, poolUnscoped);

    const healthRowsByCluster = new Map<string, RawPointRow[]>();
    for (const r of healthRows) {
      const clusterId = rowCluster(r);
      if (clusterId == null) continue;
      const rows = healthRowsByCluster.get(clusterId) ?? [];
      rows.push(r);
      healthRowsByCluster.set(clusterId, rows);
    }

    const poolRowsByCluster = new Map<string, RawPointRow[]>();
    for (const r of poolRows) {
      const clusterId = rowCluster(r);
      if (clusterId == null || !String(r.pool ?? '')) continue;
      const rows = poolRowsByCluster.get(clusterId) ?? [];
      rows.push(r);
      poolRowsByCluster.set(clusterId, rows);
    }
    const clusterIds = new Set<string>([...healthRowsByCluster.keys(), ...poolRowsByCluster.keys()]);
    if (cluster) clusterIds.add(cluster);
    const clusters: CephClusterHistoryResponse[] = [...clusterIds].sort().map((clusterId) => ({
      days,
      binMs,
      generatedAt,
      health: weightedHealthPoints(healthRowsByCluster.get(clusterId) ?? []),
      pools: weightedPoolPoints(poolRowsByCluster.get(clusterId) ?? []),
      clusterId,
      errors: [...errors],
    }));
    const selected = clusters.length === 1 ? clusters[0] : null;
    body.clusters = clusters;
    body.ambiguous = clusters.length > 1;
    body.clusterId = selected?.clusterId ?? null;
    body.health = selected?.health ?? [];
    body.pools = selected?.pools ?? [];
    body.errors = errors;
    body.generatedAt = Date.now();
    v2HistCache.set(key, { at: Date.now(), value: body });
    reply.send(body);
  });
}
