import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { EChartsOption } from 'echarts';
import { fetchInfluxHistory } from '../../../core/api/apiClient';
import type { InfluxHistoryRange, InfluxHistoryResponse } from '@prox4u/shared';
import { useEChart } from '../../../hooks/use-echart';
import { useTheme } from '../../../store/theme';
import { chartTheme } from '../../../lib/chart-theme';
import { Card, CardContent, CardHeader, CardTitle } from '../../../components/ui/card';
import { Skeleton } from '../../../components/ui/skeleton';
import { RangeSelectorInline } from '../../../core/widgets/range-selector';

/**
 * Charge l'historique InfluxDB PAR range — une entrée par range DISTINCT présent
 * dans la vue (chaque graphe a sa propre échelle ; cache serveur 5 min par clé).
 */
function useInfluxHistoryByRange(rangesKey: string): { byRange: Record<string, InfluxHistoryResponse | null>; loading: boolean } {
  const [byRange, setByRange] = useState<Record<string, InfluxHistoryResponse | null>>({});
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    const list = rangesKey.split(',').filter(Boolean) as InfluxHistoryRange[];
    Promise.all(
      list.map(async (range) => {
        try {
          return [range, await fetchInfluxHistory(range)] as const;
        } catch (err) {
          console.warn('chargement influxdb-history en échec', err);
          return [range, null] as const;
        }
      }),
    ).then((entries) => {
      if (!cancelled) setByRange((prev) => ({ ...prev, ...Object.fromEntries(entries) }));
    })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [rangesKey]);
  return { byRange, loading };
}

/**
 * Débit d'écriture (lignes/s) : delta du compteur monotone enqueued entre buckets.
 * Gelées (v1) — adaptation INF-B/B3 : `enqueued` peut désormais valoir `null`
 * (trou de data) → garde null, débit = 0 comme avant (la v2 canonical affiche
 * `null` = trou ; ici on préserve le comportement historique).
 */
function writeRate(points: InfluxHistoryResponse['points']): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let i = 1; i < points.length; i++) {
    const dt = points[i].t - points[i - 1].t;
    if (dt <= 0) continue;
    const prev = points[i - 1].enqueued;
    const cur = points[i].enqueued;
    const d = prev != null && cur != null && prev > 0 && cur > 0 ? cur - prev : 0;
    out.push([points[i].t * 1000, Math.max(0, d / dt)]);
  }
  return out;
}

interface MiniChartProps {
  title: string;
  unit: string;
  series: Array<[number, number]>;
  color: string;
  loading: boolean;
  empty: boolean;
  /** Échelle de temps + setter (pastille superposée dans le graphe). */
  tf?: InfluxHistoryRange;
  onTf?: (r: InfluxHistoryRange) => void;
}

/** Graphe de série temporelle compact (1 série). */
function MiniChart({ title, unit, series, color, loading, empty, tf, onTf }: MiniChartProps) {
  const { t } = useTranslation();
  const theme = useTheme((s) => s.theme);
  const ct = chartTheme(theme);
  const option = useMemo<EChartsOption>(
    () => ({
      animation: false,
      grid: { top: 8, right: 12, bottom: 22, left: 44 },
      tooltip: {
        trigger: 'axis',
        backgroundColor: ct.tooltipBg,
        borderColor: ct.tooltipBorder,
        textStyle: { color: ct.tooltipText, fontSize: 11 },
        axisPointer: { type: 'line', lineStyle: { color: ct.axisLine } },
        valueFormatter: (v) => (typeof v === 'number' ? `${v.toFixed(1)} ${unit}` : String(v)),
      },
      xAxis: {
        type: 'time',
        axisLine: { lineStyle: { color: ct.axisLine } },
        axisTick: { show: false },
        axisLabel: { color: ct.axisLabel, fontSize: 10 },
      },
      yAxis: {
        type: 'value',
        scale: true,
        axisLabel: { color: ct.axisLabel, fontSize: 10 },
        splitLine: { lineStyle: { color: ct.splitLine } },
      },
      series: [{ type: 'line', data: series, showSymbol: false, lineStyle: { width: 1.5, color }, areaStyle: { opacity: 0.08, color } }],
    }),
    [series, color, ct, unit],
  );
  const ref = useEChart(option);
  return (
    <Card className="border">
      <CardHeader className="flex-row items-center justify-between gap-2 pb-1">
        <CardTitle className="text-sm">{title}</CardTitle>
        {tf && onTf && <RangeSelectorInline value={tf} onChange={onTf} />}
      </CardHeader>
      <CardContent className="p-0">
        {loading ? (
          <div className="p-3">
            <Skeleton className="h-32 w-full" />
          </div>
        ) : empty ? (
          <div className="flex h-32 items-center justify-center text-xs text-muted-foreground">{t('influxdb.charts.empty')}</div>
        ) : (
          <div ref={ref} className="h-32 w-full" />
        )}
      </CardContent>
    </Card>
  );
}

