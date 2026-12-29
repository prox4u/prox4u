import { describe, expect, it } from 'vitest';
import type { NetworkTopology } from './network';
import { vmPathVerdict } from './topology-path';

const topo = (over: Partial<NetworkTopology> = {}): NetworkTopology => ({
  endpointId: 'e1',
  switches: [],
  nodes: [
    { node: 'pve1', online: true, ip: null, nics: [], bonds: [], bridges: [{ name: 'vmbr0', ip: null, subnet: '192.168.1.0/24', gateway: null, ports: [], comment: null }] },
    { node: 'pve2', online: true, ip: null, nics: [], bonds: [], bridges: [{ name: 'vmbr0', ip: null, subnet: '192.168.1.0/24', gateway: null, ports: [], comment: null }] },
  ],
  vms: [
    { vmid: 101, name: 'a', type: 'qemu', status: 'running', node: 'pve1', nets: [{ iface: 'net0', bridge: 'vmbr0', ip: null, mac: null, tag: 10 }], netInBps: null, netOutBps: null },
    { vmid: 102, name: 'b', type: 'qemu', status: 'running', node: 'pve2', nets: [{ iface: 'net0', bridge: 'vmbr0', ip: null, mac: null, tag: 10 }], netInBps: null, netOutBps: null },
    { vmid: 103, name: 'c', type: 'qemu', status: 'running', node: 'pve1', nets: [{ iface: 'net0', bridge: 'vmbr0', ip: null, mac: null, tag: 20 }], netInBps: null, netOutBps: null },
  ],
  vlans: [10, 20],
  ...over,
});

describe('vmPathVerdict (61 TOP-F6)', () => {
  it('même pont+tag+NŒUD → l2 définitif ; nœuds différents → jamais l2', () => {
    // 101 (pve1) ↔ 103 (pve1) même nœud, même pont, tag différents → pas l2 → assumed (même subnet)
    expect(vmPathVerdict(topo(), 101, 103).level).toBe('assumed');
    // 101 ↔ 102 : ponts éponymes mais NŒUDS différents → L2 non définitif → assumed (subnet commun)
    const r = vmPathVerdict(topo(), 101, 102);
    expect(r.level).toBe('assumed');
    expect(r.hops.length).toBeGreaterThan(0);
  });

  it('l2 définitif sur même nœud + même tag', () => {
    const t = topo({
      vms: [
        { vmid: 101, name: 'a', type: 'qemu', status: 'running', node: 'pve1', nets: [{ iface: 'net0', bridge: 'vmbr0', ip: null, mac: null, tag: 10 }], netInBps: null, netOutBps: null },
        { vmid: 104, name: 'd', type: 'qemu', status: 'running', node: 'pve1', nets: [{ iface: 'net0', bridge: 'vmbr0', ip: null, mac: null, tag: 10 }], netInBps: null, netOutBps: null },
      ],
    });
    const r = vmPathVerdict(t, 101, 104);
    expect(r.level).toBe('l2');
    expect(r.detail).toContain('VLAN 10');
  });

  it('sous-réseaux différents → unknown ; vm inconnue → unknown', () => {
    const t = topo({
      nodes: [
        { node: 'pve1', online: true, ip: null, nics: [], bonds: [], bridges: [{ name: 'vmbr0', ip: null, subnet: '192.168.1.0/24', gateway: null, ports: [], comment: null }] },
        { node: 'pve2', online: true, ip: null, nics: [], bonds: [], bridges: [{ name: 'vmbr9', ip: null, subnet: '10.0.0.0/24', gateway: null, ports: [], comment: null }] },
      ],
      vms: [
        { vmid: 101, name: 'a', type: 'qemu', status: 'running', node: 'pve1', nets: [{ iface: 'net0', bridge: 'vmbr0', ip: null, mac: null, tag: null }], netInBps: null, netOutBps: null },
        { vmid: 102, name: 'b', type: 'qemu', status: 'running', node: 'pve2', nets: [{ iface: 'net0', bridge: 'vmbr9', ip: null, mac: null, tag: null }], netInBps: null, netOutBps: null },
      ],
    });
    expect(vmPathVerdict(t, 101, 102).level).toBe('unknown');
    expect(vmPathVerdict(t, 101, 999).level).toBe('unknown');
  });
});