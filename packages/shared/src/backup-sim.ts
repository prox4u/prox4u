/**
 * 60 SIM V2 (plan 60) — fenêtre de sauvegarde PBS + coût marginal affiné.
 * Pure et déterministe ; consomme `PbsTask` (durées réelles collectées) et
 * l'empreinte de rétention existante — n'écrit aucune logique backup.
 */
import type { PbsTask } from './pbs.js';

const GB = 1024 ** 3;

/** Jour civil local (`YYYY-MM-DD`) — même convention que l'historique d'inventaire. */
function dayKey(atMs: number): string {
  const d = new Date(atMs);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Durée d'une tâche TERMINÉE (s, bornée ≥ 0) — null si en cours/corrompue. */
function taskDurationSec(t: PbsTask): number | null {
  if (t.endtimeSec == null) return null;
  const d = t.endtimeSec - t.starttimeSec;
  return Number.isFinite(d) && d > 0 ? d : 0;
}

/**
 * Durée cumulée occupée (s) des tâches PBS TERMINÉES (tous workers — Q4 figée :
 * backup/prune/gc confondus) ; tâches en cours exclues, durée bornée ≥ 0.
 */
export function backupWindowBusySec(tasks: PbsTask[]): number {
  let sum = 0;
  for (const t of tasks) sum += taskDurationSec(t) ?? 0;
  return sum;
}

/**
 * Occupation PAR JOUR CIVIL local (même convention que l'historique d'inventaire)
 * + débordement du créneau (`windowHours`) : `{day, busySec, tasks, overflow}`
 * trié du plus récent au plus ancien.
 */
export function backupWindowDays(
  tasks: PbsTask[],
  windowHours: number,
): Array<{ day: string; busySec: number; tasks: number; overflow: boolean }> {
  const byDay = new Map<string, { busySec: number; tasks: number }>();
  for (const t of tasks) {
    const d = taskDurationSec(t);
    if (d == null) continue;
    const day = dayKey(t.starttimeSec * 1000);
    const cur = byDay.get(day) ?? { busySec: 0, tasks: 0 };
    cur.busySec += d;
    cur.tasks += 1;
    byDay.set(day, cur);
  }
  const windowSec = Math.max(0, windowHours) * 3600;
  return [...byDay.entries()]
    .map(([day, v]) => ({ day, busySec: v.busySec, tasks: v.tasks, overflow: v.busySec > windowSec }))
    .sort((a, b) => (a.day < b.day ? 1 : -1));
}

export interface MarginalCostBreakdown {
  /** coût du 1er backup (plein) — € /mois. */
  fullCost: number;
  /** coût des snapshots suivants (deltas incrémentaux) — € /mois. */
  deltaCost: number;
  totalCost: number;
}

/** Métriques comparées entre deux scénarios (60 SIM V2 V2). */
export type ScenarioMetricKey = 'steadyFootprint' | 'retainedNow' | 'steadyRetained' | 'etaSaturationSec' | 'cadencePerDay';

/**
 * Comparaison multi-scénarios (plan 12 §6 V2) : mêmes métriques pour A et B,
 * `differs` = valeurs inégales (UI surligne les lignes divergentes).
 */
export function diffScenarioMetrics(
  a: { steadyFootprint: number; retainedNow: number; steadyRetained: number; etaSaturationSec: number | null; cadencePerDay: number },
  b: { steadyFootprint: number; retainedNow: number; steadyRetained: number; etaSaturationSec: number | null; cadencePerDay: number },
): Array<{ key: ScenarioMetricKey; differs: boolean }> {
  const keys: ScenarioMetricKey[] = ['steadyFootprint', 'retainedNow', 'steadyRetained', 'etaSaturationSec', 'cadencePerDay'];
  return keys.map((key) => ({ key, differs: a[key] !== b[key] }));
}

/**
 * Coût marginal affiné (plan 12 §6 V2) : on distingue le coût du PREMIER
 * snapshot (plein) des deltas ultérieurs, au prix déclaré (€/Go/mois) ; prix 0
 * ou octets 0 → tout à 0 (pas de coût inventé).
 */
export function marginalCostBreakdown(input: {
  fullBytes: number;
  deltaBytes: number;
  pricePerGbMonth: number;
}): MarginalCostBreakdown {
  const fullCost = input.fullBytes > 0 ? (input.fullBytes / GB) * input.pricePerGbMonth : 0;
  const deltaCost = input.deltaBytes > 0 ? (input.deltaBytes / GB) * input.pricePerGbMonth : 0;
  return { fullCost, deltaCost, totalCost: fullCost + deltaCost };
}