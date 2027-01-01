/**
 * Topologie réseau auto-découverte (phase 1B).
 *
 * La couche Proxmox est 100 % remontée depuis l'API PVE :
 *  - NICs/ponts par nœud : GET /nodes/{n}/network (NICs physiques = type "eth",
 *    appartenance NIC→pont dans `bridge_ports`, IP dans `cidr`/`address`)
 *  - VM→pont : `bridge=` des interfaces netN / mpN de la config VM (LXC : type=veth)
 * La couche switches physiques n'est pas visible par l'API → **inférée** :
 * même nom de pont + même sous-réseau = même switch.
 */

/** NIC physique d'un nœud (type "eth" dans l'API PVE). */
export interface NodeNic {
  name: string;
  ip: string | null;
  /** Adresse IPv6 brute PVE (cidr6/address6), additive pour v2. */
  ip6?: string | null;
  subnet: string | null;
  /** Tous les sous-réseaux canonicalisés, notamment dual-stack (v2 uniquement). */
  subnets?: string[];
  comment: string | null;
  /** Noms alternatifs du device noyau (champ `altnames` PVE, ex. `enx9c6b00dd220c` pour `nic0`) — c'est le nom que Telegraf rapporte. */
  altnames?: string[];
  /** UP/DOWN côté PVE (champ `active`) — null/absent si inconnu. */
  active?: boolean | null;
}

/** Pont Linux d'un nœud (vmbr*, ou pont sans IP ex. « nfs »). */
export interface NodeBridge {
  name: string;
  ip: string | null;
  /** Adresse IPv6 brute PVE (cidr6/address6), additive pour v2. */
  ip6?: string | null;
  subnet: string | null;
  /** Tous les sous-réseaux canonicalisés, notamment dual-stack (v2 uniquement). */
  subnets?: string[];
  gateway: string | null;
  /** NICs physiques attachées (champ `bridge_ports` de l'API PVE). */
  ports: string[];
  comment: string | null;
  /** Noms alternatifs du device noyau (rare pour un pont — sinon le noyau s'appelle `name`). */
  altnames?: string[];
  /** UP/DOWN côté PVE (champ `active`) — null/absent si inconnu. */
  active?: boolean | null;
}

/** Bond Linux d'un nœud (type « bond » dans l'API PVE). */
export interface NodeBond {
  name: string;
  /** NICs esclaves du bond (champ `bond_slaves`, liste espace-séparée → tableau). */
  slaves: string[];
  /** UP/DOWN côté PVE (champ `active`) — null/absent si inconnu. */
  active?: boolean | null;
}

/** Interface réseau d'une VM/CT → pont (parsing de la config). */
export interface ParsedVmNet {
  /** net0 / mp0… */
  iface: string;
  /** valeur de bridge= */
  bridge: string;
  /** IP si déclarée dans la config (LXC) — null sinon ou si « manual »/« dhcp » */
  ip: string | null;
  mac: string | null;
  /** ID VLAN (paramètre `tag=` de la config) — null = VLAN natif (non tagué). */
  tag: number | null;
  /** LXC : mode d'attribution IP sans valeur connue (ip=manual / ip=dhcp) — PVE ne voit pas l'IP réelle. */
  ipMode?: 'manual' | 'dhcp';
}

/**
 * Interface réseau vue côté invité/hôte — IP+MAC par interface :
 * - QEMU : guest agent (GET /nodes/{n}/qemu/{vmid}/agent/network-get-interfaces) ;
 * - LXC : PVE ≥ 9 lit le netns côté hôte (GET /nodes/{n}/lxc/{vmid}/interfaces — fonctionne avec ip=manual).
 */
export interface VmAgentNetIf {
  /** nom côté invité (enp6s18, eth0, vmbr0…) */
  name: string;
  /** adresse MAC — clé de jointure avec la config PVE (netN) */
  mac: string | null;
  /** adresses « ip/prefix » (v4 + v6) ; loopback et link-local exclus */
  ips: string[];
}

/**
 * Jointure interfaces guest agent ↔ config PVE par MAC (insensible à la casse).
 * Renvoie iface (net0…) → liste d'IPs. Les interfaces agent absentes de la config
 * (docker0, veth…) sont ignorées — elles sont internes au guest.
 */
export function matchAgentNetsByMac(
  nets: ParsedVmNet[],
  agentNets: VmAgentNetIf[],
): Map<string, string[]> {
  const byMac = new Map<string, string[]>();
  for (const a of agentNets) {
    if (!a.mac) continue;
    const k = a.mac.toLowerCase();
    const arr = byMac.get(k) ?? [];
    arr.push(...a.ips);
    byMac.set(k, arr);
  }
  const out = new Map<string, string[]>();
  for (const n of nets) {
    if (!n.mac) continue;
    const ips = byMac.get(n.mac.toLowerCase());
    if (ips && ips.length > 0) out.set(n.iface, [...new Set(ips)]);
  }
  return out;
}

