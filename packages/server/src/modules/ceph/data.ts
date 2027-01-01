import type {
  CephClusterPayload,
  CephDataSection,
  CephHealthCheck,
  CephPayload,
  CephPayloadV2,
  PveStorage,
} from '@prox4u/shared';
import {
  buildCephPayloadV2,
  cephClusterStale,
  cephHealthCountersComplete,
  cephPgTone,
  emptyCephClusterPayload,
  emptyCephPayload,
} from '@prox4u/shared';
import { influxTsToUnix, querySchemaTolerant, type InfluxClient, type SqlRow } from '../../core/influx.js';
import { fanOutQueryDetailed } from '../../core/influx-shards.js';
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
// v2 élargit la fenêtre pour conserver un cluster stale dans clusters[]. Seul le
// dernier point par clé complet est retenu ; legacy reste strictement à 10 min.
const V2_WINDOW = "time >= now() - INTERVAL '1h'";

function rowTime(value: unknown): number {
  const n = Number(value ?? 0);
  if (Number.isFinite(n)) return n;
  if (value == null || value === '') return 0;
  const parsed = influxTsToUnix(value as string | number);
  return Number.isFinite(parsed) ? parsed : 0;
}

function rowTie(value: unknown): string {
  if (value == null || typeof value !== 'object') return String(value);
  const row = value as Record<string, unknown>;
  return JSON.stringify(Object.keys(row).sort().map((key) => [key, row[key]]));
}

/** Dernier point par clé ; v2 peut demander un tie-break déterministe à timestamp égal. */
function latestByKey<T>(
  rows: T[],
  keyOf: (r: T) => string,
  timeOf: (r: T) => unknown = (r) => (r as SqlRow).time,
  deterministicTie = false,
  tieRank?: (r: T) => number,
): T[] {
  const map = new Map<string, T>();
  for (const r of rows) {
    const k = keyOf(r);
    const prev = map.get(k);
    const time = rowTime(timeOf(r));
    const prevTime = prev == null ? 0 : rowTime(timeOf(prev));
    const betterTie = tieRank
      ? (() => {
          const rank = tieRank(r);
          const previousRank = prev == null ? -1 : tieRank(prev);
          return rank > previousRank || (rank === previousRank && rowTie(r) < rowTie(prev));
        })()
      : rowTie(r) < rowTie(prev);
    if (!prev || time > prevTime || (time === prevTime && (deterministicTie ? betterTie : true))) map.set(k, r);
  }
  return [...map.values()];
}

/** Dernier instantané par identité, en conservant les conflits à timestamp égal. */
function latestSnapshotsByKey<T>(
  rows: T[],
  keyOf: (r: T) => string,
  timeOf: (r: T) => unknown = (r) => (r as SqlRow).time,
): T[] {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  return [...groups.values()].flatMap((group) => {
    const latest = Math.max(...group.map((row) => rowTime(timeOf(row))));
    return group.filter((row) => rowTime(timeOf(row)) === latest);
  });
}

