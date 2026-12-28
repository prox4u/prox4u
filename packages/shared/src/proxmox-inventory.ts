import { csvCell } from './chargeback.js';
import { osEolInfo } from './os-eol.js';

/**
 * Inventaire Proxmox consolidé (plugin proxmox-inventory) — types + builders purs.
 *
 * Un « inventaire » est une vue à plat d'UNE machine par ligne (QEMU ou LXC),
 * multi-endpoints, avec les champs multi-valeurs (disques par filesystem,
 * interfaces, IPs) et un export TXT/CSV/JSON qui respecte la vue filtrée.
 * Les fonctions sont pures (aucun effet de bord) et testées dans
 * proxmox-inventory.test.ts, comme storage-inventory / network-inventory.
 */

// --- Types de données ------------------------------------------------------------------

/** Un filesystem d'une VM (agent get-fsinfo, ou rootfs LXC). */
export interface InvDisk {
  /** point de montage (ex. `/`, `/NFS`) */
  mountpoint: string;
  /** périphérique/partition (ex. `sda1`, `dm-1`) — informationnel, pas une clé */
  dev: string | null;
  totalMb: number | null;
  usedMb: number | null;
  freeMb: number | null;
  usedPct: number | null;
}

/** Une interface réseau telle que vue par l'agent (QEMU) ou le netns (LXC). */
export interface InvInterface {
  name: string;
  mac: string | null;
  /** « ip/prefix » (v4 + v6), loopback/link-local exclus (déjà filtrés côté client) */
  ips: string[];
  ipv4: string[];
  ipv6: string[];
}

/** Une ligne d'inventaire : une VM (QEMU ou LXC) avec ses champs multi-valeurs. */
export interface InvVm {
  /** id de l'endpoint (cluster) d'origine */
  host: string;
  vmid: number;
  name: string;
  /** hostname réel (agent QGA get-host-name — INV-A E12), sinon config PVE (LXC) ; null si absent */
  hostname: string | null;
  node: string;
  type: 'qemu' | 'lxc';
  status: string;
  template: boolean;
  /** famille OS (Linux/Unix, Windows, LXC, Autre) — agent (primaire) sinon config `ostype`/`os` */
  osType: string | null;
  /** OS réel et versionné (« Ubuntu 24.04.5 LTS », « Debian GNU/Linux 13 (trixie) », « LXC ») — null si inconnu */
  osPretty: string | null;
  /** libellé du noyau (« 6.17.0-35-generic ») — agent QGA, null sinon */
  osKernel: string | null;
  /** architecture normalisée (« x86_64 », « arm64 ») — agent QGA (QEMU) ou config (LXC), null sinon */
  osArch: string | null;
  cpuCores: number | null;
  /** % des cœurs alloués en cours d'utilisation */
  cpuPct: number | null;
  ramAllocMb: number | null;
  ramUsedMb: number | null;
  ramUsedPct: number | null;
  uptimeS: number | null;
  tags: string[];
  notes: string | null;
  disks: InvDisk[];
  interfaces: InvInterface[];
  /** toutes les IPs (v4 + v6), aplaties */
  ips: string[];
  /**
   * Agent invité (QGA) : true = actif (get-fsinfo ok) · false = VM QEMU en cours mais
   * agent non démarré / injoignable (critique) · null = n/a (LXC, VM arrêtée, template).
   */
  agentActive: boolean | null;
}

/** Inventaire d'un endpoint. */
export interface ProxmoxInventoryEndpoint {
  endpointId: string;
  endpointName: string;
  vms: InvVm[];
  /**
   * Horodatage RÉEL du calcul de ces données (INV-B F3) — l'âge affiché doit être celui-ci,
   * pas le `generatedAt` de la réponse (stale-while-revalidate peut servir du cache > 5 min).
   * Optionnel (D6 : ajout seulement) — absent des réponses héritées.
   */
  computedAt?: number;
  /** Données plus vieilles que le TTL au moment de la réponse (cache périmé servi). */
  stale?: boolean;
  /** Dernière erreur de calcul : endpoint dégradé — `vms` = valeur stale ou vide (INV-B F4). */
  error?: string;
}

/** Réponse GET /api/proxmox-inventory. */
export interface ProxmoxInventoryResponse {
  /** unix ms */
  generatedAt: number;
  endpoints: ProxmoxInventoryEndpoint[];
}

// --- Décodage famille OS ------------------------------------------------------------------

/** Famille à partir de l'`id` d'une distribution tel que remonté par l'agent QGA (guest-get-osinfo). */
export function osFamilyFromId(id: string | null): 'Windows' | 'Linux/Unix' | 'Autre' {
  if (!id) return 'Autre';
  const i = id.toLowerCase();
  if (i === 'windows' || i.startsWith('win')) return 'Windows';
  // Les BSD sont Unix-like → regroupés Linux/Unix (même sémantique que l'app existante).
  return 'Linux/Unix';
}

/**
 * Famille à partir du champ `ostype` de la config PVE (repli pour les VMs sans agent).
 * PVE stocke des codes courts pour QEMU (`l26`, `w2k22`…) et des noms de distro complets
 * pour LXC (`debian`, `ubuntu`…). Règle : Windows = `w*` / `windows` ; tout le reste qui
 * n'est pas `none` est Linux/Unix (linux, l26, bsd*, freebsd, debian, ubuntu, centos, …).
 */
export function ostypeFamily(ostype?: string | null): 'Windows' | 'Linux/Unix' | 'Autre' {
  if (!ostype || ostype === 'none') return 'Autre';
  const o = ostype.toLowerCase();
  if (o.startsWith('w') || o === 'windows') return 'Windows';
  return 'Linux/Unix';
}

/**
 * Nom amical d'une distribution à partir du champ `ostype` PVE.
 * LXC : ostype est le nom de distro (« debian », « ubuntu ») → « Debian », « Ubuntu ».
 * QEMU : ostype est un code court (« l26 ») → aucune distro précise connue → null
 * (l'appelant retombe sur la famille). « linux » générique → « Linux ».
 */
export function osPrettyFromOstype(ostype?: string | null): string | null {
  if (!ostype || ostype === 'none') return null;
  const o = ostype.toLowerCase();
  if (o === 'linux') return 'Linux';
  if (o.startsWith('l') && o.length > 1 && o.slice(1).match(/^[0-9]+$/)) return null; // l26, l24… → code, pas une distro
  if (o.startsWith('w')) return 'Windows';
  // noms de distro (LXC) : debian, ubuntu, centos, rhel, fedora, arch, gentoo, alpine, sles, opensuse, freebsd…
  return ostype.charAt(0).toUpperCase() + ostype.slice(1);
}

/**
 * Affichage OS d'une ligne d'inventaire : OS réel et versionné si l'agent l'a remonté
 * (QEMU), sinon la distro issue de `ostype` (LXC / QEMU arrêté), sinon la famille.
 */
export function osDisplay(v: Pick<InvVm, 'osType' | 'osPretty'>): string {
  return v.osPretty ?? v.osType ?? 'Autre';
}

