/**
 * Analytics coûts / énergie / right-sizing (lot 3 « pistes PegaProx »,
 * GitHub #51 — E1+E2+E3) — fonctions PURES.
 *
 * Source : consolidation InfluxDB (table agrégée `vm_metrics`, bins 5 min) —
 * zéro nouvelle collecte, 100 % lecture seule (décision 2026-12-10).
 *
 * - **E1 chargeback** : modèle linéaire DOCUMENTÉ — `cpuEur = avgCpu/100 × h ×
 *   maxcpu × tarifCœur·h` ; idem RAM ; stockage = Go × tarif_mois × jours/30.
 *   Heures actives pondérées par ratio running (les échantillons n'existent
 *   que VM tournante : h_actives = n × 5 min).
 * - **E2 énergie** : `W = idle + (max − idle) × cpuUtil + GoRam × W/Go` ;
 *   `kWh = W × PUE × h / 1000` ; part VM par vCPU/RAM réellement utilisés,
 *   reste « unallocated ».
 * - **E3 right-sizing** : avg + p95 CPU, max RAM (min 24 échantillons = 2 h)
 *   → verdict typé + suggestion.
 */

/** Taux monétaires/énergie (override partiel par endpoint/nœud possible). */
export interface ChargebackRates {
  /** € par cœur alloué et par heure (E1 CPU). */
  cpuCoreHourEur: number;
  /** € par Go alloué et par heure (E1 RAM). */
  ramGbHourEur: number;
  /** € par Go et par mois (E1 stockage). */
  storageGbMonthEur: number;
  /** € par kWh (E2). */
  kwhEur: number;
  /** kg CO₂ par kWh (E2). */
  co2KgPerKwh: number;
  /** Power Usage Effectiveness (E2). */
  pue: number;
  /** W à vide d'un hôte (E2). */
  idleW: number;
  /** W max d'un hôte (E2). */
  maxW: number;
  /** W par Go de RAM installée (E2). */
  wPerGbRam: number;
}

/** Défauts intégrés (spec PegaProx — surcharges possible via chargeback.json). */
export const DEFAULT_CHARGEBACK_RATES: ChargebackRates = {
  cpuCoreHourEur: 0.005,
  ramGbHourEur: 0.0008,
  storageGbMonthEur: 0.05,
  kwhEur: 0.3,
  co2KgPerKwh: 0.4,
  pue: 1.5,
  idleW: 80,
  maxW: 300,
  wPerGbRam: 0.3,
};

/** Statistiques fenêtrées d'une VM (agrégat SQL unique, bins 5 min). */
export interface VmWindowStats {
  /** Nb d'échantillons (5 min) dans la fenêtre. */
  n: number;
  avgCpu: number | null;
  p95Cpu: number | null;
  maxCpu: number | null;
  avgMemBytes: number | null;
  maxMemBytes: number | null;
  /** Occupation disque réelle (Go) — avg sur la fenêtre. */
  diskGb: number | null;
  /** Provisioning disque (Go) — préférer à diskGb si présent. */
  diskAllocGb: number | null;
}

/** Coût fenêtré d'une VM (E1) + données E3/E2. */
export interface VmCost {
  vmid: string;
  name: string;
  node: string;
  cpuEur: number;
  ramEur: number;
  storageEur: number;
  totalEur: number;
  /** Extrapolation au mois (30 j) — null si lowData. */
  monthEur: number | null;
  /** true si n < LOW_DATA_MIN_SAMPLES (12) — coût indicatif seulement. */
  lowData: boolean;
  /** Heures actives (n × 5 min) — base du modèle linéaire. */
  activeHours: number;
  /** Verdict right-sizing (E3) — `unknown` si données insuffisantes. */
  verdict: RightSizingVerdict;
  /**
   * CPU moyen % sur la fenêtre (G6 #59 — dispersion right-sizing). null si
   * pas d'échantillons (low data).
   */
  avgCpuPct: number | null;
  /**
   * RAM moyenne % du provisioning sur la fenêtre (G6 #59). null si pas
   * d'échantillons ou provisioning inconnu.
   */
  avgMemPct: number | null;
}

export type RightSizingKind =
  | 'ok'
  | 'oversized_cpu'
  | 'undersized_cpu'
  | 'idle'
  | 'undersized_mem'
  | 'oversized_mem'
  | 'unknown';

export interface RightSizingVerdict {
  kind: RightSizingKind;
  /** Suggestion lisible (ex. « diviser cœurs par 2 ») — null si ok/unknown. */
  suggestion: string | null;
}

/** Énergie d'un nœud (E2) sur la fenêtre. */
export interface NodeEnergy {
  node: string;
  endpointId: string;
  /** Consommation moyenne estimée (W). */
  avgWatts: number;
  /** kWh sur la fenêtre (avec PUE). */
  kwh: number;
  /** kg CO₂ sur la fenêtre. */
  co2Kg: number;
  /** € sur la fenêtre. */
  eur: number;
  /** Part VM « allouée » couverte par les VM du nœud (W) — le reste = unallocated. */
  allocatedWatts: number;
}

