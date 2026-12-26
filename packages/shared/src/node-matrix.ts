import type { EndpointSnapshot, NodeHealth, Severity, VmSummary } from './types.js';

/**
 * Matrice des nœuds (plan 23 — OVW-C C2) : modèle PUR de la table « Nœuds —
 * tous les clusters » de la Vue d'ensemble — groupes REPLIABLES par cluster
 * avec en-tête agrégé (nœuds en ligne, CPU/RAM moyens, compteur d'alertes),
 * recherche, filtre « alertes / hors ligne » et tri DANS les groupes (D1 :
 * les clusters restent intacts — jamais d'aplati global).
 *
 * Regroupement par IDENTIFIANT d'endpoint (OVW-A3 — deux clusters peuvent
 * porter le même nom). Ordre déterministe : clusters par nom, puis nœuds par
 * nom (ou selon le tri demandé). Les agrégats de l'en-tête de groupe sont
 * calculés sur TOUS les nœuds du cluster (AVANT filtres) — l'en-tête décrit
 * la santé du cluster, les lignes décrivent la vue filtrée.
 */

/** Colonnes triables de la matrice (la recherche/filtre ne sont pas des colonnes). */
export type NodeMatrixSortKey = 'node' | 'state' | 'cpu' | 'ram' | 'disk' | 'vms';

export interface NodeMatrixRow {
  node: NodeHealth;
  /** VMs EN MARCHE du nœud. */
  vmsRunning: number;
  /** VMs TOTALES du nœud (tous états). */
  vmsTotal: number;
}

export interface NodeMatrixGroup {
  endpointId: string;
  endpointName: string;
  /** Nœuds en ligne / total du cluster (sur TOUS les nœuds — avant filtres). */
  onlineCount: number;
  totalCount: number;
  /** CPU moyen des nœuds EN LIGNE — null si aucun nœud en ligne. */
  avgCpuPct: number | null;
  /** RAM moyenne des nœuds EN LIGNE — null si aucun nœud en ligne. */
  avgRamPct: number | null;
  /** Nœuds en alerte : sévérité != ok OU hors ligne. */
  alertCount: number;
  /** Pire sévérité du groupe : crit si un hors-ligne/crit, warn si un warn, sinon ok. */
  health: Severity;
  /** Lignes du groupe (filtrées + triées) — le groupe est omis si vide. */
  rows: NodeMatrixRow[];
}

export interface NodeMatrixModel {
  /** Groupes triés par nom de cluster (déterminisme entre ticks WS). */
  groups: NodeMatrixGroup[];
}

export interface NodeMatrixOpts {
  /** Filtre texte sur le nom de nœud (sous-chaîne, insensible à la casse). */
  search?: string;
  /** Ne garder que les nœuds en alerte (sévérité != ok) ou hors ligne. */
  alertsOnly?: boolean;
  /** Tri DANS les groupes (D1). null/absent = tri par nom de nœud. */
  sort?: { key: NodeMatrixSortKey; dir: 'asc' | 'desc' } | null;
}

/**
 * Rang d'état pour le tri : ok=0 · warn=1 · crit=2 · hors ligne=3 (pire).
 * `asc` = sains d'abord, `desc` = problèmes d'abord.
 */
function stateRank(n: NodeHealth): number {
  if (!n.online) return 3;
  if (n.severity === 'crit') return 2;
  if (n.severity === 'warn') return 1;
  return 0;
}

/**
 * Valeur d'usage pour le tri (cpu/ram/disk). Un nœud HORS LIGNE n'a pas
 * d'usage courant significatif (l'UI affiche « — ») → traité comme null →
 * TOUJOURS en dernier, quelle que soit la direction (jamais de valeur
 * inventée ni de faux 0 % en tête de tri).
 */
