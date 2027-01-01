import { describe, expect, it } from 'vitest';
import {
  buildTopology,
  impactAnalysis,
  ipInSubnet,
  internalNetworkSegments,
  matchAgentNetsByMac,
  migrationNetworkGaps,
  networkFailureKey,
  networkRedundancyGaps,
  networkSpofRanking,
  parseNetworkFailureKey,
  parseVmNets,
  primaryAgentIp,
  segmentKey,
  subnetOf,
  type NetworkFailure,
  type ParsedVmNet,
  type TopologyNode,
  type TopologyVm,
  type VmAgentNetIf,
} from './network.js';

describe('subnetOf', () => {
  it('calcule l’adresse de réseau IPv4', () => {
    expect(subnetOf('192.168.1.80/24')).toBe('192.168.1.0/24');
    expect(subnetOf('10.0.5.7/16')).toBe('10.0.0.0/16');
    expect(subnetOf('192.168.1.80/27')).toBe('192.168.1.64/27');
    expect(subnetOf('192.168.1.80/32')).toBe('192.168.1.80/32');
    expect(subnetOf('192.168.1.80/0')).toBe('0.0.0.0/0');
  });

  it('renvoie null sur les valeurs non CIDR (pas de crash)', () => {
    expect(subnetOf(null)).toBeNull();
    expect(subnetOf(undefined)).toBeNull();
    expect(subnetOf('')).toBeNull();
    expect(subnetOf('manual')).toBeNull();
    expect(subnetOf('192.168.1.80')).toBeNull();
    expect(subnetOf('300.1.1.1/24')).toBeNull();
    expect(subnetOf('192.168.1.80/33')).toBeNull();
  });
});

describe('parseVmNets', () => {
  it('qemu : MAC = 1er token, bridge=, tri numérique des ifaces', () => {
    const nets = parseVmNets('qemu', {
      net1: 'virtio=BC:24:11:5F:29:52,bridge=nfs,mtu=9000',
      net0: 'virtio=BC:24:11:42:F0:77,bridge=vmbr0',
      cores: '2',
    });
    expect(nets).toEqual([
      { iface: 'net0', bridge: 'vmbr0', ip: null, mac: 'BC:24:11:42:F0:77', tag: null },
      { iface: 'net1', bridge: 'nfs', ip: null, mac: 'BC:24:11:5F:29:52', tag: null },
    ]);
  });

  it('qemu : le VLAN est lu dans tag= (absent → null)', () => {
    const nets = parseVmNets('qemu', {
      net0: 'virtio=BC:24:11:42:F0:77,bridge=vmbr0,tag=100',
      net1: 'virtio=BC:24:11:5F:29:52,bridge=vmbr0',
    });
    expect(nets[0].tag).toBe(100);
    expect(nets[1].tag).toBeNull();
  });

  it('lxc : tag= accepté aussi (VLAN sur conteneur)', () => {
    const nets = parseVmNets('lxc', { net0: 'name=eth0,bridge=vmbr0,hwaddr=BC:24:11:4A:8B:80,ip=192.168.1.185/24,tag=20,type=veth' });
    expect(nets[0].tag).toBe(20);
  });

  it('qemu : tag non numérique ignoré (→ null, pas de crash)', () => {
    const nets = parseVmNets('qemu', { net0: 'virtio=BC:24:11:42:F0:77,bridge=vmbr0,tag=abc' });
    expect(nets[0].tag).toBeNull();
  });

  it('qemu : ignore les interfaces sans pont (absent ou « none »)', () => {
    expect(parseVmNets('qemu', { net0: 'virtio=BC:24:11:00:00:00' })).toEqual([]);
    expect(parseVmNets('qemu', { net0: 'virtio=BC:24:11:00:00:00,bridge=none' })).toEqual([]);
  });

  it('lxc : hwaddr + ip (type=veth), « manual » → ip null + ipMode', () => {
    const nets = parseVmNets('lxc', {
      mp0: 'name=eth0,bridge=vmbr0,hwaddr=BC:24:11:4A:8B:80,ip=192.168.1.185/24,type=veth',
    });
    expect(nets).toEqual([{ iface: 'mp0', bridge: 'vmbr0', ip: '192.168.1.185/24', mac: 'BC:24:11:4A:8B:80', tag: null }]);
    expect(nets[0].ipMode).toBeUndefined();

    const manual = parseVmNets('lxc', { mp0: 'name=eth0,bridge=vmbr0,hwaddr=BC:24:11:9C:F4:D0,ip=manual,type=veth' });
    expect(manual[0].ip).toBeNull();
    expect(manual[0].ipMode).toBe('manual');

    const dhcp = parseVmNets('lxc', { mp0: 'name=eth0,bridge=vmbr0,hwaddr=BC:24:11:9C:F4:D1,ip=dhcp,type=veth' });
    expect(dhcp[0].ip).toBeNull();
    expect(dhcp[0].ipMode).toBe('dhcp');
  });

  it('lxc : les deux notations de clés (netN PVE ≥ 8.1 et mpN ancien) sont acceptées', () => {
    const v9 = parseVmNets('lxc', { net0: 'name=eth0,bridge=vmbr0,hwaddr=BC:24:11:4A:8B:80,ip=192.168.1.185/24,type=veth' });
    expect(v9).toEqual([{ iface: 'net0', bridge: 'vmbr0', ip: '192.168.1.185/24', mac: 'BC:24:11:4A:8B:80', tag: null }]);

    const legacy = parseVmNets('lxc', { mp0: 'name=eth0,bridge=vmbr0,hwaddr=BC:24:11:9C:F4:D0,ip=manual,type=veth' });
    expect(legacy[0].iface).toBe('mp0');
    expect(legacy[0].ip).toBeNull();
  });
});

const node = (over: Partial<TopologyNode> = {}): TopologyNode => ({
  node: 'n1',
  online: true,
  ip: null,
  nics: [],
  bridges: [{ name: 'vmbr0', ip: '192.168.1.10/24', subnet: '192.168.1.0/24', gateway: null, ports: ['nic0'], comment: null }],
  bonds: [],
  ...over,
});

const vm = (over: Partial<TopologyVm> = {}): TopologyVm => ({
  vmid: 100,
  name: 'vm-100',
  type: 'qemu',
  status: 'running',
  node: 'n1',
  nets: [{ iface: 'net0', bridge: 'vmbr0', ip: null, mac: null, tag: null }],
  netInBps: null,
  netOutBps: null,
  ...over,
});

