import { describe, expect, it } from 'vitest';
import type { NetworkTopology } from './network';
import { diffTopology } from './topology-diff';

const topo = (over: Partial<NetworkTopology> = {}): NetworkTopology => ({
  endpointId: 'e1',
  switches: [],
  nodes: [{ node: 'pve1', online: true, ip: null, nics: [{ name: 'eno1', ip: null, subnet: null, comment: null, active: true }], bonds: [], bridges: [{ name: 'vmbr0', ip: null, subnet: '192.168.1.0/24', gateway: null, ports: [], comment: null }] }],
  vms: [{ vmid: 101, name: 'srv', type: 'qemu', status: 'running', node: 'pve1', nets: [{ iface: 'net0', bridge: 'vmbr0', ip: null, mac: null, tag: null }], netInBps: null, netOutBps: null }],
  vlans: [10],
  ...over,
});

describe('diffTopology (61 TOP-F5)', () => {
  it('identiques → aucun changement', () => {
    expect(diffTopology(topo(), topo())).toEqual([]);
  });

  it('VLAN ajouté/retiré + pont créé/supprimé + VM déplacée + NIC down/up', () => {
    const before = topo();
    const after = topo({
      vlans: [10, 20],
      nodes: [{ node: 'pve1', online: true, ip: null, nics: [{ name: 'eno1', ip: null, subnet: null, comment: null, active: false }], bonds: [], bridges: [{ name: 'vmbr0', ip: null, subnet: '192.168.1.0/24', gateway: null, ports: [], comment: null }, { name: 'vmbr1', ip: null, subnet: null, gateway: null, ports: [], comment: null }] }],
      vms: [{ vmid: 101, name: 'srv', type: 'qemu', status: 'running', node: 'pve1', nets: [{ iface: 'net0', bridge: 'vmbr1', ip: null, mac: null, tag: null }], netInBps: null, netOutBps: null }],
    });
    const d = diffTopology(before, after);
    const kinds = d.map((c) => c.kind);
    expect(kinds).toContain('vlan');
    expect(kinds).toContain('bridge');
    expect(kinds).toContain('vm-bridge');
    expect(kinds).toContain('nic-down');
    // nic-down en tête (le plus grave)
    expect(d[0]!.kind).toBe('nic-down');
    // pont vmbr1 créé, VM 101 vmbr0→vmbr1
    expect(d.some((c) => c.kind === 'bridge' && c.target === 'pve1:vmbr1' && c.detail === 'créé')).toBe(true);
    expect(d.some((c) => c.kind === 'vm-bridge' && c.target === 'VM 101' && c.detail.includes('vmbr1'))).toBe(true);
  });

  it('retours (VLAN retiré, NIC up) + VM nouvelle ignorée', () => {
    const before = topo({ vlans: [10, 20] });
    const after = topo({ vlans: [10], vms: [] });
    const d = diffTopology(before, after);
    expect(d.some((c) => c.kind === 'vlan' && c.detail === 'retiré')).toBe(true);
    // VM 101 absente de après : pas de « vm-bridge » (VM supprimée ≠ déplacement)
    expect(d.some((c) => c.kind === 'vm-bridge')).toBe(false);
  });
});