import type { EndpointSnapshot, PraReport, SeverityOrNa } from './types.js';

/**
 * G10 — CARTE DES SITES (option a : schématique, GitHub #67).
 *
 * Modèle PUR dérivé du PRA global cross-endpoints (`PraReport` — déjà poussé
 * via WS dans `MultiDashboardSnapshot.globalPra`, zéro API) croisé avec les
 * snapshots endpoints (état des nœuds + `ok` du dernier poll).
 *
 * Volontairement SANS géographie : les positions à l'écran sont calculées côté
 * UI (grille déterministe). Ce module ne fournit que la DONNÉE : quels sites,
 * dans quel endpoint, quels nœuds, en quel état, quelle absorption PRA.
 */

/** Santé d'un site pour la carte (couleur du bloc). */
export type SitesMapHealth = 'ok' | 'warn' | 'crit';

/** Nœud d'un site, état résolu depuis le snapshot de SON endpoint. */
export interface SitesMapNode {
  /** nom court du nœud (préfixe `endpoint/` retiré) */
  name: string;
  /** endpoint d'où vient l'état (préfixe du nom global) — null si non préfixé */
  endpointId: string | null;
  /** true/false = état connu ; null = inconnu (nœud absent du snapshot) */
  online: boolean | null;
}

/** Site (bâtiment) pour la carte. */
export interface SitesMapSite {
  /** id global du site (préfixé `endpoint/` dans le PRA global) */
  siteId: string;
  /** nom d'affichage (bâtiment — jamais préfixé) */
  siteName: string;
  /** endpoint d'origine (préfixe du siteId) — null si non préfixé */
  endpointId: string | null;
  nodes: SitesMapNode[];
  health: SitesMapHealth;
  /** nœuds avec état `online === true` */
  onlineCount: number;
  /** nœuds avec état connu (true OU false) */
  knownCount: number;
  /** % d'absorption PRA du site ; null si mono-site */
  absorptionPct: number | null;
  praSeverity: SeverityOrNa;
}

/** Modèle complet de la carte (sites triés + orphelins). */
export interface SitesMapModel {
  /** sites en ordre déterministe (tri par siteId) */
  sites: SitesMapSite[];
  /** nœuds du cluster non mappés dans AUCUN site (filet de sécurité PRA) */
  unmappedNodes: string[];
  /** true si au moins 2 sites (condition d'application du PRA) */
  multiSite: boolean;
}

/**
 * Résout l'état online d'un nœud global préfixé `endpoint/nœud`.
 * - endpoint absent de la liste / snapshot null (jamais sondé) → null ;
 * - nœud absent du snapshot → null (état inconnu — jamais un faux offline) ;
 * - sinon le booléen `online` du snapshot.
 */
function resolveNodeOnline(
  globalName: string,
  endpoints: readonly EndpointSnapshot[] | null | undefined,
): { endpointId: string | null; nodeName: string; online: boolean | null } {
  const slash = globalName.indexOf('/');
  if (slash <= 0) return { endpointId: null, nodeName: globalName, online: null };
  const endpointId = globalName.slice(0, slash);
  const nodeName = globalName.slice(slash + 1);
  const ep = endpoints?.find((e) => e.id === endpointId);
  const found = ep?.snapshot?.nodes.find((n) => n.node === nodeName);
  return { endpointId, nodeName, online: found ? found.online : null };
}

/**
 * Santé d'un site :
 * - endpoint d'origine DOWN (`ep.ok === false`) → `crit` (site Consideré HS —
 *   l'état des nœuds est figé au dernier poll réussi, pas la truth) ;
 * - TOUS les nœuds connus et en ligne → `ok` (un nœud à l'état inconnu
 *  Empêche le « ok » — posture honnête : « je ne sais pas » ≠ « ça va ») ;
 * - TOUS les nœuds connus et hors ligne → `crit` ;
 * - sinon (mixte, état inconnu, site vide) → `warn`.
 */
function siteHealth(
  endpointId: string | null,
  nodes: SitesMapNode[],
  endpoints: readonly EndpointSnapshot[] | null | undefined,
): SitesMapHealth {
  if (endpointId !== null) {
    const ep = endpoints?.find((e) => e.id === endpointId);
    if (ep && !ep.ok) return 'crit';
  }
  if (nodes.length === 0) return 'warn';
  if (nodes.every((n) => n.online === true)) return 'ok';
  if (nodes.every((n) => n.online === false)) return 'crit';
  return 'warn';
}

/**
 * Construit le modèle de la carte des sites depuis le PRA global + les
 * snapshots endpoints. `pra` null (sites.json absent/vide, aucun endpoint
 * pollé) → modèle vide (l'UI affiche l'état vide). Tri déterministe par
 * `siteId` (stable entre les ticks WS).
 */
export function buildSitesMap(
  pra: PraReport | null | undefined,
  endpoints: readonly EndpointSnapshot[] | null | undefined,
): SitesMapModel {
  if (!pra || !Array.isArray(pra.sites) || pra.sites.length === 0) {
    return { sites: [], unmappedNodes: pra?.unmappedNodes ?? [], multiSite: false };
  }
  const sites: SitesMapSite[] = pra.sites.map((s) => {
    const slash = s.siteId.indexOf('/');
    const endpointId = slash > 0 ? s.siteId.slice(0, slash) : null;
    const nodes: SitesMapNode[] = (s.nodes ?? []).map((globalName) => {
      const r = resolveNodeOnline(globalName, endpoints);
      return { name: r.nodeName, endpointId: r.endpointId, online: r.online };
    });
    return {
      siteId: s.siteId,
      siteName: s.siteName,
      endpointId,
      nodes,
      health: siteHealth(endpointId, nodes, endpoints),
      onlineCount: nodes.filter((n) => n.online === true).length,
      knownCount: nodes.filter((n) => n.online !== null).length,
      absorptionPct: s.absorptionPct,
      praSeverity: s.severity,
    };
  });
  sites.sort((a, b) => a.siteId.localeCompare(b.siteId));
  return {
    sites,
    unmappedNodes: pra.unmappedNodes ?? [],
    multiSite: sites.length >= 2,
  };
}