function usageValue(n: NodeHealth, key: 'cpu' | 'ram' | 'disk'): number | null {
  if (!n.online) return null;
  const v = key === 'cpu' ? n.cpuPct : key === 'ram' ? n.ramPct : n.diskPct;
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** Comparateur de deux lignes selon le tri demandé — déterminisme garanti. */
function compareRows(
  sort: { key: NodeMatrixSortKey; dir: 'asc' | 'desc' },
  a: NodeMatrixRow,
  b: NodeMatrixRow,
): number {
  let cmp = 0;
  switch (sort.key) {
    case 'node':
      cmp = a.node.node.localeCompare(b.node.node);
      break;
    case 'state':
      cmp = stateRank(a.node) - stateRank(b.node);
      break;
    case 'cpu':
    case 'ram':
    case 'disk': {
      const va = usageValue(a.node, sort.key);
      const vb = usageValue(b.node, sort.key);
      // null (hors ligne / valeur absente) TOUJOURS en dernier, sans inversion.
      if (va == null && vb == null) cmp = 0;
      else if (va == null) return 1;
      else if (vb == null) return -1;
      else cmp = va - vb;
      break;
    }
    case 'vms':
      cmp = a.vmsTotal - b.vmsTotal;
      break;
  }
  if (cmp !== 0) return sort.dir === 'desc' ? -cmp : cmp;
  // Départage déterministe : nom de nœud.
  return a.node.node.localeCompare(b.node.node);
}

function average(vals: number[]): number | null {
  if (vals.length === 0) return null;
  return vals.reduce((s, v) => s + v, 0) / vals.length;
}

/** Construit le modèle de la matrice des nœuds pour les endpoints donnés. */
export function buildNodeMatrixModel(eps: EndpointSnapshot[], opts: NodeMatrixOpts = {}): NodeMatrixModel {
  const search = (opts.search ?? '').trim().toLowerCase();
  const groups: NodeMatrixGroup[] = [];

  // Ordre déterministe des groupes : nom de cluster.
  const sortedEps = [...eps].sort((a, b) => a.name.localeCompare(b.name));

  for (const ep of sortedEps) {
    const snap = ep.snapshot;
    if (!snap) continue; // endpoint sans snapshot réussi — rien à afficher
    const nodes = snap.nodes ?? [];
    if (nodes.length === 0) continue; // cluster sans nœud — pas de groupe vide

    const onlineNodes = nodes.filter((n) => n.online);
    const vms = snap.vms ?? [];
    // OVW-D (plan 49, spec 02 §D.1) — pré-indexation des VMs par nœud (UNE passe
    // Map) au lieu de `vms.filter` par nœud (O(nœuds × VMs) → O(nœuds + VMs)).
    // COMPORTEMENT IDENTIQUE (même contenu par nœud, ordre d'entrée conservé).
    const vmsByNode = new Map<string, VmSummary[]>();
    for (const v of vms) {
      const list = vmsByNode.get(v.node);
      if (list) list.push(v);
      else vmsByNode.set(v.node, [v]);
    }

    let rows: NodeMatrixRow[] = nodes.map((node) => {
      const nodeVms = vmsByNode.get(node.node) ?? [];
      return {
        node,
        vmsRunning: nodeVms.filter((v) => v.status === 'running').length,
        vmsTotal: nodeVms.length,
      };
    });

    // Filtres (recherche puis alertes uniquement) — un groupe vidé est omis.
    if (search) rows = rows.filter((r) => r.node.node.toLowerCase().includes(search));
    if (opts.alertsOnly) rows = rows.filter((r) => r.node.severity !== 'ok' || !r.node.online);
    if (rows.length === 0) continue;

    // Tri DANS les groupes (D1) — défaut : nom de nœud.
    rows =
      opts.sort != null
        ? [...rows].sort((a, b) => compareRows(opts.sort!, a, b))
        : [...rows].sort((a, b) => a.node.node.localeCompare(b.node.node));

    groups.push({
      endpointId: ep.id,
      endpointName: ep.name,
      // Agrégats sur TOUS les nœuds (avant filtres) — l'en-tête décrit le cluster.
      onlineCount: onlineNodes.length,
      totalCount: nodes.length,
      avgCpuPct: average(onlineNodes.map((n) => n.cpuPct)),
      avgRamPct: average(onlineNodes.map((n) => n.ramPct)),
      alertCount: nodes.filter((n) => n.severity !== 'ok' || !n.online).length,
      health: nodes.some((n) => !n.online || n.severity === 'crit')
        ? 'crit'
        : nodes.some((n) => n.severity === 'warn')
          ? 'warn'
          : 'ok',
      rows,
    });
  }

  return { groups };
}