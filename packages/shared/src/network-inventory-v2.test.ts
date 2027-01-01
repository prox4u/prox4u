import { describe, expect, it } from 'vitest';
import type { NetworkTopology } from './network.js';
import { filterNetworkRows, networkRowKey } from './network-inventory.js';
import { buildNetworkInventoryAllV2, buildNetworkInventoryV2 } from './network-inventory-v2.js';

const topology: NetworkTopology = {
  endpointId: 'ep1',
  switches: [],
  vlans: [],
  nodes: [
    {
      node: 'pve1',
      online: true,
      ip: null,
      nics: [
        {
          name: 'ens19',
          ip: '192.168.100.201/24',
          subnet: '192.168.100.0/24',
          comment: null,
        },
      ],
      bonds: [],
      bridges: [
        {
          name: 'vmbr0',
          ip: null,
          subnet: '192.168.1.0/24',
          subnets: ['192.168.1.0/24', 'fd42:1234::/64'],
          gateway: null,
          ports: [],
          comment: null,
        },
      ],
    },
  ],
  vms: [
    {
      vmid: 100,
      name: 'dual',
      type: 'qemu',
      status: 'running',
      node: 'pve1',
      nets: [{ iface: 'net0', bridge: 'vmbr0', ip: '192.168.1.10/24', mac: null, tag: null }],
      netInBps: null,
      netOutBps: null,
      agentIps: { net0: ['2001:db8::10/64', '192.168.1.10/24'] },
    },
    {
      vmid: 101,
      name: 'no-ip',
      type: 'qemu',
      status: 'stopped',
      node: 'pve1',
      nets: [{ iface: 'net0', bridge: 'vmbr0', ip: null, mac: null, tag: null }],
      netInBps: null,
      netOutBps: null,
    },
  ],
};

describe('buildNetworkInventoryV2', () => {
  it('ajoute toutes les IPs connues sans dupliquer l’IP primaire', () => {
    const rows = buildNetworkInventoryV2(topology);
    const bridgeRow = rows.find((row) => row.bridge === 'vmbr0');
    expect(bridgeRow?.subnets).toEqual(['192.168.1.0/24', 'fd42:1234::/64']);
    const dual = bridgeRow?.vms.find((vm) => vm.vmid === 100);
    const noIp = bridgeRow?.vms.find((vm) => vm.vmid === 101);
    expect(dual?.ips).toEqual(['192.168.1.10/24', '2001:db8::10/64']);
    expect(noIp?.ips).toBeUndefined();
  });

  it('inclut les IPv6 dans la recherche et conserve les champs multi-endpoints', () => {
    const rows = buildNetworkInventoryV2(topology);
    expect(filterNetworkRows(rows, '2001:db8::10')).toHaveLength(1);
    expect(filterNetworkRows(rows, '192.168.1.10')).toHaveLength(1);
    const all = buildNetworkInventoryAllV2([topology], { ep1: 'Endpoint 1' });
    expect(all[0]).toMatchObject({ endpointId: 'ep1', endpointName: 'Endpoint 1' });
  });

  it('ajoute les réseaux sans VM et qualifie les clés multi-endpoints', () => {
    const rows = buildNetworkInventoryV2(topology);
    const ens19 = rows.find((row) => row.bridge === 'ens19');
    expect(ens19).toMatchObject({
      vlan: null,
      vms: [],
      subnets: ['192.168.100.0/24'],
      nodes: ['pve1'],
      severity: 'ok',
    });

    const second = { ...topology, endpointId: 'ep2' };
    const all = buildNetworkInventoryAllV2([topology, second], { ep1: 'Endpoint 1', ep2: 'Endpoint 2' });
    const keys = all.map(networkRowKey);
    expect(new Set(keys).size).toBe(all.length);
  });
});
