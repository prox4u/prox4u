import type { EndpointMeta, EndpointSnapshot, PraReport, SeverityOrNa, SitePra } from './types.js';
import { topologySituation } from './topology-situation.js';
import { sharedSitesByTopology } from './backup-shares.js';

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

// --- Plan 22 — modèle ALIGNED (cluster → site → bâtiment → salle → nœud) ------
//
// Add-only : `buildSitesMap` ci-dessus est INCHANGÉ (la v4 gelée l'importe).
// Ce modèle est la source de vérité des TROIS rendus du plan 22 : carte des
// sites overview (option 1, blocs par cluster), schéma SVG page cluster
// (option 3 + métriques) et arborescence du magasin (option 2).

/** Salle d'un bâtiment : box avec le(s) nœud(s) à l'intérieur. */
export interface SitesMapRoom {
  salle: string;
  nodes: SitesMapNode[];
  health: SitesMapHealth;
  onlineCount: number;
  knownCount: number;
}

/** Bâtiment d'un site : unité réaliste d'un incident (risque PRA + corrélé). */
export interface SitesMapBuilding {
  batiment: string;
  rooms: SitesMapRoom[];
  /** nœuds aplatis du bâtiment (ordre déterministe) */
  nodes: SitesMapNode[];
  health: SitesMapHealth;
  onlineCount: number;
  knownCount: number;
  /** absorption PRA de CE bâtiment (globalPra croisé par ensemble de nœuds) ; null si non déclaré */
  absorptionPct: number | null;
  praSeverity: SeverityOrNa;
  /** autres endpointIds partageant ce site/bâtiment (risque corrélé — D2) */
  sharedWith: string[];
}

/**
 * Site physique aligné : étend `SitesMapSite` (champs hérités conservés pour
 * compatibilité d'affichage) avec la hiérarchie bâtiment/salle. `siteId` =
 * `endpoint/<site>` ; `siteName` = nom du site (le bâtiment est dans
 * `buildings[]`, plus dans le nom — différence d'avec `buildSitesMap`).
 */
export interface SitesMapSiteAligned extends SitesMapSite {
  buildings: SitesMapBuilding[];
  /** autres endpointIds partageant au moins un bâtiment de ce site (union, trié) */
  sharedWith: string[];
  /** sévérité PRA DU CLUSTER d'origine (`snapshot.pra.globalSeverity`) */
  clusterPraSeverity: SeverityOrNa;
}

export interface SitesMapModelAligned {
  /** sites en ordre déterministe (tri par siteId) */
  sites: SitesMapSiteAligned[];
  /** nœuds non mappés (préfixés `endpoint/nœud` — filet de sécurité PRA) */
  unmappedNodes: string[];
  /** site/bâtiment partagés par ≥ 2 endpoints (risque corrélé) */
  sharedSites: { site: string; batiment: string; endpointIds: string[] }[];
  multiSite: boolean;
}

/** Ordre de « pire » sévérité PRA (pour l'agrégat site = pire bâtiment). */
const SEV_RANK: Record<SeverityOrNa, number> = { na: 0, ok: 1, warn: 2, crit: 3 };

function worstSeverity(a: SeverityOrNa, b: SeverityOrNa): SeverityOrNa {
  return SEV_RANK[a] >= SEV_RANK[b] ? a : b;
}

/** Santé d'un bloc topologique : règle topologySituation, durcie si endpoint DOWN. */
function blockHealth(base: SitesMapHealth, epOk: boolean): SitesMapHealth {
  // endpoint dont le poll a échoué → état des nœuds figé au dernier poll réussi :
  // le site est considéré HS (comportement historique de `siteHealth`).
  if (!epOk) return 'crit';
  return base;
}

function toMapNode(name: string, online: boolean | null, endpointId: string): SitesMapNode {
  return { name, endpointId, online };
}

/** Index des sites PRA : clé `endpointId::nœuds-triés` (préfixe présent ou non). */
function praSiteIndex(
  pra: PraReport | null | undefined,
  epIds: Set<string>,
): Map<string, SitePra> {
  const map = new Map<string, SitePra>();
  for (const s of pra?.sites ?? []) {
    const slash = s.siteId.indexOf('/');
    let epId: string | null = null;
    let nodes = s.nodes ?? [];
    if (slash > 0) {
      const prefix = s.siteId.slice(0, slash);
      if (epIds.has(prefix)) {
        epId = prefix;
        nodes = nodes.map((n) => (n.startsWith(`${prefix}/`) ? n.slice(prefix.length + 1) : n));
      }
    }
    map.set(`${epId ?? ''}::${[...nodes].sort().join(',')}`, s);
  }
  return map;
}

/**
 * Construit le modèle ALIGNED (plan 22) depuis les snapshots endpoints, les
 * métadonnées clusters.json (topologie) et le PRA (global par défaut).
 *
 * - endpoints AVEC topologie → hiérarchie site → bâtiment → salle → nœuds
 *   (via `topologySituation`, réemploi testé — pas de logique dupliquée) ;
 *   absorption PRA croisée par ENSEMBLE DE NŒUDS du bâtiment (le PRA groupe
 *   par site+bâtiment — `sitesFromTopology`) ;
 * - endpoints SANS topologie → blocs plats dérivés des sites PRA (repli
 *   sites.json — comportement historique conservé), `buildings: []` ;
 * - `sharedWith` / `sharedSites` via `sharedSitesByTopology` (risque corrélé) ;
 * - ordre déterministe (siteId puis bâtiment puis salle puis nœuds).
 */
