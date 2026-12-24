import { CapacityForecast, CapacityMetric } from './types.js';

export interface RegressionResult {
  /** pente (unités de y par unité de x) */
  slope: number;
  intercept: number;
  /**
   * Coefficient de détermination R² ∈ [0, 1] — part de la variation de y
   * expliquée par la droite. 1 = ajustement parfait, 0 = la droite n'explique
   * rien (données bruitées). 0 quand la variance de y est nulle (série plate,
   * aucune variation à expliquer).
   */
  r2: number;
}

/** Régression linéaire par moindres carrés (avec R²). */
export function linearRegression(points: { x: number; y: number }[]): RegressionResult {
  const n = points.length;
  if (n < 2) return { slope: 0, intercept: points[0]?.y ?? 0, r2: 0 };

  let sx = 0;
  let sy = 0;
  let sxy = 0;
  let sxx = 0;
  for (const p of points) {
    sx += p.x;
    sy += p.y;
    sxy += p.x * p.y;
    sxx += p.x * p.x;
  }
  const denom = n * sxx - sx * sx;
  if (denom === 0) return { slope: 0, intercept: sy / n, r2: 0 };
  const slope = (n * sxy - sx * sy) / denom;
  const intercept = (sy - slope * sx) / n;

  // R² = 1 − SS_res / SS_tot (SS_tot = variance de y × n).
  const yMean = sy / n;
  let ssRes = 0;
  let ssTot = 0;
  for (const p of points) {
    const fit = slope * p.x + intercept;
    ssRes += (p.y - fit) ** 2;
    ssTot += (p.y - yMean) ** 2;
  }
  const r2 = ssTot === 0 ? 0 : clamp(1 - ssRes / ssTot, 0, 1);
  return { slope, intercept, r2 };
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/**
 * Garde-fous de fiabilité d'une projection (GitHub #43) — anti faux positifs :
 * une simple régression linéaire sur des données bruitées ou plates peut
 * annoncer une saturation fictive (« dans 12 jours » alors que la courbe ne
 * monte jamais). On n'affiche ETA + projection que si la tendance est CRÉDIBLE :
 *
 * - R² ≥ 0.5 — la droite explique au moins la moitié de la variation (sinon
 *   séries trop bruitées → projection non fiable) ;
 * - pente ≥ 1 %/jour RELATIVE à la valeur courante (0.01 × max(last, 1)) —
 *   sinon la croissance est trop faible pour déclencher une alerte utile
 *   (une montée de 0,1 pt/jour sur 60 % n'annonce rien de concret).
 */
export const FORECAST_MIN_R2 = 0.5;
export const FORECAST_MIN_SLOPE_RATIO = 0.01;

/** La tendance est-elle assez crédible pour afficher une projection ? */
export function forecastReliable(r2: number, slope: number, last: number): boolean {
  if (r2 < FORECAST_MIN_R2) return false;
  return slope >= FORECAST_MIN_SLOPE_RATIO * Math.max(last, 1);
}

/**
 * Prévision de saturation à partir d'une série de moyennes journalières
 * exprimées en % de la capacité.
 *
 * - régression linéaire (moindres carrés) sur les 30 derniers jours
 * - jours avant seuil = (seuil − valeur courante) / pente  (null si pente ≤ 0)
 * - projection : 30 jours, bornée à [0, 100]
 * - GARDE-FOU (GitHub #43) : si la tendance n'est pas fiable (R² < 0.5 ou
 *   pente < 1 %/jour relative), `reliable: false` + daysTo80/90 null +
 *   projection vide — pas d'ETA inventé sur des données bruitées/plates.
 * - PLATEAU RÉTENTION (BKP-F) : si `plateauPct` (empreinte stable en % de la
 *   capacité — cf. retention.ts) est fourni et SOUS le seuil de 90 %, la
 *   saturation n'arrivera jamais → `cappedByRetention: true`, `daysTo90` null,
 *   projection aplatie au plateau. L'énoncé « plafonné » vient de la politique
 *   de prune mesurée (pas de la régression) → `reliable: true` même si la
 *   tendance ne passe pas les garde-fous — mais aucune ETA inventée (`daysTo80`
 *   null tant que le plateau est sous 80 % ou la tendance non fiable).
 */
export function buildForecast(
  metric: CapacityMetric,
  dailyHistory: { time: number; value: number }[],
  now: number = Date.now(),
  /** Empreinte stable (% capacité) — borne de plateau BKP-F ; null/absent = pas de modèle de rétention. */
  plateauPct?: number | null,
): CapacityForecast {
  if (dailyHistory.length < 7) {
    return {
      metric,
      insufficientData: true,
      reliable: true,
      history: dailyHistory,
      slopePerDay: 0,
      daysTo80: null,
      daysTo90: null,
      projection: [],
      cappedByRetention: false,
      steadyStatePct: null,
    };
  }

  const points = dailyHistory.map((p, i) => ({ x: i, y: p.value }));
  const { slope, r2 } = linearRegression(points);
  const last = dailyHistory.length > 0 ? dailyHistory[dailyHistory.length - 1].value : 0;

  const daysTo = (threshold: number): number | null => {
    if (slope <= 0.001) return null;
    const d = (threshold - last) / slope;
    return d < 0 ? null : Math.round(d);
  };

  // BKP-F — plateau de rétention SOUS le seuil de 90 % : saturation impossible.
  const capped = plateauPct != null && plateauPct < 90;
  if (capped) {
    const regOk = forecastReliable(r2, slope, last);
    const lastTime = dailyHistory.length > 0 ? dailyHistory[dailyHistory.length - 1].time : now;
    const daySec = 86_400;
    return {
      metric,
      insufficientData: false,
      // L'énoncé « plafonné par la rétention » est fiable (politique mesurée) —
      // indépendamment des garde-fous de régression (conservés pour la courbe).
      reliable: true,
      history: dailyHistory,
      slopePerDay: Math.round(slope * 1000) / 1000,
      // daysTo80 : seulement si le plateau est AU-DESSUS de 80 % (le cap ne
      // l'empêche pas d'être franchi) ET la tendance fiable (sinon pas d'ETA).
      daysTo80: regOk && plateauPct! >= 80 ? daysTo(80) : null,
      daysTo90: null, // jamais atteinte — plafonné par la rétention
      // Courbe : seulement si la tendance est fiable — aplatie au plateau
      // (la volumétrie ne peut pas dépasser l'empreinte stable).
      projection: regOk
        ? Array.from({ length: 30 }, (_, i) => ({
            time: lastTime + (i + 1) * daySec,
            value: Math.round(clamp(last + slope * (i + 1), 0, plateauPct!) * 10) / 10,
          }))
        : [],
      cappedByRetention: true,
      steadyStatePct: plateauPct!,
    };
  }

  // Garde-fou : tendance pas fiable → pas d'ETA, pas de projection.
  const reliable = forecastReliable(r2, slope, last);
  if (!reliable) {
    return {
      metric,
      insufficientData: false,
      reliable: false,
      history: dailyHistory,
      slopePerDay: Math.round(slope * 1000) / 1000,
      daysTo80: null,
      daysTo90: null,
      projection: [],
      cappedByRetention: false,
      steadyStatePct: plateauPct ?? null,
    };
  }

  const lastTime = dailyHistory.length > 0 ? dailyHistory[dailyHistory.length - 1].time : now;
  const daySec = 86_400;
  const projection = Array.from({ length: 30 }, (_, i) => ({
    time: lastTime + (i + 1) * daySec,
    value: Math.round(clamp(last + slope * (i + 1), 0, 100) * 10) / 10,
  }));

  return {
    metric,
    insufficientData: false,
    reliable: true,
    history: dailyHistory,
    slopePerDay: Math.round(slope * 1000) / 1000,
    daysTo80: daysTo(80),
    daysTo90: daysTo(90),
    projection,
    cappedByRetention: false,
    steadyStatePct: plateauPct ?? null,
  };
}