const topo = (over: Partial<ReturnType<typeof buildTopology>> = {}): ReturnType<typeof buildTopology> =>
  buildTopology({ endpointId: 'ep1', nodes: [node()], vms: [vm()], ...over });

/**
 * Topologie de référence TOP-A (spec 09 §A) : n2 porte `bond0` (esclaves nic0+nic1,
 * tous UP) comme SEUL port de vmbr0 ; VM 101 en marche sur n2/vmbr0. n1 = NIC
 * directe unique (témoin — l'heuristique actuelle doit rester inchangée).
 */
const bondTopo = (): ReturnType<typeof buildTopology> =>
  buildTopology({
    endpointId: 'ep1',
    nodes: [
      node({ nics: [{ name: 'nic0', ip: null, subnet: null, comment: null }] }),
      node({
        node: 'n2',
        nics: [
          { name: 'nic0', ip: null, subnet: null, comment: null, active: true },
          { name: 'nic1', ip: null, subnet: null, comment: null, active: true },
        ],
        bridges: [{ name: 'vmbr0', ip: '192.168.1.11/24', subnet: '192.168.1.0/24', gateway: null, ports: ['bond0'], comment: null }],
        bonds: [{ name: 'bond0', slaves: ['nic0', 'nic1'], active: true }],
      }),
    ],
    vms: [vm(), vm({ vmid: 101, node: 'n2' })],
  });

describe('buildTopology', () => {
  it('même pont + même sous-réseau sur 2 nœuds = 1 switch inféré', () => {
    const t = buildTopology({
      endpointId: 'ep1',
      nodes: [node(), node({ node: 'n2', ip: '192.168.1.11' })],
      vms: [],
    });
    expect(t.switches).toHaveLength(1);
    expect(t.switches[0]).toMatchObject({ id: 'sw-vmbr0-192-168-1-0-24', name: 'vmbr0 · 192.168.1.0/24', inferred: true });
  });

  it('même pont, sous-réseaux différents = 2 switches', () => {
    const t = buildTopology({
      endpointId: 'ep1',
      nodes: [
        node(),
        node({
          node: 'n2',
          bridges: [{ name: 'vmbr0', ip: '10.0.0.5/24', subnet: '10.0.0.0/24', gateway: null, ports: ['nic0'], comment: null }],
        }),
      ],
      vms: [],
    });
    expect(t.switches).toHaveLength(2);
  });

  it('pont sans NIC nulle part = réseau interne, PAS de switch inféré (TOP-F D1)', () => {
    const nfs = { name: 'nfs', ip: null, subnet: null, gateway: null, ports: [], comment: null };
    const t = buildTopology({
      endpointId: 'ep1',
      nodes: [node({ bridges: [nfs] }), node({ node: 'n2', bridges: [{ ...nfs }] })],
      vms: [],
    });
    // Règle utilisateur : « quand un réseau ne repose pas sur une carte réseau,
    // c'est un réseau interne » → pas de boîte « Switch (inféré) » pour nfs.
    expect(t.switches).toHaveLength(0);
    // Le pont interne reste visible via la règle interne existante.
    expect(internalNetworkSegments(t).size).toBeGreaterThan(0);
  });

  it('cas mixte : pont sans NIC sur un nœud mais NIC ailleurs = switch conservé', () => {
    const t = buildTopology({
      endpointId: 'ep1',
      nodes: [
        node({ bridges: [{ name: 'vmbr9', ip: null, subnet: null, gateway: null, ports: [], comment: null }] }),
        node({
          node: 'n2',
          bridges: [{ name: 'vmbr9', ip: '10.9.0.5/24', subnet: '10.9.0.0/24', gateway: null, ports: ['nic0'], comment: null }],
        }),
      ],
      vms: [],
    });
    expect(t.switches).toHaveLength(1);
    expect(t.switches[0]).toMatchObject({ id: 'sw-vmbr9-10-9-0-0-24', bridgeName: 'vmbr9' });
  });

  it('nœuds et VMs passés tels quels (pas de mutation)', () => {
    const nodes = [node()];
    const vms: TopologyVm[] = [vm()];
    const t = buildTopology({ endpointId: 'ep1', nodes, vms });
    expect(t.nodes).toBe(nodes);
    expect(t.vms).toBe(vms);
    expect(t.endpointId).toBe('ep1');
  });

  it('liste les VLANs utilisés (tags distincts, triés) — vide si aucun tag', () => {
    const t = buildTopology({
      endpointId: 'ep1',
      nodes: [node()],
      vms: [
        vm({ nets: [{ iface: 'net0', bridge: 'vmbr0', ip: null, mac: null, tag: 20 }] }),
        vm({ vmid: 101, nets: [{ iface: 'net0', bridge: 'vmbr0', ip: null, mac: null, tag: 10 }] }),
        vm({ vmid: 102, nets: [{ iface: 'net0', bridge: 'vmbr0', ip: null, mac: null, tag: 20 }] }),
      ],
    });
    expect(t.vlans).toEqual([10, 20]);
    expect(buildTopology({ endpointId: 'ep1', nodes: [node()], vms: [vm()] }).vlans).toEqual([]);
  });
});

describe('segmentKey', () => {
  it('distingue le VLAN natif (null) des VLAN tagués', () => {
    expect(segmentKey('vmbr0', null)).not.toBe(segmentKey('vmbr0', 10));
    expect(segmentKey('vmbr0', 10)).toBe(segmentKey('vmbr0', 10));
    expect(segmentKey('vmbr0', 10)).not.toBe(segmentKey('nfs', 10));
  });
});

describe('ipInSubnet', () => {
  it('IP dans le CIDR → true (y compris /32 et /0)', () => {
    expect(ipInSubnet('192.168.1.42', '192.168.1.0/24')).toBe(true);
    expect(ipInSubnet('192.168.1.0', '192.168.1.0/24')).toBe(true);
    expect(ipInSubnet('192.168.1.255', '192.168.1.0/24')).toBe(true);
    expect(ipInSubnet('10.2.3.4', '10.2.3.4/32')).toBe(true);
    expect(ipInSubnet('8.8.8.8', '0.0.0.0/0')).toBe(true);
  });

  it('IP hors du CIDR → false', () => {
    expect(ipInSubnet('192.168.2.42', '192.168.1.0/24')).toBe(false);
    expect(ipInSubnet('10.2.3.5', '10.2.3.4/32')).toBe(false);
  });

  it('entrées malformées → false (pas de crash)', () => {
    expect(ipInSubnet('300.1.1.1', '192.168.1.0/24')).toBe(false);
    expect(ipInSubnet('abc', '192.168.1.0/24')).toBe(false);
    expect(ipInSubnet('192.168.1.42', '192.168.1.0/33')).toBe(false);
    expect(ipInSubnet('192.168.1.42', '192.168.1.0')).toBe(false);
    expect(ipInSubnet('192.168.1.42', '')).toBe(false);
  });
});

