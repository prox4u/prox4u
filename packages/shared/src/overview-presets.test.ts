import { describe, expect, it } from 'vitest';
import { OVERVIEW_PRESETS, packPresetLayout, type PresetWidgetDef } from './overview-presets';

const defs: PresetWidgetDef[] = [
  { id: 'a', default: { w: 4, h: 2 } },
  { id: 'b', default: { w: 12, h: 4 } },
  { id: 'c', default: { w: 6, h: 3 } },
  { id: 'd', default: { w: 6, h: 3 } },
];

describe('packPresetLayout (62 OVW-E lot ⑥)', () => {
  it('first-fit : a,b côte à côte si possible, sinon empilement sans chevauchement', () => {
    const out = packPresetLayout(['a', 'c', 'd', 'b'], defs);
    expect(out.map((p) => p.widgetId)).toEqual(['a', 'c', 'd', 'b']);
    // aucun chevauchement 2 à 2
    for (let i = 0; i < out.length; i++) {
      for (let j = i + 1; j < out.length; j++) {
        const p = out[i]!;
        const q = out[j]!;
        const overlap = p.x < q.x + q.w && p.x + p.w > q.x && p.y < q.y + q.h && p.y + p.h > q.y;
        expect(overlap).toBe(false);
      }
    }
    // b (w=12) va en dessous de tout
    expect(out[3]!.y).toBeGreaterThan(0);
  });

  it('id inconnu ignoré ; w borné à cols', () => {
    const out = packPresetLayout(['x', 'a'], defs, 4);
    expect(out.map((p) => p.widgetId)).toEqual(['a']);
    expect(out[0]!.w).toBeLessThanOrEqual(4);
  });

  it('presets : ids conformes au catalogue (défauts connus)', () => {
    const dsi = OVERVIEW_PRESETS.find((p) => p.id === 'dsi')!;
    expect(dsi.widgetIds).toContain('kpi-nodes');
    expect(dsi.widgetIds).toContain('pra-global');
    const exp = OVERVIEW_PRESETS.find((p) => p.id === 'exploitation')!;
    expect(exp.widgetIds).toContain('alerts');
    expect(exp.widgetIds).toContain('nodes-heatmap');
  });
});