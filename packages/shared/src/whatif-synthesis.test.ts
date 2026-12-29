import { describe, expect, it } from 'vitest';
import type { NodeAbsorptionResult } from './placement';
import type { VmResilienceRow } from './resilience';
import { whatIfSynthesisRow, sortWhatIfSynthesis } from './whatif-synthesis';

const abs = (verdict: NodeAbsorptionResult['verdict']): NodeAbsorptionResult =>
  ({ verdict, absorptionPct: null, demand: { cpu: 0, ramBytes: 0 }, freeElsewhere: { cpu: 0, ramBytes: 0 } }) as NodeAbsorptionResult;

const row = (over: Partial<VmResilienceRow> = {}): VmResilienceRow =>
  ({ vmid: 1, name: 'v', node: 'n', type: 'qemu', site: null, rpoHours: 2, rpoSource: 'backup', rto: 'restart', flags: [], ...over }) as VmResilienceRow;

describe('whatIfSynthesisRow (61 WIF-F3)', () => {
  it('pire verdict + pire RTO + RPO max (sentinelle null si jamais backupé)', () => {
    const r = whatIfSynthesisRow({
      endpointId: 'e1',
      spof: [
        { element: 'node:a', spofScore: 3, affectedCount: 2 },
        { element: 'node:b', spofScore: 9, affectedCount: 5 },
      ],
      criticalExposed: 4,
      absorptions: [abs('absorbed'), abs('no'), abs('partial')],
      resilienceRows: [row({ rto: 'relocate', rpoHours: 1 }), row({ rto: 'restore', rpoHours: 5 }), row({ rto: 'restart', rpoHours: null })],
    });
    expect(r.topSpof.map((s) => s.element)).toEqual(['node:b', 'node:a']);
    expect(r.verdict).toBe('no');
    expect(r.rtoMax).toBe('restore');
    expect(r.rpoMaxHours).toBeNull(); // une VM jamais backupée → ∞
    expect(r.criticalExposed).toBe(4);
  });

  it('RPO fini : max des RPO ; rows vides → verdict na + rto unknown', () => {
    const r = whatIfSynthesisRow({ endpointId: 'e1', spof: [], criticalExposed: 0, absorptions: [], resilienceRows: [row({ rpoHours: 3 }), row({ rpoHours: 7 })] });
    expect(r.rpoMaxHours).toBe(7);
    expect(r.verdict).toBe('na');
    const empty = whatIfSynthesisRow({ endpointId: 'e2', spof: [], criticalExposed: 0, absorptions: [], resilienceRows: [] });
    expect(empty.rtoMax).toBe('unknown');
    expect(empty.topSpof).toEqual([]);
  });
});

describe('sortWhatIfSynthesis (61 WIF-F3)', () => {
  it('critiques desc → score desc → endpointId', () => {
    const rows = [
      { endpointId: 'b', topSpof: [{ element: 'x', spofScore: 5 }], criticalExposed: 2, verdict: 'no' as const, rtoMax: 'restore' as const, rpoMaxHours: null },
      { endpointId: 'a', topSpof: [{ element: 'x', spofScore: 9 }], criticalExposed: 2, verdict: 'no' as const, rtoMax: 'restore' as const, rpoMaxHours: null },
      { endpointId: 'c', topSpof: [], criticalExposed: 7, verdict: 'no' as const, rtoMax: 'restore' as const, rpoMaxHours: null },
    ];
    expect(sortWhatIfSynthesis(rows).map((r) => r.endpointId)).toEqual(['c', 'a', 'b']);
  });
});