describe('internalNetworkSegments', () => {
  it('pont sans port physique → segment interne Proxmox', () => {
    const nfs = { name: 'nfs', ip: null, subnet: null, gateway: null, ports: [], comment: null };
    const t = topo({ nodes: [node({ bridges: [nfs] })] });
    expect(internalNetworkSegments(t)).toEqual(new Set([segmentKey('nfs', null)]));
  });

  it('pont branché sur une NIC physique (ou aucun pont) → aucun segment interne', () => {
    // Le vmbr0 par défaut porte ports:['nic0'] (NIC physique) → réseau externe.
    expect(internalNetworkSegments(topo())).toEqual(new Set());
    expect(internalNetworkSegments(topo({ nodes: [node({ bridges: [] })] }))).toEqual(new Set());
  });

  it('plusieurs nœuds, chacun avec un pont sans port → tous les segments internes', () => {
    const nfs = { name: 'nfs', ip: null, subnet: null, gateway: null, ports: [], comment: null };
    const storage = { name: 'storage', ip: null, subnet: null, gateway: null, ports: [], comment: null };
    const t = buildTopology({
      endpointId: 'ep1',
      nodes: [node({ node: 'n1', bridges: [nfs] }), node({ node: 'n2', bridges: [storage] })],
      vms: [vm()],
    });
    expect(internalNetworkSegments(t)).toEqual(new Set([segmentKey('nfs', null), segmentKey('storage', null)]));
  });
});

describe('impactAnalysis', () => {
  it('nœud tombé → toutes ses VMs impactées, sévérité crit si en marche', () => {
    const t = topo({ vms: [vm(), vm({ vmid: 101, status: 'stopped' })] });
    const r = impactAnalysis(t, { kind: 'node', node: 'n1' });
    expect(r.impactedVms.map((v) => v.vmid).sort()).toEqual([100, 101]);
    expect(r.severity).toBe('crit');
  });

  it('pont tombé → VMs sur ce pont impactées ; les autres épargnées', () => {
    const nfs = { name: 'nfs', ip: null, subnet: null, gateway: null, ports: [], comment: null };
    const t = topo({
      nodes: [node({ bridges: [{ name: 'vmbr0', ip: '192.168.1.10/24', subnet: '192.168.1.0/24', gateway: null, ports: ['nic0'], comment: null }, nfs] })],
      vms: [
        vm(),
        vm({ vmid: 101, nets: [{ iface: 'net0', bridge: 'nfs', ip: null, mac: null, tag: null }] }),
      ],
    });
    const r = impactAnalysis(t, { kind: 'bridge', node: 'n1', bridge: 'vmbr0' });
    expect(r.impactedVms.map((v) => v.vmid)).toEqual([100]);
    expect(r.affectedBridges).toEqual([{ node: 'n1', bridge: 'vmbr0' }]);
  });

  it('VM multi-ifaces : perte d’une seule iface = dégradée, pas impactée', () => {
    const nfs = { name: 'nfs', ip: null, subnet: null, gateway: null, ports: [], comment: null };
    const t = topo({
      nodes: [node({ bridges: [{ name: 'vmbr0', ip: '192.168.1.10/24', subnet: '192.168.1.0/24', gateway: null, ports: ['nic0'], comment: null }, nfs] })],
      vms: [
        vm({ nets: [{ iface: 'net0', bridge: 'vmbr0', ip: null, mac: null, tag: null }, { iface: 'net1', bridge: 'nfs', ip: null, mac: null, tag: null }] }),
      ],
    });
    const r = impactAnalysis(t, { kind: 'bridge', node: 'n1', bridge: 'vmbr0' });
    expect(r.impactedVms).toHaveLength(0);
    expect(r.degradedVms.map((v) => v.vmid)).toEqual([100]);
  });

  it('NIC unique perdue → pont coupé ; NIC d’un bond (2 ports) → dégradé', () => {
    const single = node({ bridges: [{ name: 'vmbr0', ip: '192.168.1.10/24', subnet: '192.168.1.0/24', gateway: null, ports: ['nic0'], comment: null }] });
    const bond = node({ node: 'n2', bridges: [{ name: 'vmbr0', ip: '192.168.1.11/24', subnet: '192.168.1.0/24', gateway: null, ports: ['nic0', 'nic1'], comment: null }] });
    const t = topo({
      nodes: [single, bond],
      vms: [vm(), vm({ vmid: 101, node: 'n2' })],
    });
    expect(impactAnalysis(t, { kind: 'nic', node: 'n1', nic: 'nic0' }).impactedVms.map((v) => v.vmid)).toEqual([100]);
    const bondImpact = impactAnalysis(t, { kind: 'nic', node: 'n2', nic: 'nic0' });
    expect(bondImpact.impactedVms).toHaveLength(0);
    expect(bondImpact.degradedVms.map((v) => v.vmid)).toEqual([101]);
  });

  it('VLAN perdu → seules les VMs taguées avec ce VLAN sont impactées', () => {
    const t = topo({
      vms: [
        vm({ nets: [{ iface: 'net0', bridge: 'vmbr0', ip: null, mac: null, tag: 10 }] }),
        vm({ vmid: 101, nets: [{ iface: 'net0', bridge: 'vmbr0', ip: null, mac: null, tag: 20 }] }),
      ],
    });
    const r = impactAnalysis(t, { kind: 'vlan', vlan: 10 });
    expect(r.impactedVms.map((v) => v.vmid)).toEqual([100]);
  });

  it('switch tombé → ponts de tous les nœuds du groupe + switches touchés remontés', () => {
    const t = topo({
      nodes: [node(), node({ node: 'n2', ip: '192.168.1.11' })],
      vms: [vm(), vm({ vmid: 101, node: 'n2' })],
    });
    const swId = t.switches[0].id;
    const r = impactAnalysis(t, { kind: 'switch', id: swId });
    expect(r.impactedVms.map((v) => v.vmid).sort()).toEqual([100, 101]);
    expect(r.affectedSwitchIds).toEqual([swId]);
    expect(r.affectedBridges).toHaveLength(2);
  });

  it('défaillance inconnue / sans VM concernée → sévérité ok', () => {
    expect(impactAnalysis(topo(), { kind: 'switch', id: 'sw-inexistant' }).severity).toBe('ok');
    const r = impactAnalysis(topo(), { kind: 'vlan', vlan: 999 });
    expect(r.severity).toBe('ok');
    expect(r.impactedVms).toHaveLength(0);
  });
});