/**
 * Segment réseau = (pont, VLAN) : la jonction logique entre une VM et le réseau.
 * Deux VMs sur le même pont ET le même VLAN sont dans le même segment L2.
 */
export interface NetworkSegment {
  /** nom du pont (ex. vmbr0) */
  bridge: string;
  /** ID VLAN — null = VLAN natif (non tagué) */
  vlan: number | null;
}

/** Clé stable d'un segment : « vmbr0\u000010 » ou « vmbr0\u0000 » pour le natif. */
export function segmentKey(bridge: string, vlan: number | null): string {
  return `${bridge}\u0000${vlan ?? ''}`;
}

/** Nature d'un réseau vu par l'hyperviseur. */
export type NetworkKind = 'management' | 'external';

function ipToNum(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let num = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p) || Number(p) > 255) return null;
    num = (num << 8) | Number(p);
  }
  return num >>> 0;
}

/**
 * L'IP appartient-elle au sous-réseau (CIDR) ? Fonction pure testée.
 * Retourne false sur toute entrée malformée (IP ou CIDR invalide).
 */
export function ipInSubnet(ip: string, subnet: string): boolean {
  const m = subnet.match(/^(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\/(\d{1,2})$/);
  if (!m) return false;
  const prefix = Number(m[2]);
  const ipNum = ipToNum(ip);
  const netNum = ipToNum(m[1]);
  if (ipNum === null || netNum === null || prefix > 32) return false;
  if (prefix === 0) return true;
  const mask = (~0 << (32 - prefix)) >>> 0;
  return (ipNum & mask) === (netNum & mask);
}

/**
 * Segments « réseau interne Proxmox » : les (pont, VLAN natif) SANS port physique —
 * un pont non branché sur aucune NIC (ex. le bridge « nfs ») est un réseau interne,
 * invisible depuis le monde extérieur. Un pont branché sur une NIC physique est le
 * réseau externe/production (y compris le pont de gestion, qui est sur le câble).
 * L'API PVE n'a pas de flag interne/externe : on l'infère ici depuis l'absence de ports.
 */
export function internalNetworkSegments(topo: NetworkTopology): Set<string> {
  const keys = new Set<string>();
  for (const node of topo.nodes) {
    for (const b of node.bridges) {
      if (b.ports.length === 0) keys.add(segmentKey(b.name, null));
    }
  }
  return keys;
}

/** Switch physique inféré (ou déclaré dans network.json). */
export interface TopologySwitch {
  id: string;
  name: string;
  /** true = déduit de l'API, false = déclaré manuellement */
  inferred: boolean;
  subnet: string | null;
  bridgeName: string | null;
}

/** Nœud Proxmox dans la topologie. */
export interface TopologyNode {
  node: string;
  online: boolean;
  ip: string | null;
  nics: NodeNic[];
  bridges: NodeBridge[];
  /**
   * Bonds Linux/OVS du nœud (TOP-A, plan 33 vague 4 — spec 09 §A) : collectés par
   * `parseNodeNetwork` (champ `active` normalisé UP/DOWN). REQUIS — la sémantique
   * d'impact « bond » ne s'active que si des bonds sont présents (additive : les
   * fixtures sans bonds conservent le comportement actuel). Les consommateurs
   * web lisent défensivement (`?? []`) pour tolérer un serveur plus ancien.
   */
  bonds: NodeBond[];
}

/** VM/CT dans la topologie. */
export interface TopologyVm {
  vmid: number;
  name: string;
  type: 'qemu' | 'lxc';
  /** même union que PveVmResource.status (pas de mapping) */
  status: 'running' | 'stopped' | 'paused' | 'unknown';
  node: string;
  nets: ParsedVmNet[];
  /** trafic agrégé (cluster/resources — pas de détail par interface en PVE 9) */
  netInBps: number | null;
  netOutBps: number | null;
  /**
   * IPs live par interface (guest agent QEMU / netns LXC, jointure par MAC) — iface → « ip/prefix »[].
   * Absente si la VM n'est pas un QEMU en marche ; `nets[].ip` est complété avec l'IP primaire.
   */
  agentIps?: Record<string, string[]>;
  /** Erreur de lecture de la configuration/agent : les interfaces peuvent être incomplètes. */
  configError?: string;
}

/** IP primaire d'une interface guest agent : IPv4 si présente, sinon la première (v6). */
export function primaryAgentIp(ips: string[]): string | undefined {
  return ips.find((s) => !s.includes(':')) ?? ips[0];
}

/** Topologie complète d'un endpoint. */
export interface NetworkTopology {
  endpointId: string;
  switches: TopologySwitch[];
  nodes: TopologyNode[];
  vms: TopologyVm[];
  /** VLANs utilisés (tags distincts des interfaces VM), triés croissant. Vide = pas de VLAN. */
  vlans: number[];
}

/**
 * Sous-réseau d'une adresse CIDR IPv4 : « 192.168.1.80/24 » → « 192.168.1.0/24 ».
 * Renvoie null si le format n'est pas reconnu (pas de crash sur les valeurs exotiques).
 */
export function subnetOf(cidr: string | null | undefined): string | null {
  if (!cidr) return null;
  const m = cidr.trim().match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/);
  if (!m) return null;
  const octets = m.slice(1, 5).map(Number);
  const prefix = Number(m[5]);
  if (octets.some((o) => o > 255) || prefix > 32) return null;
  const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
  const ipNum = ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
  const net = (ipNum & mask) >>> 0;
  return `${(net >>> 24) & 255}.${(net >>> 16) & 255}.${(net >>> 8) & 255}.${net & 255}/${prefix}`;
}

