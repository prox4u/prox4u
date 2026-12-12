/**
 * Sparkline — micro-graphique SVG natif (zéro dépendance, piste G4 du backlog
 * « pistes PegaProx » en clean-room, GitHub #63 ; polish option A validé
 * 2026-12-12, GitHub #64).
 *
 * Rendu : **courbe lissée** par cubique MONOTONE (Fritsch–Carlson — pas
 * d'overshoot, la courbe ne « invente » pas de creux/creux entre deux points),
 * **remplissage** dégradé sous chaque run de valeurs mesurées, **ponts
 * pointillés** à travers les trous `null` (solide = mesuré, pointillé =
 * interpolé — jamais de valeur inventée), point sur la dernière valeur connue.
 * Autoscale avec plancher `minRange` (évite la ligne plate AND le rendu
 * « pics » quand la série est quasi constante). Couleur par défaut =
 * `currentColor` (teinter via une classe Tailwind sur un span parent — cf.
 * node-matrix-card). En production (agent continu) les runs sont quasi
 * continus ; en labo (données éparses) les ponts pointillés dominent — c'est
 * le comportement honnête.
 */

export interface SparklineProps {
  /** Valeurs de la série ; `null` = trou (pont pointillé, pas de valeur inventée). */
  values: (number | null)[];
  width?: number;
  height?: number;
  /** Couleur CSS (défaut currentColor). */
  color?: string;
  strokeWidth?: number;
  /** Plancher de range visible : étend min/max si la série est plus plate. */
  minRange?: number;
  className?: string;
  /** Tooltip natif (élément <title> SVG). */
  title?: string;
  /** Libellé accessible (sans lui, le SVG est masqué de l'arbre a11y). */
  ariaLabel?: string;
}

interface Pt {
  x: number;
  y: number;
}

/**
 * Cubique monotone (Fritsch–Carlson) : tangentes pondérées + limitation
 * |m| ≤ 3·min(|d|) et cercle de compatibilité a²+b² ≤ 9 → aucune oscillation
 * entre deux points (contrairement à une catmull-rom libre). x strictement
 * croisé (grille de créneaux).
 */
function monotonePath(pts: Pt[]): string {
  const n = pts.length;
  if (n < 2) return '';
  if (n === 2) return `M${f(pts[0].x)},${f(pts[0].y)}L${f(pts[1].x)},${f(pts[1].y)}`;
  const d: number[] = [];
  for (let i = 0; i < n - 1; i++) d.push((pts[i + 1].y - pts[i].y) / (pts[i + 1].x - pts[i].x));
  const m: number[] = new Array(n);
  m[0] = d[0];
  m[n - 1] = d[n - 2];
  for (let i = 1; i < n - 1; i++) {
    if (d[i - 1] * d[i] <= 0) {
      m[i] = 0; // extremum local → tangente plate
      continue;
    }
    const h1 = pts[i].x - pts[i - 1].x;
    const h2 = pts[i + 1].x - pts[i].x;
    m[i] = (3 * (h1 + h2)) / ((2 * h2 + h1) / d[i - 1] + (h2 + 2 * h1) / d[i]);
  }
  // Limitation de l'overshoot (cercle de compatibilité Fritsch-Carlson).
  for (let i = 0; i < n - 1; i++) {
    if (d[i] === 0) {
      m[i] = 0;
      m[i + 1] = 0;
      continue;
    }
    const a = m[i] / d[i];
    const b = m[i + 1] / d[i];
    const s = a * a + b * b;
    if (s > 9) {
      const tau = 3 / Math.sqrt(s);
      m[i] = tau * a * d[i];
      m[i + 1] = tau * b * d[i];
    }
  }
  let path = `M${f(pts[0].x)},${f(pts[0].y)}`;
  for (let i = 0; i < n - 1; i++) {
    const dx = (pts[i + 1].x - pts[i].x) / 3;
    path += `C${f(pts[i].x + dx)},${f(pts[i].y + m[i] * dx)} ${f(pts[i + 1].x - dx)},${f(pts[i + 1].y - m[i + 1] * dx)} ${f(pts[i + 1].x)},${f(pts[i + 1].y)}`;
  }
  return path;
}

