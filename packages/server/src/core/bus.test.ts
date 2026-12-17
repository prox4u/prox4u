import { describe, expect, it, vi } from 'vitest';
import { BUS_CHANNEL_MODULES_CHANGED, MemoryBus } from './bus.js';

describe('MemoryBus (K5 — S1.2)', () => {
  it('publie vers les abonnés d’un canal (ordre d’inscription)', () => {
    const bus = new MemoryBus();
    const order: string[] = [];
    bus.subscribe('x', () => order.push('a'));
    bus.subscribe('x', () => order.push('b'));
    bus.publish('x', {});
    expect(order).toEqual(['a', 'b']);
  });

  it('isole les canaux : un abonné d’un canal ne reçoit pas les autres', () => {
    const bus = new MemoryBus();
    const received: unknown[] = [];
    bus.subscribe(BUS_CHANNEL_MODULES_CHANGED, (p) => received.push(p));
    bus.publish('autre-canal', { nope: true });
    expect(received).toHaveLength(0);
    bus.publish(BUS_CHANNEL_MODULES_CHANGED, { id: 'docs', globallyEnabled: false });
    expect(received).toEqual([{ id: 'docs', globallyEnabled: false }]);
  });

  it('désabonnement : le handler n’est plus appelé, le canal se vide', () => {
    const bus = new MemoryBus();
    const fn = vi.fn();
    const unsub = bus.subscribe('x', fn);
    bus.publish('x', 1);
    expect(fn).toHaveBeenCalledTimes(1);
    unsub();
    bus.publish('x', 2);
    expect(fn).toHaveBeenCalledTimes(1);
    // Publier sur un canal sans abonnés est un no-op sans erreur.
    expect(() => bus.publish('x', 3)).not.toThrow();
  });

  it('erreurs d’un abonné ISOLÉES : les autres abonnés + le producteur ne sont pas bloqués', () => {
    const onError = vi.fn();
    const bus = new MemoryBus(onError);
    const ok = vi.fn();
    bus.subscribe('x', () => {
      throw new Error('boom');
    });
    bus.subscribe('x', ok);
    expect(() => bus.publish('x', { a: 1 })).not.toThrow();
    expect(ok).toHaveBeenCalledWith({ a: 1 });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toBe('x');
  });

  it('un handler peut se désabonner pendant la diffusion sans casser le cycle', () => {
    const bus = new MemoryBus();
    const second = vi.fn();
    const unsubSecond = bus.subscribe('x', second);
    bus.subscribe('x', () => unsubSecond());
    bus.publish('x', {});
    expect(second).toHaveBeenCalledTimes(1); // copié avant diffusion → appelé ce coup-ci
    bus.publish('x', {});
    expect(second).toHaveBeenCalledTimes(1); // plus abonné
  });
});
