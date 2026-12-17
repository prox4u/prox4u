import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CHARGEBACK_RATES,
  LOW_DATA_MIN_SAMPLES,
  RIGHTSIZE_MIN_SAMPLES,
  buildCsv,
  computeNodeEnergy,
  computeVmCost,
  costRangeMs,
  csvCell,
  nodeAvgWatts,
  rightSize,
  type ChargebackRates,
  type VmWindowStats,
} from './chargeback.js';

const GB = 1024 ** 3;
const R = DEFAULT_CHARGEBACK_RATES;
const SPEC = { vmid: '101', name: 'srv', node: 'pve1', maxcpu: 4, maxmemBytes: 8 * GB };

function stats(p: Partial<VmWindowStats> = {}): VmWindowStats {
  return {
    n: 8640, // 30 j à 5 min
    avgCpu: 10,
    p95Cpu: 30,
    maxCpu: 60,
    avgMemBytes: 4 * GB,
    maxMemBytes: 6 * GB,
    diskGb: 50,
    diskAllocGb: 80,
    ...p,
  };
}

describe('costRangeMs', () => {
  it('7d / 30d / 90d → bornes exactes ; invalide → 30 d', () => {
    expect(costRangeMs('7d')).toBe(7 * 86_400_000);
    expect(costRangeMs('90d')).toBe(90 * 86_400_000);
    expect(costRangeMs('bad')).toBe(costRangeMs('30d'));
    expect(costRangeMs(undefined)).toBe(costRangeMs('30d'));
  });
});

describe('computeVmCost (E1)', () => {
  it('ventilation linéaire documentée : cpu + ram + stockage', () => {
    const c = computeVmCost(stats(), SPEC, 30 * 86_400_000, R);
    // cpu = 10/100 × 720 h × 4 cœurs × 0,005 = 1,44
    expect(c.cpuEur).toBe(1.44);
    // ram = 4 Go × 720 h × 0,0008 = 2,304 → 2,3
    expect(c.ramEur).toBe(2.3);
    // stockage = 80 Go (alloc) × 0,05 × 30/30 = 4
    expect(c.storageEur).toBe(4);
    expect(c.totalEur).toBe(7.74);
    expect(c.lowData).toBe(false);
    expect(c.activeHours).toBe(720);
    // G6 #59 — dispersion right-sizing : CPU moyen % + RAM moyenne % du provisioning
    expect(c.avgCpuPct).toBe(10);
    expect(c.avgMemPct).toBe(50); // 4 Go / 8 Go
  });

  it('G6 #59 : avgCpuPct/avgMemPct null sans échantillons', () => {
    const c = computeVmCost(stats({ avgCpu: null, avgMemBytes: null }), SPEC, 30 * 86_400_000, R);
    expect(c.avgCpuPct).toBeNull();
    expect(c.avgMemPct).toBeNull();
  });

  it('heures actives pondérées : VM qui a tourné la moitié de la fenêtre', () => {
    const c = computeVmCost(stats({ n: 4320, avgCpu: 10 }), SPEC, 30 * 86_400_000, R);
    expect(c.activeHours).toBe(360);
    expect(c.cpuEur).toBe(0.72); // moitié de 1,44
    expect(c.monthEur).toBeGreaterThan(c.totalEur); // extrapolation > coût fenêtre
  });

  it('low data (< 12 échantillons) → monthEur null + flag', () => {
    const c = computeVmCost(stats({ n: LOW_DATA_MIN_SAMPLES - 1 }), SPEC, 30 * 86_400_000, R);
    expect(c.lowData).toBe(true);
    expect(c.monthEur).toBeNull();
  });

  it('provisioning disque préféré à l’occupation ; repli si absent', () => {
    const a = computeVmCost(stats({ diskGb: 10, diskAllocGb: 100 }), SPEC, 30 * 86_400_000, R);
    expect(a.storageEur).toBe(5); // 100 Go
    const b = computeVmCost(stats({ diskGb: 10, diskAllocGb: null }), SPEC, 30 * 86_400_000, R);
    expect(b.storageEur).toBe(0.5); // 10 Go
  });

  it('stockage au prorata du mois : fenêtre 7 j → × 7/30', () => {
    const c = computeVmCost(stats(), SPEC, 7 * 86_400_000, R);
    expect(c.storageEur).toBe(Math.round(4 * (7 / 30) * 100) / 100);
  });

  it('VM jamais échantillonnée (n=0) → coûts 0, lowData', () => {
    const c = computeVmCost(stats({ n: 0, avgCpu: null, p95Cpu: null, avgMemBytes: null, maxMemBytes: null, diskGb: null, diskAllocGb: null }), SPEC, 30 * 86_400_000, R);
    expect(c.totalEur).toBe(0);
    expect(c.lowData).toBe(true);
    expect(c.verdict.kind).toBe('unknown');
  });
});

