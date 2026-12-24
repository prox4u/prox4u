/**
 * Pertes fenêtrées InfluxDB (INF-B/B2, plan 33 vague 3 — spec plan 07 §B2) :
 * les compteurs `dropped` / `failedBatches` / `flushed` sont EN MÉMOIRE (remis à
 * zéro au redémarrage de Prox4u) — la page affiche donc, en complément du
 * compteur « depuis le démarrage » (libellé explicite), les pertes des fenêtres
 * 24 h / 7 j / 30 j calculées depuis `influxdb_self` (la même auto-télémétrie
 * que l'historique), qui persiste côté InfluxDB.
 *
 * Modèle PUR (aucun accès InfluxDB) : la route exécute les requêtes
 * `max(compteur)` par bucket (24 h/7 j/30 j, cache 5 min) puis délègue ici la
 * somme des hausses. Testable sans instance. Add-only.
 *
 * **Remises à zéro** : un compteur qui DIMINUE entre deux buckets = redémarrage
 * Prox4u (le cumul repart de 0). Il est compté (`resets`) et contribue 0 — les
 * pertes antérieures au redémarrage dans la fenêtre sont alors inaccessibles
 * (limite inhérente aux compteurs cumulés, résolution = bucket).
 */

/** Échantillon de compteurs cumulés `influxdb_self` (agrégation par bucket). */
export interface InfluxCounterSample {
  /** unix seconds (début du bucket) */
  t: number;
  /** total des lignes abandonnées (monotone) — null = pas de data dans le bucket */
  dropped: number | null;
  /** total des lots d'écriture en échec (monotone) — null = pas de data */
  failedBatches: number | null;
  /** total des lignes écrites (monotone) — null = pas de data */
  flushed: number | null;
}

/** Pertes d'une fenêtre (24 h / 7 j / 30 j) — sommes des hausses de cumulés. */
export interface InfluxLossWindow {
  /** lignes abandonnées sur la fenêtre */
  dropped: number;
  /** lots d'écriture en échec sur la fenêtre */
  failedBatches: number;
  /** lignes écrites sur la fenêtre (flux — pas une perte, ordre de grandeur) */
  flushed: number;
  /** nombre de remises à zéro détectées (redémarrages Prox4u dans la fenêtre) */
  resets: number;
  /** nombre de buckets analysés (0 = aucune donnée) */
  samples: number;
}

/** Clés des fenêtres de pertes (figées — pas de sélection utilisateur). */
export type InfluxLossWindowKey = '24h' | '7d' | '30d';

/** Compteurs d'écriture DEPUIS le démarrage du processus (mémoire — restart = 0). */
export interface InfluxSinceStartupCounters {
  dropped: number;
  failedBatches: number;
  flushed: number;
}

/** Réponse GET /api/influxdb/losses. */
export interface InfluxLossesResponse {
  /** compteurs en mémoire du processus courant (libellé explicite à l'UI). */
  sinceStartup: InfluxSinceStartupCounters;
  /** pertes par fenêtre, calculées depuis `influxdb_self`. */
  windows: Record<InfluxLossWindowKey, InfluxLossWindow>;
  /** 'influx' = données · 'empty' = table absente/vide/indisponible · 'disabled' = InfluxDB off */
  source: 'influx' | 'empty' | 'disabled';
}

/** Fenêtre vide (aucune donnée) — partagée par le calcul et la route. */
export function emptyLossWindow(samples = 0): InfluxLossWindow {
  return { dropped: 0, failedBatches: 0, flushed: 0, resets: 0, samples };
}

/**
 * Somme des hausses de compteurs monotones entre buckets consécutifs.
 *
 * - bucket `null` (pas de data) : sauté — le compteur n'est pas remis à zéro par
 *   un trou de collecte, le delta se calcule jusqu'à la valeur connue suivante ;
 * - hausse (`v >= prev`) : ajoutée à la perte/flux de la fenêtre ;
 * - baisse (`v < prev`) : remise à zéro détectée (redémarrage) — contribut 0 et
 *   `resets` est incrémenté UNE FOIS PAR ÉCHANTILLON (les 3 compteurs repartent
 *   ensemble au même redémarrage — les compter séparément triplerait le compte).
 */
export function computeWindowLoss(samples: InfluxCounterSample[]): InfluxLossWindow {
  const out = emptyLossWindow(samples.length);
  if (samples.length === 0) return out;
  const last: Record<'dropped' | 'failedBatches' | 'flushed', number | null> = {
    dropped: null,
    failedBatches: null,
    flushed: null,
  };
  for (const s of samples) {
    let anyReset = false;
    for (const key of ['dropped', 'failedBatches', 'flushed'] as const) {
      const v = s[key];
      if (v === null) continue;
      const p = last[key];
      if (p !== null) {
        if (v >= p) out[key] += v - p;
        else anyReset = true;
      }
      last[key] = v;
    }
    if (anyReset) out.resets++;
  }
  return out;
}