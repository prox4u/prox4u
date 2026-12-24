import { describe, expect, it } from 'vitest';
import { buildForecast, linearRegression } from './capacity.js';

describe('linearRegression', () => {
  it('ajuste exactement une droite', () => {
    const pts = [0, 1, 2, 3, 4].map((x) => ({ x, y: 2 * x + 1 }));
    const r = linearRegression(pts);
    expect(r.slope).toBeCloseTo(2, 10);
    expect(r.intercept).toBeCloseTo(1, 10);
    expect(r.r2).toBeCloseTo(1, 10);
  });

  it('pente nulle sur série plate', () => {
    const r = linearRegression([0, 1, 2].map((x) => ({ x, y: 5 })));
    expect(r.slope).toBeCloseTo(0, 10);
    expect(r.r2).toBe(0); // aucune variation à expliquer
  });

  it('gère n < 2 points', () => {
    expect(linearRegression([]).slope).toBe(0);
    expect(linearRegression([{ x: 0, y: 7 }]).intercept).toBe(7);
  });
});

describe('buildForecast', () => {
  const day = 86_400;
  const now = 1_700_000_000;

  it('série croissante → jours avant seuil cohérents', () => {
    // 20 → 49 % sur 30 j, pente = 1 %/j → 90 % dans 41 j, 80 % dans 31 j.
    // R² = 1 (droite parfaite) et pente 1 ≥ 0.49 (1 % de 49) → fiable.
    const steep = Array.from({ length: 30 }, (_, i) => ({
      time: now - (29 - i) * day,
      value: 20 + i,
    }));
    const f = buildForecast('ram', steep, now);
    expect(f.reliable).toBe(true);
    expect(f.slopePerDay).toBeCloseTo(1, 5);
    expect(f.daysTo90).toBe(41);
    expect(f.daysTo80).toBe(31);
    expect(f.projection).toHaveLength(30);
  });

  it('série plate ou décroissante → null (pas de saturation)', () => {
    const flat = Array.from({ length: 30 }, (_, i) => ({ time: now - (29 - i) * day, value: 40 }));
    const fFlat = buildForecast('cpu', flat, now);
    expect(fFlat.daysTo90).toBeNull();
    expect(fFlat.reliable).toBe(false);
    expect(fFlat.projection).toHaveLength(0);

    const down = Array.from({ length: 30 }, (_, i) => ({ time: now - (29 - i) * day, value: 80 - i }));
    const fDown = buildForecast('disk', down, now);
    expect(fDown.daysTo90).toBeNull();
    expect(fDown.reliable).toBe(false);
    expect(fDown.projection).toHaveLength(0);
  });

  it('série bruitée (R² < 0.5) → non fiable, pas d’ETA ni projection', () => {
    // Oscillation ±15 autour d'une tendance à peine montante : la droite
    // n'explique pas la variation → R² bas → garde-fou.
    const noisy = Array.from({ length: 30 }, (_, i) => ({
      time: now - (29 - i) * day,
      value: 50 + i * 0.2 + (i % 2 === 0 ? 15 : -15),
    }));
    const f = buildForecast('cpu', noisy, now);
    expect(f.reliable).toBe(false);
    expect(f.insufficientData).toBe(false);
    expect(f.daysTo80).toBeNull();
    expect(f.daysTo90).toBeNull();
    expect(f.projection).toHaveLength(0);
  });

  it('pente trop faible au regard de la valeur courante → non fiable', () => {
    // Montée linéaire parfaite (R² = 1) de 0.4 pt/jour à partir de 60 % :
    // 0.4 < 0.01 × 60 = 0.6 → garde-fou de pente relative.
    const slow = Array.from({ length: 30 }, (_, i) => ({
      time: now - (29 - i) * day,
      value: 48.4 + i * 0.4,
    }));
    const f = buildForecast('ram', slow, now);
    expect(f.slopePerDay).toBeCloseTo(0.4, 2);
    expect(f.reliable).toBe(false);
    expect(f.daysTo90).toBeNull();
    expect(f.projection).toHaveLength(0);
  });

  it('moins de 7 jours → insufficientData, pas de projection', () => {
    const short = Array.from({ length: 3 }, (_, i) => ({ time: now - (2 - i) * day, value: 50 + i }));
    const f = buildForecast('ram', short, now);
    expect(f.insufficientData).toBe(true);
    expect(f.projection).toHaveLength(0);
    expect(f.daysTo90).toBeNull();
  });

  it('projection bornée à [0, 100]', () => {
    // 70 → 99 % sur 30 j, pente = 1 %/j (fiable : 1 ≥ 0.01 × 99 = 0.99).
    const steep = Array.from({ length: 30 }, (_, i) => ({
      time: now - (29 - i) * day,
      value: 70 + i,
    }));
    const f = buildForecast('disk', steep, now);
    expect(f.reliable).toBe(true);
    expect(f.projection.length).toBeGreaterThan(0);
    for (const p of f.projection) expect(p.value).toBeLessThanOrEqual(100);
  });
});

