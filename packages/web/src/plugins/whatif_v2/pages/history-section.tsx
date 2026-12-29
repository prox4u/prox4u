import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { EChartsOption } from 'echarts';
import type { WhatIfHistoryPoint } from '@prox4u/shared';
import { fetchWhatIfHistory } from '../../../core/api/apiClient';
import { CollapsibleSection } from '../../../components/ui/collapsible-section';
import { useEChart } from '../../../hooks/use-echart';

/**
 * 61 WIF-F2 (plan 61, choix B validé) — graphique d'évolution du score de
 * résilience : instantanés QUOTIDIENS (worker K2 serveur, keep 90 j) —
 * score SPOF max, VMs affectées et VMs critiques exposées par jour civil.
 * Lecture seule ; un point par jour → la courbe est éparse au début (rattrapage
 * impossible : le worker n'historise pas le passé).
 */
export function HistorySection({ endpoint, labels }: { endpoint: string | null; labels: { expand: string; collapse: string } }) {
  const { t } = useTranslation();
  const [points, setPoints] = useState<WhatIfHistoryPoint[]>([]);

  const load = useCallback(async () => {
    if (!endpoint) {
      setPoints([]);
      return;
    }
    try {
      setPoints((await fetchWhatIfHistory(endpoint)).points);
    } catch {
      setPoints([]);
    }
  }, [endpoint]);

  useEffect(() => {
    void load();
  }, [load]);

  const option = useMemo<EChartsOption>(() => {
    if (points.length === 0) return {};
    const days = points.map((p) => new Date(p.at).toLocaleDateString());
    return {
      grid: { left: 40, right: 16, top: 24, bottom: 24 },
      tooltip: { trigger: 'axis' },
      legend: { top: 0, textStyle: { fontSize: 11 } },
      xAxis: { type: 'category', data: days },
      yAxis: [
        { type: 'value', name: t('whatif.history.score') },
        { type: 'value', name: t('whatif.history.vms') },
      ],
      series: [
        {
          name: t('whatif.history.score'),
          type: 'line',
          smooth: true,
          showSymbol: points.length <= 31,
          data: points.map((p) => +(p.topSpof[0]?.spofScore ?? 0).toFixed(1)),
        },
        {
          name: t('whatif.history.affected'),
          type: 'line',
          smooth: true,
          yAxisIndex: 1,
          showSymbol: points.length <= 31,
          data: points.map((p) => p.affectedTotal),
        },
        {
          name: t('whatif.history.critical'),
          type: 'line',
          smooth: true,
          yAxisIndex: 1,
          showSymbol: points.length <= 31,
          data: points.map((p) => p.criticalExposed),
        },
      ],
    };
  }, [points, t]);

  const chartRef = useEChart(option);
  const last = points.length > 0 ? points[points.length - 1]! : null;

  return (
    <CollapsibleSection title={t('whatif.history.title')} count={points.length} labels={labels} defaultOpen={false}>
      {points.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t('whatif.history.empty')}</p>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-3 text-xs">
            <span className="text-muted-foreground">
              {t('whatif.history.last')}: <span className="font-medium text-foreground">{new Date(last!.at).toLocaleDateString()}</span>
            </span>
            <span className="text-muted-foreground">
              {t('whatif.history.score')}: <span className="font-medium text-foreground">{(last!.topSpof[0]?.spofScore ?? 0).toFixed(1)}</span>
            </span>
            <span className="text-muted-foreground">
              {t('whatif.history.critical')}: <span className="font-medium text-foreground">{last!.criticalExposed}</span>
            </span>
          </div>
          <div ref={chartRef} className="mt-2 h-[220px] w-full" />
          <p className="mt-2 text-[11px] text-muted-foreground">{t('whatif.history.hint')}</p>
        </>
      )}
    </CollapsibleSection>
  );
}