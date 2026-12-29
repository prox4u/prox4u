/**
 * 61 TOP-F5 (plan 61) — diff de topologie dans le temps (choix E validé :
 * inclus maintenant). Comparaison PURE entre deux collectes
 * (`NetworkTopology`) : VLAN ajouté/retiré, pont créé/supprimé, VM déplacée de
 * pont, NIC passée DOWN (`active === false`). Persistance quotidienne bornée
 * côté serveur (30 j, worker K2) — la comparaison reste ici, sans I/O.
 */
import type { NetworkTopology } from './network.js';

/** Un changement de topologie (clé stable pour le tri/l'UI). */
export interface TopologyChange {
  kind: 'vlan' | 'bridge' | 'vm-bridge' | 'nic-down' | 'nic-up';
  /** libellé lisible (VLAN 100, pont pve1:vmbr1, VM 101, NIC pve1:eno2…). */
  target: string;
  /** description courte FR/neutre (avant → après). */
  detail: string;
}

/** Ensemble des clés « éléments » d'une topologie (comparaison ensembles). */
function topoKeys(t: NetworkTopology): {
  vlans: Set<number>;
  bridges: Set<string>; // `<node>:<bridge>`
  vmBridges: Map<number, Set<string>>; // vmid → ponts
  nicActive: Map<string, boolean>; // `<node>:<nic>` → active
} {
  const vlans = new Set(t.vlans);
  const bridges = new Set<string>();
  const vmBridges = new Map<number, Set<string>>();
  const nicActive = new Map<string, boolean>();
  for (const n of t.nodes) {
    for (const b of n.bridges) bridges.add(`${n.node}:${b.name}`);
    for (const nic of n.nics) nicActive.set(`${n.node}:${nic.name}`, nic.active !== false);
  }
  for (const vm of t.vms) {
    const set = new Set<string>();
    for (const net of vm.nets) set.add(net.bridge);
    vmBridges.set(vm.vmid, set);
  }
  return { vlans, bridges, vmBridges, nicActive };
}

/**
 * Diff PUR avant → après. Les NIC DOWN ne sont comparées que si présentes des
 * DEUX côtés (une NIC ajoutée déjà DOWN n'est pas une « chute »). Ordre
 * déterministe (tri par kind puis cible).
 */
export function diffTopology(before: NetworkTopology, after: NetworkTopology): TopologyChange[] {
  const a = topoKeys(before);
  const b = topoKeys(after);
  const out: TopologyChange[] = [];

  for (const v of b.vlans) if (!a.vlans.has(v)) out.push({ kind: 'vlan', target: `VLAN ${v}`, detail: 'ajouté' });
  for (const v of a.vlans) if (!b.vlans.has(v)) out.push({ kind: 'vlan', target: `VLAN ${v}`, detail: 'retiré' });

  for (const br of b.bridges) if (!a.bridges.has(br)) out.push({ kind: 'bridge', target: br, detail: 'créé' });
  for (const br of a.bridges) if (!b.bridges.has(br)) out.push({ kind: 'bridge', target: br, detail: 'supprimé' });

  for (const [vmid, bridges] of b.vmBridges) {
    const before2 = a.vmBridges.get(vmid);
    if (before2 == null) continue; // VM nouvelle — pas un déplacement
    for (const br of bridges) if (!before2.has(br)) out.push({ kind: 'vm-bridge', target: `VM ${vmid}`, detail: `→ ${br}` });
    for (const br of before2) if (!bridges.has(br)) out.push({ kind: 'vm-bridge', target: `VM ${vmid}`, detail: `← ${br}` });
  }

  for (const [key, active] of b.nicActive) {
    const was = a.nicActive.get(key);
    if (was == null) continue;
    if (was && !active) out.push({ kind: 'nic-down', target: key, detail: 'active → DOWN' });
    else if (!was && active) out.push({ kind: 'nic-up', target: key, detail: 'DOWN → active' });
  }

  const KIND_ORDER: Record<TopologyChange['kind'], number> = { 'nic-down': 0, 'vlan': 1, 'bridge': 2, 'vm-bridge': 3, 'nic-up': 4 };
  return out.sort((x, y) => KIND_ORDER[x.kind] - KIND_ORDER[y.kind] || x.target.localeCompare(y.target) || x.detail.localeCompare(y.detail));
}