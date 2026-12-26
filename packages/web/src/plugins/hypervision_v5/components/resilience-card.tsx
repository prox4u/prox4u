import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  nodeLossCapacityCheck,
  type EndpointSnapshot,
  type ResilienceResponse,
} from '@prox4u/shared';
import { fetchWhatIfResilience, fetchWhatIfSpof, type WhatIfSpofResponse } from '../../../core/api/apiClient';
import { Badge } from '../../../components/ui/badge';
import { fmtRpo, RTO_TONE } from '../../whatif_v2/pages/resilience-section';

/**
 * OVW-D (plan 49) — carte « Résilience » de la Vue d'ensemble : fusion
 * `cluster-n1` + `whatif-spof` (MASTER Phase 5) + réutilisation du modèle
 * RTO/RPO WIF-C (note plan 45 D4).
 *
 * Une ligne par cluster du périmètre :
 * - **N+1 capacitaire** (`nodeLossCapacityCheck`, snapshot WS — zéro API) :
 *   survit-on à la perte du plus gros nœud (CPU/RAM par ALLOCATION) ;
 * - **Top SPOF** — scénario `node_failure` (`/api/whatif/spof`, cache serveur
 *   5 min) : 1er élément du classement (nœud + VMs en marche perdues + score) ;
 * - **RTO/RPO par site** (`/api/whatif/resilience`, cache serveur 15 min —
 *   modèle WIF-C) : RPO max, VMs à risque / sans RPO, badges RTO.
 *
 * ÉCHECS SILENCIEUX par cluster (« — », jamais de chiffre inventé — pattern
 * backups-overview). La carte ne fetche QUE si elle est dans le layout
 * (defaultInLibrary : ajout utilisateur — bibliothèque).
 */

interface EpData {
  spof: WhatIfSpofResponse | null;
  res: ResilienceResponse | null;
}

