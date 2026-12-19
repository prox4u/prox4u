import type { EndpointMeta, EndpointSnapshot, OverviewScope } from './types.js';

/**
 * Résolution du périmètre global de la vue d'ensemble (plan 21 — OVW-C/C1).
 *
 * Fonction PURE : le client (snapshot WS + métadonnées clusters.json) et les
 * tests partagent la même source de vérité. Ne JAMAIS inventer de périmètre :
 * - un id de cluster demandé mais absent du parc est remonté dans `unresolved` ;
 * - la facet site ne retient que les endpoints dont la topologie DÉCLARÉE
 *   confirme l'appartenance (endpoint sans topologie → exclu quand la facet
 *   est active, impossible de confirmer) ;
 * - facet absente/vide = inactive (pas de filtrage).
 */

export interface ScopeResolution {
  /** endpoints du périmètre (ordre `eps` préservé) */
  endpoints: EndpointSnapshot[];
  /** ids de clusters demandés par le périmètre mais absents du parc */
  unresolved: string[];
}

function nonEmptyFacet(v?: string[]): v is string[] {
  return Array.isArray(v) && v.some((s) => s.length > 0);
}

/** Résout `scope` contre la liste d'endpoints + les métadonnées config. */
export function resolveScopeEndpoints(
  eps: EndpointSnapshot[],
  scope?: OverviewScope | null,
  meta?: Record<string, EndpointMeta>,
): ScopeResolution {
  const hasClusters = nonEmptyFacet(scope?.clusters);
  const hasSites = nonEmptyFacet(scope?.sites);
  const hasEnv = typeof scope?.env === 'string' && scope.env.length > 0;
  if (!scope || (!hasClusters && !hasSites && !hasEnv)) {
    return { endpoints: eps, unresolved: [] };
  }
  const clusters = hasClusters ? new Set(scope.clusters) : null;
  const sites = hasSites ? new Set(scope.sites) : null;
  const endpoints = eps.filter((ep) => {
    if (clusters && !clusters.has(ep.id)) return false;
    if (sites) {
      const topo = meta?.[ep.id]?.topology;
      if (!topo || !topo.nodes.some((n) => sites.has(n.site))) return false;
    }
    if (hasEnv && meta?.[ep.id]?.env !== scope.env) return false;
    return true;
  });
  // Ids demandés absents du parc — ordre du périmètre (déterministe).
  const unresolved = clusters ? scope!.clusters!.filter((id) => id.length > 0 && !eps.some((e) => e.id === id)) : [];
  return { endpoints, unresolved };
}

/**
 * Sérialisation URL `?scope=` (plan 21 21.1.3) : segments `ep:<ids>`,
 * `site:<noms>`, `env:<valeur>` joints par `|`, valeurs URL-encodées
 * (les noms peuvent contenir des espaces). Parsing TOLÉRANT : segments
 * inconnus ignorés, valeurs vides ignorées ; sans facette → `null`.
 */
export function parseScopeParam(raw?: string | null): OverviewScope | null {
  if (!raw) return null;
  const decode = (s: string): string => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };
  const scope: OverviewScope = {};
  let any = false;
  for (const seg of raw.split('|')) {
    const i = seg.indexOf(':');
    if (i <= 0) continue;
    const key = seg.slice(0, i).trim();
    const val = seg.slice(i + 1).trim();
    if (!val) continue;
    if (key === 'ep' || key === 'site') {
      const list = val
        .split(',')
        .map((s) => decode(s).trim())
        .filter((s) => s.length > 0);
      if (list.length === 0) continue;
      if (key === 'ep') scope.clusters = list;
      else scope.sites = list;
      any = true;
    } else if (key === 'env') {
      scope.env = decode(val);
      any = true;
    }
  }
  return any ? scope : null;
}

/** Sérialise un périmètre en paramètre `?scope=` (`null` si périmètre vide). */
export function serializeScopeParam(scope?: OverviewScope | null): string | null {
  if (!scope) return null;
  const segs: string[] = [];
  if (nonEmptyFacet(scope.clusters)) segs.push(`ep:${scope.clusters!.map(encodeURIComponent).join(',')}`);
  if (nonEmptyFacet(scope.sites)) segs.push(`site:${scope.sites!.map(encodeURIComponent).join(',')}`);
  if (scope.env) segs.push(`env:${encodeURIComponent(scope.env)}`);
  return segs.length > 0 ? segs.join('|') : null;
}