// --- BKP-F (plan 33 vague 3) : plateau de rétention ---------------------------------

describe('buildForecast — plateau de rétention (BKP-F)', () => {
  const day = 86_400;
  const now = 1_700_000_000;
  // Série de référence : 20 → 49 % sur 30 j (pente 1 %/j, R² = 1, fiable).
  const rising = Array.from({ length: 30 }, (_, i) => ({ time: now - (29 - i) * day, value: 20 + i }));
  // Série bruitée du garde-fou R² (même oscillation ±15).
  const noisy = Array.from({ length: 30 }, (_, i) => ({
    time: now - (29 - i) * day,
    value: 50 + i * 0.2 + (i % 2 === 0 ? 15 : -15),
  }));

  it('plateau < 80 % → cappedByRetention, daysTo90/80 null, projection aplatie au plateau', () => {
    const f = buildForecast('disk', rising, now, 70);
    expect(f.cappedByRetention).toBe(true);
    expect(f.reliable).toBe(true); // « plafonné » vient de la politique, pas de la régression
    expect(f.steadyStatePct).toBe(70);
    expect(f.daysTo90).toBeNull(); // jamais atteinte
    expect(f.daysTo80).toBeNull(); // plateau sous 80 → jamais franchi
    expect(f.projection).toHaveLength(30);
    for (const p of f.projection) expect(p.value).toBeLessThanOrEqual(70);
    // La courbe linéaire (49 + 1/j) atteint 70 au jour 21 puis PLAT.
    expect(f.projection[20]!.value).toBe(70);
    expect(f.projection[29]!.value).toBe(70);
  });

  it('plateau entre 80 et 90 % → daysTo80 linéaire valable, daysTo90 null', () => {
    const f = buildForecast('disk', rising, now, 85);
    expect(f.cappedByRetention).toBe(true);
    expect(f.daysTo80).toBe(31); // (80 − 49) / 1
    expect(f.daysTo90).toBeNull();
    expect(f.steadyStatePct).toBe(85);
  });

  it('plateau ≥ 90 % → non plafonné : ETA linéaire conservé, steadyStatePct rapporté', () => {
    const f = buildForecast('disk', rising, now, 95);
    expect(f.cappedByRetention).toBe(false);
    expect(f.steadyStatePct).toBe(95);
    expect(f.daysTo90).toBe(41); // saturation réelle — l'ETA linéaire tient
    expect(f.daysTo80).toBe(31);
    expect(f.projection).toHaveLength(30);
  });

  it('sans plateau → comportement inchangé (capped false, steadyStatePct null)', () => {
    const f = buildForecast('disk', rising, now);
    expect(f.cappedByRetention).toBe(false);
    expect(f.steadyStatePct).toBeNull();
    expect(f.daysTo90).toBe(41);
    const fNull = buildForecast('disk', rising, now, null);
    expect(fNull).toEqual(f);
  });

  it('plateau + tendance NON fiable → reliable true (énoncé politique), curve et ETA absentes', () => {
    const f = buildForecast('disk', noisy, now, 70);
    expect(f.cappedByRetention).toBe(true);
    expect(f.reliable).toBe(true);
    expect(f.projection).toEqual([]); // garde-fou conservé : pas de courbe inventée
    expect(f.daysTo80).toBeNull();
    expect(f.daysTo90).toBeNull();
    expect(f.steadyStatePct).toBe(70);
  });

  it('données insuffisantes (< 7 j) → retour anticipé inchangé (plateau ignoré)', () => {
    const f = buildForecast('disk', rising.slice(0, 5), now, 70);
    expect(f.insufficientData).toBe(true);
    expect(f.cappedByRetention).toBe(false);
    expect(f.steadyStatePct).toBeNull();
  });
});
