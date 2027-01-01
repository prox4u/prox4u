import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { computeTopologyV2, registerNetworkV2 } from './routes.js';
import { parseNodeNetwork } from '../../core/prox4u-client.js';

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

function endpoint() {
  return {
    id: 'ep-v6',
    source: {
      getNetwork: async () => [
        {
          node: 'pve1',
          online: true,
          ip: null,
          nics: [],
          bonds: [],
          bridges: [
            {
              name: 'vmbr0',
              ip: '2001:db8::1/64',
              subnet: null,
              gateway: null,
              ports: ['nic0'],
              comment: null,
            },
          ],
        },
      ],
      getResources: async () => [
        {
          vmid: 100,
          name: 'v6',
          type: 'qemu',
          status: 'running',
          node: 'pve1',
          template: false,
          netin: 0,
          netout: 0,
        },
      ],
      getVmConfig: async () => ({
        nets: [{ iface: 'net0', bridge: 'vmbr0', ip: null, mac: 'AA:BB:CC:DD:EE:FF', tag: null }],
      }),
      getVmAgentNets: async () => [
        { name: 'eth0', mac: 'aa:bb:cc:dd:ee:ff', ips: ['febf::1/64', '::1/128', '2001:db8::10/64'] },
      ],
      getLxcInterfaces: async () => [],
    },
  };
}

describe('network_v2 — topologie IPv6', () => {
  it('lit cidr6, address6 et netmask6 du payload PVE', () => {
    const parsed = parseNodeNetwork([
      {
        iface: 'vmbr0',
        type: 'bridge',
        cidr: '192.168.1.201/24',
        cidr6: 'fd42:1234::10/64',
        address: '192.168.1.201',
        address6: 'fd42:1234::10',
        netmask: '24',
        netmask6: '64',
        bridge_ports: 'nic0',
        active: 1,
      },
    ]);
    expect(parsed.bridges[0]?.ip6).toBe('fd42:1234::10/64');
    expect(parsed.bridges[0]?.subnets).toEqual(['192.168.1.0/24', 'fd42:1234::/64']);
  });

  it('canonicalise le sous-réseau et joint les IPs agent', async () => {
    const topology = await computeTopologyV2(endpoint() as never);
    expect(topology.nodes[0]?.bridges[0]?.subnet).toBe('2001:db8::/64');
    expect(topology.switches[0]?.subnet).toBe('2001:db8::/64');
    expect(topology.switches[0]?.id).not.toContain(':');
    expect(topology.vms[0]?.agentIps?.net0).toEqual(['2001:db8::10/64']);
    expect(topology.vms[0]?.nets[0]?.ip).toBe('2001:db8::10/64');
  });

  it('expose une route additive avec les erreurs par endpoint', async () => {
    const app = Fastify();
    const ep = endpoint();
    registerNetworkV2(app, { endpoints: [ep as never], logger } as never);
    const response = await app.inject({ method: 'GET', url: '/api/network-topology/v2' });
    expect(response.statusCode).toBe(200);
    expect(response.json().topologies).toHaveLength(1);
    expect(response.json().errors).toEqual([]);
    await app.close();
  });
});
