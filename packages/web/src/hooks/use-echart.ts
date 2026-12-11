import { useEffect, useRef } from 'react';
import * as echarts from 'echarts';
import { useTheme } from '../store/theme';

/**
 * Mini-wrapper ECharts : init paresseux (le div peut apparaître après le mount),
 * met à jour l'option, gère le resize via ResizeObserver (nécessaire quand un
 * bloc est redimensionné par react-grid-layout) + dispose.
 *
 * Drag-to-zoom (issue #36, piste G1 « reprise PegaProx ») : tout graphique avec
 * un axe x se voit injecter un `dataZoom` — `inside` (molette = zoom, glisser =
 * pan) **+** `slider` (barre visible en bas = vue d'ensemble « toute la période +
 * fenêtre »), synchronisés par ECharts. Les jauges (pas d'`xAxis`) et les options
 * portant déjà un `dataZoom` sont laissées telles quelles.
 *
 * Mise à jour SANS clignotement : les snapshots live (WS ~5 s) reconstruisent
 * l'`option` à chaque tick. Un `setOption(option, true)` (notMerge) détruirait
 * puis recréerait TOUT — séries, axes ET le slider dataZoom — à chaque refresh →
 * clignotement. On procède donc ainsi :
 *   - **fusion** (`setOption(option, false)`) quand la « structure » (types et
 *     nombre de séries, types d'axes) est inchangée : ECharts met à jour en place,
 *     le slider est PRÉSERVÉ (pas de recreation → pas de clignotement) et la
 *     fenêtre de zoom de l'utilisateur survit ;
 *   - **notMerge** (reconstruction complète) uniquement au premier rendu et quand
 *     la structure change (ex. nombre de séries) — la fusion laisserait sinon des
 *     séries fantômes (vérifié : ECharts 6 ne retire pas une série en fusion).
 * La fenêtre de zoom est de toute façon ré-injectée (`withTimeZoom` relit
 * `start`/`end` courants) pour traverser les notMerge.
 */

/** Hauteur + décalage bas du slider injecté (px). */
const ZOOM_SLIDER_HEIGHT = 26;
const ZOOM_SLIDER_BOTTOM = 4;
/** Place à réserver en bas de la grille pour le slider + les labels de l'axe x (px). */
const ZOOM_RESERVE = ZOOM_SLIDER_HEIGHT + ZOOM_SLIDER_BOTTOM + 18;

/**
 * Injecte le `dataZoom` (inside + slider) dans une option de graphique possédant
 * un axe x, en préservant la fenêtre de zoom courante (start/end en %) pour qu'un
 * `notMerge` (changement de structure) ne la réinitialise pas — en fusion, ECharts
 * la conserve de toute façon. Renvoie l'option inchangée si pas d'`xAxis` (jauges,
 * camemberts…) ou si un `dataZoom` est déjà présent (géré par l'appelant).
 */
