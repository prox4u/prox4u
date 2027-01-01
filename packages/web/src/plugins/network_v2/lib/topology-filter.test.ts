import { describe, expect, it } from 'vitest';
import { segmentKey, type NetworkTopology } from '@prox4u/shared';
import { computeVisibleVms, topologyFilterFromRows, type TopologyFilter } from './topology-filter';

const emptyFilter = (): TopologyFilter => ({
  vlans: new Set<number>(),
  bridges: new Set<string>(),
  nics: new Set<string>(),
  networks: new Set<string>(),
});

const topology: NetworkTopology = {
  endpointId: 'ep1',
  switches: [],
  vlans: [10],
  nodes: [
    {
      node: 'pve1',
      online: true,
      ip: null,
      nics: [],
      bonds: [{ name: 'bond0', slaves: ['nic0', 'nic1'], active: true }],
      bridges: [
        {
          name: 'vmbr0',
          ip: null,
          subnet: null,
          gateway: null,
          ports: ['bond0'],
          comment: null,
        },
      ],
    },
  ],
  vms: [
    {
      vmid: 100,
      name: 'web',
      type: 'qemu',
      status: 'running',
      node: 'pve1',
      nets: [{ iface: 'net0', bridge: 'vmbr0', ip: null, mac: null, tag: 10 }],
      netInBps: null,
      netOutBps: null,
    },
  ],
};

describe('computeVisibleVms', () => {
  it('undefined signifie absence de filtre, mais un filtre vide signifie aucune correspondance', () => {
    expect(computeVisibleVms(topology)).toBeUndefined();
    expect(computeVisibleVms(topology, emptyFilter())).toEqual(new Set<number>());
    expect(computeVisibleVms(topology, topologyFilterFromRows([]))).toEqual(new Set<number>());
  });

  it('filtre par VLAN, pont, segment exact et NIC esclave de bond', () => {
    expect(computeVisibleVms(topology, { ...emptyFilter(), vlans: new Set([10]) })).toEqual(new Set([100]));
    expect(computeVisibleVms(topology, { ...emptyFilter(), bridges: new Set(['vmbr0']) })).toEqual(new Set([100]));
    expect(computeVisibleVms(topology, { ...emptyFilter(), networks: new Set([segmentKey('vmbr0', 10)]) })).toEqual(new Set([100]));
    expect(computeVisibleVms(topology, { ...emptyFilter(), nics: new Set(['nic1']) })).toEqual(new Set([100]));
    expect(computeVisibleVms(topology, { ...emptyFilter(), vlans: new Set([20]) })).toEqual(new Set<number>());
  });

  it('combine les dimensions en ET et les valeurs d’une même dimension en OU', () => {
    expect(computeVisibleVms(topology, { ...emptyFilter(), vlans: new Set([10]), bridges: new Set(['vmbr1']) })).toEqual(new Set<number>());
    expect(computeVisibleVms(topology, { ...emptyFilter(), vlans: new Set([20]), bridges: new Set(['vmbr0']) })).toEqual(new Set<number>());
    expect(computeVisibleVms(topology, { ...emptyFilter(), vlans: new Set([10]), bridges: new Set(['vmbr0']) })).toEqual(new Set([100]));
    expect(computeVisibleVms(topology, { ...emptyFilter(), vlans: new Set([10, 20]), bridges: new Set(['vmbr0']) })).toEqual(new Set([100]));
  });

  it('conserve les couples pont/VLAN exacts des lignes de recherche', () => {
    const rows = [
      { bridge: 'vmbr0', vlan: 10 },
      { bridge: 'vmbr1', vlan: 20 },
    ];
    const filter = topologyFilterFromRows(rows);
    expect(filter.networks).toEqual(new Set([segmentKey('vmbr0', 10), segmentKey('vmbr1', 20)]));
    expect(filter.vlans.size).toBe(0);
    expect(filter.bridges.size).toBe(0);
    expect(filter.nics.size).toBe(0);

    const extraVm = (vmid: number, bridge: string, tag: number) => ({
      ...topology.vms[0]!,
      vmid,
      nets: [{ ...topology.vms[0]!.nets[0]!, bridge, tag }],
    });
    const multiTopology: NetworkTopology = {
      ...topology,
      vms: [...topology.vms, extraVm(101, 'vmbr1', 20), extraVm(102, 'vmbr0', 20)],
    };
    // VM 102 est sur vmbr0/VLAN 20 : elle ne doit pas apparaître par croisement artificiel.
    expect(computeVisibleVms(multiTopology, filter)).toEqual(new Set([100, 101]));
  });
});