/**
 * 4 graphiques d'historique InfluxDB (file, abandons, latence, débit d'écriture)
 * + sélecteur de fenêtre (24 h / 7 j / 30 j). Données : GET /api/influxdb/history.
 */
export function InfluxHistoryCharts() {
  const { t } = useTranslation();
  const theme = useTheme((s) => s.theme);
  const ct = chartTheme(theme);
  // Échelle PAR graphe (id → range) — indépendante d'un graphe à l'autre.
  const [rangeMap, setRangeMap] = useState<Record<string, InfluxHistoryRange>>({});
  const rangeOf = (id: string): InfluxHistoryRange => rangeMap[id] ?? 'day';
  const setRangeOf = (id: string, r: InfluxHistoryRange) => setRangeMap((m) => ({ ...m, [id]: r }));
  const rangesKey = useMemo(() => [...new Set([...Object.values(rangeMap), 'day'])].join(','), [rangeMap]);
  const { byRange, loading } = useInfluxHistoryByRange(rangesKey);

  // Séries à L'ÉCHELE DU GRAPHE (chaque MiniChart lit sa propre entrée).
  const seriesOf = (id: string, get: (p: InfluxHistoryResponse['points'][number]) => number | null): Array<[number, number]> => {
    const pts = byRange[rangeOf(id)]?.points ?? [];
    return pts.map((p) => [p.t * 1000, get(p)] as [number, number]);
  };
  const queue = useMemo(() => seriesOf('queue', (p) => p.queueDepth), [byRange, rangeMap]); // eslint-disable-line react-hooks/exhaustive-deps
  const dropped = useMemo(() => seriesOf('dropped', (p) => p.dropped), [byRange, rangeMap]); // eslint-disable-line react-hooks/exhaustive-deps
  const queryMs = useMemo(() => seriesOf('queryMs', (p) => p.queryMs), [byRange, rangeMap]); // eslint-disable-line react-hooks/exhaustive-deps
  const rate = useMemo(() => writeRate(byRange[rangeOf('rate')]?.points ?? []), [byRange, rangeMap]); // eslint-disable-line react-hooks/exhaustive-deps

  // Source « day » : bandeau d'état (désactivé / vide).
  const cat = byRange.day ?? null;
  const catEmpty = !loading && (cat?.source !== 'influx' || (cat?.points.length ?? 0) === 0);
  const empty = catEmpty;

  const sourceNote =
    cat?.source === 'disabled' ? t('influxdb.charts.disabled') : cat?.source === 'empty' ? t('influxdb.charts.empty') : null;

  return (
    <Card className="border">
      <CardHeader className="flex-row items-center justify-between space-y-0">
        <CardTitle className="text-sm">{t('influxdb.charts.title')}</CardTitle>
      </CardHeader>
      <CardContent className="p-3">
        {sourceNote && !loading && (
          <div className="mb-2 text-xs text-muted-foreground">{sourceNote}</div>
        )}
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
          <MiniChart title={t('influxdb.charts.queue')} unit={t('influxdb.charts.unit.lines')} tf={rangeOf('queue')} onTf={(r) => setRangeOf('queue', r)} series={queue} color={ct.cpu} loading={loading} empty={empty} />
          <MiniChart title={t('influxdb.charts.dropped')} unit={t('influxdb.charts.unit.lines')} tf={rangeOf('dropped')} onTf={(r) => setRangeOf('dropped', r)} series={dropped} color={ct.disk} loading={loading} empty={empty} />
          <MiniChart title={t('influxdb.charts.queryMs')} unit="ms" tf={rangeOf('queryMs')} onTf={(r) => setRangeOf('queryMs', r)} series={queryMs} color={ct.ram} loading={loading} empty={empty} />
          <MiniChart title={t('influxdb.charts.rate')} unit={t('influxdb.charts.unit.linesPerSec')} tf={rangeOf('rate')} onTf={(r) => setRangeOf('rate', r)} series={rate} color={ct.netIn} loading={loading} empty={empty} />
        </div>
      </CardContent>
    </Card>
  );
}
