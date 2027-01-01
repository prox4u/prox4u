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

/** Sections dont une lecture peut être incomplète (par exemple un shard en échec). */
export type CephDataSection =
  | 'health'
  | 'checks'
  | 'mons'
  | 'osds'
  | 'pgs'
  | 'pools'
  | 'io'
  | 'nets'
  | 'versions'
  | 'fs'
  | 'rgw';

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

/** Santé v2 : les valeurs absentes restent null, sans changer le contrat legacy. */
export interface CephClusterHealth extends Omit<CephHealth, 'status' | 'osdTotal' | 'osdIn' | 'osdOut' | 'pgTotal'> {
  status: string | null;
  osdTotal: number | null;
  osdIn: number | null;
  osdOut: number | null;
  pgTotal: number | null;
}

/** Monitor corosync/ceph (table `ceph_mon`). */
export interface CephMonRow {
  mon: string;
  rank: number | null;
  /** `null` si le collecteur n'a pas pu déterminer le quorum. */
  inQuorum: boolean | null;
}

/** OSD (table `ceph_osd`) — `host` = hôte PVE porteur (depuis `ceph osd tree`). */
export interface CephOsdRow {
  osd: number;
  host: string | null;
  /** Hôte OSD : champ stable `osd_host_name` ou ancien tag `osd_host`. */
  osdHost?: string | null;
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
  count: number | null;
}

/** Pool rbd/cephfs (table `ceph_pool`). */
export interface CephPoolRow {
  pool: string;
  usedPct: number | null;
  usedBytes: number | null;
  totalBytes: number | null;
  /** Occupation brute Ceph avec replication, conservée pour la traçabilité. */
  rawUsedBytes?: number | null;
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
  mdsCount: number | null;
  status: string | null;
}

/** RGW détecté (table `ceph_rgw`) — section absente si pas d'objet. */
export interface CephRgwRow {
  endpoint: string | null;
  /** Santé RGW propre ; absente = inconnue, jamais héritée du cluster. */
  health?: string | null;
  status?: string | null;
}

/** Payload legacy complet de GET /api/ceph. */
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
  /** Sections incomplètes après un fan-out InfluxDB partiel (v2). */
  incompleteSections?: CephDataSection[];
  /** Métadonnées v2 optionnelles pour les consommateurs typés CephPayload. */
  clusters?: CephClusterPayload[];
  ambiguous?: boolean;
  mode?: CephPayloadMode;
  clusterId?: string | null;
  generatedAt?: number;
  lastSuccessAt?: number | null;
  /** Derniers succès par section, utilisé uniquement pendant la conversion legacy. */
  sectionLastSuccessAt?: Partial<Record<CephDataSection, number>>;
  errors?: string[];
}

/** Une vue isolée d'un FSID Ceph, avec ses sections et son état de collecte. */
export interface CephClusterPayload extends Omit<CephPayload, 'health' | 'clusters' | 'ambiguous' | 'mode' | 'clusterId' | 'generatedAt' | 'lastSuccessAt' | 'sectionLastSuccessAt' | 'errors'> {
  health: CephClusterHealth | null;
  /** FSID Ceph (`cluster_id`), ou `legacy` pour le repli explicitement legacy. */
  clusterId: string;
  /** Collecteur du dernier échantillon ; `collectorNodes` conserve tous les collecteurs. */
  collectorNode: string | null;
  collectorNodes: string[];
  /** Hôte OSD du dernier échantillon ; `osdHosts` conserve tous les hôtes connus. */
  osdHost: string | null;
  osdHosts: string[];
  /** Horodatage de la réponse (ms Unix). */
  generatedAt: number;
  /** Dernier timestamp de collecte connu (ms Unix), `null` si aucun. */
  lastSuccessAt: number | null;
  /** Vrai si aucune donnée ou si le dernier succès dépasse la fenêtre de fraîcheur. */
  stale: boolean;
  /** Erreurs partielles de collecte, sans masquer les autres sections. */
  errors: string[];
  /** Sections incomplètes après un fan-out InfluxDB partiel ; les OK correspondants sont bloqués. */
  incompleteSections?: CephDataSection[];
}

/** Origine du payload v2 : mesures v2, repli legacy, ou absence de données. */
export type CephPayloadMode = 'v2' | 'legacy' | 'empty';

/** Payload de GET /api/ceph/v2 ; les champs legacy restent présents pour la compat. */
export interface CephPayloadV2 extends CephPayload {
  clusters: CephClusterPayload[];
  /** True quand les champs top-level ne peuvent pas désigner un cluster unique. */
  ambiguous: boolean;
  mode: CephPayloadMode;
  /** FSID si un seul cluster, `legacy` pour le repli, `null` si ambigu/absent. */
  clusterId: string | null;
  generatedAt: number;
  lastSuccessAt: number | null;
  errors: string[];
}