function num(v: unknown): number | null {
  if (v == null || (typeof v === 'string' && v.trim() === '')) return null;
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

function optionalStr(v: unknown): string | null {
  if (v == null) return null;
  const s = String(v);
  return s.length > 0 ? s : null;
}

function optionalCollector(v: unknown): string | null {
  if (v == null) return null;
  const s = String(v).trim();
  return s.length > 0 && s.toLowerCase() !== 'unknown' ? s : null;
}

function unixSeconds(v: unknown): number | null {
  if (v == null || v === '') return null;
  const n = influxTsToUnix(v as string | number);
  return Number.isFinite(n) && n > 0 ? n : null;
}

interface LegacyQueryResult {
  rows: SqlRow[];
  error: string | null;
}

/** Lecture legacy avec erreurs de shard conservées (jamais de OK partiel masqué). */
async function safeDetailed(
  ctx: AppContext,
  fullCols: string[],
  baseCols: string[],
  build: (cols: string[]) => string,
): Promise<LegacyQueryResult> {
  const runClient = async (client: InfluxClient, db: string): Promise<SqlRow[]> => {
    const run = (cols: string[]) => client.querySql<SqlRow>(db, build(cols));
    try {
      return await querySchemaTolerant(run, fullCols, baseCols);
    } catch (err) {
      if (missingTable((err as Error).message)) return [];
      throw err;
    }
  };
  const result = await fanOutQueryDetailed(ctx, 'raw', runClient);
  const errors = result.errors.map(({ client, clientIndex, error }) =>
    `${client.url ?? `client-${clientIndex + 1}`}: ${(error as Error).message}`,
  );
  return { rows: result.rows, error: errors.length > 0 ? errors.join('; ') : null };
}

export interface CephFetchOptions {
  /** nœuds de l'endpoint (`node` legacy, `collector_node` v2). */
  nodes: string[];
  /** endpoint Proxmox ; indispensable pour prouver le périmètre des lectures legacy. */
  endpointId?: string;
}

const LEGACY_SECTION_BY_TABLE: Record<string, CephDataSection> = {
  ceph_health: 'health', ceph_check: 'checks', ceph_mon: 'mons', ceph_osd: 'osds',
  ceph_pg: 'pgs', ceph_pool: 'pools', ceph_io: 'io', ceph_net: 'nets',
  ceph_ver: 'versions', ceph_fs: 'fs', ceph_rgw: 'rgw',
};
const LEGACY_DATA_SECTIONS: CephDataSection[] = [...new Set(Object.values(LEGACY_SECTION_BY_TABLE))].sort();

/** Payload Ceph legacy pour un endpoint (toutes sections, dégradation douce). */
export async function fetchCephLegacyData(ctx: AppContext, opts: CephFetchOptions): Promise<CephPayload> {
  const out = emptyCephPayload();
  if (!influxReady(ctx)) return out;
  const errors: string[] = [];
  const incompleteSections: CephDataSection[] = [];
  const sectionLastSuccess: Partial<Record<CephDataSection, number>> = {};
  let lastSuccess: number | null = null;
  const noteRows = (section: CephDataSection | undefined, rows: SqlRow[]): void => {
    if (!section) return;
    for (const row of rows) {
      const seconds = unixSeconds(row.time);
      if (seconds == null) continue;
      sectionLastSuccess[section] = Math.max(sectionLastSuccess[section] ?? 0, seconds);
      lastSuccess = Math.max(lastSuccess ?? 0, seconds);
    }
  };
  const endpointId = opts.endpointId?.trim() ?? '';
  // Les tables legacy n'ont pas de endpoint_id : seule une correspondance
  // endpoint ↔ nœuds prouvée unique permet de les lire sans mélange.
  if (opts.nodes.length === 0 || !endpointId ||
      !hasUniqueEndpointCollectorMapping(ctx, endpointId, opts.nodes)) {
    out.errors = ['ceph legacy: mapping endpoint/collecteurs ambigu ou vide ; lecture refusée'];
    out.incompleteSections = [...LEGACY_DATA_SECTIONS];
    return out;
  }
  const nodeFilter = `AND node IN (${opts.nodes.map((n) => `'${n.replace(/'/g, "''")}'`).join(', ')})`;
  const read = async (
    fullCols: string[],
    baseCols: string[],
    build: (cols: string[]) => string,
  ): Promise<SqlRow[]> => {
    const result = await safeDetailed(ctx, fullCols, baseCols, build);
    const table = build(fullCols).match(/FROM\s+([A-Za-z0-9_]+)/i)?.[1] ?? '';
    const section = LEGACY_SECTION_BY_TABLE[table];
    noteRows(section, result.rows);
    if (!result.error) return result.rows;
    if (section) incompleteSections.push(section);
    errors.push(`${table}: ${result.error}`);
    return result.rows;
  };

  // --- Santé globale ----------------------------------------------------------
  // NB : « flags » retiré de la requête principale — la colonne n'existe pas
  // si le cluster n'a JAMAIS eu de flags (HEALTH_OK constant) → la requête
  // complète échouait (« No field named flags ») et rétrogradait vers
  // baseCols (osd_total/pg_total perdus → « OSD 0/0 » à l'écran). Flags lus
  // à part, avec leur propre repli.
  const healthRows = latestSnapshotsByKey<SqlRow>(
    await read(
      ['node', 'status', 'osd_total', 'osd_in', 'osd_out', 'pg_total', 'usage_pct', 'time'],
      ['node', 'status', 'time'],
      (cols) => `SELECT ${cols.join(', ')} FROM ceph_health WHERE ${WINDOW} ${nodeFilter} ORDER BY time DESC`,
    ),
    (r) => str(r.node),
  );
  const flagsRows = await read(
    ['node', 'flags', 'time'],
    ['node', 'time'],
    (cols) => `SELECT ${cols.join(', ')} FROM ceph_health WHERE ${WINDOW} ${nodeFilter} ORDER BY time DESC`,
  );
  const flagsByNode = new Map<string, string>();
  for (const r of flagsRows) {
    if (r.node != null && !flagsByNode.has(str(r.node))) flagsByNode.set(str(r.node), str(r.flags));
  }
  const checkRows = await read(
    ['node', 'code', 'severity', 'summary', 'time'],
    ['node', 'code', 'time'],
    (cols) => `SELECT ${cols.join(', ')} FROM ceph_check WHERE ${WINDOW} ${nodeFilter} ORDER BY time DESC`,
  );
  if (healthRows.length > 0) {
    const checks: CephHealthCheck[] = latestByKey<SqlRow>(checkRows, (r) => `${str(r.node)}/${str(r.code)}`).map((r) => ({
      code: str(r.code),
      severity: str(r.severity) === 'err' ? 'err' : 'warn',
      summary: str(r.summary),
    }));
    const candidates = healthRows.map((row) => ({
      row,
      status: optionalStr(row.status),
      rank: healthStatusRank(optionalStr(row.status)),
      counters: {
        osdTotal: num(row.osd_total), osdIn: num(row.osd_in),
        osdOut: num(row.osd_out), pgTotal: num(row.pg_total),
      },
    }));
    const worstRank = Math.max(...candidates.map((candidate) => candidate.rank));
    const hasUnknown = candidates.some((candidate) => candidate.rank === 0);
    const selected = [...candidates].sort((a, b) =>
      b.rank - a.rank || (rowTime(b.row.time) - rowTime(a.row.time)) ||
      str(a.row.node).localeCompare(str(b.row.node)),
    )[0];
    const status = worstRank === 0 || (worstRank === 1 && hasUnknown) ? null : selected.status;
    const counterFields = ['osdTotal', 'osdIn', 'osdOut', 'pgTotal'] as const;
    const countersAgree = candidates.every((candidate) => counterFields.every((field) =>
      candidate.counters[field] === candidates[0].counters[field],
    ));
    const countersComplete = candidates.every((candidate) => cephHealthCountersComplete(candidate.counters));
    const isOk = status?.toUpperCase() === 'HEALTH_OK';
    if (status && countersComplete && countersAgree && (!isOk || checks.length === 0)) {
      const counters = candidates[0].counters;
      const usageValues = candidates.map((candidate) => num(candidate.row.usage_pct))
        .filter((value): value is number => value != null);
      out.health = {
        status,
        checks,
        flags: uniqueSorted([...flagsByNode.values()].flatMap(flagsOf)),
        osdTotal: counters.osdTotal!,
        osdIn: counters.osdIn!,
        osdOut: counters.osdOut!,
        pgTotal: counters.pgTotal!,
        usagePct: usageValues.length > 0 ? Math.max(...usageValues) : null,
        time: unixSeconds(selected.row.time),
      };
    } else {
      // Le contrat legacy ne permet pas de représenter des compteurs null ou
      // contradictoires : masquer la santé plutôt que choisir healthRows[0].
      incompleteSections.push('health');
      errors.push('ceph_health: statut ou compteurs manquants/incohérents entre collecteurs');
    }
  }

  // --- Monitors ----------------------------------------------------------------
  out.mons = latestByKey<SqlRow>(
    await read(
      ['node', 'mon', 'rank', 'in_quorum', 'time'],
      ['node', 'mon', 'time'],
      (cols) => `SELECT ${cols.join(', ')} FROM ceph_mon WHERE ${WINDOW} ${nodeFilter} ORDER BY time DESC`,
    ),
    (r) => str(r.mon),
  ).map((r) => ({ mon: str(r.mon), rank: num(r.rank), inQuorum: bool(r.in_quorum) }));

  // --- OSDs (perf tolérante : colonnes absentes si `ceph osd perf` KO) ---------
  // D'abord le dernier instantané de chaque nœud/OSD, puis une fusion prudente
  // entre nœuds. latestByKey(osd) seul pouvait effacer un out par un in.
  const osdRows = latestSnapshotsByKey<SqlRow>(
    await read(
      ['node', 'osd', 'host', 'usage_pct', 'weight', 'state', 'up', 'commit_ms', 'apply_ms', 'time'],
      ['node', 'osd', 'state', 'time'],
      (cols) => `SELECT ${cols.join(', ')} FROM ceph_osd WHERE ${WINDOW} ${nodeFilter} ORDER BY time DESC`,
    ),
    (r) => v2Key(str(r.node), str(r.osd)),
  );
  const osdGroups = new Map<string, SqlRow[]>();
  for (const row of osdRows) {
    const osd = num(row.osd);
    if (osd == null) {
      incompleteSections.push('osds');
      errors.push('ceph_osd: identifiant OSD manquant');
      continue;
    }
    const key = String(osd);
    const group = osdGroups.get(key) ?? [];
    group.push(row);
    osdGroups.set(key, group);
  }
  out.osds = [...osdGroups.entries()].map(([key, rows]) => {
    const hosts = uniqueSorted(rows.map((row) => row.host == null || str(row.host) === 'unknown' ? null : str(row.host)));
    const states = rows.map((row) => str(row.state));
    const ups = rows.map((row) => bool(row.up));
    const usages = rows.map((row) => num(row.usage_pct));
    const knownUsages = usages.filter((value): value is number => value != null);
    const conflicting = rows.length > 1 && (
      new Set(states).size > 1 || new Set(ups).size > 1 || new Set(usages).size > 1 || hosts.length > 1 ||
      new Set(rows.map((row) => num(row.weight))).size > 1 ||
      new Set(rows.map((row) => num(row.commit_ms))).size > 1 ||
      new Set(rows.map((row) => num(row.apply_ms))).size > 1
    );
    if (conflicting) {
      incompleteSections.push('osds');
      errors.push(`ceph_osd: conflits entre collecteurs pour osd.${key}`);
    }
    const host = hosts.length === 1 ? hosts[0] : null;
    const state: 'in' | 'out' | 'unknown' = states.includes('out') ? 'out' : states.every((value) => value === 'in') ? 'in' : 'unknown';
    const up = ups.some((value) => value === false) ? false : ups.every((value) => value === true) ? true : null;
    const commonNumber = (field: string): number | null => {
      const values = rows.map((row) => num(row[field]));
      return values.every((value) => value === values[0]) ? values[0] : null;
    };
    return {
      osd: Number(key),
      host,
      osdHost: host,
      usagePct: conflicting ? null : knownUsages.length > 0 ? knownUsages[0] : null,
      weight: commonNumber('weight'),
      state,
      up,
      commitMs: commonNumber('commit_ms'),
      applyMs: commonNumber('apply_ms'),
    };
  }).sort((a, b) => a.osd - b.osd);

  // --- PGs par état -------------------------------------------------------------
  out.pgs = latestByKey<SqlRow>(
    await read(
      ['node', 'state', 'count', 'time'],
      ['node', 'state', 'time'],
      (cols) => `SELECT ${cols.join(', ')} FROM ceph_pg WHERE ${WINDOW} ${nodeFilter} ORDER BY time DESC`,
    ),
    (r) => str(r.state),
  ).map((r) => ({ state: str(r.state), count: num(r.count) }));

  // --- Pools (capacité/usage) ----------------------------------------------------
  const poolRows = latestSnapshotsByKey<SqlRow>(
    await read(
      ['node', 'pool', 'used_pct', 'used_bytes', 'total_bytes', 'objects', 'quota_max_objects', 'quota_max_bytes', 'time'],
      ['node', 'pool', 'time'],
      (cols) => `SELECT ${cols.join(', ')} FROM ceph_pool WHERE ${WINDOW} ${nodeFilter} ORDER BY time DESC`,
    ),
    (r) => v2Key(str(r.node), str(r.pool)),
  );
  const poolGroups = new Map<string, SqlRow[]>();
  for (const row of poolRows) {
    const pool = optionalStr(row.pool);
    if (pool == null) {
      incompleteSections.push('pools');
      errors.push('ceph_pool: nom de pool manquant');
      continue;
    }
    const group = poolGroups.get(pool) ?? [];
    group.push(row);
    poolGroups.set(pool, group);
  }
  out.pools = [...poolGroups.entries()].map(([pool, rows]) => {
    const fields = ['used_pct', 'used_bytes', 'total_bytes', 'objects', 'quota_max_objects', 'quota_max_bytes'];
    const conflicting = rows.length > 1 && fields.some((field) =>
      new Set(rows.map((row) => num(row[field]))).size > 1,
    );
    if (conflicting) {
      incompleteSections.push('pools');
      errors.push(`ceph_pool: conflits entre collecteurs pour ${pool}`);
    }
    const commonNumber = (field: string): number | null => {
      const values = rows.map((row) => num(row[field]));
      return values.every((value) => value === values[0]) ? values[0] : null;
    };
    const usages = rows.map((row) => num(row.used_pct)).filter((value): value is number => value != null);
    return {
      pool,
      usedPct: conflicting ? null : usages.length > 0 ? usages[0] : null,
      usedBytes: commonNumber('used_bytes'),
      totalBytes: commonNumber('total_bytes'),
      objects: commonNumber('objects'),
      quotaMaxObjects: commonNumber('quota_max_objects'),
      quotaMaxBytes: commonNumber('quota_max_bytes'),
    };
  }).sort((a, b) => a.pool.localeCompare(b.pool));

  // --- I/O clients par pool ------------------------------------------------------
  out.io = latestByKey<SqlRow>(
    await read(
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
    await read(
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
    await read(
      ['node', 'component', 'version', 'time'],
      ['node', 'component', 'time'],
      (cols) => `SELECT ${cols.join(', ')} FROM ceph_ver WHERE ${WINDOW} ${nodeFilter} ORDER BY time DESC`,
    ),
    (r) => str(r.component),
  ).map((r) => ({ component: str(r.component), version: str(r.version) }));

  // --- CephFS / RGW (sections optionnelles) ---------------------------------------
  out.fs = latestByKey<SqlRow>(
    await read(
      ['node', 'fs', 'mds_count', 'status', 'time'],
      ['node', 'fs', 'time'],
      (cols) => `SELECT ${cols.join(', ')} FROM ceph_fs WHERE ${WINDOW} ${nodeFilter} ORDER BY time DESC`,
    ),
    (r) => str(r.fs),
  ).map((r) => ({ fs: str(r.fs), mdsCount: num(r.mds_count), status: optionalStr(r.status) }));

  out.rgw = latestByKey<SqlRow>(
    await read(
      ['node', 'present', 'time'],
      ['node', 'time'],
      (cols) => `SELECT ${cols.join(', ')} FROM ceph_rgw WHERE ${WINDOW} ${nodeFilter} ORDER BY time DESC`,
    ),
    (r) => str(r.node),
  ).map((r) => ({ endpoint: optionalStr(r.node) }));

  out.errors = [...new Set(errors)];
  const incomplete = [...new Set(incompleteSections)].sort();
  if (incomplete.length > 0) out.incompleteSections = incomplete;
  if (out.health?.status.toUpperCase() === 'HEALTH_OK' &&
      (incomplete.includes('health') || incomplete.includes('checks'))) {
    out.health = null;
  }
  const any =
    out.health != null ||
    out.mons.length > 0 ||
    out.osds.length > 0 ||
    out.pgs.length > 0 ||
    out.pools.length > 0 ||
    out.io.length > 0 ||
    out.nets.length > 0 ||
    out.versions.length > 0 ||
    out.fs.length > 0 ||
    out.rgw.length > 0;
  out.source = any ? 'influx' : 'empty';
  if (lastSuccess != null) out.lastSuccessAt = lastSuccess * 1000;
  if (Object.keys(sectionLastSuccess).length > 0) out.sectionLastSuccessAt = sectionLastSuccess;
  return out;
}

// ---------------------------------------------------------------------------
// Ceph v2 — multi-clusters / multi-collecteurs
// ---------------------------------------------------------------------------

interface V2Spec {
  table: string;
  fullCols: string[];
  baseCols: string[];
}

/**
 * Les tags d'identité v2 sont cluster_id et collector_node. endpoint_id est
 * optionnel : il n'est donc jamais une condition de lecture. Le filtre de nœuds
 * utilise collector_node, pas l'ancien tag node.
 */
const V2_SPECS: V2Spec[] = [
  {
    table: 'ceph_health_v2',
    fullCols: ['cluster_id', 'collector_node', 'status', 'flags', 'osd_total', 'osd_in', 'osd_out', 'pg_total', 'usage_pct', 'time'],
    baseCols: ['cluster_id', 'collector_node', 'status', 'time'],
  },
  {
    table: 'ceph_check_v2',
    fullCols: ['cluster_id', 'collector_node', 'code', 'severity', 'summary', 'time'],
    baseCols: ['cluster_id', 'collector_node', 'code', 'time'],
  },
  {
    table: 'ceph_mon_v2',
    fullCols: ['cluster_id', 'collector_node', 'mon', 'rank', 'in_quorum', 'time'],
    baseCols: ['cluster_id', 'collector_node', 'mon', 'time'],
  },
  {
    table: 'ceph_osd_v2',
    fullCols: ['cluster_id', 'collector_node', 'host', 'osd_host', 'osd_host_name', 'osd', 'usage_pct', 'weight', 'state', 'up', 'commit_ms', 'apply_ms', 'time'],
    baseCols: ['cluster_id', 'collector_node', 'osd', 'state', 'time'],
  },
  {
    table: 'ceph_pg_v2',
    fullCols: ['cluster_id', 'collector_node', 'state', 'count', 'time'],
    baseCols: ['cluster_id', 'collector_node', 'state', 'time'],
  },
  {
    table: 'ceph_pool_v2',
    fullCols: ['cluster_id', 'collector_node', 'host', 'pool', 'used_pct', 'used_bytes', 'raw_used_bytes', 'total_bytes', 'objects', 'quota_max_objects', 'quota_max_bytes', 'time'],
    baseCols: ['cluster_id', 'collector_node', 'pool', 'time'],
  },
  {
    table: 'ceph_io_v2',
    fullCols: ['cluster_id', 'collector_node', 'host', 'pool', 'read_bps', 'write_bps', 'ops', 'time'],
    baseCols: ['cluster_id', 'collector_node', 'pool', 'time'],
  },
  {
    table: 'ceph_net_v2',
    fullCols: ['cluster_id', 'collector_node', 'host', 'scope', 'network', 'time'],
    baseCols: ['cluster_id', 'collector_node', 'scope', 'network', 'time'],
  },
  {
    table: 'ceph_ver_v2',
    fullCols: ['cluster_id', 'collector_node', 'host', 'component', 'version', 'time'],
    baseCols: ['cluster_id', 'collector_node', 'component', 'time'],
  },
  {
    table: 'ceph_fs_v2',
    fullCols: ['cluster_id', 'collector_node', 'host', 'fs', 'mds_count', 'status', 'time'],
    baseCols: ['cluster_id', 'collector_node', 'fs', 'time'],
  },
  {
    table: 'ceph_rgw_v2',
    fullCols: ['cluster_id', 'collector_node', 'host', 'present', 'endpoint', 'health', 'status', 'time'],
    baseCols: ['cluster_id', 'collector_node', 'present', 'time'],
  },
];

const V2_SECTION_BY_TABLE: Record<string, CephDataSection> = {
  ceph_health_v2: 'health',
  ceph_check_v2: 'checks',
  ceph_mon_v2: 'mons',
  ceph_osd_v2: 'osds',
  ceph_pg_v2: 'pgs',
  ceph_pool_v2: 'pools',
  ceph_io_v2: 'io',
  ceph_net_v2: 'nets',
  ceph_ver_v2: 'versions',
  ceph_fs_v2: 'fs',
  ceph_rgw_v2: 'rgw',
};

interface V2QueryResult {
  rows: SqlRow[];
  error: string | null;
}

function missingColumn(message: string): string | null {
  const match = message.match(/No field named\s+['"`]?([A-Za-z_][A-Za-z0-9_]*)['"`]?/i);
  return match?.[1] ?? null;
}

/** Une table absente est une absence confirmée, pas une panne de lecture. */
function missingTable(message: string): boolean {
  return /cannot find table|relation\s+[^\s]+\s+does not exist|table\s+[^\s]+\s+does not exist|table\s+[^\s]+\s+not found|table not found/i.test(message);
}

async function safeV2(
  ctx: AppContext,
  spec: V2Spec,
  nodeFilter: string,
): Promise<V2QueryResult> {
  const required = new Set(['cluster_id', 'collector_node', 'time']);
  const minimal = ['cluster_id', 'collector_node', 'time'];
  const withEndpoint = (cols: string[]): string[] => cols.includes('endpoint_id') ? cols : [...cols, 'endpoint_id'];
  const base = withEndpoint(spec.baseCols);
  const runClient = async (client: InfluxClient, db: string): Promise<SqlRow[]> => {
    let cols = withEndpoint(spec.fullCols);
    const tried = new Set<string>();
    let lastError = 'requête non exécutée';
    // Le repli de schéma est fait PAR client : un shard ancien ne doit pas
    // empêcher les autres shards de répondre avec le schéma complet.
    for (let attempt = 0; attempt <= spec.fullCols.length + 2; attempt += 1) {
      const key = cols.join(',');
      if (tried.has(key)) break;
      tried.add(key);
      try {
        return await client.querySql<SqlRow>(db, `SELECT ${cols.join(', ')} FROM ${spec.table} WHERE ${V2_WINDOW} ${nodeFilter} ORDER BY time DESC`);
      } catch (err) {
        lastError = (err as Error).message;
        if (missingTable(lastError)) return [];
        if (!/No field named/i.test(lastError)) break;
        const missing = missingColumn(lastError);
        if (missing && cols.includes(missing) && !required.has(missing)) {
          cols = cols.filter((col) => col !== missing);
          continue;
        }
        if (missing && required.has(missing)) break;
        if (cols.join(',') !== base.join(',')) {
          cols = [...base];
          continue;
        }
        if (cols.join(',') !== minimal.join(',')) {
          cols = minimal;
          continue;
        }
        break;
      }
    }
    throw new Error(lastError);
  };
  const result = await fanOutQueryDetailed(ctx, 'raw', runClient);
  const errors = result.errors.map(({ client, clientIndex, error }) =>
    `${spec.table} [${client.url ?? `client-${clientIndex + 1}`}]: ${(error as Error).message}`,
  );
  return { rows: result.rows, error: errors.length > 0 ? errors.join('; ') : null };
}

/** Mapping endpoint → collecteurs prouvé unique et non vide pour les lignes sans endpoint_id. */
export function hasUniqueEndpointCollectorMapping(
  ctx: AppContext,
  endpointId: string,
  nodes: string[],
): boolean {
  const requested = [...new Set(nodes.filter((node) => node.length > 0))];
  if (requested.length === 0 || !ctx.endpoints.some((ep) => ep.id === endpointId)) return false;
  const requestedSet = new Set(requested);
  for (const ep of ctx.endpoints) {
    if (ep.id === endpointId) continue;
    const otherNodes = [...new Set(ep.sites.flatMap((site) => site.nodes ?? []))];
    if (otherNodes.length === 0) return false;
    if (otherNodes.some((node) => requestedSet.has(node))) return false;
  }
  return true;
}

/**
 * Preuve locale pour une ligne non scopée quand le mapping global est ambigu.
 * Le collecteur doit appartenir à l'endpoint demandé et à aucun autre endpoint
 * avec une topologie connue. Une topologie autre endpoint vide reste ambiguë.
 */
export function canUseUnscopedCephRow(
  ctx: AppContext,
  endpointId: string,
  nodes: string[],
  row: { collector_node?: unknown },
): boolean {
  if (!endpointId) return true;
  const collector = optionalCollector(row.collector_node);
  if (!collector || nodes.length === 0) return false;
  const requested = ctx.endpoints.find((ep) => ep.id === endpointId);
  if (!requested) return false;
  const requestedNodes = new Set(requested.sites.flatMap((site) => site.nodes ?? []));
  if (!requestedNodes.has(collector)) return false;
  for (const ep of ctx.endpoints) {
    if (ep.id === endpointId) continue;
    const otherNodes = new Set(ep.sites.flatMap((site) => site.nodes ?? []));
    if (otherNodes.size === 0 || otherNodes.has(collector)) return false;
  }
  return true;
}

interface V2CollectorLastSuccessResult {
  values: Record<string, Record<string, number>>;
  error: string | null;
  ignoredUnscoped: number;
  ignoredUnscopedClusters: string[];
}

/** Derniers HEALTH sans borne 1 h : un collecteur muet reste visible comme stale. */
async function fetchV2CollectorLastSuccess(
  ctx: AppContext,
  opts: CephFetchOptions,
): Promise<V2CollectorLastSuccessResult> {
  const nodeFilter = opts.nodes.length > 0
    ? `AND collector_node IN (${opts.nodes.map((n) => `'${n.replace(/'/g, "''")}'`).join(', ')})`
    : '';
  const where = `WHERE 1=1 ${nodeFilter}`;
  const full = `SELECT cluster_id, collector_node, endpoint_id, MAX(time) AS last_success
                FROM ceph_health_v2 ${where}
                GROUP BY cluster_id, collector_node, endpoint_id`;
  const base = `SELECT cluster_id, collector_node, MAX(time) AS last_success
                FROM ceph_health_v2 ${where}
                GROUP BY cluster_id, collector_node`;
  const result = await fanOutQueryDetailed(ctx, 'raw', async (client, db) => {
    try {
      return await client.querySql<SqlRow>(db, full);
    } catch (err) {
      const message = (err as Error).message;
      if (missingTable(message)) return [];
      if (/No field named/i.test(message) && /endpoint_id/i.test(message)) {
        return await client.querySql<SqlRow>(db, base);
      }
      throw err;
    }
  });
  const errors = result.errors.map(({ client, clientIndex, error }) =>
    `ceph_health_v2 dernière activité [${client.url ?? `client-${clientIndex + 1}`}]: ${(error as Error).message}`,
  );
  const endpointId = opts.endpointId?.trim() ?? '';
  const canUseUnscopedGlobal = !endpointId || hasUniqueEndpointCollectorMapping(ctx, endpointId, opts.nodes);
  const values: Record<string, Record<string, number>> = {};
  const ignoredUnscopedClusters = new Set<string>();
  let ignoredUnscoped = 0;
  for (const row of result.rows) {
    const clusterId = str(row.cluster_id).trim() || 'unknown';
    const rawEndpoint = row.endpoint_id == null ? '' : String(row.endpoint_id);
    if (endpointId && rawEndpoint && rawEndpoint !== endpointId) continue;
    if (endpointId && !rawEndpoint && !canUseUnscopedGlobal &&
        !canUseUnscopedCephRow(ctx, endpointId, opts.nodes, row)) {
      ignoredUnscoped += 1;
      ignoredUnscopedClusters.add(clusterId);
      continue;
    }
    const collector = optionalCollector(row.collector_node);
    const seconds = unixSeconds(row.last_success ?? row.time);
    if (collector == null || seconds == null) continue;
    const byCollector = values[clusterId] ?? {};
    byCollector[collector] = Math.max(byCollector[collector] ?? 0, seconds);
    values[clusterId] = byCollector;
  }
  return { values, error: errors.length > 0 ? errors.join('; ') : null, ignoredUnscoped, ignoredUnscopedClusters: [...ignoredUnscopedClusters] };
}

interface V2PresenceResult {
  hadV2: boolean;
  errors: string[];
  incompleteSections: CephDataSection[];
}

/**
 * Présence v2 sans borne temporelle, utilisée uniquement quand aucune ligne
 * récente n'a été trouvée. MAX(time) conserve une cardinalité bornée par
 * cluster/collecteur et évite de charger tout l'historique dans le process.
 */
async function fetchV2Presence(ctx: AppContext, opts: CephFetchOptions): Promise<V2PresenceResult> {
  const nodeFilter = opts.nodes.length > 0
    ? `AND collector_node IN (${opts.nodes.map((n) => `'${n.replace(/'/g, "''")}'`).join(', ')})`
    : '';
  const entries = await Promise.all(V2_SPECS.map(async (spec) => {
    const result = await fanOutQueryDetailed(ctx, 'raw', async (client, db) => {
      const full = `SELECT cluster_id, collector_node, endpoint_id, MAX(time) AS last_success
                    FROM ${spec.table} WHERE 1=1 ${nodeFilter}
                    GROUP BY cluster_id, collector_node, endpoint_id`;
      const base = `SELECT cluster_id, collector_node, MAX(time) AS last_success
                    FROM ${spec.table} WHERE 1=1 ${nodeFilter}
                    GROUP BY cluster_id, collector_node`;
      try {
        return await client.querySql<SqlRow>(db, full);
      } catch (err) {
        const message = (err as Error).message;
        if (missingTable(message)) return [];
        if (/No field named/i.test(message) && /endpoint_id/i.test(message)) {
          return await client.querySql<SqlRow>(db, base);
        }
        throw err;
      }
    });
    const errors = result.errors.map(({ client, clientIndex, error }) =>
      `${spec.table} présence [${client.url ?? `client-${clientIndex + 1}`}]: ${(error as Error).message}`,
    );
    return { spec, rows: result.rows, errors };
  }));
  const errors: string[] = [];
  const incompleteSections: CephDataSection[] = [];
  let hadV2 = false;
  for (const entry of entries) {
    errors.push(...entry.errors);
    const section = V2_SECTION_BY_TABLE[entry.spec.table];
    if (entry.errors.length > 0) {
      if (section) incompleteSections.push(section);
      continue;
    }
    if (entry.rows.length > 0) {
      hadV2 = true;
      if (section) {
        incompleteSections.push(section);
        errors.push(`${entry.spec.table}: données v2 hors fenêtre de lecture ; repli legacy désactivé`);
      }
    }
  }
  return { hadV2, errors: [...new Set(errors)], incompleteSections: [...new Set(incompleteSections)].sort() };
}

