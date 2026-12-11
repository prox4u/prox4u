/**
 * Comparaison N-1 (piste G3, GitHub #54) — période courante vs période
 * précédente en pointillés sur les graphiques CPU/RAM (nœud & VM).
 *
 * Principe : les deux périodes sont agrégées par `date_bin` sur la MÊME grille
 * absolue (buckets alignés) — les timestamps de la période précédente sont donc
 * exactement `time - fenêtre` de la période courante. L'alignement se fait par
 * RECHERCHE de timestamp (pas de downsample) : chaque point courant retrouve le
 * point précédent à `time - shiftSec`, `null` si le bucket précédent manque.
 *
 * 100 % pur (aucun accès réseau/DB) — testé par fichier.
 */

/**
 * Fenêtre SQL doublée pour la période précédente : « 7 days » → « 14 days ».
 * Repli `null` sur un format inconnu (l'appelant omet alors la comparaison —
 * jamais de SQL inventé). Unités supportées : minutes / hours / days
 * (cf. TF_SQL du dashboard : les fenêtres y sont écrites dans ces trois formats).
 */
export function doubleWindow(window: string): string | null {
  const m = /^(\d+)\s+(minutes?|hours?|days?)$/.exec(window.trim());
  if (!m) return null;
  const n = Number(m[1]) * 2;
  const unit = m[2].endsWith('s') ? m[2] : `${m[2]}s`; // toujours pluriel (le doublé est ≥ 2)
  return `${n} ${unit}`;
}

/**
 * Durée (secondes) de la fenêtre d'un timeframe — décalage (shift) de
 * l'alignement N-1. Doit rester SYNCHRONE avec les fenêtres SQL de
 * TF_SQL (dashboard) / VM_METRICS_TF (vmview).
 */
export function timeframeWindowSec(tf: '5m' | 'hour' | 'day' | 'week' | 'month' | 'year' | 'all'): number {
  switch (tf) {
    case '5m':
      return 300;
    case 'hour':
      return 3_600;
    case 'day':
      return 86_400;
    case 'week':
      return 604_800;
    case 'month':
      return 2_592_000;
    case 'year':
      return 31_536_000;
    case 'all':
      return 315_360_000;
  }
}

/**
 * ALIGNE la série précédente sur la série courante (G3, GitHub #54) :
 * retourne un tableau de MÊME LONGUEUR que `cur` — chaque case contient le
 * point de `prev` dont le timestamp vaut `cur[i].time - shiftSec` (grille
 * date_bin commune aux deux périodes), `null` si ce bucket manque côté
 * précédente (trou légitime : VM éteinte, endpoint down…).
 *
 * `prev` non trié ou en doublon toléré (dernier écrit gagne). Coût O(n).
 */
export function alignPrevSeries<T extends { time: number }>(prev: T[], cur: T[], shiftSec: number): Array<T | null> {
  const byTime = new Map<number, T>();
  for (const p of prev) byTime.set(p.time, p);
  return cur.map((c) => byTime.get(c.time - shiftSec) ?? null);
}