import type { CephHealthCheck, CephPayload } from '@prox4u/shared';
import { emptyCephPayload } from '@prox4u/shared';
import { influxTsToUnix, querySchemaTolerant, type SqlRow } from '../../core/influx.js';
import { fanOutQuery } from '../../core/influx-shards.js';
import type { AppContext } from '../../core/poller.js';

/**
 * Source de données Ceph (InfluxDB raw) — tables écrites par le script Telegraf
 * exec `prox4u-telegraf-ceph.sh` (CLI `ceph` sur le nœud mon, aucun exporter mgr).
 *
 * Chaque table est lue dans son propre try/catch (via `safe`) : une table
 * absente (collecte pas lancée, CephFS/RGW non déployés) ne fait pas perdre les
 * autres sections. Fenêtre 10 min (script ~60 s) ; dernier point par clé ; le
 * tag `node` est filtré sur les nœuds de l'endpoint (les tables Telegraf n'ont
 * pas de tag endpoint).
 */

function influxReady(ctx: AppContext): boolean {
  return !!ctx.influx && ctx.influx.enabled;
}

const WINDOW = "time >= now() - INTERVAL '10m'";

/** Dernier point par clé : garde la ligne la plus récente par tuple de tags. */
function latestByKey<T>(rows: SqlRow[], keyOf: (r: SqlRow) => string): T[] {
  const map = new Map<string, SqlRow>();
  for (const r of rows) {
    const k = keyOf(r);
    const prev = map.get(k);
    if (!prev || Number(r.time ?? 0) >= Number(prev.time ?? 0)) map.set(k, r);
  }
  return [...map.values()] as T[];
}

