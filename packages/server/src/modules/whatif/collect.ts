import type {
  AbsorptionNodeCapacity,
  NetworkTopology,
  PveStorage,
  PveVmResource,
  VmSummary,
  WhatIfHaRule,
  WhatIfStorage,
  WhatIfVm,
} from '@prox4u/shared';
import type { VmConfigInfo } from '@prox4u/shared';
import type { DataSource } from '../../core/data-source.js';
import type { CollectedData } from '../../core/collected-data.js';
import { AGENT_CONCURRENCY, mapLimit } from '../../core/prox4u-client.js';
import type { NscaStore } from '../centreonnsca/store.js';

/**
 * E5 — Collecteur What-if / SPOF (GitHub #52). Assembled per-endpoint, cached
 * for 5 minutes: mappings of VMs (disks from snapshots, bridges from config),
 * datastore types (getStorage), HA rules (/cluster/ha/resources), new
 * replications (poller cache audit) and active alarm thresholds (NscaStore).
 *
 * 100% READ-ONLY on the PVE side (decision 2026-12-10).
 *
 * W8 (plan 10) : lectures des configs VM bornées par `mapLimit`
 * (AGENT_CONCURRENCY — 1000 VMs ≠ 1000 appels simultanés, D7) ; le cache
 * client 1 h de `getVmConfig` évite les relectures ; `collectedAt` tracé pour
 * l'affichage (« date de collecte ») ; pool PVE joint aux VM (`poolWeights`).
 */

export interface WhatIfTopology {
  vms: WhatIfVm[];
  storages: WhatIfStorage[];
  haSids: string[];
  /** W5 (plan 29) — règles HA détaillées (état + groupe + nœuds du groupe). */
  haRules: WhatIfHaRule[];
  replicatedVmids: number[];
  /**
   * WIF-E1 (plan 45) — nœuds du cluster (capacités CPU/RAM) pour le verdict
   * PRA de la panne de nœud ; `[]` si le snapshot est indisponible.
   */
  nodes: AbsorptionNodeCapacity[];
  /**
   * WIF-E1 (plan 45) — allocations PAR VM (nœud + cœurs + RAM max) = demande
   * pour `nodeFailureAbsorption`. Vision prudente héritée du PRA ; les
   * templates ne sont PAS distingués dans `VmSummary` → demande légèrement
   * SURestimée (verdict conservatif, documenté).
   */
  vmAllocs: Array<{ node: string; cpu: number; ramBytes: number }>;
  /**
   * WIF-E3 (plan 45) — topologie réseau PHYSIQUE (jointure `computeTopology`,
   * cache 5 min ici + caches PVE chauds) ; null si la collecte réseau a échoué
   * (scénario `physical_network` alors sans outcomes — dégradation propre).
   */
  physical: NetworkTopology | null;
  /**
   * Lowest threshold of ACTIVE alarm rules (CPU/RAM) — used as "alert
   * threshold" context for the simulation (null if no rule).
   */
  thresholds: { cpuPct: number | null; ramPct: number | null };
  /** W8.4 (plan 10) — instant de cette collecte (stable en cache — affiché par la page). */
  collectedAt: number;
}

const CACHE_TTL_MS = 5 * 60_000;
const cache = new Map<string, { at: number; value: WhatIfTopology }>();

/** Metrics of interest for active thresholds. */
const CPU_METRICS = new Set(['cpu_pct', 'node_cpu_pct']);
const RAM_METRICS = new Set(['ram_pct', 'node_ram_pct']);

/** HA resource PVE (`/cluster/ha/resources`) — lenient parsing (sid only). */
export function parseHaSids(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const sids: string[] = [];
  for (const entry of raw) {
    if (entry != null && typeof entry === 'object' && typeof (entry as { sid?: unknown }).sid === 'string') {
      sids.push((entry as { sid: string }).sid);
    }
  }
  return sids;
}

