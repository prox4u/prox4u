import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ChevronRight } from 'lucide-react';
import { buildSitesMapAligned } from '@prox4u/shared';
import type { EndpointMeta, EndpointSnapshot, PraReport, SitesMapHealth } from '@prox4u/shared';

/**
 * Plan 22 (22.4) — ARBORESCENCE TOPOLOGIQUE (option 2) : explorateur repliable
 * cluster > site > bâtiment > salle > nœud, avec INDENTATION RENFORCÉE par
 * niveau (24 px) + guide vertical discret (demande utilisateur : lisibilité).
 * Métriques par niveau à droite (comptes en ligne, absorption PRA, CPU/RAM des
 * nœuds). Widget « avancé » → MAGASIN (bibliothèque) par défaut.
 *
 * Add-only : nouveau widget overview, same modèle pur `buildSitesMapAligned`
 * que la carte des sites et le schéma cluster (source de vérité unique).
 */

const HEALTH_DOT: Record<SitesMapHealth, string> = { ok: 'bg-ok', warn: 'bg-warn', crit: 'bg-crit' };

/** Ligne repliable (niveau intermédiaire) — `<details>` + chevron + guide. */
function TreeBranch({
  label,
  health,
  metric,
  children,
  defaultOpen = true,
}: {
  label: string;
  health: SitesMapHealth;
  metric?: string;
  children: React.ReactNode;
  defaultOpen?: boolean;
}) {
  return (
    <details open={defaultOpen} className="group">
      <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded px-1 py-1 text-xs hover:bg-secondary [&::-webkit-details-marker]:hidden">
        <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground transition-transform group-open:rotate-90" />
        <span className={`h-2 w-2 shrink-0 rounded-full ${HEALTH_DOT[health]}`} />
        <span className="min-w-0 truncate font-medium" title={label}>
          {label}
        </span>
        {metric ? <span className="ml-auto shrink-0 pl-2 text-[10px] tabular-nums text-muted-foreground">{metric}</span> : null}
      </summary>
      {/* Indentation renforcée (ml+pl = 24 px) + guide vertical par niveau ;
          l'imbrication cumulative produit le décalage progressif demandé. */}
      <div className="ml-3 space-y-0.5 border-l border-border/60 pl-3">{children}</div>
    </details>
  );
}

/** Feuille nœud — ligne simple (pas repliable), clic → page nœud. */
function TreeLeaf({ endpointId, name, health, metric }: { endpointId: string; name: string; health: SitesMapHealth; metric?: string }) {
  return (
    <Link
      to={`/e/${encodeURIComponent(endpointId)}/n/${encodeURIComponent(name)}`}
      className="flex items-center gap-1.5 rounded px-1 py-1 text-xs hover:bg-secondary"
      title={name}
    >
      <span className="w-3 shrink-0" />
      <span className={`h-2 w-2 shrink-0 rounded-full ${HEALTH_DOT[health]}`} />
      <span className="min-w-0 truncate">{name}</span>
      {metric ? <span className="ml-auto shrink-0 pl-2 text-[10px] tabular-nums text-muted-foreground">{metric}</span> : null}
    </Link>
  );
}

export interface TopologyTreeBodyProps {
  /** endpoints du PÉRIMÈTRE global (D1) */
  eps: EndpointSnapshot[];
  meta?: Record<string, EndpointMeta> | null;
  pra?: PraReport | null;
}

