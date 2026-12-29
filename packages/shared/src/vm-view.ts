import type { TimelineEvent } from './timeline.js';
import type { VmPressure, VmSummary } from './types';
import { csvCell } from './chargeback.js';

/**
 * Vue des VMs (plugin vm-view) — groupement/filtrage/tri purs,
 * même pattern que storage-inventory / network-inventory.
 */

export interface VmViewFilter {
  node: string | 'all';
  status: 'all' | 'running' | 'stopped' | 'paused' | 'unknown';
  type: 'all' | 'qemu' | 'lxc';
  /**
   * VMS-B (B1) — filtre cluster : id d'endpoint (`'all'`/undefined = tous les
   * clusters). Appliqué uniquement par `filterVmRowsWithEp` (les lignes portent
   * leur endpoint) ; ignoré par `filterVmRows` (pas de contexte endpoint).
   */
  cluster?: string | 'all';
}

export const DEFAULT_VM_FILTER: VmViewFilter = { node: 'all', status: 'all', type: 'all', cluster: 'all' };

export type VmSortKey =
  | 'name' | 'vmid' | 'node' | 'type' | 'status' | 'cpuPct' | 'memBytes' | 'diskBytes' | 'agentActive'
  // VMS-D1 (plan 51) — nouvelles colonnes triables (données DÉJÀ collectées du
  // snapshot : IP, tags, pool, OS, uptime, plus vieux snapshot, PSI pire, cœurs).
  | 'ip' | 'tags' | 'pool' | 'os' | 'uptimeSec' | 'oldestSnapshot' | 'psiWorst' | 'cpuAllocCores'
  // 63 lot 1b — colonne HA (état collecté lot 0, `/cluster/ha/resources`).
  | 'haState';
export type VmSortDir = 'asc' | 'desc';

/**
 * Ligne de tableau VM **avec son endpoint** (19.1 — identité complète) : un vmid
 * n'existe qu'au sein d'un endpoint ; les lignes du tableau et la sélection du
 * détail portent `(endpointId, vmid)`, jamais le vmid seul (bug V1/V2).
 */
export interface VmRowEntry {
  vm: VmSummary;
  endpointId: string;
}

/**
 * VMS-B (B3) — analyse d'une requête de recherche : jetons à préfixe
 * `tag:` / `node:` / `ip:` / `status:` (valeur = suite du jeton, minuscules)
 * + texte libre (jetons restants, minuscules, joints par des espaces).
 * Un préfixe sans valeur (`tag:` seul) est ignoré.
 */
export interface ParsedVmSearch {
  text: string;
  tag?: string;
  node?: string;
  ip?: string;
  status?: string;
}

const SEARCH_PREFIX_RE = /^(tag|node|ip|status):(.*)$/;

/** Découpe `tag:`/`node:`/`ip:`/`status:` du texte libre (insensible à la casse). */
export function parseVmSearch(query: string): ParsedVmSearch {
  const out: ParsedVmSearch = { text: '' };
  const textParts: string[] = [];
  for (const tok of query.trim().toLowerCase().split(/\s+/)) {
    if (!tok) continue;
    const m = SEARCH_PREFIX_RE.exec(tok);
    if (m) {
      // Préfixe connu : valeur = suite du jeton ; préfixe sans valeur
      // (« tag: » seul, état de frappe en cours) → jeton ignoré.
      if (m[1] === 'tag' && m[2]) out.tag = m[2];
      else if (m[1] === 'node' && m[2]) out.node = m[2];
      else if (m[1] === 'ip' && m[2]) out.ip = m[2];
      else if (m[1] === 'status' && m[2]) out.status = m[2];
      continue;
    }
    textParts.push(tok);
  }
  out.text = textParts.join(' ');
  return out;
}

/**
 * Texte libre : sous-chaîne sur nom / nœud / nom d'hôte / pool / IP / tags /
 * statut ; vmid en correspondance EXACTE (comportement V1 — « 20 » ne matche
 * pas 200). VMS-B étend la recherche au nœud, hostname, pool, IP, tags, statut.
 */
function vmTextMatch(v: VmSummary, text: string): boolean {
  if (v.name.toLowerCase().includes(text)) return true;
  if (String(v.vmid) === text) return true;
  if (v.node.toLowerCase().includes(text)) return true;
  if (v.hostname && v.hostname.toLowerCase().includes(text)) return true;
  if (v.pool && v.pool.toLowerCase().includes(text)) return true;
  if (v.status.includes(text)) return true;
  if ((v.ipAddresses ?? []).some((ip) => ip.toLowerCase().includes(text))) return true;
  if ((v.tags ?? []).some((t) => t.toLowerCase().includes(text))) return true;
  return false;
}

/**
 * Filtre brut sur une VM (cœur partagé — add-only, 19.1 + VMS-B) : filtres
 * structurés nœud/statut/type + recherche `parseVmSearch` (préfixes AND entre
 * eux, texte libre en plus).
 */
function matchVm(v: VmSummary, parsed: ParsedVmSearch, filter: VmViewFilter): boolean {
  if (filter.node !== 'all' && v.node !== filter.node) return false;
  if (filter.status !== 'all' && v.status !== filter.status) return false;
  if (filter.type !== 'all' && v.type !== filter.type) return false;
  // Déstructuration : le narrowing des optionnels survit dans les fermetures.
  const { tag, node: nodePfx, ip, status } = parsed;
  if (tag && !(v.tags ?? []).some((t) => t.toLowerCase() === tag)) return false;
  if (nodePfx && !v.node.toLowerCase().startsWith(nodePfx)) return false;
  if (ip && !(v.ipAddresses ?? []).some((x) => x.toLowerCase().startsWith(ip))) return false;
  if (status && v.status !== status) return false;
  if (parsed.text && !vmTextMatch(v, parsed.text)) return false;
  return true;
}

