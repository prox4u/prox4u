import { describe, expect, it } from 'vitest';
import {
  EMPTY_PRUNE_POLICY,
  hasPrunePolicy,
  parsePrunePolicy,
  retainedCount,
  simulatePrune,
  simulateRetentionFootprint,
  steadyStateFootprintBytes,
  type PrunePolicy,
} from './retention.js';

/**
 * BKP-F (plan 33 vague 3) — rétention : parse, prune simulé (buckets avec
 * recouvrement), régime stable, empreinte. Cas de référence de la spec 03 §F :
 * série quotidienne 60 j + keep-daily=14 → 14 retenus ; recouvrements
 * last/daily/weekly validés sur des cas déterministes.
 */

const GB = 1024 ** 3;
/** Ancre déterministe : lundi 1er janvier 2024, minuit UTC. */
const ANCHOR = Math.floor(Date.UTC(2024, 0, 1) / 1000);
const DAY = 86_400;

/** Série quotidienne : i=0 → ancre (le plus récent), i=59 → ancre − 59 j. */
function dailySeries(n = 60): number[] {
  return Array.from({ length: n }, (_, i) => ANCHOR - i * DAY);
}

function policy(over: Partial<PrunePolicy>): PrunePolicy {
  return { ...EMPTY_PRUNE_POLICY, ...over };
}

describe('parsePrunePolicy', () => {
  it('chaîne PVE réaliste → buckets corrects', () => {
    expect(parsePrunePolicy('keep-last=7,keep-daily=14,keep-weekly=4')).toEqual({
      last: 7, hourly: 0, daily: 14, weekly: 4, monthly: 0, yearly: 0,
    });
  });

  it('chaîne vide / null / undefined → politique vide (0 partout)', () => {
    for (const s of ['', '   ', null, undefined]) {
      expect(parsePrunePolicy(s)).toEqual(EMPTY_PRUNE_POLICY);
    }
  });

  it('tokens inconnus (keep-all…) et valeurs invalides ignorés', () => {
    expect(parsePrunePolicy('keep-all=1')).toEqual(EMPTY_PRUNE_POLICY);
    expect(parsePrunePolicy('keep-daily=-3,keep-weekly=abc,keep-monthly,keep-last=0')).toEqual(EMPTY_PRUNE_POLICY);
  });

  it('tolérant aux espaces et aux suffixes (parseInt) ; dernier token gagne', () => {
    expect(parsePrunePolicy(' keep-daily = 7 ')).toEqual(policy({ daily: 7 }));
    expect(parsePrunePolicy('keep-daily=7d').daily).toBe(7);
    expect(parsePrunePolicy('keep-daily=7,keep-daily=3').daily).toBe(3);
  });

  it('les 6 buckets se parsent', () => {
    const p = parsePrunePolicy('keep-last=1,keep-hourly=2,keep-daily=3,keep-weekly=4,keep-monthly=5,keep-yearly=6');
    expect(p).toEqual({ last: 1, hourly: 2, daily: 3, weekly: 4, monthly: 5, yearly: 6 });
  });
});

describe('hasPrunePolicy', () => {
  it('vide → false ; un bucket > 0 → true', () => {
    expect(hasPrunePolicy(EMPTY_PRUNE_POLICY)).toBe(false);
    expect(hasPrunePolicy(policy({ yearly: 1 }))).toBe(true);
  });
});