/**
 * Parsing des interfaces réseau d'une config VM (fonction pure, testée).
 *  - qemu : clés `netN` — « virtio=BC:24:…,bridge=vmbr0,tag=100,firewall=1 » (MAC = 1er token)
 *  - lxc  : clés `netN` (PVE ≥ 8.1) ou `mpN` (ancien) — « name=eth0,bridge=vmbr0,hwaddr=…,ip=…/24,type=veth »
 * Le VLAN est lu dans `tag=` (qemu et lxc) ; absent/non numérique → tag null (VLAN natif).
 * Seules les interfaces branchées sur un pont sont retenues (bridge absent ou « none » → ignorée).
 */
export function parseVmNets(type: 'qemu' | 'lxc', config: Record<string, unknown>): ParsedVmNet[] {
  const nets: ParsedVmNet[] = [];
  const ifaceRe = type === 'qemu' ? /^net\d+$/ : /^(?:mp|net)\d+$/;
  for (const [key, value] of Object.entries(config)) {
    if (!ifaceRe.test(key) || typeof value !== 'string') continue;
    const params = new Map<string, string>();
    for (const part of value.split(',')) {
      const eq = part.indexOf('=');
      if (eq > 0) params.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
    }
    const bridge = params.get('bridge');
    if (!bridge || bridge === 'none') continue;
    let mac: string | null = null;
    let ip: string | null = null;
    let ipMode: 'manual' | 'dhcp' | undefined;
    if (type === 'qemu') {
      // 1er token sans clé : « virtio=BC:24:11:42:F0:77 »
      const first = value.split(',')[0];
      const eq = first.indexOf('=');
      if (eq > 0) mac = first.slice(eq + 1).trim() || null;
    } else {
      mac = params.get('hwaddr') ?? null;
      const rawIp = params.get('ip');
      // « manual » / « dhcp » → pas d'IP statique connue (PVE ne voit pas l'IP réelle) ; absent → null
      if (rawIp === 'manual' || rawIp === 'dhcp') {
        ip = null;
        ipMode = rawIp;
      } else {
        ip = rawIp ?? null;
      }
    }
    // tag=NNN (VLAN) — qemu et lxc ; valeur non numérique ignorée (tag null)
    const rawTag = params.get('tag');
    const tag = rawTag && /^\d+$/.test(rawTag) ? Number(rawTag) : null;
    nets.push({ iface: key, bridge, ip, mac, tag, ...(ipMode ? { ipMode } : {}) });
  }
  return nets.sort((a, b) => a.iface.localeCompare(b.iface, undefined, { numeric: true }));
}

/**
 * Construction de la topologie (fonction pure, testée).
 * Inférence des switches : les ponts de tous les nœuds sont groupés par
 * (nom de pont, sous-réseau) — un groupe = un switch physique.
 * Les ponts sans IP (ex. « nfs ») sont groupés par nom seul.
 *
 * TOP-F D1 (2026-12-25) : un réseau qui ne repose sur AUCUNE carte réseau
 * (nulle part) est un réseau **interne** (règle utilisateur : « quand un réseau
 * ne repose pas sur une carte réseau, c'est un réseau interne ») — il ne devient
 * PAS switch inféré : de tels groupes sont exclus de `switches` (le pont reste
 * visible via la zone localnetwork + bouclier + `internalNetworkSegments`).
 * Cas mixte : pont sans NIC sur un nœud mais NIC ailleurs sur le même groupe
 * (nom, sous-réseau) → switch conservé.
 */