describe('rightSize (E3)', () => {
  it('min 24 échantillons sinon unknown', () => {
    const v = rightSize(stats({ n: RIGHTSIZE_MIN_SAMPLES - 1 }), SPEC);
    expect(v.kind).toBe('unknown');
    expect(v.suggestion).toBeNull();
  });

  it('idle : avg < 1 % & p95 < 3 %', () => {
    const v = rightSize(stats({ avgCpu: 0.5, p95Cpu: 1, n: 100 }), SPEC);
    expect(v.kind).toBe('idle');
  });

  it('oversized_cpu : avg < 5 % & p95 < 25 % & ≥ 2 cœurs → diviser par 2', () => {
    const v = rightSize(stats({ avgCpu: 3, p95Cpu: 10, n: 100 }), SPEC);
    expect(v.kind).toBe('oversized_cpu');
    expect(v.suggestion).toContain('2');
    // VM mono-cœur jamais oversized_cpu
    const v2 = rightSize(stats({ avgCpu: 3, p95Cpu: 10, n: 100 }), { ...SPEC, maxcpu: 1 });
    expect(v2.kind).not.toBe('oversized_cpu');
  });

  it('undersized_cpu : avg > 50 % & p95 > 85 % → +25 %', () => {
    const v = rightSize(stats({ avgCpu: 60, p95Cpu: 90, n: 100 }), SPEC);
    expect(v.kind).toBe('undersized_cpu');
    expect(v.suggestion).toContain('5'); // 4 × 1,25 = 5
  });

  it('undersized_mem : pic > 90 % → +50 %', () => {
    const v = rightSize(stats({ maxMemBytes: 7.5 * GB, n: 100 }), SPEC);
    expect(v.kind).toBe('undersized_mem');
  });

  it('oversized_mem : avg < 25 % & max < 40 % & ≥ 2 Go → ÷2', () => {
    const v = rightSize(stats({ avgMemBytes: GB, maxMemBytes: 2 * GB, n: 100 }), SPEC);
    expect(v.kind).toBe('oversized_mem');
  });

  it('profil nominal → ok', () => {
    const v = rightSize(stats(), SPEC);
    expect(v.kind).toBe('ok');
    expect(v.suggestion).toBeNull();
  });
});

describe('nodeAvgWatts + computeNodeEnergy (E2)', () => {
  it('W au repos = idleW ; W plein = maxW + RAM', () => {
    expect(nodeAvgWatts(0, 64, R)).toBe(80 + 64 * 0.3);
    expect(nodeAvgWatts(100, 64, R)).toBe(300 + 64 * 0.3);
  });

  it('cpuUtil borné [0,100] ; null → 0', () => {
    expect(nodeAvgWatts(-5, 0, R)).toBe(80);
    expect(nodeAvgWatts(500, 0, R)).toBe(300);
    expect(nodeAvgWatts(null, 0, R)).toBe(80);
  });

  it('kWh = W × PUE × h / 1000 ; CO₂ et € dérivés', () => {
    const e = computeNodeEnergy('ep', 'pve1', 50, 64, 24 * 3_600_000, R, []);
    const w = nodeAvgWatts(50, 64, R); // 80 + 110 + 19,2 = 209,2
    expect(e.avgWatts).toBe(209.2);
    expect(e.kwh).toBe(Math.round(((w * 1.5 * 24) / 1000) * 100) / 100);
    expect(e.co2Kg).toBe(Math.round(e.kwh * 0.4 * 100) / 100);
    expect(e.eur).toBe(Math.round(e.kwh * 0.3 * 100) / 100);
  });

  it('allocatedWatts ≤ puissance dynamique ; 0 VM → 0', () => {
    const e = computeNodeEnergy('ep', 'pve1', 50, 64, 24 * 3_600_000, R, [
      { maxcpu: 4, maxmemBytes: 8 * GB, avgCpuPct: 50, avgMemBytes: 4 * GB },
      { maxcpu: 4, maxmemBytes: 8 * GB, avgCpuPct: 50, avgMemBytes: 4 * GB },
    ]);
    expect(e.allocatedWatts).toBeGreaterThan(0);
    expect(e.allocatedWatts).toBeLessThanOrEqual(R.maxW - R.idleW);
    const empty = computeNodeEnergy('ep', 'pve1', 50, 64, 24 * 3_600_000, R, []);
    expect(empty.allocatedWatts).toBe(0);
  });

  it('taux personnalisés respectés', () => {
    const rates: ChargebackRates = { ...R, idleW: 100, maxW: 400, pue: 1.2 };
    expect(nodeAvgWatts(0, 0, rates)).toBe(100);
    const e = computeNodeEnergy('ep', 'pve1', 0, 0, 10 * 3_600_000, rates, []);
    expect(e.kwh).toBe(1.2); // 100 W × 1,2 × 10 h / 1000
  });
});

describe('csvCell / buildCsv (anti-injection)', () => {
  it('préfixe les formules = + - @', () => {
    expect(csvCell('=SUM(A1)')).toBe("'=SUM(A1)");
    expect(csvCell('+1')).toBe("'+1");
    expect(csvCell('-2')).toBe("'-2");
    expect(csvCell('@x')).toBe("'@x");
  });

  it('ne touche pas aux cellules sûres', () => {
    expect(csvCell('srv-101')).toBe('srv-101');
    expect(csvCell(12.5)).toBe('12.5');
  });

  it('guillemets et points-virgules échappés', () => {
    expect(csvCell('a;b')).toBe('"a;b"');
    expect(csvCell('a"b')).toBe('"a""b"');
  });

  it('S5.4 (INV-A E3) : tab/CR en tête = formules → préfixe ; CR au milieu → quoting', () => {
    expect(csvCell('\t=cmd')).toBe("'\t=cmd");
    // CR en tête : préfixe formule + quoting (le \r figure dans la règle de quoting).
    expect(csvCell('\rrm -rf')).toBe(`"'\rrm -rf"`);
    // CR en milieu de cellule : quoted (sinon les parseurs cassent la ligne).
    expect(csvCell('a\rb')).toBe('"a\rb"');
    // Formules INV-A citées au plan : -2+3, @SUM.
    expect(csvCell('-2+3')).toBe("'-2+3");
    expect(csvCell('@SUM(1;2)')).toBe(`"'@SUM(1;2)"`); // ; → quoting en plus du préfixe
  });

  it('buildCsv : séparateur ; + newline final', () => {
    expect(buildCsv([['a', 1], ['b', 2]])).toBe('a;1\nb;2\n');
  });
});