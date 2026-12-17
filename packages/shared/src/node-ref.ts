/**
 * Identité des nœuds : résolution hôte Telegraf ↔ nœud PVE **par cluster**
 * (`01-chevauchements-transverses.md` §3).
 *
 * Deux nœuds homonymes dans deux clusters ne doivent JAMAIS se mélanger
 * (Vue des VMs V4, InfluxDB B4, alarmes capteurs, CVE). La clé canonique est
 * `"<cluster>/<node>"` (cluster = endpointId, comme l'identité snapshot/PRA).
 *
 * `matchNodeRef` ne DEVINE JAMAIS : correspondance exacte uniquement ; un nom
 * ambigu (homonyme multi-clusters) ou inconnu → `null`.
 */
export interface NodeRef {
  /** Cluster = endpointId (identité snapshot/PRA). */
  cluster: string;
  /** Nom PVE du nœud. */
  node: string;
}

/** Clé canonique `"<cluster>/<node>"`. */
export function nodeKey(ref: NodeRef): string {
  return `${ref.cluster}/${ref.node}`;
}

/**
 * Parse une clé canonique. STRICT : exactement un `/`, chaque partie non vide.
 * `null` sur malformé (jamais de throw).
 */
export function parseNodeRef(ref: string): NodeRef | null {
  const i = ref.indexOf('/');
  if (i <= 0 || i !== ref.lastIndexOf('/')) return null;
  const cluster = ref.slice(0, i);
  const node = ref.slice(i + 1);
  if (!cluster || !node) return null;
  return { cluster, node };
}

/**
 * Résout un hôte Telegraf (valeur du champ `host`/`node` d'InfluxDB) vers un
 * nœud PVE connu, PARMI `known` :
 * - correspondance EXACTE sur `node` (nom court) OU sur `cluster/node` ;
 * - exactement UNE correspondance sinon `null` — un homonyme présent dans
 *   plusieurs clusters sans préfixe cluster est AMBIGU → `null` (l'appelant
 *   doit préciser, jamais de devinette) ;
 * - comparaison sensible à la casse (prudent ; les hôtes Telegraf et les noms
 *   PVE viennent des mêmes machines, la casse est identique en pratique).
 */
export function matchNodeRef(host: string, known: NodeRef[]): NodeRef | null {
  if (!host) return null;
  const matches = known.filter((r) => r.node === host || nodeKey(r) === host);
  return matches.length === 1 ? matches[0]! : null;
}