/** Fenêtres proposées (ms). */
export const COST_RANGES_MS = { '7d': 7 * 86_400_000, '30d': 30 * 86_400_000, '90d': 90 * 86_400_000 } as const;
export type CostRange = keyof typeof COST_RANGES_MS;

/** Seuil « low data » E1 : < 12 échantillons (1 h). */
export const LOW_DATA_MIN_SAMPLES = 12;
/** Seuil E3 : min 24 échantillons (2 h) pour un verdict fiable. */
export const RIGHTSIZE_MIN_SAMPLES = 24;

const BIN_MS = 5 * 60_000; // grain de la consolidation
const GB = 1024 ** 3;
const HOURS_PER_MONTH = 720; // 30 j

/** Bornes d'une fenêtre (clamp). */
export function costRangeMs(range: unknown): number {
  if (range === '7d' || range === '30d' || range === '90d') return COST_RANGES_MS[range];
  return COST_RANGES_MS['30d'];
}

/**
 * E1 — coût fenêtré d'une VM. Modèle linéaire documenté :
 * CPU/RAM au prorata des HEURES ACTIVES (n × 5 min — pondération running
 * naturelle : VM arrêtée = pas d'échantillon = pas de coût), stockage au
 * prorata du mois (jours fenêtre / 30). Provisioning disque préféré à
 * l'occupation réelle (taille facturée), repli occupation.
 */
export function computeVmCost(
  stats: VmWindowStats,
  spec: { vmid: string; name: string; node: string; maxcpu: number; maxmemBytes: number },
  windowMs: number,
  rates: ChargebackRates,
): VmCost {
  const activeHours = (stats.n * BIN_MS) / 3_600_000;
  const windowDays = windowMs / 86_400_000;
  const diskGb = stats.diskAllocGb ?? stats.diskGb ?? 0;
  const avgMemGb = stats.avgMemBytes != null ? stats.avgMemBytes / GB : 0;
  const cpuEur = stats.avgCpu != null ? (stats.avgCpu / 100) * activeHours * spec.maxcpu * rates.cpuCoreHourEur : 0;
  const ramEur = avgMemGb * activeHours * rates.ramGbHourEur;
  const storageEur = diskGb * rates.storageGbMonthEur * (windowDays / 30);
  const totalEur = cpuEur + ramEur + storageEur;
  const lowData = stats.n < LOW_DATA_MIN_SAMPLES;
  // Extrapolation mensuelle = coût de la fenêtre ramené à 30 j (CPU/RAM au
  // prorata des heures, stockage déjà mensuel).
  const monthEur = lowData ? null : (cpuEur + ramEur) * (HOURS_PER_MONTH / Math.max(activeHours, 0.001)) + storageEur;
  return {
    vmid: spec.vmid,
    name: spec.name,
    node: spec.node,
    cpuEur: round2(cpuEur),
    ramEur: round2(ramEur),
    storageEur: round2(storageEur),
    totalEur: round2(totalEur),
    monthEur: monthEur != null ? round2(monthEur) : null,
    lowData,
    activeHours: round2(activeHours),
    verdict: rightSize(stats, spec),
    // G6 #59 — dispersion right-sizing (CPU moyen % vs RAM moyenne %).
    avgCpuPct: stats.avgCpu,
    avgMemPct: stats.avgMemBytes != null && spec.maxmemBytes > 0 ? Math.round((stats.avgMemBytes / spec.maxmemBytes) * 1000) / 10 : null,
  };
}

/**
 * E3 — verdict right-sizing. Ordre : idle d'abord (le cas le plus tranchant),
 * puis CPU sur/sous-dimensionné, puis mémoire. Min 24 échantillons sinon
 * `unknown` (2 h de données = seuil de fiabilité).
 */
