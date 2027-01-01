import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { computeTopologyV2, registerNetworkV2 } from './routes.js';
import { parseNodeNetwork } from '../../core/prox4u-client.js';
import { PveLimiter } from '../../core/pve-limiter.js';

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

const vmResource = (vmid: number, status: 'running' | 'stopped' = 'stopped') => ({
  vmid,
  name: `vm-${vmid}`,
  type: 'qemu' as const,
  status,
  node: 'pve1',
  template: false,
  netin: 0,
  netout: 0,
});

function withSource(overrides: Record<string, unknown>) {
  return { id: 'ep-test', source: { ...endpoint().source, ...overrides } };
}

describe('network_v2 — erreurs VM et concurrence bornée', () => {
  it('marque une configuration illisible sans faire échouer les autres VM', async () => {
    const ep = withSource({
      getResources: async () => [vmResource(100), vmResource(101)],
      getVmConfig: async (_node: string, vmid: number) =>
        vmid === 100 ? null : { nets: [{ iface: 'net0', bridge: 'vmbr0', ip: null, mac: 'AA:BB:CC:DD:EE:FF', tag: null }] },
    });
    const topology = await computeTopologyV2(ep as never, new PveLimiter(2));
    expect(topology.vms.find((vm) => vm.vmid === 100)?.configError).toBe('configuration VM indisponible');
    expect(topology.vms.find((vm) => vm.vmid === 101)?.configError).toBeUndefined();
    expect(topology.vms.find((vm) => vm.vmid === 101)?.nets).toHaveLength(1);
  });

  it('conserve la configuration et marque les IPs live indisponibles', async () => {
    const ep = withSource({
      getResources: async () => [vmResource(100, 'running')],
      getVmConfig: async () => ({ nets: [{ iface: 'net0', bridge: 'vmbr0', ip: null, mac: 'AA:BB:CC:DD:EE:FF', tag: null }] }),
      getVmAgentNets: async () => {
        throw new Error('agent down');
      },
    });
    const topology = await computeTopologyV2(ep as never, new PveLimiter(1));
    expect(topology.vms[0]?.nets).toHaveLength(1);
    expect(topology.vms[0]?.configError).toContain('agent down');
  });

  it('utilise PveLimiter.map pour borner les lectures de configuration', async () => {
    let active = 0;
    let maxActive = 0;
    let releaseAll = false;
    const waiters: Array<() => void> = [];
    const ep = withSource({
      getResources: async () => [vmResource(100), vmResource(101), vmResource(102), vmResource(103)],
      getVmConfig: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        if (!releaseAll) await new Promise<void>((resolve) => waiters.push(resolve));
        active -= 1;
        return { nets: [] };
      },
    });
    const pending = computeTopologyV2(ep as never, new PveLimiter(2));
    await vi.waitFor(() => expect(waiters.length).toBeGreaterThanOrEqual(2));
    releaseAll = true;
    for (const release of waiters.splice(0)) release();
    await pending;
    expect(maxActive).toBe(2);
  });
});
