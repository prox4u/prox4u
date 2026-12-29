import { describe, expect, it } from 'vitest';
import { buildEndpointTableModel } from './endpoint-table';
import { buildNodeMatrixModel } from './node-matrix';
import { aggregateKpis } from './overview-kpis';
import { lcg, syntheticEndpoints } from './synthetic-parc';

describe('synthetic-parc (63 lot 3a — banc de mesure)', () => {
  it('lcg déterministe : même graine → même suite', () => {
    const a = lcg(7);
    const b = lcg(7);
    expect([a(), a(), a()]).toEqual([b(), b(), b()]);
    expect(lcg(7)()).not.toBe(lcg(8)());
  });

  it('taille exacte : clusters × nodes × vms ; déterminisme global', () => {
    const p1 = syntheticEndpoints({ clusters: 2, nodesPerCluster: 5, vmsPerNode: 3 });
    const p2 = syntheticEndpoints({ clusters: 2, nodesPerCluster: 5, vmsPerNode: 3 });
    expect(p1).toHaveLength(2);
    expect(p1[0].snapshot?.nodes).toHaveLength(5);
    expect(p1[0].snapshot?.vms).toHaveLength(15);
    expect(p1[0].snapshot?.vms.map((v) => v.vmid)).toEqual(p2[0].snapshot?.vms.map((v) => v.vmid));
  });

  it('plages réalistes : CPU/RAM/disque bornés ; vmid uniques ; mostly running', () => {
    const eps = syntheticEndpoints({ clusters: 1, nodesPerCluster: 10, vmsPerNode: 10 });
    const nodes = eps[0].snapshot!.nodes;
    const vms = eps[0].snapshot!.vms;
    for (const n of nodes) {
      expect(n.cpuPct).toBeGreaterThanOrEqual(5);
      expect(n.cpuPct).toBeLessThanOrEqual(95);
      expect(n.ramPct).toBeLessThanOrEqual(95);
      expect(n.diskPct).toBeLessThanOrEqual(90);
    }
    const ids = new Set(vms.map((v) => v.vmid));
    expect(ids.size).toBe(vms.length);
    expect(vms.filter((v) => v.status === 'running').length).toBeGreaterThan(vms.length * 0.7);
  });

  it('consommable par les modèles purs (le banc mesure de vraies fonctions)', () => {
    const eps = syntheticEndpoints({ clusters: 2, nodesPerCluster: 10, vmsPerNode: 4 });
    const matrix = buildNodeMatrixModel(eps);
    expect(matrix.groups).toHaveLength(2);
    expect(matrix.groups[0].rows.length).toBe(10);
    const table = buildEndpointTableModel(eps);
    expect(table.rows).toHaveLength(2);
    const kpis = aggregateKpis(eps);
    expect(kpis.kpis.nodes.total).toBe(20);
  });
});