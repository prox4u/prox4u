import { describe, expect, it } from 'vitest';
import type { AppContext } from './poller.js';
import { InfluxConsolidator } from './influx-consolidator.js';

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

/** ctx minimal pour le consolidateur (getState est PUR — aucun accès InfluxDB). */
function makeCtx(over: { enabled?: boolean; mock?: boolean } = {}): AppContext {
  return {
    config: { mock: over.mock ?? false, defaultEndpointId: 'ep1' } as AppContext['config'],
    influx: { enabled: over.enabled ?? true } as AppContext['influx'],
    logger,
  } as unknown as AppContext;
}

describe('InfluxConsolidator.getState (INF-B/B1)', () => {
  it('forme valide avant tout cycle : active/windowSec/instances (globale présente)', () => {
    const c = new InfluxConsolidator(makeCtx({ enabled: true }));
    const s = c.getState();
    expect(s.active).toBe(true);
    expect(s.windowSec).toBe(300);
    // L'instance globale est TOUJOURS présente (même sans cycle réussi) — UI stable.
    expect(s.instances.some((i) => i.endpointId === null)).toBe(true);
    expect(s.consecutiveFailures).toBeGreaterThanOrEqual(0);
    // lastCycle/lastTs/lagSec : null ou valeurs typées (dépend de l'état restauré).
    expect(s.lastCycle === null || typeof s.lastCycle.rowsWritten === 'number').toBe(true);
    expect(s.lastTs === null || typeof s.lastTs === 'number').toBe(true);
    expect(s.lagSec === null || typeof s.lagSec === 'number').toBe(true);
  });

  it('active = false quand InfluxDB désactivé OU mock', () => {
    expect(new InfluxConsolidator(makeCtx({ enabled: false })).getState().active).toBe(false);
    expect(new InfluxConsolidator(makeCtx({ enabled: true, mock: true })).getState().active).toBe(false);
    expect(new InfluxConsolidator(makeCtx({ enabled: true, mock: false })).getState().active).toBe(true);
  });

  it('getState est PUR : deux appels → même structure (pas d\'effet de bord, n\'écrit pas)', () => {
    const c = new InfluxConsolidator(makeCtx());
    const a = c.getState();
    const b = c.getState();
    expect(a.windowSec).toBe(b.windowSec);
    expect(a.active).toBe(b.active);
    expect(a.instances.length).toBe(b.instances.length);
    // instances triées par endpointId (null/global en premier).
    const ids = a.instances.map((i) => i.endpointId ?? '');
    expect(ids).toEqual([...ids].sort());
  });
});