import { describe, expect, it } from 'vitest';
import { DEFAULT_CHARGEBACK_RATES, type ChargebackRates } from '@prox4u/shared';
import { computeCosts, type VmAggRow, type NodeAggRow } from './aggregate.js';

const GB = 1024 ** 3;
const R = DEFAULT_CHARGEBACK_RATES;

function vmRow(p: Partial<VmAggRow> = {}): VmAggRow {
  return {
    vmid: '101',
    n: 8640,
    avg_cpu: 10,
    p95_cpu: 30,
    max_cpu: 60,
    avg_mem: 4 * GB,
    max_mem: 6 * GB,
    disk_bytes: 50 * GB,
    disk_alloc_bytes: 80 * GB,
    ...p,
  } as VmAggRow;
}

const VMS = [
  { vmid: '101', name: 'srv', node: 'pve1', maxcpu: 4, maxmemBytes: 8 * GB },
  { vmid: '102', name: 'web', node: 'pve1', maxcpu: 2, maxmemBytes: 4 * GB },
];

function inputs(p: Partial<Parameters<typeof computeCosts>[0]> = {}) {
  return {
    endpointId: 'ep1',
    range: '30d' as const,
    vmRows: [vmRow()],
    nodeRows: [{ node: 'pve1', avg_cpu: 25 } as NodeAggRow],
    vms: VMS,
    nodeRamGb: { pve1: 64 },
    rates: R,
    nodeRates: () => R,
    ...p,
  };
}

describe('computeCosts', () => {
  it('VM sans ligne SQL → coût 0, lowData, verdict unknown', () => {
    const out = computeCosts(inputs({ vmRows: [] }));
    const v = out.vms.find((c) => c.vmid === '101')!;
    expect(v.totalEur).toBe(0);
    expect(v.lowData).toBe(true);
    expect(v.verdict.kind).toBe('unknown');
  });

  it('ventilation par VM + totaux + topSpenders triés', () => {
    const out = computeCosts(
      inputs({
        vmRows: [vmRow(), vmRow({ vmid: '102', n: 4320, avg_cpu: 50, avg_mem: 3 * GB, disk_bytes: null, disk_alloc_bytes: 40 * GB })],
      }),
    );
    expect(out.vms).toHaveLength(2);
    const c101 = out.vms.find((c) => c.vmid === '101')!;
    expect(c101.cpuEur).toBe(1.44); // 10 % × 720 h × 4 × 0,005
    expect(out.totals.eur).toBe(Math.round((c101.totalEur + out.vms.find((c) => c.vmid === '102')!.totalEur) * 100) / 100);
    expect(out.topSpenders[0]!.totalEur).toBeGreaterThanOrEqual(out.topSpenders[out.topSpenders.length - 1]!.totalEur);
    expect(out.totals.lowDataCount).toBe(0);
  });

  it('lowData : VM sous 12 échantillons comptée + extrapolation null', () => {
    const out = computeCosts(inputs({ vmRows: [vmRow({ n: 5 }), vmRow({ vmid: '102', n: 5 })] }));
    expect(out.totals.lowDataCount).toBe(2);
    expect(out.vms.every((c) => c.monthEur === null)).toBe(true);
    expect(out.totals.monthEur).toBeNull();
  });

  it('énergie nœud : kWh/CO₂/€ présents, allocatedWatts > 0 avec VMs', () => {
    const out = computeCosts(inputs());
    expect(out.nodes).toHaveLength(1);
    const n = out.nodes[0]!;
    expect(n.node).toBe('pve1');
    expect(n.avgWatts).toBeGreaterThan(R.idleW);
    expect(n.kwh).toBeGreaterThan(0);
    expect(n.co2Kg).toBeCloseTo(Math.round(n.kwh * R.co2KgPerKwh * 100) / 100, 1);
    expect(n.allocatedWatts).toBeGreaterThan(0);
    expect(out.totals.kwh).toBe(n.kwh);
    expect(out.totals.co2Kg).toBe(n.co2Kg);
  });

  it('fenêtre 7d → heures actives réduites proportionnellement (n échantillonné sur 7 j)', () => {
    const d30 = computeCosts(inputs());
    // 7 j de données réelles : n = 2016 échantillons (7 × 288 bins/j) → 168 h.
    const d7 = computeCosts(inputs({ range: '7d', vmRows: [vmRow({ n: 2016 })] }));
    expect(d30.vms[0]!.activeHours).toBe(720);
    expect(d7.vms[0]!.activeHours).toBe(168);
  });

  it('taux personnalisés respectés (override endpoint)', () => {
    const rates: ChargebackRates = { ...R, cpuCoreHourEur: 0.05 };
    const out = computeCosts(inputs({ rates }));
    expect(out.vms[0]!.cpuEur).toBe(14.4); // × 10 vs défaut
  });

  it('nodeRamGb manquant → 0 Go (posture conservatrice, idleW seul)', () => {
    const out = computeCosts(inputs({ nodeRamGb: {}, nodeRows: [{ node: 'pve1', avg_cpu: 0 } as NodeAggRow] }));
    expect(out.nodes[0]!.avgWatts).toBe(R.idleW);
  });
});
describe('computeCosts — filtre allowedNodes', () => {
  it('nodeRows d’un autre endpoint (node_metrics sans tag endpoint) → exclu', () => {
    const out = computeCosts(
      inputs({
        nodeRows: [
          { node: 'pve1', avg_cpu: 25 } as NodeAggRow,
          { node: 'AUTRE-EP-NODE', avg_cpu: 90 } as NodeAggRow,
        ],
        allowedNodes: new Set(['pve1']),
      }),
    );
    expect(out.nodes).toHaveLength(1);
    expect(out.nodes[0]!.node).toBe('pve1');
  });

  it('allowedNodes absent → tous les nœuds conservés (rétrocompat tests)', () => {
    const out = computeCosts(inputs({ nodeRows: [{ node: 'x', avg_cpu: 1 } as NodeAggRow, { node: 'y', avg_cpu: 2 } as NodeAggRow] }));
    expect(out.nodes).toHaveLength(2);
  });
});