/** Normalise un libellé d'architecture PVE/QGA vers une forme lisible et homogène. */
export function archLabel(arch?: string | null): string | null {
  if (!arch) return null;
  const a = arch.toLowerCase();
  if (a === 'amd64' || a === 'x86_64') return 'x86_64';
  if (a === 'i386' || a === 'i686' || a === 'x86') return 'x86';
  if (a === 'aarch64' || a === 'arm64') return 'arm64';
  if (a === 'arm') return 'arm';
  return arch;
}

// --- Filtres / tri / recherche ----------------------------------------------------------

export interface InvFilter {
  /** recherche texte libre (nom, os, ip, note, tag, nœud, vmid…) */
  search: string;
  /** '' = tous */
  node: string;
  /** '' | 'qemu' | 'lxc' */
  type: string;
  /** '' | 'running' | 'stopped' | 'paused' | 'unknown' */
  status: string;
  /** '' | 'active' | 'down' | 'na' — état de l'agent invité */
  agent: string;
  cpuMin: number | null;
  cpuMax: number | null;
  ramMin: number | null;
  ramMax: number | null;
  /** plage sur le volume total (Mo) */
  diskMin: number | null;
  diskMax: number | null;
}

export const DEFAULT_INV_FILTER: InvFilter = {
  search: '', node: '', type: '', status: '', agent: '',
  cpuMin: null, cpuMax: null, ramMin: null, ramMax: null, diskMin: null, diskMax: null,
};

export type InvSortKey =
  | 'name' | 'vmid' | 'node' | 'type' | 'status' | 'agentActive'
  | 'cpuCores' | 'cpuPct' | 'ramAllocMb' | 'ramUsedMb' | 'ramUsedPct'
  | 'uptimeS' | 'diskMb';
export type InvSortDir = 'asc' | 'desc';

/** Volume total (Mo) d'une VM (somme des disques), null si aucun. */
export function invTotalDiskMb(v: InvVm): number | null {
  const vals = v.disks.map((d) => d.totalMb).filter((x): x is number => x != null);
  return vals.length > 0 ? vals.reduce((s, x) => s + x, 0) : null;
}

/**
 * Formate une taille (en Mo) en unités lisibles : Mo < Go < To.
 * 1500 → « 1500 Mo », 7606 → « 7.4 Go », 1466031 → « 1.40 To ».
 * L'appelant gère le null (→ N/A) avant d'appeler.
 */
/**
 * Taille lisible (MB en entrée). 18.3 (plan 18) : paramètre `locale` ADD-ONLY —
 * défaut « fr » = comportement historique inchangé (Mo/Go/To) ; une locale
 * anglaise (préfixe « en », ex. « en-US ») → libellés SI (MB/GB/TB), binaire
 * 1024 conservé. Accepte n'importe quelle chaîne (i18n.language) sans échec.
 */