describe('simulatePrune', () => {
  it('série quotidienne 60 j + keep-daily=14 → 14 retenus (cas de référence spec)', () => {
    const retained = simulatePrune(dailySeries(60), policy({ daily: 14 }), ANCHOR);
    expect(retained).toHaveLength(14);
    // Les 14 plus récents (i=0..13), triés croissant.
    expect(retained[0]).toBe(ANCHOR - 13 * DAY);
    expect(retained[13]).toBe(ANCHOR);
  });

  it('politique vide → AUCUN retenu (l\'appelant garde hasPrunePolicy)', () => {
    expect(simulatePrune(dailySeries(10), EMPTY_PRUNE_POLICY, ANCHOR)).toEqual([]);
  });

  it('keep-last=N → les N plus récents quel que soit l\'espacement', () => {
    const retained = simulatePrune(dailySeries(60), policy({ last: 5 }), ANCHOR);
    expect(retained).toEqual(Array.from({ length: 5 }, (_, i) => ANCHOR - (4 - i) * DAY));
  });

  it('keep-last > taille de la série → tout retenu', () => {
    expect(simulatePrune(dailySeries(3), policy({ last: 10 }), ANCHOR)).toHaveLength(3);
  });

  it('recouvrement last ∪ daily : keep-last couvert par daily ne fait pas grandir l\'union', () => {
    // keep-last=3 ⊂ keep-daily=14 (série quotidienne) → union = 14.
    const r = simulatePrune(dailySeries(60), policy({ last: 3, daily: 14 }), ANCHOR);
    expect(r).toHaveLength(14);
    // keep-last=20 ⊃ keep-daily=3 → union = 20.
    const r2 = simulatePrune(dailySeries(60), policy({ last: 20, daily: 3 }), ANCHOR);
    expect(r2).toHaveLength(20);
  });

  it('recouvrement weekly ∪ daily : keep-weekly=3 ajoute la semaine hors fenêtre daily', () => {
    // Ancre LUNDI 2024-01-01 (W01-2024) ; la série déborde dans la semaine
    // ISO précédente dont le snapshot le PLUS RÉCENT est le DIMANCHE (i=1,
    // 2023-12-31) — sémantique Borg : premier rencontré en ordre antéchronologique.
    // keep-daily=7 → i=0..6 ; keep-weekly=3 → i=0 (W01-2024), i=1 (W52-2023),
    // i=8 (W51-2023, dimanche 2023-12-24) → union = 8 (i=7 hors sélection).
    const r = simulatePrune(dailySeries(60), policy({ daily: 7, weekly: 3 }), ANCHOR);
    expect(r).toHaveLength(8);
    expect(r).toContain(ANCHOR - 8 * DAY); // i=8 — la semaine non couverte par daily
    expect(r).not.toContain(ANCHOR - 7 * DAY); // i=7 — même semaine ISO que i=1
  });

  it('keep-weekly seul → un par semaine ISO (dimanche le plus récent des semaines passées)', () => {
    const r = simulatePrune(dailySeries(60), policy({ weekly: 3 }), ANCHOR);
    expect(r).toEqual([ANCHOR - 8 * DAY, ANCHOR - DAY, ANCHOR]); // i=8, i=1, i=0 (croissant)
  });

  it('keep-hourly : plusieurs snapshots par jour → un par heure distincte', () => {
    // 12 snapshots à 1 h d'intervalle + keep-hourly=5 → les 5 plus récents.
    const hourly = Array.from({ length: 12 }, (_, i) => ANCHOR - i * 3600);
    const r = simulatePrune(hourly, policy({ hourly: 5 }), ANCHOR);
    expect(r).toHaveLength(5);
    expect(r[4]).toBe(ANCHOR);
    expect(r[0]).toBe(ANCHOR - 4 * 3600);
  });

  it('keep-monthly / keep-yearly sur série quotidienne', () => {
    // 60 j depuis 2024-01-01 → traverse janvier + décembre 2023 → keep-monthly=2 → 2.
    const r = simulatePrune(dailySeries(60), policy({ monthly: 2 }), ANCHOR);
    expect(r).toHaveLength(2);
    // 800 j → 4 années civiles → keep-yearly=2 → 2 (plus récent de 2024 + de 2023).
    const r2 = simulatePrune(dailySeries(800), policy({ yearly: 2 }), ANCHOR);
    expect(r2).toHaveLength(2);
  });

  it('instants futurs (> nowSec) et doublons ignorés', () => {
    const series = [...dailySeries(5), ANCHOR + 10 * DAY, ANCHOR + 99 * DAY, ANCHOR, ANCHOR];
    const r = simulatePrune(series, policy({ last: 5 }), ANCHOR);
    expect(r).toHaveLength(5); // les 5 réels (doublon déduit, futurs exclus)
    expect(r.every((t) => t <= ANCHOR)).toBe(true);
  });

  it('série vide / tous futurs → []', () => {
    expect(simulatePrune([], policy({ daily: 7 }), ANCHOR)).toEqual([]);
    expect(simulatePrune([ANCHOR + 5, ANCHOR + 10], policy({ daily: 7 }), ANCHOR)).toEqual([]);
  });

  it('déterministe : même entrée → même sortie ; entrée non mutée', () => {
    const series = dailySeries(30);
    const copy = [...series];
    const a = simulatePrune(series, policy({ daily: 7, weekly: 2 }), ANCHOR);
    const b = simulatePrune(series, policy({ daily: 7, weekly: 2 }), ANCHOR);
    expect(a).toEqual(b);
    expect(series).toEqual(copy);
  });
});

