import {
  buildNetworkInventory,
  type NetworkRow,
  type NetworkRowAll,
  type NetworkVmRef,
} from './network-inventory.js';
import { internalNetworkSegments, segmentKey, type NetworkTopology } from './network.js';
import { subnetOfV2 } from './network-ip.js';

type SubnetInterface = {
  ip: string | null;
  subnet: string | null;
  subnets?: string[];
};

function canonicalSubnets(item: SubnetInterface): string[] {
  const values = item.subnets && item.subnets.length > 0 ? [...item.subnets] : [item.subnet];
  const fromIp = subnetOfV2(item.ip);
  if (fromIp) values.push(fromIp);
  return [...new Set(values.filter((subnet): subnet is string => subnet !== null))];
}

function agentIpsIndex(topology: NetworkTopology): Map<string, string[]> {
  const index = new Map<string, string[]>();
  for (const vm of topology.vms) {
    for (const [iface, ips] of Object.entries(vm.agentIps ?? {})) {
      index.set(`${vm.vmid}\u0000${vm.node}\u0000${iface}`, ips);
    }
  }
  return index;
}

function subnetsForInterface(topology: NetworkTopology, interfaceName: string): string[] {
  const interfaces = [
    ...topology.nodes.flatMap((node) => node.bridges),
    ...topology.nodes.flatMap((node) => node.nics),
  ];
  return [
    ...new Set(
      interfaces
        .filter((item) => item.name === interfaceName)
        .flatMap((item) => canonicalSubnets(item)),
    ),
  ];
}

function allIps(ref: NetworkVmRef, agentIps: Map<string, string[]>): string[] | undefined {
  const live = agentIps.get(`${ref.vmid}\u0000${ref.node}\u0000${ref.iface}`) ?? [];
  const ips = ref.ip ? [ref.ip, ...live.filter((ip) => ip !== ref.ip)] : [...live];
  return ips.length > 0 ? ips : undefined;
}

type MissingCandidate = {
  name: string;
  node: string;
  kind: 'bridge' | 'nic';
  subnets: string[];
};

/** Ajoute les interfaces avec IP connue mais sans ligne legacy (donc sans VM rattachée). */
function buildMissingRows(topology: NetworkTopology, existingRows: NetworkRow[]): NetworkRow[] {
  const existingKeys = new Set(existingRows.map((row) => row.key));
  const internal = internalNetworkSegments(topology);
  const portNames = new Set(topology.nodes.flatMap((node) => node.bridges.flatMap((bridge) => bridge.ports)));
  const bondSlaves = new Set(topology.nodes.flatMap((node) => (node.bonds ?? []).flatMap((bond) => bond.slaves)));
  const candidates: MissingCandidate[] = [];

  for (const node of topology.nodes) {
    for (const bridge of node.bridges) {
      const subnets = canonicalSubnets(bridge);
      if (subnets.length > 0) {
        candidates.push({ name: bridge.name, node: node.node, kind: 'bridge', subnets });
      }
    }
    for (const nic of node.nics) {
      // Une NIC attachée à un pont/bond est déjà représentée par ce dernier.
      if (portNames.has(nic.name) || bondSlaves.has(nic.name)) continue;
      const subnets = canonicalSubnets(nic);
      if (subnets.length > 0) {
        candidates.push({ name: nic.name, node: node.node, kind: 'nic', subnets });
      }
    }
  }

  const rows = new Map<string, NetworkRow>();
  for (const candidate of candidates) {
    const key = segmentKey(candidate.name, null);
    if (existingKeys.has(key)) continue;
    let row = rows.get(key);
    if (!row) {
      row = {
        key,
        bridge: candidate.name,
        vlan: null,
        kind: candidate.kind === 'bridge' && internal.has(key) ? 'management' : 'external',
        subnets: [],
        nodes: [],
        vmNodes: [],
        onAllNodes: false,
        vms: [],
        trafficIn: 0,
        trafficOut: 0,
        running: 0,
        stopped: 0,
        severity: 'na',
        impactedCount: 0,
        degradedCount: 0,
      };
      rows.set(key, row);
    }
    row.subnets = [...new Set([...row.subnets, ...candidate.subnets])];
    row.nodes = [...new Set([...row.nodes, candidate.node])];
  }

  for (const row of rows.values()) {
    row.nodes.sort();
    const states = row.nodes
      .map((name) => topology.nodes.find((node) => node.node === name)?.online)
      .filter((online): online is boolean => online !== undefined);
    const anyOnline = states.some(Boolean);
    const anyDown = states.some((online) => !online);
    row.severity = states.length === 0 ? 'na' : !anyOnline && anyDown ? 'crit' : anyDown ? 'warn' : 'ok';
  }
  return [...rows.values()];
}

/**
 * Inventaire v2 : réutilise le builder legacy, ajoute les IPs connues et les
 * interfaces avec IP connue mais sans VM, sans modifier les lignes de network v1.
 */
export function buildNetworkInventoryV2(topology: NetworkTopology): NetworkRow[] {
  const agentIps = agentIpsIndex(topology);
  const rows = buildNetworkInventory(topology).map((row) => ({
    ...row,
    subnets: subnetsForInterface(topology, row.bridge),
    vms: row.vms.map((ref) => ({ ...ref, ips: allIps(ref, agentIps) })),
  }));
  const missing = buildMissingRows(topology, rows);
  return [...rows, ...missing].sort((a, b) => a.bridge.localeCompare(b.bridge) || (a.vlan ?? -1) - (b.vlan ?? -1));
}

/** Variante multi-endpoints de buildNetworkInventoryV2. */
export function buildNetworkInventoryAllV2(
  topologies: NetworkTopology[],
  endpointNames: Record<string, string>,
): NetworkRowAll[] {
  return topologies.flatMap((topology) =>
    buildNetworkInventoryV2(topology).map((row) => ({
      ...row,
      endpointId: topology.endpointId,
      endpointName: endpointNames[topology.endpointId] ?? topology.endpointId,
    })),
  );
}
