import { describe, it, expect } from 'vitest';
import {
  emptyCephPayload,
  emptyCephClusterPayload,
  emptyCephPayloadV2,
  buildCephPayloadV2,
  cephClusterStale,
  cephHealthTone,
  cephUsageTone,
  cephPgTone,
  cephOsdTone,
} from './ceph.js';

describe('cephHealthTone', () => {
  it('HEALTH_OK → ok ; HEALTH_WARN → warn ; HEALTH_ERR → crit', () => {
    expect(cephHealthTone('HEALTH_OK')).toBe('ok');
    expect(cephHealthTone('HEALTH_WARN')).toBe('warn');
    expect(cephHealthTone('HEALTH_ERR')).toBe('crit');
  });
  it('statut inconnu / absent → unknown (jamais un faux ok)', () => {
    expect(cephHealthTone('')).toBe('unknown');
    expect(cephHealthTone(null)).toBe('unknown');
    expect(cephHealthTone(undefined)).toBe('unknown');
    expect(cephHealthTone('HEALTH_BIZARRE')).toBe('unknown');
  });
  it('tolère les casses', () => {
    expect(cephHealthTone('health_ok')).toBe('ok');
  });
});

describe('cephUsageTone', () => {
  it('mêmes seuils que disk-high : 80/90', () => {
    expect(cephUsageTone(10)).toBe('ok');
    expect(cephUsageTone(80)).toBe('warn');
    expect(cephUsageTone(90)).toBe('crit');
    expect(cephUsageTone(null)).toBe('unknown');
  });
});

describe('cephPgTone', () => {
  it('active+clean → ok', () => {
    expect(cephPgTone('active+clean')).toBe('ok');
  });
  it('degraded/misplaced/recovery → warn', () => {
    expect(cephPgTone('active+clean+degraded')).toBe('warn');
    expect(cephPgTone('active+clean+misplaced')).toBe('warn');
    expect(cephPgTone('backfill_wait')).toBe('warn');
  });
  it('incomplete/down/stuck/peered → crit', () => {
    expect(cephPgTone('incomplete')).toBe('crit');
    expect(cephPgTone('down')).toBe('crit');
    expect(cephPgTone('stuck')).toBe('crit');
    expect(cephPgTone('peering')).toBe('crit');
  });
  it('état inconnu → unknown', () => {
    expect(cephPgTone('creating')).toBe('unknown');
  });
  it('ne reconnaît pas un OK par sous-chaîne ou un jeton inconnu', () => {
    expect(cephPgTone('notactive+clean')).toBe('unknown');
    expect(cephPgTone('active+cleanish')).toBe('unknown');
    expect(cephPgTone('active+clean+future_state')).toBe('unknown');
    expect(cephPgTone('active++clean')).toBe('unknown');
    expect(cephPgTone('active+clean+scrubbing+deep')).toBe('ok');
    expect(cephPgTone('active+undersized+degraded')).toBe('warn');
    expect(cephPgTone('stuck_inactive')).toBe('crit');
  });
});

describe('cephOsdTone', () => {
  it('out ou daemon down → crit', () => {
    expect(cephOsdTone({ state: 'out', up: true, usagePct: 10 })).toBe('crit');
    expect(cephOsdTone({ state: 'in', up: false, usagePct: 10 })).toBe('crit');
  });
  it('sinon suit l’usage', () => {
    expect(cephOsdTone({ state: 'in', up: true, usagePct: 50 })).toBe('ok');
    expect(cephOsdTone({ state: 'in', up: true, usagePct: 95 })).toBe('crit');
    expect(cephOsdTone({ state: 'unknown', up: null, usagePct: null })).toBe('unknown');
  });
});

describe('emptyCephPayload', () => {
  it('payload vide source=empty', () => {
    const p = emptyCephPayload();
    expect(p.source).toBe('empty');
    expect(p.health).toBeNull();
    expect(p.osds).toEqual([]);
  });
});

function clusterFixture(clusterId: string) {
  const cluster = emptyCephClusterPayload(clusterId, 1_000, false);
  cluster.health = {
    status: 'HEALTH_OK',
    checks: [],
    flags: [],
    osdTotal: 1,
    osdIn: 1,
    osdOut: 0,
    pgTotal: 32,
    usagePct: 10,
    time: 1,
  };
  cluster.mons = [{ mon: 'mon-a', rank: 1, inQuorum: true }];
  cluster.osds = [{ osd: 0, host: 'node-a', usagePct: 10, weight: null, state: 'in', up: true, commitMs: null, applyMs: null }];
  cluster.pools = [{ pool: 'lab-rbd', usedPct: 10, usedBytes: 1, totalBytes: 10, objects: null, quotaMaxObjects: null, quotaMaxBytes: null }];
  return cluster;
}