describe('primaryAgentIp', () => {
  it('privilégie l’IPv4 sur l’IPv6', () => {
    expect(primaryAgentIp(['2a01:cb14::be24:11ff:fecd:9370/64', '192.168.1.190/24'])).toBe('192.168.1.190/24');
  });

  it('retombe sur la première adresse si IPv6 uniquement', () => {
    expect(primaryAgentIp(['2a01:cb14::be24:11ff:fecd:9370/64'])).toBe('2a01:cb14::be24:11ff:fecd:9370/64');
  });

  it('liste vide → undefined', () => {
    expect(primaryAgentIp([])).toBeUndefined();
  });
});

describe('matchAgentNetsByMac', () => {
  const net = (iface: string, mac: string | null): ParsedVmNet => ({
    iface,
    bridge: 'vmbr0',
    ip: null,
    mac,
    tag: null,
  });
  const agent = (name: string, mac: string | null, ips: string[]): VmAgentNetIf => ({ name, mac, ips });

  it('jointure par MAC insensible à la casse', () => {
    const m = matchAgentNetsByMac([net('net0', 'BC:24:11:42:F0:77')], [agent('enp6s18', 'bc:24:11:42:f0:77', ['192.168.1.180/24'])]);
    expect(m.get('net0')).toEqual(['192.168.1.180/24']);
  });

  it('plusieurs interfaces agent avec la même MAC → IPs fusionnées (dedup)', () => {
    const m = matchAgentNetsByMac(
      [net('net0', 'BC:24:11:E4:56:5E')],
      [agent('nic0', 'bc:24:11:e4:56:5e', []), agent('vmbr0', 'bc:24:11:e4:56:5e', ['192.168.1.201/24'])],
    );
    expect(m.get('net0')).toEqual(['192.168.1.201/24']);
  });

  it('interfaces agent absentes de la config (docker0, veth) → ignorées', () => {
    const m = matchAgentNetsByMac(
      [net('net0', 'BC:24:11:AA:BB:CC')],
      [agent('docker0', '96:55:c7:7c:b0:50', ['172.17.0.1/16']), agent('enp6s18', 'bc:24:11:aa:bb:cc', ['10.0.0.5/24'])],
    );
    expect(m.get('net0')).toEqual(['10.0.0.5/24']);
    expect(m.size).toBe(1);
  });

  it('MAC config nulle ou sans IP côté agent → pas d’entrée', () => {
    const m = matchAgentNetsByMac(
      [net('net0', null), net('net1', 'BC:24:11:00:00:01')],
      [agent('eth0', 'bc:24:11:00:00:01', [])],
    );
    expect(m.size).toBe(0);
  });

  it('entrées vides → Map vide', () => {
    expect(matchAgentNetsByMac([], []).size).toBe(0);
    expect(matchAgentNetsByMac([net('net0', 'BC:24:11:00:00:02')], []).size).toBe(0);
  });
});

// --- TOP-D (plan 33 vague 3) : détails d'impact + classement SPOF ----------------------

describe('impactAnalysis — détails d’interfaces (TOP-D)', () => {
  it('VM à interface unique perdue → impactedDetails[0].lostIfaces = [net0]', () => {
    const t = topo({ vms: [vm()] });
    const r = impactAnalysis(t, { kind: 'node', node: 'n1' });
    expect(r.impactedDetails).toHaveLength(1);
    expect(r.impactedDetails[0]).toMatchObject({ vm: { vmid: 100 }, lostIfaces: ['net0'] });
    expect(r.degradedDetails).toEqual([]);
  });

  it('VM multi-interfaces partiellement coupée → dégradée, lostIfaces = les down seulement', () => {
    const nfs = { name: 'nfs', ip: null, subnet: null, gateway: null, ports: [], comment: null };
    const t = topo({
      nodes: [node({ bridges: [{ name: 'vmbr0', ip: '192.168.1.10/24', subnet: '192.168.1.0/24', gateway: null, ports: ['nic0'], comment: null }, nfs] })],
      vms: [vm({ nets: [{ iface: 'net0', bridge: 'vmbr0', ip: null, mac: null, tag: null }, { iface: 'net1', bridge: 'nfs', ip: null, mac: null, tag: null }] })],
    });
    const r = impactAnalysis(t, { kind: 'bridge', node: 'n1', bridge: 'vmbr0' });
    expect(r.impactedVms).toHaveLength(0);
    expect(r.degradedDetails).toHaveLength(1);
    expect(r.degradedDetails[0]).toMatchObject({ vm: { vmid: 100 }, lostIfaces: ['net0'] });
  });

  it('dégradation de bond (NIC d’un pont 2 ports) → dégradée SANS interface perdue (lostIfaces [])', () => {
    const bond = node({
      node: 'n2',
      bridges: [{ name: 'vmbr0', ip: '192.168.1.11/24', subnet: '192.168.1.0/24', gateway: null, ports: ['nic0', 'nic1'], comment: null }],
    });
    const t = topo({ nodes: [node(), bond], vms: [vm(), vm({ vmid: 101, node: 'n2' })] });
    const r = impactAnalysis(t, { kind: 'nic', node: 'n2', nic: 'nic0' });
    expect(r.impactedVms).toHaveLength(0);
    expect(r.degradedDetails).toHaveLength(1);
    expect(r.degradedDetails[0]).toMatchObject({ vm: { vmid: 101 }, lostIfaces: [] });
  });

  it('détails parallèles aux listes (même ordre, mêmes VMs)', () => {
    const t = topo({ vms: [vm(), vm({ vmid: 101, status: 'stopped' })] });
    const r = impactAnalysis(t, { kind: 'node', node: 'n1' });
    expect(r.impactedDetails.map((d) => d.vm.vmid)).toEqual(r.impactedVms.map((v) => v.vmid));
  });

  it('switch inconnu → emptyImpact avec les nouveaux champs vides', () => {
    const r = impactAnalysis(topo(), { kind: 'switch', id: 'sw-inconnu' });
    expect(r).toMatchObject({ impactedVms: [], degradedVms: [], impactedDetails: [], degradedDetails: [], severity: 'ok' });
  });
});

