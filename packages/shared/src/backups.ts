import type { PbsGuestBackup, PbsTaskCounts } from './pbs.js';
import type { PveBackupFile, PveBackupJob, PveTaskInfo, PveVmResource } from './types.js';

/**
 * Backups PVE natifs (vzdump) — fonctions PURES (piste B1, GitHub #48).
 *
 * Source « dernier backup par VM » = HYBRIDE (décision utilisateur 2026-12-11) :
 * - **âge** = `ctime` du dernier FICHIER de backup du vmid (fiable : survit à
 *   la rotation du log de tâches PVE ; un backup raté ne laisse pas de fichier) ;
 * - **dernier essai** = dernière tâche `vzdump` du vmid dans `/cluster/tasks`
 *   (détecte les échecs sans fichier — limite PVE : les jobs `--all`/pool
 *   laissent `id: ''` → non attribuables, couverts par les fichiers).
 *
 * Le RPO n'est PAS configuré ici : c'est le seuil de la règle d'alarme
 * (`backup_age` op « > » seuil en heures, sentinelle si jamais backupé).
 */

/**
 * Sentinelle « jamais backupé » (heures) pour `backupAgeValue` : une VM sans
 * AUCUN fichier de backup compte comme si son dernier backup datait d'un
 * million d'heures → toute règle `> <RPO raisonnable>` déclenche (pattern
 * `REPLICATION_STALE_SENTINEL_HOURS`).
 */
export const BACKUP_AGE_SENTINEL_HOURS = 1_000_000;

/**
 * Seuil d'ancienneté PARTAGÉ « backup trop vieux » (plan 27 — OVW-B) : la page
 * /backups et les widgets de la vue d'ensemble (hypervision v5) teignent en
 * rouge un guest/cluster dont le dernier backup dépasse ce seuil (48 h).
 * DISTINCT du RPO des règles d'alarme `backup_age` (seuil par règle) et des
 * coupures d'affichage heures/jours de `fmtAge` (unité d'affichage).
 */
export const BACKUP_STALE_HOURS = 48;

/** État de backup d'un guest (calculé par `backupGuestStates`). */
export interface BackupGuestState {
  vmid: number;
  name: string;
  node: string;
  type: 'qemu' | 'lxc';
  /** template PVE — EXCLU du comptage « sans backup » (pas de RPO). */
  isTemplate: boolean;
  /** unix secondes du dernier fichier de backup (ctime max) — null = jamais. */
  lastBackupAtSec: number | null;
  /** taille (octets) du dernier fichier — null si non rapportée. */
  lastBackupSize: number | null;
  /** volid du dernier fichier — null si jamais. */
  lastBackupVolid: string | null;
  /**
   * Dernière tâche vzdump du vmid (log PVE) — `ok` = status 'OK'. Null si
   * aucune tâche dans le log (rétention bornée) ou job `all`/pool (id '').
   */
  lastAttempt: { status: string; ok: boolean; endtimeSec: number } | null;
  /** ids des jobs couvrant ce guest (vmid / all / pool — `jobCoversGuest`). */
  jobIds: string[];
  /**
   * Compteurs des tâches de BACKUP PBS des 30 derniers jours pour ce vmid
   * (lot « Backups : liste + compteurs » — tâches PBS fusionnées dans la
   * table PVE). Null si le guest n'est pas backupé via un PBS supervisé
   * (backups vzdump natifs : pas de compteur PBS).
   */
  pbsRuns30d: PbsTaskCounts | null;
}

/**
 * Extrait le vmid d'un volid de backup. Trois conventions reconnues :
 * - nommage vzdump standard (`vzdump-qemu-101-…` / `vzdump-lxc-101-…`) ;
 * - chemin PBS QEMU (`…/vm/101/…`) ;
 * - chemin PBS LXC (`…/ct/101/…`) — issue #72 (synthèse des guests PBS).
 * Null si non attribuable (le fichier compte mais pas pour une VM).
 */
