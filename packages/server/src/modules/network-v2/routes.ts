import type { FastifyInstance } from 'fastify';
import {
  buildTopologyV2,
  isIgnoredGuestIpV2,
  matchAgentNetsByMac,
  primaryAgentIp,
  subnetOfV2,
  type NetworkTopology,
  type ParsedVmNet,
  type PveVmResource,
  type TopologyVm,
  type VmAgentNetIf,
} from '@prox4u/shared';
import type { AppContext, EndpointRuntime } from '../../core/poller.js';
import type { PveLimiter } from '../../core/pve-limiter.js';

const CACHE_TTL_MS = 5 * 60 * 1000;

interface CacheEntry {
  at: number;
  value: NetworkTopology;
}

export interface NetworkTopologyV2Error {
  endpointId: string;
  error: string;
  cached: boolean;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function withV2Subnet<T extends { ip: string | null; ip6?: string | null; subnet: string | null; subnets?: string[] }>(item: T): T {
  const subnet = subnetOfV2(item.ip) ?? item.subnet;
  const subnets = item.subnets ?? (subnet ? [subnet] : undefined);
  const ip6 = item.ip6 ?? (item.ip?.includes(':') ? item.ip : undefined);
  return { ...item, subnet, ...(ip6 ? { ip6 } : {}), ...(subnets ? { subnets } : {}) };
}

function enrichVmAgentIpsV2(
  nets: ParsedVmNet[],
  live: VmAgentNetIf[],
): { nets: ParsedVmNet[]; agentIps?: Record<string, string[]> } {
  const usableLive = live.map((iface) => ({
    ...iface,
    ips: iface.ips.filter((ip) => !isIgnoredGuestIpV2(ip)),
  }));
  const joined = matchAgentNetsByMac(nets, usableLive);
  if (joined.size === 0) return { nets };
  const agentIps = Object.fromEntries(joined);
  return {
    nets: nets.map((net) => {
      const ips = agentIps[net.iface];
      return !net.ip && ips?.length ? { ...net, ip: primaryAgentIp(ips) ?? null } : net;
    }),
    agentIps,
  };
}

/** Collecte v2 : seules les fonctions additives IPv6 sont utilisées. */
export async function computeTopologyV2(ep: EndpointRuntime, limiter?: PveLimiter): Promise<NetworkTopology> {
  const run = <T>(fn: () => Promise<T>): Promise<T> => (limiter ? limiter.run(ep.id, fn) : fn());
  const [nodeNets, resources] = await Promise.all([
    run(() => ep.source.getNetwork()),
    run(() => ep.source.getResources()),
  ]);

  const nodes = nodeNets.map((node) => ({
    ...node,
    nics: node.nics.map(withV2Subnet),
    bridges: node.bridges.map(withV2Subnet),
  }));

  const loadVm = async (resource: PveVmResource): Promise<TopologyVm> => {
    let configError: string | undefined;
    let nets: ParsedVmNet[] = [];
    try {
      const config = await ep.source.getVmConfig(resource.node, resource.vmid, resource.type);
      if (config == null) configError = 'configuration VM indisponible';
      else nets = config.nets ?? [];
    } catch (err) {
      configError = `configuration VM indisponible : ${errorMessage(err)}`;
    }

    let enriched: { nets: ParsedVmNet[]; agentIps?: Record<string, string[]> } = { nets };
    // Si la config est illisible, ne pas inventer de jointure agent sur des nets vides.
    if (resource.status === 'running' && configError == null) {
      try {
        // IPs live par interface (guest agent QEMU / netns LXC PVE ≥ 9 — cache 60 s).
        const live =
          resource.type === 'qemu'
            ? await ep.source.getVmAgentNets(resource.node, resource.vmid)
            : await ep.source.getLxcInterfaces(resource.node, resource.vmid);
        enriched = enrichVmAgentIpsV2(nets, live);
      } catch (err) {
        // La config reste exploitable, mais les IPs live sont explicitement inconnues.
        configError = `IPs live indisponibles : ${errorMessage(err)}`;
      }
    }

    return {
      vmid: resource.vmid,
      name: resource.name,
      type: resource.type,
      status: resource.status,
      node: resource.node,
      nets: enriched.nets,
      agentIps: enriched.agentIps,
      netInBps: resource.netin,
      netOutBps: resource.netout,
      ...(configError ? { configError } : {}),
    };
  };

  const workloads = resources.filter((resource) => !resource.template);
  let vms: TopologyVm[];
  if (limiter) {
    vms = await limiter.map(ep.id, workloads, loadVm);
  } else {
    vms = [];
    for (const resource of workloads) vms.push(await loadVm(resource));
  }

  return buildTopologyV2({ endpointId: ep.id, nodes, vms });
}

/** Route additive : `/api/network-topology` legacy reste inchangée. */
export function registerNetworkV2(app: FastifyInstance, ctx: AppContext): void {
  const cache = new Map<string, CacheEntry>();
  app.get('/api/network-topology/v2', async () => {
    const topologies: NetworkTopology[] = [];
    const errors: NetworkTopologyV2Error[] = [];
    for (const ep of ctx.endpoints) {
      const cached = cache.get(ep.id);
      if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
        topologies.push(cached.value);
        continue;
      }
      try {
        const value = await computeTopologyV2(ep, ctx.pveLimiter);
        cache.set(ep.id, { at: Date.now(), value });
        topologies.push(value);
      } catch (err) {
        const message = errorMessage(err);
        if (cached) topologies.push(cached.value);
        errors.push({ endpointId: ep.id, error: message, cached: cached != null });
        ctx.logger.warn(`network-v2: endpoint ${ep.id} indisponible : ${message}`);
      }
    }
    return { topologies, errors };
  });
}
