import type { DashboardSnapshot, EndpointSnapshot } from './types.js';
import type { NetworkTopology } from './network.js';
import { encodeNetSel } from './network-inventory.js';

/**
 * Recherche globale (topbar) — index + moteur purs, consommés par le composant
 * web `global-search.tsx`. Aucune dépendance DOM/i18n : les libellés de statut
 * sont rendus côté UI (clés `vm.status.*`, `nodes.online`…).
 *
 * Sources de données :
 * - snapshots WS multi-endpoints (VMs, nœuds, clusters, stockages) — zéro API ;
 * - topologies réseau (ponts) passées en paramètre (fetch paresseux côté web,
 *   `null` = catégorie vide, ex. API en échec — la recherche reste fonctionnelle) ;
 * - PAGES/modules : indexé côté web depuis le registry (entrées de menu ×
 *   versions visibles, #62) — le shared ne dépend ni du registry ni de i18n.
 */

export type SearchCategory = 'vm' | 'node' | 'cluster' | 'storage' | 'network' | 'page';

/** Ordre d'affichage des groupes dans le dropdown de résultats. */
export const SEARCH_CATEGORIES: SearchCategory[] = ['vm', 'node', 'cluster', 'storage', 'network', 'page'];

/** Garde-fous d'affichage : résultats par catégorie puis total (palette limitée). */
export const SEARCH_MAX_PER_CATEGORY = 6;
export const SEARCH_MAX_TOTAL = 25;

export interface SearchItem {
  /** clé stable React + dédoublonnage */
  id: string;
  category: SearchCategory;
  title: string;
  /** ligne de contexte (jetons neutres : endpoint, nœud, #vmid, % …) */
  subtitle: string;
  /** deep-link de destination (déjà encodé) */
  href: string;
  /**
   * Statut pour badge traduit côté UI — valeurs : `running|stopped|paused|unknown`
   (VM), `online|offline` (nœud, cluster) · null = pas de badge (stockage, réseau).
   */
  state: 'running' | 'stopped' | 'paused' | 'unknown' | 'online' | 'offline' | null;
  /** texte pré-normalisé pour le matching (titre + sous-titre + champs cachés) */
  haystack: string;
}

/**
 * Normalisation de recherche : minuscules + suppression des diacritiques
 * (NFD) — « Dégradé », « DEGRADE », « dégradé » matchent tous.
 */
export function normalizeSearch(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .trim();
}

/**
 * Builders de liens « item exact » — point de vérité unique partagé index + tests.
 * Item exact = la page cible ouvre/sélectionne la cible, pas juste filtrée :
 * - VM : `/vms?tree=<ep>/<nœud>&vm=<vmid>` (résolution tree-scoped) ;
 * - nœud : `/e/<ep>/n/<nœud>` ; cluster : `/e/<ep>` ;
 * - datastore : `/storage?sel=<ep>/<datastore>` (surbrillance + scroll côté page) ;
 * - pont : `/topology?view=<ep>&net=<pont>:n` — sélection du segment natif du pont
 *   (encodeNetSel), la vue endpoint étant requise par le param `net` de la topologie.
 *
 * NB (S3, D5) : `searchVmLink` (ex-`vmLink`) émet l'ANCIEN format tree-scoped —
 * le générateur canonique des liens VM est désormais `vmLink` de `vm-ref.ts`
 * (`/vms?vm=<ep>/<vmid>`). La bascule des href de la recherche globale est le
 * job de VMS-A (double lecture v4/v5), pas S3.
 */
export function searchVmLink(epId: string, node: string, vmid: number): string {
  return `/vms?tree=${encodeURIComponent(`${epId}/${node}`)}&vm=${vmid}`;
}
export function nodeLink(epId: string, node: string): string {
  return `/e/${encodeURIComponent(epId)}/n/${encodeURIComponent(node)}`;
}
export function clusterLink(epId: string): string {
  return `/e/${encodeURIComponent(epId)}`;
}
export function storageLink(epId: string, storage: string): string {
  return `/storage?sel=${encodeURIComponent(`${epId}/${storage}`)}`;
}
export function networkLink(epId: string, bridge: string): string {
  return `/topology?view=${encodeURIComponent(epId)}&net=${encodeURIComponent(encodeNetSel(bridge, null))}`;
}

/**
 * Construit l'index de recherche à partir des snapshots déjà en mémoire (store WS)
 * + (optionnellement) des topologies réseau. Pur — l'appelant mémoïse.
 */
