import { describe, expect, it } from 'vitest';
import type { PbsTask } from './pbs';
import { backupWindowBusySec, backupWindowDays, marginalCostBreakdown, diffScenarioMetrics } from './backup-sim';

const GB = 1024 ** 3;
const t = (over: Partial<PbsTask> = {}): PbsTask => ({
  upid: 'UPID:x',
  workerType: 'backup',
  workerId: 'job0',
  user: 'root@pbs',
  starttimeSec: 1_000_000,
  endtimeSec: 1_003_600,
  status: 'OK',
  ...over,
});

describe('backupWindowBusySec / backupWindowDays (60 SIM V2 V1)', () => {
  it('somme des tâches terminées ; en cours exclues ; durée bornée ≥ 0', () => {
    expect(backupWindowBusySec([t(), t({ starttimeSec: 2_000_000, endtimeSec: 2_000_900 })])).toBe(3600 + 900);
    expect(backupWindowBusySec([t({ endtimeSec: null })])).toBe(0);
    expect(backupWindowBusySec([t({ endtimeSec: 900_000 })])).toBe(0); // end < start → borné 0
  });

  it('doublement de cadence → fenêtre ≈ ×2 (cas de test plan 12 §7)', () => {
    const one = [t()];
    const doubled = [t(), t({ starttimeSec: 1_003_600, endtimeSec: 1_007_200 })];
    expect(backupWindowBusySec(doubled)).toBe(backupWindowBusySec(one) * 2);
  });

  it('regroupement par jour civil + débordement du créneau', () => {
    const day = 1_000_800; // jour civil stable pour starttimeSec=day
    const tasks = [
      t({ starttimeSec: day, endtimeSec: day + 4 * 3600 }),
      t({ starttimeSec: day + 60, endtimeSec: day + 60 + 6 * 3600 }), // même jour civil, durée 6 h
      t({ starttimeSec: day - 86_400, endtimeSec: day - 86_400 + 3600 }), // jour précédent
    ];
    const days = backupWindowDays(tasks, 8);
    expect(days[0].day > days[1].day).toBe(true); // tri du plus récent au plus ancien
    expect(days.length).toBe(2);
    expect(days[0].busySec).toBe(10 * 3600);
    expect(days[0].overflow).toBe(true); // 10 h > 8 h
    expect(days[1].busySec).toBe(3600);
    expect(days[1].overflow).toBe(false);
    expect(days[0].tasks).toBe(2);
  });
});

describe('marginalCostBreakdown (60 SIM V2 V4)', () => {
  it('1er backup (plein) distinct des deltas, €/Go/mois', () => {
    const r = marginalCostBreakdown({ fullBytes: 100 * GB, deltaBytes: 20 * GB, pricePerGbMonth: 0.5 });
    expect(r.fullCost).toBe(50);
    expect(r.deltaCost).toBe(10);
    expect(r.totalCost).toBe(60);
  });

  it('prix 0 ou octets 0 → tout à 0 (pas de coût inventé)', () => {
    expect(marginalCostBreakdown({ fullBytes: 10 * GB, deltaBytes: 5 * GB, pricePerGbMonth: 0 })).toEqual({
      fullCost: 0,
      deltaCost: 0,
      totalCost: 0,
    });
    expect(marginalCostBreakdown({ fullBytes: 0, deltaBytes: 0, pricePerGbMonth: 2 }).totalCost).toBe(0);
  });
});
describe('diffScenarioMetrics (60 SIM V2 V2)', () => {
  const base = { steadyFootprint: 100, retainedNow: 5, steadyRetained: 9, etaSaturationSec: null, cadencePerDay: 1 };
  it('identiques → aucune divergence', () => {
    expect(diffScenarioMetrics(base, base).every((d) => !d.differs)).toBe(true);
  });
  it('steady/eta différents → seules ces clés divergent', () => {
    const d = diffScenarioMetrics(base, { ...base, steadyFootprint: 200, etaSaturationSec: 86_400 });
    expect(d.filter((x) => x.differs).map((x) => x.key)).toEqual(['steadyFootprint', 'etaSaturationSec']);
  });
});
