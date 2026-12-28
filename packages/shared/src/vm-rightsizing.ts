/**
 * 58e VMS-F F1 (plan 58) — aide au dimensionnement d'une VM : p95 CPU/RAM sur
 * l'historique Influx (`fetchVmMetrics`) vs l'allocation → verdict
 * sur/sous-dimensionné + suggestion arrondie. Pur et déterministe.
 */
export interface VmRightsizingAlloc {
  /** cœurs alloués (config PVE). */
  cores: number;
  /** RAM allouée (octets). */
  memBytes: number;
}

export interface VmRightsizingResult {
  /** p95 CPU en % de l'allocation — null = pas de donnée. */
  cpuP95: number | null;
  /** p95 RAM utilisée (octets) — null = pas de donnée. */
  memP95: number | null;
  verdict: 'oversized' | 'undersized' | 'ok' | 'noData';
  /** suggestion arrondie (oversized = réduction vers 60 % ; undersized = +25 % arrondi). */
  suggestion: { cores?: number; memBytes?: number } | null;
}

const GIB = 1024 ** 3;
/** Seuils du verdict (spec 06 §F1) : < 20 % surdimensionné, > 85 % sous-dimensionné. */
const OVER_PCT = 20;
const UNDER_PCT = 85;
/** Cible de suggestion en cas de surdimensionnement. */
const TARGET_PCT = 60;

/** p95 d'une série de valeurs non nulles (index ceil(0.95 × (n−1))). */
function p95(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.ceil(0.95 * (sorted.length - 1));
  return sorted[idx];
}

export function vmRightsizing(
  points: Array<{ cpuPct: number | null; memBytes: number | null }>,
  alloc: VmRightsizingAlloc,
): VmRightsizingResult {
  const cpuP95 = p95(points.map((p) => p.cpuPct).filter((v): v is number => v != null));
  const memP95 = p95(points.map((p) => p.memBytes).filter((v): v is number => v != null));
  if (cpuP95 == null && memP95 == null) return { cpuP95, memP95, verdict: 'noData', suggestion: null };
  const memPct = memP95 != null && alloc.memBytes > 0 ? (memP95 / alloc.memBytes) * 100 : null;

  let verdict: VmRightsizingResult['verdict'] = 'ok';
  const low = (pct: number | null) => pct != null && pct < OVER_PCT;
  const high = (pct: number | null) => pct != null && pct > UNDER_PCT;
  if (high(cpuP95) || high(memPct)) verdict = 'undersized';
  else if (low(cpuP95) || low(memPct)) verdict = 'oversized';

  let suggestion: VmRightsizingResult['suggestion'] | null = null;
  if (verdict === 'oversized') {
    const cores = cpuP95 != null ? Math.max(1, Math.round((alloc.cores * cpuP95) / TARGET_PCT)) : alloc.cores;
    const memBytes =
      memP95 != null ? Math.max(GIB, Math.ceil(memP95 / (TARGET_PCT / 100) / GIB) * GIB) : undefined;
    suggestion = { cores, ...(memBytes != null ? { memBytes } : {}) };
  } else if (verdict === 'undersized') {
    const cores = Math.max(1, Math.ceil(alloc.cores * 1.25));
    const memBytes = alloc.memBytes > 0 ? Math.ceil((alloc.memBytes * 1.25) / GIB) * GIB : undefined;
    suggestion = { cores, ...(memBytes != null ? { memBytes } : {}) };
  }
  return { cpuP95, memP95, verdict, suggestion };
}