export function buildTopology(input: {
  endpointId: string;
  nodes: TopologyNode[];
  vms: TopologyVm[];
}): NetworkTopology {
  const groups = new Map<string, { bridgeName: string; subnet: string | null; hasNic: boolean }>();
  for (const node of input.nodes) {
    for (const b of node.bridges) {
      const key = `${b.name}\u0000${b.subnet ?? ''}`;
      const g = groups.get(key);
      if (!g) groups.set(key, { bridgeName: b.name, subnet: b.subnet, hasNic: b.ports.length > 0 });
      else if (b.ports.length > 0) g.hasNic = true;
    }
  }
  const switches: TopologySwitch[] = [...groups.values()]
    .filter((g) => g.hasNic)
    .map((g) => ({
      id: `sw-${g.bridgeName}${g.subnet ? `-${g.subnet.replace(/[/.]/g, '-')}` : ''}`,
      name: g.subnet ? `${g.bridgeName} · ${g.subnet}` : g.bridgeName,
      inferred: true,
      subnet: g.subnet,
      bridgeName: g.bridgeName,
    }));

  // VLANs découverts depuis l'usage (l'API PVE ne liste pas les VLANs d'un pont).
  const vlanSet = new Set<number>();
  for (const v of input.vms) for (const n of v.nets) if (n.tag !== null) vlanSet.add(n.tag);
  const vlans = [...vlanSet].sort((a, b) => a - b);

  return { endpointId: input.endpointId, switches, nodes: input.nodes, vms: input.vms, vlans };
}

// --- Analyse d'impact incident (fonction pure, testée) ----------------------------

/** Point de défaillance réseau simulé (analyse « que se passe-t-il si… »). */
export type NetworkFailure =
  | { kind: 'switch'; id: string }
  | { kind: 'nic'; node: string; nic: string }
  | { kind: 'bridge'; node: string; bridge: string }
  /** TOP-A (plan 33 vague 4 — spec 09 §A) : panne d'un bond Linux/OVS. */
  | { kind: 'bond'; node: string; bond: string }
  | { kind: 'vlan'; vlan: number }
  | { kind: 'node'; node: string };

/** Résultat de l'analyse d'impact d'une défaillance réseau. */
export interface ImpactResult {
  /** VMs dont TOUTES les interfaces tombent (hors service). */
  impactedVms: TopologyVm[];
  /** VMs qui perdent une interface mais en conservent au moins une (dégradées). */
  degradedVms: TopologyVm[];
  /**
   * TOP-D (plan 33 vague 3) — détail PAR VM des interfaces coupées (add-only,
   * parallèle de `impactedVms` / `degradedVms` dans le même ordre) : sert à
   * l'export CSV de l'analyse d'impact. `lostIfaces` = interfaces au statut
   * « down » (vides pour une dégradation de bond sans interface perdue).
   */
  impactedDetails: ImpactVmDetail[];
  degradedDetails: ImpactVmDetail[];
  /** Ponts effectivement touchés (au moins une de leurs VMs impactée/dégradée). */
  affectedBridges: { node: string; bridge: string }[];
  /** Switches inférés touchés. */
  affectedSwitchIds: string[];
  /** ok = rien, warn = dégradé seulement (ou VMs arrêtées), crit = au moins une VM en marche impactée. */
  severity: 'ok' | 'warn' | 'crit';
}

/** Détail d'impact d'une VM (TOP-D) : quelles interfaces elle perd. */
export interface ImpactVmDetail {
  vm: TopologyVm;
  /** Noms des interfaces coupées par la défaillance (ex. `net0`) — vides si dégradation de bond seule. */
  lostIfaces: string[];
}

/**
 * Un esclave de bond compte-t-il comme ACTIF ? Principe « inconnu ≠ DOWN » :
 * NIC absente de `node.nics` ou `active` null/absent → compte actif (PVE omet
 * souvent le champ) ; seul `active === false` (DOWN constaté) décompte.
 * TOP-A (spec 09 §A) — sémantique de redondance LACP.
 */
function slaveCountsActive(node: TopologyNode | undefined, slave: string): boolean {
  const nic = (node?.nics ?? []).find((x) => x.name === slave);
  return nic === undefined || nic.active !== false;
}

/**
 * Analyse d'impact d'une défaillance réseau (fonction pure, testée).
 *
 * Sémantique par interface VM :
 *  - « down »     : l'interface est coupée (pont/switch/nœud tombé, VLAN perdu, NIC unique perdue)
 *  - « dégradé »  : le pont a perdu un port mais en garde d'autres (bond/LACP, NIC redondante) →
 *                   la redondance est rompue mais la connectivité tient
 * Une VM est **impactée** si toutes ses interfaces sont « down », **dégradée** sinon
 * (elle perd au moins une interface mais en conserve une opérationnelle).
 *
 * TOP-A (spec 09 §A) — bonds : si un port de pont est un BOND, la panne d'une NIC
 * esclave est jugée sur les esclaves ACTIFS RESTANTS du bond (> 0 → dégradé, LACP
 * tient ; 0 → le bond meurt → coupé sauf autre port redondant) ; la panne du BOND
 * lui-même coupe les ponts qui s'appuient dessus (sauf port redondant). NICs
 * branchées DIRECTEMENT sur le pont → heuristique actuelle inchangée
 * (`ports.length > 1`). Bond inconnu (port absent de `node.bonds` — vieille
 * donnée) → repli conservateur sur l'heuristique actuelle.
 */
