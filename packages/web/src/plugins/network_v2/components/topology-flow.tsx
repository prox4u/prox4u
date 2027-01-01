import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toPng, toSvg } from 'html-to-image';
import {
  applyNodeChanges,
  Background,
  BackgroundVariant,
  BaseEdge,
  Controls,
  getBezierPath,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  useNodesState,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeChange,
  type NodeProps,
  type ReactFlowInstance,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { useTranslation } from 'react-i18next';
import { Network, Server, Waypoints, Cpu, Shield, Cable } from 'lucide-react';
import {
  internalNetworkSegments,
  segmentKey,
  type ImpactResult,
  type NetworkTopology,
  type NodeBond,
  type NodeBridge,
  type NodeNic,
  type TopologySwitch,
  type TopologyVm,
} from '@prox4u/shared';
import { cn } from '../../../lib/utils';

/** Sélection d'un élément de la topologie (panneau détails). */
export interface TopologySelection {
  kind: 'switch' | 'node' | 'bridge' | 'bond' | 'segment' | 'vm' | 'iface';
  /** switch.id / nom du nœud / « nœud:pont » / « nœud:bond » (TOP-A) / « nœud:pont:vlan|natif » / vmid / « vmid:iface » */
  id: string;
}

/** Filtre de vue : ne montrer que les VMs utilisant au moins un des éléments choisis. */
export interface TopologyFilter {
  vlans: Set<number>;
  bridges: Set<string>;
  nics: Set<string>;
  /** Segments exacts (clés `segmentKey`) — sélection de réseau du déroulé. Vide = inactif. */
  networks: Set<string>;
}

interface Props {
  topology: NetworkTopology;
  /** nœuds « tombés » (simulation PRA N-1) — le reste est mis en surbrillance */
  failedNodes?: Set<string>;
  /** filtre de vue (VLANs / ponts / NICs) — undefined = pas de filtre */
  filter?: TopologyFilter;
  /** analyse d'impact incident — VMs impactées/dégradées surlignées */
  impact?: ImpactResult | null;
  /** élément sélectionné (panneau détails) — l'arête d'une interface est surlignée */
  selection?: TopologySelection | null;
  onSelect?: (sel: TopologySelection | null) => void;
}

// --- Dimensions du layout hiérarchique (switches → nœuds → [bonds] → ponts → [segments] → VMs)
const SW = { w: 210, h: 64 };
const ND = { w: 230, h: 78 };
const BOND = { w: 150, h: 54 }; // TOP-A — nœud bond (chips esclaves NIC)
const ISW = { w: 210, h: 64 }; // TOP-J — switch interne Proxmox (pont virtuel sans NIC)
const BR = { w: 165, h: 54 };
const SEG = { w: 96, h: 40 };
const VM = { w: 200, h: 62 };
const GAP_X = 48; // entre couloirs de nœuds
const GAP_BR = 20; // entre ponts d'un même nœud
const GAP_SEG = 12; // entre segments d'un même pont
const GAP_VM = 16; // entre VMs d'une même rangée
const Y_SWITCH = 0;
const Y_NODE = SW.h + 90;
const Y_BRIDGE = Y_NODE + ND.h + 80;
/** Marge du conteneur « localnetwork » (réseau interne Proxmox) autour des ponts. */
const ZONE_PAD = 16;

/** Palette des réseaux (pont + sous-réseau + VLAN) — couleurs vives lisibles sur fond sombre. */
const NET_PALETTE = [
  '#38bdf8', // sky
  '#a78bfa', // violet
  '#34d399', // emerald
  '#fbbf24', // amber
  '#f472b6', // pink
  '#fb923c', // orange
  '#22d3ee', // cyan
  '#a3e635', // lime
  '#e879f9', // fuchsia
  '#f87171', // red
];

interface SegmentSlot {
  vlan: number | null;
  x: number;
  w: number;
  /** toutes les VMs ayant une iface dans ce segment (arêtes) */
  vms: TopologyVm[];
  /** VMs dont c'est le segment principal (1er net) — positionnement */
  rowVms: TopologyVm[];
}

interface BridgeSlot {
  b: NodeBridge;
  x: number;
  w: number;
  segments: SegmentSlot[];
  /** toutes les VMs branchées sur ce pont (arêtes + trafic) */
  vms: TopologyVm[];
}

interface Lane {
  node: NetworkTopology['nodes'][number];
  x: number;
  w: number;
  bridges: BridgeSlot[];
}

/**
 * Layout déterministe : un couloir par nœud. Chaque pont contient ses segments
 * (pont+VLAN), qui contiennent les VMs. La couche segment n'est rendue que si des
 * VLANs existent (sinon pont→VM direct). Switches centrés au-dessus de leur portée.
 */
function layout(t: NetworkTopology): { nodes: Node[]; edges: Edge[] } {
  const hasVlans = t.vlans.length > 0;
  // TOP-A (G-B) — rangée bond insérée entre nœuds et ponts SEULEMENT si au moins un
  // bond est port d'un pont de son nœud (couche connectée — les bonds inutilisés ne
  // sont pas rendus). Sans bond → constantes Y strictement identiques à avant TOP-A
  // (régression labo impossible sans bond).
  const hasBonds = t.nodes.some((n) => (n.bonds ?? []).some((bd) => n.bridges.some((b) => b.ports.includes(bd.name))));
  const Y_BOND = Y_NODE + ND.h + 60;

  // TOP-J — switch interne Proxmox : les ponts sans NIC (aucun switch inféré, cf. TOP-F
  // D1) forment une rangée DÉDIÉE sous la rangée nœuds (« switch interne »), en miroir
  // du switch externe de la rangée 1 (couple externe/interne assumé par l'utilisateur).
  const swByGroup = new Map<string, TopologySwitch>();
  for (const s of t.switches) swByGroup.set(`${s.bridgeName}\u0000${s.subnet ?? ''}`, s);
  const groupsOf = (b: NodeBridge): TopologySwitch[] => {
    const candidates = b.subnets && b.subnets.length > 0 ? b.subnets : [b.subnet];
    return [...new Set(candidates)]
      .map((subnet) => swByGroup.get(`${b.name}\u0000${subnet ?? ''}`))
      .filter((entry): entry is TopologySwitch => entry !== undefined);
  };
  const groupOf = (b: NodeBridge): TopologySwitch | undefined => groupsOf(b)[0];
  const hasInternal = t.nodes.some((n) => n.bridges.some((b) => !groupOf(b)));
  const Y_ISW = hasBonds ? Y_BOND + BOND.h + 60 : Y_NODE + ND.h + 60;
  // Régression : sans interne NI bond → yBridge strictement identique à avant TOP-J.
  const yBridge = hasInternal ? Y_ISW + ISW.h + 60 : hasBonds ? Y_BOND + BOND.h + 60 : Y_BRIDGE;
  const ySegment = yBridge + BR.h + 70;
  const Y_VM = hasVlans ? ySegment + SEG.h + 70 : yBridge + BR.h + 80;

  // Segments « réseau interne Proxmox » — ponts sans NIC physique (ex. bridge « nfs »).
  const mgmt = internalNetworkSegments(t);

  const vmsByNode = new Map<string, TopologyVm[]>();
  for (const v of t.vms) {
    const list = vmsByNode.get(v.node) ?? [];
    list.push(v);
    vmsByNode.set(v.node, list);
  }

  // Couloirs de nœuds (ordre = ordre de l'API).
  const lanes: Lane[] = [];
  let cursor = 0;
  for (const node of t.nodes) {
    const nodeVms = vmsByNode.get(node.node) ?? [];
    const bridges: BridgeSlot[] = node.bridges.map((b) => {
      const vms = nodeVms.filter((v) => v.nets.some((n) => n.bridge === b.name));
      // Segments : groupées par le VLAN de leur iface sur ce pont (natif = null d'abord).
      const segByVlan = new Map<number | null, TopologyVm[]>();
      for (const v of vms) {
        const netOnBridge = v.nets.find((n) => n.bridge === b.name)!;
        const list = segByVlan.get(netOnBridge.tag) ?? [];
        list.push(v);
        segByVlan.set(netOnBridge.tag, list);
      }
      const segments: SegmentSlot[] = [...segByVlan.entries()]
        .map(([vlan, segVms]) => {
          const rowVms = segVms.filter((v) => v.nets[0]?.bridge === b.name && v.nets[0]?.tag === vlan);
          const w = Math.max(SEG.w, rowVms.length * (VM.w + GAP_VM) - (rowVms.length ? GAP_VM : 0));
          return { vlan, x: 0, w, vms: segVms, rowVms };
        })
        .sort((a, c) => (a.vlan ?? -1) - (c.vlan ?? -1));
      const segRowW = segments.reduce((s, x) => s + x.w, 0) + Math.max(0, segments.length - 1) * GAP_SEG;
      const w = Math.max(BR.w, segRowW);
      return { b, x: 0, w, segments, vms };
    });
    // TOP-J — la rangée ponts ne contient plus que les ponts EXTERNES (les internes
    // deviennent la colonne « switch interne » à droite du couloir) : rowW = externes.
    const extBridges = bridges.filter((br) => groupOf(br.b));
    const rowW = extBridges.reduce((s, x) => s + x.w, 0) + Math.max(0, extBridges.length - 1) * GAP_BR;
    // TOP-A — la rangée bond (bonds utilisés comme ports) élargit le couloir si besoin.
    const usedBonds = (node.bonds ?? []).filter((bd) => bridges.some((br) => br.b.ports.includes(bd.name)));
    const bondRowW = usedBonds.length * BOND.w + Math.max(0, usedBonds.length - 1) * GAP_BR;
    // TOP-J — colonne switch interne ancrée à DROITE du couloir : les arêtes nœud→pont
    // et nœud→bond (centrés) traversent la rangée iswitch — la colonne doit rester hors
    // de leur passage (marge ≥ 120 px d'écart au centre du nœud).
    const iswRowW = bridges.filter((br) => !groupOf(br.b)).length * ISW.w;
    const w = Math.max(ND.w, rowW, bondRowW, hasInternal ? 300 + 2 * iswRowW : 0);
    lanes.push({ node, x: cursor, w, bridges });
    cursor += w + GAP_X;
  }

  // Couleurs par réseau (pont + sous-réseau + VLAN) : palette déterministe, ordre =
  // ordre d'apparition dans le layout. Un même réseau garde la même couleur partout
  // (arêtes, libellés d'interface, pastilles des nœuds pont/segment).
  const netKey = (b: NodeBridge, vlan: number | null) => `${b.name}\u0000${b.subnet ?? ''}\u0000${vlan ?? 'natif'}`;
  const netColor = new Map<string, string>();
  for (const lane of lanes)
    for (const br of lane.bridges)
      for (const seg of br.segments) {
        const k = netKey(br.b, seg.vlan);
        if (!netColor.has(k)) netColor.set(k, NET_PALETTE[netColor.size % NET_PALETTE.length]);
      }

  // Ponts externes centrés dans le couloir ; segments centrés sous chaque pont ; VMs
  // sous leur segment. TOP-J — les ponts internes ne sont plus posés sur la rangée
  // ponts : leurs segments se centrent sous leur colonne « switch interne » (droite).
  const vmX = new Map<number, number>();
  const iswX = new Map<string, number>(); // `${nœud}\u0000${pont}` → x de la boîte iswitch
  for (const lane of lanes) {
    const internals = lane.bridges.filter((br) => !groupOf(br.b));
    if (internals.length > 0) {
      const rowW = internals.length * ISW.w + (internals.length - 1) * GAP_BR;
      let ix = lane.x + lane.w - rowW;
      for (const br of internals) {
        iswX.set(`${lane.node.node}\u0000${br.b.name}`, ix);
        ix += ISW.w + GAP_BR;
      }
    }
    const extBridges = lane.bridges.filter((br) => groupOf(br.b));
    const rowW = extBridges.reduce((s, x) => s + x.w, 0) + Math.max(0, extBridges.length - 1) * GAP_BR;
    let bx = lane.x + (lane.w - rowW) / 2;
    for (const br of extBridges) {
      br.x = bx;
      const segRowW = br.segments.reduce((s, x) => s + x.w, 0) + Math.max(0, br.segments.length - 1) * GAP_SEG;
      let sx = br.x + (br.w - segRowW) / 2;
      for (const seg of br.segments) {
        seg.x = sx;
        const vmRowW = seg.rowVms.length * (VM.w + GAP_VM) - (seg.rowVms.length ? GAP_VM : 0);
        let vx = seg.x + (seg.w - vmRowW) / 2;
        for (const v of seg.rowVms) {
          vmX.set(v.vmid, vx);
          vx += VM.w + GAP_VM;
        }
        sx += seg.w + GAP_SEG;
      }
      bx += br.w + GAP_BR;
    }
    // TOP-J — segments des ponts internes : centrés sous la colonne switch interne.
    for (const br of internals) {
      const cx = (iswX.get(`${lane.node.node}\u0000${br.b.name}`) ?? lane.x) + ISW.w / 2;
      const segRowW = br.segments.reduce((s, x) => s + x.w, 0) + Math.max(0, br.segments.length - 1) * GAP_SEG;
      let sx = cx - segRowW / 2;
      for (const seg of br.segments) {
        seg.x = sx;
        const vmRowW = seg.rowVms.length * (VM.w + GAP_VM) - (seg.rowVms.length ? GAP_VM : 0);
        let vx = seg.x + (seg.w - vmRowW) / 2;
        for (const v of seg.rowVms) {
          vmX.set(v.vmid, vx);
          vx += VM.w + GAP_VM;
        }
        sx += seg.w + GAP_SEG;
      }
    }
  }

  // TOP-A — position des nœuds bond : rangée centrée sous la boîte nœud du couloir.
  const bondX = new Map<string, number>(); // `${nœud}\u0000${bond}` → x
  for (const lane of lanes) {
    const used = (lane.node.bonds ?? []).filter((bd) => lane.bridges.some((br) => br.b.ports.includes(bd.name)));
    if (used.length === 0) continue;
    const rowW = used.length * BOND.w + (used.length - 1) * GAP_BR;
    let bx = lane.x + (lane.w - rowW) / 2;
    for (const bd of used) {
      bondX.set(`${lane.node.node}\u0000${bd.name}`, bx);
      bx += BOND.w + GAP_BR;
    }
  }

  // Switches centrés au-dessus de leur portée, rangées empilées en cas de collision.
  const placed: { x1: number; x2: number; y: number }[] = [];
  const switchPos = new Map<string, { x: number; y: number }>();
  for (const s of t.switches) {
    const connected = lanes.filter((l) => l.bridges.some((br) => groupsOf(br.b).some((entry) => entry.id === s.id)));
    const cx =
      connected.length === 0
        ? cursor / 2
        : (Math.min(...connected.map((l) => l.x)) + Math.max(...connected.map((l) => l.x + l.w))) / 2;
    let x = cx - SW.w / 2;
    let y = Y_SWITCH;
    for (;;) {
      if (!placed.some((p) => p.y === y && x < p.x2 + 24 && x + SW.w > p.x1 - 24)) break;
      y += SW.h + 36;
    }
    switchPos.set(s.id, { x, y });
    placed.push({ x1: x, x2: x + SW.w, y });
  }

  // --- Nœuds React Flow ---------------------------------------------------------
  const nodes: Node[] = [];
  // Zone « localnetwork » (réseau interne Proxmox) — conteneur en arrière-plan qui
  // englobe les ponts locaux et leurs VMs (ajouté en 1er → rendu derrière tout le reste).
  if (lanes.length > 0) {
    const zoneLeft = Math.min(...lanes.map((l) => l.x));
    const zoneRight = Math.max(...lanes.map((l) => l.x + l.w));
    const zoneTop = (hasInternal ? Y_ISW : yBridge) - ZONE_PAD;
    const zoneBottom = Y_VM + VM.h + ZONE_PAD;
    nodes.push({
      id: 'zone:localnetwork',
      type: 'zone',
      position: { x: zoneLeft - ZONE_PAD, y: zoneTop },
      data: { labelKey: 'topo.zone.localnetwork', width: zoneRight - zoneLeft + 2 * ZONE_PAD, height: zoneBottom - zoneTop },
      draggable: false,
      selectable: false,
      connectable: false,
    });
  }
  for (const s of t.switches) {
    const p = switchPos.get(s.id)!;
    nodes.push({ id: `sw:${s.id}`, type: 'switch', position: { x: p.x, y: p.y }, data: { kind: 'switch', switch: s } });
  }
  for (const lane of lanes) {
    nodes.push({
      id: `nd:${lane.node.node}`,
      type: 'node',
      position: { x: lane.x + (lane.w - ND.w) / 2, y: Y_NODE },
      data: { kind: 'node', node: lane.node },
    });
    // TOP-A — rangée bond (uniquement les bonds port d'un pont de ce nœud).
    for (const bd of lane.node.bonds ?? []) {
      if (!lane.bridges.some((br) => br.b.ports.includes(bd.name))) continue;
      nodes.push({
        id: `bond:${lane.node.node}:${bd.name}`,
        type: 'bond',
        position: { x: bondX.get(`${lane.node.node}\u0000${bd.name}`) ?? lane.x, y: Y_BOND },
        data: { kind: 'bond', node: lane.node.node, bond: bd, nics: lane.node.nics },
      });
    }
    for (const br of lane.bridges) {
      if (!groupOf(br.b)) continue; // TOP-J — pont interne : rendu en switch interne (rangée dédiée)
      nodes.push({
        id: `br:${lane.node.node}:${br.b.name}`,
        type: 'bridge',
        position: { x: br.x, y: yBridge },
        // sans VLAN, le pont EST le réseau → pastille colorée ; avec VLAN, ce sont les segments
        data: {
          kind: 'bridge',
          node: lane.node.node,
          bridge: br.b,
          color: hasVlans ? undefined : netColor.get(netKey(br.b, null)),
          management: mgmt.has(segmentKey(br.b.name, null)),
        },
      });
      if (hasVlans) {
        for (const seg of br.segments) {
          nodes.push({
            id: `seg:${lane.node.node}:${br.b.name}:${seg.vlan ?? 'natif'}`,
            type: 'segment',
            position: { x: seg.x, y: ySegment },
            data: {
              kind: 'segment',
              node: lane.node.node,
              bridge: br.b.name,
              vlan: seg.vlan,
              color: netColor.get(netKey(br.b, seg.vlan)),
              management: mgmt.has(segmentKey(br.b.name, seg.vlan)),
            },
          });
        }
      }
    }
    // TOP-J — rangée « switch interne Proxmox » : un pont sans NIC (aucun switch inféré)
    // devient une boîte de switch virtuel (style switch externe + bouclier), reliée au
    // nœud qui l'héberge ; ses segments/VMs pendent dessous (arêtes iface inchangées).
    for (const br of lane.bridges) {
      if (groupOf(br.b)) continue;
      nodes.push({
        id: `isw:${lane.node.node}:${br.b.name}`,
        type: 'iswitch',
        position: { x: iswX.get(`${lane.node.node}\u0000${br.b.name}`) ?? lane.x, y: Y_ISW },
        // data.kind = 'bridge' → panneau détail et sélection existants réutilisés.
        data: { kind: 'bridge', node: lane.node.node, bridge: br.b, color: undefined, management: true },
      });
      if (hasVlans) {
        for (const seg of br.segments) {
          nodes.push({
            id: `seg:${lane.node.node}:${br.b.name}:${seg.vlan ?? 'natif'}`,
            type: 'segment',
            position: { x: seg.x, y: ySegment },
            data: {
              kind: 'segment',
              node: lane.node.node,
              bridge: br.b.name,
              vlan: seg.vlan,
              color: netColor.get(netKey(br.b, seg.vlan)),
              management: mgmt.has(segmentKey(br.b.name, seg.vlan)),
            },
          });
        }
      }
    }
  }
  for (const v of t.vms) {
    nodes.push({ id: `vm:${v.vmid}`, type: 'vm', position: { x: vmX.get(v.vmid) ?? 0, y: Y_VM }, data: { kind: 'vm', vm: v } });
  }

  // --- Arêtes --------------------------------------------------------------------
  const edges: Edge[] = [];
  const edgeWidth = (bps: number) => 1 + Math.min(3, Math.log10(1 + bps) / 3.5);
  // TOP-I (proposition 1 validée utilisateur 2026-12-25) — chaîne physique verticale :
  // switch ↔ nœud (NICs) ↔ [bond] ↔ pont ↔ [segment] ↔ VM. Chaque arête vit dans un
  // COULOIR VIDE entre deux rangées (aucune perforation de boîte, aucune boucle
  // bézier). Arêtes 5-7 (pont→segment, segment→vm, pont→vm) plus bas, inchangées.
  const STRUCT = { strokeWidth: 1.5, stroke: 'var(--color-primary)' };
  const ARROW = { type: MarkerType.ArrowClosed, width: 14, height: 14, color: 'var(--color-primary)' };
  const LABEL_STYLE = { fill: 'var(--color-muted-foreground)', fontSize: 10 };
  const LABEL_BG = { fill: 'var(--color-card)' };

  // Arête 1 — switch → nœud : libellé = les NICs que le nœud branche sur CE switch
  // (ports directs + esclaves de bond).
  for (const lane of lanes) {
    const nicsBySw = new Map<string, string[]>();
    for (const br of lane.bridges) {
      for (const s of groupsOf(br.b)) {
        const list = nicsBySw.get(s.id) ?? [];
        for (const p of br.b.ports) {
          const bond = (lane.node.bonds ?? []).find((bd) => bd.name === p);
          for (const n of bond ? bond.slaves : [p]) if (!list.includes(n)) list.push(n);
        }
        nicsBySw.set(s.id, list);
      }
    }
    for (const [swId, nics] of nicsBySw) {
      edges.push({
        id: `e-sw-nd-${swId}-${lane.node.node}`,
        source: `sw:${swId}`,
        target: `nd:${lane.node.node}`,
        sourceHandle: 'sb',
        targetHandle: 'tt',
        label: nics.length > 0 ? nics.join('+') : undefined,
        style: STRUCT,
        labelStyle: LABEL_STYLE,
        labelBgStyle: LABEL_BG,
        markerEnd: ARROW,
      });
    }
  }
  // Arêtes 2 + 4 — nœud → bond (si le pont a un port bond), sinon nœud → pont
  // (ponts à NICs directes ET ponts internes sans switch : libellé = ports du pont).
  // TOP-K — ancrage chip : l'arête naît du chip NIC dont le NOM correspond au port du
  // pont (port « nic2 » → chip « nic2 »), l'arête nœud→bond du chip du premier esclave
  // NIC ; repli bas du nœud (« sb ») quand le port n'est pas une chip du nœud.
  for (const lane of lanes) {
    for (const br of lane.bridges) {
      const bonds = (lane.node.bonds ?? []).filter((bd) => br.b.ports.includes(bd.name));
      if (bonds.length > 0) {
        for (const bd of bonds) {
          const slave = bd.slaves.find((s) => lane.node.nics.some((x) => x.name === s));
          edges.push({
            id: `e-nd-bond-${lane.node.node}-${bd.name}`,
            source: `nd:${lane.node.node}`,
            target: `bond:${lane.node.node}:${bd.name}`,
            sourceHandle: slave ? `nic:${slave}` : 'sb',
            style: STRUCT,
            markerEnd: ARROW,
          });
        }
        continue;
      }
      if (!groupOf(br.b)) continue; // TOP-J — pont interne : arête nœud→switch interne plus bas
      const port = br.b.ports.find((p) => lane.node.nics.some((x) => x.name === p));
      edges.push({
        id: `e-nd-${lane.node.node}-${br.b.name}`,
        source: `nd:${lane.node.node}`,
        target: `br:${lane.node.node}:${br.b.name}`,
        sourceHandle: port ? `nic:${port}` : 'sb',
        label: br.b.ports.length > 0 ? br.b.ports.join('+') : undefined,
        style: STRUCT,
        labelStyle: LABEL_STYLE,
        labelBgStyle: LABEL_BG,
        markerEnd: ARROW,
      });
    }
  }
  // Arête 3 — bond → pont : libellé = esclaves (structurelle, non animée).
  for (const lane of lanes) {
    for (const br of lane.bridges) {
      for (const bd of lane.node.bonds ?? []) {
        if (!br.b.ports.includes(bd.name)) continue;
        edges.push({
          id: `e-bond-${lane.node.node}-${bd.name}-${br.b.name}`,
          source: `bond:${lane.node.node}:${bd.name}`,
          target: `br:${lane.node.node}:${br.b.name}`,
          label: bd.slaves.length > 0 ? bd.slaves.join('+') : undefined,
          style: STRUCT,
          labelStyle: LABEL_STYLE,
          labelBgStyle: LABEL_BG,
          markerEnd: ARROW,
        });
      }
    }
  }
  // TOP-J — arête nœud → switch interne Proxmox : chaîne virtuelle sans NIC (le nœud
  // héberge le switch virtuel). Indigo plein + flèche, NON animée, sans libellé (aucun
  // port) ; couloir vide bas du nœud → haut de la boîte iswitch.
  for (const lane of lanes) {
    for (const br of lane.bridges) {
      if (groupOf(br.b)) continue;
      edges.push({
        id: `e-nd-isw-${lane.node.node}-${br.b.name}`,
        source: `nd:${lane.node.node}`,
        target: `isw:${lane.node.node}:${br.b.name}`,
        sourceHandle: 'sr', // TOP-J — flanc droit du nœud (colonne interne à droite)
        style: STRUCT,
        markerEnd: ARROW,
      });
    }
  }
  // Arêtes 5-7 — pont→segment, segment→vm, pont→vm : inchangées (couleur réseau,
  // animation trafic, libellé iface via le type 'iface').
  for (const lane of lanes) {
    for (const br of lane.bridges) {
      // TOP-J — pont interne : source des arêtes iface = switch interne (pas de boîte pont).
      const srcId = groupOf(br.b) ? `br:${lane.node.node}:${br.b.name}` : `isw:${lane.node.node}:${br.b.name}`;
      if (hasVlans) {
        for (const seg of br.segments) {
          const segId = `seg:${lane.node.node}:${br.b.name}:${seg.vlan ?? 'natif'}`;
          const segTraffic = seg.vms.reduce((sum, v) => sum + (v.netInBps ?? 0) + (v.netOutBps ?? 0), 0);
          edges.push({
            id: `e-br-seg-${lane.node.node}-${br.b.name}-${seg.vlan ?? 'natif'}`,
            source: srcId,
            target: segId,
            animated: segTraffic > 0,
            style: { strokeWidth: edgeWidth(segTraffic), stroke: netColor.get(netKey(br.b, seg.vlan))! },
          });
          for (const v of seg.vms) {
            const netIdx = v.nets.findIndex((n) => n.bridge === br.b.name && n.tag === seg.vlan);
            const net = v.nets[netIdx];
            const traffic = (v.netInBps ?? 0) + (v.netOutBps ?? 0);
            const color = netColor.get(netKey(br.b, seg.vlan))!;
            edges.push({
              id: `e-seg-vm-${lane.node.node}-${br.b.name}-${seg.vlan ?? 'natif'}-${v.vmid}`,
              source: segId,
              target: `vm:${v.vmid}`,
              type: 'iface',
              label: net?.iface,
              data: {
                vmid: v.vmid,
                iface: net?.iface ?? null,
                bridge: br.b.name,
                vlan: seg.vlan,
                mac: net?.mac ?? null,
                ip: net?.ip ?? null,
              },
              animated: v.status === 'running' && traffic > 0,
              style: { strokeWidth: edgeWidth(traffic), stroke: color },
              labelStyle: { fill: color, fontSize: 10, fontWeight: 600 },
              labelBgStyle: { fill: 'var(--color-card)', stroke: color, strokeWidth: 1 },
            });
          }
        }
      } else {
        for (const v of br.vms) {
          const netIdx = v.nets.findIndex((n) => n.bridge === br.b.name);
          const net = v.nets[netIdx];
          const traffic = (v.netInBps ?? 0) + (v.netOutBps ?? 0);
          const color = netColor.get(netKey(br.b, null))!;
          edges.push({
            id: `e-br-${lane.node.node}-${br.b.name}-${v.vmid}`,
            source: srcId,
            target: `vm:${v.vmid}`,
            type: 'iface',
            label: net?.iface,
            data: {
              vmid: v.vmid,
              iface: net?.iface ?? null,
              bridge: br.b.name,
              vlan: null,
              mac: net?.mac ?? null,
              ip: net?.ip ?? null,
            },
            animated: v.status === 'running' && traffic > 0,
            style: { strokeWidth: edgeWidth(traffic), stroke: color },
            labelStyle: { fill: color, fontSize: 10, fontWeight: 600 },
            labelBgStyle: { fill: 'var(--color-card)', stroke: color, strokeWidth: 1 },
          });
        }
      }
    }
  }

  return { nodes, edges };
}

// --- Filtre + impact (fonctions pures du rendu) ------------------------------------

/** VMs visibles selon le filtre ; undefined = pas de filtre (toutes visibles). */
function computeVisibleVms(topology: NetworkTopology, filter?: TopologyFilter): Set<number> | undefined {
  if (!filter) return undefined;
  const active = filter.vlans.size > 0 || filter.bridges.size > 0 || filter.nics.size > 0 || filter.networks.size > 0;
  if (!active) return undefined;
  const portsByBridge = new Map<string, string[]>();
  for (const n of topology.nodes) {
    // TOP-A — les ports bond sont étendus à leurs NICs esclaves : filtrer par une
    // NIC esclave doit matcher le pont dont le port est le bond correspondant.
    const bonds = n.bonds ?? [];
    for (const b of n.bridges) {
      const ports = [...b.ports];
      for (const bd of bonds) if (b.ports.includes(bd.name)) ports.push(...bd.slaves);
      portsByBridge.set(`${n.node}\u0000${b.name}`, ports);
    }
  }
  const set = new Set<number>();
  for (const v of topology.vms) {
    if (
      v.nets.some((net) => {
        if (filter.networks.has(segmentKey(net.bridge, net.tag))) return true;
        if (net.tag !== null && filter.vlans.has(net.tag)) return true;
        if (filter.bridges.has(net.bridge)) return true;
        const ports = portsByBridge.get(`${v.node}\u0000${net.bridge}`) ?? [];
        return ports.some((p) => filter.nics.has(p));
      })
    )
      set.add(v.vmid);
  }
  return set;
}

/** Éléments supérieurs (switch/nœud/pont/segment/bond) qui ont au moins une VM visible. */
function computeActiveUpper(topology: NetworkTopology, visibleVms: Set<number>): Set<string> {
  const hasVlans = topology.vlans.length > 0;
  const swIdsByBridge = new Map<string, string[]>();
  // TOP-A — ids des bonds ports de chaque pont (couche bond : sinon estompés « orphelins »).
  const bondIdsByBridge = new Map<string, string[]>();
  for (const n of topology.nodes)
    for (const b of n.bridges) {
      const swIds = topology.switches
        .filter((s) => s.bridgeName === b.name && (s.subnet === b.subnet || b.subnets?.includes(s.subnet ?? '')))
        .map((s) => s.id);
      if (swIds.length > 0) swIdsByBridge.set(`${n.node}\u0000${b.name}`, swIds);
      const ids = (n.bonds ?? []).filter((bd) => b.ports.includes(bd.name)).map((bd) => `bond:${n.node}:${bd.name}`);
      if (ids.length > 0) bondIdsByBridge.set(`${n.node}\u0000${b.name}`, ids);
    }
  const active = new Set<string>();
  for (const v of topology.vms) {
    if (!visibleVms.has(v.vmid)) continue;
    active.add(`nd:${v.node}`);
    for (const net of v.nets) {
      const swIds = swIdsByBridge.get(`${v.node}\u0000${net.bridge}`) ?? [];
      // TOP-J — pont interne (aucun switch) : rendu en boîte switch interne → id actif isw:.
      active.add(swIds.length > 0 ? `br:${v.node}:${net.bridge}` : `isw:${v.node}:${net.bridge}`);
      for (const id of bondIdsByBridge.get(`${v.node}\u0000${net.bridge}`) ?? []) active.add(id);
      if (hasVlans) active.add(`seg:${v.node}:${net.bridge}:${net.tag ?? 'natif'}`);
      for (const swId of swIds) active.add(`sw:${swId}`);
    }
  }
  return active;
}

// --- Nœuds custom ----------------------------------------------------------------

/**
 * Handles invisibles (haut/bas) : React Flow a besoin de points d'ancrage DOM pour
 * calculer les arêtes — sans eux, `getEdgePosition` échoue et aucune arête n'est rendue.
 */
function FlowHandles() {
  const style = { opacity: 0, pointerEvents: 'none' } as const;
  return (
    <>
      <Handle type="target" position={Position.Top} style={style} />
      <Handle type="source" position={Position.Bottom} style={style} />
    </>
  );
}

/**
 * Conteneur « localnetwork » (réseau interne Proxmox) : englobe les ponts locaux du
 * nœud et leurs VMs — l'équivalent de la zone SDN « localnetwork » de la GUI PVE.
 * Rendu en arrière-plan, non interactif, bordure pointillée distincte.
 */
function ZoneNode({ data }: NodeProps) {
  const { t } = useTranslation();
  const d = data as { labelKey: string; width: number; height: number };
  return (
    <div
      style={{ width: d.width, height: d.height }}
      className="pointer-events-none rounded-2xl border-2 border-dashed border-sky-400/40 bg-sky-400/[0.04]"
    >
      <div className="flex items-center gap-1.5 px-3 pt-2 text-[11px] font-semibold text-sky-300">
        <Network className="h-3.5 w-3.5 shrink-0" />
        {t(d.labelKey)}
      </div>
    </div>
  );
}

function SwitchNode({ data }: NodeProps) {
  const { t } = useTranslation();
  const s = (data as { switch: TopologySwitch }).switch;
  return (
    <div className="w-[210px] rounded-xl border border-indigo-400/50 bg-card px-3 py-2 shadow-md shadow-indigo-500/10">
      {/* TOP-I — prise BASSE seule (« sb ») : l'arête switch→nœud (chaîne physique,
          proposition 1) part du bas du switch vers le haut du nœud (« tt »).
          Plus de cible : aucune arête ne converge vers un switch depuis TOP-I. */}
      <Handle type="source" position={Position.Bottom} id="sb" style={{ opacity: 0, pointerEvents: 'none' }} />
      <div className="flex items-center gap-1.5 text-xs font-semibold">
        <Network className="h-3.5 w-3.5 shrink-0 text-primary" />
        <span className="truncate">{s.name}</span>
      </div>
      {/* TOP-F D2 — une seule mention « inféré » (la clé contient déjà « (inféré) ») ;
          switch déclaré (network.json) → libellé distinct. */}
      <div className="mt-0.5 text-[10px] text-muted-foreground">
        {/* TOP-F D2 — une seule mention « inféré » ; TOP-J — couple externe/interne :
            switch physique inféré → « Switch externe (inféré) », déclaré → « Switch déclaré ». */}
        {s.inferred ? t('topo.switch.external') : t('topo.switch.declared')}
      </div>
    </div>
  );
}

/**
 * TOP-J — switch interne Proxmox : pont virtuel SANS carte réseau (aucun switch inféré,
 * TOP-F D1) rendu en boîte de switch (style switch externe + bouclier) sur sa propre
 * rangée sous les nœuds — le couple « switch externe / switch interne » demandé par
 * l'utilisateur. data.kind = 'bridge' → panneau détail existant réutilisé au clic.
 */
function IswitchNode({ data }: NodeProps) {
  const { t } = useTranslation();
  const d = data as { bridge: NodeBridge };
  const b = d.bridge;
  return (
    <div className="w-[210px] rounded-xl border border-indigo-400/50 bg-card px-3 py-2 shadow-md shadow-indigo-500/10">
      <FlowHandles />
      <div className="flex items-center gap-1.5 text-xs font-semibold">
        <Shield className="h-3.5 w-3.5 shrink-0 text-primary" aria-label="réseau interne Proxmox (sans NIC physique)" />
        <span className="truncate">{b.name}</span>
      </div>
      <div className="mt-0.5 truncate text-[10px] text-muted-foreground">
        {t('topo.iswitch')}
        {b.subnet ? ` · ${b.subnet}` : ''}
      </div>
    </div>
  );
}

function NodeServer({ data }: NodeProps) {
  const { t } = useTranslation();
  const n = (data as { node: NetworkTopology['nodes'][number] }).node;
  return (
    <div className="w-[230px] rounded-xl border bg-card px-3 py-2 shadow-sm">
      {/* TOP-I — chaîne physique verticale : cible HAUTE (« tt ») pour l'arête
          switch→nœud (le switch est au-dessus) ; source BASSE (« sb ») pour les
          arêtes nœud→bond et nœud→pont (zone NIC/chips, rangées inférieures).
          TOP-J — source DROITE (« sr ») pour l'arête nœud→switch interne : la colonne
          interne est à droite du couloir, l'arête part du flanc et n'évite pas la
          boîte bond (centrée) comme une prise basse le ferait. */}
      <Handle type="target" position={Position.Top} id="tt" style={{ opacity: 0, pointerEvents: 'none' }} />
      <Handle type="source" position={Position.Bottom} id="sb" style={{ opacity: 0, pointerEvents: 'none' }} />
      <Handle type="source" position={Position.Right} id="sr" style={{ opacity: 0, pointerEvents: 'none' }} />
      <div className="flex items-center gap-1.5 text-xs font-semibold">
        <Server className="h-3.5 w-3.5 shrink-0" />
        <span className="truncate">{n.node}</span>
        <span className={cn('ml-auto h-1.5 w-1.5 shrink-0 rounded-full', n.online ? 'bg-ok' : 'bg-crit')} />
      </div>
      <div className="mt-0.5 truncate text-[10px] text-muted-foreground">
        {n.ip ?? '—'} · {n.bridges.length} ponts
      </div>
      {/* TOP-F D3 — état UP/DOWN/inconnu de chaque NIC (chips, style BondNode) ;
          inconnu = gris (jamais de faux vert/rouge — « inconnu ≠ DOWN »). */}
      {n.nics.length > 0 && (
        <div className="mt-1 flex flex-wrap gap-1">
          {n.nics.map((nic) => (
            <span
              key={nic.name}
              className="relative flex items-center gap-1 rounded bg-secondary px-1 py-px text-[9px] text-muted-foreground"
              title={`${nic.name} — ${nic.active === true ? t('topo.bond.up') : nic.active === false ? t('topo.bond.down') : t('topo.bond.unknown')}`}
            >
              <span
                className={cn(
                  'h-1 w-1 shrink-0 rounded-full',
                  nic.active === true ? 'bg-ok' : nic.active === false ? 'bg-crit' : 'bg-muted-foreground/50',
                )}
              />
              {nic.name}
              {/* TOP-K — handle source PAR CHIP NIC : l'arête nœud→pont naît sous le chip
                  qui porte le pont (correspondance par nom : port « nic2 » → chip « nic2 »),
                  l'arête nœud→bond sous le chip du premier esclave NIC. Chip en « relative »
                  pour que le handle (absolu) se pose sous LE chip, où qu'il soit (wrap inclus). */}
              <Handle type="source" position={Position.Bottom} id={`nic:${nic.name}`} style={{ opacity: 0, pointerEvents: 'none' }} />
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

function BridgeNode({ data }: NodeProps) {
  const { t } = useTranslation();
  const d = data as { bridge: NodeBridge; color?: string; management?: boolean };
  const b = d.bridge;
  // TOP-F3 (plan 48) — état UP/DOWN/inconnu du pont (même principe que les NICs :
  // « inconnu ≠ DOWN » — pastille grise si le champ PVE est absent).
  const down = b.active === false;
  return (
    <div
      className={cn('w-[165px] rounded-lg border bg-secondary px-2.5 py-1.5', down && 'border-crit/70')}
      title={down ? `${b.name} — ${t('topo.bond.down')}` : undefined}
    >
      <FlowHandles />
      <div className="flex items-center gap-1.5 text-[11px] font-semibold">
        {d.color && <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: d.color }} />}
        <Waypoints className="h-3 w-3 shrink-0 text-primary" />
        <span className="truncate">{b.name}</span>
        {d.management && <Shield className="h-3 w-3 shrink-0 text-primary" aria-label="réseau interne Proxmox (sans NIC physique)" />}
        <span
          className={cn(
            'ml-auto h-1.5 w-1.5 shrink-0 rounded-full',
            b.active === true ? 'bg-ok' : down ? 'bg-crit' : 'bg-muted-foreground/50',
          )}
        />
      </div>
      <div className="mt-0.5 truncate text-[10px] text-muted-foreground">
        {/* TOP-F D4 — pont interne : « Interne Proxmox » (cohérent inventaire) au lieu de « sans IP ». */}
        {[b.ip, b.ip6].filter(Boolean).join(' · ') || b.subnet || (d.management ? t('topo.inv.kind.management') : 'sans IP')}
        {b.ports.length > 0 ? ` · ${b.ports.join(' ')}` : ''}
      </div>
    </div>
  );
}

/**
 * TOP-A — nœud bond (Linux/OVS) : nom + pastille d'état (UP/DOWN/inconnu) + chips
 * des NICs esclaves (état issu de `node.nics` — « inconnu ≠ DOWN » : pastille grise).
 * Déviation G-B documentée : les NICs esclaves ne sont pas des nœuds du graphe
 * (étiquettes d'arête) — elles sont rendues DANS la boîte du bond.
 */
function BondNode({ data }: NodeProps) {
  const { t } = useTranslation();
  const d = data as { node: string; bond: NodeBond; nics: NodeNic[] };
  const bd = d.bond;
  const dot = (active: boolean | null | undefined) =>
    active === true ? 'bg-ok' : active === false ? 'bg-crit' : 'bg-muted-foreground/50';
  // TOP-F3 (plan 48, D3) — bond à moins de 2 esclaves ACTIFS (« inconnu ≠ DOWN ») :
  // marqueur « sans redondance » (affichage seul, pas d'alarme — D6).
  const activeSlaves = bd.slaves.filter((s) => d.nics.find((x) => x.name === s)?.active !== false).length;
  const noRedundancy = bd.slaves.length > 0 && activeSlaves < 2;
  return (
    <div className="w-[150px] rounded-lg border bg-secondary px-2.5 py-1.5">
      <FlowHandles />
      <div className="flex items-center gap-1.5 text-[11px] font-semibold">
        <Cable className="h-3 w-3 shrink-0 text-primary" />
        <span className="truncate">{bd.name}</span>
        {noRedundancy && (
          <span
            className="shrink-0 rounded bg-warn/15 px-1 py-px text-[9px] font-medium text-warn"
            title={t('topo.health.bondNoRedundancy.tip')}
          >
            {t('topo.health.bondNoRedundancy')}
          </span>
        )}
        <span className={cn('ml-auto h-1.5 w-1.5 shrink-0 rounded-full', dot(bd.active))} />
      </div>
      {bd.slaves.length > 0 && (
        <div className="mt-1 flex flex-wrap gap-1">
          {bd.slaves.map((s) => {
            const nic = d.nics.find((x) => x.name === s);
            return (
              <span
                key={s}
                className="flex items-center gap-1 rounded bg-background px-1 py-px text-[9px] text-muted-foreground"
              >
                <span className={cn('h-1 w-1 shrink-0 rounded-full', dot(nic?.active))} />
                {s}
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
}

function SegmentNode({ data }: NodeProps) {
  const { t } = useTranslation();
  const d = data as { vlan: number | null; color?: string; management?: boolean };
  return (
    <div
      className="flex w-24 items-center justify-center gap-1 rounded-md border border-dashed bg-background px-2 py-1 text-[10px] font-medium text-muted-foreground"
      style={d.color ? { borderColor: d.color } : undefined}
    >
      <FlowHandles />
      {d.color && <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ backgroundColor: d.color }} />}
      {d.vlan === null ? t('topo.vlan.native') : `${t('topo.vlan.label')} ${d.vlan}`}
      {d.management && <Shield className="h-3 w-3 shrink-0 text-primary" aria-label="réseau interne Proxmox (sans NIC physique)" />}
    </div>
  );
}

function statusDot(status: TopologyVm['status']): string {
  if (status === 'running') return 'bg-ok';
  if (status === 'stopped') return 'bg-muted-foreground/50';
  return 'bg-warn';
}

function VmNode({ data }: NodeProps) {
  const { t } = useTranslation();
  const v = (data as { vm: TopologyVm }).vm;
  const tone = (data as { impactTone?: 'crit' | 'warn' }).impactTone;
  const bps = (v.netInBps ?? 0) + (v.netOutBps ?? 0);
  return (
    <div
      className={cn(
        'w-[200px] rounded-lg border bg-card px-2.5 py-1.5 shadow-sm',
        tone === 'crit' && 'border-crit ring-2 ring-crit/40',
        tone === 'warn' && 'border-warn ring-2 ring-warn/40',
      )}
    >
      <FlowHandles />
      <div className="flex items-center gap-1.5 text-[11px] font-semibold">
        <Cpu className={cn('h-3 w-3 shrink-0', v.type === 'lxc' ? 'text-cyan-500' : 'text-violet-500')} />
        <span className="truncate">{v.name}</span>
        <span className={cn('ml-auto h-1.5 w-1.5 shrink-0 rounded-full', statusDot(v.status))} />
      </div>
      <div className="mt-0.5 truncate text-[10px] text-muted-foreground">
        {v.vmid} · {t(`topo.status.${v.status}`)}
        {bps > 0 ? ` · ${Math.round(bps / 1e6)} Mo/s` : ''}
      </div>
    </div>
  );
}

const nodeTypes = {
  zone: ZoneNode,
  switch: SwitchNode,
  node: NodeServer,
  bond: BondNode,
  bridge: BridgeNode,
  iswitch: IswitchNode, // TOP-J — switch interne Proxmox
  segment: SegmentNode,
  vm: VmNode,
};

// --- Arête custom : libellé d'interface posé sur SA courbe, collé à la VM -----------

/** Distance (px du graphe) entre le libellé et le haut de la VM. */
const LABEL_ABOVE_VM = 45;

/** Même formule que `getControlWithCurvature` (@xyflow/system) — pour recalculer les
 * points de contrôle d'une bezier identique à celle rendue par `getBezierPath`. */
function controlOffset(distance: number): number {
  return distance >= 0 ? 0.5 * distance : 6.25 * Math.sqrt(-distance);
}

/** Point de la courbe bezier (mêmes points de contrôle que `getBezierPath`) au paramètre t. */
function bezierPointAt(
  sourceX: number,
  sourceY: number,
  targetX: number,
  targetY: number,
  sourcePosition: Position,
  targetPosition: Position,
  t: number,
): { x: number; y: number } {
  const ctrl = (pos: Position, x1: number, y1: number, x2: number, y2: number) => {
    switch (pos) {
      case Position.Left:
        return { x: x1 - controlOffset(x1 - x2), y: y1 };
      case Position.Right:
        return { x: x1 + controlOffset(x2 - x1), y: y1 };
      case Position.Top:
        return { x: x1, y: y1 - controlOffset(y1 - y2) };
      default: // Bottom
        return { x: x1, y: y1 + controlOffset(y2 - y1) };
    }
  };
  const p1 = ctrl(sourcePosition, sourceX, sourceY, targetX, targetY);
  const p2 = ctrl(targetPosition, targetX, targetY, sourceX, sourceY);
  const u = 1 - t;
  return {
    x: u * u * u * sourceX + 3 * u * u * t * p1.x + 3 * u * t * t * p2.x + t * t * t * targetX,
    y: u * u * u * sourceY + 3 * u * u * t * p1.y + 3 * u * t * t * p2.y + t * t * t * targetY,
  };
}

/**
 * Arête segment/pont → VM : le libellé (net0, net1…) est posé SUR sa propre courbe, au
 * point le plus proche de l'ancre « juste au-dessus de la VM » (targetX, targetY − 45).
 * Chaque libellé est donc inambiguement associé à son interface — même quand les
 * courbes se croisent — tout en restant collé à la VM.
 */
function IfaceEdge(props: EdgeProps) {
  const {
    id,
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition = Position.Bottom,
    targetPosition = Position.Top,
    label,
    labelStyle,
    labelShowBg,
    labelBgStyle,
    style,
    markerEnd,
  } = props;
  const [path] = getBezierPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition });
  // t* : point de la courbe le plus proche (distance 2D) de l'ancre au-dessus de la VM.
  const ax = targetX;
  const ay = targetY - LABEL_ABOVE_VM;
  let bestT = 0.5;
  let bestDist = Infinity;
  for (let i = 1; i <= 32; i++) {
    const t = i / 32;
    const pt = bezierPointAt(sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, t);
    const dist = Math.hypot(pt.x - ax, pt.y - ay);
    if (dist < bestDist) {
      bestDist = dist;
      bestT = t;
    }
  }
  const p = bezierPointAt(sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, bestT);
  return (
    <BaseEdge
      id={id}
      path={path}
      label={label}
      labelX={p.x}
      labelY={p.y}
      labelStyle={labelStyle}
      labelShowBg={labelShowBg}
      labelBgStyle={labelBgStyle}
      style={style}
      markerEnd={markerEnd}
    />
  );
}

const edgeTypes = { iface: IfaceEdge };

// --- Composant principal -----------------------------------------------------------

export function TopologyFlow({ topology, failedNodes, filter, impact, selection, onSelect }: Props) {
  // 61 TOP-F4 (plan 61) — export image du schéma (PNG/SVG via html-to-image,
  // fitView avant capture — fidélité styles, dépendance assumée et documentée).
  const exportRef = useRef<HTMLDivElement | null>(null);
  const [exporting, setExporting] = useState(false);
  const exportImage = async (fmt: 'png' | 'svg') => {
    const el = exportRef.current?.querySelector('.react-flow__viewport') as HTMLElement | null;
    if (el == null || exporting) return;
    setExporting(true);
    try {
      rfRef.current?.fitView({ padding: 0.15, maxZoom: 1 });
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(null))));
      const fn = fmt === 'png' ? toPng : toSvg;
      const dataUrl = await fn(el, { backgroundColor: '#0a0a0a', cacheBust: true });
      const a = document.createElement('a');
      a.href = dataUrl;
      a.download = `topologie-reseau-${new Date().toISOString().slice(0, 10)}.${fmt}`;
      a.click();
    } finally {
      setExporting(false);
    }
  };
  const base = useMemo(() => layout(topology), [topology]);
  // Mode contrôlé canonique : l'état détient positions + dimensions mesurées ; le drag
  // passe par onNodesChange (sans lui, React Flow n'applique aucun déplacement).
  const [nodes, setNodes] = useNodesState<Node>(base.nodes);
  const onNodesChange = useCallback(
    (changes: NodeChange<Node>[]) => setNodes((nds) => applyNodeChanges(changes, nds)),
    [setNodes],
  );

  // Re-seed au changement de topologie → layout déterministe + positions remises à zéro.
  // On conserve les dimensions mesurées pour éviter un passage sans arêtes au re-rendu.
  useEffect(() => {
    setNodes((prev) => {
      const byId = new Map(prev.map((n) => [n.id, n]));
      return base.nodes.map((n) => {
        const old = byId.get(n.id);
        return old?.measured ? { ...n, measured: old.measured } : n;
      });
    });
  }, [base, setNodes]);

  const rfRef = useRef<ReactFlowInstance<Node, Edge> | null>(null);

  // fitView fiable : après le 1er paint (nœuds mesurés), on recadre sur la topologie.
  useEffect(() => {
    const id = requestAnimationFrame(() => rfRef.current?.fitView({ padding: 0.15, maxZoom: 1 }));
    return () => cancelAnimationFrame(id);
  }, [topology]);

  // Filtre : VMs visibles + éléments supérieurs actifs (les orphelins sont estompés).
  const visibleVms = useMemo(() => computeVisibleVms(topology, filter), [topology, filter]);
  const filterActive = visibleVms !== undefined;
  const activeUpper = useMemo(
    () => (filterActive ? computeActiveUpper(topology, visibleVms!) : undefined),
    [topology, visibleVms, filterActive],
  );

  // Impact incident : ensembles de vmids impactées / dégradées.
  const impactSets = useMemo(() => {
    if (!impact) return undefined;
    return {
      impacted: new Set(impact.impactedVms.map((v) => v.vmid)),
      degraded: new Set(impact.degradedVms.map((v) => v.vmid)),
    };
  }, [impact]);

  // Simulation PRA : nœuds tombés (et leurs ponts/VMs) estompés, switches orphelins aussi.
  const praDimmed = useMemo(() => {
    if (!failedNodes || failedNodes.size === 0) return undefined;
    const nodeFailed = new Set<string>();
    for (const n of topology.nodes) if (failedNodes.has(n.node)) nodeFailed.add(`nd:${n.node}`);
    const bridgeFailed = new Set<string>();
    const bondFailed = new Set<string>();
    for (const n of topology.nodes) {
      if (!nodeFailed.has(`nd:${n.node}`)) continue;
      for (const b of n.bridges) bridgeFailed.add(`br:${n.node}:${b.name}`);
      // TOP-A — les bonds du nœud tombé sont estompés avec lui.
      for (const bd of n.bonds ?? []) bondFailed.add(`bond:${n.node}:${bd.name}`);
    }
    const vmFailed = new Set<string>();
    for (const v of topology.vms) if (failedNodes.has(v.node)) vmFailed.add(`vm:${v.vmid}`);
    // un switch dont TOUS les nœuds sont tombés est hors service
    const swFailed = new Set<string>();
    for (const s of topology.switches) {
      const connected = topology.nodes.filter((n) =>
        n.bridges.some((b) => b.name === s.bridgeName && (b.subnet === s.subnet || b.subnets?.includes(s.subnet ?? ''))),
      );
      if (connected.length > 0 && connected.every((n) => failedNodes.has(n.node))) swFailed.add(`sw:${s.id}`);
    }
    return new Set([...nodeFailed, ...bridgeFailed, ...bondFailed, ...vmFailed, ...swFailed]);
  }, [topology, failedNodes]);

  // --- Nœuds finaux : visibilité (filtre) + style (impact / PRA / orphelin) --------
  // Sans surcharge, on repasse le même objet (identité préservée) : React Flow garde
  // alors son nœud interne (dimensions + handles) et ne re-mesure pas → arêtes stables.
  const renderNodes = useMemo(() => {
    const out: Node[] = [];
    for (const n of nodes) {
      if (n.type === 'vm') {
        const vmid = Number(n.id.slice(3));
        if (filterActive && !visibleVms!.has(vmid)) continue; // masquée par le filtre
        let tone: 'crit' | 'warn' | undefined;
        if (impactSets?.impacted.has(vmid)) tone = 'crit';
        else if (impactSets?.degraded.has(vmid)) tone = 'warn';
        const dim = praDimmed?.has(n.id);
        if (!tone && !dim) {
          out.push(n);
          continue;
        }
        out.push({ ...n, data: { ...n.data, impactTone: tone }, style: dim ? { opacity: 0.3 } : undefined });
      } else {
        // couche supérieure : orpheline du filtre → estompée ; sinon PRA tombé → estompée
        const orphan = filterActive && !activeUpper!.has(n.id);
        const dim = orphan || praDimmed?.has(n.id);
        if (!dim) {
          out.push(n);
          continue;
        }
        out.push({ ...n, style: { opacity: orphan ? 0.18 : 0.3 } });
      }
    }
    return out;
  }, [nodes, filterActive, visibleVms, activeUpper, impactSets, praDimmed]);

  // --- Arêtes finales : masquage (filtre) + surlignage (impact / PRA / iface) -------
  const renderEdges = useMemo(() => {
    const out: Edge[] = [];
    const selIface = selection?.kind === 'iface' ? selection.id : null; // « vmid:iface »
    for (const e of base.edges) {
      if (filterActive && e.target.startsWith('vm:') && !visibleVms!.has(Number(e.target.slice(3)))) continue;
      let edge = e;
      if (praDimmed && (praDimmed.has(e.source) || praDimmed.has(e.target))) {
        edge = { ...edge, animated: false, style: { ...edge.style, strokeDasharray: '4 4', opacity: 0.3 } };
      }
      if (impactSets && e.target.startsWith('vm:')) {
        const vmid = Number(e.target.slice(3));
        if (impactSets.impacted.has(vmid)) edge = { ...edge, animated: false, style: { ...edge.style, stroke: 'var(--color-crit)', strokeWidth: 2.5 } };
        else if (impactSets.degraded.has(vmid)) edge = { ...edge, style: { ...edge.style, stroke: 'var(--color-warn)' } };
      }
      // interface sélectionnée → surlignage de son arête (VM concernée)
      const d = e.data as { vmid?: number; iface?: string | null } | undefined;
      if (selIface && d?.vmid != null && `${d.vmid}:${d.iface ?? ''}` === selIface) {
        edge = { ...edge, animated: false, style: { ...edge.style, stroke: 'var(--color-primary)', strokeWidth: 3 } };
      }
      out.push(edge);
    }
    return out;
  }, [base.edges, filterActive, visibleVms, impactSets, praDimmed, selection]);

  return (
    <div ref={exportRef} className="relative h-[560px] w-full overflow-hidden rounded-xl border bg-background/50">
      {/* 61 TOP-F4 (plan 61) — boutons export image (PNG/SVG). */}
      <div className="absolute right-2 top-2 z-10 flex gap-1.5">
        <button
          type="button"
          disabled={exporting}
          onClick={() => void exportImage('png')}
          className="rounded-md border bg-card px-2 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
        >
          PNG
        </button>
        <button
          type="button"
          disabled={exporting}
          onClick={() => void exportImage('svg')}
          className="rounded-md border bg-card px-2 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
        >
          SVG
        </button>
      </div>
      <ReactFlow
        nodes={renderNodes}
        onNodesChange={onNodesChange}
        edges={renderEdges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        fitView
        fitViewOptions={{ padding: 0.15, maxZoom: 1 }}
        minZoom={0.3}
        maxZoom={2}
        onInit={(inst) => {
          rfRef.current = inst;
        }}
        onNodeClick={(_e, n) => {
          const d = n.data as {
            kind: TopologySelection['kind'];
            node?: { node: string };
            bridge?: NodeBridge;
            switch?: TopologySwitch;
            vm?: TopologyVm;
            vlan?: number | null;
          } & Record<string, unknown>;
          if (d.kind === 'switch' && d.switch) onSelect?.({ kind: 'switch', id: d.switch.id });
          else if (d.kind === 'node' && d.node) onSelect?.({ kind: 'node', id: d.node.node });
          else if (d.kind === 'bridge' && d.node && d.bridge) onSelect?.({ kind: 'bridge', id: `${d.node.node}:${d.bridge.name}` });
          else if (d.kind === 'bond') {
            // TOP-A — data : { node: string, bond: NodeBond, nics } (même convention
            // que les segments : node = nom en chaîne, cast explicite).
            const bd = d as unknown as { node: string; bond: NodeBond };
            onSelect?.({ kind: 'bond', id: `${bd.node}:${bd.bond.name}` });
          } else if (d.kind === 'segment') {
            const seg = d as unknown as { node: string; bridge: string; vlan: number | null };
            onSelect?.({ kind: 'segment', id: `${seg.node}:${seg.bridge}:${seg.vlan ?? 'natif'}` });
          } else if (d.kind === 'vm' && d.vm) onSelect?.({ kind: 'vm', id: String(d.vm.vmid) });
        }}
        onEdgeClick={(_e, edge) => {
          const d = edge.data as { vmid?: number; iface?: string | null } | undefined;
          if (d?.vmid != null && d.iface) onSelect?.({ kind: 'iface', id: `${d.vmid}:${d.iface}` });
        }}
        onPaneClick={() => onSelect?.(null)}
      >
        <Background variant={BackgroundVariant.Dots} gap={24} size={1.5} />
        <Controls showInteractive={false} />
      </ReactFlow>
    </div>
  );
}