describe('networkSpofRanking (TOP-D)', () => {
  // Topo de référence : n1 (vmbr0 ← nic0, VM 100 en marche + VM 102 arrêtée),
  // n2 (vmbr0 bond ← nic0+nic1, VM 101 en marche), VLAN 10 sur la VM 100.
  const refTopo = (): ReturnType<typeof buildTopology> =>
    buildTopology({
      endpointId: 'ep1',
      nodes: [
        node({ nics: [{ name: 'nic0', ip: null, subnet: null, comment: null }] }),
        node({
          node: 'n2',
          nics: [
            { name: 'nic0', ip: null, subnet: null, comment: null },
            { name: 'nic1', ip: null, subnet: null, comment: null },
          ],
          bridges: [{ name: 'vmbr0', ip: '192.168.1.11/24', subnet: '192.168.1.0/24', gateway: null, ports: ['nic0', 'nic1'], comment: null }],
        }),
      ],
      vms: [
        vm({ nets: [{ iface: 'net0', bridge: 'vmbr0', ip: null, mac: null, tag: 10 }] }),
        vm({ vmid: 101, node: 'n2' }),
        vm({ vmid: 102, status: 'stopped' }),
      ],
    });

  it('classe le rayon de souffle décroissant (VMs en marche perdues)', () => {
    const ranking = networkSpofRanking(refTopo());
    const byKind = (k: string) => ranking.filter((e) => e.kind === k);
    // Le switch vmbr0 porte les DEUX ponts → 2 VMs en marche perdues : tout en haut.
    expect(ranking[0]).toMatchObject({ kind: 'switch', runningImpacted: 2 });
    // Nœud n1 → VM 100 (marche) perdue + VM 102 (arrêtée) impactée.
    const n1 = byKind('node').find((e) => e.failure.kind === 'node' && e.failure.node === 'n1')!;
    expect(n1).toMatchObject({ runningImpacted: 1, impacted: 2 });
    // NIC unique de n1 → pont coupé → même rayon que le nœud pour les VMs de n1.
    const nic = byKind('nic').find((e) => e.failure.kind === 'nic' && e.failure.node === 'n1' && e.failure.nic === 'nic0')!;
    expect(nic.runningImpacted).toBe(1);
    // NIC d’un bond (n2) → dégradée, JAMAIS impactée.
    const bondNic = byKind('nic').find((e) => e.failure.kind === 'nic' && e.failure.node === 'n2' && e.failure.nic === 'nic0')!;
    expect(bondNic).toMatchObject({ runningImpacted: 0, runningDegraded: 1 });
    // VLAN 10 → VM 100 (marche) perdue.
    const vlan = byKind('vlan')[0]!;
    expect(vlan).toMatchObject({ runningImpacted: 1 });
    expect(vlan.label).toBe('VLAN 10');
  });

  it('trie déterministe : Running d’abord, puis dégradées, puis libellé', () => {
    const a = networkSpofRanking(refTopo());
    const b = networkSpofRanking(refTopo());
    expect(a).toEqual(b);
    for (let i = 1; i < a.length; i++) {
      const prev = a[i - 1]!;
      const cur = a[i]!;
      const better =
        prev.runningImpacted > cur.runningImpacted ||
        (prev.runningImpacted === cur.runningImpacted && prev.runningDegraded > cur.runningDegraded) ||
        (prev.runningImpacted === cur.runningImpacted && prev.runningDegraded === cur.runningDegraded && prev.impacted > cur.impacted) ||
        (prev.runningImpacted === cur.runningImpacted && prev.runningDegraded === cur.runningDegraded && prev.impacted === cur.impacted && prev.degraded > cur.degraded) ||
        (prev.runningImpacted === cur.runningImpacted && prev.runningDegraded === cur.runningDegraded && prev.impacted === cur.impacted && prev.degraded === cur.degraded && prev.label.localeCompare(cur.label) <= 0);
      expect(better, `ordre ${i - 1}/${i} : ${prev.label} avant ${cur.label}`).toBe(true);
    }
  });

  it('itére TOUS les éléments (switch/nœud/pont/NIC/VLAN)', () => {
    const ranking = networkSpofRanking(refTopo());
    const kinds = new Set(ranking.map((e) => e.kind));
    expect([...kinds].sort()).toEqual(['bridge', 'nic', 'node', 'switch', 'vlan']);
    // 1 switch (vmbr0+subnet commun aux 2 nœuds) + 2 nœuds + 2 ponts + 3 NICs + 1 VLAN = 9.
    expect(ranking).toHaveLength(9);
    // Les NICs d'un bond ont un rayon « dégradé » mais JAMAIS impacté (couverts
    // par l'itération NIC — sémantique impactAnalysis sur pont multi-ports).
    const bondNics = ranking.filter((e) => e.kind === 'nic' && e.failure.kind === 'nic' && e.failure.node === 'n2');
    expect(bondNics).toHaveLength(2);
    for (const e of bondNics) expect(e.runningImpacted).toBe(0);
  });

  it('topologie vide → []', () => {
    expect(networkSpofRanking(buildTopology({ endpointId: 'ep1', nodes: [], vms: [] }))).toEqual([]);
  });

  it('les entrées portent la défaillance rejouable (deep-link incident)', () => {
    const ranking = networkSpofRanking(refTopo());
    const entry = ranking.find((e) => e.kind === 'bridge' && e.failure.kind === 'bridge' && e.failure.node === 'n1')!;
    const replay = impactAnalysis(refTopo(), entry.failure);
    expect(replay.impactedVms.map((v) => v.vmid)).toContain(100);
    expect(entry.label).toBe('n1 · vmbr0');
  });
});

