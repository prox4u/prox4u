/**
 * 61 WIF-F2 (plan 61) — suivi dans le temps du score de résilience (choix B
 * validé : worker K2 quotidien, JSON local borné 90 j — JAMAIS InfluxDB raw,
 * qui porte les données COLLECTÉES). Un point PAR endpoint PAR jour civil :
 * top 10 SPOF (panne de nœud), VMs critiques exposées, total affecté.
 * Fonctions PURES testées ; l'écriture est du serveur (`whatif/history.ts`).
 */

/** Un instantané quotidien de résilience d'un endpoint. */
export interface WhatIfHistoryPoint {
  /** instant du point (epoch ms). */
  at: number;
  endpointId: string;
  /** Top 10 SPOF du scénario panne de nœud (clé élément + score). */
  topSpof: Array<{ element: string; spofScore: number }>;
  /** Σ des VMs affectées (tous éléments) — tendance globale. */
  affectedTotal: number;
  /** VMs CRITIQUES (factor ≥ 3) down/protection-lost au pire élément. */
  exposedCriticalVmids: number[];
  criticalExposed: number;
}

/** Rétention : 90 jours civils (spec 10 F2). */
export const WHATIF_HISTORY_KEEP_DAYS = 90;

/** Clé de jour LOCALE (`YYYY-MM-DD`) — même convention que l'historique inventaire. */
export function whatIfHistoryDayKey(atMs: number): string {
  const d = new Date(atMs);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Échéance PURE : aucun point du jour civil courant → écrire. */
export function whatIfHistoryDue(nowMs: number, points: WhatIfHistoryPoint[]): boolean {
  const today = whatIfHistoryDayKey(nowMs);
  return !points.some((p) => whatIfHistoryDayKey(p.at) === today);
}

/** Purge PURE : conserve les `keepDays` jours civils les plus récents (1/jour). */
export function pruneWhatIfHistory(points: WhatIfHistoryPoint[], keepDays: number = WHATIF_HISTORY_KEEP_DAYS): WhatIfHistoryPoint[] {
  const seen = new Set<string>();
  const kept: WhatIfHistoryPoint[] = [];
  const sorted = [...points].sort((a, b) => b.at - a.at);
  for (const p of sorted) {
    const k = whatIfHistoryDayKey(p.at);
    if (seen.has(k)) continue;
    if (kept.length >= keepDays) break;
    seen.add(k);
    kept.push(p);
  }
  return kept;
}

/**
 * Perte de protection (diff PUR entre deux points consécutifs) : VMs critiques
 * exposées AUJOURD'HUI absentes de la veille → « protection perdue » (HA
 * retirée, réplication en échec…) — alimente l'événement timeline `whatif`.
 * `prev == null` (premier point) → aucune affirmation (pas de faux positifs).
 */
export function whatIfProtectionLoss(prev: WhatIfHistoryPoint | null, curr: WhatIfHistoryPoint): number[] {
  if (prev == null) return [];
  const before = new Set(prev.exposedCriticalVmids);
  return curr.exposedCriticalVmids.filter((v) => !before.has(v));
}