export interface CephPayloadV2Options {
  generatedAt?: number;
  source?: CephSource;
  mode?: CephPayloadMode;
  clusterId?: string | null;
  /** Force l’absence de projection top-level, notamment après des lignes non scopées ignorées. */
  ambiguous?: boolean;
  errors?: string[];
  incompleteSections?: CephDataSection[];
}

/** Seuil de fraîcheur d'un collecteur Ceph (fenêtre de lecture de 10 min). */
export const CEPH_STALE_AFTER_MS = 15 * 60 * 1000;

export function cephClusterStale(lastSuccessAt: number | null, now: number, maxAgeMs = CEPH_STALE_AFTER_MS): boolean {
  return lastSuccessAt == null || now - lastSuccessAt > maxAgeMs;
}

function emptyCephSections(): Omit<CephPayload, 'source'> {
  return {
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

/** Payload vide legacy (source `empty`) — contrat historique inchangé. */
export function emptyCephPayload(): CephPayload {
  return { source: 'empty', ...emptyCephSections() };
}

/** Cluster vide, notamment utilisé pour marquer un repli `legacy`. */
export function emptyCephClusterPayload(clusterId: string, generatedAt = Date.now(), stale = true): CephClusterPayload {
  return {
    ...emptyCephSections(),
    source: 'empty',
    clusterId,
    collectorNode: null,
    collectorNodes: [],
    osdHost: null,
    osdHosts: [],
    generatedAt,
    lastSuccessAt: null,
    stale,
    errors: [],
  };
}

/** Payload v2 vide, avec un repli legacy explicite et non ambigu. */
export function emptyCephPayloadV2(generatedAt = Date.now()): CephPayloadV2 {
  return {
    ...emptyCephPayload(),
    clusters: [emptyCephClusterPayload('legacy', generatedAt)],
    ambiguous: false,
    mode: 'empty',
    clusterId: 'legacy',
    generatedAt,
    lastSuccessAt: null,
    errors: [],
  };
}

/**
 * Un OK Ceph ne peut être conclu que si tous les compteurs sont des entiers
 * positifs/cohérents. Les zéros issues d'un ancien défaut de normalisation ne
 * doivent donc pas redevenir un faux OK dans une projection ou une alarme.
 */
export function cephHealthCountersComplete(health: {
  osdTotal: number | null;
  osdIn: number | null;
  osdOut: number | null;
  pgTotal: number | null;
} | null): boolean {
  if (!health) return false;
  const counters: unknown[] = [health.osdTotal, health.osdIn, health.osdOut, health.pgTotal];
  if (counters.some((value) => typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value))) {
    return false;
  }
  const osdTotal = health.osdTotal as number;
  const osdIn = health.osdIn as number;
  const osdOut = health.osdOut as number;
  const pgTotal = health.pgTotal as number;
  return osdTotal > 0 && pgTotal > 0 && osdIn >= 0 && osdOut >= 0 && osdIn + osdOut === osdTotal;
}

/**
 * Projection du contrat legacy. Si une valeur numérique v2 est inconnue, le
 * top-level legacy est masqué plutôt que de fabriquer un zéro ; clusters[] garde
 * la valeur null et les autres sections restent disponibles.
 */
export function cephClusterHealthToLegacy(health: CephClusterHealth | null): CephHealth | null {
  if (!health || health.status == null || health.osdTotal == null || health.osdIn == null ||
      health.osdOut == null || health.pgTotal == null || !cephHealthCountersComplete(health)) return null;
  if (health.status.toUpperCase() === 'HEALTH_OK' && health.checks.length > 0) return null;
  return {
    status: health.status,
    checks: health.checks,
    flags: health.flags,
    osdTotal: health.osdTotal,
    osdIn: health.osdIn,
    osdOut: health.osdOut,
    pgTotal: health.pgTotal,
    usagePct: health.usagePct,
    time: health.time,
  };
}

/**
 * Construit la vue top-level sans jamais choisir arbitrairement un cluster.
 * Un seul cluster est mirroré dans les champs legacy ; plusieurs clusters donnent
 * `health=null`, tableaux vides et `ambiguous=true`, tout en conservant clusters[].
 * Un cluster `unknown` (cluster_id absent) est également rendu ambigu.
 */
export function buildCephPayloadV2(
  clusters: CephClusterPayload[],
  options: CephPayloadV2Options = {},
): CephPayloadV2 {
  const generatedAt = options.generatedAt ?? Date.now();
  const hasUnknownCluster = clusters.some((cluster) => cluster.clusterId === 'unknown');
  const forceAmbiguous = options.ambiguous === true;
  const selected = !forceAmbiguous && clusters.length === 1 && !hasUnknownCluster ? clusters[0] : null;
  const lastSuccessAt = clusters.reduce<number | null>((latest, cluster) => {
    if (cluster.lastSuccessAt == null) return latest;
    return latest == null ? cluster.lastSuccessAt : Math.max(latest, cluster.lastSuccessAt);
  }, null);
  const inferredSource: CephSource = clusters.some((cluster) => cluster.source === 'influx') ? 'influx' : 'empty';
  const inferredMode: CephPayloadMode = clusters.length === 0
    ? 'empty'
    : selected?.clusterId === 'legacy'
      ? (inferredSource === 'empty' ? 'empty' : 'legacy')
      : 'v2';
  // Les champs top-level sont la projection du cluster sélectionné. Les marqueurs
  // d'un autre FSID ne doivent pas contaminer cette projection ; les marqueurs
  // globaux de lecture restent explicites quand aucun cluster n'est sélectionné.
  const incompleteSections = [...new Set([
    ...(options.incompleteSections ?? []),
    ...(selected?.incompleteSections ?? []),
  ])].sort();
  const selectedHealth = selected?.health == null ? null : {
    ...selected.health,
    status: selected.health.status?.toUpperCase() === 'HEALTH_OK' &&
      (selected.stale || selected.incompleteSections?.includes('health') || selected.incompleteSections?.includes('checks'))
      ? null
      : selected.health.status,
  };
  const requestedClusterId = options.clusterId?.trim();
  const clusterId = requestedClusterId === 'unknown' || requestedClusterId === ''
    ? null
    : options.clusterId !== undefined
      ? options.clusterId
      : selected?.clusterId ?? null;
  return {
    source: options.source ?? inferredSource,
    health: cephClusterHealthToLegacy(selectedHealth),
    mons: selected?.mons ?? [],
    osds: selected?.osds ?? [],
    pgs: selected?.pgs ?? [],
    pools: selected?.pools ?? [],
    io: selected?.io ?? [],
    nets: selected?.nets ?? [],
    versions: selected?.versions ?? [],
    fs: selected?.fs ?? [],
    rgw: selected?.rgw ?? [],
    clusters,
    ambiguous: options.ambiguous ?? (clusters.length > 1 || hasUnknownCluster),
    mode: options.mode ?? inferredMode,
    clusterId,
    generatedAt,
    lastSuccessAt,
    errors: [...(options.errors ?? [])],
    ...(incompleteSections.length > 0 ? { incompleteSections } : {}),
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
 *  perte de redondance ; incomplete/down/stuck = perte de données).
 *
 * Les états Ceph sont une liste de jetons séparés par `+`. Une correspondance
 * par sous-chaîne peut transformer un état futur ou mal formé
 * (`notactive+clean`, `active+cleanish`) en faux OK. On ne conclut donc `ok`
 * qu'après avoir validé chaque jeton ; tout jeton inconnu reste `unknown`. */
export function cephPgTone(state: string): CephTone {
  const normalized = state.trim().toLowerCase();
  if (!normalized) return 'unknown';
  const tokens = normalized.split('+');
  if (tokens.some((token) => token.length === 0)) return 'unknown';
  const critical = new Set(['incomplete', 'down', 'stuck', 'peered', 'peering']);
  const warning = new Set([
    'degraded', 'misplaced', 'remapped', 'backfill', 'backfill_wait',
    'backfill_toofull', 'recovery', 'recovering', 'undersized',
  ]);
  // Ces états de maintenance ne changent pas la redondance lorsque active+clean
  // est présent. Les autres états connus ou futurs restent volontairement
  // inconnus plutôt que d'inventer un OK.
  const maintenance = new Set(['scrubbing', 'deep', 'snaptrim', 'snaptrim_wait']);
  if (tokens.some((token) => critical.has(token) || token.startsWith('stuck_'))) return 'crit';
  if (tokens.some((token) => warning.has(token) || token.startsWith('backfill_') || token.startsWith('recover'))) return 'warn';
  const known = new Set(['active', 'clean', ...maintenance]);
  if (tokens.includes('active') && tokens.includes('clean') && tokens.every((token) => known.has(token))) return 'ok';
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

/** Historique v2 d'un FSID isolé ; aucun AVG inter-clusters. */
export interface CephClusterHistoryResponse extends CephHistoryResponse {
  clusterId: string;
  errors: string[];
}

/** Réponse v2 : un cluster mirroré, ou clusters[] si plusieurs FSID sont demandés. */
export interface CephHistoryResponseV2 extends CephHistoryResponse {
  clusterId: string | null;
  clusters: CephClusterHistoryResponse[];
  ambiguous: boolean;
  errors: string[];
}
