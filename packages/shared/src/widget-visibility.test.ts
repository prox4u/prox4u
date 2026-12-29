import { describe, expect, it } from 'vitest';
import { visibleWidgetSpecs } from './widget-visibility';

describe('visibleWidgetSpecs (62 OVW-E arbitrage C)', () => {
  const specs = [
    { id: 'res-cpu' },
    { id: 'costs-month', module: 'costs' },
    { id: 'audit-summary', module: 'audit' },
    { id: 'ep-x' },
  ];

  it('module absent → toujours visible ; module autorisé → visible', () => {
    const out = visibleWidgetSpecs(specs, ['costs', 'audit']);
    expect(out.map((s) => s.id)).toEqual(['res-cpu', 'costs-month', 'audit-summary', 'ep-x']);
  });

  it('module NON autorisé → la spec disparaît du catalogue', () => {
    const out = visibleWidgetSpecs(specs, ['costs']);
    expect(out.map((s) => s.id)).toEqual(['res-cpu', 'costs-month', 'ep-x']);
  });

  it('liste vide → uniquement les specs sans exigence de module', () => {
    const out = visibleWidgetSpecs(specs, []);
    expect(out.map((s) => s.id)).toEqual(['res-cpu', 'ep-x']);
  });
});