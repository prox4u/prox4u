import { describe, expect, it } from 'vitest';
import { PrioritySemaphore } from './gate.js';

/** Attend `ms` millisecondes. */
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('PrioritySemaphore (D7 — S4.1)', () => {
  it('borne de concurrence respectée sous 3× max appels', async () => {
    const sem = new PrioritySemaphore(3);
    let peak = 0;
    await Promise.all(
      Array.from({ length: 9 }, () =>
        sem.run('interactive', async () => {
          peak = Math.max(peak, sem.activeCount());
          await sleep(5);
        }),
      ),
    );
    expect(peak).toBeLessThanOrEqual(3);
    expect(sem.activeCount()).toBe(0);
    expect(sem.pendingCount()).toBe(0);
  });

  it('max < 1 → erreur (garde-fou programmer)', () => {
    expect(() => new PrioritySemaphore(0)).toThrow();
  });

  it('FIFO à priorité égale : ordre de sortie = ordre d’arrivée', async () => {
    const sem = new PrioritySemaphore(1);
    const order: number[] = [];
    const jobs = [1, 2, 3].map((i) =>
      sem.run('interactive', async () => {
        await sleep(3 - i); // le 1er tient le slot le plus longtemps → ordre garanti
        order.push(i);
      }),
    );
    await Promise.all(jobs);
    expect(order).toEqual([1, 2, 3]);
  });

  it('PRIORITÉ : un interactif qui arrive pendant un fond en attente passe DEVANT', async () => {
    const sem = new PrioritySemaphore(1);
    const order: string[] = [];
    // Slot tenu par A ; B (background) puis C (interactive) arrivent en attente.
    const a = sem.run('interactive', async () => {
      await sleep(20);
      order.push('A');
    });
    await sleep(2); // A tient le slot
    const b = sem.run('background', async () => {
      order.push('B');
    });
    const c = sem.run('interactive', async () => {
      order.push('C');
    });
    await sleep(2);
    expect(sem.pendingCount('background')).toBe(1);
    expect(sem.pendingCount('interactive')).toBe(1);
    await Promise.all([a, b, c]);
    // Après A : C (interactive) passe devant B (background) malgré son arrivée.
    expect(order).toEqual(['A', 'C', 'B']);
  });

  it('le slot est TOUJOURS libéré quand fn lève (pas de fuite)', async () => {
    const sem = new PrioritySemaphore(1);
    await expect(
      sem.run('interactive', async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(sem.activeCount()).toBe(0);
    // Le suivant passe.
    await expect(sem.run('interactive', async () => 'ok')).resolves.toBe('ok');
    expect(sem.activeCount()).toBe(0);
  });

  it('fn synchrone (non-Promise) supporté', async () => {
    const sem = new PrioritySemaphore(2);
    await expect(sem.run('background', () => 42)).resolves.toBe(42);
    expect(sem.activeCount()).toBe(0);
  });

  it('pendingCount par priorité et global', async () => {
    const sem = new PrioritySemaphore(1);
    const hold = sem.run('interactive', () => sleep(10));
    await sleep(1);
    const jobs = [
      sem.run('interactive', () => sleep(1)),
      sem.run('background', () => sleep(1)),
      sem.run('background', () => sleep(1)),
    ];
    expect(sem.pendingCount()).toBe(3);
    expect(sem.pendingCount('interactive')).toBe(1);
    expect(sem.pendingCount('background')).toBe(2);
    await Promise.all([hold, ...jobs]);
    expect(sem.pendingCount()).toBe(0);
  });
});