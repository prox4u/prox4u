import { describe, expect, it } from 'vitest';
import { InfluxQueryGate, INFLUX_GATE_DEFAULT_CONCURRENCY } from './influx-gate.js';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('InfluxQueryGate (D7 — S4.3)', () => {
  it('constante par défaut ≥ 1', () => {
    expect(INFLUX_GATE_DEFAULT_CONCURRENCY).toBeGreaterThanOrEqual(1);
  });

  it('borne de concurrence (interactive + fond confondus)', async () => {
    const gate = new InfluxQueryGate(3);
    let peak = 0;
    await Promise.all(
      Array.from({ length: 9 }, (_, i) =>
        gate.run(i % 2 === 0 ? 'interactive' : 'background', async () => {
          peak = Math.max(peak, gate.activeCount());
          await sleep(5);
        }),
      ),
    );
    expect(peak).toBeLessThanOrEqual(3);
    expect(gate.activeCount()).toBe(0);
  });

  it('PRIORITÉ D7 : sous saturation, l’interactif qui arrive passe devant le fond en attente', async () => {
    const gate = new InfluxQueryGate(1);
    const order: string[] = [];
    const hold = gate.interactive(async () => {
      await sleep(15);
      order.push('hold');
    });
    await sleep(2);
    const bg = gate.background(async () => {
      order.push('bg');
    });
    const inter = gate.interactive(async () => {
      order.push('inter');
    });
    await sleep(2);
    expect(gate.pendingCount('background')).toBe(1);
    await Promise.all([hold, bg, inter]);
    expect(order).toEqual(['hold', 'inter', 'bg']);
  });

  it('interactive/background/run : valeurs de retour propagées, erreurs propagées, slots libérés', async () => {
    const gate = new InfluxQueryGate(2);
    await expect(gate.interactive(async () => 1)).resolves.toBe(1);
    await expect(gate.background(() => 2)).resolves.toBe(2);
    await expect(
      gate.interactive(async () => {
        throw new Error('x');
      }),
    ).rejects.toThrow('x');
    expect(gate.activeCount()).toBe(0);
    expect(gate.pendingCount()).toBe(0);
  });
});