describe('retainedCount', () => {
  it('keep-daily=14 à 1/jour → 14 (régime stable)', () => {
    expect(retainedCount(policy({ daily: 14 }), 1)).toBe(14);
  });

  it('cadence 2/jour : keep-daily=14 → toujours 14 (un par jour)', () => {
    expect(retainedCount(policy({ daily: 14 }), 2)).toBe(14);
  });

  it('recouvrement : keep-last=7 + keep-daily=14 → 14', () => {
    expect(retainedCount(policy({ last: 7, daily: 14 }), 1)).toBe(14);
  });

  it('buckets longs traversés par la série de 800 j', () => {
    expect(retainedCount(policy({ weekly: 8 }), 1)).toBe(8);
    expect(retainedCount(policy({ monthly: 6 }), 1)).toBe(6);
    expect(retainedCount(policy({ yearly: 2 }), 1)).toBe(2);
  });

  it('politique vide ou cadence ≤ 0 → 0', () => {
    expect(retainedCount(EMPTY_PRUNE_POLICY, 1)).toBe(0);
    expect(retainedCount(policy({ daily: 7 }), 0)).toBe(0);
    expect(retainedCount(policy({ daily: 7 }), -1)).toBe(0);
  });
});

describe('steadyStateFootprintBytes', () => {
  it('retention × taille marginale', () => {
    expect(steadyStateFootprintBytes(14, 2 * GB)).toBe(28 * GB);
    expect(steadyStateFootprintBytes(0, 5 * GB)).toBe(0);
  });

  it('bornes : négatifs / NaN → 0', () => {
    expect(steadyStateFootprintBytes(-3, 2 * GB)).toBe(0);
    expect(steadyStateFootprintBytes(14, -1)).toBe(0);
    expect(steadyStateFootprintBytes(14, Number.NaN)).toBe(0);
  });
});
describe('simulateRetentionFootprint (SIM MVP, plan 43)', () => {
  const NOW = ANCHOR + 700 * DAY; // après l'historique quotidien 60 j

  it('capped : empreinte stable sous la capacité → jamais de saturation', () => {
    const r = simulateRetentionFootprint({
      snapshotTimesSec: dailySeries(30),
      marginalBytesPerSnapshot: 100 * 1024 * 1024, // 100 Mio/jour
      policy: policy({ last: 7, daily: 14, weekly: 4, monthly: 6, yearly: 2 }),
      nowSec: NOW,
      capacityBytes: 5 * GB,
      usedBytes: 1 * GB,
    });
    expect(r.verdict).toBe('capped');
    expect(r.etaSaturationSec).toBeNull();
    expect(r.steadyFootprint).toBeLessThan(5 * GB);
    expect(r.points.length).toBeGreaterThan(1);
    expect(r.cadencePerDay).toBe(1);
  });

  it('saturates + ETA linéaire : régime stable au-dessus de la capacité', () => {
    const r = simulateRetentionFootprint({
      snapshotTimesSec: dailySeries(30),
      marginalBytesPerSnapshot: 1 * GB, // 1 Gio/jour
      policy: policy({ last: 7, daily: 14, weekly: 4, monthly: 6, yearly: 2 }),
      nowSec: NOW,
      capacityBytes: 5 * GB,
      usedBytes: 0,
    });
    expect(r.verdict).toBe('saturates');
    expect(r.etaSaturationSec).not.toBeNull();
    // 1 Gio/jour × capacité 5 Gio (utilisé 0) → saturation ≈ 5 jours.
    expect(r.etaSaturationSec! - NOW).toBeGreaterThanOrEqual(4 * DAY);
    expect(r.etaSaturationSec! - NOW).toBeLessThanOrEqual(6 * DAY);
  });

  it('capacité null → unknown ; politique vide → unknown (« tout garder », hors modèle)', () => {
    const base = { snapshotTimesSec: dailySeries(10), marginalBytesPerSnapshot: GB, nowSec: NOW, usedBytes: 0 };
    const noCap = simulateRetentionFootprint({
      ...base,
      capacityBytes: null,
      policy: policy({ last: 7 }),
    });
    expect(noCap.verdict).toBe('unknown');
    const empty = simulateRetentionFootprint({ ...base, capacityBytes: 5 * GB, policy: EMPTY_PRUNE_POLICY });
    expect(empty.verdict).toBe('unknown');
    expect(empty.points.every((p) => p.retainedCount === 0)).toBe(true);
  });

  it('historique vide → repli cadence 1/jour, la simulation tient', () => {
    const r = simulateRetentionFootprint({
      snapshotTimesSec: [],
      marginalBytesPerSnapshot: 100 * 1024 * 1024,
      policy: policy({ last: 7, daily: 14 }),
      nowSec: NOW,
      capacityBytes: 5 * GB,
      usedBytes: 0,
    });
    expect(r.cadencePerDay).toBe(1);
    expect(r.points.length).toBeGreaterThan(1);
  });

  it('empreinte = retenus × marginale à chaque pas ; retenus ≤ bucket daily', () => {
    const marginal = 200 * 1024 * 1024;
    const r = simulateRetentionFootprint({
      snapshotTimesSec: dailySeries(30),
      marginalBytesPerSnapshot: marginal,
      policy: policy({ last: 7, daily: 14 }),
      nowSec: NOW,
      capacityBytes: null,
      usedBytes: null,
    });
    for (const p of r.points) expect(p.footprintBytes).toBe(p.retainedCount * marginal);
    expect(r.retainedNow).toBeLessThanOrEqual(14);
    // Le pas initial voit tout l'historique ≤ now : 14 jours distincts retenus.
    expect(r.retainedNow).toBe(14);
  });
});

describe('simulateRetentionFootprint — cadence estimée', () => {
  const NOW = ANCHOR + 700 * DAY;
  it('historique clairsemé (3 snapshots) → repli 1/jour EXPLICITE, pas de médiane bruitée', () => {
    const sparse = [NOW - 2 * DAY, NOW - 1 * DAY, NOW - 90 * DAY];
    const r = simulateRetentionFootprint({
      snapshotTimesSec: sparse,
      marginalBytesPerSnapshot: GB,
      policy: policy({ daily: 14 }),
      nowSec: NOW,
      capacityBytes: null,
      usedBytes: null,
    });
    expect(r.cadencePerDay).toBe(1);
    expect(r.cadenceEstimated).toBe(true);
  });
  it('historique dense (30 snapshots) → cadence mesurée, pas estimée', () => {
    const r = simulateRetentionFootprint({
      snapshotTimesSec: dailySeries(30),
      marginalBytesPerSnapshot: GB,
      policy: policy({ daily: 14 }),
      nowSec: NOW,
      capacityBytes: null,
      usedBytes: null,
    });
    expect(r.cadencePerDay).toBe(1);
    expect(r.cadenceEstimated).toBe(false);
  });
});
