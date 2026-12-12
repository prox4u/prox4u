/**
 * Sparkline — micro-graphique SVG natif (zéro dépendance, piste G4 du backlog
 * « pistes PegaProx » en clean-room, GitHub #63). Polyline avec segments coupés
 * aux trous `null` (jamais de valeur inventée), autoscale avec plancher
 * `minRange` (évite la ligne plate quand la série est presque constante),
 * point sur la dernière valeur connue. Couleur par défaut = `currentColor`
 * (teinter via une classe Tailwind sur un span parent — cf. node-matrix-card).
 */

export interface SparklineProps {
  /** Valeurs de la série ; `null` = trou (le segment se coupe). */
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

export function Sparkline({
  values,
  width = 56,
  height = 16,
  color = 'currentColor',
  strokeWidth = 1.5,
  minRange = 5,
  className,
  title,
  ariaLabel,
}: SparklineProps) {
  const nums = values.filter((v): v is number => v != null && Number.isFinite(v));
  if (nums.length === 0) return null;

  // Autoscale + plancher anti-ligne plate (série quasi constante → on élargit).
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

  // Segments : une polyline par run de valeurs non null (coupure aux trous).
  const segs: string[] = [];
  let cur: string[] = [];
  values.forEach((v, i) => {
    if (v == null || !Number.isFinite(v)) {
      if (cur.length > 0) segs.push(cur.join(' '));
      cur = [];
      return;
    }
    cur.push(`${cur.length === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(v).toFixed(1)}`);
  });
  if (cur.length > 0) segs.push(cur.join(' '));

  // Point sur la dernière valeur connue (repère visuel « où on en est »).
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
      {segs.map((d, i) => (
        <path key={i} d={d} fill="none" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
      ))}
      {lastIdx >= 0 ? (
        <circle cx={x(lastIdx)} cy={y(values[lastIdx]!)} r={strokeWidth} fill={color} />
      ) : null}
    </svg>
  );
}