import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Server } from 'lucide-react';
import type { InfluxResourcesResponse } from '@prox4u/shared';
import { fetchInfluxResources } from '../../../core/api/apiClient';
import { Card, CardContent, CardHeader, CardTitle } from '../../../components/ui/card';
import { Skeleton } from '../../../components/ui/skeleton';

/** Formate des octets en unités binaires lisibles (B → TiB). */
function fmtBytes(n: number | null): string {
  if (n === null) return '—';
  if (n < 1024) return `${n} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

/**
 * Carte « Ressources serveur » (INF-B/B6, plan 33 — spec 07 §B6) : ce qu'InfluxDB
 * 3 Core expose via `/metrics` Prometheus — pool mémoire DataFusion, cache
 * Parquet (+ hit rate), écritures serveur cumulées. Seulement ce qui est
 * disponible : pas de CPU processus côté InfluxDB 3 Core (vérifié labo), et
 * `/metrics` injoignable → message honnête (jamais zéro inventé).
 * Refresh 5 min (cache serveur 60 s).
 */
export function InfluxResourcesCard() {
  const { t } = useTranslation();
  const [data, setData] = useState<InfluxResourcesResponse | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    const load = () => {
      fetchInfluxResources()
        .then((r) => {
          if (!cancelled) setData(r);
        })
        .catch((err) => console.warn('chargement /api/influxdb/resources en échec', err))
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    };
    load();
    const id = setInterval(load, 300_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, []);

  if (loading && !data) {
    return (
      <Card className="border">
        <CardHeader className="pb-2">
          <CardTitle className="flex items-center gap-2 text-sm">
            <Server className="h-4 w-4 text-muted-foreground" />
            {t('influxdb.resources.title')}
          </CardTitle>
        </CardHeader>
        <CardContent>
          <Skeleton className="h-24 w-full" />
        </CardContent>
      </Card>
    );
  }
  if (!data) return null;

  const cell = (label: string, value: string) => (
    <div>
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="font-semibold tabular-nums">{value}</div>
    </div>
  );

  return (
    <Card className="border">
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-sm">
          <Server className="h-4 w-4 text-muted-foreground" />
          {t('influxdb.resources.title')}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        {!data.available ? (
          <div className="rounded border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
            {t('influxdb.resources.unavailable')}
          </div>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              {cell(t('influxdb.resources.memPool'), fmtBytes(data.memPoolLimitBytes))}
              {cell(t('influxdb.resources.memReserved'), fmtBytes(data.memPoolReservedBytes))}
              {cell(t('influxdb.resources.cacheSize'), fmtBytes(data.parquetCacheBytes))}
              {cell(
                t('influxdb.resources.hitRate'),
                data.parquetCacheHitRate === null ? '—' : `${(data.parquetCacheHitRate * 100).toFixed(1)} %`,
              )}
            </div>
            <div className="grid grid-cols-2 gap-3 border-t pt-2 sm:grid-cols-4">
              {cell(t('influxdb.resources.cacheFiles'), data.parquetCacheFiles === null ? '—' : data.parquetCacheFiles.toLocaleString())}
              {cell(t('influxdb.resources.writtenBytes'), fmtBytes(data.writeBytesTotal))}
              {cell(t('influxdb.resources.writtenLines'), data.writeLinesTotal === null ? '—' : data.writeLinesTotal.toLocaleString())}
              {cell(
                t('influxdb.resources.rejectedLines'),
                data.writeLinesRejectedTotal === null ? '—' : data.writeLinesRejectedTotal.toLocaleString(),
              )}
            </div>
            <div className="text-[11px] text-muted-foreground">{t('influxdb.resources.note')}</div>
          </>
        )}
      </CardContent>
    </Card>
  );
}