import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { EChartsOption } from 'echarts';
import { fetchCephHistory } from '../../../core/api/apiClient';
import type { CephHistoryResponse } from '@prox4u/shared';
import { useEChart } from '../../../hooks/use-echart';
import { useTheme } from '../../../store/theme';
import { chartTheme } from '../../../lib/chart-theme';
import { Skeleton } from '../../../components/ui/skeleton';

/**
 * Widget « Historique Ceph » (point C — issue GitHub #8) — détail endpoint v5.
 * Graphe d'usage (%) : usage cluster (ceph_health.usage_pct, ligne épaisse) +
 * une série pointillée par pool (ceph_pool.used_pct). Source /api/ceph-history
 * (tables Influx ceph_*, date_bin adaptatif). Sélecteur de fenêtre 1j/7j/30j,
 * refresh 5 min (cache serveur 5 min).
 */

const RANGES = [1, 7, 30] as const;
type Range = (typeof RANGES)[number];

/** Palette par pool (cycle) — la série cluster a sa propre couleur. */
const POOL_COLORS = ['#a78bfa', '#34d399', '#fbbf24', '#fb923c', '#f472b6', '#22d3ee', '#c084fc', '#60a5fa'];

export function CephHistoryChartBody({ endpointId }: { endpointId: string }) {
  const { t } = useTranslation();
  const theme = useTheme((s) => s.theme);
  const ct = chartTheme(theme);
  const [range, setRange] = useState<Range>(7);
  const [data, setData] = useState<CephHistoryResponse | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    const load = () => {
      fetchCephHistory(endpointId, range)
        .then((r) => {
          if (!cancelled) setData(r);
        })
        .catch((err) => console.warn('chargement ceph-history en échec', err))
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    };
    load();
    const id = setInterval(load, 5 * 60_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [endpointId, range]);

  // Graphe : x = temps (unix ms), série cluster (usage %) + une série pointillée
  // par pool. Points null (bin sans donnée) = trou (connectNulls false).
  const option = useMemo<EChartsOption>(() => {
    const health = data?.health ?? [];
    const pools = data?.pools ?? [];
    // Axe Y : auto-adapter AVEC plancher — min 0, max = données × 1,25 arrondi
    // à 5 près, plancher 10 % (évite de surplomber le moindre flottement à
    // faible usage), plafond 100 %. À 2-3 % → 0-10 % ; à 40 % → 0-50 %.
    const allVals: number[] = [];
    for (const p of health) if (p.usagePct != null) allVals.push(p.usagePct);
    for (const s of pools) for (const p of s.points) if (p.usedPct != null) allVals.push(p.usedPct);
    const dataMax = allVals.length > 0 ? Math.max(...allVals) : 0;
    const yMax = Math.min(100, Math.max(10, Math.ceil((dataMax * 1.25) / 5) * 5));
    const series: EChartsOption['series'] = [
      {
        name: t('ceph.history.cluster'),
        type: 'line' as const,
        smooth: true,
        showSymbol: false,
        connectNulls: false,
        data: health.map((p) => [p.t * 1000, p.usagePct]),
        lineStyle: { width: 2.5, color: ct.disk },
        itemStyle: { color: ct.disk },
        areaStyle: { color: ct.disk, opacity: 0.06 },
      },
      ...pools.map((s, i) => ({
        name: s.pool,
        type: 'line' as const,
        smooth: true,
        showSymbol: false,
        connectNulls: false,
        data: s.points.map((p) => [p.t * 1000, p.usedPct]),
        lineStyle: { width: 1.2, type: 'dashed' as const, color: POOL_COLORS[i % POOL_COLORS.length]! },
        itemStyle: { color: POOL_COLORS[i % POOL_COLORS.length]! },
      })),
    ];
    const hasPoolSeries = pools.length > 0;
    return {
      animation: false,
      grid: { top: hasPoolSeries ? 30 : 16, right: 16, bottom: 22, left: 44 },
      tooltip: {
        trigger: 'axis',
        backgroundColor: ct.tooltipBg,
        borderColor: ct.tooltipBorder,
        textStyle: { color: ct.tooltipText, fontSize: 11 },
        axisPointer: { type: 'line', lineStyle: { color: ct.axisLine } },
        valueFormatter: (v: unknown) => (typeof v === 'number' ? `${v.toFixed(1)} %` : String(v)),
      },
      ...(hasPoolSeries
        ? { legend: { top: 0, right: 0, itemWidth: 12, itemHeight: 3, textStyle: { color: ct.legend, fontSize: 10 } } }
        : {}),
      xAxis: {
        type: 'time' as const,
        axisLine: { lineStyle: { color: ct.axisLine } },
        axisTick: { show: false },
        axisLabel: { color: ct.axisLabel, fontSize: 10 },
      },
      yAxis: {
        type: 'value' as const,
        min: 0,
        max: yMax,
        axisLabel: { color: ct.axisLabel, fontSize: 10, formatter: '{value} %' },
        splitLine: { lineStyle: { color: ct.splitLine } },
      },
      series,
    };
  }, [data, ct, t]);
  const ref = useEChart(option);

  // KPI : dernier usage cluster + pool le plus plein (dernier point connu).
  const kpis = useMemo(() => {
    const health = data?.health ?? [];
    let lastUsage: number | null = null;
    for (const p of health) if (p.usagePct != null) lastUsage = p.usagePct;
    let worst: { pool: string; pct: number } | null = null;
    for (const s of data?.pools ?? []) {
      let last: number | null = null;
      for (const p of s.points) if (p.usedPct != null) last = p.usedPct;
      if (last != null && (worst == null || last > worst.pct)) worst = { pool: s.pool, pct: last };
    }
    return { lastUsage, worst };
  }, [data]);

  const hasData =
    (data?.health.length ?? 0) > 0 && (data?.health.some((p) => p.usagePct != null) ?? false);

  return (
    <div className="flex h-full flex-col gap-2 p-3">
      {/* En-tête : KPI + sélecteur de fenêtre. */}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex gap-4 text-sm">
          <div>
            <div className="text-xs text-muted-foreground">{t('ceph.history.kpiUsage')}</div>
            <div className="font-semibold tabular-nums">
              {kpis.lastUsage != null ? `${kpis.lastUsage.toFixed(1)} %` : '—'}
            </div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">{t('ceph.history.kpiPoolMax')}</div>
            <div className="font-semibold tabular-nums">
              {kpis.worst != null ? `${kpis.worst.pct.toFixed(1)} % — ${kpis.worst.pool}` : '—'}
            </div>
          </div>
        </div>
        <div className="flex gap-0.5 rounded-md border p-0.5">
          {RANGES.map((r) => (
            <button
              key={r}
              onClick={() => setRange(r)}
              title={t('ceph.history.hint')}
              className={`whitespace-nowrap rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors ${
                range === r ? 'bg-primary text-primary-foreground shadow' : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {r === 1 ? t('ceph.history.d1') : r === 7 ? t('ceph.history.d7') : t('ceph.history.d30')}
            </button>
          ))}
        </div>
      </div>

      {/* Graphe. */}
      {loading ? (
        <Skeleton className="min-h-0 flex-1" />
      ) : !hasData ? (
        <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
          {t('ceph.history.empty')}
        </div>
      ) : (
        <div ref={ref} className="min-h-0 flex-1" />
      )}
    </div>
  );
}