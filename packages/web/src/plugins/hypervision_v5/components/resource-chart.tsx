import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { EChartsOption } from 'echarts';
import type { KpiSummary, MetricsTimeframe, Severity } from '@prox4u/shared';
import { computeOvercommit, usageSeverity } from '@prox4u/shared';
import { Card, CardContent, CardHeader, CardTitle } from '../../../components/ui/card';
import { Skeleton } from '../../../components/ui/skeleton';
import { useEChart } from '../../../hooks/use-echart';
import { useOvercommitConfig } from '../../../core/data/use-endpoint';
import { useTheme } from '../../../store/theme';
import { chartTheme } from '../../../lib/chart-theme';
import { axisTooltipFormatter } from '../../../lib/monitor-charts';
import { fetchMetrics } from '../../../core/api/apiClient';
import { RangeSelector } from '../../../core/widgets/range-selector';
import type { MetricsResponse } from '../../../core/api/types';

export type ResourceMetric = 'cpu' | 'ram' | 'storage';

/** Couleur d'aire = sévérité de l'usage courant (code couleur 🟢🟠🔴 cohérent). */
const SEV_COLOR: Record<Severity, string> = { ok: '#10b981', warn: '#f59e0b', crit: '#ef4444' };
/** Ligne d'allocation : indigo pointillés (distingue l'alloué de l'usage réel). */
const ALLOC_COLOR = '#6366f1';
/** Ligne N-1 (G3, GitHub #54) : gris pointillés (période précédente). */
const PREV_COLOR = '#94a3b8';

