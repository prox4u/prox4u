import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { fetchConfigDriftSummary, type ConfigDriftSummary } from '../../../core/api/apiClient';
import { Badge } from '../../../components/ui/badge';
import { Skeleton } from '../../../components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../../components/ui/table';
import { formatUptime } from '../../../lib/utils';

/**
 * Vue d'ensemble v5 — carte « Dérive de configuration » (DRF-D2, plan 52 ;
 * spéc 11 §D-2) : une ligne par cluster du périmètre — compteurs par GRAVITÉ
 * (critique/moyenne/faible), total réel, badge « partiel », âge de la référence,
 * dernier instantané, dernier événement. Clic ligne → détail `/drift?ep=<id>`.
 *
 * Source : GET /api/config-drift (résumé enrichi DRF-D1 — add-only). Refresh
 * 5 min avec minuteur SUSPENDU onglet caché (pattern B5) ; échec SILENCIEUX
 * (dernières données conservées, sinon « — »). Champs enrichis OPTIONNELS :
 * serveur avant relance → résumé legacy → compteurs gravité « — » (total seul).
 */

const REFRESH_MS = 5 * 60 * 1000;

function fmtDateTime(t: number | null | undefined): string {
  if (t == null) return '—';
  try {
    return new Date(t).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' });
  } catch {
    return '—';
  }
}

export function DriftSummaryBody({ eps }: { eps: Array<{ id: string; name: string }> }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [summary, setSummary] = useState<ConfigDriftSummary | null>(null);
  const [loading, setLoading] = useState(true);

  // Fetch 5 min — minuteur SUSPENDU onglet caché (rechargement immédiat au
  // retour visible) ; échec silencieux (on garde les dernières données).
  useEffect(() => {
    let cancelled = false;
    const load = () => {
      fetchConfigDriftSummary()
        .then((r) => {
          if (!cancelled) setSummary(r);
        })
        .catch(() => {
          /* silencieux — « — » plutôt qu'une erreur criante. */
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    };
    load();
    let id: ReturnType<typeof setInterval> | null = null;
    const start = () => {
      if (id === null && document.visibilityState === 'visible') id = setInterval(load, REFRESH_MS);
    };
    const stop = () => {
      if (id !== null) {
        clearInterval(id);
        id = null;
      }
    };
    const onVis = () => {
      if (document.visibilityState === 'visible') {
        stop();
        load(); // données fraîches au retour sur l'onglet
        start();
      } else {
        stop();
      }
    };
    start();
    document.addEventListener('visibilitychange', onVis);
    return () => {
      cancelled = true;
      stop();
      document.removeEventListener('visibilitychange', onVis);
    };
  }, []);

  const byEp = useMemo(() => {
    const m = new Map<string, ConfigDriftSummary['endpoints'][number]>();
    for (const e of summary?.endpoints ?? []) m.set(e.endpointId, e);
    return m;
  }, [summary]);

  if (loading) return <Skeleton className="h-full w-full" />;

  if (eps.length === 0) {
    return (
      <div className="flex h-full items-center justify-center p-3 text-center text-xs text-muted-foreground">
        {t('drift.clusters.noEndpoint')}
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col">
      <div className="min-h-0 flex-1 overflow-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="font-medium">{t('drift.endpoint')}</TableHead>
              <TableHead className="text-right" title={t('drift.sev.crit')}>{t('drift.clusters.crit')}</TableHead>
              <TableHead className="text-right" title={t('drift.sev.medium')}>{t('drift.clusters.medium')}</TableHead>
              <TableHead className="text-right" title={t('drift.sev.low')}>{t('drift.clusters.low')}</TableHead>
              <TableHead className="text-right font-semibold">{t('drift.clusters.total')}</TableHead>
              <TableHead>{t('drift.clusters.baselineAge')}</TableHead>
              <TableHead>{t('drift.lastSnapshot')}</TableHead>
              <TableHead>{t('drift.clusters.lastEvent')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {eps.map((ep) => {
              const row = byEp.get(ep.id);
              const sev = row?.severityCounts;
              const total = row?.diffTotal ?? row?.diffCount ?? 0;
              return (
                <TableRow
                  key={ep.id}
                  className="cursor-pointer"
                  onClick={() => navigate(`/drift?ep=${encodeURIComponent(ep.id)}`)}
                  title={t('drift.clusters.rowHint', { name: ep.name })}
                >
                  <TableCell className="font-medium">
                    {ep.name}
                    {row?.partial && (
                      <Badge tone="warn" className="ml-2 px-1.5 py-0 text-[10px]" title={t('drift.clusters.partialTitle')}>
                        {t('drift.clusters.partial')}
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{sev ? sev.crit : '—'}</TableCell>
                  <TableCell className="text-right tabular-nums">{sev ? sev.medium : '—'}</TableCell>
                  <TableCell className="text-right tabular-nums">{sev ? sev.low : '—'}</TableCell>
                  <TableCell className="text-right font-semibold tabular-nums">
                    {row == null ? '—' : total > 0 ? <span className="text-crit">{total}</span> : <span className="text-ok">0</span>}
                  </TableCell>
                  <TableCell className="tabular-nums text-muted-foreground">
                    {/* Dégradation legacy (résumé sans baselineAgeSec — serveur
                        avant relance) : « — » et NON « Pas de référence ». */}
                    {row == null
                      ? '—'
                      : !row.hasBaseline
                        ? t('drift.clusters.noBaseline')
                        : row.baselineAgeSec != null
                          ? formatUptime(row.baselineAgeSec)
                          : '—'}
                  </TableCell>
                  <TableCell className="tabular-nums text-muted-foreground">{fmtDateTime(row?.lastSnapshotAt)}</TableCell>
                  <TableCell className="tabular-nums text-muted-foreground">{fmtDateTime(row?.lastEventAt)}</TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>
      <div className="border-t px-3 py-1.5 text-[11px] text-muted-foreground">{t('drift.clusters.hint')}</div>
    </div>
  );
}