/** Recherche (VMS-B étendue — voir `parseVmSearch`) + filtres nœud/statut/type. */
export function filterVmRows(vms: VmSummary[], query: string, filter: VmViewFilter): VmSummary[] {
  const parsed = parseVmSearch(query);
  return vms.filter((v) => matchVm(v, parsed, filter));
}

/**
 * Variante **endpoint-aware** du filtre (19.1/V2) : filtre/trie des lignes
 * `{ vm, endpointId }` SANS jointure par vmid — deux clusters avec le vmid 100
 * produisent deux lignes distinctes (l'ancienne jointure `byVmid` les écrasait).
 * VMS-B (B1) : applique aussi `filter.cluster` (id d'endpoint).
 */
export function filterVmRowsWithEp<T extends { vm: VmSummary; endpointId: string }>(rows: T[], query: string, filter: VmViewFilter): T[] {
  const parsed = parseVmSearch(query);
  return rows.filter((r) => {
    if (filter.cluster !== undefined && filter.cluster !== 'all' && r.endpointId !== filter.cluster) return false;
    return matchVm(r.vm, parsed, filter);
  });
}

/**
 * Toutes les lignes correspondant à un vmid (19.1/V1) — détection d'ambiguïté
 * des liens legacy `?vm=<vmid>` : plus d'une correspondance → choix explicite
 * au lieu d'ouvrir la première trouvée.
 */
export function findVmMatches(rows: VmRowEntry[], vmid: number): VmRowEntry[] {
  return rows.filter((r) => r.vm.vmid === vmid);
}

/** Ordre d'affichage des statuts (le plus « vivant » d'abord). */
const STATUS_ORDER: Record<VmSummary['status'], number> = { running: 0, paused: 1, stopped: 2, unknown: 3 };

/**
 * Cœur du tri (add-only, 19.1) — partagé entre `sortVmRows` et
 * `sortVmRowsWithEp` (variante endpoint-aware). Tri stable ; les valeurs null
 * (diskBytes) restent en fin de liste quel que soit le sens.
 */
function cmpVm(a: VmSummary, b: VmSummary, key: VmSortKey, dir: VmSortDir): number {
  const sign = dir === 'asc' ? 1 : -1;
    // 63 lot 1b — HA : rang started < stopped ; null/unknown EN BAS quel que soit le sens.
    if (key === 'haState') {
      const rank = (v: VmSummary) => (v.haState === 'started' ? 0 : v.haState === 'stopped' ? 1 : null);
      const an = rank(a);
      const bn = rank(b);
      if (an !== bn) return an == null ? 1 : bn == null ? -1 : (an - bn) * sign;
      return a.vmid - b.vmid;
    }
    // Cas particulier diskBytes : le « nulls last » s'applique APRÈS le sens du tri.
    if (key === 'diskBytes') {
      const an = a.diskBytes == null;
      const bn = b.diskBytes == null;
      if (an !== bn) return an ? 1 : -1;
      if (an && bn) return a.vmid - b.vmid;
      const cmp = (a.diskBytes! - b.diskBytes!) * sign;
      return cmp !== 0 ? cmp : a.vmid - b.vmid;
    }
    // agentActive : inactif (false, critique) d'abord en asc · nulls last quel que soit le sens.
    if (key === 'agentActive') {
      const an = a.agentActive === null;
      const bn = b.agentActive === null;
      if (an !== bn) return an ? 1 : -1;
      if (an && bn) return a.vmid - b.vmid;
      const rank = (x: boolean) => (x ? 1 : 0); // false (inactif) < true (actif)
      const cmp = (rank(a.agentActive!) - rank(b.agentActive!)) * sign;
      return cmp !== 0 ? cmp : a.vmid - b.vmid;
    }
    // VMS-D1 (plan 51) — clés NUMÉRIQUES nulls-last : uptimeSec (null si arrêtée),
    // oldestSnapshot (null/absent si pas de snapshot), psiWorst (null sans PSI).
    // Le « nulls last » s'applique APRÈS le sens du tri (même contrat que diskBytes).
    if (key === 'uptimeSec' || key === 'oldestSnapshot' || key === 'psiWorst') {
      const av = key === 'uptimeSec' ? a.uptimeSec : key === 'oldestSnapshot' ? a.oldestSnapshotAgeDays : psiWorstOf(a.pressure);
      const bv = key === 'uptimeSec' ? b.uptimeSec : key === 'oldestSnapshot' ? b.oldestSnapshotAgeDays : psiWorstOf(b.pressure);
      const an = av == null;
      const bn = bv == null;
      if (an !== bn) return an ? 1 : -1;
      if (an && bn) return a.vmid - b.vmid;
      const cmp = (av! - bv!) * sign;
      return cmp !== 0 ? cmp : a.vmid - b.vmid;
    }
    // VMS-D1 — clés TEXTUELLES « vides en dernier » : ip (1ʳᵉ adresse), tags (joint),
    // pool, os (null si config indisponible). Chaîne vide = inconnu → en fin de liste.
    if (key === 'ip' || key === 'tags' || key === 'pool' || key === 'os') {
      const txt = (v: VmSummary) =>
        key === 'ip'
          ? v.ipAddresses[0] ?? ''
          : key === 'tags'
            ? (v.tags ?? []).join(',')
            : key === 'pool'
              ? v.pool ?? ''
              : v.os ?? '';
      const av = txt(a);
      const bv = txt(b);
      const an = av === '';
      const bn = bv === '';
      if (an !== bn) return an ? 1 : -1;
      if (an && bn) return a.vmid - b.vmid;
      const cmp = av.localeCompare(bv) * sign;
      return cmp !== 0 ? cmp : a.vmid - b.vmid;
    }
    let cmp: number;
    switch (key) {
      case 'name':
        cmp = a.name.localeCompare(b.name);
        break;
      case 'vmid':
        cmp = a.vmid - b.vmid;
        break;
      case 'node':
        cmp = a.node.localeCompare(b.node);
        break;
      case 'type':
        cmp = a.type.localeCompare(b.type);
        break;
      case 'status':
        cmp = STATUS_ORDER[a.status] - STATUS_ORDER[b.status];
        break;
      case 'cpuPct':
        cmp = a.cpuPct - b.cpuPct;
        break;
      case 'memBytes':
        cmp = a.memBytes - b.memBytes;
        break;
      case 'cpuAllocCores': // VMS-D1 — 0 = inconnu (tri numérique brut, documenté).
        cmp = a.cpuAllocCores - b.cpuAllocCores;
        break;
    }
    if (cmp === 0) cmp = a.vmid - b.vmid; // dédoublonnage déterministe
    return cmp * sign;
}

