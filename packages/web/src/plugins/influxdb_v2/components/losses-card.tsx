import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Gauge } from 'lucide-react';
import type { InfluxLossWindowKey, InfluxLossesResponse } from '@prox4u/shared';
import { fetchInfluxLosses } from '../../../core/api/apiClient';
import { Card, CardContent, CardHeader, CardTitle } from '../../../components/ui/card';
import { Badge } from '../../../components/ui/badge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../../components/ui/table';
import { Skeleton } from '../../../components/ui/skeleton';

/** Fenêtres de pertes (figées côté serveur — cf. LOSSES_WINDOWS de la route). */
const WINDOW_KEYS: InfluxLossWindowKey[] = ['24h', '7d', '30d'];

/** Clé i18n du libellé d'une fenêtre. */
const WINDOW_LABEL_KEY: Record<InfluxLossWindowKey, string> = {
  '24h': 'influxdb.losses.w24h',
  '7d': 'influxdb.losses.w7d',
  '30d': 'influxdb.losses.w30d',
};

/**
 * Carte « Pertes & compteurs d'écriture » (INF-B/B2, plan 33 — spec 07 §B2) :
 * les compteurs `dropped`/`failedBatches`/`flushed` sont EN MÉMOIRE (remis à
 * zéro au redémarrage) — cette carte affiche (1) les compteurs DEPUIS le
 * démarrage (libellé explicite) et (2) les pertes des fenêtres 24 h / 7 j / 30 j
 * calculées depuis `influxdb_self` (deltas de cumulés, remises à zéro détectées).
 * Refresh 5 min (aligné sur le cache serveur).
 */
export function InfluxLossesCard() {
  const { t } = useTranslation();
  const [data, setData] = useState<InfluxLossesResponse | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    const load = () => {
      fetchInfluxLosses()
        .then((r) => {
          if (!cancelled) setData(r);
        })
        .catch((err) => console.warn('chargement /api/influxdb/losses en échec', err))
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
            <Gauge className="h-4 w-4 text-muted-foreground" />
            {t('influxdb.losses.title')}
          </CardTitle>
        </CardHeader>
        <CardContent>
          <Skeleton className="h-40 w-full" />
        </CardContent>
      </Card>
    );
  }
  if (!data) return null;

  const totalResets = WINDOW_KEYS.reduce((sum, k) => sum + (data.windows[k]?.resets ?? 0), 0);

  return (
    <Card className="border">
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-sm">
          <Gauge className="h-4 w-4 text-muted-foreground" />
          {t('influxdb.losses.title')}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        {data.source === 'disabled' && (
          <div className="rounded border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
            {t('influxdb.losses.disabled')}
          </div>
        )}
        {data.source === 'empty' && (
          <div className="rounded border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
            {t('influxdb.losses.empty')}
          </div>
        )}

        {/* Compteurs depuis le démarrage (mémoire du processus courant). */}
        <div className="rounded border border-border px-3 py-2">
          <div className="text-xs font-medium">{t('influxdb.losses.sinceStartup')}</div>
          <div className="mt-1 grid grid-cols-3 gap-2 text-sm">
            <div>
              <span className="text-xs text-muted-foreground">{t('influxdb.losses.col.dropped')} : </span>
              <span className="font-semibold tabular-nums">{data.sinceStartup.dropped.toLocaleString()}</span>
            </div>
            <div>
              <span className="text-xs text-muted-foreground">{t('influxdb.losses.col.failed')} : </span>
              <span className="font-semibold tabular-nums">{data.sinceStartup.failedBatches.toLocaleString()}</span>
            </div>
            <div>
              <span className="text-xs text-muted-foreground">{t('influxdb.losses.col.flushed')} : </span>
              <span className="font-semibold tabular-nums">{data.sinceStartup.flushed.toLocaleString()}</span>
            </div>
          </div>
          <div className="mt-1 text-[11px] text-muted-foreground">{t('influxdb.losses.sinceStartupNote')}</div>
        </div>

        {/* Pertes par fenêtre (depuis influxdb_self — deltas de cumulés). */}
        <div>
          <div className="mb-1 text-xs font-medium">{t('influxdb.losses.windowTitle')}</div>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="h-8 text-xs">{t('influxdb.losses.col.window')}</TableHead>
                <TableHead className="h-8 text-right text-xs">{t('influxdb.losses.col.dropped')}</TableHead>
                <TableHead className="h-8 text-right text-xs">{t('influxdb.losses.col.failed')}</TableHead>
                <TableHead className="h-8 text-right text-xs">{t('influxdb.losses.col.flushed')}</TableHead>
                <TableHead className="h-8 text-right text-xs">{t('influxdb.losses.col.resets')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {WINDOW_KEYS.map((k) => {
                const w = data.windows[k];
                return (
                  <TableRow key={k}>
                    <TableCell className="py-1.5 text-xs font-medium">{t(WINDOW_LABEL_KEY[k])}</TableCell>
                    <TableCell className="py-1.5 text-right text-xs tabular-nums">{(w?.dropped ?? 0).toLocaleString()}</TableCell>
                    <TableCell className="py-1.5 text-right text-xs tabular-nums">{(w?.failedBatches ?? 0).toLocaleString()}</TableCell>
                    <TableCell className="py-1.5 text-right text-xs tabular-nums">{(w?.flushed ?? 0).toLocaleString()}</TableCell>
                    <TableCell className="py-1.5 text-right text-xs tabular-nums">
                      {(w?.resets ?? 0) > 0 ? <Badge tone="warn">{w?.resets}</Badge> : '0'}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
          {totalResets > 0 && (
            <div className="mt-1 text-[11px] text-warn">{t('influxdb.losses.resetsNote', { n: totalResets })}</div>
          )}
          <div className="mt-1 text-[11px] text-muted-foreground">{t('influxdb.losses.note')}</div>
        </div>
      </CardContent>
    </Card>
  );
}