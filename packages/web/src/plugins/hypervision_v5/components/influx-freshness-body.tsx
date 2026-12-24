import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { FreshnessState, InfluxFreshnessResponse } from '@prox4u/shared';
import { fetchInfluxFreshness } from '../../../core/api/apiClient';
import { Badge } from '../../../components/ui/badge';
import { Skeleton } from '../../../components/ui/skeleton';

/** Priorité d'état (pire d'abord) pour le résumé par nœud. `na` = silence attendu, jamais un problème. */
const STATE_RANK: Record<FreshnessState, number> = { never: 3, silent: 2, late: 1, ok: 0, na: -1 };
// Tons alignés sur la carte fraîcheur : `silent` = ambre, `never` = rouge, `na` = gris.
const STATE_TONE: Record<FreshnessState, 'ok' | 'warn' | 'crit' | 'default'> = {
  ok: 'ok',
  late: 'warn',
  silent: 'warn',
  never: 'crit',
  na: 'default',
};

/** Résumé par nœud : pire état + nombre de sources en problème. */
interface NodeSummary {
  cluster: string;
  node: string;
  worst: FreshnessState;
  problemSources: number;
  totalSources: number;
}

/**
 * Widget « Fraîcheur InfluxDB » de la vue d'ensemble (INF-B/B4, plan 33 —
 * spec 07 §B4) : la donnée est-elle encore produite, par nœud et par source ?
 * KPIs d'état (ok / en retard / muet / jamais vu / sans objet) + liste des
 * NŒUDS EN PROBLÈME (au moins une source en retard/muette/jamais vue — les
 * silences attendus `na` ne comptent PAS comme problème), liés vers leur page
 * nœud (node-ref). Refresh 60 s (aligné sur le cache serveur).
 */
export function InfluxFreshnessBody() {
  const { t } = useTranslation();
  const [data, setData] = useState<InfluxFreshnessResponse | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    const load = () => {
      fetchInfluxFreshness()
        .then((r) => {
          if (!cancelled) setData(r);
        })
        .catch((err) => console.warn('chargement /api/influxdb/freshness (overview) en échec', err))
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

  // Résumé par nœud (pire état + sources en problème), triés pire d'abord.
  const nodes = useMemo<NodeSummary[]>(() => {
    const byNode = new Map<string, NodeSummary>();
    for (const r of data?.rows ?? []) {
      const key = `${r.cluster}/${r.node}`;
      let s = byNode.get(key);
      if (!s) {
        s = { cluster: r.cluster, node: r.node, worst: 'ok', problemSources: 0, totalSources: 0 };
        byNode.set(key, s);
      }
      s.totalSources++;
      if (r.state !== 'ok' && r.state !== 'na') {
        s.problemSources++;
        if (STATE_RANK[r.state] > STATE_RANK[s.worst]) s.worst = r.state;
      }
    }
    return [...byNode.values()]
      .filter((s) => s.problemSources > 0)
      .sort((a, b) => STATE_RANK[b.worst] - STATE_RANK[a.worst] || a.node.localeCompare(b.node));
  }, [data]);

  if (loading && !data) return <Skeleton className="h-full w-full" />;
  if (!data || !data.enabled) {
    return (
      <div className="flex h-full items-center justify-center p-3 text-sm text-muted-foreground">
        {t('influxdb.freshness.disabled')}
      </div>
    );
  }

  const c = data.counts;
  return (
    <div className="flex h-full flex-col gap-2 p-3">
      <div className="grid grid-cols-5 gap-2 text-center text-sm">
        <div>
          <div className="font-semibold tabular-nums text-ok">{c.ok}</div>
          <div className="text-[10px] text-muted-foreground">{t('influxdb.freshness.state.ok')}</div>
        </div>
        <div>
          <div className="font-semibold tabular-nums text-warn">{c.late}</div>
          <div className="text-[10px] text-muted-foreground">{t('influxdb.freshness.state.late')}</div>
        </div>
        <div>
          <div className="font-semibold tabular-nums text-warn">{c.silent}</div>
          <div className="text-[10px] text-muted-foreground">{t('influxdb.freshness.state.silent')}</div>
        </div>
        <div>
          <div className="font-semibold tabular-nums text-crit">{c.never}</div>
          <div className="text-[10px] text-muted-foreground">{t('influxdb.freshness.state.never')}</div>
        </div>
        <div>
          <div className="font-semibold tabular-nums text-muted-foreground">{c.na}</div>
          <div className="text-[10px] text-muted-foreground">{t('influxdb.freshness.state.na')}</div>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {nodes.length === 0 ? (
          <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
            {t('influxdb.freshness.allFresh')}
          </div>
        ) : (
          <ul className="space-y-1">
            {nodes.slice(0, 8).map((s) => (
              <li key={`${s.cluster}/${s.node}`}>
                <Link
                  to={`/e/${encodeURIComponent(s.cluster)}/n/${encodeURIComponent(s.node)}`}
                  className="flex items-center justify-between gap-2 rounded-md border px-2 py-1 text-xs transition-colors hover:bg-muted/50"
                >
                  <span className="min-w-0 flex-1 truncate font-medium">{s.node}</span>
                  <span className="shrink-0 text-[11px] text-muted-foreground">
                    {t('influxdb.freshness.problemSources', { n: s.problemSources, total: s.totalSources })}
                  </span>
                  <Badge tone={STATE_TONE[s.worst]} className="shrink-0">
                    {t(`influxdb.freshness.state.${s.worst}`)}
                  </Badge>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
      <Link to="/influxdb" className="text-xs text-primary hover:underline">
        {t('influxdb.title')} →
      </Link>
    </div>
  );
}