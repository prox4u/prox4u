import { buildTopology, type NetworkTopology, type TopologySwitch } from './network.js';
import { networkSwitchIdV2 } from './network-ip.js';

type TopologyInput = Parameters<typeof buildTopology>[0];

function legacySwitchId(bridgeName: string, subnet: string | null): string {
  return `sw-${bridgeName}${subnet ? `-${subnet.replace(/[/.]/g, '-')}` : ''}`;
}

/**
 * Construction v2 : comme buildTopology, mais un switch est créé pour chaque
 * sous-réseau canonique d'un pont. Un pont dual-stack produit donc deux switches.
 */
export function buildTopologyV2(input: TopologyInput): NetworkTopology {
  const base = buildTopology(input);
  const groups = new Map<string, { bridgeName: string; subnet: string | null; hasNic: boolean }>();

  for (const node of input.nodes) {
    for (const bridge of node.bridges) {
      const candidates = bridge.subnets && bridge.subnets.length > 0 ? bridge.subnets : [bridge.subnet];
      for (const subnet of new Set(candidates)) {
        const key = `${bridge.name}\u0000${subnet ?? ''}`;
        const group = groups.get(key);
        if (group) group.hasNic ||= bridge.ports.length > 0;
        else groups.set(key, { bridgeName: bridge.name, subnet, hasNic: bridge.ports.length > 0 });
      }
    }
  }

  const switches: TopologySwitch[] = [...groups.values()]
    .filter((group) => group.hasNic)
    .map((group) => {
      const legacyId = legacySwitchId(group.bridgeName, group.subnet);
      return {
        id: networkSwitchIdV2(group.bridgeName, group.subnet, legacyId),
        name: group.subnet ? `${group.bridgeName} · ${group.subnet}` : group.bridgeName,
        inferred: true,
        subnet: group.subnet,
        bridgeName: group.bridgeName,
      };
    });

  return { ...base, switches };
}
