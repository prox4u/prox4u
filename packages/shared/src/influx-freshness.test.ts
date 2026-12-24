import { describe, expect, it } from 'vitest';
import { buildFreshnessModel, FRESHNESS_THRESHOLD_FACTOR, INFLUX_FRESHNESS_SOURCES, type FreshnessSource } from './influx-freshness.js';

// Sources de test réduites (poller 5 s + telegraf 10 s) pour des seuils lisibles.
const SRC: FreshnessSource[] = [
  { id: 'node_metrics', table: 'node_metrics', writer: 'poller', expectedSec: 5, labelKey: 'x.nodeMetrics' },
  { id: 'sensors', table: 'sensors', writer: 'telegraf', expectedSec: 10, labelKey: 'x.sensors' },
];
const NOW = 1_000_000;

describe('buildFreshnessModel (INF-B/B4)', () => {
  it('donnée fraîche → ok ; âge ≤ 3 × attendu', () => {
    const m = buildFreshnessModel({
      now: NOW,
      windowSec: 86_400,
      sources: SRC,
      data: { node_metrics: [{ node: 'n1', lastTs: NOW - 10, cluster: 'ep1' }], sensors: [{ node: 'n1', lastTs: NOW - 20 }] },
      expected: [{ cluster: 'ep1', node: 'n1' }],
    });
    const nm = m.rows.find((r) => r.source === 'node_metrics')!;
    expect(nm).toMatchObject({ state: 'ok', ageSec: 10, thresholdSec: 15, cluster: 'ep1' });
    const se = m.rows.find((r) => r.source === 'sensors')!;
    expect(se).toMatchObject({ state: 'ok', ageSec: 20, thresholdSec: 30 });
    expect(m.counts.ok).toBe(2);
  });

  it('donnée périmée → late (âge > seuil), ageSec exact', () => {
    const m = buildFreshnessModel({
      now: NOW,
      windowSec: 86_400,
      sources: SRC,
      data: { node_metrics: [{ node: 'n1', lastTs: NOW - 100, cluster: 'ep1' }], sensors: [] },
      expected: [{ cluster: 'ep1', node: 'n1' }],
    });
    expect(m.rows.find((r) => r.source === 'node_metrics')).toMatchObject({ state: 'late', ageSec: 100 });
    expect(m.counts.late).toBe(1);
  });

  it('nœud attendu sans donnée sur UNE source mais pas sur les autres → silent (cette source)', () => {
    const m = buildFreshnessModel({
      now: NOW,
      windowSec: 86_400,
      sources: SRC,
      data: { node_metrics: [{ node: 'n1', lastTs: NOW - 5, cluster: 'ep1' }], sensors: [] },
      expected: [{ cluster: 'ep1', node: 'n1' }],
    });
    expect(m.rows.find((r) => r.source === 'sensors')).toMatchObject({ state: 'silent', lastTs: null, ageSec: null });
    expect(m.rows.find((r) => r.source === 'node_metrics')).toMatchObject({ state: 'ok' });
    expect(m.counts.silent).toBe(1);
    expect(m.counts.never).toBe(0);
  });

  it('nœud attendu SANS AUCUNE donnée (toutes sources vides) → never sur toutes ses lignes', () => {
    const m = buildFreshnessModel({
      now: NOW,
      windowSec: 86_400,
      sources: SRC,
      data: { node_metrics: [], sensors: [] },
      expected: [{ cluster: 'ep1', node: 'ghost' }],
    });
    expect(m.rows).toHaveLength(2); // ghost × 2 sources
    expect(m.rows.every((r) => r.state === 'never')).toBe(true);
    expect(m.counts.never).toBe(2);
  });

  it('cluster : tag poller prioritaire ; telegraf via map snapshot ; orphelin → cluster de la donnée ou ""', () => {
    const m = buildFreshnessModel({
      now: NOW,
      windowSec: 86_400,
      sources: SRC,
      data: {
        // poller apporte SON cluster (ep-poller), même si le snapshot dit ep-snap.
        node_metrics: [{ node: 'n1', lastTs: NOW - 1, cluster: 'ep-poller' }],
        // telegraf sans cluster → rattaché via le snapshot (ep-snap).
        sensors: [{ node: 'n1', lastTs: NOW - 1 }],
        // orphelin (hors snapshot) : poller → son cluster ; telegraf → ''.
        // (un seul datum orphelin par source dans ce test)
      },
      expected: [{ cluster: 'ep-snap', node: 'n1' }],
    });
    expect(m.rows.find((r) => r.source === 'node_metrics')!.cluster).toBe('ep-poller');
    expect(m.rows.find((r) => r.source === 'sensors')!.cluster).toBe('ep-snap');
  });

  it('nœud hors snapshot mais qui écrit → affiché (donnée honnête), jamais masqué', () => {
    const m = buildFreshnessModel({
      now: NOW,
      windowSec: 86_400,
      sources: SRC,
      data: { node_metrics: [{ node: 'orphan', lastTs: NOW - 2, cluster: 'epX' }], sensors: [] },
      expected: [], // snapshot vide
    });
    const orphanRows = m.rows.filter((r) => r.node === 'orphan');
    expect(orphanRows).toHaveLength(2); // les DEUX sources (sensors = silent, node_metrics = ok)
    expect(orphanRows.find((r) => r.source === 'node_metrics')).toMatchObject({ state: 'ok', cluster: 'epX' });
    expect(orphanRows.find((r) => r.source === 'sensors')).toMatchObject({ state: 'silent' });
  });

  it('seuil par défaut = 3 × attendu (FRESHNESS_THRESHOLD_FACTOR)', () => {
    expect(FRESHNESS_THRESHOLD_FACTOR).toBe(3);
    const m = buildFreshnessModel({ now: NOW, windowSec: 86_400, sources: SRC, data: {}, expected: [] });
    for (const r of m.rows) expect(r.thresholdSec).toBe(3 * r.expectedSec);
  });

  it('factor personnalisé respecté', () => {
    const m = buildFreshnessModel({
      now: NOW,
      windowSec: 86_400,
      sources: SRC,
      data: { node_metrics: [{ node: 'n1', lastTs: NOW - 20, cluster: 'ep1' }] },
      expected: [{ cluster: 'ep1', node: 'n1' }],
      thresholdFactor: 10,
    });
    // 20 s ≤ 10 × 5 = 50 → ok (alors qu'avec le factor 3 ce serait late).
    expect(m.rows.find((r) => r.source === 'node_metrics')).toMatchObject({ state: 'ok', thresholdSec: 50 });
  });

  it('âge jamais négatif (horloge désalignée → clampé à 0, ok)', () => {
    const m = buildFreshnessModel({
      now: NOW,
      windowSec: 86_400,
      sources: SRC,
      data: { node_metrics: [{ node: 'n1', lastTs: NOW + 999, cluster: 'ep1' }] },
      expected: [{ cluster: 'ep1', node: 'n1' }],
    });
    expect(m.rows.find((r) => r.source === 'node_metrics')).toMatchObject({ ageSec: 0, state: 'ok' });
  });

  it('déterministe : tri cluster, nœud, source ; même entrée → même sortie', () => {
    const input = {
      now: NOW,
      windowSec: 86_400,
      sources: SRC,
      data: { node_metrics: [{ node: 'b', lastTs: NOW - 1, cluster: 'ep2' }, { node: 'a', lastTs: NOW - 1, cluster: 'ep1' }], sensors: [] },
      expected: [{ cluster: 'ep1', node: 'a' }, { cluster: 'ep2', node: 'b' }],
    };
    const m1 = buildFreshnessModel(input);
    const m2 = buildFreshnessModel(input);
    expect(m1).toEqual(m2);
    // Tri par cluster puis nœud : ep1/a avant ep2/b.
    const order = m1.rows.map((r) => `${r.cluster}/${r.node}`);
    expect(order.indexOf('ep1/a')).toBeLessThan(order.indexOf('ep2/b'));
  });

  it('sources par défaut = INFLUX_FRESHNESS_SOURCES (10 tables dimensionnées node, vérifiées au labo)', () => {
    const m = buildFreshnessModel({ now: NOW, windowSec: 86_400, data: {}, expected: [] });
    expect(m.rows).toHaveLength(0); // aucun nœud attendu
    expect(INFLUX_FRESHNESS_SOURCES).toHaveLength(10);
    expect(INFLUX_FRESHNESS_SOURCES.every((s) => s.expectedSec > 0 && s.labelKey.startsWith('influxdb.freshness.src.'))).toBe(true);
  });

  it('tableau vide (InfluxDB down, aucune donnée, aucun nœud attendu) → rows vides, counts à 0', () => {
    const m = buildFreshnessModel({ now: NOW, windowSec: 86_400, sources: SRC, data: {}, expected: [] });
    expect(m.rows).toEqual([]);
    expect(m.counts).toEqual({ ok: 0, late: 0, silent: 0, never: 0, na: 0 });
  });

  // --- INF-B/B4 affinement : silences attendus → `na` (B1 vm_metrics 0 VM, B2 heuristique sensors) ---

  const SRC_VM: FreshnessSource[] = [
    { id: 'node_metrics', table: 'node_metrics', writer: 'poller', expectedSec: 5, labelKey: 'x.nm' },
    { id: 'vm_metrics', table: 'vm_metrics', writer: 'poller', expectedSec: 5, labelKey: 'x.vm' },
  ];
  const SRC_TG: FreshnessSource[] = [
    { id: 'sensors', table: 'sensors', writer: 'telegraf', expectedSec: 10, labelKey: 'x.sensors' },
    { id: 'system', table: 'system', writer: 'telegraf', expectedSec: 10, labelKey: 'x.system' },
  ];

  it('B1 : vm_metrics muet sur un nœud sans VM en marche → na (VM arrêtées = silence attendu)', () => {
    const m = buildFreshnessModel({
      now: NOW,
      windowSec: 86_400,
      sources: SRC_VM,
      data: { node_metrics: [{ node: 'n1', lastTs: NOW - 5, cluster: 'ep1' }], vm_metrics: [] },
      expected: [{ cluster: 'ep1', node: 'n1' }],
      runningVmCountByNode: { n1: 0 },
    });
    expect(m.rows.find((r) => r.source === 'vm_metrics')).toMatchObject({ state: 'na' });
    expect(m.rows.find((r) => r.source === 'node_metrics')).toMatchObject({ state: 'ok' });
    expect(m.counts.na).toBe(1);
  });

  it('B1 : vm_metrics muet sur un nœud AVEC VM en marche → silent (vraie anomalie)', () => {
    const m = buildFreshnessModel({
      now: NOW,
      windowSec: 86_400,
      sources: SRC_VM,
      data: { node_metrics: [{ node: 'n1', lastTs: NOW - 5, cluster: 'ep1' }], vm_metrics: [] },
      expected: [{ cluster: 'ep1', node: 'n1' }],
      runningVmCountByNode: { n1: 2 },
    });
    expect(m.rows.find((r) => r.source === 'vm_metrics')).toMatchObject({ state: 'silent' });
    expect(m.counts.na).toBe(0);
  });

  it('B1 : runningVmCountByNode non fourni → aucune neutralisation (rétrocompat, silent conservé)', () => {
    const m = buildFreshnessModel({
      now: NOW,
      windowSec: 86_400,
      sources: SRC_VM,
      data: { node_metrics: [{ node: 'n1', lastTs: NOW - 5, cluster: 'ep1' }], vm_metrics: [] },
      expected: [{ cluster: 'ep1', node: 'n1' }],
    });
    expect(m.rows.find((r) => r.source === 'vm_metrics')).toMatchObject({ state: 'silent' });
  });

  it('B2 : sensors muet mais le nœud écrit une autre source Telegraf → na (Télégraf tourne)', () => {
    const m = buildFreshnessModel({
      now: NOW,
      windowSec: 86_400,
      sources: SRC_TG,
      data: { sensors: [], system: [{ node: 'n1', lastTs: NOW - 5 }] },
      expected: [{ cluster: 'ep1', node: 'n1' }],
    });
    expect(m.rows.find((r) => r.source === 'sensors')).toMatchObject({ state: 'na' });
    expect(m.rows.find((r) => r.source === 'system')).toMatchObject({ state: 'ok' });
    expect(m.counts.na).toBe(1);
  });

  it('B2 : sensors muet ET aucune autre source Telegraf avec data → silent (Télégraf peut-être down)', () => {
    // SRC = node_metrics (poller) + sensors (seul telegraf) → pas d\'autre telegraf avec data.
    const m = buildFreshnessModel({
      now: NOW,
      windowSec: 86_400,
      sources: SRC,
      data: { node_metrics: [{ node: 'n1', lastTs: NOW - 5, cluster: 'ep1' }], sensors: [] },
      expected: [{ cluster: 'ep1', node: 'n1' }],
    });
    expect(m.rows.find((r) => r.source === 'sensors')).toMatchObject({ state: 'silent' });
    expect(m.counts.na).toBe(0);
  });

  it('na jamais depuis never : nœud mort (aucune data) → toutes sources never, même sans VM en marche', () => {
    const m = buildFreshnessModel({
      now: NOW,
      windowSec: 86_400,
      sources: SRC_VM,
      data: {},
      expected: [{ cluster: 'ep1', node: 'ghost' }],
      runningVmCountByNode: { ghost: 0 },
    });
    expect(m.rows.every((r) => r.state === 'never')).toBe(true);
    expect(m.counts.na).toBe(0);
    expect(m.counts.never).toBe(2);
  });
});