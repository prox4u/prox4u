/**
 * 61 WIF-F3 (plan 61) — vue « Synthèse » tous clusters : UNE ligne par
 * endpoint (top SPOF, VMs critiques exposées, verdict capacité PRA, RTO/RPO
 * max). Agrégation PURE (choix du pire déterministe) ; la collecte est côté
 * serveur (caches topologie/résilience existants — zéro nouvel appel PVE).
 */
import type { NodeAbsorptionResult } from './placement.js';
import type { ResilienceRtoCategory, VmResilienceRow } from './resilience.js';

export interface WhatIfSynthesisRow {
  endpointId: string;
  /** top 3 SPOF (clé élément + score) du scénario panne de nœud. */
  topSpof: Array<{ element: string; spofScore: number }>;
  /** VMs CRITIQUES (factor ≥ 3) down/protection-lost au pire élément. */
  criticalExposed: number;
  /** pire verdict d'absorption PRA sur les nœuds du cluster. */
  verdict: 'absorbed' | 'partial' | 'no' | 'na';
  /** pire catégorie RTO du cluster (`unknown` > `restore` > `restart` > `relocate`). */
  rtoMax: ResilienceRtoCategory;
  /** RPO max (heures) — null si AUUCUNE VM n'a de RPO finie (jamais backupé). */
  rpoMaxHours: number | null;
}

/** Ordre de gravité des verdicts PRA (le pire d'abord). */
const VERDICT_ORDER: Record<WhatIfSynthesisRow['verdict'], number> = { no: 0, partial: 1, absorbed: 2, na: 3 };
/** Ordre de gravité des catégories RTO (le pire d'abord). */
const RTO_ORDER: Record<ResilienceRtoCategory, number> = { unknown: 0, restore: 1, restart: 2, relocate: 3 };

/**
 * Ligne de synthèse d'UN endpoint : le pire de chaque dimension est choisi
 * PAR ORDRE DÉTERMINISTE (jamais de max implicite sur des chaînes).
 */
export function whatIfSynthesisRow(input: {
  endpointId: string;
  /** classement SPOF node_failure (déjà trié côté appelant ? non — trié ici). */
  spof: Array<{ element: string; spofScore: number; affectedCount: number }>;
  /** VMs critiques exposées (union sur tous les éléments). */
  criticalExposed: number;
  absorptions: NodeAbsorptionResult[];
  resilienceRows: VmResilienceRow[];
}): WhatIfSynthesisRow {
  const topSpof = [...input.spof]
    .sort((a, b) => b.spofScore - a.spofScore || a.element.localeCompare(b.element))
    .slice(0, 3)
    .map((r) => ({ element: r.element, spofScore: r.spofScore }));
  const verdict =
    input.absorptions.length === 0
      ? 'na'
      : [...input.absorptions]
            .sort((a, b) => VERDICT_ORDER[a.verdict] - VERDICT_ORDER[b.verdict])[0]!
            .verdict;
  const rtoMax: ResilienceRtoCategory =
    input.resilienceRows.length === 0
      ? 'unknown'
      : [...input.resilienceRows].sort((a, b) => RTO_ORDER[a.rto] - RTO_ORDER[b.rto])[0]!.rto;
  const rpos = input.resilienceRows.map((r) => r.rpoHours).filter((x): x is number => x != null);
  const rpoMaxHours =
    rpos.length === 0
      ? null
      : input.resilienceRows.some((r) => r.rpoHours == null)
        ? null // une VM jamais backupée → le max du cluster est ∞ (null = sentinelle)
        : Math.max(...rpos);
  return { endpointId: input.endpointId, topSpof, criticalExposed: input.criticalExposed, verdict, rtoMax, rpoMaxHours };
}

/** Tri de la vue Synthèse : critiques exposés desc, puis score SPOF desc, puis nom. */
export function sortWhatIfSynthesis(rows: WhatIfSynthesisRow[]): WhatIfSynthesisRow[] {
  return [...rows].sort(
    (a, b) =>
      b.criticalExposed - a.criticalExposed ||
      (b.topSpof[0]?.spofScore ?? 0) - (a.topSpof[0]?.spofScore ?? 0) ||
      a.endpointId.localeCompare(b.endpointId),
  );
}