export function TopologyTreeBody({ eps, meta, pra }: TopologyTreeBodyProps) {
  const { t } = useTranslation();
  const model = useMemo(() => buildSitesMapAligned(eps, meta, pra), [eps, meta, pra]);

  // Métriques CPU/RAM par nœud (snapshot) — clé `endpointId/nœud` (unicité).
  const nodeMetric = useMemo(() => {
    const m = new Map<string, string>();
    for (const ep of eps) {
      for (const n of ep.snapshot?.nodes ?? []) {
        const cpu = typeof n.cpuPct === 'number' ? Math.round(n.cpuPct) : null;
        const ram = typeof n.ramPct === 'number' ? Math.round(n.ramPct) : null;
        const parts: string[] = [];
        if (cpu !== null) parts.push(`CPU ${cpu} %`);
        if (ram !== null) parts.push(`RAM ${ram} %`);
        if (parts.length > 0) m.set(`${ep.id}/${n.node}`, parts.join(' · '));
      }
    }
    return m;
  }, [eps]);

  if (model.sites.length === 0 && model.unmappedNodes.length === 0) {
    return (
      <div className="flex h-full items-center justify-center p-3">
        <p className="max-w-md text-center text-sm text-muted-foreground">{t('overview.topologyTree.empty')}</p>
      </div>
    );
  }

  const groups = eps
    .map((ep) => ({ ep, sites: model.sites.filter((s) => s.endpointId === ep.id) }))
    .filter((g) => g.sites.length > 0);

  return (
    <div className="h-full space-y-2 overflow-y-auto p-3 text-sm">
      {groups.map(({ ep, sites }) => {
        const health: SitesMapHealth = sites.some((s) => s.health === 'crit') ? 'crit' : sites.some((s) => s.health === 'warn') ? 'warn' : 'ok';
        const online = sites.reduce((a, s) => a + s.onlineCount, 0);
        const total = sites.reduce((a, s) => a + s.nodes.length, 0);
        const worst = Math.max(...sites.flatMap((s) => s.buildings.map((b) => b.absorptionPct ?? -1)), ...sites.map((s) => s.absorptionPct ?? -1), -1);
        return (
          <TreeBranch
            key={ep.id}
           
            label={ep.name}
            health={ep.ok ? health : 'crit'}
            metric={`${online}/${total}${worst >= 0 ? ` · PRA ${Math.round(worst)} %` : ''}`}
          >
            {sites.map((s) => (
              <TreeBranch key={s.siteId} label={s.siteName} health={s.health} metric={`${s.onlineCount}/${s.knownCount}${s.absorptionPct !== null ? ` · PRA ${Math.round(s.absorptionPct)} %` : ''}`}>
                {s.buildings.length > 0
                  ? s.buildings.map((b) => (
                      <TreeBranch key={`${s.siteId}/${b.batiment}`} label={b.batiment} health={b.health} metric={`${b.onlineCount}/${b.nodes.length}${b.absorptionPct !== null ? ` · PRA ${Math.round(b.absorptionPct)} %` : ''}`}>
                        {b.rooms.map((r) => (
                          <TreeBranch key={`${s.siteId}/${b.batiment}/${r.salle}`} label={r.salle || '—'} health={r.health} metric={t('overview.topologyTree.nodeCount', { n: r.nodes.length })}>
                            {r.nodes.map((n) => (
                              <TreeLeaf
                                key={`${s.siteId}/${b.batiment}/${r.salle}/${n.name}`}
                                endpointId={s.endpointId ?? ep.id}
                                name={n.name}
                                health={n.online === true ? 'ok' : n.online === false ? 'crit' : 'warn'}
                                metric={nodeMetric.get(`${s.endpointId ?? ep.id}/${n.name}`) ?? (n.online === true ? t('overview.sitesMap.legendOk') : n.online === false ? t('overview.sitesMap.legendCrit') : t('overview.sitesMap.unknownNode'))}
                              />
                            ))}
                          </TreeBranch>
                        ))}
                      </TreeBranch>
                    ))
                  : // Repli sans topologie : nœuds directement sous le site.
                    s.nodes.map((n) => (
                      <TreeLeaf
                        key={`${s.siteId}/${n.name}`}
                        endpointId={s.endpointId ?? ep.id}
                        name={n.name}
                        health={n.online === true ? 'ok' : n.online === false ? 'crit' : 'warn'}
                        metric={nodeMetric.get(`${s.endpointId ?? ep.id}/${n.name}`) ?? (n.online === true ? t('overview.sitesMap.legendOk') : n.online === false ? t('overview.sitesMap.legendCrit') : t('overview.sitesMap.unknownNode'))}
                      />
                    ))}
              </TreeBranch>
            ))}
          </TreeBranch>
        );
      })}

      {/* Filet de sécurité : nœuds non mappés. */}
      {model.unmappedNodes.length > 0 && (
        <div className="rounded-lg border border-warn/30 bg-warn/10 p-2 text-xs text-warn">
          {t('overview.sitesMap.unmapped', { nodes: model.unmappedNodes.join(', ') })}
        </div>
      )}
    </div>
  );
}