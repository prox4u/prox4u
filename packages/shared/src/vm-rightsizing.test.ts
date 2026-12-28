import { describe, expect, it } from 'vitest';
import { vmRightsizing } from './vm-rightsizing';

const GIB = 1024 ** 3;
const alloc = { cores: 8, memBytes: 16 * GIB };
const pts = (n: number, cpu: number, mem: number) =>
  Array.from({ length: n }, () => ({ cpuPct: cpu, memBytes: mem }));

describe('vmRightsizing (58e VMS-F F1, plan 58)', () => {
  it('pas de points → noData', () => {
    const r = vmRightsizing([], alloc);
    expect(r.verdict).toBe('noData');
    expect(r.suggestion).toBeNull();
  });

  it('p95 CPU 5 % → surdimensionnée, suggestion ≈ 60 % cible', () => {
    const r = vmRightsizing(pts(20, 5, 2 * GIB), alloc);
    expect(r.cpuP95).toBe(5);
    expect(r.verdict).toBe('oversized');
    expect(r.suggestion?.cores).toBe(Math.max(1, Math.round((8 * 5) / 60)));
    expect(r.suggestion?.memBytes).toBe(Math.ceil((2 * GIB) / 0.6 / GIB) * GIB);
  });

  it('p95 CPU 95 % → sous-dimensionnée, suggestion +25 % arrondie', () => {
    const r = vmRightsizing(pts(20, 95, 15.5 * GIB), alloc);
    expect(r.verdict).toBe('undersized');
    expect(r.suggestion?.cores).toBe(Math.ceil(8 * 1.25));
    expect(r.suggestion?.memBytes).toBe(20 * GIB); // 16 Go × 1.25 arrondi au Go supérieur
  });

  it('p95 dans la zone (50 %) → ok, pas de suggestion', () => {
    const r = vmRightsizing(pts(20, 50, 8 * GIB), alloc);
    expect(r.verdict).toBe('ok');
    expect(r.suggestion).toBeNull();
  });

  it('p95 = percentile réel (tri + index ceil(0.95×(n−1)))', () => {
    const points = Array.from({ length: 21 }, (_, i) => ({ cpuPct: i, memBytes: null }));
    const r = vmRightsizing(points, alloc);
    expect(r.cpuP95).toBe(19); // index ceil(0.95×(21−1)) = 19 → valeur 19
  });

  it('valeurs null ignorées (série partielle)', () => {
    const r = vmRightsizing([{ cpuPct: null, memBytes: null }, { cpuPct: 40, memBytes: 4 * GIB }], alloc);
    expect(r.cpuP95).toBe(40);
    expect(r.verdict).toBe('ok');
  });
});