describe('impactAnalysis — bonds (TOP-A, spec 09 §A)', () => {
  it('bond0 (2 esclaves actifs) : perte d’1 esclave → VM dégradée (LACP tient)', () => {
    const r = impactAnalysis(bondTopo(), { kind: 'nic', node: 'n2', nic: 'nic0' });
    expect(r.impactedVms).toHaveLength(0);
    expect(r.degradedVms.map((v) => v.vmid)).toEqual([101]);
    expect(r.degradedDetails[0]).toMatchObject({ vm: { vmid: 101 }, lostIfaces: [] });
  });

  it('panne du bond → VM coupée (≡ perte des 2 esclaves — modèle un-échec-par-analyse)', () => {
    const r = impactAnalysis(bondTopo(), { kind: 'bond', node: 'n2', bond: 'bond0' });
    expect(r.impactedVms.map((v) => v.vmid)).toEqual([101]);
    expect(r.severity).toBe('crit'); // VM 101 en marche
  });

  it('bond à 1 esclave : perte de l’esclave → coupée (pas de redondance)', () => {
    const t = buildTopology({
      endpointId: 'ep1',
      nodes: [
        node({
          node: 'n2',
          nics: [{ name: 'nic0', ip: null, subnet: null, comment: null, active: true }],
          bridges: [{ name: 'vmbr0', ip: '192.168.1.11/24', subnet: '192.168.1.0/24', gateway: null, ports: ['bond0'], comment: null }],
          bonds: [{ name: 'bond0', slaves: ['nic0'], active: true }],
        }),
      ],
      vms: [vm({ vmid: 101, node: 'n2' })],
    });
    const r = impactAnalysis(t, { kind: 'nic', node: 'n2', nic: 'nic0' });
    expect(r.impactedVms.map((v) => v.vmid)).toEqual([101]);
  });

  it('esclave déjà active:false (DOWN) — perte du dernier esclave actif → coupée', () => {
    const t = buildTopology({
      endpointId: 'ep1',
      nodes: [
        node({
          node: 'n2',
          nics: [
            { name: 'nic0', ip: null, subnet: null, comment: null, active: true },
            { name: 'nic1', ip: null, subnet: null, comment: null, active: false },
          ],
          bridges: [{ name: 'vmbr0', ip: '192.168.1.11/24', subnet: '192.168.1.0/24', gateway: null, ports: ['bond0'], comment: null }],
          bonds: [{ name: 'bond0', slaves: ['nic0', 'nic1'], active: true }],
        }),
      ],
      vms: [vm({ vmid: 101, node: 'n2' })],
    });
    const r = impactAnalysis(t, { kind: 'nic', node: 'n2', nic: 'nic0' });
    expect(r.impactedVms.map((v) => v.vmid)).toEqual([101]); // nic1 (DOWN) ne compte pas
  });

  it('bond + port redondant (ports [bond0, nic1]) : panne du bond → dégradée', () => {
    const t = buildTopology({
      endpointId: 'ep1',
      nodes: [
        node({
          node: 'n2',
          nics: [
            { name: 'nic0', ip: null, subnet: null, comment: null, active: true },
            { name: 'nic1', ip: null, subnet: null, comment: null, active: true },
          ],
          bridges: [{ name: 'vmbr0', ip: '192.168.1.11/24', subnet: '192.168.1.0/24', gateway: null, ports: ['bond0', 'nic1'], comment: null }],
          bonds: [{ name: 'bond0', slaves: ['nic0'], active: true }],
        }),
      ],
      vms: [vm({ vmid: 101, node: 'n2' })],
    });
    const r = impactAnalysis(t, { kind: 'bond', node: 'n2', bond: 'bond0' });
    expect(r.impactedVms).toHaveLength(0);
    expect(r.degradedVms.map((v) => v.vmid)).toEqual([101]);
  });

  it('bond inconnu (bonds: [] — vieille donnée) : heuristique NIC directe inchangée, panne de bond suit les ports', () => {
    const t = buildTopology({
      endpointId: 'ep1',
      nodes: [
        node({
          node: 'n2',
          nics: [{ name: 'nic1', ip: null, subnet: null, comment: null, active: true }],
          bridges: [{ name: 'vmbr0', ip: '192.168.1.11/24', subnet: '192.168.1.0/24', gateway: null, ports: ['bond0', 'nic1'], comment: null }],
          bonds: [],
        }),
      ],
      vms: [vm({ vmid: 101, node: 'n2' })],
    });
    // NIC directe (nic1) : pont multi-ports → dégradée (heuristique actuelle).
    expect(impactAnalysis(t, { kind: 'nic', node: 'n2', nic: 'nic1' }).degradedVms.map((v) => v.vmid)).toEqual([101]);
    // Panne de bond0 (inconnu en tant que bond, mais port du pont) : autre port → dégradée.
    expect(impactAnalysis(t, { kind: 'bond', node: 'n2', bond: 'bond0' }).degradedVms.map((v) => v.vmid)).toEqual([101]);
  });

  it('panne de bond sur un nœud sans ce bond → aucun impact (severity ok)', () => {
    const r = impactAnalysis(bondTopo(), { kind: 'bond', node: 'n1', bond: 'bond0' });
    expect(r.severity).toBe('ok');
    expect(r.impactedVms).toHaveLength(0);
  });

  it('NIC directe (témoin) : heuristique actuelle intacte — single → coupée, 2 ports → dégradée', () => {
    const t = bondTopo(); // n1 : vmbr0 ← nic0 (directe, unique)
    expect(impactAnalysis(t, { kind: 'nic', node: 'n1', nic: 'nic0' }).impactedVms.map((v) => v.vmid)).toEqual([100]);
  });
});

describe('networkSpofRanking — bonds (TOP-A)', () => {
  it('bond sur pont mono-port → entrée au rayon « coupée » (VM en marche)', () => {
    const bond = networkSpofRanking(bondTopo()).find((e) => e.kind === 'bond' && e.failure.kind === 'bond' && e.failure.node === 'n2');
    expect(bond).toMatchObject({ runningImpacted: 1, runningDegraded: 0 });
  });

  it('bond inutilisé (port d’aucun pont) → rayon nul (donnée honnête)', () => {
    const t = buildTopology({
      endpointId: 'ep1',
      nodes: [node({ bonds: [{ name: 'bondX', slaves: ['nic0'], active: true }] })],
      vms: [vm()],
    });
    const bond = networkSpofRanking(t).find((e) => e.kind === 'bond');
    expect(bond).toMatchObject({ runningImpacted: 0, runningDegraded: 0, impacted: 0 });
  });

  it('NIC esclave → dégradée JAMAIS impactée ; bond → impactée (cohérent avec impactAnalysis)', () => {
    const ranking = networkSpofRanking(bondTopo());
    const nicEntry = ranking.find(
      (e) => e.kind === 'nic' && e.failure.kind === 'nic' && e.failure.node === 'n2' && e.failure.nic === 'nic0',
    );
    expect(nicEntry).toMatchObject({ runningImpacted: 0, runningDegraded: 1 });
    const bondEntry = ranking.find((e) => e.kind === 'bond');
    expect(bondEntry).toMatchObject({ runningImpacted: 1 });
  });
});

