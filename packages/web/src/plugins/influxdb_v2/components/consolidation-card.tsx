import { useTranslation } from 'react-i18next';
import { Merge } from 'lucide-react';
import type { InfluxConsolidationState } from '@prox4u/shared';
import { Card, CardContent, CardHeader, CardTitle } from '../../../components/ui/card';
import { Badge } from '../../../components/ui/badge';

/** Âge relatif (« il y a N s / min / h / j ») — paliers honnêtes (pas de « 0 h »). */
function fmtAgo(sec: number | null, t: (k: string, o?: Record<string, unknown>) => string): string {
  if (sec == null) return '—';
  if (sec < 60) return t('influxdb.consolidation.ago.secs', { n: sec });
  if (sec < 3600) return t('influxdb.consolidation.ago.min', { n: Math.round(sec / 60) });
  const h = Math.round(sec / 3600);
  if (h < 48) return t('influxdb.consolidation.ago.hours', { n: h });
  return t('influxdb.consolidation.ago.days', { n: Math.round(h / 24) });
}

/**
 * Carte « Consolidation » (INF-B/B1, plan 33 — spec 07 §B1) : état du
 * consolidateur raw → consolidated (borne, retard, dernier cycle, échecs) +
 * état PAR INSTANCE (globale + shards). Lecture seule (GET /api/influxdb
 * `consolidation`, refresh 30 s avec la page).
 */
export function InfluxConsolidationCard({ consolidation }: { consolidation: InfluxConsolidationState | null }) {
  const { t } = useTranslation();
  return (
    <Card className="border">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Merge className="h-4 w-4 text-muted-foreground" />
          {t('influxdb.consolidation.title')}
          {consolidation && (
            <Badge tone={consolidation.consecutiveFailures > 0 ? 'crit' : consolidation.active ? 'ok' : 'default'} className="ml-auto">
              {consolidation.consecutiveFailures > 0
                ? t('influxdb.consolidation.failing', { n: consolidation.consecutiveFailures })
                : consolidation.active
                  ? t('influxdb.consolidation.active')
                  : t('influxdb.consolidation.inactive')}
            </Badge>
          )}
        </CardTitle>
      </CardHeader>
      <CardContent>
        {!consolidation ? (
          <div className="text-sm text-muted-foreground">{t('influxdb.consolidation.unavailable')}</div>
        ) : (
          <div className="space-y-3">
            <dl className="space-y-2 text-sm">
              <div className="flex items-center justify-between gap-2">
                <dt className="text-muted-foreground">{t('influxdb.consolidation.lastTs')}</dt>
                <dd className="tabular-nums">
                  {consolidation.lastTs == null ? '—' : new Date(consolidation.lastTs * 1000).toLocaleString()}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-2">
                <dt className="text-muted-foreground">{t('influxdb.consolidation.lag')}</dt>
                <dd className="tabular-nums">
                  <span className={consolidation.lagSec != null && consolidation.lagSec > 1800 ? 'font-semibold text-warn' : ''}>
                    {fmtAgo(consolidation.lagSec, t)}
                  </span>
                </dd>
              </div>
              <div className="flex items-center justify-between gap-2">
                <dt className="text-muted-foreground">{t('influxdb.consolidation.lastCycle')}</dt>
                <dd className="tabular-nums">
                  {consolidation.lastCycle
                    ? t('influxdb.consolidation.cycleDetail', {
                        duration: consolidation.lastCycle.durationMs ?? 0,
                        rows: consolidation.lastCycle.rowsWritten,
                      })
                    : '—'}
                </dd>
              </div>
              {consolidation.lastError && (
                <div className="rounded-md border border-crit/40 bg-crit/5 px-2 py-1 text-xs text-crit">
                  {t('influxdb.consolidation.lastError')}: {consolidation.lastError}
                </div>
              )}
            </dl>
            {consolidation.instances.length > 0 && (
              <div>
                <div className="mb-1 text-xs font-medium text-muted-foreground">{t('influxdb.consolidation.instances')}</div>
                <ul className="space-y-1 text-xs">
                  {consolidation.instances.map((inst) => (
                    <li key={inst.endpointId ?? 'global'} className="flex items-center justify-between gap-2 rounded-md border px-2 py-1">
                      <span className="font-medium">{inst.endpointId ?? t('influxdb.consolidation.global')}</span>
                      <span className="tabular-nums text-muted-foreground">
                        {t('influxdb.consolidation.instanceDetail', {
                          rows: inst.rowsWritten,
                          ago: inst.lastSuccessAt == null ? '—' : fmtAgo(Math.round((Date.now() - inst.lastSuccessAt) / 1000), t),
                        })}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}