describe('Ceph v2 payload projection', () => {
  it('deux FSID avec les mêmes noms ne se confondent pas et rendent le top-level ambigu', () => {
    const a = clusterFixture('fsid-a');
    const b = clusterFixture('fsid-b');
    b.collectorNode = 'collector-b';
    const payload = buildCephPayloadV2([a, b], { generatedAt: 2_000 });
    expect(payload.ambiguous).toBe(true);
    expect(payload.health).toBeNull();
    expect(payload.mons).toEqual([]);
    expect(payload.osds).toEqual([]);
    expect(payload.pools).toEqual([]);
    expect(payload.clusters).toHaveLength(2);
    expect(payload.clusters.map((c) => c.clusterId)).toEqual(['fsid-a', 'fsid-b']);
    expect(payload.clusters[0].osds[0].osd).toBe(payload.clusters[1].osds[0].osd);
    expect(payload.clusters[0].pools[0].pool).toBe(payload.clusters[1].pools[0].pool);
  });

  it('un seul cluster complet mirror les champs legacy', () => {
    const payload = buildCephPayloadV2([clusterFixture('fsid-a')], { generatedAt: 2_000 });
    expect(payload.ambiguous).toBe(false);
    expect(payload.clusterId).toBe('fsid-a');
    expect(payload.health?.status).toBe('HEALTH_OK');
    expect(payload.mons).toEqual(payload.clusters[0].mons);
    expect(payload.osds).toEqual(payload.clusters[0].osds);
  });

  it('force l’ambiguïté sans effacer le cluster conservé dans clusters[]', () => {
    const cluster = clusterFixture('fsid-a');
    const payload = buildCephPayloadV2([cluster], { generatedAt: 2_000, ambiguous: true });
    expect(payload.ambiguous).toBe(true);
    expect(payload.clusterId).toBeNull();
    expect(payload.health).toBeNull();
    expect(payload.osds).toEqual([]);
    expect(payload.clusters).toHaveLength(1);
    expect(payload.clusters[0].health?.status).toBe('HEALTH_OK');
  });

  it('une valeur absente reste null dans clusters et ne fabrique pas un zéro legacy', () => {
    const cluster = clusterFixture('fsid-a');
    cluster.health = { ...cluster.health!, osdTotal: null };
    const payload = buildCephPayloadV2([cluster], { generatedAt: 2_000 });
    expect(payload.clusters[0].health?.osdTotal).toBeNull();
    expect(payload.health).toBeNull();
  });

  it('ne projette pas un OK avec compteurs nuls, incohérents ou checks présents', () => {
    const zero = clusterFixture('fsid-a');
    zero.health = { ...zero.health!, osdTotal: 0, osdIn: 0, osdOut: 0, pgTotal: 0 };
    expect(buildCephPayloadV2([zero], { generatedAt: 2_000 }).health).toBeNull();

    const inconsistent = clusterFixture('fsid-a');
    inconsistent.health = { ...inconsistent.health!, osdTotal: 2, osdIn: 1, osdOut: 0 };
    expect(buildCephPayloadV2([inconsistent], { generatedAt: 2_000 }).health).toBeNull();

    const checked = clusterFixture('fsid-a');
    checked.health = { ...checked.health!, checks: [{ code: 'OSD_DOWN', severity: 'err', summary: 'down' }] };
    expect(buildCephPayloadV2([checked], { generatedAt: 2_000 }).health).toBeNull();
  });

  it('un cluster_id inconnu n’est pas mirroré comme un cluster unique', () => {
    const payload = buildCephPayloadV2([clusterFixture('unknown')], { generatedAt: 2_000 });
    expect(payload.ambiguous).toBe(true);
    expect(payload.clusterId).toBeNull();
    expect(payload.health).toBeNull();
    expect(payload.clusters[0].clusterId).toBe('unknown');
    expect(buildCephPayloadV2([clusterFixture('fsid-a')], { generatedAt: 2_000, clusterId: 'unknown' }).clusterId).toBeNull();
  });

  it('ne propage pas les marqueurs d’un autre FSID au top-level et bloque un OK incomplet', () => {
    const a = clusterFixture('fsid-a');
    a.incompleteSections = ['health'];
    const b = clusterFixture('fsid-b');
    b.incompleteSections = ['osds'];
    const single = buildCephPayloadV2([a], { generatedAt: 2_000 });
    expect(single.health).toBeNull();
    expect(single.incompleteSections).toEqual(['health']);
    const multiple = buildCephPayloadV2([a, b], { generatedAt: 2_000 });
    expect(multiple.incompleteSections ?? []).not.toContain('osds');
    expect(multiple.health).toBeNull();
  });

  it('le payload vide marque explicitement le repli legacy', () => {
    const payload = emptyCephPayloadV2(1_000);
    expect(payload.clusterId).toBe('legacy');
    expect(payload.clusters[0].clusterId).toBe('legacy');
    expect(payload.ambiguous).toBe(false);
  });

  it('fraîcheur : null ou ancien dernier succès = stale', () => {
    expect(cephClusterStale(null, 1_000)).toBe(true);
    expect(cephClusterStale(1_000, 1_000 + 15 * 60 * 1000 + 1)).toBe(true);
    expect(cephClusterStale(1_000, 2_000)).toBe(false);
  });
});