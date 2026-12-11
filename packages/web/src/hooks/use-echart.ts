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
 * fenêtre »), synchronisés par ECharts. La fenêtre de zoom de l'utilisateur est
 * PRÉSERVÉE à travers les mises à jour live : le hook fait `setOption(option, true)`
 * (notMerge) qui réinitialiserait sinon le zoom à chaque rafraîchissement — on
 * relit donc `start`/`end` courants avant de les ré-injecter. Les jauges (pas
 * d'`xAxis`) et les options portant déjà un `dataZoom` sont laissées telles quelles.
 */

/** Hauteur + décalage bas du slider injecté (px). */
const ZOOM_SLIDER_HEIGHT = 16;
const ZOOM_SLIDER_BOTTOM = 4;
/** Place à réserver en bas de la grille pour le slider + les labels de l'axe x (px). */
const ZOOM_RESERVE = ZOOM_SLIDER_HEIGHT + ZOOM_SLIDER_BOTTOM + 18;

/**
 * Injecte le `dataZoom` (inside + slider) dans une option de graphique possédant
 * un axe x, en préservant la fenêtre de zoom courante (start/end en %) pour que
 * les mises à jour live (`setOption(option, true)` = notMerge) ne le réinitialisent
 * pas. Renvoie l'option inchangée si pas d'`xAxis` (jauges, camemberts…) ou si un
 * `dataZoom` est déjà présent (géré par l'appelant).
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

export function useEChart(option: echarts.EChartsOption | null): React.RefObject<HTMLDivElement> {
  const ref = useRef<HTMLDivElement>(null);
  const chartRef = useRef<echarts.ECharts | null>(null);
  const dark = useTheme((s) => s.theme === 'dark');

  useEffect(() => {
    if (!option || !ref.current) return;
    // Le div peut avoir été REMONTÉ entre-temps (ex. squelette pendant un fetch,
    // puis retour du tracé) : l'instance ECharts serait alors liée à un div
    // détaché — on la ré-inite sur le div courant.
    if (!chartRef.current || chartRef.current.getDom() !== ref.current) {
      chartRef.current?.dispose();
      chartRef.current = echarts.init(ref.current);
    }
    chartRef.current.setOption(withTimeZoom(option, chartRef.current, dark), true);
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