/** Tri stable ; les valeurs null (diskBytes) restent en fin de liste quel que soit le sens. */
export function sortVmRows(vms: VmSummary[], key: VmSortKey, dir: VmSortDir): VmSummary[] {
  return [...vms].sort((a, b) => cmpVm(a, b, key, dir));
}

/**
 * Variante **endpoint-aware** du tri (19.1/V2) : trie des lignes
 * `{ vm, endpointId }` (même cœur que `sortVmRows`).
 */
export function sortVmRowsWithEp<T extends { vm: VmSummary }>(rows: T[], key: VmSortKey, dir: VmSortDir): T[] {
  return [...rows].sort((a, b) => cmpVm(a.vm, b.vm, key, dir));
}

// --- VMS-D (plan 51) — tableau enrichi : tri backup, colonnes, vues, export -------------------

/**
 * VMS-D1 — pire valeur PSI d'une VM = max des `some` (CPU / mémoire / I/O) :
 * le % du temps où des tâches ont été GÊNÉES (métrique de contention pertinente).
 * Les `full` (bloquées) ne sont PAS mélangés (échelles différentes). `null` =
 * pas de PSI (VM arrêtée, PVE sans PSI, cache pas réchauffé).
 */
export function psiWorstOf(p: VmPressure | null | undefined): number | null {
  if (!p) return null;
  const vals = [p.cpuSome, p.memSome, p.ioSome].filter((v): v is number => v != null);
  return vals.length > 0 ? Math.max(...vals) : null;
}

/**
 * VMS-D1 — clé de tri du TABLEAU : les clés du snapshot (`VmSortKey`) +
 * `lastBackup` (donnée HORS snapshot — `/api/backups`, chargée côté web).
 */
export type VmTableSortKey = VmSortKey | 'lastBackup';

/**
 * VMS-D1 — tri par DERNIER BACKUP (unix secondes) : `backupAt` renvoie la valeur
 * pour une ligne — `null` = jamais de backup CONNU, `undefined` = inconnu (VM
 * absente de la réponse /api/backups : endpoint indisponible, template, scan non
 * fait). Les deux finissent EN BAS DE LISTE quel que soit le sens (jamais de
 * « jamais backupé » trié comme « backupé récemment ») ; égalité → vmid.
 */
export function sortVmRowsByBackup<T extends { vm: VmSummary }>(
  rows: T[],
  dir: VmSortDir,
  backupAt: (row: T) => number | null | undefined,
): T[] {
  const sign = dir === 'asc' ? 1 : -1;
  return [...rows].sort((x, y) => {
    const av = backupAt(x);
    const bv = backupAt(y);
    const an = av == null;
    const bn = bv == null;
    if (an !== bn) return an ? 1 : -1;
    if (an && bn) return x.vm.vmid - y.vm.vmid;
    const cmp = (av! - bv!) * sign;
    return cmp !== 0 ? cmp : x.vm.vmid - y.vm.vmid;
  });
}

/** VMS-D1 — définition d'une colonne du tableau des VMs (source unique : écran, sélecteur, export). */
export interface VmTableColumnDef {
  /** id stable (user-config `vmTable.columns`, tri, export — JAMAIS renommer). */
  id: string;
  /** clé i18n du libellé (web `vm.col.*`). */
  labelKey: string;
  /** clé de tri — absente = colonne non triable (Cluster : pas de clé de tri snapshot). */
  sortKey?: VmTableSortKey;
  /** jamais masquable, toujours en 1ʳᵉ position (ancre d'identité). */
  fixed?: boolean;
}

/**
 * VMS-D1 (spéc 06 §D1) — catalogue des colonnes dans l'ORDRE par défaut.
 * Les 9 nouvelles colonnes (IP → PSI) affichent des données DÉJÀ collectées
 * (snapshot WS + /api/backups) — zéro collecte nouvelle. La colonne HA est
 * REPORTÉE (source non confirmée côté client — décision D4/D7 plan 51).
 */