export function buildSearchIndex(
  endpoints: EndpointSnapshot[],
  topologies?: NetworkTopology[] | null,
): SearchItem[] {
  const items: SearchItem[] = [];
  for (const ep of endpoints) {
    const snap: DashboardSnapshot | null = ep.snapshot;

    // --- Cluster (endpoint) ---
    items.push({
      id: `cluster:${ep.id}`,
      category: 'cluster',
      title: ep.name,
      subtitle: snap ? `${snap.cluster.nodesOnline}/${snap.cluster.nodesTotal}` : ep.url ?? '',
      href: clusterLink(ep.id),
      state: ep.ok ? 'online' : 'offline',
      haystack: normalizeSearch(`${ep.name} ${ep.id} ${ep.url ?? ''}`),
    });

    if (!snap) continue;

    // --- Nœuds ---
    for (const n of snap.nodes) {
      items.push({
        id: `node:${ep.id}/${n.node}`,
        category: 'node',
        title: n.node,
        subtitle: `${ep.name} · CPU ${n.cpuPct}% · RAM ${n.ramPct}%`,
        href: nodeLink(ep.id, n.node),
        state: n.online ? 'online' : 'offline',
        haystack: normalizeSearch(`${n.node} ${ep.name} ${n.ip ?? ''}`),
      });
    }

    // --- VMs / LXC ---
    for (const v of snap.vms) {
      items.push({
        id: `vm:${ep.id}/${v.node}/${v.vmid}`,
        category: 'vm',
        title: v.name,
        subtitle: `#${v.vmid} · ${v.node} · ${v.type === 'lxc' ? 'LXC' : 'VM'}`,
        href: searchVmLink(ep.id, v.node, v.vmid),
        state: v.status,
        haystack: normalizeSearch(`${v.name} ${v.vmid} ${v.node} ${v.ipAddresses.join(' ')}`),
      });
    }

    // --- Stockages ---
    for (const s of snap.storages) {
      items.push({
        id: `storage:${ep.id}/${s.storage}`,
        category: 'storage',
        title: s.storage,
        subtitle: `${ep.name} · ${s.type} · ${s.pct}%`,
        href: storageLink(ep.id, s.storage),
        state: null,
        haystack: normalizeSearch(`${s.storage} ${s.type} ${ep.name}`),
      });
    }
  }

  // --- Réseau (ponts, dédupliqués par endpoint) ---
  for (const topo of topologies ?? []) {
    const seen = new Set<string>();
    for (const n of topo.nodes) {
      for (const b of n.bridges) {
        if (seen.has(b.name)) continue;
        seen.add(b.name);
        items.push({
          id: `net:${topo.endpointId}/${b.name}`,
          category: 'network',
          title: b.name,
          subtitle: `${topo.endpointId} · ${b.subnet ?? '—'}`,
          href: networkLink(topo.endpointId, b.name),
          state: null,
          haystack: normalizeSearch(`${b.name} ${b.subnet ?? ''} ${topo.endpointId}`),
        });
      }
    }
  }

  return items;
}

/**
 * #62 — Sous-séquence (fuzzy) : tous les caractères de `needle` apparaissent
 * dans `haystack` dans l'ordre, pas nécessairement consécutivement
 * (« centrn » → « centreon », « tmeln » → « timeline »). Deux pointeurs,
 * O(n+m). Entrées DÉJÀ normalisées (minuscules, sans diacritiques).
 */
export function isSubsequence(needle: string, haystack: string): boolean {
  if (needle.length === 0) return true;
  if (needle.length > haystack.length) return false;
  let i = 0;
  for (let j = 0; j < haystack.length && i < needle.length; j++) {
    if (haystack[j] === needle[i]) i++;
  }
  return i === needle.length;
}

/** #62 — Garde anti-bruit du fuzzy : en dessous, trop de faux positifs (« a » matcherait tout). */
export const SEARCH_FUZZY_MIN_LEN = 3;

/**
 * Moteur de recherche : sous-chaîne normalisée (avec fuzzy en repli — #62),
 * tri par pertinence (titre préfixé > titre contenant > contexte > fuzzy),
 * garde-fous par catégorie et total.
 *
 * `categories` vide/null = recherche sur TOUTES les catégories.
 */
export function searchGlobal(
  index: SearchItem[],
  query: string,
  categories?: SearchCategory[] | null,
  limits: { perCategory?: number; total?: number } = {},
): SearchItem[] {
  const q = normalizeSearch(query);
  if (!q) return [];
  const cats = categories && categories.length > 0 ? new Set(categories) : null;
  const perCat = limits.perCategory ?? SEARCH_MAX_PER_CATEGORY;
  const total = limits.total ?? SEARCH_MAX_TOTAL;
  // #62 — fuzzy seulement au-delà de la garde (query trop courte = bruit).
  const fuzzyOk = q.length >= SEARCH_FUZZY_MIN_LEN;

  type Scored = { item: SearchItem; score: number };
  const scored: Scored[] = [];
  for (const item of index) {
    if (cats && !cats.has(item.category)) continue;
    const title = normalizeSearch(item.title);
    let score: number;
    if (item.haystack.includes(q)) {
      score = title.startsWith(q) ? 0 : title.includes(q) ? 1 : 2;
    } else if (fuzzyOk && isSubsequence(q, item.haystack)) {
      score = 3; // fuzzy : toujours après les correspondances exactes
    } else {
      continue;
    }
    scored.push({ item, score });
  }
  scored.sort((a, b) => a.score - b.score || a.item.title.localeCompare(b.item.title, 'fr'));

  const out: SearchItem[] = [];
  const counts = new Map<SearchCategory, number>();
  for (const { item } of scored) {
    if (out.length >= total) break;
    const c = counts.get(item.category) ?? 0;
    if (c >= perCat) continue;
    counts.set(item.category, c + 1);
    out.push(item);
  }
  return out;
}