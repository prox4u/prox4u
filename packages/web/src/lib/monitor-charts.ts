import type { EChartsOption } from 'echarts';
import type { MetricsTimeframe } from '@prox4u/shared';
import type { ChartTheme } from './chart-theme';
import { formatBps } from './utils';

/**
 * Briques communes des onglets Monitor (VM et nœud, inventaire v2) :
 * libellés d'axe, constructeurs d'options ECharts (%, débits) et export CSV.
 */

/** Une série de graphe de monitor (nom, valeurs par point, couleur). */
export interface MonitorSeries {
  name: string;
  data: (number | null)[];
  color: string;
  /** Alpha hexadécimal du dégradé de remplissage — défaut '44'. */
  areaAlpha?: string;
  /** Ligne pointillée fine (G3, GitHub #54 — séries N-1) — pas d'aire. */
  dashed?: boolean;
}

/** Bandes de seuils d'usage (overcommit.json) pour les graphes en %. */
export interface PctBands {
  warnPct: number;
  critPct: number;
}

/**
 * Date + heure COMPLÈTE (jj/mm/aaaa hh:mm:ss) — en-tête des tooltips d'axe.
 * Les axes de catégorie portent des secondes unix brutes : sans ce format,
 * l'en-tête du tooltip affiche le timestamp brut (signalé par l'utilisateur).
 */
