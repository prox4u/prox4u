import { describe, expect, it } from 'vitest';
import {
  driftCategoryChartData,
  energyChartData,
  rightSizeScatterData,
  topSpendersChartData,
} from './report-charts.js';
import type { NodeEnergy, VmCost } from './chargeback.js';
import type { DriftDiff } from './config-drift.js';

// --- G6 (GitHub #59) : mappings graphiques des rapports -------------------------

const vm = (over: Partial<VmCost> & { vmid: string }): VmCost => ({
  name: `vm${over.vmid}`,
  node: 'pve1',
  cpuEur: 1,
  ramEur: 1,
  storageEur: 1,
  totalEur: 3,
  monthEur: null,
  lowData: false,
  activeHours: 10,
  verdict: { kind: 'ok', suggestion: null },
  avgCpuPct: 20,
  avgMemPct: 40,
  ...over,
});

describe('topSpendersChartData (G6 #59)', () => {
  it('tri décroissant par coût total + top N + ventilation €', () => {
    const vms = [
      vm({ vmid: '1', name: 'petite', totalEur: 5, cpuEur: 2, ramEur: 2, storageEur: 1 }),
      vm({ vmid: '2', name: 'grosse', totalEur: 50, cpuEur: 30, ramEur: 15, storageEur: 5 }),
      vm({ vmid: '3', name: 'moyenne', totalEur: 20, cpuEur: 10, ramEur: 8, storageEur: 2 }),
    ];
    const d = topSpendersChartData(vms, 2);
    expect(d.labels).toEqual(['grosse (2)', 'moyenne (3)']);
    expect(d.cpu).toEqual([30, 10]);
    expect(d.ram).toEqual([15, 8]);
    expect(d.storage).toEqual([5, 2]);
  });

  it('n par défaut = 10 ; liste vide → séries vides', () => {
    const vms = Array.from({ length: 15 }, (_, i) => vm({ vmid: String(i), totalEur: i }));
    expect(topSpendersChartData(vms).labels).toHaveLength(10);
    expect(topSpendersChartData(vms).labels[0]).toBe('vm14 (14)');
    expect(topSpendersChartData([]).labels).toEqual([]);
  });

  it('arrondi au centime', () => {
    const d = topSpendersChartData([vm({ vmid: '1', cpuEur: 1.23456, ramEur: 0, storageEur: 0, totalEur: 1.23456 })]);
    expect(d.cpu).toEqual([1.23]);
  });
});

describe('energyChartData (G6 #59)', () => {
  const node = (over: Partial<NodeEnergy> & { node: string }): NodeEnergy => ({
    endpointId: 'ep',
    avgWatts: 100,
    kwh: 1,
    co2Kg: 0.1,
    eur: 0.2,
    allocatedWatts: 60,
    ...over,
  });

  it('alloué vs non alloué (arrondi watts)', () => {
    const d = energyChartData([node({ node: 'pve1', avgWatts: 100.4, allocatedWatts: 60.2 }), node({ node: 'pve2', avgWatts: 80, allocatedWatts: 80 })]);
    expect(d.labels).toEqual(['pve1', 'pve2']);
    expect(d.allocated).toEqual([60, 80]);
    expect(d.unallocated).toEqual([40, 0]);
  });

  it('dérivation négative bornée à 0', () => {
    const d = energyChartData([node({ node: 'pve1', avgWatts: 50, allocatedWatts: 60 })]);
    expect(d.unallocated).toEqual([0]);
  });
});

describe('rightSizeScatterData (G6 #59)', () => {
  it('un point par VM avec données + verdict connu', () => {
    const vms = [
      vm({ vmid: '1', avgCpuPct: 10, avgMemPct: 20, verdict: { kind: 'idle', suggestion: null } }),
      vm({ vmid: '2', avgCpuPct: 80, avgMemPct: 70, verdict: { kind: 'oversized_cpu', suggestion: null } }),
      // sans données → exclu
      vm({ vmid: '3', avgCpuPct: null, avgMemPct: 50 }),
      vm({ vmid: '4', avgCpuPct: 50, avgMemPct: null }),
      // verdict inconnu → exclu
      vm({ vmid: '5', verdict: { kind: 'unknown', suggestion: null } }),
    ];
    const pts = rightSizeScatterData(vms);
    expect(pts).toHaveLength(2);
    expect(pts[0]).toMatchObject({ vmid: '1', x: 10, y: 20, verdict: 'idle' });
    expect(pts[1]).toMatchObject({ vmid: '2', x: 80, y: 70, verdict: 'oversized_cpu' });
  });

  it('liste vide → []', () => {
    expect(rightSizeScatterData([])).toEqual([]);
  });
});

describe('driftCategoryChartData (G6 #59)', () => {
  const diff = (over: Partial<DriftDiff>): DriftDiff => ({
    path: 'x',
    category: 'vm',
    op: 'changed',
    before: 'a',
    after: 'b',
    ...over,
  });

  it('catégories non vides, tri par compte décroissant', () => {
    const diffs = [
      diff({ category: 'vm' }),
      diff({ category: 'vm' }),
      diff({ category: 'vm' }),
      diff({ category: 'ha' }),
      diff({ category: 'storage' }),
      diff({ category: 'storage' }),
    ];
    const d = driftCategoryChartData(diffs);
    expect(d.labels).toEqual(['vm', 'storage', 'ha']);
    expect(d.counts).toEqual([3, 2, 1]);
  });

  it('aucun diff → séries vides', () => {
    const d = driftCategoryChartData([]);
    expect(d.labels).toEqual([]);
    expect(d.counts).toEqual([]);
  });
});