export function impactAnalysis(topo: NetworkTopology, failure: NetworkFailure): ImpactResult {
  // 1. Résoudre la défaillance en ponts affectés (par nœud) : « down » ou « dégradé ».
  const affected = new Map<string, 'down' | 'degraded'>();
  if (failure.kind === 'bridge') {
    affected.set(bk(failure.node, failure.bridge), 'down');
  } else if (failure.kind === 'nic') {
    const node = topo.nodes.find((n) => n.node === failure.node);
    const bonds = node?.bonds ?? [];
    for (const b of node?.bridges ?? []) {
      // TOP-A : le port est-il un BOND dont la NIC panne est esclave ? La NIC
      // n'est PAS dans `b.ports` (le port = le nom du bond) — la vérification
      // vient donc AVANT le filtre port direct. La redondance se juge sur les
      // esclaves actifs restants (LACP), pas sur le nombre de ports du pont.
      const bond = bonds.find((x) => b.ports.includes(x.name) && x.slaves.includes(failure.nic));
      if (bond) {
        const remaining = bond.slaves.filter((s) => s !== failure.nic && slaveCountsActive(node, s));
        if (remaining.length > 0) {
          // Le bond tient (redondance rompue) → le pont dégrade, ne coupe pas.
          affected.set(bk(failure.node, b.name), 'degraded');
        } else {
          // Bond mort → le pont perd ce port (coupé s'il n'en a pas d'autre).
          const otherPorts = b.ports.filter((p) => p !== bond.name);
          affected.set(bk(failure.node, b.name), otherPorts.length > 0 ? 'degraded' : 'down');
        }
        continue;
      }
      // NIC directe (ou bond inconnu) : heuristique actuelle — pont multi-ports
      // dégrade au lieu de couper.
      if (!b.ports.includes(failure.nic)) continue;
      affected.set(bk(failure.node, b.name), b.ports.length > 1 ? 'degraded' : 'down');
    }
  } else if (failure.kind === 'bond') {
    // TOP-A : panne du BOND lui-même — les ponts qui s'appuient dessus perdent
    // ce port (coupé s'il n'en a pas d'autre, dégradé sinon — port redondant).
    const node = topo.nodes.find((n) => n.node === failure.node);
    for (const b of node?.bridges ?? []) {
      if (!b.ports.includes(failure.bond)) continue;
      const otherPorts = b.ports.filter((p) => p !== failure.bond);
      affected.set(bk(failure.node, b.name), otherPorts.length > 0 ? 'degraded' : 'down');
    }
  } else if (failure.kind === 'switch') {
    const sw = topo.switches.find((s) => s.id === failure.id);
    if (!sw) return emptyImpact();
    for (const n of topo.nodes) {
      for (const b of n.bridges) {
        if (b.name === sw.bridgeName && b.subnet === sw.subnet) affected.set(bk(n.node, b.name), 'down');
      }
    }
  }
  // « node » et « vlan » agissent directement sur les VMs (pas via les ponts).

  // 2. Évaluer l'impact sur chaque interface de chaque VM.
  const impactedVms: TopologyVm[] = [];
  const degradedVms: TopologyVm[] = [];
  const impactedDetails: ImpactVmDetail[] = [];
  const degradedDetails: ImpactVmDetail[] = [];
  const touchedBridges = new Set<string>();
  for (const v of topo.vms) {
    if (v.nets.length === 0) continue; // pas d'iface branchée → pas d'impact réseau
    let downNets = 0;
    let degradedNets = 0;
    const lostIfaces: string[] = []; // TOP-D — interfaces « down » (export CSV)
    for (const net of v.nets) {
      let status: 'down' | 'degraded' | null = null;
      if (failure.kind === 'node') {
        if (v.node === failure.node) status = 'down';
      } else if (failure.kind === 'vlan') {
        if (net.tag === failure.vlan) status = 'down';
      } else {
        const s = affected.get(bk(v.node, net.bridge));
        if (s) {
          status = s;
          touchedBridges.add(bk(v.node, net.bridge));
        }
      }
      if (status === 'down') {
        downNets++;
        lostIfaces.push(net.iface);
        touchedBridges.add(bk(v.node, net.bridge));
      } else if (status === 'degraded') {
        degradedNets++;
        touchedBridges.add(bk(v.node, net.bridge));
      }
    }
    if (downNets > 0 && downNets >= v.nets.length) {
      impactedVms.push(v);
      impactedDetails.push({ vm: v, lostIfaces });
    } else if (downNets > 0 || degradedNets > 0) {
      degradedVms.push(v);
      degradedDetails.push({ vm: v, lostIfaces });
    }
  }

  // 3. Ponts et switches touchés (dérivés des ponts réellement porteurs de VMs impactées).
  const bridgeSubnet = new Map<string, string | null>();
  for (const n of topo.nodes) for (const b of n.bridges) bridgeSubnet.set(bk(n.node, b.name), b.subnet);
  const swIdByGroup = new Map<string, string>();
  for (const s of topo.switches) swIdByGroup.set(`${s.bridgeName}\u0000${s.subnet ?? ''}`, s.id);

  const affectedBridges: { node: string; bridge: string }[] = [];
  const switchIds = new Set<string>();
  for (const key of touchedBridges) {
    const [node, bridge] = key.split('\u0000');
    affectedBridges.push({ node, bridge });
    const subnet = bridgeSubnet.get(key);
    const swId = swIdByGroup.get(`${bridge}\u0000${subnet ?? ''}`);
    if (swId) switchIds.add(swId);
  }

  const severity: ImpactResult['severity'] =
    impactedVms.some((v) => v.status === 'running') ? 'crit' : impactedVms.length > 0 || degradedVms.length > 0 ? 'warn' : 'ok';

  return { impactedVms, degradedVms, impactedDetails, degradedDetails, affectedBridges, affectedSwitchIds: [...switchIds], severity };
}

