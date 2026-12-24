import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Search, RefreshCw } from 'lucide-react';
import type { InfluxExplorePreviewResponse, InfluxExploreResponse } from '@prox4u/shared';
import { fetchInfluxExplore, fetchInfluxExplorePreview } from '../../../core/api/apiClient';
import { Card, CardContent, CardHeader, CardTitle } from '../../../components/ui/card';
import { Button } from '../../../components/ui/button';
import { Dialog } from '../../../components/ui/dialog';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../../components/ui/table';
import { Skeleton } from '../../../components/ui/skeleton';

/** Formatte un timestamp unix (s) en date lisible — « — » si null. */
function fmtTs(t: number | null): string {
  return t === null ? '—' : new Date(t * 1000).toLocaleString();
}

interface PreviewState {
  table: string;
  data: InfluxExplorePreviewResponse | null;
  loading: boolean;
  error: boolean;
}

/**
 * Carte « Explorateur de bases » (INF-B/B5, plan 33 — spec 07 §B5) :
 * exploration LECTURE SEULE (ouverte aux sessions, comme /tables) — par base,
 * les tables avec schéma (tags/champs typés) et stats bornées (lignes,
 * première/dernière donnée — calcul à la demande, cache serveur 15 min), et
 * aperçu des 50 dernières lignes d'une table (modale, colonnes tronquées).
 * Les requêtes passent par le budget de requêtes InfluxDB (gate D7).
 */
export function InfluxExploreCard({ databases }: { databases: Array<{ name: string; retention: string | null }> }) {
  const { t } = useTranslation();
  const names = useMemo(() => databases.map((d) => d.name), [databases]);
  const [db, setDb] = useState<string>(() => (names.includes('raw') ? 'raw' : (names[0] ?? 'raw')));
  const [data, setData] = useState<InfluxExploreResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [preview, setPreview] = useState<PreviewState | null>(null);

  const load = useCallback(
    (which: string) => {
      let cancelled = false;
      setLoading(true);
      fetchInfluxExplore(which)
        .then((r) => {
          if (!cancelled) setData(r);
        })
        .catch((err) => console.warn('chargement /api/influxdb/explore en échec', err))
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
      return () => {
        cancelled = true;
      };
    },
    [],
  );

  useEffect(() => load(db), [db, load]);

  const openPreview = (table: string) => {
    setPreview({ table, data: null, loading: true, error: false });
    fetchInfluxExplorePreview(db, table)
      .then((r) => setPreview((p) => (p && p.table === table ? { ...p, data: r, loading: false } : p)))
      .catch((err) => {
        console.warn('aperçu explore en échec', err);
        setPreview((p) => (p && p.table === table ? { ...p, error: true, loading: false } : p));
      });
  };

  return (
    <Card className="border">
      <CardHeader className="flex-row items-center justify-between gap-2 space-y-0 pb-2">
        <CardTitle className="flex items-center gap-2 text-sm">
          <Search className="h-4 w-4 text-muted-foreground" />
          {t('influxdb.explore.title')}
        </CardTitle>
        <div className="flex items-center gap-1">
          {names.map((n) => (
            <button
              key={n}
              type="button"
              onClick={() => setDb(n)}
              className={`rounded-full border px-2 py-0.5 text-xs transition-colors ${
                db === n ? 'border-primary text-primary' : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {n}
            </button>
          ))}
          <Button
            variant="ghost"
            size="sm"
            className="h-6 w-6 px-0"
            title={t('influxdb.explore.refresh')}
            aria-label={t('influxdb.explore.refresh')}
            onClick={() => load(db)}
          >
            <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} />
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-2">
        {loading && !data ? (
          <Skeleton className="h-40 w-full" />
        ) : !data || data.tables.length === 0 ? (
          <div className="py-4 text-center text-xs text-muted-foreground">{t('influxdb.explore.empty')}</div>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="h-8 text-xs">{t('influxdb.explore.col.table')}</TableHead>
                  <TableHead className="h-8 text-xs">{t('influxdb.explore.col.tags')}</TableHead>
                  <TableHead className="h-8 text-xs">{t('influxdb.explore.col.fields')}</TableHead>
                  <TableHead className="h-8 text-right text-xs">{t('influxdb.explore.col.rows')}</TableHead>
                  <TableHead className="h-8 text-xs">{t('influxdb.explore.col.first')}</TableHead>
                  <TableHead className="h-8 text-xs">{t('influxdb.explore.col.last')}</TableHead>
                  <TableHead className="h-8 w-16 text-right text-xs" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.tables.map((tb) => (
                  <TableRow key={tb.name}>
                    <TableCell className="py-1.5 text-xs font-medium">{tb.name}</TableCell>
                    <TableCell className="max-w-40 truncate py-1.5 text-xs text-muted-foreground" title={tb.tags.join(', ')}>
                      {tb.tags.length > 0 ? tb.tags.join(', ') : '—'}
                    </TableCell>
                    <TableCell
                      className="max-w-56 truncate py-1.5 text-xs text-muted-foreground"
                      title={tb.fields.map((f) => `${f.name} (${f.type})`).join(', ')}
                    >
                      {tb.fields.length > 0 ? tb.fields.map((f) => f.name).join(', ') : '—'}
                    </TableCell>
                    <TableCell className="py-1.5 text-right text-xs tabular-nums">
                      {tb.rowCount === null ? '—' : tb.rowCount.toLocaleString()}
                    </TableCell>
                    <TableCell className="py-1.5 text-xs text-muted-foreground">{fmtTs(tb.firstAt)}</TableCell>
                    <TableCell className="py-1.5 text-xs text-muted-foreground">{fmtTs(tb.lastAt)}</TableCell>
                    <TableCell className="py-1.5 text-right">
                      <Button variant="ghost" size="sm" className="h-6 px-2 text-xs" onClick={() => openPreview(tb.name)}>
                        {t('influxdb.explore.preview')}
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
        <div className="text-[11px] text-muted-foreground">{t('influxdb.explore.note')}</div>
      </CardContent>

      {preview && (
        <Dialog
          open
          onClose={() => setPreview(null)}
          title={t('influxdb.explore.previewTitle', { table: preview.table })}
          wide
        >
          {preview.loading ? (
            <div className="py-6 text-center text-xs text-muted-foreground">{t('influxdb.explore.previewLoading')}</div>
          ) : preview.error || !preview.data ? (
            <div className="py-6 text-center text-xs text-muted-foreground">{t('influxdb.explore.previewError')}</div>
          ) : preview.data.rows.length === 0 ? (
            <div className="py-6 text-center text-xs text-muted-foreground">{t('influxdb.explore.previewEmpty')}</div>
          ) : (
            <div className="space-y-2">
              {preview.data.truncated && (
                <div className="text-[11px] text-muted-foreground">{t('influxdb.explore.previewTruncated')}</div>
              )}
              <div className="max-h-[60vh] overflow-auto rounded border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      {preview.data.columns.map((c) => (
                        <TableHead key={c} className="h-7 whitespace-nowrap text-[11px]">
                          {c}
                        </TableHead>
                      ))}
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {preview.data.rows.map((row, i) => (
                      <TableRow key={i}>
                        {row.map((v, j) => (
                          <TableCell key={j} className="whitespace-nowrap py-1 font-mono text-[11px] text-muted-foreground">
                            {v === null ? '—' : String(v)}
                          </TableCell>
                        ))}
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </div>
          )}
        </Dialog>
      )}
    </Card>
  );
}