/**
 * W5.1 (plan 29) — règles HA DÉTAILLÉES (`/cluster/ha/resources`) : sid +
 * `state` (`disabled`/`ignored` = PAS de HA) + `group` + `max_relocate` /
 * `max_restart` (lus pour les futures règles d'affinité PVE 9 — placement des
 * champs « à confirmer au labo », absents = inconnus). Parsing LARGE.
 */
export function parseHaResources(raw: unknown): WhatIfHaRule[] {
  if (!Array.isArray(raw)) return [];
  const rules: WhatIfHaRule[] = [];
  for (const entry of raw) {
    if (entry == null || typeof entry !== 'object') continue;
    const e = entry as { sid?: unknown; state?: unknown; group?: unknown; max_relocate?: unknown; max_restart?: unknown };
    if (typeof e.sid !== 'string') continue;
    rules.push({
      sid: e.sid,
      ...(typeof e.state === 'string' ? { state: e.state } : {}),
      ...(typeof e.group === 'string' ? { group: e.group } : {}),
      ...(typeof e.max_relocate === 'number' ? { maxRelocate: e.max_relocate } : {}),
      ...(typeof e.max_restart === 'number' ? { maxRestart: e.max_restart } : {}),
    });
  }
  return rules;
}

/**
 * W5.4 (plan 29) — groupes HA PVE (`/cluster/ha/groups`) → id de groupe →
 * nœuds. Parsing LARGE : `nodes` = 'all' (ou absent) → null (pas de
 * restriction) ; 'pve1,pve2' → ['pve1','pve2']. Orthographes de la clé
 * (`group`/`group_id`/`id`) tolérées — PVE 9 à confirmer au labo.
 */
export function parseHaGroups(raw: unknown): Map<string, string[] | null> {
  const map = new Map<string, string[] | null>();
  if (!Array.isArray(raw)) return map;
  for (const entry of raw) {
    if (entry == null || typeof entry !== 'object') continue;
    const e = entry as { group?: unknown; group_id?: unknown; id?: unknown; nodes?: unknown };
    const id =
      typeof e.group === 'string' ? e.group :
      typeof e.group_id === 'string' ? e.group_id :
      typeof e.id === 'string' ? e.id : null;
    if (id == null) continue;
    let nodes: string[] | null = null;
    if (typeof e.nodes === 'string' && e.nodes !== '' && e.nodes.toLowerCase() !== 'all') {
      const list = e.nodes.split(',').map((s) => s.trim()).filter((s) => s !== '');
      if (list.length > 0) nodes = list;
    }
    map.set(id, nodes);
  }
  return map;
}

/** Lowest threshold of active rules per metric family (null if no rule). */
export function activeThresholds(rules: Array<{ metric: string; threshold: number; active: boolean }>): {
  cpuPct: number | null;
  ramPct: number | null;
} {
  let cpu: number | null = null;
  let ram: number | null = null;
  for (const r of rules) {
    if (!r.active) continue;
    if (CPU_METRICS.has(r.metric) && (cpu == null || r.threshold < cpu)) cpu = r.threshold;
    if (RAM_METRICS.has(r.metric) && (ram == null || r.threshold < ram)) ram = r.threshold;
  }
  return { cpuPct: cpu, ramPct: ram };
}

/**
 * Assembles the WhatIf topology for an endpoint. `force` bypasses the cache
 * (tests). A failed sub-call does NOT block: HA absent → [], replication
 * absent → [], config VM absent → VM without bridge (network scenario
 * conservative: VM not affected).
 */
