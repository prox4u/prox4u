import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { RadioTower, Info } from 'lucide-react';
import type { FreshnessState, InfluxFreshnessResponse } from '@prox4u/shared';
import { fetchInfluxFreshness } from '../../../core/api/apiClient';
import { Card, CardContent, CardHeader, CardTitle } from '../../../components/ui/card';
import { Badge } from '../../../components/ui/badge';
import { Dialog } from '../../../components/ui/dialog';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../../components/ui/table';
import { Skeleton } from '../../../components/ui/skeleton';
import { cn } from '../../../lib/utils';

// Tons par état (INF-B/B4 affinement) : `silent` (muet inattendu, mais le nœud
// écrit ailleurs) = ambre ; `never` (nœud jamais vu — le plus grave) = rouge ;
// `na` (silence attendu : 0 VM, VM sans capteurs) = gris neutre.
const STATE_TONE: Record<FreshnessState, 'ok' | 'warn' | 'crit' | 'default'> = {
  ok: 'ok',
  late: 'warn',
  silent: 'warn',
  never: 'crit',
  na: 'default',
};

/** Ordre d'affichage des badges de comptage (du plus bénin au plus grave). */
const COUNT_STATES: FreshnessState[] = ['ok', 'late', 'silent', 'never', 'na'];

/** Clé i18n de la description d'une source (id snake_case → suffixe camelCase, comme `src.*`). */
const descKeyOf = (id: string) => `influxdb.freshness.sourceDesc.${id.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())}`;

/** Âge relatif (« il y a N s / min / h / j ») — paliers honnêtes (pas de « 0 h »). */
function fmtAgo(sec: number | null, t: (k: string, o?: Record<string, unknown>) => string): string {
  if (sec == null) return '—';
  if (sec < 60) return t('influxdb.freshness.ago.secs', { n: sec });
  if (sec < 3600) return t('influxdb.freshness.ago.min', { n: Math.round(sec / 60) });
  const h = Math.round(sec / 3600);
  if (h < 48) return t('influxdb.freshness.ago.hours', { n: h });
  return t('influxdb.freshness.ago.days', { n: Math.round(h / 24) });
}

/**
 * Carte « Fraîcheur des données » (INF-B/B4, plan 33 — spec 07 §B4) : dernier
 * point PAR NŒUD × SOURCE (poller API PVE + agent Telegraf), âge et état
 * (ok / en retard / muet / jamais vu / sans objet). Tableau filtrable par état,
 * info-bulle d'aide sur les 5 états. Refresh 60 s (aligné sur le cache serveur).
 * Un nœud est lié vers sa page (node-ref).
 */
