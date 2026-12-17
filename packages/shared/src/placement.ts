import type { PveNodeStatus, PveVmResource } from './types.js';

/**
 * Moteur de placement / capacité N-1 (règle **D3**, `01-chevauchements-transverses.md`) :
 * extraction des deux briques pures de `computePra` — réutilisées par le PRA
 * multi-bâtiment et, à mesure que les pistes migrent, par What-if C1/E1, la
 * carte cluster-n1 et tout calcul de placement N-1.
 *
 * NOM : `placement.ts` et non `capacity.ts` — ce nom est déjà pris par le
 * forecast/régression (`capacity.ts`, GitHub #43). Écart documenté au plan
 * `01c-socle-s3-detail.md`.
 *
 * Vision PRUDENTE (héritée du PRA) : toutes les VM comptent (running +
 * stopped), la RAM est l'allocation MAXIMALE (`maxmem`), le disque est exclu
 * (stockage partagé Ceph/NFS — la bascule ne dépend que de CPU/RAM).
 */

/** Ressources allouées (vision prudente) sur un nœud. */
export interface NodeAllocation {
  /** Cœurs alloués (Σ `cpuAlloc`, joint par le server depuis la config). */
  cpu: number;
  /** RAM allouée en octets (Σ `maxmem` — allocation maximale, pas l'usage). */
  ramBytes: number;
}

/**
 * Allocation par nœud : Σ cpuAlloc + Σ maxmem de TOUTES les VM hébergées
 * (running + stopped — vision prudente : une VM arrêtée peut redémarrer
 * ailleurs). Nœuds sans VM absents de la carte.
 */
export function nodeAllocations(vms: PveVmResource[]): Map<string, NodeAllocation> {
  const out = new Map<string, NodeAllocation>();
  for (const vm of vms) {
    const cur = out.get(vm.node) ?? { cpu: 0, ramBytes: 0 };
    cur.cpu += vm.cpuAlloc ?? 0;
    cur.ramBytes += vm.maxmem ?? 0;
    out.set(vm.node, cur);
  }
  return out;
}

/** Capacité libre CPU/RAM (plancher 0 par nœud — pas de crédit négatif). */
export interface FreeCapacity {
  cpu: number;
  ramBytes: number;
}

/**
 * Capacité LIBRE des nœuds SAUF ceux exclus (`excludedNodeIds` = nœuds du site
 * incident, par exemple) : Σ max(0, capacité − alloué) par nœud restant.
 * Un nœud sans VM alloue 0 (capacité pleine) ; une surallocation existante
 * ne génère PAS de capacité négative (plancher 0).
 */
export function freeCapacityElsewhere(
  nodes: PveNodeStatus[],
  allocations: Map<string, NodeAllocation>,
  excludedNodeIds: ReadonlySet<string>,
): FreeCapacity {
  let cpu = 0;
  let ramBytes = 0;
  for (const n of nodes) {
    if (excludedNodeIds.has(n.node)) continue;
    const alloc = allocations.get(n.node);
    cpu += Math.max(0, (n.cpus ?? 0) - (alloc?.cpu ?? 0));
    ramBytes += Math.max(0, (n.memTotal ?? 0) - (alloc?.ramBytes ?? 0));
  }
  return { cpu, ramBytes };
}