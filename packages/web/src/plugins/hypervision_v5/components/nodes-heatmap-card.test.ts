import { describe, expect, it } from 'vitest';
import { heatmapTone } from './nodes-heatmap-card';
import { DEFAULT_OVERCOMMIT_CONFIG, type NodeHealth } from '@prox4u/shared';

/** Nœud minimal (seuls online / sévérités d'usage / ha importent à la tuile). */
function node(over: Partial<NodeHealth> = {}): NodeHealth {
  return {
    node: 'n1',
    online: true,
    siteId: null,
    cpuPct: 10,
    ramPct: 20,
    diskPct: 30,
    uptimeSec: 1000,
    severity: 'ok',
    cpus: 4,
    memUsedBytes: null,
    memTotalBytes: null,
    rootfsUsedBytes: null,
    rootfsTotalBytes: null,
    loadavg: null,
    cpuAllocCores: 0,
    ramAllocBytes: 0,
    ...over,
  };
}

describe('heatmapTone (plan 24 — D1/D3)', () => {
  it('hors ligne → crit (jamais de valeur inventée)', () => {
    expect(heatmapTone(node({ online: false }), DEFAULT_OVERCOMMIT_CONFIG)).toBe('crit');
  });

  const maintenance = { crmState: 'maintenance', lrmState: 'maintenance', maintenanceRequested: false } as NodeHealth['ha'];

  it('maintenance → warn (état volontaire, D3) même à faible usage', () => {
    expect(heatmapTone(node({ ha: maintenance }), DEFAULT_OVERCOMMIT_CONFIG)).toBe('warn');
  });

  it('pire sévérité d’usage CPU/RAM/disque (D1)', () => {
    const cfg = DEFAULT_OVERCOMMIT_CONFIG;
    // Seuils par défaut : warn >= 70, crit > 90 (overcommit.json usage).
    expect(heatmapTone(node({ cpuPct: 80, ramPct: 10, diskPct: 10 }), cfg)).toBe('warn');
    expect(heatmapTone(node({ cpuPct: 10, ramPct: 95, diskPct: 10 }), cfg)).toBe('crit');
    expect(heatmapTone(node({ cpuPct: 80, ramPct: 95, diskPct: 10 }), cfg)).toBe('crit'); // pire = crit
    expect(heatmapTone(node({ cpuPct: 10, ramPct: 20, diskPct: 30 }), cfg)).toBe('ok');
  });

  it('hors ligne prime sur maintenance et sur l’usage', () => {
    expect(heatmapTone(node({ online: false, cpuPct: 99, ha: maintenance }), DEFAULT_OVERCOMMIT_CONFIG)).toBe('crit');
  });
});