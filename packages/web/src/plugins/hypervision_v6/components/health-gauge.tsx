import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { Info } from 'lucide-react';
import type { EChartsOption } from 'echarts';
import type { HealthScore } from '@prox4u/shared';
import { Card, CardContent, CardHeader, CardTitle } from '../../../components/ui/card';
import { Badge } from '../../../components/ui/badge';
import { useEChart } from '../../../hooks/use-echart';

const TONE_COLOR: Record<HealthScore['label'], string> = {
  nominal: '#10b981',
  degraded: '#f59e0b',
  critical: '#ef4444',
};

/** CORPS du Health Score — jauge + liste des pénalités (le badge d'état est porté
 *  par le slot `extra` du widget dans la grille v4). */
export function HealthGaugeBody({ health }: { health: HealthScore }) {
  const { t } = useTranslation();
  const color = TONE_COLOR[health.label];

  const option = useMemo<EChartsOption>(
    () => ({
      series: [
        {
          type: 'gauge',
          min: 0,
          max: 100,
          radius: '95%',
          center: ['50%', '58%'],
          startAngle: 210,
          endAngle: -30,
          progress: { show: true, width: 14, itemStyle: { color } },
          axisLine: { lineStyle: { width: 14, color: [[1, 'rgba(148,163,184,0.2)']] } },
          axisTick: { show: false },
          splitLine: { length: 8, lineStyle: { width: 1, color: 'rgba(148,163,184,0.4)' } },
          axisLabel: { distance: 18, fontSize: 10, color: '#94a3b8' },
          pointer: { show: false },
          anchor: { show: false },
          title: { show: false },
          detail: {
            valueAnimation: true,
            offsetCenter: [0, 0],
            // « score /100 » — l'échelle est lisible sans regarder les graduations.
            formatter: (v: number) => `{val|${Math.round(v)}}\n{sub|/ 100}`,
            rich: {
              val: { fontSize: 34, fontWeight: 700, color },
              sub: { fontSize: 13, color: '#94a3b8' },
            },
          },
          data: [{ value: health.score }],
        },
      ],
    }),
    [health.score, color],
  );

  const ref = useEChart(option);

  return (
    <div className="flex h-full flex-col">
      <div className="relative flex min-h-[110px] flex-1">
        <div ref={ref} className="w-full flex-1 min-h-0" />
        <span className="absolute right-0 top-0 text-muted-foreground" title={t('health.gauge.info.tip')}>
          <Info className="h-3.5 w-3.5" />
        </span>
      </div>
      {/* Légende des zones de score — la couleur du badge s'explique. */}
      <div className="mt-1 flex flex-wrap items-center justify-center gap-x-3 gap-y-0.5 text-[10px] text-muted-foreground">
        <span className="flex items-center gap-1">
          <span className="h-1.5 w-1.5 rounded-full" style={{ background: TONE_COLOR.nominal }} />
          ≥ 80 · {t('health.nominal')}
        </span>
        <span className="flex items-center gap-1">
          <span className="h-1.5 w-1.5 rounded-full" style={{ background: TONE_COLOR.degraded }} />
          50–79 · {t('health.degraded')}
        </span>
        <span className="flex items-center gap-1">
          <span className="h-1.5 w-1.5 rounded-full" style={{ background: TONE_COLOR.critical }} />
          {'< 50 · '}
          {t('health.critical')}
        </span>
      </div>
      <ul className="mt-2 min-h-[56px] flex-1 space-y-1 overflow-y-auto">
        {health.penalties.map((p) => (
          <li key={p.reasonKey} className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>{t(p.reasonKey, p.params)}</span>
            <span className="shrink-0 font-medium text-crit">−{p.points}</span>
          </li>
        ))}
        {health.penalties.length === 0 && (
          <li className="text-xs text-muted-foreground">{t('dashboard.health.noPenalty')}</li>
        )}
      </ul>
    </div>
  );
}

export function HealthGauge({ health }: { health: HealthScore }) {
  const { t } = useTranslation();
  return (
    <Card>
      <CardHeader draggable className="flex-row items-center justify-between">
        <CardTitle>{t('health.score')}</CardTitle>
        <Badge tone={health.label === 'nominal' ? 'ok' : health.label === 'degraded' ? 'warn' : 'crit'}>
          {t(`health.${health.label}`)}
        </Badge>
      </CardHeader>
      <CardContent className="flex flex-col">
        <HealthGaugeBody health={health} />
      </CardContent>
    </Card>
  );
}