export function fmtSize(mb: number, locale?: string): string {
  const en = locale?.toLowerCase().startsWith('en') === true;
  if (mb >= 1024 * 1024) return `${(mb / (1024 * 1024)).toFixed(2)} ${en ? 'TB' : 'To'}`;
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} ${en ? 'GB' : 'Go'}`;
  return `${Math.round(mb)} ${en ? 'MB' : 'Mo'}`;
}

const STATUS_ORDER: Record<string, number> = { running: 0, paused: 1, stopped: 2, unknown: 3 };

/** Recherche globale + filtres colonne (nœud/type/état + plages CPU/RAM/volume). */
/**
 * Borne min/max sur une valeur possibly null (INV-B F6) : sans borne → toujours vrai ;
 * borne posée + valeur null → FAUX (« inconnu ne satisfait pas la borne ») ; sinon
 * comparaison numérique classique.
 */
function bounded(val: number | null | undefined, min: number | null, max: number | null): boolean {
  if (min == null && max == null) return true;
  if (val == null) return false;
  if (min != null && val < min) return false;
  if (max != null && val > max) return false;
  return true;
}

/**
 * Chaîne de recherche d'une VM (INV-C C2) : tous les champs couverts par la recherche
 * globale, en minuscules. Extraite de `filterInvRows` pour permettre un INDEX
 * pré-calculé (la page mémoïse `Map<InvVm, string>` sur l'inventaire complet — une
 * reconstruction par chargement au lieu d'une par frappe).
 */
export function invSearchHay(v: InvVm): string {
  return [
    v.name, v.hostname ?? '', String(v.vmid), v.node, v.type, v.status,
    v.osType ?? '', v.osPretty ?? '', v.osKernel ?? '', v.osArch ?? '',
    ...v.ips, ...v.tags, v.notes ?? '',
  ].join(' ').toLowerCase();
}

/**
 * Filtre l'inventaire. `index` (optionnel, INV-C C2) : hachage VM → `invSearchHay(v)`
 * pré-calculé — absent, la chaîne est reconstruite par VM à chaque appel (comportement
 * et résultat IDENTIQUES ; les tests existants ne passent pas d'index).
 */
export function filterInvRows(vms: InvVm[], f: InvFilter, index?: Map<InvVm, string>): InvVm[] {
  const q = f.search.trim().toLowerCase();
  return vms.filter((v) => {
    if (f.node && v.node !== f.node) return false;
    if (f.type && v.type !== f.type) return false;
    if (f.status && v.status !== f.status) return false;
    if (f.agent) {
      const state = v.agentActive === null ? 'na' : v.agentActive ? 'active' : 'down';
      if (state !== f.agent) return false;
    }
    // INV-B F6 : « inconnu ne satisfait pas la borne ». Sans borne définie, une valeur
    // null est neutre (ligne incluse) ; dès qu'une borne min/max est posée, une valeur
    // null (VM sans data : arrêtée, agent muet…) EXCLUT la ligne — au lieu du `?? 0`
    // qui faisait passer une VM sans data à un filtre « max » à tort.
    if (!bounded(v.cpuPct, f.cpuMin, f.cpuMax)) return false;
    if (!bounded(v.ramUsedMb, f.ramMin, f.ramMax)) return false;
    if (!bounded(invTotalDiskMb(v), f.diskMin, f.diskMax)) return false;
    if (q) {
      const hay = index?.get(v) ?? invSearchHay(v);
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

/** Tri stable ; nulls last pour les clés numériques. */
export function sortInvRows(vms: InvVm[], key: InvSortKey, dir: InvSortDir): InvVm[] {
  const sign = dir === 'asc' ? 1 : -1;
  const val = (v: InvVm): number | string | null => {
    switch (key) {
      case 'name': return v.name;
      case 'node': return v.node;
      case 'type': return v.type;
      case 'status': return STATUS_ORDER[v.status] ?? 99;
      case 'agentActive': return v.agentActive === null ? null : v.agentActive ? 1 : 0;
      case 'cpuCores': return v.cpuCores;
      case 'cpuPct': return v.cpuPct;
      case 'ramAllocMb': return v.ramAllocMb;
      case 'ramUsedMb': return v.ramUsedMb;
      case 'ramUsedPct': return v.ramUsedPct;
      case 'uptimeS': return v.uptimeS;
      case 'diskMb': return invTotalDiskMb(v);
      case 'vmid': return v.vmid;
    }
  };
  return [...vms].sort((a, b) => {
    const av = val(a); const bv = val(b);
    // nulls last, quel que soit le sens
    if (av == null && bv == null) return a.vmid - b.vmid;
    if (av == null) return 1;
    if (bv == null) return -1;
    let cmp: number;
    if (typeof av === 'number' && typeof bv === 'number') cmp = av - bv;
    else cmp = String(av).localeCompare(String(bv));
    if (cmp === 0) cmp = a.vmid - b.vmid;
    return cmp * sign;
  });
}

// --- Regroupement avec sous-totaux (INV-F4) -------------------------------------------------

export type InvGroupBy = 'endpoint' | 'node' | 'os' | 'tag';

export interface InvGroupTotals {
  /** machines du groupe */
  count: number;
  /** dont status === 'running' */
  running: number;
  /** somme de ramAllocMb (null → 0) */
  ramAllocMb: number;
  /** somme de cpuCores (null → 0) */
  cpuCores: number;
  /** somme de invTotalDiskMb (null → 0) */
  diskMb: number;
  /** dont template === true */
  templates: number;
}

export interface InvGroup {
  /**
   * Clé stable dans la dimension : `host` (endpoint) ; `host|node` (nœud — deux
   * endpoints peuvent porter le même nom) ; famille OS ('autre' si null) ; tag.
   * Pour la dimension « tag », clé '' = machines sans tag (toujours en dernier).
   */
  key: string;
  /** libellé construit par groupInvRows (endpointNames résolu, préfixe endpoint du nœud si multi-endpoints) */
  label: string;
  /** machines du groupe — ordre d'entrée conservé */
  rows: InvVm[];
  totals: InvGroupTotals;
}

/**
 * Regroupe l'inventaire (déjà filtré + trié par l'appelant) avec sous-totaux (INV-F4).
 *
 * - L'ordre des lignes DANS un groupe = ordre d'entrée ; les GROUPES sont triés par
 *   libellé (`localeCompare('fr')`), le groupe « sans tag » (clé '') en DERNIER.
 * - Multi-tags : une machine apparaît dans CHAQUE groupe de ses tags (sous-totaux
 *   dupliqués entre groupes — lecture « parc par tag », assumé plan 04g §F4.1).
 * - Totaux null-safe (ramAllocMb / cpuCores / disque null → 0). Liste vide → [].
 */
export function groupInvRows(
  vms: InvVm[],
  by: InvGroupBy,
  opts: { endpointNames?: Record<string, string> } = {},
): InvGroup[] {
  const names = opts.endpointNames ?? {};
  const epName = (host: string): string => names[host] ?? host;

  const byKey = new Map<string, { label: string; rows: InvVm[] }>();
  const add = (key: string, label: string, v: InvVm): void => {
    let g = byKey.get(key);
    if (!g) { g = { label, rows: [] }; byKey.set(key, g); }
    g.rows.push(v);
  };

  for (const v of vms) {
    switch (by) {
      case 'endpoint':
        add(v.host, epName(v.host), v);
        break;
      case 'node':
        add(`${v.host}|${v.node}`, v.node, v);
        break;
      case 'os':
        add(v.osType ?? 'autre', v.osType ?? 'Autre', v);
        break;
      case 'tag': {
        if (v.tags.length === 0) add('', '', v);
        else for (const tag of new Set(v.tags)) add(tag, tag, v);
        break;
      }
    }
  }

  // Préfixe endpoint pour la dimension nœud — SEULEMENT si ≥ 2 endpoints distincts
  // (évite le bruit mono-endpoint : « pve1 » devant chaque nœud).
  const multiEp = by === 'node' && new Set(vms.map((v) => v.host)).size > 1;

  const groups: InvGroup[] = [...byKey.entries()].map(([key, g]) => ({
    key,
    label: by === 'node' && multiEp ? `${epName(key.slice(0, key.indexOf('|')))} / ${g.label}` : g.label,
    rows: g.rows,
    totals: {
      count: g.rows.length,
      running: g.rows.filter((v) => v.status === 'running').length,
      ramAllocMb: g.rows.reduce((s, v) => s + (v.ramAllocMb ?? 0), 0),
      cpuCores: g.rows.reduce((s, v) => s + (v.cpuCores ?? 0), 0),
      diskMb: g.rows.reduce((s, v) => s + (invTotalDiskMb(v) ?? 0), 0),
      templates: g.rows.filter((v) => v.template).length,
    },
  }));

  groups.sort((a, b) => {
    if (a.key === '') return 1; // « sans tag » en dernier
    if (b.key === '') return -1;
    return a.label.localeCompare(b.label, 'fr');
  });
  return groups;
}

// --- Conformité du parc (INV-F3) ---------------------------------------------------------

export type InvFindingCode =
  | 'os-eol' | 'os-eol-soon' | 'agent-down' | 'ip-dup' | 'mac-dup' | 'unowned' | 'disk-full';

export interface InvFinding {
  code: InvFindingCode;
  severity: 'crit' | 'warn';
  /**
   * Détail BRUT (l'UI pose le libellé i18n par code) : date ISO pour les OS EOL,
   * noms des autres machines pour les doublures, point de montage pour un disque.
   */
  detail: string;
  /**
   * `known` = donnée agent (primaire) ; `assumed` = déduction depuis la config PVE
   * (`ostype`/config LXC) quand l'agent ne parle pas (LXC, VM arrêtée, QGA muet).
   */
  basis: 'known' | 'assumed';
}

/** VM → findings (une entrée par machine AYANT au moins un écart ; templates exclus). */
export type InvComplianceResult = Map<InvVm, InvFinding[]>;

/** Sévérité la plus haute d'une liste de findings (null si vide). */
export function invWorstSeverity(findings: InvFinding[]): 'crit' | 'warn' | null {
  return findings.some((f) => f.severity === 'crit') ? 'crit' : findings.length ? 'warn' : null;
}

const DISK_FULL_PCT = 90;

/**
 * Contrôles de conformité du parc (INV-F3) — fonction PURE :
 * - `os-eol` / `os-eol-soon` : table `os-eol.ts` sur `osPretty` (EOL < 6 mois = soon) ;
 * - `agent-down` : QEMU running + agent invité KO ;
 * - `ip-dup` / `mac-dup` : valeurs en double intra + inter-endpoints (O(n), Map),
 *   interfaces virtuelles exclues (docker0, veth, … — 18.2) ;
 * - `unowned` : sans tag ni note ;
 * - `disk-full` : un filesystem > 90 %.
 *
 * Règles assumées (plan 04e) : les TEMPLATES sont exclus ; une VM arrêtée ne peut
 * pas porter `agent-down` ; un OS hors table = `unknown` → aucun finding (jamais de
 * faux positif) ; `now` injectable pour des tests déterministes.
 */
/**
 * Interfaces virtuelles ÉXCLUES des doublures ip-dup / mac-dup (18.2 — plan 18) :
 * docker0 (172.17.0.1 présent sur toute machine avec Docker → chaque VM Docker
 * se signalait mutuellement en doublure), br-* (réseaux Docker/libvirt),
 * veth* (paires hôte↔conteneur), virbr* (libvirt NAT), lxcbr* (pont LXC),
 * tun* (tunnels VPN). Exclusion par NOM d'interface (pas par sous-réseau —
 * 172.16/12 peut être un vrai LAN).
 */
const VIRTUAL_IFACE_RE = /^(docker|br-|veth|virbr|lxcbr|tun)/i;

/** true si le nom d'interface désigne une interface virtuelle (exclusion conformité). */
export function isVirtualIface(name: string): boolean {
  return VIRTUAL_IFACE_RE.test(name.trim());
}

/**
 * IPs « effectives » pour la détection de doublure : les IPs des interfaces NON
 * virtuelles. Repli sur `v.ips` quand aucune interface n'est connue (donnée
 * agent partielle → comportement historique conservé).
 */
function effectiveIps(v: InvVm): string[] {
  if (v.interfaces.length === 0) return v.ips;
  return v.interfaces.filter((i) => !isVirtualIface(i.name)).flatMap((i) => i.ips);
}

export function invCompliance(vms: InvVm[], opts: { now?: number } = {}): InvComplianceResult {
  const now = opts.now ?? Date.now();
  const out: InvComplianceResult = new Map();
  const push = (v: InvVm, f: InvFinding): void => {
    const list = out.get(v);
    if (list) list.push(f);
    else out.set(v, [f]);
  };

  // Doublures IP/MAC : parcours unique (Map valeur → machines), O(n).
  // 18.2 : les interfaces virtuelles (docker0, veth*, …) sont exclues —
  // leurs IPs/MAC sont des collisions parasites, pas une identité physique.
  const byIp = new Map<string, InvVm[]>();
  const byMac = new Map<string, InvVm[]>();
  for (const v of vms) {
    if (v.template) continue;
    for (const ip of effectiveIps(v)) {
      const key = ip.trim().toLowerCase();
      if (!key) continue;
      const list = byIp.get(key);
      if (list) list.push(v);
      else byIp.set(key, [v]);
    }
    for (const it of v.interfaces) {
      if (isVirtualIface(it.name)) continue;
      const mac = it.mac?.trim().toLowerCase();
      if (!mac) continue;
      const list = byMac.get(mac);
      if (list) list.push(v);
      else byMac.set(mac, [v]);
    }
  }
  const others = (v: InvVm, group: InvVm[]): string =>
    group.filter((x) => x !== v).map((x) => x.name).join(', ');

  for (const v of vms) {
    if (v.template) continue;
    const known = v.agentActive === true;
    const basis: InvFinding['basis'] = known ? 'known' : 'assumed';

    // OS en fin de support (ou bientôt) — osPretty seul ; hors table = aucun finding.
    const eol = osEolInfo(v.osPretty, now);
    if (eol.status === 'eol') {
      push(v, { code: 'os-eol', severity: 'crit', detail: eol.eolAt ?? '', basis });
    } else if (eol.status === 'soon') {
      push(v, { code: 'os-eol-soon', severity: 'warn', detail: eol.eolAt ?? '', basis });
    }

    // Agent invité absent sur une QEMU démarrée.
    if (v.type === 'qemu' && v.status === 'running' && v.agentActive === false) {
      push(v, { code: 'agent-down', severity: 'crit', detail: '', basis: 'known' });
    }

    // Propriétaire non identifié : ni tag, ni note.
    if (v.tags.length === 0 && (v.notes == null || v.notes.trim() === '')) {
      push(v, { code: 'unowned', severity: 'warn', detail: '', basis: 'known' });
    }

    // Disque presque plein (donnée agent uniquement — LXC rootfs comprise si présente).
    const full = v.disks.filter((d) => d.usedPct != null && d.usedPct > DISK_FULL_PCT);
    if (full.length) {
      push(v, {
        code: 'disk-full',
        severity: 'warn',
        detail: full.map((d) => `${d.mountpoint} ${Math.round(d.usedPct ?? 0)}%`).join(', '),
        basis: 'known',
      });
    }

    // Doublures IP / MAC — contre les AUTRES machines (une VM qui répète sa propre
    // valeur dans sa liste n'est pas une doublure inter-machines).
    // 18.2 : mêmes exclusions (interfaces virtuelles) que la construction des Map.
    for (const ip of new Set(effectiveIps(v).map((s) => s.trim().toLowerCase()).filter(Boolean))) {
      const group = byIp.get(ip);
      const o = group ? others(v, group) : '';
      if (o) {
        push(v, { code: 'ip-dup', severity: 'warn', detail: o, basis: 'known' });
        break; // une seule occurrence par VM
      }
    }
    const macs = new Set(
      v.interfaces
        .filter((it) => !isVirtualIface(it.name))
        .map((it) => it.mac?.trim().toLowerCase())
        .filter((m): m is string => Boolean(m)),
    );
    for (const mac of macs) {
      const group = byMac.get(mac);
      const o = group ? others(v, group) : '';
      if (o) {
        push(v, { code: 'mac-dup', severity: 'warn', detail: o, basis: 'known' });
        break;
      }
    }
  }
  return out;
}

// --- Résumé agrégé ----------------------------------------------------------------------

export interface InvSummary {
  total: number;
  running: number;
  stopped: number;
  ramAllocMb: number;
  ramUsedMb: number;
  cpuCores: number;
  cpuPctAvg: number;
  agentOk: number;
}

/** Agrégats pour l'en-tête (RAM/CPU cumulés, compteurs d'état). */
export function invSummary(vms: InvVm[]): InvSummary {
  const running = vms.filter((v) => v.status === 'running').length;
  const ramAlloc = vms.reduce((s, v) => s + (v.ramAllocMb ?? 0), 0);
  const ramUsed = vms.reduce((s, v) => s + (v.ramUsedMb ?? 0), 0);
  const cores = vms.reduce((s, v) => s + (v.cpuCores ?? 0), 0);
  const withCpu = vms.filter((v) => v.cpuPct != null);
  const cpuAvg = withCpu.length > 0
    ? withCpu.reduce((s, v) => s + (v.cpuPct ?? 0), 0) / withCpu.length
    : 0;
  // Agent invité ACTIF (get-fsinfo ok) — les LXC et VMs arrêtées (agentActive null) ne comptent pas.
  const agentOk = vms.filter((v) => v.agentActive === true).length;
  return {
    total: vms.length,
    running,
    stopped: vms.length - running,
    ramAllocMb: Math.round(ramAlloc * 10) / 10,
    ramUsedMb: Math.round(ramUsed * 10) / 10,
    cpuCores: Math.round(cores * 10) / 10,
    cpuPctAvg: Math.round(cpuAvg * 10) / 10,
    agentOk,
  };
}

// --- Exports (respectent la vue filtrée) -------------------------------------------------

const NA = 'N/A';

/** Disque → chaîne CSV. Taille totale inconnue → `montage N/A` (jamais 0/0Mo — INV-A E6 lot 2). */
function diskStr(d: InvDisk): string {
  if (d.totalMb == null) return `${d.mountpoint} ${NA}`;
  const used = d.usedMb == null ? NA : String(Math.round(d.usedMb));
  const pct = d.usedPct == null || d.usedMb == null ? NA : `${Math.round(d.usedPct)}%`;
  return `${d.mountpoint} ${used}/${Math.round(d.totalMb)}Mo (${pct})`;
}
function ifaceStr(i: InvInterface): string {
  return `${i.name} ${i.mac ?? ''} ${(i.ips.join(', ') || '')}`.replace(/\s+/g, ' ').trim();
}

/** Locale des exports (INV-A E7 — lot 2) : `fr` = `;` + virgule décimale ; `en` = `,` + point. */
export type InvLocale = 'fr' | 'en';

/**
 * Cellule numérique (INV-A E2 — lot 1, E7 — lot 2) : cellule **vide** si null (plus de
 * `N/A` dans les colonnes numériques) ; décimale `,` en FR, `.` en EN. Les valeurs
 * arrivent déjà `round1` du serveur (≤ 1 décimale).
 */
function numCell(v: number | null | undefined, locale: InvLocale = 'fr'): string {
  if (v == null || !Number.isFinite(v)) return '';
  return locale === 'en' ? String(v) : String(v).replace('.', ',');
}

/**
 * Uptime lisible (INV-A E10 — lot 1) : `12 j 07 h 20 m` (≥ 1 j), `05 h 33 m` (≥ 1 h),
 * `2 m 05 s` (≥ 1 min), `42 s` ; null/invalide → `N/A`.
 */
export function fmtUptime(s: number | null | undefined): string {
  if (s == null || !Number.isFinite(s) || s < 0) return NA;
  const t = Math.floor(s);
  const d = Math.floor(t / 86400);
  const h = Math.floor((t % 86400) / 3600);
  const m = Math.floor((t % 3600) / 60);
  const sec = t % 60;
  const p2 = (n: number): string => String(n).padStart(2, '0');
  if (d > 0) return `${d} j ${p2(h)} h ${p2(m)} m`;
  if (h > 0) return `${p2(h)} h ${p2(m)} m`;
  if (m > 0) return `${m} m ${p2(sec)} s`;
  return `${sec} s`;
}

// --- Définition unique des colonnes (INV-A E4 — lot 2) -------------------------------------

/** Contexte d'export : endpoint id → nom (la colonne « Host » affiche le NOM). */
export interface InvExportCtx {
  endpointNames?: Record<string, string>;
  /**
   * Findings de conformité par VM (INV-F3.3) — calculés sur le PARC COMPLET par
   * l'appelant (`invCompliance(allVms)`) : l'export peut porter un sous-ensemble
   * filtré, les doublures IP/MAC doivent rester évaluées sur tout le parc.
   */
  compliance?: InvComplianceResult;
}

/**
 * Définition d'une colonne d'inventaire — source unique des 3 exports ; la table web
 * la consomme pour l'ordre / les libellés / le tri / les filtres (ses rendus écran
 * restent côté web). `label` = libellés inline de repli pour les exports (shared pur,
 * sans dépendance i18n) ; `labelKey` = clé i18n écran (`pxinv.col.*`).
 */
export interface InvColumnDef {
  /** id stable (= champ `InvVm` ou composé). */
  key: string;
  /** clé i18n écran. */
  labelKey: string;
  /** libellés inline export (repli quand l'i18n n'est pas fourni). */
  label: { fr: string; en: string };
  kind: 'text' | 'num' | 'multi' | 'bool';
  sortKey?: InvSortKey;
  /** champ de filtre par colonne (node/type/status/agent → sélecteur ; cpu/ram/disk → plage). */
  filter?: 'node' | 'type' | 'status' | 'agent' | 'cpu' | 'ram' | 'disk';
  /** valeur brute (base JSON, bloc détail TXT). */
  get(v: InvVm, ctx: InvExportCtx): unknown;
  /** cellule CSV (locale : séparateur décimal + valeurs localisées) ; absent → `get` (null → N/A). */
  csv?(v: InvVm, ctx: InvExportCtx, locale: InvLocale): string;
  /** ligne du bloc détail TXT ; absente → colonne non affichée en détail. */
  txt?(v: InvVm, ctx: InvExportCtx): string | null;
}

/**
 * Les 25 colonnes — même ordre que l'export CSV : 21 colonnes écran + 3 colonnes
 * export-seules (noyau, arch, uptime texte) + conformité (FIN, INV-F3.3).
 * Ordre figé = contrat des exports (ajouts en FIN seulement).
 */
export const INV_COLUMNS: InvColumnDef[] = [
  { key: 'name', labelKey: 'pxinv.col.name', label: { fr: 'Nom', en: 'Name' }, kind: 'text', sortKey: 'name', get: (v) => v.name },
  { key: 'hostname', labelKey: 'pxinv.col.hostname', label: { fr: "Nom d'hôte", en: 'Hostname' }, kind: 'text', get: (v) => v.hostname },
  { key: 'vmid', labelKey: 'pxinv.col.vmid', label: { fr: 'VMID', en: 'VMID' }, kind: 'num', sortKey: 'vmid', get: (v) => v.vmid },
  { key: 'host', labelKey: 'pxinv.col.host', label: { fr: 'Host', en: 'Host' }, kind: 'text', get: (v, ctx) => ctx.endpointNames?.[v.host] ?? v.host },
  { key: 'node', labelKey: 'pxinv.col.node', label: { fr: 'Nœud', en: 'Node' }, kind: 'text', sortKey: 'node', filter: 'node', get: (v) => v.node },
  { key: 'type', labelKey: 'pxinv.col.type', label: { fr: 'Type', en: 'Type' }, kind: 'text', sortKey: 'type', filter: 'type', get: (v) => v.type },
  { key: 'status', labelKey: 'pxinv.col.status', label: { fr: 'État', en: 'Status' }, kind: 'text', sortKey: 'status', filter: 'status', get: (v) => v.status },
  {
    key: 'agentActive', labelKey: 'pxinv.col.agent', label: { fr: 'Agent PVE', en: 'PVE agent' }, kind: 'text',
    sortKey: 'agentActive', filter: 'agent',
    get: (v) => v.agentActive,
    csv: (v, _ctx, locale) => (v.agentActive == null ? NA : v.agentActive ? (locale === 'en' ? 'active' : 'actif') : locale === 'en' ? 'inactive' : 'inactif'),
  },
  { key: 'osType', labelKey: 'pxinv.col.osType', label: { fr: 'OS', en: 'OS' }, kind: 'text', get: (v) => osDisplay(v) },
  { key: 'osKernel', labelKey: 'pxinv.col.kernel', label: { fr: 'Noyau', en: 'Kernel' }, kind: 'text', get: (v) => v.osKernel },
  { key: 'osArch', labelKey: 'pxinv.col.arch', label: { fr: 'Arch', en: 'Arch' }, kind: 'text', get: (v) => v.osArch },
  { key: 'cpuCores', labelKey: 'pxinv.col.cpuCores', label: { fr: 'CPU (cœurs)', en: 'CPU (cores)' }, kind: 'num', sortKey: 'cpuCores', get: (v) => v.cpuCores },
  { key: 'cpuPct', labelKey: 'pxinv.col.cpuPct', label: { fr: 'CPU (%)', en: 'CPU (%)' }, kind: 'num', sortKey: 'cpuPct', filter: 'cpu', get: (v) => v.cpuPct, csv: (v, _ctx, locale) => numCell(v.cpuPct, locale) },
  { key: 'ramAllocMb', labelKey: 'pxinv.col.ramAlloc', label: { fr: 'RAM all. (Mo)', en: 'RAM alloc. (MB)' }, kind: 'num', sortKey: 'ramAllocMb', get: (v) => v.ramAllocMb, csv: (v, _ctx, locale) => numCell(v.ramAllocMb, locale) },
  { key: 'ramUsedMb', labelKey: 'pxinv.col.ramUsed', label: { fr: 'RAM used (Mo)', en: 'RAM used (MB)' }, kind: 'num', sortKey: 'ramUsedMb', filter: 'ram', get: (v) => v.ramUsedMb, csv: (v, _ctx, locale) => numCell(v.ramUsedMb, locale) },
  { key: 'ramUsedPct', labelKey: 'pxinv.col.ramPct', label: { fr: 'RAM (%)', en: 'RAM (%)' }, kind: 'num', sortKey: 'ramUsedPct', get: (v) => v.ramUsedPct, csv: (v, _ctx, locale) => numCell(v.ramUsedPct, locale) },
  { key: 'uptimeS', labelKey: 'pxinv.col.uptime', label: { fr: 'Uptime (s)', en: 'Uptime (s)' }, kind: 'num', sortKey: 'uptimeS', get: (v) => v.uptimeS, csv: (v, _ctx, locale) => (v.uptimeS == null ? '' : numCell(Math.round(v.uptimeS), locale)) },
  { key: 'uptimeText', labelKey: 'pxinv.col.uptimeText', label: { fr: 'Uptime', en: 'Uptime' }, kind: 'text', get: (v) => fmtUptime(v.uptimeS) },
  { key: 'disks', labelKey: 'pxinv.col.disks', label: { fr: 'Disques', en: 'Disks' }, kind: 'multi', sortKey: 'diskMb', filter: 'disk', get: (v) => v.disks, csv: (v) => v.disks.map(diskStr).join('|') || NA },
  { key: 'interfaces', labelKey: 'pxinv.col.interfaces', label: { fr: 'Interfaces', en: 'Interfaces' }, kind: 'multi', get: (v) => v.interfaces, csv: (v) => v.interfaces.map(ifaceStr).join('|') || NA },
  { key: 'ips', labelKey: 'pxinv.col.ips', label: { fr: 'IPs', en: 'IPs' }, kind: 'multi', get: (v) => v.ips, csv: (v) => v.ips.join('|') || NA },
  { key: 'tags', labelKey: 'pxinv.col.tags', label: { fr: 'Tags', en: 'Tags' }, kind: 'multi', get: (v) => v.tags, csv: (v) => v.tags.join('|') || NA },
  { key: 'notes', labelKey: 'pxinv.col.notes', label: { fr: 'Notes', en: 'Notes' }, kind: 'text', get: (v) => v.notes },
  { key: 'template', labelKey: 'pxinv.col.template', label: { fr: 'Template', en: 'Template' }, kind: 'bool', get: (v) => v.template, csv: (v, _ctx, locale) => (v.template ? (locale === 'en' ? 'yes' : 'oui') : locale === 'en' ? 'no' : 'non') },
  // Conformité (INV-F3.3) — colonne AJOUTÉE EN FIN (rétro-compat : aucune colonne
  // existante déplacée) ; hors RENDERED_KEYS → pas de colonne table (badges Nom).
  // Machine propre → cellule vide. Sans `ctx.compliance` (appel hérité) → vide aussi.
  {
    key: 'compliance', labelKey: 'pxinv.col.compliance', label: { fr: 'Problèmes', en: 'Problems' }, kind: 'multi',
    get: (v, ctx) => (ctx.compliance?.get(v) ?? []).map((f) => (f.detail ? `${f.code} (${f.detail})` : f.code)).join('; ') || null,
    csv: (v, ctx) => (ctx.compliance?.get(v) ?? []).map((f) => (f.detail ? `${f.code} (${f.detail})` : f.code)).join('; '),
  },
];

/** Largeur maximale d'une colonne TXT (le dépassement est troncature `…` — INV-A E5 lot 2). */
const TXT_MAX_W = 48;

function truncCell(s: string, w: number): string {
  return s.length > w ? `${s.slice(0, w - 1)}…` : s;
}

/**
 * Résumé lisible des filtres actifs (INV-A E5 lot 2) — chaîne vide si aucun filtre.
 * Utilisé en tête du TXT (et écho JSON) pour rendre le fichier auditable.
 */
export function invFilterSummary(f: InvFilter): string {
  const parts: string[] = [];
  if (f.search) parts.push(`recherche=« ${f.search} »`);
  if (f.node) parts.push(`nœud=${f.node}`);
  if (f.type) parts.push(`type=${f.type}`);
  if (f.status) parts.push(`état=${f.status}`);
  if (f.agent) parts.push(`agent=${f.agent}`);
  const range = (label: string, min: number | null, max: number | null): void => {
    if (min != null || max != null) parts.push(`${label}=[${min ?? '…'}…${max ?? '…'}]`);
  };
  range('cpu%', f.cpuMin, f.cpuMax);
  range('ram Mo', f.ramMin, f.ramMax);
  range('disque Mo', f.diskMin, f.diskMax);
  return parts.join(', ');
}

/**
 * TXT : tableau récapitulatif + bloc détail par VM (INV-A E5/E6 refondus, lot 2).
 * - **ordre reçu respecté** (le tri écran est amont — plus de retri nœud/vmid ici) ;
 * - largeurs de colonnes **calculées** sur les données (max 48, troncature `…`) ;
 * - tête : nombre + date de génération + portée + filtres actifs (fichiers audatables) ;
 * - disques à taille inconnue → `N/A` (jamais 0) ;
 * - bloc détail conservé (Hôte/OS/Uptime/Disques/Réseaux/Tags/Notes).
 */
export function invToTxt(vms: InvVm[], opts: InvExportOpts = {}): string {
  const rows = vms.map((v) => ({
    vmid: String(v.vmid),
    node: v.node,
    type: v.type,
    status: v.status || '?',
    agent: v.agentActive == null ? '—' : v.agentActive ? 'actif' : 'inactif',
    cpu: v.cpuPct != null ? v.cpuPct.toFixed(1) : NA,
    ram: v.ramAllocMb != null ? `${Math.round(v.ramUsedMb ?? 0)}/${Math.round(v.ramAllocMb)}` : NA,
    name: v.name || String(v.vmid),
  }));
  const headers = ['VMID', 'Nœud', 'Type', 'État', 'Agent', 'CPU %', 'RAM u/a (Mo)', 'Nom'];
  const keys: Array<keyof (typeof rows)[number]> = ['vmid', 'node', 'type', 'status', 'agent', 'cpu', 'ram', 'name'];
  const widths = keys.map((k, i) => Math.min(Math.max(headers[i].length, ...rows.map((r) => r[k].length)), TXT_MAX_W));
  const tableWidth = widths.reduce((s, w) => s + w, 0) + 2 * (widths.length - 1);
  /** Ligne de tableau : chaque cellule tronquée puis padée → toutes les lignes font `tableWidth`. */
  const tableLine = (cells: string[]): string => cells.map((c, i) => truncCell(c, widths[i]).padEnd(widths[i])).join('  ');

  const tctx: InvExportCtx = { endpointNames: opts.endpointNames, compliance: opts.compliance };
  /** Bloc détail d'UNE VM (récap plat groupé ou blocs groupés INV-F4.3 — même rendu). */
  const vmBlock = (v: InvVm): string[] => {
    const B: string[] = [];
    B.push(`[${v.vmid}] ${v.name || v.vmid} — ${v.node} (${v.type}, ${v.status || '?'})`);
    if (v.hostname) B.push(`    Hôte     : ${v.hostname}`);
    // Conformité (INV-F3.3) : uniquement si des écarts (ligne absente = machine propre).
    const findings = tctx.compliance?.get(v);
    if (findings?.length) {
      B.push(`    Conformité : ⚠ ${findings.map((f) => (f.detail ? `${f.code} (${f.detail})` : f.code)).join(', ')}`);
    }
    B.push(`    OS       : ${osDisplay(v)}${v.osArch ? `  [${v.osArch}]` : ''}${v.osKernel ? `  [noyau ${v.osKernel}]` : ''}`);
    if (v.uptimeS != null) B.push(`    Uptime   : ${fmtUptime(v.uptimeS)}`);
    if (v.disks.length) {
      B.push('    Disques  :');
      for (const d of v.disks) {
        if (d.totalMb == null) {
          B.push(`       ${pad(d.mountpoint, 12)} ${NA}  ${d.dev ?? ''}`);
          continue;
        }
        const used = d.usedMb == null ? NA : fmtSize(d.usedMb);
        const pct = d.usedPct == null || d.usedMb == null ? NA : `${Math.round(d.usedPct)}%`;
        B.push(`       ${pad(d.mountpoint, 12)} ${used} / ${fmtSize(d.totalMb)} (${pct})  ${d.dev ?? ''}`);
      }
    }
    if (v.interfaces.length) {
      B.push('    Réseaux  :');
      for (const i of v.interfaces) B.push(`       ${pad(i.name, 8)} ${pad(i.mac ?? '?', 14)} ${i.ips.join(', ') || NA}`);
    }
    if (v.tags.length) B.push(`    Tags     : ${v.tags.join(', ')}`);
    if (v.notes) B.push(`    Notes    : ${v.notes}`);
    B.push('');
    return B;
  };

  const L: string[] = [];
  L.push(`INVENTAIRE PROXMOX — ${vms.length} VM(s)`);
  const head: string[] = [];
  if (opts.generatedAt != null) head.push(`Généré le ${new Date(opts.generatedAt).toLocaleString('fr-FR')}`);
  if (opts.scope) head.push(`${opts.scope.shown}/${opts.scope.total} VM(s)`);
  const filters = opts.filters ? invFilterSummary(opts.filters) : '';
  if (filters) head.push(`Filtres : ${filters}`);
  // Groupement (INV-F4.3) : ligne d'en-tête — le récap ci-dessous reste PLAT.
  if (opts.group) head.push(`Groupé par : ${opts.group}`);
  if (head.length) L.push(head.join(' · '));
  const rule = '='.repeat(Math.max(40, tableWidth));
  L.push(rule);
  L.push(tableLine(headers));
  L.push('-'.repeat(rule.length));
  for (const r of rows) L.push(tableLine(keys.map((k) => r[k])));
  L.push('');
  if (opts.group) {
    // Blocs détail GROUPÉS : en-tête de groupe, VMs du groupe, ligne Sous-total
    // (totaux du groupe COMPLET exporté — discipline parc complet dès INV-F3).
    const groups = groupInvRows(vms, opts.group, { endpointNames: opts.endpointNames });
    for (const g of groups) {
      L.push(`== ${g.key === '' ? 'Sans tag' : g.label} (${g.totals.count}) ==`);
      for (const v of g.rows) L.push(...vmBlock(v));
      L.push(`   Sous-total : ${g.totals.count} VM(s) · dont ${g.totals.running} en marche · RAM ${fmtSize(g.totals.ramAllocMb)} · ${g.totals.cpuCores} cœurs · disque ${fmtSize(g.totals.diskMb)}`);
      L.push('');
    }
  } else {
    for (const v of vms) L.push(...vmBlock(v));
  }
  return L.join('\n');
}

/** Options d'export (INV-A E4/E7 — lots 1+2). */
export interface InvExportOpts {
  /** endpoint id → nom d'endpoint (depuis `ProxmoxInventoryEndpoint.endpointName`). */
  endpointNames?: Record<string, string>;
  /** locale CSV : `fr` (défaut) = `;` + virgule décimale ; `en` = `,` + point décimal. */
  locale?: InvLocale;
  /** labelKey → libellé traduit (le web passe les `t()` ; repli = `INV_COLUMNS.label[locale]`). */
  labels?: Record<string, string>;
  /** horodatage de génération (ms epoch) — tête TXT + enveloppe JSON (INV-A E5/E8 lot 2). */
  generatedAt?: number;
  /** filtres actifs de la vue exportée — résumé TXT + écho JSON. */
  filters?: InvFilter;
  /** portée : lignes exportées / total inventaire — tête TXT + écho JSON. */
  scope?: { shown: number; total: number };
  /** tri appliqué à la vue exportée — écho JSON (INV-A E8 lot 2). */
  sort?: { key: InvSortKey; dir: InvSortDir };
  /** findings par VM (INV-F3.3) — calculés sur le parc COMPLET par l'appelant. */
  compliance?: InvComplianceResult;
  /**
   * Clés de colonnes choisies à l'écran (INV-F1.1) — **filtre les colonnes CSV**
   * (ordre `INV_COLUMNS` conservé) ; absent = toutes. La colonne `compliance`
   * reste TOUJOURS en FIN (colonne d'audit). TXT (tableau récap + bloc détail figés)
   * et JSON (enveloppe) ne sont pas concernés — diff assumé plan 04f.
   */
  columns?: string[];
  /**
   * Dimension de regroupement (INV-F4.3) — **TXT** : blocs détail par groupe
   * (`== libellé (n) ==` + ligne `Sous-total`, récap plat inchangé) ; **CSV** :
   * colonne « Groupement » EN PREMIÈRE (jamais filtrable par `columns`, principe
   * d'audit comme la conformité en FIN) ; **JSON** : écho `groupBy` (rows plats).
   * Les groupes sont recalculés DANS chaque fonction via `groupInvRows` (pur).
   */
  group?: InvGroupBy;
}

/** CSV : UTF-8 BOM (Excel), multi-valeurs `|`, cellules anti-injection (csvCell — S5.4).
 *  Colonnes = `INV_COLUMNS` (source unique — INV-A E4 lot 2). Locale (INV-A E7 lot 2) :
 *  `fr` (défaut) = séparateur `;` + décimale virgule + cellule numérique vide si null ;
 *  `en` = `,` + décimale point. En-têtes = `opts.labels` (i18n web) sinon `label[locale]` ;
 *  nom d'endpoint via `opts.endpointNames`. */
export function invToCsv(vms: InvVm[], opts: InvExportOpts = {}): string {
  const locale: InvLocale = opts.locale ?? 'fr';
  const sep = locale === 'en' ? ',' : ';';
  const { header, rows } = invExportGrid(vms, opts);
  const lines = [header.map(csvCell).join(sep)];
  for (const r of rows) lines.push(r.map(csvCell).join(sep));
  return '\ufeff' + lines.join('\r\n');
}

/**
 * 58b INV-F2 (plan 58, Q1 tranchée .xls) — grille commune CSV/XLS : en-têtes +
 * lignes BRUTES (sans csvCell ni séparateur). Colonnes WYSIWYG (`opts.columns`,
 * conformité en FIN) + colonne « Groupement » en première si `opts.group`.
 */
function invExportGrid(vms: InvVm[], opts: InvExportOpts = {}): { header: string[]; rows: string[][] } {
  const locale: InvLocale = opts.locale ?? 'fr';
  const ctx: InvExportCtx = { endpointNames: opts.endpointNames, compliance: opts.compliance };
  // INV-F1.1 : l'export CSV suit le choix des colonnes écran (ordre INV_COLUMNS
  // conservé) ; la conformité reste TOUJOURS en FIN (audit). Absent → toutes.
  const cols = opts.columns
    ? INV_COLUMNS.filter((c) => c.key === 'compliance' || opts.columns!.includes(c.key))
    : INV_COLUMNS;
  // Groupement (INV-F4.3) : colonne « Groupement » EN PREMIÈRE — jamais filtrable
  // par `columns` (principe d'audit comme la conformité en FIN). Multi-tags : les
  // groupes de la machine joints par « | ». Lignes PLATES (pas de sous-totaux
  // intercalaires — Excel filtre mal).
  const groupLabels = new Map<InvVm, string[]>();
  if (opts.group) {
    const untagged = locale === 'en' ? 'Untagged' : 'Sans tag';
    for (const g of groupInvRows(vms, opts.group, { endpointNames: opts.endpointNames })) {
      const label = g.key === '' ? untagged : g.label;
      for (const v of g.rows) {
        const arr = groupLabels.get(v);
        if (arr) arr.push(label);
        else groupLabels.set(v, [label]);
      }
    }
  }
  const header = [
    ...(opts.group ? [locale === 'en' ? 'Group' : 'Groupement'] : []),
    ...cols.map((c) => opts.labels?.[c.labelKey] ?? c.label[locale]),
  ];
  const rows = vms.map((v) => [
    ...(opts.group ? [(groupLabels.get(v) ?? []).join(' | ') || NA] : []),
    ...cols.map((c) => {
      const x = c.csv ? c.csv(v, ctx, locale) : c.get(v, ctx);
      return x == null ? NA : String(x);
    }),
  ]);
  return { header, rows };
}

/** Échappement XML des cellules SpreadsheetML (58b INV-F2). */
function xmlEsc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * 58b INV-F2 (plan 58) — SpreadsheetML 2003 XML servi en `.xls` (Q1 tranchée :
 * zéro dépendance, ouvre Excel/LibreOffice/Sheets). Les cellules sont
 * `ss:Type="String"` : Excel/LibreOffice lisent le contenu comme TEXTE littéral
 * (aucun élément `<Data ss:Type="…">` n'est évalué comme formule) — la
 * neutralisation des formules est donc structurelle, pas par préfixe.
 */
export function invToSpreadsheetML(vms: InvVm[], opts: InvExportOpts = {}): string {
  const locale: InvLocale = opts.locale ?? 'fr';
  const { header, rows } = invExportGrid(vms, opts);
  const row = (cells: string[]) => `<Row>${cells.map((s) => `<Cell ss:Type="String">${xmlEsc(s)}</Cell>`).join('')}</Row>`;
  const body = [row(header), ...rows.map(row)].join('');
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<?mso-application progid="Excel.Sheet"?>\n' +
    '<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" ' +
    'xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">' +
    `<Worksheet ss:Name="${xmlEsc(locale === 'en' ? 'Inventory' : 'Inventaire')}"><Table>${body}</Table></Worksheet>` +
    '</Workbook>'
  );
}

/**
 * JSON : **enveloppe auditable** (INV-A E8 lot 2) —
 * `{ generatedAt?, locale, filters, sort?, count, endpoints: [{id,name}], rows }`.
 * Les `rows` gardent les **clés existantes** (objets imbriqués os/cpu/ram, uptime_s…)
 * pour la compat, **+ `agentActive` et `endpointName`** par ligne.
 */
export function invToJson(vms: InvVm[], opts: InvExportOpts = {}): string {
  const ctx: InvExportCtx = { endpointNames: opts.endpointNames, compliance: opts.compliance };
  const rows = vms.map((v) => ({
    name: v.name, hostname: v.hostname, vmid: v.vmid, host: v.host,
    endpointName: ctx.endpointNames?.[v.host] ?? v.host,
    node: v.node, type: v.type, status: v.status, template: v.template,
    agentActive: v.agentActive,
    // Conformité (INV-F3.3) — toujours présente : [] = machine propre (auditable).
    findings: (ctx.compliance?.get(v) ?? []).map((f) => ({ code: f.code, severity: f.severity, basis: f.basis })),
    os: { family: v.osType, name: v.osPretty, kernel: v.osKernel, arch: v.osArch },
    cpu: { cores: v.cpuCores, usage_pct: v.cpuPct },
    ram: { allocated_mb: v.ramAllocMb, used_mb: v.ramUsedMb, used_pct: v.ramUsedPct },
    uptime_s: v.uptimeS,
    disks: v.disks.map((d) => ({ mountpoint: d.mountpoint, dev: d.dev, total_mb: d.totalMb, used_mb: d.usedMb, free_mb: d.freeMb, used_pct: d.usedPct })),
    interfaces: v.interfaces.map((i) => ({ name: i.name, mac: i.mac, ipv4: i.ipv4, ipv6: i.ipv6, ips: i.ips })),
    ips: v.ips, tags: v.tags, notes: v.notes,
  }));
  const env: Record<string, unknown> = {};
  if (opts.generatedAt != null) env.generatedAt = new Date(opts.generatedAt).toISOString();
  env.locale = opts.locale ?? 'fr';
  env.filters = opts.filters ?? null;
  if (opts.sort) env.sort = opts.sort;
  // Groupement (INV-F4.3) : écho seul — les `rows` restent PLATES (le consommateur
  // déduit les groupes depuis host/node/osType/tags).
  env.groupBy = opts.group ?? null;
  env.count = rows.length;
  env.endpoints = [...new Set(vms.map((v) => v.host))].map((id) => ({ id, name: ctx.endpointNames?.[id] ?? id }));
  env.rows = rows;
  return JSON.stringify(env, null, 2);
}

export function invToFormat(fmt: 'txt' | 'csv' | 'json' | 'xls', vms: InvVm[], opts: InvExportOpts = {}): string {
  if (fmt === 'csv') return invToCsv(vms, opts);
  if (fmt === 'json') return invToJson(vms, opts);
  if (fmt === 'xls') return invToSpreadsheetML(vms, opts);
  return invToTxt(vms, opts);
}

// --- Helpers internes --------------------------------------------------------------------

function pad(s: string, n: number): string {
  s = String(s ?? '');
  return s.length >= n ? s : s + ' '.repeat(n - s.length);
}