async function fetchV2Rows(
  ctx: AppContext,
  opts: CephFetchOptions,
): Promise<{
  rows: Record<string, SqlRow[]>;
  /** Erreurs visibles au niveau de la réponse, y compris celles d'un FSID. */
  errors: string[];
  /** Erreurs de lecture qui ne peuvent pas être attribué à un FSID. */
  globalErrors: string[];
  hadV2: boolean;
  /** Des lignes non scopées ont été ignorées : aucune projection top-level unique. */
  hasIgnoredUnscoped: boolean;
  incompleteSections: CephDataSection[];
  collectorLastSuccess: Record<string, Record<string, number>>;
  incompleteByCluster: Record<string, CephDataSection[]>;
  errorsByCluster: Record<string, string[]>;
}> {
  const nodeFilter = opts.nodes.length > 0
    ? `AND collector_node IN (${opts.nodes.map((n) => `'${n.replace(/'/g, "''")}'`).join(', ')})`
    : '';
  const entries = await Promise.all(V2_SPECS.map(async (spec) => {
    const result = await safeV2(ctx, spec, nodeFilter);
    return { table: spec.table, result };
  }));
  const rows: Record<string, SqlRow[]> = {};
  const errors: string[] = [];
  const globalErrors: string[] = [];
  const incompleteSections: CephDataSection[] = [];
  const incompleteByCluster: Record<string, CephDataSection[]> = {};
  const errorsByCluster: Record<string, string[]> = {};
  const ignoredSections = new Set<CephDataSection>();
  const endpointId = opts.endpointId?.trim() ?? '';
  const allRows = entries.flatMap((entry) => entry.result.rows);
  const canUseUnscopedGlobal = !endpointId || hasUniqueEndpointCollectorMapping(ctx, endpointId, opts.nodes);

  const addGlobalError = (message: string, section?: CephDataSection): void => {
    errors.push(message);
    globalErrors.push(message);
    if (section) incompleteSections.push(section);
  };
  const addClusterError = (
    clusterId: string,
    section: CephDataSection | undefined,
    message: string,
  ): void => {
    const id = clusterId.trim() || 'unknown';
    errors.push(message);
    if (section) {
      incompleteByCluster[id] = [...new Set([...(incompleteByCluster[id] ?? []), section])];
      ignoredSections.add(section);
    }
    errorsByCluster[id] = [...new Set([...(errorsByCluster[id] ?? []), message])];
  };

  const lastSuccess = await fetchV2CollectorLastSuccess(ctx, opts);
  if (lastSuccess.error) {
    // Une erreur de shard ne permet pas d'attribuer la panne à un FSID :
    // elle reste globale et interdit donc tout OK partiel.
    addGlobalError(lastSuccess.error, 'health');
  }
  if (lastSuccess.ignoredUnscoped > 0) {
    const message = `${lastSuccess.ignoredUnscoped} dernière(s) activité(s) sans endpoint_id ignorée(s) : mapping ambigu`;
    for (const clusterId of lastSuccess.ignoredUnscopedClusters) {
      addClusterError(clusterId, 'health', message);
    }
  }

  for (const { table, result } of entries) {
    const section = V2_SECTION_BY_TABLE[table];
    if (result.error) {
      addGlobalError(result.error, section);
    }
    let kept = result.rows;
    if (endpointId) {
      const unscoped = kept.filter((row) => row.endpoint_id == null || String(row.endpoint_id).length === 0);
      const scoped = kept.filter((row) => String(row.endpoint_id ?? '') === endpointId);
      const otherEndpoints = kept.length - unscoped.length - scoped.length;
      if (otherEndpoints > 0) {
        // Les lignes d'un autre endpoint ne sont pas une erreur du cluster
        // courant ; seule la réponse top-level doit le mentionner.
        errors.push(`${otherEndpoints} ligne(s) d'autres endpoints ignorées (endpoint_id=${endpointId})`);
      }
      const acceptedUnscoped: SqlRow[] = [];
      const rejectedUnscoped: SqlRow[] = [];
      for (const row of unscoped) {
        if (canUseUnscopedGlobal || canUseUnscopedCephRow(ctx, endpointId, opts.nodes, row)) {
          acceptedUnscoped.push(row);
        } else {
          rejectedUnscoped.push(row);
        }
      }
      if (rejectedUnscoped.length > 0) {
        const message = `${rejectedUnscoped.length} ligne(s) sans endpoint_id ignorée(s) : mapping endpoint/collecteurs ambigu ou vide`;
        const clusterIds = uniqueSorted(rejectedUnscoped.map((row) => str(row.cluster_id).trim() || 'unknown'));
        for (const clusterId of clusterIds) addClusterError(clusterId, section, message);
      }
      kept = [...scoped, ...acceptedUnscoped];
    }
    rows[table] = kept;
  }

  // Si aucune ligne acceptée ne reste, conserver le marqueur top-level pour
  // que l'absence de cluster ne soit pas présentée comme une absence confirmée.
  // Avec des clusters acceptés, les marqueurs restent sur leur FSID uniquement.
  const hasAcceptedRows = Object.values(rows).some((tableRows) => tableRows.length > 0) ||
    Object.keys(lastSuccess.values).length > 0;
  if (!hasAcceptedRows) {
    for (const section of ignoredSections) incompleteSections.push(section);
  }

  let hadV2 = allRows.length > 0 || Object.keys(lastSuccess.values).length > 0;
  if (!hadV2) {
    // Une ancienne ligne de n'importe quelle section v2 interdit le repli
    // legacy, même si elle est hors de la fenêtre de lecture courante.
    const presence = await fetchV2Presence(ctx, opts);
    for (const message of presence.errors) addGlobalError(message);
    incompleteSections.push(...presence.incompleteSections);
    hadV2 = presence.hadV2;
  }
  return {
    rows,
    errors: [...new Set(errors)],
    globalErrors: [...new Set(globalErrors)],
    hadV2,
    hasIgnoredUnscoped: ignoredSections.size > 0,
    incompleteSections: [...new Set(incompleteSections)].sort(),
    collectorLastSuccess: lastSuccess.values,
    incompleteByCluster,
    errorsByCluster,
  };
}

