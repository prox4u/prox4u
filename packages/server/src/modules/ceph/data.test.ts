import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildCephPayloadV2, type PveStorage } from '@prox4u/shared';
import type { SqlRow } from '../../core/influx.js';
import type { AppContext } from '../../core/poller.js';
import { canUseUnscopedCephRow, buildCephClustersFromRows, enrichRbdStorageCapacities, enrichRbdStorageWithCeph, fetchCephData, fetchCephLegacyData } from './data.js';

const T = '2026-12-31T00:00:00Z';
const LATER = '2026-12-31T00:01:00Z';

function multiClusterRows(): Record<string, SqlRow[]> {
  return {
    ceph_health_v2: [
      { cluster_id: 'fsid-a', collector_node: 'collector-a', status: 'HEALTH_OK', osd_total: 1, osd_in: 1, osd_out: 0, pg_total: 32, usage_pct: 10, time: T },
      { cluster_id: 'fsid-a', collector_node: 'collector-a2', status: 'HEALTH_OK', osd_total: 1, osd_in: 1, osd_out: 0, pg_total: 32, usage_pct: 10, time: T },
      { cluster_id: 'fsid-b', collector_node: 'collector-b', status: 'HEALTH_WARN', osd_total: 1, osd_in: 1, osd_out: 0, pg_total: 32, usage_pct: 20, time: T },
    ],
    ceph_osd_v2: [
      { cluster_id: 'fsid-a', collector_node: 'collector-a', osd_host_name: 'node-a', osd: 0, usage_pct: 10, state: 'in', up: 1, time: T },
      // Même OSID sur un second collecteur : la vue métier ne doit garder qu'un OSD.
      { cluster_id: 'fsid-a', collector_node: 'collector-a2', osd_host_name: 'node-a', osd: 0, usage_pct: 11, state: 'in', up: 1, time: T },
      // Ancien point du même tuple complet : seul le plus récent doit subsister.
      { cluster_id: 'fsid-a', collector_node: 'collector-a', osd_host_name: 'node-a', osd: 0, usage_pct: 99, state: 'out', up: 0, time: T },
      { cluster_id: 'fsid-a', collector_node: 'collector-a', osd_host_name: 'node-a', osd: 0, usage_pct: 12, state: 'in', up: 1, time: LATER },
      { cluster_id: 'fsid-b', collector_node: 'collector-b', osd_host_name: 'node-b', osd: 0, usage_pct: 20, state: 'in', up: 1, time: T },
    ],
    ceph_pool_v2: [
      { cluster_id: 'fsid-a', collector_node: 'collector-a', pool: 'lab-rbd', used_pct: 10, time: T },
      { cluster_id: 'fsid-a', collector_node: 'collector-a2', pool: 'lab-rbd', used_pct: 11, time: T },
      { cluster_id: 'fsid-b', collector_node: 'collector-b', pool: 'lab-rbd', used_pct: 20, time: T },
    ],
    ceph_mon_v2: [
      { cluster_id: 'fsid-a', collector_node: 'collector-a', mon: 'mon-a', rank: 1, in_quorum: 1, time: T },
      { cluster_id: 'fsid-a', collector_node: 'collector-a2', mon: 'mon-a', rank: 1, in_quorum: 1, time: T },
      { cluster_id: 'fsid-b', collector_node: 'collector-b', mon: 'mon-a', rank: 1, in_quorum: 1, time: T },
    ],
    ceph_fs_v2: [
      { cluster_id: 'fsid-a', collector_node: 'collector-a', fs: 'cephfs', mds_count: 2, time: T },
      { cluster_id: 'fsid-b', collector_node: 'collector-b', fs: 'cephfs', mds_count: 2, time: T },
    ],
    ceph_rgw_v2: [
      { cluster_id: 'fsid-a', collector_node: 'collector-a', present: 1, endpoint: 'https://rgw-a', time: T },
      { cluster_id: 'fsid-b', collector_node: 'collector-b', present: 1, endpoint: 'https://rgw-b', time: T },
    ],
  };
}

function fetchContext(
  querySql: (sql: string) => SqlRow[],
  sqlLog: string[] = [],
): AppContext {
  return {
    config: { defaultEndpointId: 'ep1' },
    endpoints: [{ id: 'ep1', sites: [{ id: 'site1', nodes: ['n1'] }] }],
    logger: { warn: () => {} },
    influx: {
      enabled: true,
      rawDb: 'raw',
      querySql: async (_db: string, sql: string) => {
        sqlLog.push(sql);
        return querySql(sql);
      },
    },
  } as unknown as AppContext;
}