function bk(node: string, bridge: string): string {
  return `${node}\u0000${bridge}`;
}

function emptyImpact(): ImpactResult {
  return { impactedVms: [], degradedVms: [], impactedDetails: [], degradedDetails: [], affectedBridges: [], affectedSwitchIds: [], severity: 'ok' };
}

// --- Classement SPOF réseau (TOP-D, plan 33 vague 3 — spec 09 §D) ----------------------

/**
 * Éntrée du classement SPOF : le « rayon de souffle » d'un élément — combien
 * de VMs EN MARCHE il emporte s'il tombe. `failure` est repris tel quel pour
 * rejouer `impactAnalysis` (deep-link incident de la page topologie).
 */
export interface SpofEntry {
  /** Défaillance simulée (switch / nœud / pont / NIC / VLAN). */
  failure: NetworkFailure;
  kind: NetworkFailure['kind'];
  /** Libellé lisible (noms bruts — pas d'i18n côté shared). */
  label: string;
  /** VMs EN MARCHE perdues (toutes leurs interfaces coupées) — rayon de souffle. */
  runningImpacted: number;
  /** VMs EN MARCHE dégradées (perdent ≥ 1 interface mais en conservent). */
  runningDegraded: number;
  /** VMs impactées (tous états confondus). */
  impacted: number;
  /** VMs dégradées (tous états confondus). */
  degraded: number;
}

/**
 * Classement des points de défaillance uniques (SPOF) d'une topologie — TOP-D.
 * Itère `impactAnalysis` sur TOUS les éléments (switches, nœuds, ponts, NICs,
 * VLANs et — TOP-A — **bonds** : un bond est un point de défaillance de premier
 * classe ; radius nul pour un bond inutilisé, donnée honnête) et retourne le
 * rayon de souffle TRIÉ DÉCROISSANT : VMs en marche perdues d'abord, puis
 * dégradées en marche, puis totaux, puis libellé (déterminisme).
 *
 * Tous les éléments sont retournés (y compris à rayon nul — donnée honnête) ;
 * l'UI filtre `runningImpacted > 0` et affiche un top N. Coût : un
 * `impactAnalysis` par élément — mémoïser côté appelant (la topologie est
 * stable entre deux Rafraîchir).
 */
export function networkSpofRanking(topo: NetworkTopology): SpofEntry[] {
  const entries: SpofEntry[] = [];
  const push = (failure: NetworkFailure, label: string): void => {
    const r = impactAnalysis(topo, failure);
    entries.push({
      failure,
      kind: failure.kind,
      label,
      runningImpacted: r.impactedVms.filter((v) => v.status === 'running').length,
      runningDegraded: r.degradedVms.filter((v) => v.status === 'running').length,
      impacted: r.impactedVms.length,
      degraded: r.degradedVms.length,
    });
  };
  for (const s of topo.switches) push({ kind: 'switch', id: s.id }, s.name);
  for (const n of topo.nodes) {
    push({ kind: 'node', node: n.node }, n.node);
    for (const b of n.bridges) push({ kind: 'bridge', node: n.node, bridge: b.name }, `${n.node} · ${b.name}`);
    for (const x of n.nics) push({ kind: 'nic', node: n.node, nic: x.name }, `${n.node} · ${x.name}`);
    // TOP-A : bonds (radius nul si le bond n'est port d'aucun pont — honnête).
    for (const x of n.bonds ?? []) push({ kind: 'bond', node: n.node, bond: x.name }, `${n.node} · ${x.name}`);
  }
  for (const v of topo.vlans) push({ kind: 'vlan', vlan: v }, `VLAN ${v}`);
  entries.sort(
    (a, b) =>
      b.runningImpacted - a.runningImpacted ||
      b.runningDegraded - a.runningDegraded ||
      b.impacted - a.impacted ||
      b.degraded - a.degraded ||
      a.label.localeCompare(b.label),
  );
  return entries;
}