interface V2Row {
  raw: SqlRow;
  clusterId: string;
  collector: string | null;
  host: string | null;
  time: number | null;
}

interface NormalizedV2Rows {
  health: V2Row[];
  checks: V2Row[];
  mons: V2Row[];
  osds: V2Row[];
  pgs: V2Row[];
  pools: V2Row[];
  io: V2Row[];
  nets: V2Row[];
  versions: V2Row[];
  fs: V2Row[];
  rgw: V2Row[];
}

function normalizeV2Row(raw: SqlRow): V2Row {
  const clusterId = str(raw.cluster_id).trim() || 'unknown';
  const collector = optionalCollector(raw.collector_node ?? raw.node ?? raw.collector);
  // v2 distingue le collecteur (host éventuel ajouté par Telegraf) de l'hôte
  // qui porte l'OSD. osd_host_name est le champ stable des nouvelles mesures ;
  // osd_host reste lu pour les anciennes séries taguées. Le tag Telegraf host
  // peut être le nom du collecteur : il ne doit jamais devenir un hôte OSD.
  const host = optionalStr(raw.osd_host_name) ?? optionalStr(raw.osd_host);
  return {
    raw,
    clusterId,
    collector,
    host: host === 'unknown' ? null : host,
    time: unixSeconds(raw.time),
  };
}

