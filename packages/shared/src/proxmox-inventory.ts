import { csvCell } from './chargeback.js';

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
export function fmtSize(mb: number): string {
  if (mb >= 1024 * 1024) return `${(mb / (1024 * 1024)).toFixed(2)} To`;
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} Go`;
  return `${Math.round(mb)} Mo`;
}

const STATUS_ORDER: Record<string, number> = { running: 0, paused: 1, stopped: 2, unknown: 3 };

/** Recherche globale + filtres colonne (nœud/type/état + plages CPU/RAM/volume). */
export function filterInvRows(vms: InvVm[], f: InvFilter): InvVm[] {
  const q = f.search.trim().toLowerCase();
  return vms.filter((v) => {
    if (f.node && v.node !== f.node) return false;
    if (f.type && v.type !== f.type) return false;
    if (f.status && v.status !== f.status) return false;
    if (f.agent) {
      const state = v.agentActive === null ? 'na' : v.agentActive ? 'active' : 'down';
      if (state !== f.agent) return false;
    }
    if (f.cpuMin != null && (v.cpuPct ?? 0) < f.cpuMin) return false;
    if (f.cpuMax != null && (v.cpuPct ?? 0) > f.cpuMax) return false;
    if (f.ramMin != null && (v.ramUsedMb ?? 0) < f.ramMin) return false;
    if (f.ramMax != null && (v.ramUsedMb ?? 0) > f.ramMax) return false;
    const disk = invTotalDiskMb(v) ?? 0;
    if (f.diskMin != null && disk < f.diskMin) return false;
    if (f.diskMax != null && disk > f.diskMax) return false;
    if (q) {
      const hay = [
        v.name, v.hostname ?? '', String(v.vmid), v.node, v.type, v.status,
        v.osType ?? '', v.osPretty ?? '', v.osKernel ?? '', v.osArch ?? '',
        ...v.ips, ...v.tags, v.notes ?? '',
      ].join(' ').toLowerCase();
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

function diskStr(d: InvDisk): string {
  return `${d.mountpoint} ${Math.round(d.usedMb ?? 0)}/${Math.round(d.totalMb ?? 0)}Mo (${Math.round(d.usedPct ?? 0)}%)`;
}
function ifaceStr(i: InvInterface): string {
  return `${i.name} ${i.mac ?? ''} ${(i.ips.join(', ') || '')}`.replace(/\s+/g, ' ').trim();
}

/**
 * Cellule numérique pour Excel FR (INV-A E2 — lot 1) : virgule décimale, cellule
 * **vide** si null (plus de `N/A` dans les colonnes numériques — Excel FR : séparateur
 * `;`, décimale `,`). Les valeurs arrivent déjà `round1` du serveur (≤ 1 décimale).
 */
function numCell(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return '';
  return String(v).replace('.', ',');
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

/** TXT : tableau aligné + bloc détail par VM. */
export function invToTxt(vms: InvVm[]): string {
  const L: string[] = [];
  L.push(`INVENTAIRE PROXMOX — ${vms.length} VM(s)`);
  L.push('='.repeat(78));
  L.push(' VMID  Nœud         Type  État      CPU%  RAM used/all (Mo)  Nom');
  L.push('-'.repeat(78));
  for (const v of [...vms].sort((a, b) => a.node.localeCompare(b.node) || a.vmid - b.vmid)) {
    const ram = v.ramAllocMb != null ? `${Math.round(v.ramUsedMb ?? 0)}/${Math.round(v.ramAllocMb)}` : NA;
    const cpu = v.cpuPct != null ? v.cpuPct.toFixed(1) : NA;
    L.push(`${String(v.vmid).padStart(5)}  ${pad(v.node, 10)} ${pad(v.type, 5)} ${pad(v.status || '?', 8)} ${cpu.padStart(5)} ${ram.padStart(18)}  ${v.name || v.vmid}`);
  }
  L.push('');
  for (const v of [...vms].sort((a, b) => a.node.localeCompare(b.node) || a.vmid - b.vmid)) {
    L.push(`[${v.vmid}] ${v.name || v.vmid} — ${v.node} (${v.type}, ${v.status || '?'})`);
    if (v.hostname) L.push(`    Hôte     : ${v.hostname}`);
    L.push(`    OS       : ${osDisplay(v)}${v.osArch ? `  [${v.osArch}]` : ''}${v.osKernel ? `  [noyau ${v.osKernel}]` : ''}`);
    if (v.uptimeS != null) L.push(`    Uptime   : ${fmtUptime(v.uptimeS)}`);
    if (v.disks.length) {
      L.push('    Disques  :');
      for (const d of v.disks) L.push(`       ${pad(d.mountpoint, 12)} ${fmtSize(d.usedMb ?? 0)} / ${fmtSize(d.totalMb ?? 0)} (${Math.round(d.usedPct ?? 0)}%)  ${d.dev ?? ''}`);
    }
    if (v.interfaces.length) {
      L.push('    Réseaux  :');
      for (const i of v.interfaces) L.push(`       ${pad(i.name, 8)} ${pad(i.mac ?? '?', 14)} ${pad('', 5)} ${i.ips.join(', ') || NA}`);
    }
    if (v.tags.length) L.push(`    Tags     : ${v.tags.join(', ')}`);
    if (v.notes) L.push(`    Notes    : ${v.notes}`);
    L.push('');
  }
  return L.join('\n');
}

/** Options d'export (INV-A E4 — lot 1) : la colonne « Host » affiche le NOM d'endpoint. */
export interface InvExportOpts {
  /** endpoint id → nom d'endpoint (depuis `ProxmoxInventoryEndpoint.endpointName`). */
  endpointNames?: Record<string, string>;
}

/** CSV : séparateur `;`, UTF-8 BOM (Excel), multi-valeurs `|`, cellules anti-injection (csvCell — S5.4),
 *  nombres Excel FR : virgule décimale + cellule vide si null (INV-A E2 — lot 1).
 *  Colonne « Agent » + nom d'endpoint (INV-A E4 — lot 1). */
export function invToCsv(vms: InvVm[], opts: InvExportOpts = {}): string {
  const header = ['Nom', "Nom d'hôte", 'VMID', 'Host', 'Nœud', 'Type', 'État', 'Agent', 'OS', 'Noyau', 'Arch', 'CPU (cœurs)', 'CPU (%)',
    'RAM all. (Mo)', 'RAM used (Mo)', 'RAM (%)', 'Uptime (s)', 'Uptime', 'Disques', 'Interfaces', 'IPs',
    'Tags', 'Notes', 'Template'];
  const lines = [header.map(csvCell).join(';')];
  for (const v of vms) {
    lines.push([
      v.name, v.hostname, v.vmid, opts.endpointNames?.[v.host] ?? v.host, v.node, v.type, v.status,
      v.agentActive == null ? NA : v.agentActive ? 'actif' : 'inactif',
      osDisplay(v), v.osKernel, v.osArch,
      v.cpuCores, numCell(v.cpuPct), numCell(v.ramAllocMb), numCell(v.ramUsedMb), numCell(v.ramUsedPct),
      v.uptimeS == null ? '' : numCell(Math.round(v.uptimeS)), fmtUptime(v.uptimeS),
      v.disks.map(diskStr).join('|') || NA,
      v.interfaces.map(ifaceStr).join('|') || NA,
      v.ips.join('|') || NA,
      v.tags.join('|') || NA, v.notes, v.template ? 'oui' : 'non',
    ].map((x) => csvCell(x ?? NA)).join(';'));
  }
  return '\ufeff' + lines.join('\r\n');
}

/** JSON : structure hiérarchique (objets imbriqués disques/interfaces/IPs). */
export function invToJson(vms: InvVm[]): string {
  const out = vms.map((v) => ({
    name: v.name, hostname: v.hostname, vmid: v.vmid, host: v.host, node: v.node, type: v.type,
    status: v.status, template: v.template,
    os: { family: v.osType, name: v.osPretty, kernel: v.osKernel, arch: v.osArch },
    cpu: { cores: v.cpuCores, usage_pct: v.cpuPct },
    ram: { allocated_mb: v.ramAllocMb, used_mb: v.ramUsedMb, used_pct: v.ramUsedPct },
    uptime_s: v.uptimeS,
    disks: v.disks.map((d) => ({ mountpoint: d.mountpoint, dev: d.dev, total_mb: d.totalMb, used_mb: d.usedMb, free_mb: d.freeMb, used_pct: d.usedPct })),
    interfaces: v.interfaces.map((i) => ({ name: i.name, mac: i.mac, ipv4: i.ipv4, ipv6: i.ipv6, ips: i.ips })),
    ips: v.ips, tags: v.tags, notes: v.notes,
  }));
  return JSON.stringify(out, null, 2);
}

export function invToFormat(fmt: 'txt' | 'csv' | 'json', vms: InvVm[], opts: InvExportOpts = {}): string {
  if (fmt === 'csv') return invToCsv(vms, opts);
  if (fmt === 'json') return invToJson(vms);
  return invToTxt(vms);
}

// --- Helpers internes --------------------------------------------------------------------

function pad(s: string, n: number): string {
  s = String(s ?? '');
  return s.length >= n ? s : s + ' '.repeat(n - s.length);
}