export const VM_TABLE_COLUMNS: readonly VmTableColumnDef[] = [
  { id: 'name', labelKey: 'vm.col.name', sortKey: 'name', fixed: true },
  { id: 'vmid', labelKey: 'vm.col.id', sortKey: 'vmid' },
  { id: 'cluster', labelKey: 'vm.col.cluster' },
  { id: 'node', labelKey: 'vm.col.node', sortKey: 'node' },
  { id: 'type', labelKey: 'vm.col.type', sortKey: 'type' },
  { id: 'status', labelKey: 'vm.col.status', sortKey: 'status' },
  { id: 'agent', labelKey: 'vm.col.agent', sortKey: 'agentActive' },
  { id: 'ip', labelKey: 'vm.col.ip', sortKey: 'ip' },
  { id: 'tags', labelKey: 'vm.col.tags', sortKey: 'tags' },
  { id: 'pool', labelKey: 'vm.col.pool', sortKey: 'pool' },
  { id: 'os', labelKey: 'vm.col.os', sortKey: 'os' },
  { id: 'cpu', labelKey: 'vm.col.cpu', sortKey: 'cpuPct' },
  { id: 'mem', labelKey: 'vm.col.mem', sortKey: 'memBytes' },
  { id: 'disk', labelKey: 'vm.col.disk', sortKey: 'diskBytes' },
  { id: 'cores', labelKey: 'vm.col.cores', sortKey: 'cpuAllocCores' },
  { id: 'uptime', labelKey: 'vm.col.uptime', sortKey: 'uptimeSec' },
  { id: 'lastBackup', labelKey: 'vm.col.lastBackup', sortKey: 'lastBackup' },
  { id: 'oldestSnapshot', labelKey: 'vm.col.oldestSnapshot', sortKey: 'oldestSnapshot' },
  { id: 'psiWorst', labelKey: 'vm.col.psiWorst', sortKey: 'psiWorst' },
  // 63 lot 1b — HA (lot 0), format disque (lot 1a Q4), sizing live (modèle 58e,
  // point courant — le verdict p95 complet reste dans le détail VM).
  { id: 'ha', labelKey: 'vm.col.ha', sortKey: 'haState' },
  { id: 'diskFormat', labelKey: 'vm.col.diskFormat' },
  { id: 'sizing', labelKey: 'vm.col.sizing' },
];

/**Ids de colonnes valides (validation user-config — un id inconnu est ignoré au parse). */
export const VM_TABLE_COLUMN_IDS: readonly string[] = VM_TABLE_COLUMNS.map((c) => c.id);

/**
 * VMS-D1 — colonnes PAR DÉFAUT (utilisateur non personnalisé) : les colonnes
 * existantes + les 9 nouvelles (spec 06 §D1 « afficher les données déjà
 * collectées » — masquables une fois affichées). Cluster conditionnel (périmètre
 * ≥ 2 endpoints — comportement B1 inchangé) ; `name` toujours présent en 1ʳᵉ.
 */
export function vmTableDefaultColumns(showCluster: boolean): string[] {
  return VM_TABLE_COLUMNS.filter((c) => c.id !== 'cluster' || showCluster).map((c) => c.id);
}

// --- VMS-D2 (plan 51) — vues prédéfinies (presets) --------------------------------------------

/**
 * Seuil « vieux snapshot » (jours) — ALIGNÉ sur le défaut de l'audit
 * (`guests.stuck_snapshots.maxAgeDays`, audit.ts). Le preset ne suit PAS une
 * personnalisation serveur du seuil d'audit (documenté — décision D5 plan 51).
 */
export const VM_SNAPSHOT_STALE_DAYS = 7;
/** Seuil « backup > 48 h » (heures) — preset spec 06 §D2 (figé, pas de réglage). */
export const VM_BACKUP_STALE_HOURS = 48;

/** VMS-D2 — id d'un preset (fixe — pas supprimable, pas renommable). */
export type VmPresetId = 'agent-down' | 'no-backup' | 'backup-old' | 'old-snapshots' | 'privileged-lxc' | 'stopped-long';

/** VMS-D2 — les 5 vues prédéfinies (spec 06 §D2 ; « arrêtées depuis longtemps » REPORTÉE : aucun champ collecté). */
export const VM_PRESET_VIEWS: readonly { id: VmPresetId; labelKey: string }[] = [
  { id: 'agent-down', labelKey: 'vm.views.preset.agentDown' },
  { id: 'no-backup', labelKey: 'vm.views.preset.noBackup' },
  { id: 'backup-old', labelKey: 'vm.views.preset.backupOld' },
  { id: 'old-snapshots', labelKey: 'vm.views.preset.oldSnapshots' },
  { id: 'privileged-lxc', labelKey: 'vm.views.preset.privilegedLxc' },
  // 63 lot 1c — « arrêtées depuis longtemps » (déférée VMS-D2 faute de champ ;
  // collectée maintenant via les tâches d'arrêt du timeline, PUR lastStopAtMs).
  { id: 'stopped-long', labelKey: 'vm.views.preset.stoppedLong' },
];

/** 63 lot 1c — seuil « arrêtée depuis longtemps » (jours, figé comme les autres seuils de preset). */
export const VM_STOPPED_LONG_DAYS = 30;

/** Types de tâches PVE = arrêt d'une machine (VM QEMU ou LXC). */
const STOP_TASK_TYPES = new Set(['qmstop', 'pctstop', 'qmshutdown']);