function normalizeV2Rows(rows: Record<string, SqlRow[]>): NormalizedV2Rows {
  const normalize = (table: string): V2Row[] => (rows[table] ?? []).map(normalizeV2Row);
  return {
    health: normalize('ceph_health_v2'),
    checks: normalize('ceph_check_v2'),
    mons: normalize('ceph_mon_v2'),
    osds: normalize('ceph_osd_v2'),
    pgs: normalize('ceph_pg_v2'),
    pools: normalize('ceph_pool_v2'),
    io: normalize('ceph_io_v2'),
    nets: normalize('ceph_net_v2'),
    versions: normalize('ceph_ver_v2'),
    fs: normalize('ceph_fs_v2'),
    rgw: normalize('ceph_rgw_v2'),
  };
}

function v2Key(...parts: Array<string | number | null>): string {
  return JSON.stringify(parts);
}

function latestV2<T extends V2Row>(rows: T[], keyOf: (r: T) => string, tieRank?: (r: T) => number): T[] {
  return latestByKey(rows, keyOf, (r) => r.time, true, tieRank)
    .sort((a, b) => keyOf(a).localeCompare(keyOf(b)));
}

function latestCollectorSnapshots(rows: V2Row[]): V2Row[] {
  const byCollector = new Map<string, V2Row[]>();
  const snapshots: V2Row[] = [];
  for (const row of rows) {
    // Un collecteur inconnu n'est pas une identité : ne pas fusionner des
    // lignes inconnues entre elles, qui pourrait masquer un ERR par un OK.
    if (row.collector == null) {
      snapshots.push(row);
      continue;
    }
    const key = v2Key(row.clusterId, row.collector);
    const list = byCollector.get(key) ?? [];
    list.push(row);
    byCollector.set(key, list);
  }
  for (const list of byCollector.values()) {
    const latestTime = Math.max(...list.map((row) => row.time ?? 0));
    snapshots.push(...list.filter((row) => (row.time ?? 0) === latestTime));
  }
  return snapshots;
}

function freshSnapshots(rows: V2Row[], generatedAt: number): V2Row[] {
  return latestCollectorSnapshots(rows).filter((row) =>
    row.time != null && !cephClusterStale(row.time * 1000, generatedAt));
}

function latestV2Row(rows: V2Row[]): V2Row | null {
  const sorted = [...rows].sort((a, b) => {
    const byTime = (b.time ?? 0) - (a.time ?? 0);
    if (byTime !== 0) return byTime;
    return v2Key(a.collector, a.host, a.clusterId).localeCompare(v2Key(b.collector, b.host, b.clusterId));
  });
  return sorted[0] ?? null;
}

function uniqueSorted(values: Array<string | null>): string[] {
  return [...new Set(values.filter((v): v is string => v != null && v.length > 0))].sort();
}