function withTimeZoom(
  option: echarts.EChartsOption,
  chart: echarts.ECharts | null,
  dark: boolean,
): echarts.EChartsOption {
  if (!option.xAxis || option.dataZoom) return option;

  // Fenêtre de zoom courante (start/end en %) — préservée à travers notMerge.
  const prev = chart?.getOption() as { dataZoom?: Array<{ start?: number; end?: number }> } | undefined;
  const prevZoom = Array.isArray(prev?.dataZoom) ? prev.dataZoom[0] : undefined;
  const start = typeof prevZoom?.start === 'number' ? prevZoom.start : 0;
  const end = typeof prevZoom?.end === 'number' ? prevZoom.end : 100;

  // Réserver la place du slider : on relève `grid.bottom` si besoin (sinon la bar
  // chevaucherait les labels de l'axe x). Seulement si `grid` est un objet simple
  // avec un `bottom` numérique ou absent (on ne touche pas aux pourcentages/tableaux).
  let grid = option.grid;
  if (grid && !Array.isArray(grid)) {
    const b = (grid as { bottom?: unknown }).bottom;
    if (b === undefined || typeof b === 'number') {
      const cur = typeof b === 'number' ? b : 20;
      if (cur < ZOOM_RESERVE) grid = { ...(grid as object), bottom: ZOOM_RESERVE } as typeof grid;
    }
  }

  // Slider discret, harmonisé avec le thème clair/sombre. `showDetail: false` :
  // pas de libellé de valeur au glisser (l'axe x est souvent catégoriel → la valeur
  // brute serait illisible) ; le tooltip du graphique donne déjà l'horodatage.
  const dataZoom = [
    { type: 'inside', xAxisIndex: 0, start, end },
    {
      type: 'slider',
      xAxisIndex: 0,
      start,
      end,
      height: ZOOM_SLIDER_HEIGHT,
      bottom: ZOOM_SLIDER_BOTTOM,
      showDetail: false,
      borderColor: 'transparent',
      backgroundColor: 'transparent',
      fillerColor: dark ? 'rgba(96,165,250,0.16)' : 'rgba(59,130,246,0.12)',
      dataBackgroundColor: dark ? 'rgba(148,163,184,0.25)' : 'rgba(107,114,128,0.18)',
      handleStyle: { color: dark ? '#94a3b8' : '#6b7280', borderColor: 'transparent' },
      moveHandleStyle: { color: dark ? 'rgba(148,163,184,0.5)' : 'rgba(107,114,128,0.4)' },
      emphasis: { handleStyle: { color: dark ? '#cbd5e1' : '#374151' } },
      textStyle: { color: dark ? '#94a3b8' : '#6b7280', fontSize: 9 },
    },
  ] as echarts.EChartsOption['dataZoom'];

  return { ...option, grid, dataZoom };
}

/**
 * Signature « structure » d'une option : types et nombre de séries + types d'axes.
 * Deux options de même signature ne diffèrent que par leurs VALEURS (données,
 * couleurs, positions de markLine/markArea) → mise à jour en fusion, sans
 * reconstruction (le slider dataZoom est préservé → pas de clignotement). Une
 * signature différente (ex. nombre de séries modifié) exige un notMerge : la
 * fusion ne saurait retirer une série (série fantôme, vérifié sur ECharts 6).
 */
function structureSignature(option: echarts.EChartsOption): string {
  const typeOf = (v: unknown): string => {
    if (v && typeof v === 'object' && 'type' in v) {
      const t = (v as { type?: unknown }).type;
      if (typeof t === 'string') return t;
    }
    return '?';
  };
  const series = Array.isArray(option.series) ? option.series : option.series ? [option.series] : [];
  const seriesSig = series.map(typeOf).join(',');
  const axisSig = (a: unknown): string => {
    if (!a) return 'none';
    return (Array.isArray(a) ? a : [a]).map(typeOf).join(',');
  };
  return `${seriesSig}|x:${axisSig(option.xAxis)}|y:${axisSig(option.yAxis)}`;
}

export function useEChart(option: echarts.EChartsOption | null): React.RefObject<HTMLDivElement> {
  const ref = useRef<HTMLDivElement>(null);
  const chartRef = useRef<echarts.ECharts | null>(null);
  const sigRef = useRef<string | null>(null);
  const dark = useTheme((s) => s.theme === 'dark');

  useEffect(() => {
    if (!option || !ref.current) return;
    // Le div peut avoir été REMONTÉ entre-temps (ex. squelette pendant un fetch,
    // puis retour du tracé) : l'instance ECharts serait alors liée à un div
    // détaché — on la ré-inite sur le div courant.
    if (!chartRef.current || chartRef.current.getDom() !== ref.current) {
      chartRef.current?.dispose();
      chartRef.current = echarts.init(ref.current);
      sigRef.current = null; // instance neuve → premier setOption en notMerge
    }
    const chart = chartRef.current;
    const next = withTimeZoom(option, chart, dark);
    const sig = structureSignature(next);
    // notMerge uniquement au premier rendu / changement de structure ; fusion
    // sinon → le slider dataZoom est préservé (pas de clignotement sur les
    // rafraîchissements live) et la fenêtre de zoom survit.
    const notMerge = sigRef.current !== sig;
    chart.setOption(next, notMerge);
    sigRef.current = sig;
  }, [option, dark]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => chartRef.current?.resize());
    ro.observe(el);
    return () => {
      ro.disconnect();
      chartRef.current?.dispose();
      chartRef.current = null;
    };
  }, []);

  return ref;
}