/**
 * 63 lot 1c — instant (epoch MS) du DERNIER arrêt connu d'une VM depuis les
 * événements timeline (`kind=task`, type d'arrêt) — `null` si aucun arrêt vu
 * (jamais supposé). `t` des événements = epoch MS.
 */
export function lastStopAtMs(events: TimelineEvent[]): number | null {
  let max: number | null = null;
  for (const e of events) {
    if (e.kind !== 'task' || e.taskType == null || !STOP_TASK_TYPES.has(e.taskType)) continue;
    if (max == null || e.t > max) max = e.t;
  }
  return max;
}

/** VMS-D2 — un id d'URL / de vue est-il un preset valide ? */
export function isVmPresetId(v: string | null | undefined): v is VmPresetId {
  return typeof v === 'string' && VM_PRESET_VIEWS.some((p) => p.id === v);
}

/**
 * VMS-D2 — applique un preset à des lignes `{ vm, endpointId }`.
 *
 * `backupAt(row)` : unix secondes du dernier backup — `null` = JAMAIS CONNU,
 * `undefined` = INCONNU (VM absente de /api/backups : endpoint indisponible,
 * template, scan pas encore fait). Les presets backup (« Sans backup »,
 * « Backup > 48 h ») ne ciblent QUE les VMs dont l'état est CONNU (`null`) —
 * un PBS down ne doit pas produire de faux « sans backup ». `nowSec` = instant
 * courant (secondes) — passé en argument pour la testabilité.
 */
export function applyVmPreset<T extends { vm: VmSummary; endpointId: string }>(
  rows: T[],
  preset: VmPresetId,
  backupAt: (row: T) => number | null | undefined,
  nowSec: number,
  // 63 lot 1c — instant (epoch MS) du dernier arrêt connu d'une ligne — absent
  // pour les presets qui n'en ont pas besoin (add-only).
  stopAtMs?: (row: T) => number | null | undefined,
): T[] {
  switch (preset) {
    case 'agent-down':
      return rows.filter((r) => r.vm.agentActive === false);
    case 'no-backup':
      return rows.filter((r) => backupAt(r) === null);
    case 'backup-old': {
      const cutoff = nowSec - VM_BACKUP_STALE_HOURS * 3600;
      return rows.filter((r) => {
        const at = backupAt(r);
        return at != null && at < cutoff;
      });
    }
    case 'old-snapshots':
      return rows.filter((r) => r.vm.oldestSnapshotAgeDays != null && r.vm.oldestSnapshotAgeDays > VM_SNAPSHOT_STALE_DAYS);
    case 'stopped-long': {
      // Arrêtées ET dernier arrêt connu > seuil — sans arrêt connu : exclue
      // (jamais supposer « longtemps » sans preuve).
      if (stopAtMs == null) return [];
      const cutoffMs = nowSec * 1000 - VM_STOPPED_LONG_DAYS * 86_400_000;
      return rows.filter((r) => {
        if (r.vm.status !== 'stopped') return false;
        const at = stopAtMs(r);
        return at != null && at < cutoffMs;
      });
    }
    case 'privileged-lxc':
      return rows.filter((r) => r.vm.type === 'lxc' && r.vm.unprivileged === false);
  }
}

// --- VMS-D3 (plan 51) — export CSV / JSON de la liste filtrée ----------------------------------

/** Locale d'export : `fr` (défaut) = séparateur `;` · `en` = `,` (même contrat que l'inventaire INV-A E7). */
export type VmExportLocale = 'fr' | 'en';

/**
 * VMS-D3 — CSV du tableau VM : UTF-8 BOM (Excel), cellules neutralisées via
 * `csvCell` (S5.4 — formules `= + - @` préfixées, quoting si `;`/`,`/retour),
 * séparateur selon la locale. `header` = libellés affichées (i18n web) ;
 * `rows` = VALEURS AFFICHÉES (WYSIWYG — mêmes chaînes que l'écran) ;
 * `null`/`undefined` → cellule vide.
 */
export function vmExportToCsv(
  header: string[],
  rows: Array<Array<string | number | null | undefined>>,
  locale: VmExportLocale = 'fr',
): string {
  const sep = locale === 'en' ? ',' : ';';
  const cell = (v: string | number | null | undefined) => (v == null ? '' : csvCell(v));
  const lines = [header.map(cell).join(sep)];
  for (const r of rows) lines.push(r.map(cell).join(sep));
  return '\uFEFF' + lines.join('\n') + '\n';
}

/** VMS-D3 — métadonnées de l'export JSON (spec 06 §D3 : date, périmètre, filtres). */
export interface VmExportMeta {
  /** instant de l'export (ISO 8601). */
  exportedAt: string;
  /** périmètre lisible (« Tous les clusters », `endpointId`, `endpointId/nœud`, `pool:…`, `tag:…`). */
  scope: string;
  /** filtres actifs (q, status, type, cluster, nodef, group, sort, dir, view — valeurs brutes). */
  filters: Record<string, string>;
}

/**
 * VMS-D3 — export JSON : métadonnées + `columns` (ids affichés, ordre écran) +
 * `rows` (objets clé = id de colonne — lisible par machine, pas de BOM).
 */
export function vmExportToJson(meta: VmExportMeta, columns: string[], rows: Array<Record<string, string | number | null>>): string {
  return JSON.stringify({ ...meta, columns, rows }, null, 2) + '\n';
}

// --- Regroupement optionnel du tableau (VMS-B B1) -------------------------------------------

export type VmGroupMode = 'none' | 'cluster' | 'node';

