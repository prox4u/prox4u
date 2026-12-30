/**
 * Module Ceph (issue GitHub #8 — Phase 1B) — types partagés du payload servi par
 * GET /api/ceph et helpers purs (tons/sévérités) consommés par le web.
 *
 * Source : tables InfluxDB écrites par le script Telegraf exec
 * `prox4u-telegraf-ceph.sh` (CLI `ceph` sur le nœud mon — aucun exporter mgr,
 * aucun changement côté cluster Proxmox). Chaque section est optionnelle :
 * une table absente (CephFS/RGW non déployés, collecte pas lancée) simply ne
 * renseigne pas la section — l'UI masque alors le bloc correspondant.
 */

/** Source d'une vue Ceph : données InfluxDB fraîches ou rien du tout. */
export type CephSource = 'influx' | 'empty';

/** Sévérités normalisées pour les badges/teintes UI. */
export type CephTone = 'ok' | 'warn' | 'crit' | 'unknown';

/** Un check de `ceph health detail` (code + sévérité + résumé). */
export interface CephHealthCheck {
  code: string;
  severity: 'warn' | 'err';
  summary: string;
}

/** Santé globale du cluster Ceph (table `ceph_health`). */
export interface CephHealth {
  /** HEALTH_OK / HEALTH_WARN / HEALTH_ERR (brut Ceph). */
  status: string;
  checks: CephHealthCheck[];
  /** Flags d'entretien (noout, norebalance…) — vide si aucun. */
  flags: string[];
  osdTotal: number;
  osdIn: number;
  osdOut: number;
  pgTotal: number;
  /** Usage du cluster (pourcent) — `null` si non exposé. */
  usagePct: number | null;
  time: number | null;
}

/** Monitor corosync/ceph (table `ceph_mon`). */
export interface CephMonRow {
  mon: string;
  rank: number;
  inQuorum: boolean;
}

/** OSD (table `ceph_osd`) — `host` = hôte PVE porteur (depuis `ceph osd tree`). */
export interface CephOsdRow {
  osd: number;
  host: string | null;
  /** Usage du disque OSD (pourcent) — `null` si non exposé. */
  usagePct: number | null;
  /** Poids CRUSH (TB normalisés). */
  weight: number | null;
  /** État votequorum OSD : in/out. */
  state: 'in' | 'out' | 'unknown';
  /** up/down (daemon vivant). */
  up: boolean | null;
  /** Latences commit/apply (ms) depuis `ceph osd perf` — `null` si absentes. */
  commitMs: number | null;
  applyMs: number | null;
}

/** PG par état (table `ceph_pg`). */
export interface CephPgRow {
  state: string;
  count: number;
}

/** Pool rbd/cephfs (table `ceph_pool`). */
export interface CephPoolRow {
  pool: string;
  usedPct: number | null;
  usedBytes: number | null;
  totalBytes: number | null;
  /** Nb d'objets du pool (ceph df detail) — null si absent. */
  objects: number | null;
  /** Quota objets (0/null = pas de quota) — null si absent. */
  quotaMaxObjects: number | null;
  /** Quota octets (0/null = pas de quota) — null si absent. */
  quotaMaxBytes: number | null;
}

/** I/O clients par pool (table `ceph_io`, échantillonné — pas de débit natif). */
export interface CephIoRow {
  pool: string;
  readBps: number | null;
  writeBps: number | null;
  opsPerSec: number | null;
}

/** Réseau public/cluster configuré (table `ceph_net`). */
export interface CephNetRow {
  scope: 'public' | 'cluster';
  network: string;
  node: string | null;
}

/** Version d'un composant (table `ceph_ver`). */
export interface CephVerRow {
  component: string;
  version: string;
}

/** CephFS (table `ceph_fs`) — section absente si pas de filesystem. */
export interface CephFsRow {
  fs: string;
  mdsCount: number;
  status: string;
}

/** RGW détecté (table `ceph_rgw`) — section absente si pas d'objet. */
export interface CephRgwRow {
  endpoint: string;
}

/** Payload complet de GET /api/ceph. */
export interface CephPayload {
  source: CephSource;
  health: CephHealth | null;
  mons: CephMonRow[];
  osds: CephOsdRow[];
  pgs: CephPgRow[];
  pools: CephPoolRow[];
  io: CephIoRow[];
  nets: CephNetRow[];
  versions: CephVerRow[];
  fs: CephFsRow[];
  rgw: CephRgwRow[];
}

/** Payload vide (source `empty`) — repli propre quand rien n'est collecté. */
export function emptyCephPayload(): CephPayload {
  return {
    source: 'empty',
    health: null,
    mons: [],
    osds: [],
    pgs: [],
    pools: [],
    io: [],
    nets: [],
    versions: [],
    fs: [],
    rgw: [],
  };
}

/** Ton d'un statut HEALTH_OK/WARN/ERR (inconnu → `unknown`, jamais un faux ok). */
export function cephHealthTone(status: string | null | undefined): CephTone {
  const s = (status ?? '').toUpperCase();
  if (s === 'HEALTH_OK') return 'ok';
  if (s === 'HEALTH_WARN') return 'warn';
  if (s === 'HEALTH_ERR') return 'crit';
  return 'unknown';
}

/** Ton d'un usage OSD/datastore — mêmes seuils que l'alerte `disk-high` (80/90). */
export function cephUsageTone(usagePct: number | null | undefined): CephTone {
  if (usagePct == null) return 'unknown';
  if (usagePct >= 90) return 'crit';
  if (usagePct >= 80) return 'warn';
  return 'ok';
}

/** Sévérité d'un état PG (Ceph : active+clean = sain ; degraded/misplaced =
 *  perte de redondance ; incomplete/down/stuck = perte de données). */
export function cephPgTone(state: string): CephTone {
  const s = state.toLowerCase();
  // Crit d'abord : « active+clean+degraded » contient « active+clean » — le sain
  // ne peut être conclu qu'après avoir écarté les états dégradés/critiques.
  if (s.includes('incomplete') || s.includes('down') || s.includes('stuck') || s.includes('peered') || s.includes('peering')) return 'crit';
  if (s.includes('degraded') || s.includes('misplaced') || s.includes('backfill') || s.includes('recovery')) return 'warn';
  if (s.includes('active+clean')) return 'ok';
  return 'unknown';
}

/** Ton d'un OSD : out/down = crit ; usage élevé = warn/crit ; sinon ok. */
export function cephOsdTone(row: Pick<CephOsdRow, 'state' | 'up' | 'usagePct'>): CephTone {
  if (row.state === 'out' || row.up === false) return 'crit';
  const usage = cephUsageTone(row.usagePct);
  return usage === 'unknown' ? 'unknown' : usage;
}
/** Point d'historique d'usage Ceph (date_bin — route /api/ceph-history). */
export interface CephHistoryPoint {
  t: number;
  usagePct: number | null;
  osdTotal: number | null;
  pgTotal: number | null;
}

/** Série d'historique d'un pool (usage % par bin). */
export interface CephPoolHistorySeries {
  pool: string;
  points: { t: number; usedPct: number | null }[];
}

/** Réponse GET /api/ceph-history (point C — tendance Ceph). */
export interface CephHistoryResponse {
  days: number;
  binMs: number;
  generatedAt: number;
  health: CephHistoryPoint[];
  pools: CephPoolHistorySeries[];
}