describe('networkFailureKey / parseNetworkFailureKey (WIF-E3, plan 45)', () => {
  it('encodages exacts — contrat deep-link partagé avec /topology', () => {
    expect(networkFailureKey({ kind: 'switch', id: 's1' })).toBe('sw:s1');
    expect(networkFailureKey({ kind: 'vlan', vlan: 7 })).toBe('vlan:7');
    expect(networkFailureKey({ kind: 'bridge', node: 'n', bridge: 'b' })).toBe('br:n:b');
    expect(networkFailureKey({ kind: 'nic', node: 'n', nic: 'x' })).toBe('nic:n:x');
    expect(networkFailureKey({ kind: 'bond', node: 'n', bond: 'y' })).toBe('bond:n:y');
    expect(networkFailureKey({ kind: 'node', node: 'n' })).toBe('nd:n');
  });

  it('round-trip des six formes', () => {
    const failures: NetworkFailure[] = [
      { kind: 'switch', id: 'sw-core' },
      { kind: 'vlan', vlan: 42 },
      { kind: 'bridge', node: 'pve1', bridge: 'vmbr0' },
      { kind: 'nic', node: 'pve1', nic: 'eno1' },
      { kind: 'bond', node: 'pve2', bond: 'bond0' },
      { kind: 'node', node: 'pve3' },
    ];
    for (const f of failures) expect(parseNetworkFailureKey(networkFailureKey(f))).toEqual(f);
  });

  it('préserve les deux-points dans les identifiants et noms d’éléments', () => {
    const failures: NetworkFailure[] = [
      { kind: 'switch', id: 'sw:core:1' },
      { kind: 'bridge', node: 'pve1', bridge: 'vmbr:0' },
      { kind: 'nic', node: 'pve1', nic: 'eno:1' },
      { kind: 'bond', node: 'pve2', bond: 'bond:0' },
      { kind: 'node', node: 'pve:3' },
    ];
    for (const f of failures) expect(parseNetworkFailureKey(networkFailureKey(f))).toEqual(f);
  });

  it('formes inconnues → null (jamais d’exception)', () => {
    expect(parseNetworkFailureKey('')).toBeNull();
    expect(parseNetworkFailureKey('br:only-node')).toBeNull();
    expect(parseNetworkFailureKey('sw:')).toBeNull();
    expect(parseNetworkFailureKey('vlan:abc')).toBeNull();
    expect(parseNetworkFailureKey('storage:x:y')).toBeNull();
    expect(parseNetworkFailureKey('bond:n:')).toBeNull();
  });
});

// --- TOP-F2 (plan 48) : symétrie de migration à chaud --------------------------------

describe('migrationNetworkGaps (TOP-F2, spec 09 §F2)', () => {
  it('pont absent d’un nœud cible → gap (segment nfs), vmbr0 partout → pas de gap', () => {
    const t = buildTopology({
      endpointId: 'ep1',
      nodes: [
        node({ node: 'n1', nics: [{ name: 'nic0', ip: null, subnet: null, comment: null, active: true }], bridges: [{ name: 'vmbr0', ip: '192.168.1.10/24', subnet: '192.168.1.0/24', gateway: null, ports: ['nic0'], comment: null }, { name: 'nfs', ip: null, subnet: null, gateway: null, ports: [], comment: null }] }),
        node({ node: 'n2', nics: [{ name: 'nic0', ip: null, subnet: null, comment: null, active: true }], bridges: [{ name: 'vmbr0', ip: '192.168.1.11/24', subnet: '192.168.1.0/24', gateway: null, ports: ['nic0'], comment: null }] }),
      ],
      vms: [vm({ vmid: 100, node: 'n1', nets: [{ iface: 'net0', bridge: 'vmbr0', ip: null, mac: null, tag: null }, { iface: 'net1', bridge: 'nfs', ip: null, mac: null, tag: null }] }), vm({ vmid: 101, node: 'n2' })],
    });
    const gaps = migrationNetworkGaps(t);
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatchObject({ bridge: 'nfs', vlan: null, fromNode: 'n1', missingOnNodes: ['n2'] });
    expect(gaps[0].vms).toEqual([{ vmid: 100, name: 'vm-100' }]);
  });

  it('pont présent sur tous les nœuds à VMs → aucune asymétrie', () => {
    const t = buildTopology({
      endpointId: 'ep1',
      nodes: [node({ node: 'n1' }), node({ node: 'n2' })],
      vms: [vm({ vmid: 100, node: 'n1' }), vm({ vmid: 101, node: 'n2' })],
    });
    expect(migrationNetworkGaps(t)).toEqual([]);
  });

  it('endpoint mono-nœud → aucune cible de migration → liste vide', () => {
    const t = buildTopology({ endpointId: 'ep1', nodes: [node()], vms: [vm()] });
    expect(migrationNetworkGaps(t)).toEqual([]);
  });

  it('net VM référençant un BOND : présent si le nœud cible porte le bond (bridges OU bonds)', () => {
    const bondOnN2 = buildTopology({
      endpointId: 'ep1',
      nodes: [
        node({ node: 'n1', bonds: [{ name: 'bond0', slaves: ['nic0', 'nic1'], active: true }] }),
        node({ node: 'n2', bonds: [{ name: 'bond0', slaves: ['nic0', 'nic1'], active: true }] }),
      ],
      vms: [vm({ vmid: 100, node: 'n1', nets: [{ iface: 'net0', bridge: 'bond0', ip: null, mac: null, tag: null }] }), vm({ vmid: 101, node: 'n2' })],
    });
    expect(migrationNetworkGaps(bondOnN2)).toEqual([]);
    const bondMissingN2 = buildTopology({
      endpointId: 'ep1',
      nodes: [
        node({ node: 'n1', bonds: [{ name: 'bond0', slaves: ['nic0', 'nic1'], active: true }] }),
        node({ node: 'n2' }),
      ],
      vms: [vm({ vmid: 100, node: 'n1', nets: [{ iface: 'net0', bridge: 'bond0', ip: null, mac: null, tag: null }] }), vm({ vmid: 101, node: 'n2' })],
    });
    const gaps = migrationNetworkGaps(bondMissingN2);
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatchObject({ bridge: 'bond0', fromNode: 'n1', missingOnNodes: ['n2'] });
  });

  it('VM multi-interfaces sur le MÊME segment → VM listée une seule fois ; tri déterministe', () => {
    const t = buildTopology({
      endpointId: 'ep1',
      nodes: [
        node({ node: 'n1', bridges: [{ name: 'vmbr0', ip: null, subnet: null, gateway: null, ports: [], comment: null }, { name: 'vmbr1', ip: null, subnet: null, gateway: null, ports: [], comment: null }, { name: 'nfs', ip: null, subnet: null, gateway: null, ports: [], comment: null }] }),
        node({ node: 'n2', bridges: [{ name: 'vmbr0', ip: null, subnet: null, gateway: null, ports: [], comment: null }] }),
      ],
      vms: [
        vm({ vmid: 100, node: 'n1', nets: [{ iface: 'net0', bridge: 'nfs', ip: null, mac: null, tag: null }, { iface: 'net1', bridge: 'nfs', ip: null, mac: null, tag: null }] }),
        vm({ vmid: 101, node: 'n1', nets: [{ iface: 'net0', bridge: 'vmbr1', ip: null, mac: null, tag: null }] }),
        vm({ vmid: 102, node: 'n2' }),
      ],
    });
    const gaps = migrationNetworkGaps(t);
    // nfs et vmbr1 absents de n2 → 2 gaps, triés par pont (nfs < vmbr1) ; VM 100 une seule fois.
    expect(gaps.map((g) => g.bridge)).toEqual(['nfs', 'vmbr1']);
    expect(gaps[0].vms).toEqual([{ vmid: 100, name: 'vm-100' }]);
  });

  it('VLAN tagué ≠ natif : segments distincts', () => {
    const t = buildTopology({
      endpointId: 'ep1',
      nodes: [node({ node: 'n1' }), node({ node: 'n2' })],
      vms: [
        vm({ vmid: 100, node: 'n1', nets: [{ iface: 'net0', bridge: 'vmbr0', ip: null, mac: null, tag: 100 }] }),
        vm({ vmid: 101, node: 'n2' }),
      ],
    });
    // vmbr0 existe sur n2 → PAS de gap même avec tag 100 (présence du pont seule, D1).
    expect(migrationNetworkGaps(t)).toEqual([]);
  });
});