export function InfluxFreshnessCard() {
  const { t } = useTranslation();
  const [data, setData] = useState<InfluxFreshnessResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [stateFilter, setStateFilter] = useState<FreshnessState | ''>('');
  const [infoOpen, setInfoOpen] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const load = () => {
      fetchInfluxFreshness()
        .then((r) => {
          if (!cancelled) setData(r);
        })
        .catch((err) => console.warn('chargement /api/influxdb/freshness en échec', err))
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
  }, []);

  const sourceLabel = useMemo(() => {
    const m = new Map<string, string>();
    for (const s of data?.sources ?? []) m.set(s.id, t(s.labelKey));
    return m;
  }, [data, t]);

  const rows = useMemo(() => {
    const all = data?.rows ?? [];
    return stateFilter === '' ? all : all.filter((r) => r.state === stateFilter);
  }, [data, stateFilter]);

  const counts = data?.counts;

  return (
    <Card className="border">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <RadioTower className="h-4 w-4 text-muted-foreground" />
          {t('influxdb.freshness.title')}
          {counts && (
            <span className="ml-auto flex items-center gap-1.5 text-xs font-normal">
              {COUNT_STATES.map((s) => (
                <Badge key={s} tone={STATE_TONE[s]}>
                  {t(`influxdb.freshness.count.${s}`, { n: counts[s] })}
                </Badge>
              ))}
            </span>
          )}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        {!data ? (
          loading ? (
            <Skeleton className="h-40 w-full" />
          ) : (
            <div className="text-sm text-muted-foreground">{t('influxdb.freshness.unavailable')}</div>
          )
        ) : !data.enabled ? (
          <div className="text-sm text-muted-foreground">{t('influxdb.freshness.disabled')}</div>
        ) : (
          <>
            {/* Filtre par état (chips) — « tous » par défaut. */}
            <div className="flex flex-wrap items-center gap-1.5">
              {(['', 'ok', 'late', 'silent', 'never', 'na'] as const).map((s) => (
                <button
                  key={s || 'all'}
                  type="button"
                  onClick={() => setStateFilter(s)}
                  aria-pressed={stateFilter === s}
                  className={cn(
                    'rounded-full border px-2 py-0.5 text-xs transition-colors',
                    stateFilter === s ? 'border-primary bg-primary/10 text-primary' : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {s === '' ? t('influxdb.freshness.filter.all') : t(`influxdb.freshness.state.${s}`)}
                </button>
              ))}
              <button
                type="button"
                onClick={() => setInfoOpen(true)}
                className="ml-1 inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
              >
                <Info className="h-3 w-3" />
                {t('influxdb.freshness.info')}
              </button>
              <span className="ml-auto text-xs text-muted-foreground">
                {t('influxdb.freshness.window', { h: Math.round(data.windowSec / 3600) })}
              </span>
            </div>
            {rows.length === 0 ? (
              <div className="py-4 text-center text-sm text-muted-foreground">{t('influxdb.freshness.empty')}</div>
            ) : (
              <div className="max-h-96 overflow-auto rounded-md border">
                <Table>
                  <TableHeader>
                    <tr>
                      <TableHead>{t('influxdb.freshness.col.cluster')}</TableHead>
                      <TableHead>{t('influxdb.freshness.col.node')}</TableHead>
                      <TableHead>{t('influxdb.freshness.col.source')}</TableHead>
                      <TableHead className="text-right">{t('influxdb.freshness.col.last')}</TableHead>
                      <TableHead>{t('influxdb.freshness.col.state')}</TableHead>
                    </tr>
                  </TableHeader>
                  <TableBody>
                    {rows.map((r) => (
                      <TableRow key={`${r.cluster}/${r.node}/${r.source}`}>
                        <TableCell className="text-xs text-muted-foreground">{r.cluster || '—'}</TableCell>
                        <TableCell>
                          {r.cluster ? (
                            <Link
                              to={`/e/${encodeURIComponent(r.cluster)}/n/${encodeURIComponent(r.node)}`}
                              className="text-xs font-medium text-primary hover:underline"
                            >
                              {r.node}
                            </Link>
                          ) : (
                            <span className="text-xs font-medium">{r.node}</span>
                          )}
                        </TableCell>
                        <TableCell className="text-xs">{sourceLabel.get(r.source) ?? r.source}</TableCell>
                        <TableCell className="text-right text-xs tabular-nums text-muted-foreground" title={`seuil ${r.thresholdSec}s`}>
                          {fmtAgo(r.ageSec, t)}
                        </TableCell>
                        <TableCell>
                          <Badge tone={STATE_TONE[r.state]}>{t(`influxdb.freshness.state.${r.state}`)}</Badge>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
            <Dialog open={infoOpen} onClose={() => setInfoOpen(false)} title={t('influxdb.freshness.infoTitle')} wide>
              <div className="space-y-4 text-sm">
                <section>
                  <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    {t('influxdb.freshness.infoStates')}
                  </h3>
                  <ul className="space-y-2">
                    {COUNT_STATES.map((s) => (
                      <li key={s} className="flex items-start gap-2">
                        <Badge tone={STATE_TONE[s]} className="mt-0.5 shrink-0">
                          {t(`influxdb.freshness.state.${s}`)}
                        </Badge>
                        <span className="text-xs leading-relaxed text-muted-foreground">{t(`influxdb.freshness.stateDesc.${s}`)}</span>
                      </li>
                    ))}
                  </ul>
                </section>
                <section>
                  <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    {t('influxdb.freshness.infoSources')}
                  </h3>
                  <ul className="space-y-2">
                    {(data.sources ?? []).map((s) => (
                      <li key={s.id}>
                        <div className="text-xs font-medium">{t(s.labelKey)}</div>
                        <div className="text-xs leading-relaxed text-muted-foreground">{t(descKeyOf(s.id))}</div>
                      </li>
                    ))}
                  </ul>
                </section>
                <p className="border-t pt-2 text-[11px] text-muted-foreground">{t('influxdb.freshness.infoNote')}</p>
              </div>
            </Dialog>
          </>
        )}
      </CardContent>
    </Card>
  );
}