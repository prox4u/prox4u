import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { EChartsOption } from 'echarts';
import { fetchApiLatency } from '../../../core/api/apiClient';
import type { ApiLatencyResponse } from '../../../core/api/types';
import { useEChart } from '../../../hooks/use-echart';
import { useTheme } from '../../../store/theme';
import { chartTheme } from '../../../lib/chart-theme';
import { Skeleton } from '../../../components/ui/skeleton';

/**
 * Widget « Latence API PVE » (piste G5, GitHub #55) — détail endpoint v4.
 * Graphe ms par nœud (/nodes/{n}/status) + ligne endpoint (mur du poll),
 * source /api/api-latency (table Influx pve_api_latency, 1 ligne/tick poller).
 * Sélecteur de fenêtre (1h/24h/7d/30d) + KPI actuels, refresh 60 s
 * (cache serveur 5 min — la granularité utile est au-delà de 1 min).
 */

const RANGES = ['1h', '24h', '7d', '30d'] as const;
type Range = (typeof RANGES)[number];

/** Palette par nœud (cycle) — la série endpoint a sa propre couleur. */
const NODE_COLORS = ['#60a5fa', '#a78bfa', '#34d399', '#fbbf24', '#fb923c', '#f472b6', '#22d3ee', '#c084fc'];

export function ApiLatencyBody({ endpointId }: { endpointId: string }) {
  const { t } = useTranslation();
  const theme = useTheme((s) => s.theme);
  const ct = chartTheme(theme);
  const [range, setRange] = useState<Range>('24h');
  const [data, setData] = useState<ApiLatencyResponse | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    const load = () => {
      fetchApiLatency(endpointId, range)
        .then((r) => {
          if (!cancelled) setData(r);
        })
        .catch((err) => console.warn('chargement api-latency en échec', err))
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    };
    load();
    const id = setInterval(load, 60_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [endpointId, range]);

  // Graphe : x = temps (unix ms), une série par nœud + une série « endpoint ».
  // xAxis 'time' : les séries peuvent avoir des buckets différents (nœud hors
  // ligne à certains instants) — chaque point est posé à son heure.
  const option = useMemo<EChartsOption>(() => {
    const series = data?.series ?? [];
    return {
      animation: false,
      grid: { top: series.length > 1 ? 30 : 16, right: 16, bottom: 22, left: 44 },
      tooltip: {
        trigger: 'axis',
        backgroundColor: ct.tooltipBg,
        borderColor: ct.tooltipBorder,
        textStyle: { color: ct.tooltipText, fontSize: 11 },
        axisPointer: { type: 'line', lineStyle: { color: ct.axisLine } },
        valueFormatter: (v: unknown) => (typeof v === 'number' ? `${v} ms` : String(v)),
      },
      ...(series.length > 1
        ? { legend: { top: 0, right: 0, itemWidth: 12, itemHeight: 3, textStyle: { color: ct.legend, fontSize: 10 } } }
        : {}),
      xAxis: {
        type: 'time',
        axisLine: { lineStyle: { color: ct.axisLine } },
        axisTick: { show: false },
        axisLabel: { color: ct.axisLabel, fontSize: 10 },
      },
      yAxis: {
        type: 'value',
        min: 0,
        axisLabel: { color: ct.axisLabel, fontSize: 10, formatter: '{value} ms' },
        splitLine: { lineStyle: { color: ct.splitLine } },
      },
      series: series.map((s, i) => ({
        name: s.node ?? t('endpoint.apiLatency.poll'),
        type: 'line' as const,
        smooth: true,
        showSymbol: false,
        data: s.points.map((p) => [p.time * 1000, p.ms]),
        lineStyle: { width: s.node ? 1.5 : 2.5, color: s.node ? NODE_COLORS[i % NODE_COLORS.length] : ct.ram },
        itemStyle: { color: s.node ? NODE_COLORS[i % NODE_COLORS.length] : ct.ram },
        // La ligne endpoint (mur du poll) est le repère visuel → points pleins.
        symbol: s.node ? 'none' : 'circle',
        symbolSize: 5,
      })),
    };
  }, [data, ct, t]);
  const ref = useEChart(option);

  // KPI : dernière valeur endpoint + nœud le plus lent (dernier point connu).
  const kpis = useMemo(() => {
    const series = data?.series ?? [];
    const last = (pts: Array<{ ms: number }>) => (pts.length > 0 ? pts[pts.length - 1]!.ms : null);
    const ep = series.find((s) => s.node === null);
    const nodes = series.filter((s) => s.node !== null);
    const worst = nodes.reduce<{ node: string; ms: number } | null>((acc, s) => {
      const ms = last(s.points);
      return ms != null && (acc == null || ms > acc.ms) ? { node: s.node!, ms } : acc;
    }, null);
    return { endpoint: ep ? last(ep.points) : null, worst };
  }, [data]);

  const hasData = (data?.series.length ?? 0) > 0;

  return (
    <div className="flex h-full flex-col gap-2 p-3">
      {/* En-tête : KPI + sélecteur de fenêtre. */}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex gap-4 text-sm">
          <div>
            <div className="text-xs text-muted-foreground">{t('endpoint.apiLatency.kpiEndpoint')}</div>
            <div className="font-semibold tabular-nums">
              {kpis.endpoint != null ? `${kpis.endpoint} ms` : '—'}
            </div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">{t('endpoint.apiLatency.kpiNodeMax')}</div>
            <div className="font-semibold tabular-nums">
              {kpis.worst != null ? `${kpis.worst.ms} ms — ${kpis.worst.node}` : '—'}
            </div>
          </div>
        </div>
        <div className="flex gap-0.5 rounded-md border p-0.5">
          {RANGES.map((r) => (
            <button
              key={r}
              onClick={() => setRange(r)}
              title={t('endpoint.apiLatency.hint')}
              className={`whitespace-nowrap rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors ${
                range === r ? 'bg-primary text-primary-foreground shadow' : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {r}
            </button>
          ))}
        </div>
      </div>

      {/* Graphe. */}
      {loading ? (
        <Skeleton className="min-h-0 flex-1" />
      ) : !hasData ? (
        <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
          {t('endpoint.apiLatency.empty')}
        </div>
      ) : (
        <div ref={ref} className="min-h-0 flex-1" />
      )}
    </div>
  );
}