export function fullTimeLabel(t: number): string {
  return new Date(t * 1000).toLocaleString('fr-FR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

/**
 * Formatter de tooltip `trigger: 'axis'` : en-tête = date/heure complète
 * (jamais le timestamp unix brut de l'axe de catégorie) + valeurs formatées.
 * Remplace `valueFormatter` dans les versions courantes (opt-in `fullTimeHeader`
 * dans pctOption/rateOption — les versions legacy gardent leur comportement).
 */
export function axisTooltipFormatter(valueFormatter?: (v: unknown) => string): (params: unknown) => string {
  return (params: unknown): string => {
    const arr = Array.isArray(params)
      ? (params as Array<{ axisValue?: unknown; seriesName?: string; value?: unknown; marker?: string }>)
      : [];
    if (arr.length === 0) return '';
    const t = Number(arr[0].axisValue);
    const head = Number.isFinite(t) && t > 0 ? fullTimeLabel(t) : String(arr[0].axisValue ?? '');
    const lines = arr.map((p) => {
      const v = valueFormatter
        ? valueFormatter(p.value)
        : typeof p.value === 'number'
          ? String(p.value)
          : String(p.value ?? '—');
      return `${p.marker ?? ''}${p.seriesName ? `${p.seriesName} : ` : ''}${v}`;
    });
    return `${head}<br/>${lines.join('<br/>')}`;
  };
}

/** Libellé d'axe X selon le timeframe (heure:minute en 1 h / 24 h, jour/mois sinon). */
export function timeLabel(t: number, tf: MetricsTimeframe): string {
  const d = new Date(t * 1000);
  if (tf === '5m' || tf === 'hour' || tf === 'day') {
    return d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  }
  if (tf === 'year' || tf === 'all') {
    return d.toLocaleDateString('fr-FR', { month: '2-digit', year: '2-digit' });
  }
  return d.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit' });
}

/**
 * Graphe en % (axe Y borné 0–100) — CPU / RAM / disque.
 * `bands` ajoute les bandes de seuils d'usage sur la première série (fond très discret).
 */
export function pctOption(
  ct: ChartTheme,
  tf: MetricsTimeframe,
  times: number[],
  series: MonitorSeries[],
  bands?: PctBands,
  opts?: { fullTimeHeader?: boolean; thresholdLines?: boolean },
): EChartsOption {
  const valueFmt = (v: unknown) => (typeof v === 'number' ? `${v.toFixed(1)} %` : String(v));
  return {
    animation: false,
    grid: { top: series.length > 1 ? 32 : 24, right: 16, bottom: 20, left: 36 },
    tooltip: {
      trigger: 'axis',
      backgroundColor: ct.tooltipBg,
      borderColor: ct.tooltipBorder,
      textStyle: { color: ct.tooltipText, fontSize: 11 },
      axisPointer: { type: 'line', lineStyle: { color: ct.axisLine } },
      ...(opts?.fullTimeHeader ? { formatter: axisTooltipFormatter(valueFmt) } : { valueFormatter: valueFmt }),
    },
    legend:
      series.length > 1
        ? {
            top: 0,
            right: 0,
            itemWidth: 12,
            itemHeight: 3,
            textStyle: { color: ct.legend, fontSize: 11 },
            data: series.map((s) => s.name),
          }
        : undefined,
    xAxis: {
      type: 'category',
      boundaryGap: false,
      data: times,
      axisLine: { lineStyle: { color: ct.axisLine } },
      axisTick: { show: false },
      axisLabel: { color: ct.axisLabel, fontSize: 10, formatter: (v: string) => timeLabel(Number(v), tf) },
    },
    yAxis: {
      type: 'value',
      min: 0,
      max: 100,
      axisLabel: { color: ct.axisLabel, fontSize: 10, formatter: '{value} %' },
      splitLine: { lineStyle: { color: ct.splitLine } },
    },
    series: series.map((s, i) => ({
      name: s.name,
      type: 'line',
      smooth: true,
      symbol: 'none',
      data: s.data,
      // G3 (GitHub #54) : séries pointillées fines sans aire (comparaison N-1).
      lineStyle: s.dashed ? { width: 1.5, type: 'dashed' as const, color: s.color } : { width: 2, color: s.color },
      itemStyle: { color: s.color },
      areaStyle: s.dashed
        ? undefined
        : {
            color: {
              type: 'linear',
              x: 0, y: 0, x2: 0, y2: 1,
              colorStops: [
                { offset: 0, color: `${s.color}${s.areaAlpha ?? '44'}` },
                { offset: 1, color: `${s.color}00` },
              ],
            },
          },
      // bandes de seuils d'usage (overcommit.json) — fond très discret
      // + (opt-in `thresholdLines`, G2) lignes pointillées warn/crit étiquetées
      ...(i === 0 && bands
        ? {
            markArea: {
              silent: true,
              data: [
                [{ yAxis: 0, itemStyle: { color: '#10b981', opacity: 0.05 } }, { yAxis: bands.warnPct }],
                [{ yAxis: bands.warnPct, itemStyle: { color: '#f59e0b', opacity: 0.07 } }, { yAxis: bands.critPct }],
                [{ yAxis: bands.critPct, itemStyle: { color: '#ef4444', opacity: 0.08 } }, { yAxis: 100 }],
              ],
            },
            ...(opts?.thresholdLines
              ? {
                  markLine: {
                    silent: true,
                    symbol: 'none',
                    data: [
                      {
                        yAxis: bands.warnPct,
                        lineStyle: { type: 'dashed' as const, color: '#f59e0b', width: 1 },
                        label: { formatter: `warn ${bands.warnPct} %`, color: '#f59e0b', fontSize: 9, position: 'insideEndTop' as const },
                      },
                      {
                        yAxis: bands.critPct,
                        lineStyle: { type: 'dashed' as const, color: '#ef4444', width: 1 },
                        label: { formatter: `crit ${bands.critPct} %`, color: '#ef4444', fontSize: 9, position: 'insideEndTop' as const },
                      },
                    ],
                  },
                }
              : {}),
          }
        : {}),
    })),
  };
}

/** Options communes aux graphes de débit (disque, réseau) : axe Y en o/s ou bits/s + légende. */
export function rateOption(
  ct: ChartTheme,
  tf: MetricsTimeframe,
  times: number[],
  series: MonitorSeries[],
  opts?: { fullTimeHeader?: boolean },
): EChartsOption {
  const valueFmt = (v: unknown) => (typeof v === 'number' ? formatBps(v) : String(v));
  return {
    animation: false,
    grid: { top: 32, right: 16, bottom: 20, left: 56 },
    tooltip: {
      trigger: 'axis',
      backgroundColor: ct.tooltipBg,
      borderColor: ct.tooltipBorder,
      textStyle: { color: ct.tooltipText, fontSize: 11 },
      axisPointer: { type: 'line', lineStyle: { color: ct.axisLine } },
      ...(opts?.fullTimeHeader ? { formatter: axisTooltipFormatter(valueFmt) } : { valueFormatter: valueFmt }),
    },
    legend: {
      top: 0,
      right: 0,
      itemWidth: 12,
      itemHeight: 3,
      textStyle: { color: ct.legend, fontSize: 11 },
      data: series.map((s) => s.name),
    },
    xAxis: {
      type: 'category',
      boundaryGap: false,
      data: times,
      axisLine: { lineStyle: { color: ct.axisLine } },
      axisTick: { show: false },
      axisLabel: { color: ct.axisLabel, fontSize: 10, formatter: (v: string) => timeLabel(Number(v), tf) },
    },
    yAxis: {
      type: 'value',
      axisLabel: { color: ct.axisLabel, fontSize: 10, formatter: (v: number) => formatBps(v) },
      splitLine: { lineStyle: { color: ct.splitLine } },
    },
    series: series.map((s) => ({
      name: s.name,
      type: 'line',
      smooth: true,
      symbol: 'none',
      data: s.data,
      lineStyle: { width: 2, color: s.color },
      itemStyle: { color: s.color },
      areaStyle: {
        color: {
          type: 'linear',
          x: 0, y: 0, x2: 0, y2: 1,
          colorStops: [
            { offset: 0, color: `${s.color}${s.areaAlpha ?? '44'}` },
            { offset: 1, color: `${s.color}00` },
          ],
        },
      },
    })),
  };
}

/** Téléchargement CSV — BOM UTF-8 + échappement des séparateurs (« " ; nouvelle ligne). */
export function downloadCsvFile(filename: string, header: string[], rows: string[][]): void {
  const esc = (s: string) => (/[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  const csv = [header, ...rows].map((l) => l.map(esc).join(',')).join('\n');
  const url = URL.createObjectURL(new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}