/**
 * Groupe de lignes du tableau : `key` opaque (endpointId pour cluster,
 * `endpointId/node` pour node — les noms de nœuds ne sont PAS uniques entre
 * clusters), jamais affiché tel quel (l'appelant le mappe vers un libellé
 * lisible — nom d'endpoint, dernier segment pour un nœud).
 */
export interface VmGroup<T> {
  key: string;
  rows: T[];
  /** nombre de VMs `running` dans le groupe (sous-total des en-têtes). */
  runningCount: number;
}

/**
 * VMS-B (B1) — regroupe des lignes par cluster ou par nœud pour le
 * regroupement optionnel du tableau (lignes d'en-tête repliables avec
 * sous-totaux). `'none'` → un seul groupe (clé ''), pas de ligne d'en-tête.
 * Groupes triés par clé (déterministe, indépendamment de l'ordre des lignes) ;
 * les lignes dans un groupe conservent leur ordre (déjà triées par l'appelant).
 */
export function groupVmRowsWithEp<T extends { vm: VmSummary; endpointId: string }>(rows: T[], mode: VmGroupMode): VmGroup<T>[] {
  const runningOf = (list: T[]) => list.filter((r) => r.vm.status === 'running').length;
  if (mode === 'none') return [{ key: '', rows, runningCount: runningOf(rows) }];
  const byKey = new Map<string, T[]>();
  for (const r of rows) {
    const key = mode === 'cluster' ? r.endpointId : `${r.endpointId}/${r.vm.node}`;
    const list = byKey.get(key);
    if (list) list.push(r);
    else byKey.set(key, [r]);
  }
  return [...byKey.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, list]) => ({ key, rows: list, runningCount: runningOf(list) }));
}

// --- Arborescence Datacenter → endpoint → nœud -------------------------------------------

export interface VmTreeNode {
  /**
   * 'dc' | <endpointId> | `<endpointId>/<node>` | `<endpointId>/<node>/<vmid>` (feuille VM)
   * — plus, en regroupement pool/tag (VMS-B B4) : `pool:<endpointId>/<poolId>`
   * et `tag:<tag>` (valeurs vides = branche « sans pool » / « sans tag »).
   */
  id: string;
  label: string;
  kind: 'datacenter' | 'endpoint' | 'node' | 'vm';
  /** VMs sous ce nœud (récursif) ; pour une feuille VM : 1 si en marche, sinon 0 */
  vmCount: number;
  runningCount: number;
  /** Feuille VM uniquement : vmid, type (icône qemu/lxc) et statut (pastille d'état). */
  vmid?: number;
  type?: 'qemu' | 'lxc';
  status?: VmSummary['status'];
  children?: VmTreeNode[];
}

export interface BuildVmTreeOptions {
  /**
   * Inclut les VMs en feuilles sous chaque nœud (approche vCenter : la VM est
   * cliquable dans l'arbre). Par défaut false — les VMs ne sont alors que des
   * lignes du tableau selon la sélection (comportement historique de la v1).
   */
  includeVms?: boolean;
}

/**
 * Construit l'arborescence vCenter : Datacenter → endpoints (clusters) → nœuds
 * → (optionnellement) VMs en feuilles. Sans `includeVms`, les VMs ne sont pas
 * des nœuds de l'arbre : elles alimentent le tableau selon la sélection
 * (racine = tout, endpoint = son parc, nœud = ses VMs).
 */
export function buildVmTree(
  rootLabel: string,
  endpoints: { id: string; name: string }[],
  vmsByEndpoint: Record<string, VmSummary[]>,
  opts: BuildVmTreeOptions = {},
): VmTreeNode {
  const includeVms = opts.includeVms === true;
  const endpointNodes: VmTreeNode[] = endpoints.map((ep) => {
    const vms = vmsByEndpoint[ep.id] ?? [];
    const byNode = new Map<string, VmSummary[]>();
    for (const v of vms) {
      const list = byNode.get(v.node) ?? [];
      list.push(v);
      byNode.set(v.node, list);
    }
    const children: VmTreeNode[] = [...byNode.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([node, nodeVms]) => {
        const nodeChildren: VmTreeNode[] | undefined = includeVms
          ? [...nodeVms]
              .sort((a, b) => a.name.localeCompare(b.name) || a.vmid - b.vmid)
              .map((v) => ({
                id: `${ep.id}/${node}/${v.vmid}`,
                label: v.name,
                kind: 'vm' as const,
                vmCount: 1,
                runningCount: v.status === 'running' ? 1 : 0,
                vmid: v.vmid,
                type: v.type,
                status: v.status,
              }))
          : undefined;
        return {
          id: `${ep.id}/${node}`,
          label: node,
          kind: 'node' as const,
          vmCount: nodeVms.length,
          runningCount: nodeVms.filter((v) => v.status === 'running').length,
          ...(nodeChildren ? { children: nodeChildren } : {}),
        };
      });
    return {
      id: ep.id,
      label: ep.name,
      kind: 'endpoint' as const,
      vmCount: vms.length,
      runningCount: vms.filter((v) => v.status === 'running').length,
      children,
    };
  });
  return {
    id: 'dc',
    label: rootLabel,
    kind: 'datacenter',
    vmCount: endpointNodes.reduce((s, e) => s + e.vmCount, 0),
    runningCount: endpointNodes.reduce((s, e) => s + e.runningCount, 0),
    children: endpointNodes,
  };
}

// --- VMS-B (B2/B4) — empreinte structurelle, groupements pool/tag, filtre d'arbre ------------

