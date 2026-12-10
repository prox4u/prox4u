import type { DashboardSnapshot, EndpointSnapshot } from './types.js';
import type { NetworkTopology } from './network.js';

/**
 * Recherche globale (topbar) — index + moteur purs, consommés par le composant
 * web `global-search.tsx`. Aucune dépendance DOM/i18n : les libellés de statut
 * sont rendus côté UI (clés `vm.status.*`, `nodes.online`…).
 *
 * Sources de données :
 * - snapshots WS multi-endpoints (VMs, nœuds, clusters, stockages) — zéro API ;
 * - topologies réseau (ponts) passées en paramètre (fetch paresseux côté web,
 *   `null` = catégorie vide, ex. API en échec — la recherche reste fonctionnelle).
 */

export type SearchCategory = 'vm' | 'node' | 'cluster' | 'storage' | 'network';

/** Ordre d'affichage des groupes dans le dropdown de résultats. */
export const SEARCH_CATEGORIES: SearchCategory[] = ['vm', 'node', 'cluster', 'storage', 'network'];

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

/** Deep-links existants : vm-view (tree-scoped), hypervision (endpoint/nœud), storage, topology. */
function vmHref(epId: string, node: string, vmid: number): string {
  return `/vms?tree=${encodeURIComponent(`${epId}/${node}`)}&vm=${vmid}`;
}
function nodeHref(epId: string, node: string): string {
  return `/e/${encodeURIComponent(epId)}/n/${encodeURIComponent(node)}`;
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
      href: `/e/${encodeURIComponent(ep.id)}`,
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
        href: nodeHref(ep.id, n.node),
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
        href: vmHref(ep.id, v.node, v.vmid),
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
        href: `/storage?q=${encodeURIComponent(s.storage)}`,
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
          href: `/topology?q=${encodeURIComponent(b.name)}`,
          state: null,
          haystack: normalizeSearch(`${b.name} ${b.subnet ?? ''} ${topo.endpointId}`),
        });
      }
    }
  }

  return items;
}

/**
 * Moteur de recherche : sous-chaîne normalisée, tri par pertinence
 * (titre préfixé > titre contenant > contexte), garde-fous par catégorie et total.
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

  type Scored = { item: SearchItem; score: number };
  const scored: Scored[] = [];
  for (const item of index) {
    if (cats && !cats.has(item.category)) continue;
    if (!item.haystack.includes(q)) continue;
    const title = normalizeSearch(item.title);
    const score = title.startsWith(q) ? 0 : title.includes(q) ? 1 : 2;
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