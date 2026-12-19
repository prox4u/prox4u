import type { EndpointMeta, EndpointSnapshot, Severity } from './types.js';

/**
 * Carte de situation PHYSIQUE par cluster (plan 21 21.1.4 / 21.4) : modèle pur
 * dérivé de la topologie déclarée (clusters.json → `topology.nodes[]` avec
 * site/bâtiment/salle) croisée avec l'état des nœuds du snapshot WS.
 *
 * Volontairement SANS géographie : les positions à l'écran sont calculées côté
 * UI (grille déterministe, comme `sites-map`). Ce module fournit la DONNÉE :
 * site → bâtiment → salle → nœuds (état + sévérité), bucket « non mappés »
 * (filet de sécurité PRA), agrégats de santé et ordre déterministe (tri
 * alphabétique à chaque niveau).
 *
 * Règle de santé d'un groupe : `crit` si un nœud hors ligne ou sévérité crit ;
 * `warn` si un nœud à état inconnu (absent du snapshot) ou sévérité warn ;
 * sinon `ok`.
 */

export type SituationHealth = 'ok' | 'warn' | 'crit';

export interface SituationNode {
  name: string;
  /** true/false = état connu ; null = nœud déclaré mais absent du snapshot */
  online: boolean | null;
  severity: Severity | null;
}

export interface SituationRoom {
  salle: string;
  nodes: SituationNode[];
  onlineCount: number;
  knownCount: number;
  health: SituationHealth;
}

export interface SituationBuilding {
  batiment: string;
  rooms: SituationRoom[];
  onlineCount: number;
  knownCount: number;
  health: SituationHealth;
}

export interface SituationSite {
  site: string;
  buildings: SituationBuilding[];
  onlineCount: number;
  knownCount: number;
  health: SituationHealth;
}

export interface SituationEndpoint {
  endpointId: string;
  endpointName: string;
  sites: SituationSite[];
  /** nœuds du snapshot absents de la topologie déclarée (filet de sécurité) */
  unmappedNodes: SituationNode[];
}

export interface SituationModel {
  /** endpoints dans l'ordre `eps` (périmètre appliqué par l'appelant) */
  endpoints: SituationEndpoint[];
}

function nodeHealth(nodes: SituationNode[]): SituationHealth {
  if (nodes.some((n) => n.online === false || n.severity === 'crit')) return 'crit';
  if (nodes.some((n) => n.online === null || n.severity === 'warn')) return 'warn';
  return 'ok';
}

function flat(nodes: SituationNode[]): SituationNode[] {
  return nodes;
}

/** Construit le modèle de situation physique pour les endpoints donnés. */
export function topologySituation(
  eps: EndpointSnapshot[],
  meta?: Record<string, EndpointMeta>,
): SituationModel {
  const endpoints: SituationEndpoint[] = eps.map((ep) => {
    const topo = meta?.[ep.id]?.topology;
    const snapNodes = ep.snapshot?.nodes ?? [];
    const stateByName = new Map(snapNodes.map((n) => [n.node, n]));
    const declared = new Set((topo?.nodes ?? []).map((n) => n.name));

    const siteMap = new Map<string, Map<string, Map<string, SituationNode[]>>>();
    for (const n of topo?.nodes ?? []) {
      const salle = n.salle ?? '';
      let rooms = siteMap.get(n.site);
      if (!rooms) {
        rooms = new Map();
        siteMap.set(n.site, rooms);
      }
      let bs = rooms.get(n.batiment);
      if (!bs) {
        bs = new Map();
        rooms.set(n.batiment, bs);
      }
      const list = bs.get(salle);
      const state = stateByName.get(n.name);
      const node: SituationNode = {
        name: n.name,
        online: state ? state.online : null,
        severity: state ? state.severity : null,
      };
      if (list) list.push(node);
      else bs.set(salle, [node]);
    }

    const sites: SituationSite[] = [...siteMap.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([site, rooms]) => {
        const buildings: SituationBuilding[] = [...rooms.entries()]
          .sort((a, b) => a[0].localeCompare(b[0]))
          .map(([batiment, salleMap]) => {
            const roomsList: SituationRoom[] = [...salleMap.entries()]
              .sort((a, b) => a[0].localeCompare(b[0]))
              .map(([salle, nodes]) => {
                const sorted = [...nodes].sort((a, b) => a.name.localeCompare(b.name));
                return {
                  salle,
                  nodes: sorted,
                  onlineCount: sorted.filter((n) => n.online === true).length,
                  knownCount: sorted.filter((n) => n.online !== null).length,
                  health: nodeHealth(sorted),
                };
              });
            const all = flat(roomsList.flatMap((r) => r.nodes));
            return {
              batiment,
              rooms: roomsList,
              onlineCount: all.filter((n) => n.online === true).length,
              knownCount: all.filter((n) => n.online !== null).length,
              health: nodeHealth(all),
            };
          });
        const all = flat(buildings.flatMap((b) => b.rooms.flatMap((r) => r.nodes)));
        return {
          site,
          buildings,
          onlineCount: all.filter((n) => n.online === true).length,
          knownCount: all.filter((n) => n.online !== null).length,
          health: nodeHealth(all),
        };
      });

    const unmappedNodes = snapNodes
      .filter((n) => !declared.has(n.node))
      .sort((a, b) => a.node.localeCompare(b.node))
      .map((n) => ({ name: n.node, online: n.online, severity: n.severity }));

    return { endpointId: ep.id, endpointName: ep.name, sites, unmappedNodes };
  });
  return { endpoints };
}