function f(v: number): string {
  return v.toFixed(2);
}

export function Sparkline({
  values,
  width = 72,
  height = 18,
  color = 'currentColor',
  strokeWidth = 1.5,
  minRange = 25,
  className,
  title,
  ariaLabel,
}: SparklineProps) {
  const nums = values.filter((v): v is number => v != null && Number.isFinite(v));
  if (nums.length === 0) return null;

  // Autoscale + plancher anti-ligne plate / anti-pics (série quasi constante).
  let min = Math.min(...nums);
  let max = Math.max(...nums);
  if (max - min < minRange) {
    const mid = (min + max) / 2;
    min = mid - minRange / 2;
    max = mid + minRange / 2;
  }
  const pad = strokeWidth;
  const x = (i: number) => (values.length <= 1 ? width / 2 : 1 + (i / (values.length - 1)) * (width - 2));
  const y = (v: number) => {
    const c = Math.min(max, Math.max(min, v));
    return height - pad - ((c - min) / (max - min)) * (height - 2 * pad);
  };

  // Runs de valeurs non null (un run = un segment continu mesuré).
  const runs: { pts: Pt[]; first: number; last: number }[] = [];
  let cur: Pt[] = [];
  let first = -1;
  values.forEach((v, i) => {
    if (v == null || !Number.isFinite(v)) {
      if (cur.length > 0) runs.push({ pts: cur, first, last: i - 1 });
      cur = [];
      first = -1;
      return;
    }
    if (cur.length === 0) first = i;
    cur.push({ x: x(i), y: y(v) });
  });
  if (cur.length > 0) runs.push({ pts: cur, first, last: values.length - 1 });

  const baseline = height - 0.5;
  // Dernière valeur connue (repère « où on en est »).
  let lastIdx = -1;
  for (let i = values.length - 1; i >= 0; i--) {
    const v = values[i];
    if (v != null && Number.isFinite(v)) {
      lastIdx = i;
      break;
    }
  }

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      className={className}
      role="img"
      aria-label={ariaLabel}
      aria-hidden={ariaLabel || title ? undefined : true}
      data-sparkline=""
    >
      {title ? <title>{title}</title> : null}
      {/* Aire sous chaque run mesuré (opacité faible — fond de tendance). */}
      {runs.map((run, i) =>
        run.pts.length >= 2 ? (
          <path
            key={`a${i}`}
            d={`${monotonePath(run.pts)}L${f(run.pts[run.pts.length - 1].x)},${f(baseline)}L${f(run.pts[0].x)},${f(baseline)}Z`}
            fill={color}
            fillOpacity={0.15}
            stroke="none"
          />
        ) : null,
      )}
      {/* Ponts pointillés entre runs consécutifs (trou = interpolé, pas mesuré). */}
      {runs.slice(1).map((run, i) => {
        const prev = runs[i];
        const a = prev.pts[prev.pts.length - 1];
        const b = run.pts[0];
        return (
          <line
            key={`b${i}`}
            x1={f(a.x)}
            y1={f(a.y)}
            x2={f(b.x)}
            y2={f(b.y)}
            stroke={color}
            strokeWidth={strokeWidth * 0.75}
            strokeDasharray="2 3"
            strokeOpacity={0.45}
            strokeLinecap="round"
          />
        );
      })}
      {/* Courbes lissées (monotones) des runs mesurés. */}
      {runs.map((run, i) =>
        run.pts.length >= 2 ? (
          <path
            key={`l${i}`}
            d={monotonePath(run.pts)}
            fill="none"
            stroke={color}
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        ) : (
          // Run isolé (point seul) : petit point — pas de segment inventé.
          <circle key={`p${i}`} cx={f(run.pts[0].x)} cy={f(run.pts[0].y)} r={strokeWidth * 0.8} fill={color} />
        ),
      )}
      {/* Point sur la dernière valeur connue. */}
      {lastIdx >= 0 ? <circle cx={f(x(lastIdx))} cy={f(y(values[lastIdx]!))} r={strokeWidth} fill={color} /> : null}
    </svg>
  );
}