export function rightSize(
  stats: VmWindowStats,
  spec: { maxcpu: number; maxmemBytes: number },
): RightSizingVerdict {
  if (stats.n < RIGHTSIZE_MIN_SAMPLES || stats.avgCpu == null || stats.p95Cpu == null || stats.maxMemBytes == null) {
    return { kind: 'unknown', suggestion: null };
  }
  const avg = stats.avgCpu;
  const p95 = stats.p95Cpu;
  const maxMemPct = (stats.maxMemBytes / spec.maxmemBytes) * 100;
  const avgMemPct = (stats.avgMemBytes ?? 0) / spec.maxmemBytes * 100;
  const maxMemGb = spec.maxmemBytes / GB;
  if (avg < 1 && p95 < 3) return { kind: 'idle', suggestion: 'VM quasi inactive — éteindre ou réduire fortement' };
  if (avg < 5 && p95 < 25 && spec.maxcpu >= 2) {
    return { kind: 'oversized_cpu', suggestion: `diviser les cœurs par 2 (${spec.maxcpu} → ${Math.max(1, Math.floor(spec.maxcpu / 2))})` };
  }
  if (avg > 50 && p95 > 85) {
    return { kind: 'undersized_cpu', suggestion: `augmenter les cœurs de 25 % (${spec.maxcpu} → ${Math.ceil(spec.maxcpu * 1.25)})` };
  }
  if (maxMemPct > 90) {
    return { kind: 'undersized_mem', suggestion: 'augmenter la mémoire de 50 % (pic > 90 %)' };
  }
  if (avgMemPct < 25 && maxMemPct < 40 && maxMemGb >= 2) {
    return { kind: 'oversized_mem', suggestion: `diviser la mémoire par 2 (${Math.round(maxMemGb)} → ${Math.max(1, Math.floor(maxMemGb / 2))} Go)` };
  }
  return { kind: 'ok', suggestion: null };
}

/**
 * E2 — consommation moyenne estimée d'un hôte (W) :
 * `W = idleW + (maxW − idleW) × cpuUtil + GoRam × wPerGbRam`.
 * `cpuUtil` = avg cpu_pct/100 sur la fenêtre (null → 0, posture conservatrice).
 */
export function nodeAvgWatts(
  avgCpuPct: number | null,
  ramGb: number,
  rates: ChargebackRates,
): number {
  const util = avgCpuPct != null ? Math.min(Math.max(avgCpuPct, 0), 100) / 100 : 0;
  return rates.idleW + (rates.maxW - rates.idleW) * util + ramGb * rates.wPerGbRam;
}

/**
 * E2 — énergie d'un nœud sur la fenêtre : kWh avec PUE, CO₂, €, et part VM
 * « allouée » (somme des W représentés par les vCPU/RAM alloués des VM du
 * nœud — approximation linéaire même modèle) ; le reste = unallocated.
 */
export function computeNodeEnergy(
  endpointId: string,
  node: string,
  avgCpuPct: number | null,
  ramGb: number,
  windowMs: number,
  rates: ChargebackRates,
  nodeVmAlloc: Array<{ maxcpu: number; maxmemBytes: number; avgCpuPct: number | null; avgMemBytes: number | null }>,
): NodeEnergy {
  const avgWatts = nodeAvgWatts(avgCpuPct, ramGb, rates);
  const hours = windowMs / 3_600_000;
  const kwh = (avgWatts * rates.pue * hours) / 1000;
  // Part allouée : chaque VM « consomme » une fraction de la puissance hôte
  // proportionnelle à sa part de cœurs/RAM × son utilisation réelle.
  const totalCpu = nodeVmAlloc.reduce((s, v) => s + v.maxcpu, 0);
  const totalRamGb = nodeVmAlloc.reduce((s, v) => s + v.maxmemBytes, 0) / GB;
  let allocatedWatts = 0;
  for (const v of nodeVmAlloc) {
    const cpuShare = totalCpu > 0 ? v.maxcpu / totalCpu : 0;
    const ramShare = totalRamGb > 0 ? v.maxmemBytes / GB / totalRamGb : 0;
    const cpuUtil = v.avgCpuPct != null ? v.avgCpuPct / 100 : 0;
    const ramUtil = v.avgMemBytes != null && totalRamGb > 0 ? v.avgMemBytes / GB / totalRamGb : 0;
    // (part linéaire de la puissance dynamique) × utilisation réelle
    allocatedWatts += Math.min(cpuShare, ramShare) * (rates.maxW - rates.idleW) * Math.max(cpuUtil, ramUtil);
  }
  return {
    endpointId,
    node,
    avgWatts: round2(avgWatts),
    kwh: round2(kwh),
    co2Kg: round2(kwh * rates.co2KgPerKwh),
    eur: round2(kwh * rates.kwhEur),
    allocatedWatts: round2(allocatedWatts),
  };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Export CSV anti-injection (règle OWASP, INV-A E3 — socle S5) : les cellules
 * commençant par `= + - @` (formules Excel/Sheets) OU par `\t`/`\r` (exécute
 * aussi des formules / cassent la ligne) sont préfixées d'une apostrophe.
 * Quoting : guillemets uniquement si nécessaire (`" ; \n`). Séparateur `;`.
 * Utilisée par `buildCsv` (costs) et tous les exports CSV des modules (S5.4).
 */
export function csvCell(value: string | number): string {
  let s = String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[";\n\r]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

/** Construit un CSV (lignes déjà échappées par csvCell, séparateur `;`). */
export function buildCsv(rows: Array<Array<string | number>>): string {
  return rows.map((r) => r.map(csvCell).join(';')).join('\n') + '\n';
}