export async function buildWhatIfTopology(args: {
  endpointId: string;
  source: DataSource;
  collected: CollectedData;
  nsca?: NscaStore;
  vms: VmSummary[];
  /** WIF-E1 (plan 45) — nœuds du cluster (capacités) pour le verdict PRA. */
  nodes?: AbsorptionNodeCapacity[];
  /** WIF-E3 (plan 45) — topologie réseau physique (scénario physical_network). */
  physical?: NetworkTopology | null;
  force?: boolean;
}): Promise<WhatIfTopology> {
  const { endpointId, source, collected, nsca, vms, nodes, physical, force } = args;
  if (!force) {
    const cached = cache.get(endpointId);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.value;
  }

  const [storagesRaw, haRaw, haGroupsRaw, replications] = await Promise.all([
    source.getStorage().catch(() => [] as PveStorage[]),
    source.getPveJson('/cluster/ha/resources').catch(() => null),
    source.getPveJson('/cluster/ha/groups').catch(() => null),
    collected.getEndpointReplications(endpointId).catch(() => []),
  ]);

  const storages: WhatIfStorage[] = storagesRaw.map((s) => ({
    storage: s.storage,
    type: s.type,
    shared: s.shared ?? null,
    // W3 (plan 29) — nœuds qui portent le datastore (élément partagé limité à eux).
    nodes: s.nodes,
  }));

  // W5 (plan 29) — règles HA détaillées ⊕ nœuds de leur groupe.
  const haGroups = parseHaGroups(haGroupsRaw);
  const haRules: WhatIfHaRule[] = parseHaResources(haRaw).map((r) => ({
    ...r,
    ...(r.group != null ? { groupNodes: haGroups.get(r.group) ?? null } : {}),
  }));

  // Parsed config per VM (disks, bridges, tags, pool) — on failure → VM without
  // mapping (conservative: not affected by the storage/network scenario).
  // W8.2 (plan 10, D7) : concurrence bornée à AGENT_CONCURRENCY (le cache client
  // 1 h de getVmConfig évite les relectures entre deux collectes).
  const cfgByVmid = new Map<number, VmConfigInfo | null>();
  await mapLimit(vms, AGENT_CONCURRENCY, async (v) => {
    try {
      cfgByVmid.set(v.vmid, await source.getVmConfig(v.node, v.vmid, v.type));
    } catch {
      cfgByVmid.set(v.vmid, null);
    }
  });

  const whatIfVms: WhatIfVm[] = vms.map((v) => {
    const cfg = cfgByVmid.get(v.vmid) ?? null;
    return {
      vmid: v.vmid,
      name: v.name,
      node: v.node,
      tags: cfg?.tags,
      autostart: v.autostart ?? cfg?.autostart,
      diskStorages: [...new Set((cfg?.disks ?? []).map((d) => d.storage))],
      nets: (cfg?.nets ?? []).map((n) => ({ bridge: n.bridge, tag: n.tag })),
      // W8.1 (plan 10) — pool PVE (config `pool`) → poolWeights de la criticité.
      pool: cfg?.pool ?? null,
      // W6 (plan 29) — config ILLISIBLE → mapping inconnu : le moteur émettra
      // `unknown` (config-unreadable) pour toute panne qui pourrait la concerner.
      mappingUnknown: cfg == null,
    };
  });

  // New replications = last result ok (fresh cache poller 5 min).
  const replicatedVmids = replications.filter((r) => r.lastResult === 'ok').map((r) => r.vmid);

  const value: WhatIfTopology = {
    vms: whatIfVms,
    storages,
    haSids: parseHaSids(haRaw),
    haRules,
    replicatedVmids,
    // WIF-E1 (plan 45) — capacités des nœuds + allocations par VM (verdict PRA
    // de la panne de nœud). Templates non distingués dans VmSummary → demande
    // conservativement surestimée (documenté dans WhatIfTopology).
    nodes: nodes ?? [],
    vmAllocs: vms.map((v) => ({ node: v.node, cpu: v.cpuAllocCores ?? 0, ramBytes: v.maxmemBytes ?? 0 })),
    // WIF-E3 (plan 45) — topologie physique jointe par la route (cache 5 min).
    physical: physical ?? null,
    thresholds: activeThresholds(nsca?.listRules() ?? []),
    collectedAt: Date.now(),
  };
  cache.set(endpointId, { at: Date.now(), value });
  return value;
}

/** Cache reset (tests). */
export function resetWhatIfTopologyCache(): void {
  cache.clear();
}

/** Type re-export for tests (shape of PveVmResource used by the poller). */
export type { PveVmResource };