/**
 * VMS-B (B2) — empreinte STRUCTURELLE de l'arbre, en une passe : endpoints
 * (id + nom), puis par endpoint la structure des VMs (vmid · nœud · nom ·
 * statut · pool · tags, triées et jointes). Deux pushs WS consécutifs avec la
 * même empreinte ⇒ même structure : la page réutilise l'arbre déjà construit
 * tel quel (les pushs 5 s ne changent que cpu/mem/IP — pas la structure).
 * Le hostname n'y figure PAS (invisible dans l'arbre) ; les tags PVE ne
 * contiennent pas de virgule (jeu de caractères PVE) ⇒ jointure sans ambiguïté.
 */
export function vmTreeFingerprint(
  endpoints: { id: string; name: string }[],
  vmsByEndpoint: Record<string, VmSummary[]>,
): string {
  const parts: string[] = [];
  for (const ep of endpoints) {
    parts.push(`${ep.id}:${ep.name}`);
    const rows: string[] = [];
    for (const v of vmsByEndpoint[ep.id] ?? []) {
      rows.push(`${v.vmid}:${v.node}:${v.name}:${v.status}:${v.pool ?? ''}:${(v.tags ?? []).join(',')}`);
    }
    rows.sort();
    parts.push(rows.join('|'));
  }
  return parts.join(';');
}

/** Feuille VM d'un arbre groupé — même id que `buildVmTree` (`<ep>/<nœud>/<vmid>`). */
function vmLeaf(epId: string, v: VmSummary): VmTreeNode {
  return {
    id: `${epId}/${v.node}/${v.vmid}`,
    label: v.name,
    kind: 'vm' as const,
    vmCount: 1,
    runningCount: v.status === 'running' ? 1 : 0,
    vmid: v.vmid,
    type: v.type,
    status: v.status,
  };
}

/** Racine Datacenter des arbres groupés — comptages = VMs UNIQUES (pas la somme
 *  des enfants : en groupement tag, une VM multi-tags est comptée une fois par tag). */
function groupedDcRoot(
  rootLabel: string,
  endpoints: { id: string }[],
  vmsByEndpoint: Record<string, VmSummary[]>,
  children: VmTreeNode[],
): VmTreeNode {
  let total = 0;
  let running = 0;
  for (const ep of endpoints) {
    for (const v of vmsByEndpoint[ep.id] ?? []) {
      total++;
      if (v.status === 'running') running++;
    }
  }
  return { id: 'dc', label: rootLabel, kind: 'datacenter', vmCount: total, runningCount: running, children };
}

/** Tri des branches groupées : clés réelles alphabétiques, branche « sans … » en DERNIER. */
function sortBranchKeys<T>(a: [string, T], b: [string, T]): number {
  if (a[0] === '') return 1;
  if (b[0] === '') return -1;
  return a[0].localeCompare(b[0]);
}

/**
 * VMS-B (B4) — Datacenter → cluster → pool → VM. La feuille VM garde l'id
 * `<ep>/<nœud>/<vmid>` (sélection + deep-link existants) ; une branche pool porte
 * l'id `pool:<ep>/<poolId>` (VM hors pool : poolId vide). Les pools sont triés
 * par nom, « Sans pool » en dernier. Une VM appartient à un seul pool par
 * snapshot (champ `pool` de /cluster/resources) ⇒ pas de double-comptage.
 */
export function buildVmTreeByPool(
  rootLabel: string,
  endpoints: { id: string; name: string }[],
  vmsByEndpoint: Record<string, VmSummary[]>,
  noPoolLabel = 'Sans pool',
): VmTreeNode {
  const endpointNodes: VmTreeNode[] = endpoints.map((ep) => {
    const vms = vmsByEndpoint[ep.id] ?? [];
    const byPool = new Map<string, VmSummary[]>();
    for (const v of vms) {
      const key = v.pool ?? '';
      const list = byPool.get(key);
      if (list) list.push(v);
      else byPool.set(key, [v]);
    }
    const children: VmTreeNode[] = [...byPool.entries()]
      .sort(sortBranchKeys)
      .map(([pool, poolVms]) => ({
        id: `pool:${ep.id}/${pool}`,
        label: pool === '' ? noPoolLabel : pool,
        kind: 'node' as const,
        vmCount: poolVms.length,
        runningCount: poolVms.filter((v) => v.status === 'running').length,
        children: [...poolVms]
          .sort((a, b) => a.name.localeCompare(b.name) || a.vmid - b.vmid)
          .map((v) => vmLeaf(ep.id, v)),
      }));
    return {
      id: ep.id,
      label: ep.name,
      kind: 'endpoint' as const,
      vmCount: vms.length,
      runningCount: vms.filter((v) => v.status === 'running').length,
      children,
    };
  });
  return groupedDcRoot(rootLabel, endpoints, vmsByEndpoint, endpointNodes);
}

/**
 * VMS-B (B4) — Datacenter → tag → VM (les tags sont GLOBAUX entre clusters ;
 * une VM multi-tags apparaît une fois sous chaque tag). La feuille VM garde
 * l'id `<ep>/<nœud>/<vmid>` (la même VM sous deux tags porte donc le même id —
 * sans ambiguïté : c'est la même VM) ; une branche tag porte l'id `tag:<tag>`
 * (VM sans tag : tag vide). Groupement et comparaison insensibles à la casse ;
 * branches triées par libellé, « Sans tag » en dernier.
 */