export function buildSitesMapAligned(
  endpoints: readonly EndpointSnapshot[] | null | undefined,
  meta?: Record<string, EndpointMeta> | null,
  pra?: PraReport | null,
): SitesMapModelAligned {
  const eps = endpoints ?? [];
  const epIds = new Set(eps.map((e) => e.id));
  const metaOk = meta ?? undefined;
  const sit = topologySituation(eps as EndpointSnapshot[], metaOk);
  const shared = sharedSitesByTopology(eps as EndpointSnapshot[], metaOk);
  const praIdx = praSiteIndex(pra, epIds);

  const sites: SitesMapSiteAligned[] = [];
  const unmapped: string[] = [];

  for (const ep of eps) {
    const clusterPra: SeverityOrNa = ep.snapshot?.pra?.globalSeverity ?? 'na';
    const sitEp = sit.endpoints.find((x) => x.endpointId === ep.id);
    const topo = meta?.[ep.id]?.topology;

    if (topo) {
      // --- hiérarchie topologique complète ---
      for (const s of sitEp?.sites ?? []) {
        const buildings: SitesMapBuilding[] = s.buildings.map((b) => {
          const flatNodes = b.rooms.flatMap((r) => r.nodes).map((n) => toMapNode(n.name, n.online, ep.id));
          const key = `${ep.id}::${flatNodes.map((n) => n.name).sort().join(',')}`;
          const praSite = praIdx.get(key) ?? praIdx.get(`::${flatNodes.map((n) => n.name).sort().join(',')}`);
          const sharedWith = [
            ...new Set(
              shared
                .filter((f) => f.site === s.site && f.batiment === b.batiment)
                .flatMap((f) => f.endpointIds)
                .filter((id) => id !== ep.id),
            ),
          ].sort();
          const rooms: SitesMapRoom[] = b.rooms.map((r) => {
            const nodes = r.nodes.map((n) => toMapNode(n.name, n.online, ep.id));
            return {
              salle: r.salle,
              nodes,
              health: blockHealth(r.health, ep.ok),
              onlineCount: nodes.filter((n) => n.online === true).length,
              knownCount: nodes.filter((n) => n.online !== null).length,
            };
          });
          return {
            batiment: b.batiment,
            rooms,
            nodes: flatNodes,
            health: blockHealth(b.health, ep.ok),
            onlineCount: b.onlineCount,
            knownCount: b.knownCount,
            absorptionPct: praSite?.absorptionPct ?? null,
            praSeverity: praSite?.severity ?? 'na',
            sharedWith,
          };
        });
        // Agrégat site = PIRE bâtiment (absorption max, sévérité la plus haute) —
        // posture conservatrice, jamais de moyenne trompeuse.
        const withPra = buildings.filter((b) => b.absorptionPct !== null);
        const sharedWith = [...new Set(buildings.flatMap((b) => b.sharedWith))].sort();
        sites.push({
          siteId: `${ep.id}/${s.site}`,
          siteName: s.site,
          endpointId: ep.id,
          nodes: buildings.flatMap((b) => b.nodes),
          health: blockHealth(s.health, ep.ok),
          onlineCount: s.onlineCount,
          knownCount: s.knownCount,
          absorptionPct: withPra.length > 0 ? Math.max(...withPra.map((b) => b.absorptionPct as number)) : null,
          praSeverity: buildings.reduce<SeverityOrNa>((acc, b) => worstSeverity(acc, b.praSeverity), 'na'),
          buildings,
          sharedWith,
          clusterPraSeverity: clusterPra,
        });
      }
      // Nœuds du snapshot absents de la topologie déclarée (préfixés — unicité).
      for (const n of sitEp?.unmappedNodes ?? []) unmapped.push(`${ep.id}/${n.name}`);
    } else {
      // --- sans topologie : repli sites PRA (sites.json — historique conservé) ---
      const flat = (pra?.sites ?? []).filter((s) => {
        const slash = s.siteId.indexOf('/');
        if (slash > 0) return s.siteId.slice(0, slash) === ep.id;
        // siteId non préfixé : PRA local à un seul endpoint → accepter seulement
        // si cet endpoint est le seul (jamais de devinette multi-endpoints).
        return eps.length === 1;
      });
      for (const s of flat) {
        const slash = s.siteId.indexOf('/');
        const nodes: SitesMapNode[] = (s.nodes ?? []).map((gn) => {
          const r = resolveNodeOnline(gn, eps);
          return { name: r.nodeName, endpointId: r.endpointId, online: r.online };
        });
        sites.push({
          siteId: s.siteId,
          siteName: s.siteName,
          endpointId: slash > 0 ? ep.id : null,
          nodes,
          health: siteHealth(slash > 0 ? ep.id : null, nodes, eps),
          onlineCount: nodes.filter((n) => n.online === true).length,
          knownCount: nodes.filter((n) => n.online !== null).length,
          absorptionPct: s.absorptionPct,
          praSeverity: s.severity,
          buildings: [],
          sharedWith: [],
          clusterPraSeverity: clusterPra,
        });
      }
      for (const gn of pra?.unmappedNodes ?? []) {
        const slash = gn.indexOf('/');
        if (slash > 0 && gn.slice(0, slash) === ep.id) unmapped.push(gn);
        else if (slash <= 0 && eps.length === 1) unmapped.push(gn);
      }
    }
  }

  sites.sort((a, b) => a.siteId.localeCompare(b.siteId));
  unmapped.sort((a, b) => a.localeCompare(b));
  return { sites, unmappedNodes: unmapped, sharedSites: shared, multiSite: sites.length >= 2 };
}