export function ResilienceCard({ endpoints, refreshSignal = 0 }: { endpoints: EndpointSnapshot[]; refreshSignal?: number }) {
  const { t } = useTranslation();
  const [byEp, setByEp] = useState<Record<string, EpData>>({});
  const idsKey = endpoints.map((e) => e.id).join(',');

  const load = useCallback(
    async (refresh = false) => {
      const ids = idsKey ? idsKey.split(',') : [];
      if (ids.length === 0) {
        setByEp({});
        return;
      }
      // allSettled : un endpoint en échec ne vide pas les autres (échec silencieux —
      // les données déjà vues sont conservées, sinon « — »).
      const results = await Promise.allSettled(
        ids.map(async (id) => {
          const [spof, res] = await Promise.all([
            fetchWhatIfSpof(id, 'node_failure', { refresh }),
            fetchWhatIfResilience(id, refresh),
          ]);
          return { spof, res } satisfies EpData;
        }),
      );
      setByEp((prev) => {
        const next: Record<string, EpData> = {};
        results.forEach((r, i) => {
          const id = ids[i]!;
          if (r.status === 'fulfilled') next[id] = r.value;
          else if (prev[id]) next[id] = prev[id];
        });
        return next;
      });
    },
    [idsKey],
  );

  // Chargement au montage / changement de périmètre.
  useEffect(() => {
    void load();
  }, [load]);

  // Signal de refresh (coordinateur 5 min — OVW-D commit ②) → refresh forcé.
  const prevSignal = useRef(refreshSignal);
  useEffect(() => {
    if (prevSignal.current !== refreshSignal) {
      prevSignal.current = refreshSignal;
      void load(true);
    }
  }, [refreshSignal, load]);

  // Intervalle 5 min propre (sera remplacé par le coordinateur au commit ②).
  useEffect(() => {
    const id = setInterval(() => void load(), 5 * 60 * 1000);
    return () => clearInterval(id);
  }, [load]);

  const rows = useMemo(() => endpoints.map((ep) => ({ ep, data: byEp[ep.id] ?? null })), [endpoints, byEp]);

  if (endpoints.length === 0) {
    return <p className="p-3 text-sm text-muted-foreground">{t('overview.resilience.empty')}</p>;
  }

  return (
    <div className="h-full overflow-y-auto">
      {rows.map(({ ep, data }) => {
        const snap = ep.snapshot;
        const n1 = nodeLossCapacityCheck(snap?.nodes ?? []);
        const top = data?.spof?.results?.[0] ?? null;
        const downVms = top ? top.outcomes.filter((o) => o.kind === 'down').length : 0;
        const sites = data?.res?.sites ?? [];
        const n1Tip =
          n1.verdict === 'na'
            ? undefined
            : t('overview.resilience.n1.tip', {
                lost: n1.lostCores ?? 0,
                free: n1.freeCoresOther ?? 0,
                lostMem: formatGiB(n1.lostMemBytes ?? 0),
                freeMem: formatGiB(n1.freeMemOther ?? 0),
              });
        return (
          <div key={ep.id} className="border-b px-3 py-2 last:border-0">
            <div className="flex flex-wrap items-center gap-2">
              <Link
                to={`/e/${encodeURIComponent(ep.id)}`}
                className="text-xs font-semibold hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                {ep.name}
              </Link>
              <span className="text-[10px] text-muted-foreground">
                {t('overview.resilience.nodes', { online: snap?.cluster.nodesOnline ?? 0, total: snap?.cluster.nodesTotal ?? 0 })}
              </span>
              <Link
                to={`/whatif?ep=${encodeURIComponent(ep.id)}&scenario=node_failure`}
                className="ml-auto text-[10px] text-primary hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                {t('overview.resilience.link')}
              </Link>
            </div>
            <div className="mt-1.5 grid gap-1.5 lg:grid-cols-3">
              {/* --- N+1 capacitaire (snapshot WS — zéro API) --------------------- */}
              <div className="rounded-lg border bg-muted/20 px-2.5 py-1.5">
                <div className="text-[10px] uppercase tracking-wide text-muted-foreground">{t('overview.resilience.n1.label')}</div>
                {n1.verdict === 'na' ? (
                  <span className="text-xs text-muted-foreground">{t('overview.resilience.n1.na')}</span>
                ) : (
                  <span className="mt-0.5 flex items-center gap-1.5" title={n1Tip}>
                    <Badge tone={n1.verdict === 'ok' ? 'ok' : 'crit'}>{n1.verdict === 'ok' ? '✓' : '✗'}</Badge>
                    <span className="text-xs">
                      {n1.verdict === 'ok'
                        ? t('overview.resilience.n1.ok', { node: n1.lostNode })
                        : t('overview.resilience.n1.crit', { node: n1.lostNode })}
                    </span>
                  </span>
                )}
              </div>
              {/* --- Top SPOF (panne de nœud, cache serveur 5 min) ---------------- */}
              <div className="rounded-lg border bg-muted/20 px-2.5 py-1.5">
                <div className="text-[10px] uppercase tracking-wide text-muted-foreground">{t('overview.resilience.spof.label')}</div>
                {top == null ? (
                  <span className="text-xs text-muted-foreground">—</span>
                ) : (
                  <span className="mt-0.5 block text-xs" title={t('overview.resilience.spof.tip', { score: top.spofScore.toFixed(1) })}>
                    <span className="font-medium">{top.element.id}</span>
                    {' · '}
                    {t('overview.resilience.spof.value', { vms: downVms, affected: top.affectedCount })}
                  </span>
                )}
              </div>
              {/* --- RTO/RPO par site (modèle WIF-C, cache 15 min) ---------------- */}
              <div className="rounded-lg border bg-muted/20 px-2.5 py-1.5">
                <div className="text-[10px] uppercase tracking-wide text-muted-foreground">{t('overview.resilience.rpo.label')}</div>
                {sites.length === 0 ? (
                  <span className="text-xs text-muted-foreground">—</span>
                ) : (
                  <div className="mt-0.5 space-y-1">
                    {sites.map((s) => (
                      <div key={s.site ?? '__none'} className="text-xs">
                        <span className="font-medium">{s.site ?? t('whatif.resilience.noSite')}</span>
                        {' : '}
                        {t('overview.resilience.rpo.site', {
                          rpo: fmtRpo(s.maxRpoHours, t),
                          atRisk: s.atRiskCount,
                          noRpo: s.noRpoCount,
                        })}
                        <span className="ml-1 inline-flex flex-wrap gap-1 align-middle">
                          {(['relocate', 'restart', 'restore', 'unknown'] as const).map(
                            (k) =>
                              s.rtoCounts[k] > 0 && (
                                <Badge key={k} tone={RTO_TONE[k]}>
                                  {t(`whatif.resilience.rto.${k}`)} · {s.rtoCounts[k]}
                                </Badge>
                              ),
                          )}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** Octets → Gi lisible (tooltip N+1 — même convention que les cartes capacité). */
function formatGiB(bytes: number): string {
  const gib = bytes / (1024 * 1024 * 1024);
  return gib >= 10 ? `${Math.round(gib)} Gio` : `${gib.toFixed(1)} Gio`;
}