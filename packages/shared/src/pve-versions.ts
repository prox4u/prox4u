/**
 * 62 OVW-E (plan 62) — lot ⑤ : homogénéité des versions PVE PAR CLUSTER.
 * Source : `NodeHealth.version` du snapshot WS (collecté par le poller —
 * zéro API, zéro nouvelle collecte). PUR : une série de versions (comptage
 * de nœuds) + verdict homogène ; les nœuds hors ligne COMPTENT (leur version
 * est celle du dernier boot connu) mais `unknownNodes` est rapporté séparément
 * (null = version jamais lue — jamais inventée).
 */

export interface PveVersionNode {
  node: string;
  online: boolean;
  /** version PVE (« 8.2.2 ») — undefined/null si jamais lue. */
  version?: string | null;
}

export interface PveVersionSummary {
  /** versions distinctes + nombre de nœuds, tri par comptage desc puis version. */
  versions: Array<{ version: string; nodes: number }>;
  /** true si ≤ 1 version connue distincte (unknown non comptés). */
  homogeneous: boolean;
  /** nœuds sans version connue (jamais lue) — rapporté, jamais supposé. */
  unknownNodes: number;
  totalNodes: number;
}

export function pveVersionSummary(nodes: PveVersionNode[]): PveVersionSummary {
  const counts = new Map<string, number>();
  let unknownNodes = 0;
  for (const n of nodes) {
    if (n.version == null || n.version === '') {
      unknownNodes += 1;
      continue;
    }
    counts.set(n.version, (counts.get(n.version) ?? 0) + 1);
  }
  const versions = [...counts.entries()]
    .map(([version, count]) => ({ version, nodes: count }))
    .sort((a, b) => b.nodes - a.nodes || a.version.localeCompare(b.version));
  return { versions, homogeneous: versions.length <= 1, unknownNodes, totalNodes: nodes.length };
}