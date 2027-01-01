import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { EChartsOption } from 'echarts';
import { fetchCephHistoryV2 } from '../../../core/api/apiClient';
import type { CephHistoryResponseV2 } from '@prox4u/shared';
import { useEChart } from '../../../hooks/use-echart';
import { useTheme } from '../../../store/theme';
import { chartTheme } from '../../../lib/chart-theme';
import { Skeleton } from '../../../components/ui/skeleton';
import { Select } from '../../../components/ui/input';

/** Historique v6 : une série FSID à la fois, jamais une moyenne inter-clusters. */
const RANGES = [1, 7, 30] as const;
type Range = (typeof RANGES)[number];
const POOL_COLORS = ['#a78bfa', '#34d399', '#fbbf24', '#fb923c', '#f472b6', '#22d3ee', '#c084fc', '#60a5fa'];

export function CephHistoryChartBody({ endpointId }: { endpointId: string }) {
  const { t } = useTranslation();
  const theme = useTheme((s) => s.theme);
  const ct = chartTheme(theme);
  const [range, setRange] = useState<Range>(7);
  const [data, setData] = useState<CephHistoryResponseV2 | null>(null);
  const [selectedCluster, setSelectedCluster] = useState<string | null>(null);
  const [clusterOptions, setClusterOptions] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);

  useEffect(() => {
    setSelectedCluster(null);
    setClusterOptions([]);
    setData(null);
  }, [endpointId]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadFailed(false);
    setData(null);
    const load = () => {
      fetchCephHistoryV2(endpointId, range, selectedCluster ?? undefined)
        .then((r) => {
          if (cancelled) return;
          setData(r);
          setLoadFailed(false);
          if (!selectedCluster) {
            // La réponse non scopée expose chaque FSID séparément dans clusters[].
            setClusterOptions(r.clusters.map((c) => c.clusterId));
          } else {
            // Conserver les options après une requête scopée à un seul FSID.
            setClusterOptions((prev) => prev.includes(selectedCluster) ? prev : [...prev, selectedCluster]);
          }
        })
        .catch((err) => {
          if (cancelled) return;
          console.warn('chargement ceph-history v2 en échec', err);
          setLoadFailed(true);
        })
        .finally(() => { if (!cancelled) setLoading(false); });
    };
    load();
    const id = setInterval(load, 5 * 60_000);
    return () => { cancelled = true; clearInterval(id); };
  }, [endpointId, range, selectedCluster]);

  const clusters = data?.clusters ?? [];
  const explicit = selectedCluster
    ? clusters.find((c) => c.clusterId === selectedCluster) ?? (data?.clusterId === selectedCluster ? data : null)
    : null;
  const single = !selectedCluster && clusters.length === 1 && !data?.ambiguous ? clusters[0] ?? null : null;
  // Ne jamais retomber sur data.health/data.pools quand plusieurs FSID sont présents.
  const history = explicit ?? single;
  const showSelector = clusterOptions.length > 1 || (data?.ambiguous ?? false);
  const needsSelection = !history && (showSelector || selectedCluster != null);
  const clusterErrors = history ? history.errors : clusters.flatMap((c) => c.errors ?? []);
  const errors = [...new Set([...(data?.errors ?? []), ...clusterErrors])];
  const selectCluster = (value: string) => {
    setSelectedCluster(value || null);
    // Évite de réutiliser une ancienne réponse scopée pendant le nouveau fetch.
    setData(null);
  };

  // Graphe : x = temps (unix ms), une seule vue FSID ; null = trou de série.
  const option = useMemo<EChartsOption>(() => {
    const health = history?.health ?? [];
    const pools = history?.pools ?? [];
    const allVals: number[] = [];
    for (const p of health) if (p.usagePct != null) allVals.push(p.usagePct);
    for (const s of pools) for (const p of s.points) if (p.usedPct != null) allVals.push(p.usedPct);
    const dataMax = allVals.length > 0 ? Math.max(...allVals) : 0;
    const yMax = Math.min(100, Math.max(10, Math.ceil((dataMax * 1.25) / 5) * 5));
    const clusterLabel = history?.clusterId ? ` — ${history.clusterId}` : '';
    const series: EChartsOption['series'] = [
      {
        name: `${t('ceph.history.cluster')}${clusterLabel}`,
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
  }, [history, ct, t]);
  const ref = useEChart(option);

  const kpis = useMemo(() => {
    const health = history?.health ?? [];
    let lastUsage: number | null = null;
    for (const p of health) if (p.usagePct != null) lastUsage = p.usagePct;
    let worst: { pool: string; pct: number } | null = null;
    for (const s of history?.pools ?? []) {
      let last: number | null = null;
      for (const p of s.points) if (p.usedPct != null) last = p.usedPct;
      if (last != null && (worst == null || last > worst.pct)) worst = { pool: s.pool, pct: last };
    }
    return { lastUsage, worst };
  }, [history]);

  const hasData = !!history && (
    history.health.some((p) => p.usagePct != null)
    || history.pools.some((s) => s.points.some((p) => p.usedPct != null))
  );

  return (
    <div className="flex h-full flex-col gap-2 p-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex gap-4 text-sm">
          <div>
            <div className="text-xs text-muted-foreground">{t('ceph.history.kpiUsage')}</div>
            <div className="font-semibold tabular-nums">{kpis.lastUsage != null ? `${kpis.lastUsage.toFixed(1)} %` : '—'}</div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">{t('ceph.history.kpiPoolMax')}</div>
            <div className="font-semibold tabular-nums">{kpis.worst != null ? `${kpis.worst.pct.toFixed(1)} % — ${kpis.worst.pool}` : '—'}</div>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {showSelector && (
            <Select
              aria-label={t('ceph.cluster')}
              value={selectedCluster ?? ''}
              onChange={(e) => selectCluster(e.target.value)}
              className="h-7 max-w-xs"
            >
              <option value="">{t('ceph.cluster.select')}</option>
              {clusterOptions.map((id) => <option key={id} value={id}>{id}</option>)}
            </Select>
          )}
          <div className="flex gap-0.5 rounded-md border p-0.5">
            {RANGES.map((r) => (
              <button
                key={r}
                type="button"
                onClick={() => setRange(r)}
                title={t('ceph.history.hint')}
                className={`whitespace-nowrap rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors ${range === r ? 'bg-primary text-primary-foreground shadow' : 'text-muted-foreground hover:text-foreground'}`}
              >
                {r === 1 ? t('ceph.history.d1') : r === 7 ? t('ceph.history.d7') : t('ceph.history.d30')}
              </button>
            ))}
          </div>
        </div>
      </div>
      {needsSelection && (
        <div className="rounded-md border border-warn/40 bg-warn/5 px-2.5 py-2 text-warn">
          {selectedCluster ? t('ceph.cluster.unavailable') : t('ceph.cluster.required')}
        </div>
      )}
      {errors.length > 0 && (
        <div className="rounded-md border border-crit/40 bg-crit/5 px-2.5 py-2 text-crit" title={errors.join('\n')}>
          {t('ceph.errors')} {errors.join(' · ')}
        </div>
      )}
      {loadFailed && <div className="text-xs text-crit">{t('ceph.errors')}</div>}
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
