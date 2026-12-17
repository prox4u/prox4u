import type {
  PveStorage,
  PveVmResource,
  VmSummary,
  WhatIfStorage,
  WhatIfVm,
} from '@prox4u/shared';
import type { VmConfigInfo } from '@prox4u/shared';
import type { DataSource } from '../../core/data-source.js';
import type { CollectedData } from '../../core/collected-data.js';
import type { NscaStore } from '../centreonnsca/store.js';

/**
 * E5 — Collecteur What-if / SPOF (GitHub #52). Assembled per-endpoint, cached
 * for 5 minutes: mappings of VMs (disks from snapshots, bridges from config),
 * datastore types (getStorage), HA rules (/cluster/ha/resources), new
 * replications (poller cache audit) and active alarm thresholds (NscaStore).
 *
 * 100% READ-ONLY on the PVE side (decision 2026-12-10).
 */

export interface WhatIfTopology {
  vms: WhatIfVm[];
  storages: WhatIfStorage[];
  haSids: string[];
  replicatedVmids: number[];
  /**
   * Lowest threshold of ACTIVE alarm rules (CPU/RAM) — used as "alert
   * threshold" context for the simulation (null if no rule).
   */
  thresholds: { cpuPct: number | null; ramPct: number | null };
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
  force?: boolean;
}): Promise<WhatIfTopology> {
  const { endpointId, source, collected, nsca, vms, force } = args;
  if (!force) {
    const cached = cache.get(endpointId);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.value;
  }

  const [storagesRaw, haRaw, replications] = await Promise.all([
    source.getStorage().catch(() => [] as PveStorage[]),
    source.getPveJson('/cluster/ha/resources').catch(() => null),
    collected.getEndpointReplications(endpointId).catch(() => []),
  ]);

  const storages: WhatIfStorage[] = storagesRaw.map((s) => ({
    storage: s.storage,
    type: s.type,
    shared: s.shared ?? null,
  }));

  // Parsed config per VM (disks, bridges, tags) — on failure → VM without
  // mapping (conservative: not affected by the storage/network scenario).
  const cfgByVmid = new Map<number, VmConfigInfo | null>();
  await Promise.all(
    vms.map(async (v) => {
      try {
        cfgByVmid.set(v.vmid, await source.getVmConfig(v.node, v.vmid, v.type));
      } catch {
        cfgByVmid.set(v.vmid, null);
      }
    }),
  );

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
    };
  });

  // New replications = last result ok (fresh cache poller 5 min).
  const replicatedVmids = replications.filter((r) => r.lastResult === 'ok').map((r) => r.vmid);

  const value: WhatIfTopology = {
    vms: whatIfVms,
    storages,
    haSids: parseHaSids(haRaw),
    replicatedVmids,
    thresholds: activeThresholds(nsca?.listRules() ?? []),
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