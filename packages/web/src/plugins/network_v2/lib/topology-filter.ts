import { segmentKey, type NetworkTopology } from '@prox4u/shared';

/**
 * Filtre de vue. Les valeurs d'une même dimension sont combinées en OU ;
 * les dimensions (VLAN, pont, NIC, segment exact) sont combinées en ET.
 */
export interface TopologyFilter {
  vlans: Set<number>;
  bridges: Set<string>;
  nics: Set<string>;
  /** Segments exacts (`segmentKey`) — sélection de réseau ou résultat de recherche. */
  networks: Set<string>;
}

/** Convertit des lignes d'inventaire en segments exacts, sans perdre le couple pont/VLAN. */
export function topologyFilterFromRows(rows: ReadonlyArray<{ bridge: string; vlan: number | null }>): TopologyFilter {
  return {
    vlans: new Set<number>(),
    bridges: new Set<string>(),
    nics: new Set<string>(),
    networks: new Set(rows.map((row) => segmentKey(row.bridge, row.vlan))),
  };
}

/**
 * VMs visibles selon le filtre.
 * - `undefined` = aucun filtre, toutes les VMs sont visibles ;
 * - un filtre présent mais sans critère actif = aucune correspondance.
 */
export function computeVisibleVms(topology: NetworkTopology, filter?: TopologyFilter): Set<number> | undefined {
  if (!filter) return undefined;
  const active = filter.vlans.size > 0 || filter.bridges.size > 0 || filter.nics.size > 0 || filter.networks.size > 0;
  if (!active) return new Set<number>();
  const portsByBridge = new Map<string, string[]>();
  for (const n of topology.nodes) {
    // Les ports bond sont étendus à leurs NIC esclaves pour les filtres NIC.
    const bonds = n.bonds ?? [];
    for (const b of n.bridges) {
      const ports = [...b.ports];
      for (const bd of bonds) if (b.ports.includes(bd.name)) ports.push(...bd.slaves);
      portsByBridge.set(`${n.node}\u0000${b.name}`, ports);
    }
  }
  const set = new Set<number>();
  for (const v of topology.vms) {
    if (
      v.nets.some((net) => {
        const networkMatch = filter.networks.size === 0 || filter.networks.has(segmentKey(net.bridge, net.tag));
        const vlanMatch = filter.vlans.size === 0 || (net.tag !== null && filter.vlans.has(net.tag));
        const bridgeMatch = filter.bridges.size === 0 || filter.bridges.has(net.bridge);
        const ports = portsByBridge.get(`${v.node}\u0000${net.bridge}`) ?? [];
        const nicMatch = filter.nics.size === 0 || ports.some((p) => filter.nics.has(p));
        return networkMatch && vlanMatch && bridgeMatch && nicMatch;
      })
    ) {
      set.add(v.vmid);
    }
  }
  return set;
}