describe('Ceph v2 multi-clusters', () => {
  beforeEach(() => {
    // Les fixtures sont datées de minuit : figer seulement Date évite que le
    // garde-fou de fraîcheur les considère obsolètes pendant les tests.
    vi.useFakeTimers({ now: new Date(T), toFake: ['Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('isole deux FSID avec les mêmes OSD, pool, mon, fs et rgw', () => {
    const clusters = buildCephClustersFromRows(multiClusterRows(), Date.parse(T));
    expect(clusters.map((c) => c.clusterId)).toEqual(['fsid-a', 'fsid-b']);
    const a = clusters.find((c) => c.clusterId === 'fsid-a')!;
    const b = clusters.find((c) => c.clusterId === 'fsid-b')!;
    // Le même (FSID, OSD) est dédupliqué entre collecteurs ; le point le plus
    // récent du collecteur principal est conservé.
    expect(a.osds).toHaveLength(1);
    expect(b.osds).toHaveLength(1);
    expect(a.osds.map((o) => o.osd)).toEqual([0]);
    expect(a.osds[0]).toMatchObject({ host: 'node-a', osdHost: 'node-a', usagePct: 12 });
    expect(a.pools).toHaveLength(1);
    expect(b.pools).toHaveLength(1);
    expect(a.mons).toHaveLength(1);
    expect(b.mons).toHaveLength(1);
    expect(a.fs).toHaveLength(1);
    expect(b.fs).toHaveLength(1);
    expect(a.rgw[0].endpoint).toBe('https://rgw-a');
    expect(b.rgw[0].endpoint).toBe('https://rgw-b');
    expect(a.collectorNodes).toEqual(['collector-a', 'collector-a2']);
    expect(a.lastSuccessAt).toBe(Date.parse(LATER));
  });

  it('conserve le dernier réseau de chaque collecteur sans masquer les valeurs', () => {
    const clusters = buildCephClustersFromRows({
      ceph_net_v2: [
        { cluster_id: 'fsid-a', collector_node: 'collector-a', scope: 'public', network: 'unknown', time: T },
        { cluster_id: 'fsid-a', collector_node: 'collector-a', scope: 'public', network: '192.168.1.0/24', time: LATER },
        { cluster_id: 'fsid-a', collector_node: 'collector-b', scope: 'public', network: 'unknown', time: T },
        { cluster_id: 'fsid-a', collector_node: 'collector-b', scope: 'public', network: '192.168.1.0/24', time: LATER },
      ],
    }, Date.parse(LATER));
    expect(clusters[0].nets).toEqual([
      { scope: 'public', network: '192.168.1.0/24', node: 'collector-a' },
      { scope: 'public', network: '192.168.1.0/24', node: 'collector-b' },
    ]);
  });

  it('met unknown pour des réseaux contradictoires ou obsolètes', () => {
    const conflict = buildCephClustersFromRows({
      ceph_net_v2: [
        { cluster_id: 'fsid-a', collector_node: 'collector-a', scope: 'public', network: '10.0.0.1/24', time: T },
        { cluster_id: 'fsid-a', collector_node: 'collector-a', scope: 'public', network: '10.0.0.2/24', time: T },
        { cluster_id: 'fsid-a', collector_node: 'collector-b', scope: 'public', network: '10.0.0.1/24', time: T },
      ],
    }, Date.parse(LATER));
    expect(conflict[0].nets).toEqual([
      { scope: 'public', network: 'unknown', node: 'collector-a' },
      { scope: 'public', network: '10.0.0.1/24', node: 'collector-b' },
    ]);

    const stale = buildCephClustersFromRows({
      ceph_net_v2: [
        { cluster_id: 'fsid-a', collector_node: 'collector-a', scope: 'public', network: '10.0.0.1/24', time: T },
      ],
    }, Date.parse('2026-12-31T01:00:00Z'));
    expect(stale[0].nets[0].network).toBe('unknown');
  });

  it('ne choisit jamais healthRows[0] quand plusieurs clusters existent', () => {
    const clusters = buildCephClustersFromRows(multiClusterRows(), Date.parse(T));
    const payload = buildCephPayloadV2(clusters, { generatedAt: Date.parse(T) });
    expect(payload.ambiguous).toBe(true);
    expect(payload.health).toBeNull();
    expect(payload.osds).toEqual([]);
    expect(payload.clusters.find((c) => c.clusterId === 'fsid-a')?.health?.status).toBe('HEALTH_OK');
    expect(payload.clusters.find((c) => c.clusterId === 'fsid-b')?.health?.status).toBe('HEALTH_WARN');
    expect(payload.source).toBe('influx');
  });

  it('tolère les champs manquants sans inventer de quorum, hôte ou compteur', () => {
    const clusters = buildCephClustersFromRows({
      ceph_health_v2: [{ cluster_id: 'fsid-a', collector_node: 'collector-a', status: 'HEALTH_OK', time: T }],
      ceph_mon_v2: [{ cluster_id: 'fsid-a', collector_node: 'collector-a', mon: 'mon-a', time: T }],
      ceph_osd_v2: [{ cluster_id: 'fsid-a', collector_node: 'collector-a', osd: 1, state: 'in', time: T }],
    }, Date.parse(T));
    const cluster = clusters[0];
    expect(cluster.health?.osdTotal).toBeNull();
    expect(cluster.health?.pgTotal).toBeNull();
    expect(cluster.mons[0]).toMatchObject({ rank: null, inQuorum: null });
    expect(cluster.osds[0]).toMatchObject({ host: null, up: null, usagePct: null });
    const payload = buildCephPayloadV2(clusters, { generatedAt: Date.parse(T) });
    expect(payload.health).toBeNull();
    expect(payload.clusters[0].health?.osdTotal).toBeNull();
  });

  it('ne convertit pas les chaînes vides en compteurs à zéro', () => {
    const clusters = buildCephClustersFromRows({
      ceph_health_v2: [{
        cluster_id: 'fsid-a', collector_node: 'collector-a', status: 'HEALTH_OK',
        osd_total: ' ', osd_in: '', osd_out: ' ', pg_total: '', usage_pct: ' ', time: T,
      }],
    }, Date.parse(T));
    expect(clusters[0].health).toMatchObject({
      status: null, osdTotal: null, osdIn: null, osdOut: null, pgTotal: null, usagePct: null,
    });
    expect(buildCephPayloadV2(clusters, { generatedAt: Date.parse(T) }).health).toBeNull();
  });

  it('masque la santé legacy si ses compteurs sont vides au lieu de fabriquer des zéros', async () => {
    const ctx = fetchContext((sql) => {
      if (/FROM ceph_health\s/.test(sql)) {
        return [{ node: 'n1', status: 'HEALTH_OK', osd_total: ' ', osd_in: 2, osd_out: 0, pg_total: 32, time: T }];
      }
      return [];
    });
    const body = await fetchCephLegacyData(ctx, { nodes: ['n1'], endpointId: 'ep1' });
    expect(body.health).toBeNull();
    expect(body.incompleteSections).toContain('health');
    expect(body.errors?.join(' ')).toContain('compteurs manquants');
  });

  it('masque un OK legacy avec compteurs à zéro ou incohérents', async () => {
    for (const counters of [
      { osd_total: 0, osd_in: 0, osd_out: 0, pg_total: 0 },
      { osd_total: 2, osd_in: 1, osd_out: 0, pg_total: 32 },
    ]) {
      const ctx = fetchContext((sql) => /FROM ceph_health\s/.test(sql)
        ? [{ node: 'n1', status: 'HEALTH_OK', ...counters, time: T }]
        : []);
      const body = await fetchCephLegacyData(ctx, { nodes: ['n1'], endpointId: 'ep1' });
      expect(body.health).toBeNull();
      expect(body.incompleteSections).toContain('health');
    }
  });

  it('n’utilise pas le tag Telegraf host comme hôte OSD', () => {
    const clusters = buildCephClustersFromRows({
      ceph_osd_v2: [{
        cluster_id: 'fsid-a', collector_node: 'collector-a', host: 'collector-a',
        osd: 0, state: 'in', up: 1, time: T,
      }],
    }, Date.parse(T));
    expect(clusters[0].osds[0].host).toBeNull();
    expect(clusters[0].osdHosts).toEqual([]);

    const fallback = buildCephClustersFromRows({
      ceph_osd_v2: [{
        cluster_id: 'fsid-a', collector_node: 'collector-a', host: 'collector-a',
        osd_host_name: '', osd_host: 'node-a', osd: 0, state: 'in', up: 1, time: T,
      }],
    }, Date.parse(T));
    expect(fallback[0].osds[0].host).toBe('node-a');
  });

  it('ne fusionne pas les collecteurs unknown et bloque leur OK', () => {
    const clusters = buildCephClustersFromRows({
      ceph_health_v2: [
        { cluster_id: 'fsid-a', collector_node: 'unknown', status: 'HEALTH_ERR', time: T },
        { cluster_id: 'fsid-a', collector_node: 'unknown', status: 'HEALTH_OK', time: LATER },
        { cluster_id: 'fsid-a', collector_node: 'collector-a', status: 'HEALTH_OK', time: LATER },
      ],
    }, Date.parse(LATER));
    expect(clusters[0].health?.status).toBe('HEALTH_ERR');
    expect(clusters[0].collectorNodes).toContain('unknown');
    expect(clusters[0].errors.join(' ')).toContain('collector_node absent');

    const onlyOk = buildCephClustersFromRows({
      ceph_health_v2: [
        { cluster_id: 'fsid-a', collector_node: 'unknown', status: 'HEALTH_OK', time: LATER },
        { cluster_id: 'fsid-a', collector_node: 'collector-a', status: 'HEALTH_OK', time: LATER },
      ],
    }, Date.parse(LATER));
    expect(onlyOk[0].health?.status).toBeNull();
    expect(onlyOk[0].stale).toBe(true);
  });

  it('ignore unknown dans les dernières activités de collecteurs', async () => {
    const ctx = fetchContext((sql) => {
      if (sql.includes('FROM ceph_health_v2') && sql.includes('MAX(time)')) {
        return [
          { cluster_id: 'fsid-a', collector_node: 'unknown', last_success: LATER },
          { cluster_id: 'fsid-a', collector_node: 'collector-a', last_success: LATER },
        ];
      }
      if (sql.includes('FROM ceph_health_v2')) {
        return [
          { cluster_id: 'fsid-a', collector_node: 'unknown', status: 'HEALTH_OK', time: LATER },
          { cluster_id: 'fsid-a', collector_node: 'collector-a', status: 'HEALTH_OK', time: LATER },
        ];
      }
      return [];
    });
    const body = await fetchCephData(ctx, { nodes: ['n1'], endpointId: 'ep1' });
    expect(body.clusters[0].collectorNodes).toContain('unknown');
    expect(body.clusters[0].stale).toBe(true);
    expect(body.clusters[0].errors.join(' ')).toContain('collector_node absent');
  });

  it('lit osd_host et ne laisse pas un collecteur OK masquer un collecteur ERR', () => {
    const clusters = buildCephClustersFromRows({
      ceph_health_v2: [
        { cluster_id: 'fsid-a', collector_node: 'collector-a', status: 'HEALTH_OK', osd_total: 1, osd_in: 1, osd_out: 0, pg_total: 1, time: T },
        { cluster_id: 'fsid-a', collector_node: 'collector-b', status: 'HEALTH_ERR', osd_total: 1, osd_in: 0, osd_out: 1, pg_total: 1, time: LATER },
      ],
      ceph_osd_v2: [
        { cluster_id: 'fsid-a', collector_node: 'collector-a', host: 'collector-a', osd_host: 'node-a', osd: 0, state: 'in', up: 1, time: T },
        { cluster_id: 'fsid-a', collector_node: 'collector-b', host: 'collector-b', osd_host: 'node-a', osd: 0, state: 'out', up: 0, time: T },
      ],
    }, Date.parse(LATER));
    const cluster = clusters[0];
    expect(cluster.health?.status).toBe('HEALTH_ERR');
    expect(cluster.osds).toHaveLength(1);
    expect(cluster.osds[0]).toMatchObject({ host: 'node-a', osdHost: 'node-a', state: 'out' });
  });

  it('à timestamp égal, une mesure de pool connue l’emporte sur une absence et le pire usage est conservé', () => {
    const clusters = buildCephClustersFromRows({
      ceph_pool_v2: [
        { cluster_id: 'fsid-a', collector_node: 'collector-a', pool: 'lab-rbd', time: T },
        { cluster_id: 'fsid-a', collector_node: 'collector-b', pool: 'lab-rbd', used_pct: 10, time: T },
        { cluster_id: 'fsid-a', collector_node: 'collector-c', pool: 'lab-rbd', used_pct: 42, time: T },
      ],
    }, Date.parse(T));
    expect(clusters[0].pools).toHaveLength(1);
    expect(clusters[0].pools[0].usedPct).toBe(42);
  });

  it('conserve le pire usage de pool frais même avec des timestamps différents', () => {
    const clusters = buildCephClustersFromRows({
      ceph_pool_v2: [
        { cluster_id: 'fsid-a', collector_node: 'collector-a', pool: 'lab-rbd', used_pct: 90, time: T },
        { cluster_id: 'fsid-a', collector_node: 'collector-b', pool: 'lab-rbd', used_pct: 10, time: LATER },
      ],
    }, Date.parse(LATER));
    expect(clusters[0].pools).toHaveLength(1);
    expect(clusters[0].pools[0].usedPct).toBe(90);
  });

  it('marque un collecteur muet et retire un OK global fondé sur des données anciennes', () => {
    const fresh = '2026-12-31T00:19:00Z';
    const clusters = buildCephClustersFromRows({
      ceph_health_v2: [
        { cluster_id: 'fsid-a', collector_node: 'collector-old', status: 'HEALTH_OK', time: T },
        { cluster_id: 'fsid-a', collector_node: 'collector-fresh', status: 'HEALTH_OK', time: fresh },
      ],
    }, Date.parse('2026-12-31T00:20:00Z'));
    expect(clusters[0].stale).toBe(true);
    expect(clusters[0].health?.status).toBeNull();
    expect(clusters[0].errors.join(' ')).toContain('collector-old');
  });

  it('fetchCephData privilégie v2 et ne lit pas les tables legacy quand v2 existe', async () => {
    const sqlLog: string[] = [];
    const ctx = fetchContext((sql) => {
      if (sql.includes('FROM ceph_health_v2')) {
        return [{ cluster_id: 'fsid-a', collector_node: 'collector-a', status: 'HEALTH_OK', osd_total: 1, osd_in: 1, osd_out: 0, pg_total: 32, time: T }];
      }
      if (sql.includes('FROM ceph_osd_v2')) {
        return [{ cluster_id: 'fsid-a', collector_node: 'collector-a', osd_host_name: 'node-a', osd: 0, state: 'in', time: T }];
      }
      // Une ligne legacy serait visible si le repli était incorrectement mélangé.
      if (/FROM ceph_health\s/.test(sql)) {
        return [{ node: 'n1', status: 'HEALTH_ERR', osd_total: 99, time: T }];
      }
      return [];
    }, sqlLog);
    const body = await fetchCephData(ctx, { nodes: ['n1'], endpointId: 'ep1' });
    expect(body.mode).toBe('v2');
    expect(body.clusters).toHaveLength(1);
    expect(body.clusters[0].health?.status).toBe('HEALTH_OK');
    expect(body.clusters[0].osds).toHaveLength(1);
    expect(sqlLog.some((sql) => /FROM ceph_health\s/.test(sql))).toBe(false);
    expect(sqlLog.some((sql) => sql.includes('collector_node IN'))).toBe(true);
  });

  it('une colonne v2 absente ne fait pas perdre les autres mesures', async () => {
    const ctx = fetchContext((sql) => {
      if (sql.includes('FROM ceph_health_v2') && sql.includes('flags')) {
        throw new Error('No field named flags');
      }
      if (sql.includes('FROM ceph_health_v2')) {
        return [{ cluster_id: 'fsid-a', collector_node: 'collector-a', status: 'HEALTH_OK', osd_total: 3, osd_in: 2, osd_out: 1, pg_total: 32, usage_pct: 10, time: T }];
      }
      return [];
    });
    const body = await fetchCephData(ctx, { nodes: ['n1'], endpointId: 'ep1' });
    expect(body.clusters[0].health).toMatchObject({ osdTotal: 3, osdIn: 2, osdOut: 1, pgTotal: 32, flags: [] });
  });

  it('filtre endpoint_id quand le tag est présent pour éviter les endpoints homonymes', async () => {
    const ctx = fetchContext((sql) => {
      if (sql.includes('FROM ceph_health_v2')) {
        return [
          { cluster_id: 'fsid-a', collector_node: 'n1', endpoint_id: 'ep1', status: 'HEALTH_OK', time: T },
          { cluster_id: 'fsid-b', collector_node: 'n1', endpoint_id: 'ep2', status: 'HEALTH_ERR', time: T },
        ];
      }
      return [];
    });
    const body = await fetchCephData(ctx, { nodes: ['n1'], endpointId: 'ep1' });
    expect(body.clusters.map((c) => c.clusterId)).toEqual(['fsid-a']);
    expect(body.errors.join(' ')).toContain("d'autres endpoints");

    const otherOnly = fetchContext((sql) => sql.includes('FROM ceph_health_v2')
      ? [{ cluster_id: 'fsid-b', collector_node: 'n1', endpoint_id: 'ep2', status: 'HEALTH_ERR', time: T }]
      : []);
    const empty = await fetchCephData(otherOnly, { nodes: ['n1'], endpointId: 'ep1' });
    expect(empty.mode).toBe('v2');
    expect(empty.clusters).toEqual([]);
  });

  it('signale un shard partiel et retire un OK global sans masquer les lignes disponibles', async () => {
    const ctx = fetchContext((sql) => {
      if (sql.includes('FROM ceph_health_v2')) {
        return [{ cluster_id: 'fsid-a', collector_node: 'collector-a', status: 'HEALTH_OK', time: T }];
      }
      return [];
    });
    const global = ctx.influx!;
    const shard = {
      enabled: true,
      rawDb: 'raw',
      url: 'https://shard',
      querySql: async (_db: string, sql: string) => {
        if (sql.includes('FROM ceph_health_v2')) throw new Error('shard down');
        return [];
      },
    };
    ctx.influxShards = { all: () => [global, shard] } as never;
    const body = await fetchCephData(ctx, { nodes: ['n1'], endpointId: 'ep1' });
    expect(body.mode).toBe('v2');
    expect(body.clusters).toHaveLength(1);
    expect(body.clusters[0].health?.status).toBeNull();
    expect(body.clusters[0].incompleteSections).toContain('health');
    expect(body.errors.join(' ')).toContain('shard down');
  });

  it('applique le repli de schéma séparément sur chaque shard', async () => {
    const ctx = fetchContext((sql) => {
      if (sql.includes('FROM ceph_health_v2')) {
        return [{ cluster_id: 'fsid-a', collector_node: 'collector-global', status: 'HEALTH_OK', time: T }];
      }
      return [];
    });
    const global = ctx.influx!;
    const shard = {
      enabled: true,
      rawDb: 'raw',
      url: 'https://shard-old',
      querySql: async (_db: string, sql: string) => {
        if (sql.includes('FROM ceph_health_v2') && sql.includes('flags')) throw new Error('No field named flags');
        if (sql.includes('FROM ceph_health_v2')) {
          return [{ cluster_id: 'fsid-a', collector_node: 'collector-shard', status: 'HEALTH_OK', time: T }];
        }
        return [];
      },
    };
    ctx.influxShards = { all: () => [global, shard] } as never;
    const body = await fetchCephData(ctx, { nodes: ['n1'], endpointId: 'ep1' });
    expect(body.clusters[0].collectorNodes).toEqual(['collector-global', 'collector-shard']);
    expect(body.errors.join(' ')).not.toContain('No field named flags');
  });

  it('normalise un parc synthétique multi-FSID/multi-collecteurs sans doubler les entités', () => {
    const rows: Record<string, SqlRow[]> = {
      ceph_health_v2: [],
      ceph_osd_v2: [],
      ceph_pool_v2: [],
    };
    const clusterCount = 12;
    const collectorCount = 3;
    const osdCount = 32;
    for (let c = 0; c < clusterCount; c += 1) {
      const clusterId = `fsid-${c}`;
      for (let collector = 0; collector < collectorCount; collector += 1) {
        const collectorNode = `collector-${c}-${collector}`;
        rows.ceph_health_v2.push({
          cluster_id: clusterId,
          collector_node: collectorNode,
          status: c === 0 && collector === 1 ? 'HEALTH_ERR' : 'HEALTH_OK',
          osd_total: osdCount,
          osd_in: osdCount - 1,
          osd_out: 1,
          pg_total: 32,
          usage_pct: c + collector,
          time: T,
        });
        rows.ceph_pool_v2.push({
          cluster_id: clusterId,
          collector_node: collectorNode,
          pool: 'shared-pool-name',
          used_pct: c + collector,
          time: T,
        });
        for (let osd = 0; osd < osdCount; osd += 1) {
          rows.ceph_osd_v2.push({
            cluster_id: clusterId,
            collector_node: collectorNode,
            osd_host: `node-${c}`,
            osd,
            state: osd === 0 && collector === 1 ? 'out' : 'in',
            up: osd === 0 && collector === 1 ? 0 : 1,
            usage_pct: c + collector,
            time: T,
          });
        }
      }
    }
    const clusters = buildCephClustersFromRows(rows, Date.parse(LATER));
    expect(clusters).toHaveLength(clusterCount);
    for (let index = 0; index < clusterCount; index += 1) {
      // Le tri des identifiants est lexicographique (fsid-10 avant fsid-2) :
      // le test vérifie les valeurs par FSID, pas un ordre numérique inventé.
      const cluster = clusters.find((c) => c.clusterId === `fsid-${index}`)!;
      expect(cluster.collectorNodes).toHaveLength(collectorCount);
      expect(cluster.osds).toHaveLength(osdCount);
      expect(cluster.osds[0]).toMatchObject({ state: 'out', up: false });
      expect(cluster.pools).toHaveLength(1);
      expect(cluster.pools[0].usedPct).toBe(index + collectorCount - 1);
      expect(cluster.health?.status).toBe(index === 0 ? 'HEALTH_ERR' : 'HEALTH_OK');
    }
  });

  it('refuse toute lecture legacy quand nodes est vide', async () => {
    const sqlLog: string[] = [];
    const ctx = fetchContext(() => [{ node: 'n1', status: 'HEALTH_OK', osd_total: 2, osd_in: 2, osd_out: 0, pg_total: 32, time: T }], sqlLog);
    const body = await fetchCephLegacyData(ctx, { nodes: [], endpointId: 'ep1' });
    expect(body.health).toBeNull();
    expect(body.errors?.join(' ')).toContain('lecture refusée');
    expect(body.incompleteSections).toEqual(expect.arrayContaining(['health', 'osds', 'pools']));
    expect(sqlLog).toEqual([]);
  });

  it('refuse toute lecture legacy quand un nœud est partagé par deux endpoints', async () => {
    const sqlLog: string[] = [];
    const ctx = fetchContext(() => [{ node: 'n1', status: 'HEALTH_OK', osd_total: 2, osd_in: 2, osd_out: 0, pg_total: 32, time: T }], sqlLog);
    ctx.endpoints.push({ id: 'ep2', sites: [{ id: 'site2', nodes: ['n1'] }] } as never);
    const body = await fetchCephLegacyData(ctx, { nodes: ['n1'], endpointId: 'ep1' });
    expect(body.health).toBeNull();
    expect(body.errors?.join(' ')).toContain('mapping endpoint/collecteurs ambigu');
    expect(sqlLog).toEqual([]);
  });

  it('une ancienne ligne v2 hors fenêtre bloque le repli legacy', async () => {
    const sqlLog: string[] = [];
    const ctx = fetchContext((sql) => {
      if (sql.includes('FROM ceph_pool_v2') && !sql.includes("INTERVAL '1h'")) {
        return [{ cluster_id: 'fsid-old', collector_node: 'n1', endpoint_id: 'ep1', time: '2026-12-30T22:00:00Z' }];
      }
      if (sql.includes('_v2')) return [];
      if (/FROM ceph_health\s/.test(sql)) {
        return [{ node: 'n1', status: 'HEALTH_OK', osd_total: 2, osd_in: 2, osd_out: 0, pg_total: 32, time: T }];
      }
      return [];
    }, sqlLog);
    const body = await fetchCephData(ctx, { nodes: ['n1'], endpointId: 'ep1' });
    expect(body.mode).toBe('v2');
    expect(body.clusters).toEqual([]);
    expect(body.errors.join(' ')).toContain('hors fenêtre de lecture');
    expect(sqlLog.some((sql) => /FROM ceph_health\s/.test(sql))).toBe(false);
    expect(sqlLog.some((sql) => sql.includes('FROM ceph_pool_v2') && !sql.includes("INTERVAL '1h'"))).toBe(true);
  });

  it('fetchCephData replie sur legacy uniquement si aucune ligne v2 existe', async () => {
    const ctx = fetchContext((sql) => {
      if (sql.includes('_v2')) return [];
      if (/FROM ceph_health\s/.test(sql)) {
        return [{ node: 'n1', status: 'HEALTH_OK', osd_total: 2, osd_in: 2, osd_out: 0, pg_total: 33, time: T }];
      }
      return [];
    });
    const body = await fetchCephData(ctx, { nodes: ['n1'], endpointId: 'ep1' });
    expect(body.mode).toBe('legacy');
    expect(body.clusterId).toBe('legacy');
    expect(body.clusters).toHaveLength(1);
    expect(body.clusters[0].clusterId).toBe('legacy');
    expect(body.health?.status).toBe('HEALTH_OK');
    expect(body.health?.osdTotal).toBe(2);
  });

  it('ne replie jamais sur legacy après une erreur de lecture v2', async () => {
    const sqlLog: string[] = [];
    const ctx = fetchContext((sql) => {
      if (sql.includes('FROM ceph_health_v2')) throw new Error('InfluxDB indisponible');
      if (/FROM ceph_health\s/.test(sql)) {
        return [{ node: 'n1', status: 'HEALTH_OK', osd_total: 99, osd_in: 99, osd_out: 0, pg_total: 99, time: T }];
      }
      return [];
    }, sqlLog);
    const body = await fetchCephData(ctx, { nodes: ['n1'], endpointId: 'ep1' });
    expect(body.mode).toBe('v2');
    expect(body.clusters).toEqual([]);
    expect(body.health).toBeNull();
    expect(body.errors.join(' ')).toContain('InfluxDB indisponible');
    expect(sqlLog.some((sql) => /FROM ceph_health\s/.test(sql))).toBe(false);
  });

  it('traite une table v2 absente comme une absence confirmée pour le repli legacy', async () => {
    const ctx = fetchContext((sql) => {
      if (sql.includes('_v2')) throw new Error('cannot find table ceph_health_v2');
      if (/FROM ceph_health\s/.test(sql)) {
        return [{ node: 'n1', status: 'HEALTH_WARN', osd_total: 2, osd_in: 2, osd_out: 0, pg_total: 33, time: T }];
      }
      return [];
    });
    const body = await fetchCephData(ctx, { nodes: ['n1'], endpointId: 'ep1' });
    expect(body.mode).toBe('legacy');
    expect(body.clusterId).toBe('legacy');
    expect(body.health?.status).toBe('HEALTH_WARN');
  });

  it('ne laisse pas un pool frais masquer un HEALTH ancien par collecteur', () => {
    const clusters = buildCephClustersFromRows({
      ceph_health_v2: [
        { cluster_id: 'fsid-a', collector_node: 'collector-old', status: 'HEALTH_OK', time: '2026-12-30T23:00:00Z' },
        { cluster_id: 'fsid-a', collector_node: 'collector-fresh', status: 'HEALTH_OK', time: LATER },
      ],
      ceph_pool_v2: [
        { cluster_id: 'fsid-a', collector_node: 'collector-old', pool: 'p', used_pct: 10, time: LATER },
      ],
    }, Date.parse(LATER));
    expect(clusters[0].health?.status).toBeNull();
    expect(clusters[0].errors.join(' ')).toContain('collector-old');
    expect(clusters[0].errors.join(' ')).toContain('HEALTH frais');
  });

  it('retrouve un collecteur silencieux au-delà d’une heure via sa dernière activité', () => {
    const clusters = buildCephClustersFromRows({
      ceph_health_v2: [
        { cluster_id: 'fsid-a', collector_node: 'collector-fresh', status: 'HEALTH_OK', time: LATER },
      ],
    }, Date.parse(LATER), [], [], {
      collectorLastSuccess: {
        'fsid-a': {
          'collector-fresh': Date.parse(LATER) / 1000,
          'collector-silent': Date.parse('2026-12-30T22:00:00Z') / 1000,
        },
      },
    });
    expect(clusters[0].collectorNodes).toContain('collector-silent');
    expect(clusters[0].health?.status).toBeNull();
    expect(clusters[0].stale).toBe(true);
    expect(clusters[0].errors.join(' ')).toContain('collector-silent');
  });

  it('bloque un HEALTH_OK si la lecture des checks est incomplète', () => {
    const clusters = buildCephClustersFromRows({
      ceph_health_v2: [
        { cluster_id: 'fsid-a', collector_node: 'collector-a', status: 'HEALTH_OK', time: T },
      ],
    }, Date.parse(T), [], ['checks']);
    expect(clusters[0].health?.status).toBeNull();
    expect(clusters[0].incompleteSections).toContain('checks');
  });

  it('ne replie pas sur un OK legacy quand un shard legacy est en erreur', async () => {
    const ctx = fetchContext((sql) => {
      if (sql.includes('_v2')) return [];
      if (/FROM ceph_health\s/.test(sql)) {
        return [{ node: 'n1', status: 'HEALTH_OK', osd_total: 2, osd_in: 2, osd_out: 0, pg_total: 32, time: T }];
      }
      return [];
    });
    const global = ctx.influx!;
    const shard = {
      enabled: true,
      rawDb: 'raw',
      url: 'https://legacy-down',
      querySql: async (_db: string, sql: string) => {
        if (/FROM ceph_health\s/.test(sql)) throw new Error('legacy shard down');
        return [];
      },
    };
    ctx.influxShards = { all: () => [global, shard] } as never;
    const body = await fetchCephData(ctx, { nodes: ['n1'], endpointId: 'ep1' });
    expect(body.mode).toBe('legacy');
    expect(body.clusters[0].health).toBeNull();
    expect(body.clusters[0].incompleteSections).toContain('health');
    expect(body.errors.join(' ')).toContain('legacy shard down');
  });

  it('accepte une ligne non scopée si son collecteur est prouvé unique', async () => {
    const ctx = fetchContext((sql) => {
      if (sql.includes('FROM ceph_health_v2') && sql.includes('MAX(time)')) {
        return [
          { cluster_id: 'fsid-a', collector_node: 'n1', last_success: T },
          { cluster_id: 'fsid-b', collector_node: 'shared', last_success: T },
        ];
      }
      if (sql.includes('FROM ceph_health_v2')) {
        return [
          { cluster_id: 'fsid-a', collector_node: 'n1', endpoint_id: null, status: 'HEALTH_OK', osd_total: 1, osd_in: 1, osd_out: 0, pg_total: 32, time: T },
          { cluster_id: 'fsid-b', collector_node: 'shared', endpoint_id: null, status: 'HEALTH_ERR', osd_total: 1, osd_in: 1, osd_out: 0, pg_total: 32, time: T },
        ];
      }
      return [];
    });
    ctx.endpoints = [
      { id: 'ep1', sites: [{ id: 'site1', nodes: ['n1', 'shared'] }] },
      { id: 'ep2', sites: [{ id: 'site2', nodes: ['shared'] }] },
    ] as never;
    const body = await fetchCephData(ctx, { nodes: ['n1', 'shared'], endpointId: 'ep1' });
    expect(body.clusters.map((cluster) => cluster.clusterId)).toEqual(['fsid-a']);
    expect(body.clusters[0].health?.status).toBe('HEALTH_OK');
    expect(body.ambiguous).toBe(true);
    expect(body.errors.join(' ')).toContain('mapping endpoint/collecteurs ambigu');
  });

  it('refuse une ligne non scopée si son collecteur est partagé ou inconnu', () => {
    const ctx = fetchContext(() => []);
    ctx.endpoints = [
      { id: 'ep1', sites: [{ id: 'site1', nodes: ['n1', 'shared'] }] },
      { id: 'ep2', sites: [{ id: 'site2', nodes: ['shared'] }] },
    ] as never;
    const nodes = ['n1', 'shared'];
    expect(canUseUnscopedCephRow(ctx, 'ep1', nodes, { collector_node: 'n1' })).toBe(true);
    expect(canUseUnscopedCephRow(ctx, 'ep1', nodes, { collector_node: 'shared' })).toBe(false);
    expect(canUseUnscopedCephRow(ctx, 'ep1', nodes, {})).toBe(false);
    expect(canUseUnscopedCephRow(ctx, 'ep1', [], { collector_node: 'n1' })).toBe(false);
  });

  it('écarte les lignes non scopées ambiguës et bloque leur OK', async () => {
    const ctx = fetchContext((sql) => {
      if (sql.includes('FROM ceph_health_v2')) {
        return [
          { cluster_id: 'fsid-a', collector_node: 'n1', endpoint_id: 'ep1', status: 'HEALTH_OK', time: T },
          { cluster_id: 'fsid-a', collector_node: 'n1', endpoint_id: null, status: 'HEALTH_ERR', time: T },
        ];
      }
      return [];
    });
    ctx.endpoints.push({ id: 'ep2', sites: [{ id: 'site2', nodes: ['n1'] }] } as never);
    const body = await fetchCephData(ctx, { nodes: ['n1'], endpointId: 'ep1' });
    expect(body.clusters[0].health?.status).toBeNull();
    expect(body.clusters[0].incompleteSections).toContain('health');
    expect(body.errors.join(' ')).toContain('mapping endpoint/collecteurs ambigu');
  });

  it('refuse les lignes non scopées quand nodes est vide', async () => {
    const ctx = fetchContext((sql) => sql.includes('FROM ceph_health_v2')
      ? [{ cluster_id: 'fsid-a', collector_node: 'n1', status: 'HEALTH_OK', time: T }]
      : []);
    const body = await fetchCephData(ctx, { nodes: [], endpointId: 'ep1' });
    expect(body.clusters).toEqual([]);
    expect(body.incompleteSections).toContain('health');
    expect(body.errors.join(' ')).toContain('mapping endpoint/collecteurs ambigu');
  });

  it('n’incomple pas un FSID sain quand un autre FSID a des lignes non scopées ambiguës', async () => {
    const ctx = fetchContext((sql) => {
      if (sql.includes('FROM ceph_health_v2') && sql.includes('MAX(time)')) return [];
      if (sql.includes('FROM ceph_health_v2')) {
        return [
          { cluster_id: 'fsid-a', collector_node: 'n1', endpoint_id: 'ep1', status: 'HEALTH_OK', osd_total: 1, osd_in: 1, osd_out: 0, pg_total: 32, time: T },
          { cluster_id: 'fsid-a', collector_node: 'n1', endpoint_id: null, status: 'HEALTH_ERR', osd_total: 1, osd_in: 0, osd_out: 1, pg_total: 32, time: T },
          { cluster_id: 'fsid-b', collector_node: 'n1', endpoint_id: 'ep1', status: 'HEALTH_OK', osd_total: 1, osd_in: 1, osd_out: 0, pg_total: 32, time: T },
        ];
      }
      return [];
    });
    ctx.endpoints.push({ id: 'ep2', sites: [{ id: 'site2', nodes: ['n1'] }] } as never);
    const body = await fetchCephData(ctx, { nodes: ['n1'], endpointId: 'ep1' });
    const a = body.clusters.find((cluster) => cluster.clusterId === 'fsid-a')!;
    const b = body.clusters.find((cluster) => cluster.clusterId === 'fsid-b')!;
    expect(a.health?.status).toBeNull();
    expect(a.incompleteSections).toContain('health');
    expect(a.errors.join(' ')).toContain('mapping endpoint/collecteurs ambigu');
    expect(b.health?.status).toBe('HEALTH_OK');
    expect(b.incompleteSections ?? []).not.toContain('health');
    expect(b.errors.join(' ')).not.toContain('mapping endpoint/collecteurs ambigu');
  });

  it('ne mirror pas un FSID unique comme exhaustif quand une autre ligne non scopée est ignorée', async () => {
    const ctx = fetchContext((sql) => {
      if (sql.includes('FROM ceph_health_v2') && sql.includes('MAX(time)')) return [];
      if (sql.includes('FROM ceph_health_v2')) {
        const rows: SqlRow[] = [
          { cluster_id: 'fsid-a', collector_node: 'n1', endpoint_id: null, status: 'HEALTH_ERR', time: T },
          { cluster_id: 'fsid-b', collector_node: 'n1', endpoint_id: 'ep1', status: 'HEALTH_OK', osd_total: 1, osd_in: 1, osd_out: 0, pg_total: 32, time: T },
        ];
        return rows;
      }
      return [];
    });
    ctx.endpoints.push({ id: 'ep2', sites: [{ id: 'site2', nodes: ['n1'] }] } as never);
    const body = await fetchCephData(ctx, { nodes: ['n1'], endpointId: 'ep1' });
    expect(body.ambiguous).toBe(true);
    expect(body.clusterId).toBeNull();
    expect(body.health).toBeNull();
    expect(body.clusters).toHaveLength(1);
    expect(body.clusters[0].clusterId).toBe('fsid-b');
    expect(body.clusters[0].health?.status).toBe('HEALTH_OK');
    expect(body.clusters[0].incompleteSections ?? []).not.toContain('health');
  });

  it('conserve les versions multiples et fusionne les OSD quand osd_host change', () => {
    const clusters = buildCephClustersFromRows({
      ceph_ver_v2: [
        { cluster_id: 'fsid-a', collector_node: 'collector-a', component: 'osd', version: 'v2', time: T },
        { cluster_id: 'fsid-a', collector_node: 'collector-a', component: 'osd', version: 'v1', time: T },
      ],
      ceph_osd_v2: [
        { cluster_id: 'fsid-a', collector_node: 'collector-a', osd_host_name: 'unknown', osd: 0, state: 'out', up: 0, time: T },
        { cluster_id: 'fsid-a', collector_node: 'collector-a', osd_host_name: 'node-a', osd: 0, state: 'in', up: 1, time: T },
      ],
    }, Date.parse(T));
    expect(clusters[0].versions.map((v) => v.version)).toEqual(['v1', 'v2']);
    expect(clusters[0].osds).toHaveLength(1);
    expect(clusters[0].osds[0]).toMatchObject({ host: 'node-a', osdHost: 'node-a', state: 'out', up: false });
  });

  it('ne conserve pas les anciens checks et PG résolus dans la vue courante', () => {
    const clusters = buildCephClustersFromRows({
      ceph_health_v2: [
        { cluster_id: 'fsid-a', collector_node: 'collector-a', status: 'HEALTH_WARN', time: LATER },
      ],
      ceph_check_v2: [
        { cluster_id: 'fsid-a', collector_node: 'collector-a', code: 'OSD_DOWN', severity: 'err', time: T },
        { cluster_id: 'fsid-a', collector_node: 'collector-a', code: 'OSD_DOWN', severity: 'warn', time: LATER },
      ],
      ceph_pg_v2: [
        { cluster_id: 'fsid-a', collector_node: 'collector-a', state: 'degraded', count: 2, time: T },
        { cluster_id: 'fsid-a', collector_node: 'collector-a', state: 'active+clean', count: 32, time: LATER },
      ],
    }, Date.parse(LATER));
    expect(clusters[0].health?.checks).toEqual([{ code: 'OSD_DOWN', severity: 'warn', summary: '' }]);
    expect(clusters[0].pgs).toEqual([{ state: 'active+clean', count: 32 }]);
  });

  it('ne propage pas une section incomplète d’un FSID à un autre FSID', () => {
    const clusters = buildCephClustersFromRows({
      ceph_health_v2: [
        { cluster_id: 'fsid-a', collector_node: 'collector-a', status: 'HEALTH_OK', time: LATER },
        { cluster_id: 'fsid-b', collector_node: 'collector-b', status: 'HEALTH_OK', time: LATER },
      ],
      ceph_osd_v2: [
        { cluster_id: 'fsid-a', collector_node: 'collector-a', osd: 0, state: 'in', up: 1, time: '2026-12-30T23:00:00Z' },
      ],
    }, Date.parse(LATER));
    const a = clusters.find((cluster) => cluster.clusterId === 'fsid-a')!;
    const b = clusters.find((cluster) => cluster.clusterId === 'fsid-b')!;
    expect(a.incompleteSections).toContain('osds');
    expect(b.incompleteSections ?? []).not.toContain('osds');
  });

  it('marque OSD et PG incomplets si un collecteur n’a plus d’instantané frais', () => {
    const clusters = buildCephClustersFromRows({
      ceph_health_v2: [
        { cluster_id: 'fsid-a', collector_node: 'collector-a', status: 'HEALTH_OK', time: LATER },
        { cluster_id: 'fsid-a', collector_node: 'collector-b', status: 'HEALTH_OK', time: LATER },
      ],
      ceph_osd_v2: [
        { cluster_id: 'fsid-a', collector_node: 'collector-a', osd: 0, state: 'in', up: 1, time: LATER },
        { cluster_id: 'fsid-a', collector_node: 'collector-b', osd: 0, state: 'out', up: 0, time: '2026-12-30T23:00:00Z' },
      ],
      ceph_pg_v2: [
        { cluster_id: 'fsid-a', collector_node: 'collector-a', state: 'active+clean', count: 32, time: LATER },
        { cluster_id: 'fsid-a', collector_node: 'collector-b', state: 'degraded', count: 2, time: '2026-12-30T23:00:00Z' },
      ],
      ceph_pool_v2: [
        { cluster_id: 'fsid-a', collector_node: 'collector-a', pool: 'p', used_pct: 10, time: LATER },
        { cluster_id: 'fsid-a', collector_node: 'collector-b', pool: 'p', used_pct: 10, time: LATER },
      ],
    }, Date.parse(LATER));
    expect(clusters[0].incompleteSections).toEqual(expect.arrayContaining(['osds', 'pgs']));
    expect(clusters[0].osds).toHaveLength(1);
    expect(clusters[0].pgs).toEqual([{ state: 'active+clean', count: 32 }]);
  });

  it('valide tous les collecteurs HEALTH frais, quel que soit leur ordre', () => {
    const rows: SqlRow[] = [
      { cluster_id: 'fsid-a', collector_node: 'collector-a', status: 'HEALTH_OK', osd_total: 1, osd_in: 1, osd_out: 0, pg_total: 32, time: T },
      // Ce collecteur est plus ancien mais reste frais : son compteur absent
      // ne doit pas être masqué par le OK complet et plus récent du second.
      { cluster_id: 'fsid-a', collector_node: 'collector-b', status: 'HEALTH_OK', time: LATER },
    ];
    for (const ordered of [rows, [...rows].reverse()]) {
      const cluster = buildCephClustersFromRows({ ceph_health_v2: ordered }, Date.parse(LATER))[0];
      expect(cluster.health?.status).toBeNull();
      expect(cluster.incompleteSections).toContain('health');
    }
  });

  it('ne conserve pas un OK HEALTH si des compteurs complets sont contradictoires', () => {
    const cluster = buildCephClustersFromRows({
      ceph_health_v2: [
        { cluster_id: 'fsid-a', collector_node: 'collector-a', status: 'HEALTH_OK', osd_total: 1, osd_in: 1, osd_out: 0, pg_total: 32, time: T },
        { cluster_id: 'fsid-a', collector_node: 'collector-b', status: 'HEALTH_OK', osd_total: 2, osd_in: 2, osd_out: 0, pg_total: 64, time: LATER },
      ],
    }, Date.parse(LATER))[0];
    expect(cluster.health?.status).toBeNull();
    expect(cluster.health?.osdTotal).toBeNull();
    expect(cluster.incompleteSections).toContain('health');
  });

  it('marque les compteurs PG nuls ou contradictoires comme incomplets', () => {
    const nullCount = buildCephClustersFromRows({
      ceph_pg_v2: [{ cluster_id: 'fsid-a', collector_node: 'collector-a', state: 'active+clean', count: null, time: T }],
    }, Date.parse(T))[0];
    expect(nullCount.pgs).toEqual([{ state: 'active+clean', count: null }]);
    expect(nullCount.incompleteSections).toContain('pgs');

    const conflict = buildCephClustersFromRows({
      ceph_pg_v2: [
        { cluster_id: 'fsid-a', collector_node: 'collector-a', state: 'active+clean', count: 32, time: T },
        { cluster_id: 'fsid-a', collector_node: 'collector-b', state: 'active+clean', count: 64, time: T },
      ],
    }, Date.parse(T))[0];
    expect(conflict.pgs).toEqual([{ state: 'active+clean', count: null }]);
    expect(conflict.incompleteSections).toContain('pgs');
  });

  it('agrège tous les HEALTH legacy au lieu de healthRows[0], dans les deux ordres', async () => {
    const rows = [
      { node: 'n1', status: 'HEALTH_OK', osd_total: 2, osd_in: 2, osd_out: 0, pg_total: 32, flags: '', time: T },
      { node: 'n2', status: 'HEALTH_ERR', osd_total: 2, osd_in: 2, osd_out: 0, pg_total: 32, flags: '', time: T },
    ];
    for (const ordered of [rows, [...rows].reverse()]) {
      const ctx = fetchContext((sql) => /FROM ceph_health\s/.test(sql) ? ordered : []);
      const body = await fetchCephLegacyData(ctx, { nodes: ['n1', 'n2'], endpointId: 'ep1' });
      expect(body.health?.status).toBe('HEALTH_ERR');
    }
  });

  it('ne fusionne pas les conflits legacy OSD et pool entre nœuds', async () => {
    const ctx = fetchContext((sql) => {
      if (/FROM ceph_osd\s/.test(sql)) return [
        { node: 'n1', osd: 0, host: 'node-a', state: 'in', up: 1, usage_pct: 10, time: T },
        { node: 'n2', osd: 0, host: 'node-b', state: 'out', up: 0, usage_pct: 20, time: T },
      ];
      if (/FROM ceph_pool\s/.test(sql)) return [
        { node: 'n1', pool: 'p', used_pct: 10, time: T },
        { node: 'n2', pool: 'p', used_pct: 20, time: T },
      ];
      return [];
    });
    const body = await fetchCephLegacyData(ctx, { nodes: ['n1', 'n2'], endpointId: 'ep1' });
    expect(body.osds).toHaveLength(1);
    expect(body.osds[0]).toMatchObject({ state: 'out', up: false, usagePct: null, host: null });
    expect(body.pools).toHaveLength(1);
    expect(body.pools[0]).toMatchObject({ pool: 'p', usedPct: null });
    expect(body.incompleteSections).toEqual(expect.arrayContaining(['osds', 'pools']));
  });

  it('ne fonde pas la fraîcheur legacy uniquement sur health.time', async () => {
    const ctx = fetchContext((sql) => {
      if (sql.includes('_v2')) return [];
      if (/FROM ceph_pool\s/.test(sql)) {
        return [{ node: 'n1', pool: 'p', used_pct: 10, time: T }];
      }
      return [];
    });
    const body = await fetchCephData(ctx, { nodes: ['n1'], endpointId: 'ep1' });
    expect(body.mode).toBe('legacy');
    expect(body.clusters[0].health).toBeNull();
    expect(body.clusters[0].pools).toHaveLength(1);
    expect(body.clusters[0].stale).toBe(false);
  });
});

describe('enrichissement des capacités des datastores RBD', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date(T), toFake: ['Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const rbdStorage = (over: Partial<PveStorage> = {}): PveStorage => ({
    storage: 'lab-rbd', type: 'rbd', content: ['images'], used: null, total: null, shared: true, ...over,
  });
  const poolRow = (over: Partial<SqlRow> = {}): SqlRow => ({
    cluster_id: 'fsid-a', collector_node: 'collector-a', pool: 'lab-rbd',
    used_pct: 2.8, used_bytes: 100, raw_used_bytes: 200, total_bytes: 1000, time: T, ...over,
  });
  const payloadFor = (rows: SqlRow[]) => buildCephPayloadV2(
    buildCephClustersFromRows({ ceph_pool_v2: rows }, Date.parse(T)),
    { mode: 'v2', generatedAt: Date.parse(T) },
  );

  it('enrichit un datastore RBD unique depuis ceph_pool_v2', () => {
    const result = enrichRbdStorageCapacities([rbdStorage()], payloadFor([poolRow()]));
    expect(result[0]).toMatchObject({ used: 100, total: 1000 });
  });

  it('refuse un pool ambigu ou dont les octets sont incomplets', () => {
    const ambiguous = enrichRbdStorageCapacities([rbdStorage()], payloadFor([
      poolRow(),
      poolRow({ cluster_id: 'fsid-b', collector_node: 'collector-b', used_bytes: 200, total_bytes: 2000 }),
    ]));
    expect(ambiguous[0]).toMatchObject({ used: null, total: null });
    const incomplete = enrichRbdStorageCapacities([rbdStorage()], payloadFor([poolRow({ used_bytes: null })]));
    expect(incomplete[0]).toMatchObject({ used: null, total: null });
  });

  it('ne remplace pas une capacité PVE déjà connue', () => {
    const known = rbdStorage({ used: 10, total: 500 });
    const result = enrichRbdStorageCapacities([known], payloadFor([poolRow({ used_bytes: 100, total_bytes: 1000 })]));
    expect(result[0]).toBe(known);
  });

  it('intègre la lecture Ceph scopée dans l’enrichissement asynchrone', async () => {
    const ctx = fetchContext((sql) => sql.includes('FROM ceph_pool_v2') ? [poolRow()] : []);
    const result = await enrichRbdStorageWithCeph(ctx, { nodes: ['n1'], endpointId: 'ep1' }, [rbdStorage()]);
    expect(result.payload?.mode).toBe('v2');
    expect(result.payload?.clusters[0].pools[0].rawUsedBytes).toBe(200);
    expect(result.rbdRawUsedBytes['lab-rbd']).toBe(200);
    expect(result.storages[0]).toMatchObject({ used: 100, total: 1000 });
  });
});