// --- Encodage de défaillance réseau (WIF-E3, plan 45) ---------------------------

/**
 * Clé d'encodage d'une défaillance réseau — MÊME format que le sélecteur
 * d'incident de /topology et ses deep-links (`?incident=`) : `sw:<id>`,
 * `vlan:<n>`, `br:<nœud>:<pont>`, `nic:<nœud>:<nic>`, `bond:<nœud>:<bond>`,
 * `nd:<nœud>`. Sert de contrat d'interopérabilité whatif ↔ topologie (D3) :
 * le même clic ouvre le même élément des deux côtés.
 */
export function networkFailureKey(f: NetworkFailure): string {
  switch (f.kind) {
    case 'switch':
      return `sw:${f.id}`;
    case 'vlan':
      return `vlan:${f.vlan}`;
    case 'bridge':
      return `br:${f.node}:${f.bridge}`;
    case 'nic':
      return `nic:${f.node}:${f.nic}`;
    case 'bond':
      return `bond:${f.node}:${f.bond}`;
    case 'node':
      return `nd:${f.node}`;
  }
}

/**
 * Décode une clé `networkFailureKey` — null si forme inconnue (appelant →
 * erreur 400 côté routes / repli côté UI). Le nœud est le premier segment ;
 * le nom de l'élément peut contenir `:` et est reconstruit avec les segments suivants.
 */
export function parseNetworkFailureKey(raw: string): NetworkFailure | null {
  const parts = raw.split(':');
  const [head, ...rest] = parts;
  if (head === 'sw' && rest.length > 0 && rest.join(':') !== '') return { kind: 'switch', id: rest.join(':') };
  if (head === 'vlan' && rest.length === 1 && rest[0] !== '' && Number.isFinite(Number(rest[0]))) {
    return { kind: 'vlan', vlan: Number(rest[0]) };
  }
  if (head === 'nd' && rest.length > 0 && rest.join(':') !== '') return { kind: 'node', node: rest.join(':') };
  if ((head === 'br' || head === 'nic' || head === 'bond') && rest.length >= 2 && rest[0] !== '' && rest.slice(1).join(':') !== '') {
    const node = rest[0];
    const name = rest.slice(1).join(':');
    if (head === 'br') return { kind: 'bridge', node, bridge: name };
    if (head === 'nic') return { kind: 'nic', node, nic: name };
    return { kind: 'bond', node, bond: name };
  }
  return null;
}

// --- TOP-F2 / TOP-F3 (spec 09 §F2/§F3, plan 48) -----------------------------------

/**
 * TOP-F2 — écart de symétrie de migration à chaud : le pont d'un segment utilisé
 * par des VMs d'un nœud est ABSENT d'au moins un autre nœud à VMs du même
 * endpoint. Présence du pont SEULE (D1) : l'« autorisation VLAN » du pont (PVE)
 * n'est pas collectée — limite documentée. Un net VM référençant un BOND compte
 * présent si le nœud porte le bond (`bonds[]`) OU le pont (`bridges[]`).
 */
export interface MigrationGap {
  /** nom du pont du segment (ex. vmbr0) */
  bridge: string;
  /** VLAN tagué du segment — null = natif */
  vlan: number | null;
  /** nœud d'origine hébergeant les VMs utilisant ce segment */
  fromNode: string;
  /** autres nœuds à VMs (même endpoint) où le pont est absent (triés) */
  missingOnNodes: string[];
  /** VMs utilisant ce segment sur `fromNode` (dédoublonnées par vmid) */
  vms: { vmid: number; name: string }[];
}

/**
 * Symétrie inter-nœuds (TOP-F2) : pour chaque segment (pont+VLAN) utilisé par des
 * VMs, liste les nœuds cibles d'une migration à chaud où le pont N'EXISTE PAS.
 * Endpoint mono-nœud → aucune cible → liste vide. Tri déterministe.
 */
