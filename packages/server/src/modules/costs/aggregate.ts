import {
  computeNodeEnergy,
  computeVmCost,
  costRangeMs,
  type ChargebackRates,
  type CostRange,
  type NodeEnergy,
  type VmCost,
  type VmWindowStats,
} from '@prox4u/shared';
import type { AppContext } from '../../core/poller.js';
import type { SqlRow } from '../../core/influx.js';

const GB = 1024 ** 3;

/** Literal SQL (DuckDB) — échappe les guillemets simples (pattern node-sensors). */
function sqlStr(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

export interface VmAggRow extends SqlRow {
  vmid: string;
  n: number;
  avg_cpu: number | null;
  p95_cpu: number | null;
  max_cpu: number | null;
  avg_mem: number | null;
  max_mem: number | null;
  disk_bytes: number | null;
  disk_alloc_bytes: number | null;
}

export interface NodeAggRow extends SqlRow {
  node: string;
  avg_cpu: number | null;
}

/**
 * Stats fenêtrées par VM — table agrégée `vm_metrics` (bins 5 min, base agg).
 * Un seul `GROUP BY vmid` : avg/p95 (quantile_cont, DuckDB)/max CPU, avg/max
 * mémoire, occupations disque. Repli sans champs disque si la table les ignore
 * (pattern consolidator « No field named »). `[]` si Influx indisponible.
 */
export async function fetchVmStats(ctx: AppContext, endpointId: string, windowMs: number): Promise<VmAggRow[]> {
  if (!ctx.influx?.enabled || ctx.config.mock) return [];
  const from = new Date(Date.now() - windowMs).toISOString();
  // Périmètre ENDPOINT via le routeur de shards (sans shard → client global) :
  // vm_metrics ne porte PAS de tag endpointId, le fan-out mélangerait les parcs.
  const client = ctx.influxShards?.forEndpoint(endpointId) ?? ctx.influx;
  const base = `SELECT vmid, count(*) AS n, avg(cpu_pct) AS avg_cpu, quantile_cont(cpu_pct, 0.95) AS p95_cpu, max(cpu_pct) AS max_cpu,
              avg(mem_bytes) AS avg_mem, max(mem_bytes) AS max_mem`;
  const where = `FROM vm_metrics WHERE time >= ${sqlStr(from)} GROUP BY vmid ORDER BY vmid`;
  const withDisks = `${base}, avg(disk_bytes) AS disk_bytes, avg(disk_alloc_bytes) AS disk_alloc_bytes ${where}`;
  try {
    return await client.querySql<VmAggRow>(client.aggDb, withDisks);
  } catch (err) {
    if (/No field named|does not exist/i.test((err as Error).message ?? '')) {
      try {
        return await client.querySql<VmAggRow>(client.aggDb, `${base} ${where}`);
      } catch {
        return [];
      }
    }
    return [];
  }
}

/** Avg CPU par nœud sur la fenêtre (E2) — table agrégée `node_metrics`. */
export async function fetchNodeStats(ctx: AppContext, endpointId: string, windowMs: number): Promise<NodeAggRow[]> {
  if (!ctx.influx?.enabled || ctx.config.mock) return [];
  const from = new Date(Date.now() - windowMs).toISOString();
  const client = ctx.influxShards?.forEndpoint(endpointId) ?? ctx.influx;
  try {
    return await client.querySql<NodeAggRow>(
      client.aggDb,
      `SELECT node, avg(cpu_pct) AS avg_cpu FROM node_metrics WHERE time >= ${sqlStr(from)} GROUP BY node ORDER BY node`,
    );
  } catch {
    return [];
  }
}

export interface ComputeInputs {
  endpointId: string;
  range: CostRange;
  /** Stats SQL par VM (fetchVmStats). */
  vmRows: VmAggRow[];
  /** Stats SQL par nœud (fetchNodeStats). */
  nodeRows: NodeAggRow[];
  /** Guests live du snapshot (attribution node/maxcpu/maxmem + RAM nœuds). */
  vms: Array<{ vmid: string; name: string; node: string; maxcpu: number; maxmemBytes: number }>;
  /** RAM totale par nœud (Go) — snapshot live (memory.total). */
  nodeRamGb: Record<string, number>;
  /**
   * Nœuds APPARTENANT à l'endpoint (snapshot live) — `node_metrics` ne porte
   * PAS de tag endpointId : sans ce filtre, les nœuds d'un AUTRE endpoint
   * (parc multi-endpoints, shard dormant) pollueraient l'énergie.
   */
  allowedNodes?: Set<string>;
  rates: ChargebackRates;
  /** Taux d'énergie par nœud (overrides `endpoint/node`). */
  nodeRates: (node: string) => ChargebackRates;
}

/** Calcule coûts E1 + énergie E2 + verdicts E3 pour UN endpoint. */
export function computeCosts(inp: ComputeInputs): {
  range: CostRange;
  windowMs: number;
  vms: VmCost[];
  nodes: NodeEnergy[];
  totals: { eur: number; monthEur: number | null; kwh: number; co2Kg: number; lowDataCount: number };
  topSpenders: Array<{ vmid: string; name: string; node: string; totalEur: number }>;
} {
  const windowMs = costRangeMs(inp.range);
  const statsByVmid = new Map(inp.vmRows.map((r) => [String(r.vmid), r]));

  const vms: VmCost[] = inp.vms.map((spec) => {
    const row = statsByVmid.get(String(spec.vmid));
    const stats: VmWindowStats = row
      ? {
          n: Number(row.n) || 0,
          avgCpu: row.avg_cpu != null ? Number(row.avg_cpu) : null,
          p95Cpu: row.p95_cpu != null ? Number(row.p95_cpu) : null,
          maxCpu: row.max_cpu != null ? Number(row.max_cpu) : null,
          avgMemBytes: row.avg_mem != null ? Number(row.avg_mem) : null,
          maxMemBytes: row.max_mem != null ? Number(row.max_mem) : null,
          diskGb: row.disk_bytes != null ? Number(row.disk_bytes) / GB : null,
          diskAllocGb: row.disk_alloc_bytes != null ? Number(row.disk_alloc_bytes) / GB : null,
        }
      : { n: 0, avgCpu: null, p95Cpu: null, maxCpu: null, avgMemBytes: null, maxMemBytes: null, diskGb: null, diskAllocGb: null };
    return computeVmCost(stats, spec, windowMs, inp.rates);
  });

  // Énergie par nœud : guests du nœud (alloc) + avg CPU SQL + RAM live.
  const vmsByNode = new Map<string, typeof inp.vms>();
  for (const v of inp.vms) {
    const list = vmsByNode.get(v.node) ?? [];
    list.push(v);
    vmsByNode.set(v.node, list);
  }
  const nodes: NodeEnergy[] = [];
  for (const row of inp.nodeRows) {
    if (inp.allowedNodes && !inp.allowedNodes.has(row.node)) continue; // nœud d'un autre endpoint
    const nodeVms = vmsByNode.get(row.node) ?? [];
    // Re-mapping vers les stats réelles (avg CPU/mem par VM) pour la part allouée.
    const alloc = nodeVms.map((v) => {
      const s = statsByVmid.get(String(v.vmid));
      return {
        maxcpu: v.maxcpu,
        maxmemBytes: v.maxmemBytes,
        avgCpuPct: s?.avg_cpu != null ? Number(s.avg_cpu) : null,
        avgMemBytes: s?.avg_mem != null ? Number(s.avg_mem) : null,
      };
    });
    nodes.push(
      computeNodeEnergy(
        inp.endpointId,
        row.node,
        row.avg_cpu != null ? Number(row.avg_cpu) : null,
        inp.nodeRamGb[row.node] ?? 0,
        windowMs,
        inp.nodeRates(row.node),
        alloc,
      ),
    );
  }

  const eur = round2(vms.reduce((s, c) => s + c.totalEur, 0));
  const monthVms = vms.filter((c) => c.monthEur != null);
  const monthEur =
    monthVms.length > 0 ? round2(monthVms.reduce((s, c) => s + (c.monthEur ?? 0), 0)) : null;
  const kwh = round2(nodes.reduce((s, n) => s + n.kwh, 0));
  const co2Kg = round2(nodes.reduce((s, n) => s + n.co2Kg, 0));
  const lowDataCount = vms.filter((c) => c.lowData).length;
  const topSpenders = [...vms]
    .sort((a, b) => b.totalEur - a.totalEur)
    .slice(0, 10)
    .map((c) => ({ vmid: c.vmid, name: c.name, node: c.node, totalEur: c.totalEur }));

  return { range: inp.range, windowMs, vms, nodes, totals: { eur, monthEur, kwh, co2Kg, lowDataCount }, topSpenders };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}