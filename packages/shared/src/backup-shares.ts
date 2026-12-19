import type { EndpointMeta, EndpointSnapshot, SharedBackupResource } from './types.js';

/**
 * Ressources de sauvegarde partagées + sites physiques corrélés (plan 21 21.1.5,
 * décision utilisateur D1 : serveur backup externe servant PLUSIEURS clusters).
 *
 * **Note de modèle** : le CPU/RAM d'absorption du PRA reste INTRA-cluster
 * (le disque est exclu du calcul — un serveur PBS n'ajoute pas de CPU/RAM aux
 * nœuds). Les parts déclarées (`shares`) bornent donc la **capacité de
 * restauration** visible par cluster (pas de double-comptage entre clusters)
 * et alimentent les signalements ci-dessous. À valider contre la topologie
 * réelle de production (question ouverte du plan 21).
 */

export interface SharedBackupFlag {
  id: string;
  name: string;
  /** clusters couverts (déclarés, dédupliqués, ordre préservé) */
  serves: string[];
  /** true = 2 clusters ou plus → risque corrélé */
  shared: boolean;
  /** part effective par cluster couvert (%) — déclarée, sinon répartition égale */
  sharePct: Record<string, number>;
}

/** Flags des ressources de sauvegarde déclarées (multi-clusters → partagé). */
export function sharedBackupRisk(resources: SharedBackupResource[]): SharedBackupFlag[] {
  return resources.map((r) => {
    const serves = [...new Set((r.serves ?? []).filter((id) => id.length > 0))];
    const sharePct: Record<string, number> = {};
    if (serves.length > 0) {
      const even = 100 / serves.length;
      for (const id of serves) {
        const declared = r.shares?.[id];
        // Part déclarée bornée [0,100] (négative/NaN → 0, jamais de part fantôme) ;
        // absente/non numérique → répartition égale.
        sharePct[id] = typeof declared === 'number' && Number.isFinite(declared) ? Math.min(Math.max(declared, 0), 100) : even;
      }
    }
    return { id: r.id, name: r.name, serves, shared: serves.length >= 2, sharePct };
  });
}

export interface SharedSiteFlag {
  site: string;
  batiment: string;
  /** endpoints dont la topologie place au moins un nœud dans ce site/bâtiment */
  endpointIds: string[];
}

/**
 * Sites/bâtiments physiques utilisés par **2 endpoints ou plus** (topologies
 * déclarées) → risque corrélé : la perte de ce bâtiment impacte le PRA de
 * PLUSIEURS clusters simultanément. Ordre déterministe (site puis bâtiment).
 */
export function sharedSitesByTopology(
  eps: EndpointSnapshot[],
  meta?: Record<string, EndpointMeta>,
): SharedSiteFlag[] {
  const map = new Map<string, SharedSiteFlag>();
  for (const ep of eps) {
    const topo = meta?.[ep.id]?.topology;
    if (!topo) continue;
    for (const n of topo.nodes) {
      const key = `${n.site}::${n.batiment}`;
      let flag = map.get(key);
      if (!flag) {
        flag = { site: n.site, batiment: n.batiment, endpointIds: [] };
        map.set(key, flag);
      }
      if (!flag.endpointIds.includes(ep.id)) flag.endpointIds.push(ep.id);
    }
  }
  return [...map.values()]
    .filter((f) => f.endpointIds.length >= 2)
    .sort((a, b) => a.site.localeCompare(b.site) || a.batiment.localeCompare(b.batiment));
}