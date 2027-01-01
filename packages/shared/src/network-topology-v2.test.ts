import { describe, expect, it } from 'vitest';
import { buildTopologyV2 } from './network-topology-v2.js';
import type { NetworkTopology, TopologyNode } from './network.js';

function node(bridge: TopologyNode['bridges'][number]): TopologyNode {
  return { node: 'pve1', online: true, ip: null, nics: [], bonds: [], bridges: [bridge] };
}

describe('buildTopologyV2', () => {
  it('crée un switch par sous-réseau d’un pont dual-stack', () => {
    const topology: NetworkTopology = buildTopologyV2({
      endpointId: 'ep1',
      nodes: [
        node({
          name: 'vmbr0',
          ip: '192.168.1.201/24',
          subnet: '192.168.1.0/24',
          subnets: ['192.168.1.0/24', 'fd42:1234::/64'],
          gateway: '192.168.1.254',
          ports: ['nic0'],
          comment: null,
        }),
      ],
      vms: [],
    });
    expect(topology.switches).toHaveLength(2);
    const ipv6 = topology.switches.find((entry) => entry.subnet === 'fd42:1234::/64');
    expect(ipv6).toBeDefined();
    expect(ipv6?.id).not.toContain(':');
    expect(topology.switches.find((entry) => entry.subnet === '192.168.1.0/24')?.id).toBe('sw-vmbr0-192-168-1-0-24');
  });
});
