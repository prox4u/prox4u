import { describe, expect, it } from 'vitest';
import { PveLimiter, PVE_DEFAULT_CONCURRENCY } from './pve-limiter.js';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('PveLimiter (D7 — S4.2)', () => {
  it('constante par défaut ≥ 1 (garde-fou)', () => {
    expect(PVE_DEFAULT_CONCURRENCY).toBeGreaterThanOrEqual(1);
  });

  it('borne globale par endpoint malgré N appelants concurrents', async () => {
    const limiter = new PveLimiter(4);
    let peak = 0;
    // 3 « modules » × 6 appels sur le MÊME endpoint → pic ≤ 4 (pas 18).
    await Promise.all(
      [0, 1, 2].flatMap(() =>
        Array.from({ length: 6 }, () =>
          limiter.run('ep1', async () => {
            peak = Math.max(peak, limiter.activeCount('ep1'));
            await sleep(5);
          }),
        ),
      ),
    );
    expect(peak).toBeLessThanOrEqual(4);
    expect(limiter.activeCount('ep1')).toBe(0);
  });

  it('isolation par endpoint : ep1 saturé ne bloque pas ep2', async () => {
    const limiter = new PveLimiter(2);
    const held: Array<() => void> = [];
    const blocker = limiter.run('ep1', () => new Promise<void>((r) => held.push(r)));
    await sleep(2);
    // ep2 passe immédiatement malgré ep1 saturé.
    await expect(limiter.run('ep2', async () => 'ep2-ok')).resolves.toBe('ep2-ok');
    held.forEach((r) => r());
    await blocker;
    expect(limiter.activeCount('ep1')).toBe(0);
  });

  it('map : résultats dans l’ordre des items, concurrence bornée par appel', async () => {
    const limiter = new PveLimiter(16);
    let peak = 0;
    const out = await limiter.map('ep1', [10, 20, 30, 40, 50], async (v) => {
      peak = Math.max(peak, limiter.activeCount('ep1'));
      await sleep(3);
      return v * 2;
    }, 2);
    expect(out).toEqual([20, 40, 60, 80, 100]);
    expect(peak).toBeLessThanOrEqual(2);
  });

  it('map : concurrence demandée > capacité du limiter → clamper', async () => {
    const limiter = new PveLimiter(3);
    let peak = 0;
    await limiter.map('ep1', [1, 2, 3, 4, 5, 6], async () => {
      peak = Math.max(peak, limiter.activeCount('ep1'));
      await sleep(3);
    }, 99);
    expect(peak).toBeLessThanOrEqual(3);
  });

  it('map : liste vide → [] ; erreurs propagées (slot libéré)', async () => {
    const limiter = new PveLimiter(2);
    expect(await limiter.map('ep1', [], async (v: number) => v)).toEqual([]);
    await expect(
      limiter.map('ep1', [1], async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(limiter.activeCount('ep1')).toBe(0);
  });

  it('run : erreurs propagées, le budget est libéré', async () => {
    const limiter = new PveLimiter(1);
    await expect(
      limiter.run('ep1', async () => {
        throw new Error('x');
      }),
    ).rejects.toThrow('x');
    expect(limiter.activeCount('ep1')).toBe(0);
    await expect(limiter.run('ep1', async () => 'ok')).resolves.toBe('ok');
  });
});