function num(v: unknown): number | null {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function str(v: unknown): string {
  return v == null ? '' : String(v);
}

function bool(v: unknown): boolean | null {
  if (v == null) return null;
  if (v === true || v === 1 || v === 'true' || v === '1') return true;
  if (v === false || v === 0 || v === 'false' || v === '0') return false;
  return null;
}

/** Requête tolérante au schéma ET à la table absente (dégradation douce). */
async function safe(
  ctx: AppContext,
  fullCols: string[],
  baseCols: string[],
  build: (cols: string[]) => string,
): Promise<SqlRow[]> {
  const run = (cols: string[]) => fanOutQuery<SqlRow>(ctx, 'raw', build(cols));
  try {
    return await querySchemaTolerant(run, fullCols, baseCols);
  } catch {
    return [];
  }
}

export interface CephFetchOptions {
  /** nœuds de l'endpoint (tag `node`) — vide = pas de filtre (repli documenté). */
  nodes: string[];
}

/** Payload Ceph complet pour un endpoint (toutes sections, dégradation douce). */
export async function fetchCephData(ctx: AppContext, opts: CephFetchOptions): Promise<CephPayload> {
  const out = emptyCephPayload();
  if (!influxReady(ctx)) return out;
  const nodeFilter =
    opts.nodes.length > 0
      ? `AND node IN (${opts.nodes.map((n) => `'${n.replace(/'/g, "''")}'`).join(', ')})`
      : '';

  // --- Santé globale ----------------------------------------------------------
  // NB : « flags » retiré de la requête principale — la colonne n'existe pas
  // si le cluster n'a JAMAIS eu de flags (HEALTH_OK constant) → la requête
  // complète échouait (« No field named flags ») et rétrogradait vers
  // baseCols (osd_total/pg_total perdus → « OSD 0/0 » à l'écran). Flags lus
  // à part, avec leur propre repli.
  const healthRows = latestByKey<SqlRow>(
    await safe(
      ctx,
      ['node', 'status', 'osd_total', 'osd_in', 'osd_out', 'pg_total', 'usage_pct', 'time'],
      ['node', 'status', 'time'],
      (cols) => `SELECT ${cols.join(', ')} FROM ceph_health WHERE ${WINDOW} ${nodeFilter} ORDER BY time DESC`,
    ),
    (r) => str(r.node),
  );
  const flagsRows = await safe(
    ctx,
    ['node', 'flags', 'time'],
    ['node', 'time'],
    (cols) => `SELECT ${cols.join(', ')} FROM ceph_health WHERE ${WINDOW} ${nodeFilter} ORDER BY time DESC`,
  );
  const flagsByNode = new Map<string, string>();
  for (const r of flagsRows) {
    if (r.node != null && !flagsByNode.has(str(r.node))) flagsByNode.set(str(r.node), str(r.flags));
  }
  const checkRows = await safe(
    ctx,
    ['node', 'code', 'severity', 'summary', 'time'],
    ['node', 'code', 'time'],
    (cols) => `SELECT ${cols.join(', ')} FROM ceph_check WHERE ${WINDOW} ${nodeFilter} ORDER BY time DESC`,
  );
  if (healthRows.length > 0) {
    const h = healthRows[0];
    const checks: CephHealthCheck[] = latestByKey<SqlRow>(checkRows, (r) => `${str(r.node)}/${str(r.code)}`).map((r) => ({
      code: str(r.code),
      severity: str(r.severity) === 'err' ? 'err' : 'warn',
      summary: str(r.summary),
    }));
    out.health = {
      status: str(h.status),
      checks,
      flags: (flagsByNode.get(str(h.node)) ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      osdTotal: num(h.osd_total) ?? 0,
      osdIn: num(h.osd_in) ?? 0,
      osdOut: num(h.osd_out) ?? 0,
      pgTotal: num(h.pg_total) ?? 0,
      usagePct: num(h.usage_pct),
      time: influxTsToUnix(h.time),
    };
  }

  // --- Monitors ----------------------------------------------------------------
  out.mons = latestByKey<SqlRow>(
    await safe(
      ctx,
      ['node', 'mon', 'rank', 'in_quorum', 'time'],
      ['node', 'mon', 'time'],
      (cols) => `SELECT ${cols.join(', ')} FROM ceph_mon WHERE ${WINDOW} ${nodeFilter} ORDER BY time DESC`,
    ),
    (r) => str(r.mon),
  ).map((r) => ({ mon: str(r.mon), rank: num(r.rank) ?? 0, inQuorum: bool(r.in_quorum) ?? false }));

  // --- OSDs (perf tolérante : colonnes absentes si `ceph osd perf` KO) ---------
  out.osds = latestByKey<SqlRow>(
    await safe(
      ctx,
      ['node', 'osd', 'host', 'usage_pct', 'weight', 'state', 'up', 'commit_ms', 'apply_ms', 'time'],
      ['node', 'osd', 'state', 'time'],
      (cols) => `SELECT ${cols.join(', ')} FROM ceph_osd WHERE ${WINDOW} ${nodeFilter} ORDER BY time DESC`,
    ),
    (r) => str(r.osd),
  ).map((r) => ({
    osd: num(r.osd) ?? 0,
    host: r.host == null ? null : str(r.host),
    usagePct: num(r.usage_pct),
    weight: num(r.weight),
    state: str(r.state) === 'in' || str(r.state) === 'out' ? (str(r.state) as 'in' | 'out') : 'unknown',
    up: bool(r.up),
    commitMs: num(r.commit_ms),
    applyMs: num(r.apply_ms),
  }));

  // --- PGs par état -------------------------------------------------------------
  out.pgs = latestByKey<SqlRow>(
    await safe(
      ctx,
      ['node', 'state', 'count', 'time'],
      ['node', 'state', 'time'],
      (cols) => `SELECT ${cols.join(', ')} FROM ceph_pg WHERE ${WINDOW} ${nodeFilter} ORDER BY time DESC`,
    ),
    (r) => str(r.state),
  ).map((r) => ({ state: str(r.state), count: num(r.count) ?? 0 }));

  // --- Pools (capacité/usage) ----------------------------------------------------
  out.pools = latestByKey<SqlRow>(
    await safe(
      ctx,
      ['node', 'pool', 'used_pct', 'used_bytes', 'total_bytes', 'objects', 'quota_max_objects', 'quota_max_bytes', 'time'],
      ['node', 'pool', 'time'],
      (cols) => `SELECT ${cols.join(', ')} FROM ceph_pool WHERE ${WINDOW} ${nodeFilter} ORDER BY time DESC`,
    ),
    (r) => str(r.pool),
  ).map((r) => ({
    pool: str(r.pool),
    usedPct: num(r.used_pct),
    usedBytes: num(r.used_bytes),
    totalBytes: num(r.total_bytes),
    objects: num(r.objects),
    quotaMaxObjects: num(r.quota_max_objects),
    quotaMaxBytes: num(r.quota_max_bytes),
  }));

  // --- I/O clients par pool ------------------------------------------------------
  out.io = latestByKey<SqlRow>(
    await safe(
      ctx,
      ['node', 'pool', 'read_bps', 'write_bps', 'ops', 'time'],
      ['node', 'pool', 'time'],
      (cols) => `SELECT ${cols.join(', ')} FROM ceph_io WHERE ${WINDOW} ${nodeFilter} ORDER BY time DESC`,
    ),
    (r) => str(r.pool),
  ).map((r) => ({
    pool: str(r.pool),
    readBps: num(r.read_bps),
    writeBps: num(r.write_bps),
    opsPerSec: num(r.ops),
  }));

  // --- Réseaux configurés (quasi-statique) ---------------------------------------
  out.nets = latestByKey<SqlRow>(
    await safe(
      ctx,
      ['node', 'scope', 'network', 'time'],
      ['node', 'scope', 'time'],
      (cols) => `SELECT ${cols.join(', ')} FROM ceph_net WHERE ${WINDOW} ${nodeFilter} ORDER BY time DESC`,
    ),
    (r) => `${str(r.node)}/${str(r.scope)}`,
  ).map((r) => ({
    scope: str(r.scope) === 'cluster' ? 'cluster' : 'public',
    network: str(r.network),
    node: r.node == null ? null : str(r.node),
  }));

  // --- Versions (quasi-statique) ---------------------------------------------------
  out.versions = latestByKey<SqlRow>(
    await safe(
      ctx,
      ['node', 'component', 'version', 'time'],
      ['node', 'component', 'time'],
      (cols) => `SELECT ${cols.join(', ')} FROM ceph_ver WHERE ${WINDOW} ${nodeFilter} ORDER BY time DESC`,
    ),
    (r) => str(r.component),
  ).map((r) => ({ component: str(r.component), version: str(r.version) }));

  // --- CephFS / RGW (sections optionnelles) ---------------------------------------
  out.fs = latestByKey<SqlRow>(
    await safe(
      ctx,
      ['node', 'fs', 'mds_count', 'status', 'time'],
      ['node', 'fs', 'time'],
      (cols) => `SELECT ${cols.join(', ')} FROM ceph_fs WHERE ${WINDOW} ${nodeFilter} ORDER BY time DESC`,
    ),
    (r) => str(r.fs),
  ).map((r) => ({ fs: str(r.fs), mdsCount: num(r.mds_count) ?? 0, status: str(r.status) }));

  out.rgw = latestByKey<SqlRow>(
    await safe(
      ctx,
      ['node', 'present', 'time'],
      ['node', 'time'],
      (cols) => `SELECT ${cols.join(', ')} FROM ceph_rgw WHERE ${WINDOW} ${nodeFilter} ORDER BY time DESC`,
    ),
    (r) => str(r.node),
  ).map((r) => ({ endpoint: str(r.node) }));

  const any =
    out.health != null ||
    out.mons.length > 0 ||
    out.osds.length > 0 ||
    out.pgs.length > 0 ||
    out.pools.length > 0 ||
    out.io.length > 0 ||
    out.nets.length > 0 ||
    out.versions.length > 0;
  out.source = any ? 'influx' : 'empty';
  return out;
}