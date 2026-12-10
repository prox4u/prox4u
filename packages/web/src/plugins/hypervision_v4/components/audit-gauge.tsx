import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { Info } from 'lucide-react';
import type { EChartsOption } from 'echarts';
import type { AuditScore } from '@prox4u/shared';
import { useEChart } from '../../../hooks/use-echart';

/** Couleur de la jauge selon le score : ≥80 ok · 50–79 warn · <50 crit. */
function scoreColor(score: number): string {
  if (score >= 80) return '#10b981';
  if (score >= 50) return '#f59e0b';
  return '#ef4444';
}

/** Couleur texte d'un constat selon sa sévérité. */
const SEV_TEXT: Record<AuditScore['findings'][number]['severity'], string> = {
  crit: 'text-crit',
  warn: 'text-warn',
  info: 'text-muted-foreground',
};

/**
 * CORPS du score de configuration (audit, P3) — jauge + liste des constats
 * (le badge d'état est porté par le slot `extra` du widget dans la grille v4).
 * Miroir de HealthGaugeBody : même jauge ECharts, liste des constats à la place
 * des pénalités.
 */
export function AuditGaugeBody({ audit }: { audit: AuditScore }) {
  const { t } = useTranslation();
  const color = scoreColor(audit.score);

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
          data: [{ value: audit.score }],
        },
      ],
    }),
    [audit.score, color],
  );

  const ref = useEChart(option);

  return (
    <div className="flex h-full flex-col">
      <div className="relative flex min-h-[110px] flex-1">
        <div ref={ref} className="w-full flex-1 min-h-0" />
        <span className="absolute right-0 top-0 text-muted-foreground" title={t('audit.gauge.info.tip')}>
          <Info className="h-3.5 w-3.5" />
        </span>
      </div>
      {/* Légende des zones de score — la couleur du badge s'explique. */}
      <div className="mt-1 flex flex-wrap items-center justify-center gap-x-3 gap-y-0.5 text-[10px] text-muted-foreground">
        <span className="flex items-center gap-1">
          <span className="h-1.5 w-1.5 rounded-full" style={{ background: '#10b981' }} />
          ≥ 80 · {t('audit.label.compliant')}
        </span>
        <span className="flex items-center gap-1">
          <span className="h-1.5 w-1.5 rounded-full" style={{ background: '#f59e0b' }} />
          50–79 · {t('audit.label.toImprove')}
        </span>
        <span className="flex items-center gap-1">
          <span className="h-1.5 w-1.5 rounded-full" style={{ background: '#ef4444' }} />
          {'< 50 · '}
          {t('audit.label.toReview')}
        </span>
      </div>
      <ul className="mt-2 min-h-[56px] flex-1 space-y-1 overflow-y-auto">
        {audit.findings.map((f, i) => (
          <li key={`${f.check}-${i}`} className="flex items-center justify-between gap-2 text-xs">
            <span className={`truncate ${SEV_TEXT[f.severity]}`} title={t(f.messageKey, f.params ?? {})}>
              {t(f.messageKey, f.params ?? {})}
            </span>
            <span className={`shrink-0 font-medium ${SEV_TEXT[f.severity]}`}>
              {t(`audit.severity.${f.severity}`)}
            </span>
          </li>
        ))}
        {audit.findings.length === 0 && (
          <li className="text-xs text-muted-foreground">{t('audit.empty')}</li>
        )}
      </ul>
    </div>
  );
}
