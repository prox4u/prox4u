/**
 * Rétention des backups (BKP-F, plan 33 vague 3 — spec 03 §F) — fonctions PURES.
 *
 * La question utile n'est pas « quand la droite de régression atteint 90 % »
 * mais « **l'empreinte en régime stable dépasse-t-elle la capacité ?** » :
 * le prune PVE (et Borg) plafonne la volumétrie — une droite projetée à
 * l'infini annonce une saturation qui n'arrivera jamais. Ce module modélise
 * la rétention pour calculer le PLATEAU (empreinte stable) :
 * - empreinte stable < capacité → jamais de saturation (plafonné par la
 *   rétention) ;
 * - empreinte stable ≥ capacité → saturation réelle, l'ETA linéaire reste
 *   valable pendant le remplissage.
 *
 * Sémantique des buckets (calendrier UTC, style Borg — documentée et testée) :
 * - `keep-last=N` : les N snapshots les plus RÉCENTS, quel que soit leur
 *   fenêtre ;
 * - `keep-hourly/daily/weekly/monthly/yearly=N` : le snapshot le plus récent
 *   de chaque fenêtre DISTINCTE (heure UTC / jour UTC / semaine ISO / mois UTC
 *   / année UTC), jusqu'à N fenêtres ;
 * - RECOUVREMENT (union) : les buckets sélectionnent INDÉPENDAMMENT sur la
 *   liste complète — un snapshot retenu par un bucket peut remplir aussi un
 *   slot d'un autre (ex. les 3 derniers d'un keep-last=3 sont déjà dans le
 *   keep-daily=14 → l'union ne grandit pas).
 * - Politique VIDE (aucun bucket) → AUCUN snapshot retenu : l'appelant doit
 *   garder `hasPrunePolicy` avant de calculer un plateau (sémantique PVE
 *   « pas de rétention = tout garder » = empreinte infinie, hors modèle).
 *
 * Ces fonctions seront RÉUTILISÉES PAR LE SIMULATEUR backup (Phase 5, chantier
 * SIM) — signatures soignées (risque noted spec 03 §F).
 */

/** Politique de rétention (chaîne PVE `prune-backups` / keep-* PBS). */
export interface PrunePolicy {
  last: number;
  hourly: number;
  daily: number;
  weekly: number;
  monthly: number;
  yearly: number;
}

/** Politique vide (aucun bucket configuré). */
export const EMPTY_PRUNE_POLICY: PrunePolicy = { last: 0, hourly: 0, daily: 0, weekly: 0, monthly: 0, yearly: 0 };

/** La politique retient-elle au moins un snapshot (au moins un bucket > 0) ? */
export function hasPrunePolicy(policy: PrunePolicy): boolean {
  return policy.last > 0 || policy.hourly > 0 || policy.daily > 0 || policy.weekly > 0 || policy.monthly > 0 || policy.yearly > 0;
}

const BUCKETS = ['last', 'hourly', 'daily', 'weekly', 'monthly', 'yearly'] as const;

/**
 * Parse TOLÉRANT d'une chaîne `prune-backups` PVE (ex.
 * `keep-last=7,keep-daily=14,keep-weekly=4`) : tokens inconnus (`keep-all`…),
 * valeurs absentes/négatives/NaN ou token malformé → ignorés (bucket = 0).
 * Chaîne vide/null → politique vide. `Number.parseInt` tolère les suffixes
 * (`7d` → 7) — documenté, pas un cas PVE real mais jamais bloquant.
 */
export function parsePrunePolicy(str: string | null | undefined): PrunePolicy {
  const policy: PrunePolicy = { ...EMPTY_PRUNE_POLICY };
  if (typeof str !== 'string') return policy;
  for (const token of str.split(',')) {
    const t = token.trim();
    if (t === '') continue;
    const eq = t.indexOf('=');
    if (eq <= 0) continue;
    const key = t.slice(0, eq).trim();
    if (!key.startsWith('keep-')) continue; // keep-last / keep-daily… (keep-all ignoré)
    const bucket = key.slice('keep-'.length);
    if (!(BUCKETS as readonly string[]).includes(bucket)) continue;
    const n = Number.parseInt(t.slice(eq + 1).trim(), 10);
    if (!Number.isFinite(n) || n <= 0) continue;
    policy[bucket as keyof PrunePolicy] = Math.floor(n);
  }
  return policy;
}

// --- Fenêtres calendaires UTC (clés de bucket) ----------------------------------------

function hourKey(t: number): string {
  const d = new Date(t * 1000);
  return `${d.getUTCFullYear()}-${d.getUTCMonth()}-${d.getUTCDate()}-${d.getUTCHours()}`;
}

function dayKey(t: number): string {
  const d = new Date(t * 1000);
  return `${d.getUTCFullYear()}-${d.getUTCMonth()}-${d.getUTCDate()}`;
}

