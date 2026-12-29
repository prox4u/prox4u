/**
 * 61 TOP-F6 (plan 61) — « ces deux VMs peuvent-elles se parler ? » (choix E
 * validé) : verdict L2 DÉFINITIF quand les deux interfaces partagent pont +
 * VLAN + nœud (même segment — la physique est connue) ; routage L3 affiché
 * `assumed` quand les ponts/switchs des deux VMs portent le MÊME sous-réseau
 * (le routage inter-segments dépend de l'infrastructure externe — on ne
 * sur-promet PAS). Sinon `unknown` (pas de verdict inventé).
 */
import type { NetworkTopology, ParsedVmNet } from './network.js';

export interface VmPathResult {
  /** `l2` = même segment (définitif) ; `assumed` = même sous-réseau (L3 supposé) ; `unknown` = pas de verdict. */
  level: 'l2' | 'assumed' | 'unknown';
  detail: string;
  /** chemins trouvés (libellés lisibles) — vides si unknown. */
  hops: string[];
}

interface VmNets {
  vmid: number;
  node: string;
  nets: ParsedVmNet[];
}

function netsOf(t: NetworkTopology, vmid: number): VmNets | null {
  const vm = t.vms.find((v) => v.vmid === vmid);
  if (vm == null) return null;
  return { vmid, node: vm.node, nets: vm.nets };
}

/** Sous-réseau porté par un pont d'un nœud (null si pont inconnu/sans IP). */
function bridgeSubnet(t: NetworkTopology, node: string, bridge: string): string | null {
  const n = t.nodes.find((x) => x.node === node);
  const b = n?.bridges.find((x) => x.name === bridge);
  return b?.subnet ?? null;
}

/**
 * Verdict de communication VM↔VM. Ordre de décision : L2 définitif (même
 * nœud + même pont + même tag VLAN), sinon L3 `assumed` (même sous-réseau de
 * pont OU même switch inféré), sinon `unknown`.
 */
export function vmPathVerdict(t: NetworkTopology, vmidA: number, vmidB: number): VmPathResult {
  const a = netsOf(t, vmidA);
  const b = netsOf(t, vmidB);
  if (a == null || b == null) return { level: 'unknown', detail: 'vm-inconnue', hops: [] };

  // L2 DÉFINITIF : même nœud + même pont + même tag VLAN (segment unique).
  for (const na of a.nets) {
    for (const nb of b.nets) {
      if (na.bridge === nb.bridge && na.tag === nb.tag && a.node === b.node) {
        return {
          level: 'l2',
          detail: `${a.node}:${na.bridge} VLAN ${na.tag ?? 'natif'}`,
          hops: [`VM ${vmidA} · ${na.iface}`, `${a.node}:${na.bridge}${na.tag != null ? ` VLAN ${na.tag}` : ''}`, `VM ${vmidB} · ${nb.iface}`],
        };
      }
    }
  }

  // L3 ASSUMED : même sous-réseau de pont (routage L3 supposé — l'infra externe
  // n'est pas visible par l'API PVE) ou même switch inféré (pont+subnet).
  for (const na of a.nets) {
    for (const nb of b.nets) {
      const sa = bridgeSubnet(t, a.node, na.bridge);
      const sb = bridgeSubnet(t, b.node, nb.bridge);
      if (sa != null && sb != null && sa === sb) {
        return {
          level: 'assumed',
          detail: `sous-réseau commun ${sa} (routage supposé)`,
          hops: [`VM ${vmidA} · ${a.node}:${na.bridge}`, `réseau ${sa} (L3 assumed)`, `VM ${vmidB} · ${b.node}:${nb.bridge}`],
        };
      }
      // même switch inféré (même nom de pont + même sous-réseau = même switch)
      const swA = t.switches.find((s) => s.bridgeName === na.bridge && s.subnet != null);
      const swB = t.switches.find((s) => s.bridgeName === nb.bridge && s.subnet != null);
      if (swA != null && swB != null && swA.id === swB.id && swA.subnet != null) {
        return {
          level: 'assumed',
          detail: `switch commun ${swA.name} (routage supposé)`,
          hops: [`VM ${vmidA} · ${swA.name}`, `réseau ${swA.subnet} (L3 assumed)`, `VM ${vmidB} · ${swB.name}`],
        };
      }
    }
  }

  return { level: 'unknown', detail: 'aucun segment ni sous-réseau commun', hops: [] };
}