export function migrationNetworkGaps(topo: NetworkTopology): MigrationGap[] {
  const vmNodes = [...new Set(topo.vms.map((v) => v.node))].sort();
  if (vmNodes.length < 2) return [];
  const holds = (nodeName: string, bridge: string): boolean => {
    const n = topo.nodes.find((x) => x.node === nodeName);
    if (!n) return false;
    return (n.bridges ?? []).some((b) => b.name === bridge) || (n.bonds ?? []).some((b) => b.name === bridge);
  };
  // Segments (origine + pont + VLAN) → VMs utilisatrices (dédoublonnées).
  const segs = new Map<string, { bridge: string; vlan: number | null; fromNode: string; vms: { vmid: number; name: string }[]; vmIds: Set<number> }>();
  for (const v of topo.vms) {
    for (const net of v.nets) {
      const key = `${v.node}\u0000${segmentKey(net.bridge, net.tag)}`;
      let s = segs.get(key);
      if (!s) {
        s = { bridge: net.bridge, vlan: net.tag, fromNode: v.node, vms: [], vmIds: new Set() };
        segs.set(key, s);
      }
      if (!s.vmIds.has(v.vmid)) {
        s.vmIds.add(v.vmid);
        s.vms.push({ vmid: v.vmid, name: v.name });
      }
    }
  }
  const gaps: MigrationGap[] = [];
  for (const s of segs.values()) {
    const missingOnNodes = vmNodes.filter((n) => n !== s.fromNode && !holds(n, s.bridge));
    if (missingOnNodes.length > 0) {
      gaps.push({ bridge: s.bridge, vlan: s.vlan, fromNode: s.fromNode, missingOnNodes, vms: s.vms });
    }
  }
  gaps.sort(
    (a, b) =>
      a.bridge.localeCompare(b.bridge) ||
      (a.vlan ?? -1) - (b.vlan ?? -1) ||
      a.fromNode.localeCompare(b.fromNode) ||
      a.missingOnNodes.join(',').localeCompare(b.missingOnNodes.join(',')),
  );
  return gaps;
}

/** Signaux santé/redondance (TOP-F3) — AFFICHAGE SEUL (D3/D6 : pas d'escalade de sévérité, pas d'alarme NSCA). */
export interface RedundancyGaps {
  /** bonds à moins de 2 esclaves ACTIFS (« inconnu ≠ DOWN » — sémantique `slaveCountsActive`) */
  bondsWithoutRedundancy: { node: string; bond: string; activeSlaves: number }[];
  /** VMs à une seule interface réseau (pas de redondance réseau) */
  singleNicVms: { vmid: number; name: string; node: string }[];
  /** NICs/ponts/bonds confirmés DOWN (`active === false` ; null/absent = inconnu, JAMAIS DOWN) */
  downElements: { kind: 'nic' | 'bridge' | 'bond'; node: string; name: string }[];
}

/**
 * Santé & redondance (TOP-F3) : bonds sans redondance (< 2 esclaves actifs),
 * VMs mono-NIC, éléments confirmés DOWN. « Inconnu ≠ DOWN » partout (le champ
 * `active` PVE est souvent omis). Tri déterministe.
 */
export function networkRedundancyGaps(topo: NetworkTopology): RedundancyGaps {
  const bondsWithoutRedundancy: RedundancyGaps['bondsWithoutRedundancy'] = [];
  const downElements: RedundancyGaps['downElements'] = [];
  for (const n of topo.nodes) {
    for (const b of n.bonds ?? []) {
      const activeSlaves = b.slaves.filter((s) => slaveCountsActive(n, s)).length;
      if (activeSlaves < 2) bondsWithoutRedundancy.push({ node: n.node, bond: b.name, activeSlaves });
      if (b.active === false) downElements.push({ kind: 'bond', node: n.node, name: b.name });
    }
    for (const br of n.bridges ?? []) {
      if (br.active === false) downElements.push({ kind: 'bridge', node: n.node, name: br.name });
    }
    for (const nic of n.nics ?? []) {
      if (nic.active === false) downElements.push({ kind: 'nic', node: n.node, name: nic.name });
    }
  }
  const singleNicVms = topo.vms.filter((v) => v.nets.length === 1).map((v) => ({ vmid: v.vmid, name: v.name, node: v.node }));
  bondsWithoutRedundancy.sort((a, b) => a.node.localeCompare(b.node) || a.bond.localeCompare(b.bond));
  singleNicVms.sort((a, b) => a.vmid - b.vmid);
  const kindOrder: Record<RedundancyGaps['downElements'][number]['kind'], number> = { nic: 0, bridge: 1, bond: 2 };
  downElements.sort((a, b) => a.node.localeCompare(b.node) || kindOrder[a.kind] - kindOrder[b.kind] || a.name.localeCompare(b.name));
  return { bondsWithoutRedundancy, singleNicVms, downElements };
}