/** Clé de semaine ISO (lundi → dimanche) — année ISO = celle du jeudi de la semaine. */
function weekKey(t: number): string {
  const d = new Date(t * 1000);
  const day = (d.getUTCDay() + 6) % 7; // lundi = 0 … dimanche = 6
  d.setUTCDate(d.getUTCDate() - day + 3); // jeudi de la semaine ISO
  const isoYear = d.getUTCFullYear();
  const jan4 = new Date(Date.UTC(isoYear, 0, 4));
  const jan4Day = (jan4.getUTCDay() + 6) % 7;
  const week1Monday = jan4.getTime() - jan4Day * 86_400_000;
  const week = Math.floor((d.getTime() - week1Monday) / (7 * 86_400_000)) + 1;
  return `${isoYear}-W${week}`;
}

function monthKey(t: number): string {
  const d = new Date(t * 1000);
  return `${d.getUTCFullYear()}-${d.getUTCMonth()}`;
}

function yearKey(t: number): string {
  return String(new Date(t * 1000).getUTCFullYear());
}

/**
 * Sous-ensemble RETENU d'instants de snapshots (unix secondes) — réimplémente
 * l'algo de prune PVE/Borg (buckets avec recouvrement, sémantique documentée
 * dans l'en-tête du module). Déterministe : même entrée → même sortie.
 *
 * - instants futurs (> `nowSec`, dérive d'horloge) ignorés ; doublons déduits ;
 * - la sélection s'ancre sur le snapshot LE PLUS RÉCENT (pas sur `nowSec`,
 *   sémantique Borg : « les N plus récents heures/jours… QUI ONT DES SNAPS »).
 *
 * Retour : instants retenus, triés par ordre CROISSANT.
 */
export function simulatePrune(snapshotTimesSec: number[], policy: PrunePolicy, nowSec: number): number[] {
  const times = [...new Set(snapshotTimesSec.filter((t) => Number.isFinite(t) && t <= nowSec))].sort((a, b) => b - a);
  const retained = new Set<number>();
  if (times.length === 0) return [];
  // keep-last : les N plus récents, quelle que soit la fenêtre.
  const lastN = Math.min(policy.last, times.length);
  for (let i = 0; i < lastN; i++) retained.add(times[i]!);
  // Buckets calendaire : le plus récent de chaque fenêtre distincte, jusqu'à N fenêtres.
  const buckets: Array<[number, (t: number) => string]> = [
    [policy.hourly, hourKey],
    [policy.daily, dayKey],
    [policy.weekly, weekKey],
    [policy.monthly, monthKey],
    [policy.yearly, yearKey],
  ];
  for (const [count, keyOf] of buckets) {
    if (count <= 0) continue;
    const seen = new Set<string>();
    for (const t of times) {
      const k = keyOf(t);
      if (seen.has(k)) continue;
      seen.add(k);
      retained.add(t);
      if (seen.size >= count) break;
    }
  }
  return [...retained].sort((a, b) => a - b);
}

/**
 * Nombre de snapshots retenus en RÉGIME STABLE pour une cadence donnée —
 * dérivé de `simulatePrune` sur une série synthétique longue (800 jours,
 * ancrage FIXE `2024-01-01T00:00Z` pour la détermination des tests ; les
 * fenêtres calendaires réelles — mois de 28-31 j, semaines ISO — sont
 * traversées). Cadence ≤ 0 ou politique vide → 0.
 */
const RETENTION_ANCHOR_SEC = Math.floor(Date.UTC(2024, 0, 1) / 1000);
const RETENTION_SPAN_SEC = 800 * 86_400;

export function retainedCount(policy: PrunePolicy, cadencePerDay: number): number {
  if (!hasPrunePolicy(policy) || !(cadencePerDay > 0)) return 0;
  const interval = 86_400 / cadencePerDay;
  const n = Math.floor(RETENTION_SPAN_SEC / interval) + 1;
  const times: number[] = [];
  for (let i = 0; i < n; i++) times.push(RETENTION_ANCHOR_SEC - i * interval);
  return simulatePrune(times, policy, RETENTION_ANCHOR_SEC).length;
}

/**
 * Empreinte en régime stable (octets) = snapshots retenus × taille marginale
 * par snapshot. Le produit simple est ASSUMÉ (la taille marginale mesurée est
 * une moyenne — la volumétrie réelle varie) : c'est une BORNE d'ordre de
 * grandeur pour le plateau du forecast, pas une mesure exacte.
 */
export function steadyStateFootprintBytes(retainedCount: number, marginalBytesPerSnapshot: number): number {
  const n = Math.max(0, Math.floor(retainedCount));
  const m = Number.isFinite(marginalBytesPerSnapshot) ? Math.max(0, marginalBytesPerSnapshot) : 0;
  const bytes = n * m;
  return Number.isFinite(bytes) ? Math.round(bytes) : 0;
}