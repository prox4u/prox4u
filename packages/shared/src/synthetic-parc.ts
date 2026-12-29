/**
 * 63 lot 3a (plan 63 — banc de mesure) — parc SYNTHÉTIQUE déterministe pour
 * mesurer les modèles purs de la vue d'ensemble à l'échelle (100+ nœuds), là
 * où le labo (3 nœuds) ne permet pas de mesurer. PUR : générateur à LCG à
 * graine fixe — même graine → même parc (reproductible, testable).
 *
 * Rien n'est inventé pour l'UI : ce module n'est consommé que par le banc
 * (`scripts/bench-vue-ensemble.mjs`) et ses tests — jamais par le runtime.
 */

import type { AuditScore } from './audit.js';
import type {
  EndpointSnapshot,
  KpiSummary,
  NodeHealth,
  VmSummary,
} from './types.js';

/** LCG déterministe (numerical recipes) — même graine → même suite. */
export function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x1_0000_0000;
  };
}

export interface SyntheticParcOptions {
  /** nombre de clusters (endpoints) */
  clusters: number;
  /** nœuds par cluster */
  nodesPerCluster: number;
  /** VMs par nœud */
  vmsPerNode: number;
  /** graine du générateur (défaut 42) */
  seed?: number;
}

const GIB = 1024 ** 3;

/**
 * Parc synthétique : `clusters × nodesPerCluster` nœuds et `× vmsPerNode` VMs,
 * valeurs dans des plages réalistes (CPU/RAM/disque 5–95 %, VMs mostly
 * running). Snapshots minimaux MAIS VALIDES pour les modèles purs
 * (buildNodeMatrixModel / buildEndpointTableModel / aggregateKpis).
 */
export function syntheticEndpoints(opts: SyntheticParcOptions): EndpointSnapshot[] {
  const { clusters, nodesPerCluster, vmsPerNode } = opts;
  const rand = lcg(opts.seed ?? 42);
  const out: EndpointSnapshot[] = [];
  let vmid = 100;
  for (let c = 0; c < clusters; c++) {
    const nodes: NodeHealth[] = [];
    const vms: VmSummary[] = [];
    let vmsRunning = 0;
    for (let n = 0; n < nodesPerCluster; n++) {
      const nodeName = `syn-n${c}-${n}`;
      const cpuPct = Math.round((5 + rand() * 90) * 10) / 10;
      const ramPct = Math.round((10 + rand() * 85) * 10) / 10;
      const diskPct = Math.round((20 + rand() * 70) * 10) / 10;
      nodes.push({
        node: nodeName,
        online: true,
        siteId: null,
        cpuPct,
        ramPct,
        diskPct,
        uptimeSec: 86_400,
        severity: cpuPct > 90 ? 'crit' : cpuPct > 70 ? 'warn' : 'ok',
        cpus: 32,
        memUsedBytes: Math.round(ramPct * 0.64 * GIB),
        memTotalBytes: Math.round(0.64 * 1024 * GIB),
        rootfsUsedBytes: 20 * GIB,
        rootfsTotalBytes: 100 * GIB,
        loadavg: [1, 0.8, 0.6],
        cpuAllocCores: vmsPerNode * 4,
        ramAllocBytes: vmsPerNode * 16 * GIB,
      });
      for (let v = 0; v < vmsPerNode; v++) {
        const running = rand() > 0.15;
        if (running) vmsRunning += 1;
        vms.push({
          vmid: vmid++,
          name: `syn-vm-${vmid}`,
          type: rand() > 0.8 ? 'lxc' : 'qemu',
          status: running ? 'running' : 'stopped',
          node: nodeName,
          cpuPct: Math.round(rand() * 80 * 10) / 10,
          memBytes: Math.round(rand() * 16 * GIB),
          maxmemBytes: 16 * GIB,
          diskBytes: Math.round(rand() * 200 * GIB),
          diskSource: 'pve',
          fsTotalBytes: null,
          maxdiskBytes: 200 * GIB,
          cpuAllocCores: 4,
          os: 'Linux',
          uptimeSec: running ? 3_600 : null,
          netInBps: running ? 1e6 : null,
          netOutBps: running ? 1e6 : null,
          diskReadBps: running ? 1e6 : null,
          diskWriteBps: running ? 1e6 : null,
          ipAddresses: [],
          agentActive: null,
          tags: [],
          pool: null,
          hostname: null,
          pressure: null,
          oldestSnapshotAgeDays: null,
        });
      }
    }
    const audit: AuditScore = {
      score: 100,
      labelKey: 'audit.label.conforme',
      findings: [],
      counts: { crit: 0, warn: 0, info: 0 },
      checksTotal: 19,
      checksPassed: 19,
      acknowledged: [],
    };
    const kpis: KpiSummary = {
      nodes: { online: nodesPerCluster, total: nodesPerCluster },
      cpuTotalCores: nodesPerCluster * 32,
      cpuUsedCores: Math.round(nodesPerCluster * 32 * 0.4),
      cpuPct: 40,
      cpuAllocatedCores: nodesPerCluster * vmsPerNode * 4,
      ramUsedBytes: nodesPerCluster * 40 * GIB,
      ramTotalBytes: nodesPerCluster * 64 * GIB,
      ramPct: 62,
      ramAllocatedBytes: nodesPerCluster * vmsPerNode * 16 * GIB,
      diskAllocatedBytes: nodesPerCluster * vmsPerNode * 200 * GIB,
      diskThinAllocatedBytes: 0,
      diskThinTotalBytes: 0,
      storageUsedBytes: 0,
      storageTotalBytes: 0,
      storagePct: 0,
      storageDaysToFull: null,
      vmsRunning,
      vmsStopped: nodesPerCluster * vmsPerNode - vmsRunning,
      vmsTotal: nodesPerCluster * vmsPerNode,
      vmsAgentDown: 0,
    };
    out.push({
      id: `syn-ep-${c}`,
      name: `Synthetic Cluster ${c}`,
      ok: true,
      snapshot: {
        generatedAt: 1_800_000_000_000,
        mock: true,
        cluster: {
          name: `syn-cluster-${c}`,
          nodesOnline: nodesPerCluster,
          nodesTotal: nodesPerCluster,
          quorum: Math.floor(nodesPerCluster / 2) + 1,
          quorumState: 'ok',
          qdevice: 'absent',
          quorumDetail: null,
        },
        sites: [],
        health: { score: 90, label: 'nominal', penalties: [] },
        audit,
        kpis,
        pra: { sites: [], globalSeverity: 'na', affectedVms: [] },
        nodes,
        vms,
        storages: [],
        storageVolumes: [],
        network: { rxBps: 0, txBps: 0 },
        topVms: [],
        topPools: [],
        alerts: [],
      },
    });
  }
  return out;
}