// --- TOP-F3 (plan 48) : santé & redondance -------------------------------------------

describe('networkRedundancyGaps (TOP-F3, spec 09 §F3)', () => {
  it('bond à 2 esclaves actifs → pas signalé ; à 1 esclave → signalé (activeSlaves 1)', () => {
    const t = buildTopology({
      endpointId: 'ep1',
      nodes: [
        node({
          node: 'n1',
          nics: [{ name: 'nic0', ip: null, subnet: null, comment: null, active: true }, { name: 'nic1', ip: null, subnet: null, comment: null, active: true }],
          bonds: [{ name: 'bond0', slaves: ['nic0', 'nic1'], active: true }, { name: 'bond1', slaves: ['nic0'], active: true }],
        }),
      ],
      vms: [vm({ node: 'n1', nets: [{ iface: 'net0', bridge: 'bond0', ip: null, mac: null, tag: null }, { iface: 'net1', bridge: 'bond1', ip: null, mac: null, tag: null }] })],
    });
    const g = networkRedundancyGaps(t);
    expect(g.bondsWithoutRedundancy).toEqual([{ node: 'n1', bond: 'bond1', activeSlaves: 1 }]);
  });

  it('esclave DOWN (active:false) décompte : 2 esclaves dont 1 DOWN → signalé (activeSlaves 1)', () => {
    const t = buildTopology({
      endpointId: 'ep1',
      nodes: [
        node({
          node: 'n1',
          nics: [{ name: 'nic0', ip: null, subnet: null, comment: null, active: true }, { name: 'nic1', ip: null, subnet: null, comment: null, active: false }],
          bonds: [{ name: 'bond0', slaves: ['nic0', 'nic1'], active: true }],
        }),
      ],
      vms: [vm({ node: 'n1', nets: [{ iface: 'net0', bridge: 'bond0', ip: null, mac: null, tag: null }, { iface: 'net1', bridge: 'vmbr0', ip: null, mac: null, tag: null }] })],
    });
    expect(networkRedundancyGaps(t).bondsWithoutRedundancy).toEqual([{ node: 'n1', bond: 'bond0', activeSlaves: 1 }]);
  });

  it('esclave inconnu (NIC absente de node.nics) → compte ACTIF (« inconnu ≠ DOWN »)', () => {
    const t = buildTopology({
      endpointId: 'ep1',
      nodes: [node({ node: 'n1', bonds: [{ name: 'bond0', slaves: ['nic0', 'nic-absent'], active: true }] })],
      vms: [vm({ node: 'n1', nets: [{ iface: 'net0', bridge: 'bond0', ip: null, mac: null, tag: null }, { iface: 'net1', bridge: 'vmbr0', ip: null, mac: null, tag: null }] })],
    });
    expect(networkRedundancyGaps(t).bondsWithoutRedundancy).toEqual([]);
  });

  it('VM mono-NIC → singleNicVms ; VM multi-interfaces → absente', () => {
    const t = buildTopology({
      endpointId: 'ep1',
      nodes: [node()],
      vms: [
        vm({ vmid: 100, nets: [{ iface: 'net0', bridge: 'vmbr0', ip: null, mac: null, tag: null }] }),
        vm({ vmid: 101, nets: [{ iface: 'net0', bridge: 'vmbr0', ip: null, mac: null, tag: null }, { iface: 'net1', bridge: 'nfs', ip: null, mac: null, tag: null }] }),
      ],
    });
    expect(networkRedundancyGaps(t).singleNicVms).toEqual([{ vmid: 100, name: 'vm-100', node: 'n1' }]);
  });

  it('downElements : NIC/pont/bond active:false listés ; true/null/absent JAMAIS', () => {
    const t = buildTopology({
      endpointId: 'ep1',
      nodes: [
        node({
          node: 'n1',
          nics: [
            { name: 'nic0', ip: null, subnet: null, comment: null, active: false },
            { name: 'nic1', ip: null, subnet: null, comment: null, active: true },
            { name: 'nic2', ip: null, subnet: null, comment: null },
          ],
          bridges: [
            { name: 'vmbr0', ip: null, subnet: null, gateway: null, ports: [], comment: null, active: false },
            { name: 'vmbr1', ip: null, subnet: null, gateway: null, ports: [], comment: null, active: null },
          ],
          bonds: [{ name: 'bond0', slaves: ['nic1'], active: false }],
        }),
      ],
      vms: [vm({ node: 'n1', nets: [{ iface: 'net0', bridge: 'vmbr0', ip: null, mac: null, tag: null }, { iface: 'net1', bridge: 'vmbr1', ip: null, mac: null, tag: null }] })],
    });
    const g = networkRedundancyGaps(t);
    expect(g.downElements).toEqual([
      { kind: 'nic', node: 'n1', name: 'nic0' },
      { kind: 'bridge', node: 'n1', name: 'vmbr0' },
      { kind: 'bond', node: 'n1', name: 'bond0' },
    ]);
  });
});
