import type { PveNodeStatus, PveVmResource } from './types.js';
import { THRESHOLDS } from './types.js';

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

/** Capacité minimale lue par `nodeFailureAbsorption` (subset structurel de PveNodeStatus). */
export interface AbsorptionNodeCapacity {
  node: string;
  cpus: number | null;
  memTotal: number | null;
}

/** Verdict d'absorption d'une panne de NŒUD (WIF-E1, plan 45). */
export interface NodeAbsorptionResult {
  /** `na` = mono-nœud (nulle part où basculer) ; sinon verdict vs seuils PRA. */
  verdict: 'absorbed' | 'partial' | 'no' | 'na';
  /**
   * max(ratio CPU, ratio RAM) × 100 — `null` si mono-nœud ; sentinel 999 si
   * absorption impossible (Infinity non sérialisable — pattern computePra).
   */
  absorptionPct: number | null;
  /** Demande du nœud en panne (Σ allocations de ses VMs). */
  demand: { cpu: number; ramBytes: number };
  /** Capacité libre des AUTRES nœuds (plancher 0 par nœud — sémantique D3). */
  freeElsewhere: { cpu: number; ramBytes: number };
}

/**
 * WIF-E1 (plan 45) — le PRA absorbe-t-il la panne d'UN NŒUD ? Réutilise la
 * sémantique D3 du moteur de placement (`freeCapacityElsewhere` : plancher 0
 * par nœud, ratios CPU/RAM) et les MÊMES seuils que `computePra`
 * (`THRESHOLDS.praWarn/praCrit`, pilotés par health.json) :
 * - mono-nœud → `na` (nulle part où basculer) ;
 * - absorptionPct ≤ praWarn → `absorbed` ; ≤ praCrit → `partial` ; > praCrit → `no`.
 *
 * La demande = Σ allocations des VMs du nœud en panne (vision prudente héritée
 * du PRA : running + stopped, RAM = maxmem). Le disque est EXCLU (la bascule
 * ne dépend que de CPU/RAM — stockage partagé).
 */
export function nodeFailureAbsorption(input: {
  nodes: AbsorptionNodeCapacity[];
  failedNode: string;
  /** Allocations PAR VM (node + cœurs alloués + RAM max) — agrégées ici. */
  allocs: Array<{ node: string; cpu: number; ramBytes: number }>;
  thresholds?: { praWarn: number; praCrit: number };
}): NodeAbsorptionResult {
  const praWarn = input.thresholds?.praWarn ?? THRESHOLDS.praWarn;
  const praCrit = input.thresholds?.praCrit ?? THRESHOLDS.praCrit;

  const alloc = new Map<string, NodeAllocation>();
  for (const a of input.allocs) {
    const cur = alloc.get(a.node) ?? { cpu: 0, ramBytes: 0 };
    cur.cpu += a.cpu;
    cur.ramBytes += a.ramBytes;
    alloc.set(a.node, cur);
  }
  const demand = alloc.get(input.failedNode) ?? { cpu: 0, ramBytes: 0 };

  // Capacité libre des autres nœuds — MÊME calcul que `freeCapacityElsewhere`
  // (plancher 0 par nœud, nœud en panne exclu) ; le subset structurel
  // `AbsorptionNodeCapacity` est adapté à la signature du moteur D3.
  const free = freeCapacityElsewhere(
    input.nodes.map((n) => ({ node: n.node, online: true, cpu: null, cpus: n.cpus, memTotal: n.memTotal, memUsed: null, swapTotal: null, swapUsed: null, loadavg: null, uptime: null, rootfsTotal: null, rootfsUsed: null, netin: null, netout: null }) as PveNodeStatus),
    alloc,
    new Set([input.failedNode]),
  );

  if (input.nodes.length <= 1) {
    return { verdict: 'na', absorptionPct: null, demand, freeElsewhere: free };
  }
  const cpuRatio = free.cpu > 0 ? demand.cpu / free.cpu : demand.cpu > 0 ? Number.POSITIVE_INFINITY : 0;
  const ramRatio = free.ramBytes > 0 ? demand.ramBytes / free.ramBytes : demand.ramBytes > 0 ? Number.POSITIVE_INFINITY : 0;
  const pct = Math.max(cpuRatio, ramRatio) * 100;
  const verdict = pct > praCrit ? 'no' : pct >= praWarn ? 'partial' : 'absorbed';
  return {
    verdict,
    absorptionPct: Number.isFinite(pct) ? Math.round(pct * 10) / 10 : 999,
    demand,
    freeElsewhere: free,
  };
}