function flagsOf(value: unknown): string[] {
  return (value == null ? '' : String(value))
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function clusterErrors(
  clusterId: string,
  rows: V2Row[],
  globalErrors: string[],
  specificErrors: string[] = [],
): string[] {
  const errors = [...globalErrors, ...specificErrors];
  if (clusterId === 'unknown') errors.push('cluster_id absent ou vide ; cluster regroupé sous unknown');
  if (rows.some((r) => r.collector == null)) errors.push(`collector_node absent pour ${clusterId}`);
  return [...new Set(errors)];
}

function healthStatusRank(status: string | null): number {
  const value = status?.toUpperCase();
  if (value === 'HEALTH_ERR') return 3;
  if (value === 'HEALTH_WARN') return 2;
  if (value === 'HEALTH_OK') return 1;
  return 0;
}

function healthFromV2(rows: V2Row[], checkRows: V2Row[], generatedAt: number): CephClusterPayload['health'] {
  // Un instantané par collecteur : un ancien check/état ne survit pas à une
  // résolution plus récente. Seuls les instantanés frais participent au worst.
  const candidates = freshSnapshots(rows, generatedAt);
  if (candidates.length === 0) return null;
  const ranked = candidates.map((row) => {
    const status = optionalStr(row.raw.status);
    return { row, status, rank: healthStatusRank(status) };
  });
  const worstRank = Math.max(...ranked.map((entry) => entry.rank));
  const hasUnknown = ranked.some((entry) => entry.rank === 0);
  const selected = [...ranked].sort((a, b) =>
    b.rank - a.rank ||
    (b.row.time ?? 0) - (a.row.time ?? 0) ||
    v2Key(a.row.collector, a.row.host).localeCompare(v2Key(b.row.collector, b.row.host)),
  )[0].row;
  const status = worstRank === 0 || (worstRank === 1 && hasUnknown) ? null : optionalStr(selected.raw.status);

  const healthTimes = new Map<string, number>();
  for (const row of candidates) {
    if (row.collector == null || row.time == null) continue;
    healthTimes.set(row.collector, Math.max(healthTimes.get(row.collector) ?? 0, row.time));
  }
  // Les checks plus anciens que le dernier HEALTH du collecteur sont résolus :
  // on ne les conserve pas. Une petite skew d'horodatage entre les deux tables
  // est tolérée, sans mélange avec un instantané d'il y a plusieurs minutes.
  const checkSnapshots = freshSnapshots(checkRows, generatedAt).filter((row) => {
    const healthTime = row.collector == null ? undefined : healthTimes.get(row.collector);
    return healthTime != null && (row.time ?? 0) + 5 >= healthTime;
  });
  const checksByCode = new Map<string, CephHealthCheck>();
  const checkTimes = new Map<string, number>();
  for (const row of checkSnapshots) {
    const code = optionalStr(row.raw.code);
    if (code == null) continue;
    const severity: CephHealthCheck['severity'] = str(row.raw.severity) === 'err' ? 'err' : 'warn';
    const previous = checksByCode.get(code);
    const time = row.time ?? 0;
    const previousTime = checkTimes.get(code) ?? -1;
    if (!previous || (severity === 'err' && previous.severity !== 'err') ||
        (severity === previous.severity && time >= previousTime)) {
      checksByCode.set(code, { code, severity, summary: str(row.raw.summary) });
      checkTimes.set(code, time);
    }
  }
  const checks = [...checksByCode.values()].sort((a, b) => a.code.localeCompare(b.code));

  // Ne jamais valider HEALTH_OK sur la seule ligne « worst » : un autre
  // collecteur peut avoir des compteurs absents ou contradictoires. Pour les
  // WARN/ERR, le statut mauvaise nouvelle reste exploitable, mais des compteurs
  // contradictoires sont exposed comme null plutôt que choisis au hasard.
  const counterRows = ranked.map((entry) => ({
    osdTotal: num(entry.row.raw.osd_total),
    osdIn: num(entry.row.raw.osd_in),
    osdOut: num(entry.row.raw.osd_out),
    pgTotal: num(entry.row.raw.pg_total),
  }));
  const counterFields = ['osdTotal', 'osdIn', 'osdOut', 'pgTotal'] as const;
  const countersAgree = counterRows.every((counters) => counterFields.every((field) =>
    counters[field] === counterRows[0][field],
  ));
  const countersComplete = counterRows.every((counters) => cephHealthCountersComplete(counters));
  const counters = countersAgree ? counterRows[0] : { osdTotal: null, osdIn: null, osdOut: null, pgTotal: null };
  const consistentStatus = status?.toUpperCase() === 'HEALTH_OK' &&
    (checks.length > 0 || !countersComplete || !countersAgree)
    ? null
    : status;
  const usageValues = ranked.map((entry) => num(entry.row.raw.usage_pct))
    .filter((value): value is number => value != null);
  return {
    status: consistentStatus,
    checks,
    flags: uniqueSorted(ranked.flatMap((entry) => flagsOf(entry.row.raw.flags))),
    ...counters,
    usagePct: usageValues.length > 0 ? Math.max(...usageValues) : null,
    time: selected.time,
  };
}

function monRank(row: V2Row): number {
  const quorum = bool(row.raw.in_quorum);
  return quorum === false ? 3 : quorum == null ? 2 : 1;
}

function osdRank(row: V2Row): number {
  if (row.raw.state === 'out' || bool(row.raw.up) === false) return 3;
  if (row.raw.state === 'unknown' || bool(row.raw.up) == null) return 2;
  return 1;
}

function pgRank(row: V2Row): number {
  const tone = cephPgTone(str(row.raw.state));
  return tone === 'crit' ? 3 : tone === 'warn' ? 2 : tone === 'unknown' ? 1 : 0;
}

function poolRank(row: V2Row): number {
  // Une mesure connue est préférable à une absence. Entre les instantanés frais
  // des collecteurs, la plus élevée est conservée pour ne pas masquer un usage
  // plus dégradé ; si toutes sont absentes, le résultat reste null.
  return num(row.raw.used_pct) ?? -1;
}

function monsFromV2(rows: V2Row[]): CephClusterPayload['mons'] {
  return latestV2(rows, (r) => v2Key(r.clusterId, 'mon', str(r.raw.mon)), monRank).flatMap((r) => {
    const mon = optionalStr(r.raw.mon);
    return mon == null ? [] : [{ mon, rank: num(r.raw.rank), inQuorum: bool(r.raw.in_quorum) }];
  });
}

function osdsFromV2(rows: V2Row[], generatedAt: number): CephClusterPayload['osds'] {
  // Identifier métier = (FSID, OSD). D'abord le dernier instantané de chaque
  // collecteur pour cet OSD, puis le pire état parmi les instantanés frais.
  const byOsd = new Map<string, V2Row[]>();
  for (const row of rows) {
    const key = v2Key(row.clusterId, str(row.raw.osd));
    const list = byOsd.get(key) ?? [];
    list.push(row);
    byOsd.set(key, list);
  }
  const output: CephClusterPayload['osds'] = [];
  for (const list of byOsd.values()) {
    const peers = latestCollectorSnapshots(list).filter((row) =>
      row.time != null && !cephClusterStale(row.time * 1000, generatedAt));
    if (peers.length === 0) continue;
    const selected = [...peers].sort((a, b) => osdRank(b) - osdRank(a))[0];
    const osd = num(selected.raw.osd);
    if (osd == null) continue;
    const hosts = uniqueSorted(peers.map((r) => r.host));
    const host = hosts.length === 1 ? hosts[0] : null;
    const worst = selected;
    const state = str(worst.raw.state);
    const upValues = peers.map((r) => bool(r.raw.up));
    const up = upValues.some((value) => value === false) ? false :
      upValues.length > 0 && upValues.every((value) => value === true) ? true : null;
    const usageValues = peers.map((r) => num(r.raw.usage_pct)).filter((value): value is number => value != null);
    output.push({
      osd,
      host,
      osdHost: host,
      usagePct: usageValues.length > 0 ? Math.max(...usageValues) : null,
      weight: num(worst.raw.weight),
      state: state === 'in' || state === 'out' ? state : 'unknown' as const,
      up,
      commitMs: num(worst.raw.commit_ms),
      applyMs: num(worst.raw.apply_ms),
    });
  }
  return output.sort((a, b) => a.osd - b.osd);
}

function pgsFromV2(rows: V2Row[], generatedAt: number): CephClusterPayload['pgs'] {
  // Un seul instantané PG par collecteur ; les anciens états résolus ne sont
  // plus conservés pendant toute la fenêtre de requête. Les compteurs sont
  // fusionnés seulement s'ils sont identiques et strictement positifs.
  const snapshots = freshSnapshots(rows, generatedAt);
  const byState = new Map<string, V2Row[]>();
  for (const row of snapshots) {
    const state = optionalStr(row.raw.state);
    if (state == null) continue;
    const group = byState.get(state) ?? [];
    group.push(row);
    byState.set(state, group);
  }
  return [...byState.entries()].map(([state, group]) => {
    const counts = group.map((row) => num(row.raw.count));
    const count = counts.length > 0 && counts.every((value) => value != null && value > 0 && value === counts[0])
      ? counts[0]
      : null;
    const selected = [...group].sort((a, b) => pgRank(b) - pgRank(a) || (b.time ?? 0) - (a.time ?? 0))[0];
    return { state: optionalStr(selected.raw.state) ?? state, count };
  }).sort((a, b) => a.state.localeCompare(b.state));
}

function poolsFromV2(rows: V2Row[], generatedAt: number): CephClusterPayload['pools'] {
  const byPool = new Map<string, V2Row[]>();
  for (const row of rows) {
    const key = v2Key(row.clusterId, str(row.raw.pool));
    const list = byPool.get(key) ?? [];
    list.push(row);
    byPool.set(key, list);
  }
  const output: CephClusterPayload['pools'] = [];
  for (const list of byPool.values()) {
    // Comme pour les OSD, ne pas laisser le collecteur le plus récent masquer
    // un autre collecteur qui signale un usage plus dégradé.
    const peers = latestCollectorSnapshots(list).filter((row) =>
      row.time != null && !cephClusterStale(row.time * 1000, generatedAt));
    if (peers.length === 0) continue;
    const pool = optionalStr(peers[0].raw.pool);
    if (pool == null) continue;
    const selected = [...peers].sort((a, b) =>
      poolRank(b) - poolRank(a) || (b.time ?? 0) - (a.time ?? 0))[0];
    const usageValues = peers.map((row) => num(row.raw.used_pct))
      .filter((value): value is number => value != null);
    output.push({
      pool,
      usedPct: usageValues.length > 0 ? Math.max(...usageValues) : null,
      usedBytes: num(selected.raw.used_bytes),
      totalBytes: num(selected.raw.total_bytes),
      rawUsedBytes: num(selected.raw.raw_used_bytes),
      objects: num(selected.raw.objects),
      quotaMaxObjects: num(selected.raw.quota_max_objects),
      quotaMaxBytes: num(selected.raw.quota_max_bytes),
    });
  }
  return output.sort((a, b) => a.pool.localeCompare(b.pool));
}

function ioFromV2(rows: V2Row[]): CephClusterPayload['io'] {
  return latestV2(rows, (r) => v2Key(r.clusterId, 'io', str(r.raw.pool))).flatMap((r) => {
    const pool = optionalStr(r.raw.pool);
    return pool == null ? [] : [{
      pool,
      readBps: num(r.raw.read_bps),
      writeBps: num(r.raw.write_bps),
      opsPerSec: num(r.raw.ops),
    }];
  });
}

function netsFromV2(rows: V2Row[], generatedAt: number): CephClusterPayload['nets'] {
  // Un réseau est propre à un collecteur et à un scope. Ne pas dédupliquer sur
  // la valeur : une ligne récente d'un collecteur ne doit pas masquer celle
  // d'un autre, ni faire survivir un ancien `unknown` à côté d'une valeur connue.
  const groups = new Map<string, V2Row[]>();
  for (const row of rows) {
    const scope = str(row.raw.scope);
    if (scope !== 'public' && scope !== 'cluster') continue;
    const key = v2Key(row.clusterId, row.collector ?? 'unknown', scope);
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  const output: CephClusterPayload['nets'] = [];
  for (const group of groups.values()) {
    const latestTime = Math.max(...group.map((row) => row.time ?? 0));
    const latest = group.filter((row) => (row.time ?? 0) === latestTime);
    const networks = uniqueSorted(latest.map((row) => optionalStr(row.raw.network) ?? 'unknown'));
    const stale = latestTime <= 0 || cephClusterStale(latestTime * 1000, generatedAt);
    // Un timestamp égal avec des valeurs différentes est ambigu : unknown.
    // Une donnée obsolète n'est jamais présentée comme une valeur courante.
    const network = stale || networks.length !== 1 ? 'unknown' : networks[0] ?? 'unknown';
    const first = latest[0]!;
    const scope = first.raw.scope === 'cluster' ? 'cluster' : 'public';
    output.push({ scope, network, node: first.collector });
  }
  return output.sort((a, b) => v2Key(a.node, a.scope).localeCompare(v2Key(b.node, b.scope)));
}

function versionsFromV2(rows: V2Row[]): CephClusterPayload['versions'] {
  return latestV2(rows, (r) => v2Key(r.clusterId, 'ver', str(r.raw.component), str(r.raw.version))).flatMap((r) => {
    const component = optionalStr(r.raw.component);
    const version = optionalStr(r.raw.version);
    return component == null || version == null ? [] : [{ component, version }];
  });
}

function fsFromV2(rows: V2Row[]): CephClusterPayload['fs'] {
  return latestV2(rows, (r) => v2Key(r.clusterId, 'fs', str(r.raw.fs))).flatMap((r) => {
    const fs = optionalStr(r.raw.fs);
    return fs == null ? [] : [{
      fs,
      mdsCount: num(r.raw.mds_count),
      status: optionalStr(r.raw.status),
    }];
  });
}

function rgwFromV2(rows: V2Row[]): CephClusterPayload['rgw'] {
  return latestV2(rows, (r) => v2Key(r.clusterId, 'rgw', str(r.raw.endpoint ?? r.raw.rgw))).flatMap((r) => [{
    endpoint: optionalStr(r.raw.endpoint ?? r.raw.rgw),
    health: optionalStr(r.raw.health),
    status: optionalStr(r.raw.status),
  }]);
}

export interface CephV2BuildMetadata {
  /** Dernier HEALTH par cluster/collecteur, y compris hors fenêtre 1 h (secondes). */
  collectorLastSuccess?: Record<string, Record<string, number>>;
  /** Sections incomplètes connues pour un FSID précis. */
  incompleteByCluster?: Record<string, CephDataSection[]>;
  /** Erreurs attribuables à un FSID précis, sans contamination des autres. */
  errorsByCluster?: Record<string, string[]>;
}

/** Construit les clusters depuis des lignes brutes, sans aucune requête I/O. */
export function buildCephClustersFromRows(
  rows: Record<string, SqlRow[]>,
  generatedAt = Date.now(),
  globalErrors: string[] = [],
  incompleteSections: CephDataSection[] = [],
  metadata: CephV2BuildMetadata = {},
): CephClusterPayload[] {
  const globalIncomplete = [...new Set(incompleteSections)];
  const normalized = normalizeV2Rows(rows);
  const allRows = Object.values(normalized).flat();
  const clusterIds = uniqueSorted([
    ...allRows.map((r) => r.clusterId),
    ...Object.keys(metadata.collectorLastSuccess ?? {}),
  ]);
  return clusterIds.map((clusterId) => {
    // Les erreurs de lecture globales sont conservées, mais une section
    // incomplète d'un FSID ne doit jamais marquer les autres clusters.
    const clusterIncomplete = [
      ...globalIncomplete,
      ...(metadata.incompleteByCluster?.[clusterId] ?? []),
    ];
    const clusterRows = allRows.filter((r) => r.clusterId === clusterId);
    const of = (section: keyof NormalizedV2Rows): V2Row[] => normalized[section].filter((r) => r.clusterId === clusterId);
    const lastSeen = metadata.collectorLastSuccess?.[clusterId] ?? {};
    const collectors = uniqueSorted([
      ...clusterRows.map((r) => r.collector ?? 'unknown'),
      ...Object.keys(lastSeen),
    ]);
    const osdRows = of('osds');
    const hosts = uniqueSorted(osdRows.map((r) => r.host));
    const lastSuccessAt = clusterRows.reduce<number | null>((latest, r) => {
      if (r.time == null) return latest;
      const ms = r.time * 1000;
      return latest == null ? ms : Math.max(latest, ms);
    }, Object.values(lastSeen).reduce<number | null>((latest, seconds) =>
      latest == null ? seconds * 1000 : Math.max(latest, seconds * 1000), null));
    const latest = latestV2Row(clusterRows);
    const latestOsd = latestV2Row(osdRows);
    const collectorLastSuccess = new Map<string, number>(
      Object.entries(lastSeen).map(([collector, seconds]) => [collector, seconds * 1000]),
    );
    const healthLastSuccess = new Map<string, number>(
      Object.entries(lastSeen).map(([collector, seconds]) => [collector, seconds * 1000]),
    );
    for (const row of clusterRows) {
      if (row.collector == null || row.time == null) continue;
      const ms = row.time * 1000;
      collectorLastSuccess.set(row.collector, Math.max(collectorLastSuccess.get(row.collector) ?? 0, ms));
    }
    for (const row of of('health')) {
      if (row.collector == null || row.time == null) continue;
      const ms = row.time * 1000;
      healthLastSuccess.set(row.collector, Math.max(healthLastSuccess.get(row.collector) ?? 0, ms));
    }
    const staleCollectors = collectors.filter((collector) =>
      cephClusterStale(collectorLastSuccess.get(collector) ?? null, generatedAt));
    const staleHealthCollectors = collectors.filter((collector) =>
      cephClusterStale(healthLastSuccess.get(collector) ?? null, generatedAt));
    const staleSectionCollectors = (section: 'osds' | 'pgs' | 'pools'): string[] => {
      const sectionRows = of(section);
      if (sectionRows.length === 0) return [];
      const fresh = freshSnapshots(sectionRows, generatedAt);
      return collectors.filter((collector) => !fresh.some((row) => row.collector === collector));
    };
    const staleOsdCollectors = staleSectionCollectors('osds');
    const stalePgCollectors = staleSectionCollectors('pgs');
    const stalePoolCollectors = staleSectionCollectors('pools');
    const errors = clusterErrors(
      clusterId,
      clusterRows,
      globalErrors,
      metadata.errorsByCluster?.[clusterId] ?? [],
    );
    for (const [section, stale] of [
      ['osds', staleOsdCollectors], ['pgs', stalePgCollectors], ['pools', stalePoolCollectors],
    ] as const) {
      if (stale.length > 0 || of(section).some((row) => row.collector == null)) {
        clusterIncomplete.push(section);
        errors.push(`section ${section} incomplète ou sans instantané frais pour ${stale.join(', ') || 'collecteur inconnu'}`);
      }
    }
    const pgRows = pgsFromV2(of('pgs'), generatedAt);
    if (pgRows.some((row) => row.count == null)) {
      clusterIncomplete.push('pgs');
      errors.push('section pgs incomplète : compteur absent, nul ou contradictoire');
    }
    const freshHealthRows = freshSnapshots(of('health'), generatedAt);
    const healthCounterRows = freshHealthRows.map((row) => ({
      osdTotal: num(row.raw.osd_total), osdIn: num(row.raw.osd_in),
      osdOut: num(row.raw.osd_out), pgTotal: num(row.raw.pg_total),
    }));
    const healthCountersAgree = healthCounterRows.every((counters) =>
      (['osdTotal', 'osdIn', 'osdOut', 'pgTotal'] as const).every((field) =>
        counters[field] === healthCounterRows[0]?.[field],
      ),
    );
    if (healthCounterRows.some((counters) => !cephHealthCountersComplete(counters)) || !healthCountersAgree) {
      clusterIncomplete.push('health');
      errors.push('section health incomplète : compteurs absents ou contradictoires');
    }
    const clusterIncompleteSorted = [...new Set(clusterIncomplete)].sort();
    const health = healthFromV2(of('health'), of('checks'), generatedAt);
    // HEALTH et checks sont deux lectures distinctes : un OK ne peut pas survivre
    // à un HEALTH ancien, à des checks incomplets ou à un collecteur inconnu.
    if ((staleHealthCollectors.length > 0 || clusterIncompleteSorted.includes('health') || clusterIncompleteSorted.includes('checks') ||
        of('health').some((row) => row.collector == null)) && health?.status?.toUpperCase() === 'HEALTH_OK') {
      health.status = null;
    }
    if (staleCollectors.length > 0) errors.push(`collecteur(s) sans échantillon frais : ${staleCollectors.join(', ')}`);
    if (staleHealthCollectors.length > 0) errors.push(`collecteur(s) sans HEALTH frais : ${staleHealthCollectors.join(', ')}`);
    return {
      ...emptyCephClusterPayload(clusterId, generatedAt),
      source: 'influx',
      collectorNode: latest?.collector ?? collectors[0] ?? null,
      collectorNodes: collectors,
      osdHost: latestOsd?.host ?? hosts[0] ?? null,
      osdHosts: hosts,
      lastSuccessAt,
      stale: cephClusterStale(lastSuccessAt, generatedAt) || staleCollectors.length > 0,
      errors,
      ...(clusterIncompleteSorted.length > 0 ? { incompleteSections: clusterIncompleteSorted } : {}),
      health,
      mons: monsFromV2(of('mons')),
      osds: osdsFromV2(osdRows, generatedAt),
      pgs: pgRows,
      pools: poolsFromV2(of('pools'), generatedAt),
      io: ioFromV2(of('io')),
      nets: netsFromV2(of('nets'), generatedAt),
      versions: versionsFromV2(of('versions')),
      fs: fsFromV2(of('fs')),
      rgw: rgwFromV2(of('rgw')),
    };
  });
}

function legacyToV2(
  legacy: CephPayload,
  generatedAt: number,
  errors: string[] = [],
): CephPayloadV2 {
  const allErrors = [...new Set([...errors, ...(legacy.errors ?? [])])];
  const incomplete = new Set<CephDataSection>(legacy.incompleteSections ?? []);
  const sectionTimes = legacy.sectionLastSuccessAt;
  const health: CephClusterPayload['health'] = legacy.health == null ? null : { ...legacy.health };
  const healthTime = legacy.health?.time ?? sectionTimes?.health ?? null;
  const lastSuccessAt = legacy.lastSuccessAt !== undefined
    ? legacy.lastSuccessAt
    : healthTime == null ? null : healthTime * 1000;
  let staleSection = false;

  if (sectionTimes) {
    const hasData: Record<CephDataSection, boolean> = {
      health: legacy.health != null,
      checks: (legacy.health?.checks.length ?? 0) > 0,
      mons: legacy.mons.length > 0,
      osds: legacy.osds.length > 0,
      pgs: legacy.pgs.length > 0,
      pools: legacy.pools.length > 0,
      io: legacy.io.length > 0,
      nets: legacy.nets.length > 0,
      versions: legacy.versions.length > 0,
      fs: legacy.fs.length > 0,
      rgw: legacy.rgw.length > 0,
    };
    for (const section of Object.keys(hasData) as CephDataSection[]) {
      if (!hasData[section]) continue;
      const seconds = sectionTimes[section];
      if (seconds == null || cephClusterStale(seconds * 1000, generatedAt)) {
        staleSection = true;
        incomplete.add(section);
        allErrors.push(`ceph legacy: section ${section} obsolète ou sans horodatage`);
      }
    }
  }
  if (health && healthTime != null && cephClusterStale(healthTime * 1000, generatedAt)) {
    health.status = null;
    incomplete.add('health');
    staleSection = true;
    allErrors.push('ceph legacy: HEALTH obsolète');
  }
  const incompleteSections = [...incomplete].sort();
  if (health?.status?.toUpperCase() === 'HEALTH_OK' &&
      (incomplete.has('health') || incomplete.has('checks') ||
       !cephHealthCountersComplete(health) || health.checks.length > 0)) {
    health.status = null;
  }
  const cluster: CephClusterPayload = {
    ...emptyCephClusterPayload('legacy', generatedAt),
    source: legacy.source,
    health,
    mons: legacy.mons,
    osds: legacy.osds,
    pgs: legacy.pgs,
    pools: legacy.pools,
    io: legacy.io,
    nets: legacy.nets,
    versions: legacy.versions,
    fs: legacy.fs,
    rgw: legacy.rgw,
    lastSuccessAt,
    stale: cephClusterStale(lastSuccessAt, generatedAt) || staleSection,
    errors: [...new Set(allErrors)],
    ...(incompleteSections.length > 0 ? { incompleteSections } : {}),
  };
  return buildCephPayloadV2([cluster], {
    generatedAt,
    source: legacy.source,
    mode: legacy.source === 'empty' && allErrors.length === 0 && incompleteSections.length === 0 ? 'empty' : 'legacy',
    errors: [...new Set(allErrors)],
    incompleteSections,
  });
}

/**
 * Payload Ceph v2 pour un endpoint. Si au moins une ligne v2 existe, aucune
 * table legacy n'est lue. Le repli legacy est marqué `clusterId='legacy'` et
 * n'est utilisé que si toutes les lectures v2 ont abouti sans ligne.
 *
 * Une erreur de lecture ne doit jamais apparaître comme une absence de Ceph :
 * on conserve une réponse v2 vide, avec les erreurs, et les sections concernées
 * sont inconnues. Cela évite notamment de masquer une panne InfluxDB par des
 * valeurs legacy plus anciennes.
 */
export async function fetchCephData(ctx: AppContext, opts: CephFetchOptions): Promise<CephPayloadV2> {
  const generatedAt = Date.now();
  if (!influxReady(ctx)) return legacyToV2(emptyCephPayload(), generatedAt);
  let v2: Awaited<ReturnType<typeof fetchV2Rows>>;
  try {
    v2 = await fetchV2Rows(ctx, opts);
  } catch (err) {
    const message = `ceph v2: ${(err as Error).message}`;
    v2 = {
      rows: {}, errors: [message], globalErrors: [message], hadV2: false, hasIgnoredUnscoped: false,
      incompleteSections: [], collectorLastSuccess: {}, incompleteByCluster: {}, errorsByCluster: {},
    };
  }
  const ambiguousIncomplete = v2.hasIgnoredUnscoped
    ? [...new Set(Object.values(v2.incompleteByCluster).flatMap((sections) => sections))]
    : [];
  if (v2.hadV2) {
    const clusters = buildCephClustersFromRows(v2.rows, generatedAt, v2.globalErrors, v2.incompleteSections, {
      collectorLastSuccess: v2.collectorLastSuccess,
      incompleteByCluster: v2.incompleteByCluster,
      errorsByCluster: v2.errorsByCluster,
    });
    return buildCephPayloadV2(clusters, {
      generatedAt,
      mode: 'v2',
      // Une ligne ignorée peut appartenir à un FSID absent de clusters[] :
      // ne pas mirrorer un seul FSID connu comme si la vue était exhaustive.
      ambiguous: v2.hasIgnoredUnscoped ? true : undefined,
      errors: v2.errors,
      incompleteSections: [...v2.incompleteSections, ...ambiguousIncomplete],
    });
  }
  if (v2.errors.length === 0) {
    const legacy = await fetchCephLegacyData(ctx, opts);
    return legacyToV2(legacy, generatedAt);
  }
  return buildCephPayloadV2([], {
    generatedAt,
    source: 'empty',
    mode: 'v2',
    ambiguous: v2.hasIgnoredUnscoped ? true : undefined,
    errors: v2.errors,
    incompleteSections: [...v2.incompleteSections, ...ambiguousIncomplete],
  });
}

/**
 * Complète les datastores RBD dont PVE ne fournit ni used ni total, uniquement
 * depuis une mesure ceph_pool_v2 fraîche, scopée et non ambiguë. La vue doit
 * contenir un seul FSID et un unique pool correspondant au datastore ; sinon
 * l'enrichissement est refusé plutôt que de choisir arbitrairement une capacité.
 */
export function enrichRbdStorageCapacities(
  storages: PveStorage[],
  payload: CephPayloadV2,
): PveStorage[] {
  if (payload.mode !== 'v2' || payload.ambiguous || payload.clusters.length !== 1) return storages;
  const cluster = payload.clusters[0];
  if (!cluster || cluster.stale || cluster.incompleteSections?.includes('pools')) return storages;
  const needed = storages.some((storage) =>
    storage.type === 'rbd' && storage.used == null && storage.total == null,
  );
  if (!needed) return storages;

  let changed = false;
  const enriched = storages.map((storage) => {
    // Ne jamais mélanger une capacité PVE partielle avec une capacité Ceph.
    if (storage.type !== 'rbd' || storage.used != null || storage.total != null) return storage;
    const matches = cluster.pools.filter((pool) => pool.pool === storage.storage);
    if (matches.length !== 1) return storage;
    const pool = matches[0];
    if (!pool) return storage;
    const used = pool.usedBytes;
    const total = pool.totalBytes;
    if (used == null || total == null || !Number.isFinite(used) || !Number.isFinite(total) ||
        total <= 0 || used < 0 || used > total) return storage;
    changed = true;
    return { ...storage, used, total };
  });
  return changed ? enriched : storages;
}

export interface CephRbdEnrichmentResult {
  storages: PveStorage[];
  /** Payload réutilisable par le health Ceph du même tick du poller. */
  payload: CephPayloadV2 | null;
  /** Occupation brute à propager dans datastore_metrics pour identifier la base de calcul. */
  rbdRawUsedBytes: Record<string, number>;
}

/** Enveloppe asynchrone : ne lance la lecture Ceph que si un RBD a réellement besoin d'une capacité. */
export async function enrichRbdStorageWithCeph(
  ctx: AppContext,
  opts: CephFetchOptions,
  storages: PveStorage[],
): Promise<CephRbdEnrichmentResult> {
  const needed = storages.some((storage) =>
    storage.type === 'rbd' && storage.used == null && storage.total == null,
  );
  if (!needed) return { storages, payload: null, rbdRawUsedBytes: {} };
  try {
    const payload = await fetchCephData(ctx, opts);
    const enriched = enrichRbdStorageCapacities(storages, payload);
    const rbdRawUsedBytes: Record<string, number> = {};
    if (payload.clusters.length === 1) {
      const cluster = payload.clusters[0];
      for (let index = 0; index < storages.length; index += 1) {
        if (enriched[index] === storages[index]) continue;
        const pool = cluster.pools.find((candidate) => candidate.pool === storages[index].storage);
        if (pool?.rawUsedBytes != null) rbdRawUsedBytes[storages[index].storage] = pool.rawUsedBytes;
      }
    }
    return { storages: enriched, payload, rbdRawUsedBytes };
  } catch {
    // Une panne Ceph ne doit pas bloquer le poll PVE ni inventer une capacité.
    return { storages, payload: null, rbdRawUsedBytes: {} };
  }
}