function timeLabel(t: number, tf: MetricsTimeframe): string {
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
 * Graphe ressource (7 jours) :
 * - aire = usage réel (couleur = sévérité de l'usage courant) ;
 * - ligne pointillée indigo = allocation % (alloué / physique) ;
 * - bandes de fond = seuils d'usage d'overcommit.json.
 * `endpointId` absent → agrégat de tous les endpoints (vue d'ensemble).
 *
 * `ResourceChartBody` = corps de carte (graphe seul) — utilisé par la vue
 * d'ensemble v2 (grille personnalisable : la frame fournit en-tête/drag) ;
 * l'échelle de temps peut être PILOTÉE par la page (`timeframe` → sélecteur
 * dans l'en-tête du widget, à hauteur du bouton export), sinon état interne
 * + pastille overlay (carte autonome).
 * `ResourceChart` = carte complète (en-tête + corps) — page détail endpoint.
 *
 * `kpis` optionnel : vue d'ensemble avec un cluster sélectionné mais sans
 * snapshot (endpoint en erreur) → pas de valeur courante ni de ligne
 * d'allocation (jamais de valeur inventée), couleur neutre.
 */
export function ResourceChartBody({ metric, endpointId, kpis, timeframe }: {
  metric: ResourceMetric;
  endpointId?: string;
  kpis?: KpiSummary | null;
  /** Échelle pilotée par la page (sélecteur en en-tête de widget) — absente → état interne + overlay. */
  timeframe?: MetricsTimeframe;
}) {
  const { t } = useTranslation();
  const theme = useTheme((s) => s.theme);
  const config = useOvercommitConfig();
  const [data, setData] = useState<MetricsResponse | null>(null);
  const [internalTf, setInternalTf] = useState<MetricsTimeframe>('week');
  // Comparaison N-1 (G3, GitHub #54) — toggle par widget (non persisté au lot 1).
  const [compareOn, setCompareOn] = useState(false);
  const controlled = timeframe !== undefined;
  const tf = controlled ? timeframe : internalTf;

  useEffect(() => {
    let cancelled = false;
    fetchMetrics(tf, endpointId ?? 'all', undefined, compareOn)
      .then((d) => {
        if (!cancelled) setData(d);
      })
      .catch((err) => console.warn('chargement graphe ressource en échec', err));
    return () => {
      cancelled = true;
    };
  }, [endpointId, tf, compareOn]);

  const ct = chartTheme(theme);
  const current = kpis ? resourceCurrent(metric, kpis) : null;
  const sev: Severity = current === null ? 'ok' : usageSeverity(current, config);

  /** Allocation % (alloué / physique) — canon computeOvercommit() ; null si non applicable. */
  const allocPct = useMemo(() => {
    if (!kpis) return null;
    const report = computeOvercommit(kpis, config);
    const ratio = metric === 'cpu' ? report.cpu.ratio : metric === 'ram' ? report.ram.ratio : report.disk.ratio;
    return ratio === null ? null : ratio * 100;
  }, [metric, kpis, config]);

  const option = useMemo<EChartsOption | null>(() => {
    if (!data || data.points.length === 0) return null;
    const times = data.points.map((p) => p.time);
    const values = data.points.map((p) => (metric === 'cpu' ? p.cpuPct : metric === 'ram' ? p.ramPct : p.storagePct));
    const color = SEV_COLOR[sev];
    // Comparaison N-1 (G3, GitHub #54) — série précédente alignée (pointillés
    // gris, sans aire) ; null par bucket conservé (trou = pas de point).
    const prevValues =
      data.prevPoints?.map((p) => (p ? (metric === 'cpu' ? p.cpuPct : metric === 'ram' ? p.ramPct : p.storagePct) : null)) ??
      null;
    return {
      animation: false,
      grid: { top: 24, right: 16, bottom: 20, left: 36 },
      tooltip: {
        trigger: 'axis',
        backgroundColor: ct.tooltipBg,
        borderColor: ct.tooltipBorder,
        textStyle: { color: ct.tooltipText, fontSize: 11 },
        axisPointer: { type: 'line', lineStyle: { color: ct.axisLine } },
        formatter: axisTooltipFormatter((v) => (typeof v === 'number' ? `${v.toFixed(1)} %` : String(v))),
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
        min: 0,
        max: 100,
        axisLabel: { color: ct.axisLabel, fontSize: 10, formatter: '{value} %' },
        splitLine: { lineStyle: { color: ct.splitLine } },
      },
      series: [
        {
          name: t(`metrics.${metric === 'storage' ? 'disk' : metric}`),
          type: 'line',
          smooth: true,
          symbol: 'none',
          data: values,
          lineStyle: { width: 2, color },
          itemStyle: { color },
          areaStyle: {
            color: {
              type: 'linear',
              x: 0, y: 0, x2: 0, y2: 1,
              colorStops: [
                { offset: 0, color: `${color}55` },
                { offset: 1, color: `${color}00` },
              ],
            },
          },
          // bandes de seuils d'usage (overcommit.json) — fond très discret
          markArea: {
            silent: true,
            data: [
              [{ yAxis: 0, itemStyle: { color: '#10b981', opacity: 0.05 } }, { yAxis: config.usage.warnPct }],
              [{ yAxis: config.usage.warnPct, itemStyle: { color: '#f59e0b', opacity: 0.07 } }, { yAxis: config.usage.critPct }],
              [{ yAxis: config.usage.critPct, itemStyle: { color: '#ef4444', opacity: 0.08 } }, { yAxis: 100 }],
            ],
          },
          // lignes de référence (G2) : allocation (pointillés indigo, bornée à
          // l'axe si > 100 %) + seuils d'usage overcommit.json warn/crit (pointillés
          // ambre/rouge étiquetés) — même palette que les bandes markArea.
          markLine: {
            silent: true,
            symbol: 'none',
            data: [
              ...(allocPct !== null
                ? [
                    {
                      yAxis: Math.min(allocPct, 99),
                      lineStyle: { type: 'dashed' as const, color: ALLOC_COLOR, width: 1.5 },
                      label: {
                        formatter: `${t('res.alloc')} ${Math.round(allocPct)} %`,
                        color: ALLOC_COLOR,
                        fontSize: 10,
                        position: 'insideEndTop' as const,
                      },
                    },
                  ]
                : []),
              {
                yAxis: config.usage.warnPct,
                lineStyle: { type: 'dashed' as const, color: '#f59e0b', width: 1 },
                label: { formatter: `warn ${config.usage.warnPct} %`, color: '#f59e0b', fontSize: 9, position: 'insideEndTop' as const },
              },
              {
                yAxis: config.usage.critPct,
                lineStyle: { type: 'dashed' as const, color: '#ef4444', width: 1 },
                label: { formatter: `crit ${config.usage.critPct} %`, color: '#ef4444', fontSize: 9, position: 'insideEndTop' as const },
              },
            ],
          },
        },
        // N-1 (G3, GitHub #54) : période précédente en pointillés gris.
        ...(prevValues
          ? [
              {
                name: t('metrics.comparePrev'),
                type: 'line' as const,
                smooth: true,
                symbol: 'none' as const,
                data: prevValues,
                lineStyle: { width: 1.5, type: 'dashed' as const, color: PREV_COLOR },
                itemStyle: { color: PREV_COLOR },
                connectNulls: false,
              },
            ]
          : []),
      ],
    };
  }, [data, metric, sev, allocPct, ct, t, config, tf]);

  const ref = useEChart(option);
  const hasData = !!data && data.points.length > 0;

  return (
    <div className="relative flex h-full flex-col">
      {!controlled && <RangeSelector value={internalTf} onChange={setInternalTf} />}
      {/* Toggle N-1 (G3, GitHub #54) — haut-GAUCHA : le coin haut-droit est
          pris par le RangeSelector overlay en mode non piloté. */}
      <button
        onClick={() => setCompareOn((v) => !v)}
        title={t('metrics.compareHint')}
        className={`absolute left-1 top-1 z-10 rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors ${
          compareOn ? 'bg-secondary text-foreground' : 'text-muted-foreground hover:bg-secondary/50'
        }`}
      >
        N-1
      </button>
      {!hasData ? (
        <Skeleton className="min-h-[140px] w-full flex-1" />
      ) : (
        <div ref={ref} className="min-h-[140px] w-full flex-1" />
      )}
    </div>
  );
}

/** Usage courant (%) de la ressource — pour l'en-tête / le slot « extra » de carte. */
export function resourceCurrent(metric: ResourceMetric, kpis: KpiSummary): number {
  return metric === 'cpu' ? kpis.cpuPct : metric === 'ram' ? kpis.ramPct : kpis.storagePct;
}

/** Carte complète (en-tête draggable + valeur courante + corps) — page détail endpoint. */
export function ResourceChart({ metric, endpointId, kpis }: { metric: ResourceMetric; endpointId?: string; kpis: KpiSummary }) {
  const { t } = useTranslation();
  const config = useOvercommitConfig();
  const current = resourceCurrent(metric, kpis);
  const sev = usageSeverity(current, config);
  return (
    <Card>
      <CardHeader draggable className="flex-row items-center justify-between gap-2">
        <CardTitle>
          {t(`metrics.${metric === 'storage' ? 'disk' : metric}`)}
        </CardTitle>
        <span className={`text-sm font-semibold tabular-nums ${sev === 'crit' ? 'text-crit' : sev === 'warn' ? 'text-warn' : 'text-ok'}`}>
          {current.toFixed(0)} %
        </span>
      </CardHeader>
      <CardContent className="flex flex-col">
        <ResourceChartBody metric={metric} endpointId={endpointId} kpis={kpis} />
      </CardContent>
    </Card>
  );
}
