// --- Mappings graphiques des rapports analytiques (piste G6, GitHub #59) --------
//
// Fonctions PURES (testées) transformant les données existantes (VmCost/
// NodeEnergy — E1/E2/E3 ; DriftDiff — D1) en séries prêtes pour les
// graphiques ECharts des rapports imprimables. Aucune collecte : tout vient
// des réponses API /api/costs et /api/config-drift existantes.

import type { NodeEnergy, VmCost } from './chargeback.js';
import { driftCountByCategory, type DriftDiff } from './config-drift.js';

/** Séries du graphique « top spenders » (barres empilées par composante €). */
export interface TopSpendersChartData {
  /** Libellés « name (vmid) » — ordre décroissant de coût. */
  labels: string[];
  cpu: number[];
  ram: number[];
  storage: number[];
}

/** Séries du graphique « énergie par nœud » (watts alloués vs non alloués). */
export interface EnergyChartData {
  labels: string[];
  /** Watts couverts par les VM du nœud. */
  allocated: number[];
  /** Watts non alloués (hôte + non VM) — avgWatts − allocatedWatts (≥ 0). */
  unallocated: number[];
}

/** Point de la dispersion right-sizing (CPU moyen % vs RAM moyenne %). */
export interface RightSizePoint {
  x: number;
  y: number;
  name: string;
  vmid: string;
  /** kind du verdict (couleur du point). */
  verdict: string;
}

/**
 * Top N spenders — tri décroissant par coût total, ventilation € CPU/RAM/
 * stockage par VM (barres empilées). Arrondi au centime (lisibilité axes).
 */
export function topSpendersChartData(vms: VmCost[], n = 10): TopSpendersChartData {
  const sorted = [...vms].sort((a, b) => b.totalEur - a.totalEur).slice(0, n);
  const r2 = (v: number) => Math.round(v * 100) / 100;
  return {
    labels: sorted.map((v) => `${v.name} (${v.vmid})`),
    cpu: sorted.map((v) => r2(v.cpuEur)),
    ram: sorted.map((v) => r2(v.ramEur)),
    storage: sorted.map((v) => r2(v.storageEur)),
  };
}

/**
 * Énergie par nœud — watts alloués (VM) vs non alloués (hôte). Le « non
 * alloué » est borné ≥ 0 (estimation avgWatts − allocatedWatts peut dériver
 * légèrement sous 0).
 */
export function energyChartData(nodes: NodeEnergy[]): EnergyChartData {
  return {
    labels: nodes.map((n) => n.node),
    allocated: nodes.map((n) => Math.round(n.allocatedWatts)),
    unallocated: nodes.map((n) => Math.max(0, Math.round(n.avgWatts - n.allocatedWatts))),
  };
}

/**
 * Dispersion right-sizing — un point par VM AVEC données suffisantes
 * (avgCpuPct et avgMemPct non null) et verdict connu (!= 'unknown').
 * x = CPU moyen %, y = RAM moyenne % du provisioning.
 */
export function rightSizeScatterData(vms: VmCost[]): RightSizePoint[] {
  const out: RightSizePoint[] = [];
  for (const v of vms) {
    if (v.avgCpuPct == null || v.avgMemPct == null) continue;
    if (v.verdict.kind === 'unknown') continue;
    out.push({ x: v.avgCpuPct, y: v.avgMemPct, name: v.name, vmid: v.vmid, verdict: v.verdict.kind });
  }
  return out;
}

/** Comptage des diffs par catégorie (D1) pour le graphique barres. */
export interface DriftCategoryChartData {
  labels: string[];
  counts: number[];
}

/**
 * Diffs par catégorie — catégories AVEC au moins un diff, tri par compte
 * décroissant. (Le comptage complet vit dans `driftCountByCategory` — ici on
 * ne retient que les catégories non vides pour un graphique lisible.)
 */
export function driftCategoryChartData(diffs: DriftDiff[]): DriftCategoryChartData {
  const counts = driftCountByCategory(diffs);
  const entries = Object.entries(counts)
    .filter(([, c]) => (c ?? 0) > 0)
    .sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0));
  return { labels: entries.map(([k]) => k), counts: entries.map(([, c]) => c ?? 0) };
}