export function parseBackupVmid(volid: string): number | null {
  const vz = /vzdump-(?:qemu|lxc)-(\d+)-/.exec(volid);
  if (vz) return Number(vz[1]);
  const pbs = /[:/](?:vm|ct)\/(\d+)\//.exec(volid);
  if (pbs) return Number(pbs[1]);
  return null;
}

/** Un job couvre-t-il ce guest ? (vmid exact, `all`, ou pool du guest). */
export function jobCoversGuest(job: PveBackupJob, guest: PveVmResource): boolean {
  if (job.vmid != null) return job.vmid === guest.vmid;
  if (job.all) return true;
  if (job.pool) return guest.pool === job.pool;
  return false;
}

/**
 * Groups de guests PBS → « fichiers » de backup pour la table PVE (issue #72).
 * Pour un storage PVE de type `pbs`, l'API content PVE ne liste RIEN (les
 * fichiers sont sur le serveur PBS) : le serveur PBS supervisé (section `pbs`
 * de clusters.json) devient la source du dernier backup.
 *
 * Le volid suit la convention chemin PBS (`storage:backup/<type>/<id>/…`)
 * reconnue par `parseBackupVmid` (`vm/` et `ct/`) ; `size` = null (les groups
 * PBS ne rapportent pas la taille par guest — colonne « Taille » = N/A).
 */
export function pbsGuestsToBackupFiles(storage: string, guests: PbsGuestBackup[]): PveBackupFile[] {
  return guests.map((g) => ({
    volid: `${storage}:backup/${g.backupType}/${g.backupId}/last`,
    size: g.lastBackupSizeBytes ?? null,
    ctime: g.lastBackupAtSec,
  }));
}

/**
 * Entrée PBS supervisée correspondant à un storage PVE de type `pbs` (issue
 * #72) : hôte de l'URL PBS == champ `server` du storage PVE. Le nom du
 * datastore est appairé APRÈS collecte (datastores PBS). `null` = pas de
 * correspondance → comportement PVE actuel conservé.
 *
 * Parse manuel de l'hôte (pas de `new URL` : lib TS de shared sans DOM/node —
 * package isomorphe server+web).
 */
