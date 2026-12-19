import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { EndpointMeta, EndpointSnapshot, OverviewScope } from '@prox4u/shared';
import { Button } from '../../../components/ui/button';
import { Select } from '../../../components/ui/input';

/**
 * Barre de périmètre GLOBAL de la vue d'ensemble (plan 21 — OVW-C/C1).
 *
 * Facettes PHYSIQUES (clusters en multi-sélection + site + environnement)
 * appliquées à TOUS les widgets de la page. Add-only : le sélecteur d'en-tête
 * (réglage fin par graphique) et le widget `globalPra` (« parc entier ») sont
 * CONSERVÉS à côté.
 *
 * L'état est porté par la page : l'URL `?scope=` prime (vue partageable),
 * sinon le périmètre mémorisé (user-config `overviewV5.scope`). La facet tag
 * est volontairement absente (les tags n'existent qu'au niveau VM — décision
 * utilisateur 2026-12-19) : l'attente tag est servie au niveau VM.
 */
export interface ScopeBarProps {
  /** tous les endpoints (options clusters + dérivation sites/environnements) */
  eps: EndpointSnapshot[];
  /** métadonnées clusters.json (snapshot WS) — options sites/environnements */
  meta?: Record<string, EndpointMeta>;
  /** périmètre courant (null = « tous ») */
  scope: OverviewScope | null;
  onChange: (scope: OverviewScope | null) => void;
  /** ids de clusters demandés mais inconnus (jamais inventés — avertissement) */
  unresolved?: string[];
}

export function ScopeBar({ eps, meta, scope, onChange, unresolved = [] }: ScopeBarProps) {
  const { t } = useTranslation();

  const sites = useMemo(() => {
    const set = new Set<string>();
    for (const ep of eps) for (const n of meta?.[ep.id]?.topology?.nodes ?? []) if (n.site) set.add(n.site);
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [eps, meta]);

  const envs = useMemo(() => {
    const set = new Set<string>();
    for (const ep of eps) {
      const e = meta?.[ep.id]?.env;
      if (e) set.add(e);
    }
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [eps, meta]);

  const clustersSel = scope?.clusters ?? [];
  const sitesSel = scope?.sites ?? [];
  const active = scope !== null && (clustersSel.length > 0 || sitesSel.length > 0 || (scope.env ?? '') !== '');

  /** Émet un périmètre nettoyé : facette vide = facette inactive ; tout vide → null. */
  const emit = (next: OverviewScope) => {
    const clean: OverviewScope = {};
    if (next.clusters && next.clusters.length > 0) clean.clusters = next.clusters;
    if (next.sites && next.sites.length > 0) clean.sites = next.sites;
    if (next.env) clean.env = next.env;
    onChange(Object.keys(clean).length > 0 ? clean : null);
  };

  const toggleCluster = (id: string) => {
    const cur = new Set(clustersSel);
    if (cur.has(id)) cur.delete(id);
    else cur.add(id);
    emit({ ...scope, clusters: [...cur] });
  };

  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-xs font-medium text-muted-foreground">{t('overview.scope.label')}</span>

      {/* Clusters — multi-sélection (popover natif <details>, accessible). */}
      <details className="relative">
        <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors hover:bg-secondary [&::-webkit-details-marker]:hidden">
          {t('overview.scope.clusters')}
          {clustersSel.length > 0 && (
            <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-semibold text-primary">{clustersSel.length}</span>
          )}
          <span aria-hidden>▾</span>
        </summary>
        <div className="absolute z-20 mt-1 w-60 rounded-lg border bg-card p-2 shadow-lg">
          <label className="flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-xs hover:bg-secondary">
            <input type="checkbox" checked={clustersSel.length === 0} onChange={() => emit({ ...scope, clusters: [] })} />
            {t('overview.allClusters')}
          </label>
          {eps.map((ep) => (
            <label key={ep.id} className="flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-xs hover:bg-secondary">
              <input type="checkbox" checked={clustersSel.includes(ep.id)} onChange={() => toggleCluster(ep.id)} />
              <span className="truncate">{ep.name}</span>
            </label>
          ))}
        </div>
      </details>

      {/* Sites — sélection simple (topologie clusters.json). */}
      <Select
        value={sitesSel[0] ?? ''}
        onChange={(e) => emit({ ...scope, sites: e.target.value ? [e.target.value] : [] })}
        className="w-36 text-xs"
        aria-label={t('overview.scope.sites')}
        title={t('overview.scope.sites')}
      >
        <option value="">{t('overview.scope.allSites')}</option>
        {sites.map((s) => (
          <option key={s} value={s}>
            {s}
          </option>
        ))}
      </Select>

      {/* Environnement — sélection simple (clusters.json → env). */}
      <Select
        value={scope?.env ?? ''}
        onChange={(e) => emit({ ...scope, env: e.target.value || undefined })}
        className="w-36 text-xs"
        aria-label={t('overview.scope.env')}
        title={t('overview.scope.env')}
      >
        <option value="">{t('overview.scope.allEnvs')}</option>
        {envs.map((e) => (
          <option key={e} value={e}>
            {e}
          </option>
        ))}
      </Select>

      {active && (
        <Button variant="outline" size="sm" onClick={() => onChange(null)} title={t('overview.scope.reset')}>
          {t('overview.scope.reset')}
        </Button>
      )}

      {unresolved.length > 0 && (
        <span className="text-xs text-warn" title={t('overview.scope.unresolved', { ids: unresolved.join(', ') })}>
          {t('overview.scope.unresolved', { ids: unresolved.join(', ') })}
        </span>
      )}
    </div>
  );
}