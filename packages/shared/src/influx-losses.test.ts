import { describe, it, expect } from 'vitest';
import { computeWindowLoss, emptyLossWindow } from './influx-losses.js';
import type { InfluxCounterSample } from './influx-losses.js';

/** Échantillon complet (3 compteurs) — raccourci de test. */
const s = (t: number, dropped: number | null, failedBatches: number | null, flushed: number | null): InfluxCounterSample => ({
  t,
  dropped,
  failedBatches,
  flushed,
});

describe('computeWindowLoss (INF-B/B2 — pertes fenêtrées influxdb_self)', () => {
  it('hausses simples : somme des deltas des 3 compteurs sur la fenêtre', () => {
    const out = computeWindowLoss([s(0, 0, 0, 100), s(300, 2, 1, 250), s(600, 5, 1, 400)]);
    expect(out.dropped).toBe(5); // 0 → 2 → 5
    expect(out.failedBatches).toBe(1); // 0 → 1 → 1
    expect(out.flushed).toBe(300); // 100 → 250 → 400
    expect(out.resets).toBe(0);
    expect(out.samples).toBe(3);
  });

  it('buckets null sautés : le delta se calcule jusqu à la valeur connue suivante (le trou ne remet pas à zéro)', () => {
    const out = computeWindowLoss([s(0, 1, 0, 10), s(300, null, null, null), s(600, 4, 2, 35)]);
    expect(out.dropped).toBe(3);
    expect(out.failedBatches).toBe(2);
    expect(out.flushed).toBe(25);
    expect(out.resets).toBe(0);
    expect(out.samples).toBe(3); // le bucket null compte comme analysé
  });

  it('remise à zéro (redémarrage) : contribut 0, resets = 1 PAR ÉCHANTILLON (pas 3), hausse suivante comptée', () => {
    // dropped 10 → 3 (restart : le cumul repart de 0) → 8 ; les 3 compteurs baissent ensemble.
    const out = computeWindowLoss([s(0, 10, 4, 100), s(300, 3, 1, 20), s(600, 8, 2, 45)]);
    expect(out.resets).toBe(1); // UN événement (les 3 compteurs repartent au même restart)
    expect(out.dropped).toBe(5); // 3 → 8 (les pertes AVANT le restart dans la fenêtre sont inaccessibles)
    expect(out.failedBatches).toBe(1); // 1 → 2
    expect(out.flushed).toBe(25); // 20 → 45
  });

  it('deux redémarrages dans la fenêtre → resets = 2, seule la hausse entre les deux restarts compte', () => {
    // dropped : 10 → 2 (RESET) → 9 (+7) → 1 (RESET) — seules les hausses comptent.
    const out = computeWindowLoss([s(0, 10, 0, 0), s(300, 2, 0, 0), s(600, 9, 0, 0), s(900, 1, 0, 0)]);
    expect(out.resets).toBe(2);
    expect(out.dropped).toBe(7); // 2 → 9
  });

  it('série entièrement null → tout à zéro, samples comptés', () => {
    const out = computeWindowLoss([s(0, null, null, null), s(300, null, null, null)]);
    expect(out).toEqual({ dropped: 0, failedBatches: 0, flushed: 0, resets: 0, samples: 2 });
  });

  it('échantillon unique → baseline seule, rien à sommer', () => {
    const out = computeWindowLoss([s(0, 42, 7, 999)]);
    expect(out).toEqual({ dropped: 0, failedBatches: 0, flushed: 0, resets: 0, samples: 1 });
  });

  it('fenêtre vide → zéros (samples 0)', () => {
    expect(computeWindowLoss([])).toEqual(emptyLossWindow(0));
    expect(computeWindowLoss([]).samples).toBe(0);
  });

  it('compteurs inchangés (file bloquée, rien écoulé) → pertes 0, pas de faux reset', () => {
    const out = computeWindowLoss([s(0, 5, 1, 10), s(300, 5, 1, 10), s(600, 5, 1, 10)]);
    expect(out.dropped).toBe(0);
    expect(out.failedBatches).toBe(0);
    expect(out.flushed).toBe(0);
    expect(out.resets).toBe(0);
  });

  it('delta nul strict (v == prev) → pas de reset (seule une BAISSE compte)', () => {
    const out = computeWindowLoss([s(0, 5, 0, 0), s(300, 5, 0, 0)]);
    expect(out.resets).toBe(0);
  });
});