export function pbsServerForStorage(
  server: string | null | undefined,
  pbs: Array<{ id: string; url: string }>,
): string | null {
  if (server == null || server === '') return null;
  for (const e of pbs) {
    const m = /^https?:\/\/([^/:?#]+)(?::\d+)?(?:[/?#]|$)/i.exec(e.url);
    if (m != null && m[1] === server) return e.id;
  }
  return null;
}

/**
 * Calcule l'état de backup par guest (templates inclus, flagués `isTemplate`).
 * - fichiers : dernier par vmid (ctime max) ; volid non attribuable ignoré ;
 * - tâches vzdump : dernière terminée par vmid (`id` numérique, `endtime`
 *   renseigné) — statut brut conservé (OK ou message d'erreur PVE) ;
 * - jobs : couverture vmid / all / pool (`jobIds`) ;
 * - `pbsRuns` (optionnel, lot « Backups : liste + compteurs ») : compteurs
 *   des tâches de backup PBS 30 j par vmid → `pbsRuns30d` (null si absent).
 */
export function backupGuestStates(
  guests: PveVmResource[],
  files: PveBackupFile[],
  tasks: PveTaskInfo[],
  jobs: PveBackupJob[],
  pbsRuns?: Map<number, PbsTaskCounts> | null,
): BackupGuestState[] {
  // Dernier fichier par vmid (ctime max).
  const byVmid = new Map<number, PveBackupFile>();
  for (const f of files) {
    const vmid = parseBackupVmid(f.volid);
    if (vmid == null) continue;
    const cur = byVmid.get(vmid);
    if (cur == null || (f.ctime ?? 0) > (cur.ctime ?? 0)) byVmid.set(vmid, f);
  }
  // Dernière tâche vzdump terminée par vmid.
  const attempts = new Map<number, { status: string; ok: boolean; endtimeSec: number }>();
  for (const t of tasks) {
    if (t.type !== 'vzdump' || t.id === '' || t.endtime == null) continue;
    const vmid = Number(t.id);
    if (!Number.isFinite(vmid)) continue;
    const cur = attempts.get(vmid);
    if (cur == null || t.endtime > cur.endtimeSec) {
      attempts.set(vmid, { status: t.status, ok: t.status === 'OK', endtimeSec: t.endtime });
    }
  }
  return guests.map((g) => {
    const f = byVmid.get(g.vmid) ?? null;
    return {
      vmid: g.vmid,
      name: g.name,
      node: g.node,
      type: g.type,
      isTemplate: g.template === 1,
      lastBackupAtSec: f?.ctime ?? null,
      lastBackupSize: f?.size ?? null,
      lastBackupVolid: f?.volid ?? null,
      lastAttempt: attempts.get(g.vmid) ?? null,
      jobIds: jobs.filter((j) => jobCoversGuest(j, g)).map((j) => j.id),
      pbsRuns30d: pbsRuns?.get(g.vmid) ?? null,
    };
  });
}

/**
 * `backup_age` (cible vm) — ÂGE (heures) du dernier fichier de backup de la
 * VM ; SENTINELLE `BACKUP_AGE_SENTINEL_HOURS` si jamais backupé. Null si la
 * VM est inconnue des états (données absentes → pas d'échantillon côté engine).
 * Règle typique : op « > » seuil = RPO en heures (ex. 24).
 */
export function backupAgeValue(states: BackupGuestState[], vmid: number, nowMs: number): number | null {
  const s = states.find((x) => x.vmid === vmid);
  if (!s) return null;
  if (s.lastBackupAtSec == null) return BACKUP_AGE_SENTINEL_HOURS;
  return Math.max(0, (nowMs / 1000 - s.lastBackupAtSec) / 3600);
}

/**
 * `backup_coverage` (cible nœud ou cluster) — NOMBRE de guests SANS fichier de
 * backup sur la cible (templates EXCLUS ; `node = null` → tous les nœuds =
 * cluster/endpoint). Règle typique : op « > » seuil 0 (« VMs sans backup »).
 */
export function backupCoverageValue(states: BackupGuestState[], node: string | null): number {
  let count = 0;
  for (const s of states) {
    if (s.isTemplate) continue;
    if (node != null && s.node !== node) continue;
    if (s.lastBackupAtSec == null) count += 1;
  }
  return count;
}

// ---------------------------------------------------------------------------
// Réponse de GET /api/backups (page /backups — piste B1, GitHub #48)
// ---------------------------------------------------------------------------

/** Résumé de couverture backup d'un endpoint (templates exclus). */
export interface BackupSummary {
  /** guests comptés (templates exclus). */
  total: number;
  /** guests avec au moins un fichier de backup. */
  withBackup: number;
  /** guests SANS fichier de backup (« VMs sans backup »). */
  withoutBackup: number;
  /** âge (h) du backup le plus vieux — null si aucun fichier du tout. */
  oldestAgeHours: number | null;
}

/** Données de backups d'un endpoint (indisponible → `available: false`). */
export interface BackupsEndpointData {
  endpointId: string;
  name: string;
  available: boolean;
  /** raison de l'indisponibilité (datastore illisible / endpoint down). */
  error?: string;
  jobs?: PveBackupJob[];
  vms?: BackupGuestState[];
  /** datastores à contenu backup scannés avec succès. */
  storagesScanned?: string[];
  /** instant de la collecte (ms). */
  fetchedAt?: number;
  summary?: BackupSummary;
}

/** Réponse de GET /api/backups (tous les endpoints, en parallèle). */
export interface BackupsResponse {
  endpoints: BackupsEndpointData[];
}