export function buildVmTreeByTag(
  rootLabel: string,
  endpoints: { id: string; name: string }[],
  vmsByEndpoint: Record<string, VmSummary[]>,
  noTagLabel = 'Sans tag',
): VmTreeNode {
  const all: { epId: string; vm: VmSummary }[] = [];
  for (const ep of endpoints) {
    for (const v of vmsByEndpoint[ep.id] ?? []) all.push({ epId: ep.id, vm: v });
  }
  const byTag = new Map<string, { label: string; vms: { epId: string; vm: VmSummary }[] }>();
  for (const entry of all) {
    const tags = [...new Set((entry.vm.tags ?? []).map((t) => t.toLowerCase()))];
    if (tags.length === 0) {
      const e = byTag.get('') ?? { label: noTagLabel, vms: [] };
      e.vms.push(entry);
      byTag.set('', e);
      continue;
    }
    for (const t of tags) {
      const e = byTag.get(t) ?? { label: t, vms: [] };
      e.vms.push(entry);
      byTag.set(t, e);
    }
  }
  const children: VmTreeNode[] = [...byTag.entries()]
    .sort(sortBranchKeys)
    .map(([key, e]) => ({
      id: `tag:${key}`,
      label: key === '' ? noTagLabel : e.label,
      kind: 'node' as const,
      vmCount: e.vms.length,
      runningCount: e.vms.filter((x) => x.vm.status === 'running').length,
      children: [...e.vms]
        .sort((a, b) => a.vm.name.localeCompare(b.vm.name) || a.vm.vmid - b.vm.vmid)
        .map((x) => vmLeaf(x.epId, x.vm)),
    }));
  return groupedDcRoot(rootLabel, endpoints, vmsByEndpoint, children);
}

/**
 * VMS-B (B4) — résout l'ensemble des VMs d'une branche pool/tag sélectionnée
 * (`pool:<ep>/<poolId>` / `tag:<tag>`, valeur vide = « sans pool » / « sans tag » ;
 * tags comparés sans casse). Renvoie des `{ vm, endpointId }` — l'endpoint est
 * INDISPENSABLE pour les tags globaux (le même vmid existe dans deux clusters).
 * Tout autre id → null : la page applique sa logique existante (dc / endpoint /
 * nœud / feuille VM).
 */
export function poolTagBranchVms(id: string, vmsByEndpoint: Record<string, VmSummary[]>): VmRowEntry[] | null {
  if (id.startsWith('pool:')) {
    const rest = id.slice('pool:'.length);
    const sep = rest.indexOf('/');
    if (sep < 0) return null;
    const epId = rest.slice(0, sep);
    const pool = rest.slice(sep + 1);
    return (vmsByEndpoint[epId] ?? [])
      .filter((v) => (pool === '' ? v.pool == null || v.pool === '' : (v.pool ?? '') === pool))
      .map((vm) => ({ vm, endpointId: epId }));
  }
  if (id.startsWith('tag:')) {
    const tag = id.slice('tag:'.length).toLowerCase();
    const out: VmRowEntry[] = [];
    for (const epId of Object.keys(vmsByEndpoint)) {
      for (const v of vmsByEndpoint[epId] ?? []) {
        const tags = v.tags ?? [];
        if (tag === '' ? tags.length === 0 : tags.some((t) => t.toLowerCase() === tag)) out.push({ vm: v, endpointId: epId });
      }
    }
    return out;
  }
  return null;
}

/** Correspondance d'un nœud d'arbre avec le texte de recherche (feuille VM : nom,
 *  vmid exact, statut ≥ 3 caractères ; branche : libellé). */
function treeSelfMatch(n: VmTreeNode, q: string): boolean {
  if (n.kind === 'vm') {
    if (n.label.toLowerCase().includes(q)) return true;
    if (n.vmid !== undefined && String(n.vmid) === q) return true;
    return q.length >= 3 && n.status !== undefined && n.status.includes(q);
  }
  return n.label.toLowerCase().includes(q);
}

/**
 * VMS-B (B3) — filtre d'arbre : ids à CONSERVER et à DÉPLIERS pour une requête.
 * Sémantique (pure, testée) :
 *  - une branche dont le libellé correspond conserve ET déplie toute sa
 *    sous-arborescence (taper le nom d'un cluster affiche le cluster entier) ;
 *  - une branche est conservée si elle correspond ou si un descendant est
 *    conservé ; `expand` = les branches conservées ayant des enfants (chemin
 *    jusqu'aux correspondances) — la page les fusionne avec son état mémorisé ;
 *  - requête vide → tout conserver, RIEN déplier (la page restaure son état
 *    mémorisé `vmTree.expanded`).
 */
export function vmTreeMatches(tree: VmTreeNode, query: string): { keep: Set<string>; expand: Set<string> } {
  const keep = new Set<string>();
  const expand = new Set<string>();
  const q = query.trim().toLowerCase();
  if (!q) {
    const walkAll = (n: VmTreeNode): void => {
      keep.add(n.id);
      for (const c of n.children ?? []) walkAll(c);
    };
    walkAll(tree);
    return { keep, expand };
  }
  const walk = (n: VmTreeNode, ancestorMatched: boolean): boolean => {
    const self = ancestorMatched || treeSelfMatch(n, q);
    let childKeep = false;
    for (const c of n.children ?? []) {
      if (walk(c, self)) childKeep = true;
    }
    if (self || childKeep) {
      keep.add(n.id);
      if (n.children && n.children.length > 0) expand.add(n.id);
      return true;
    }
    return false;
  };
  walk(tree, false);
  return { keep, expand };
}
