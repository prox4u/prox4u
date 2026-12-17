import type { AdminAuditEntry } from './admin-audit.js';
import type { MetricId, TargetKind } from './centreon-nsca.js';
import type { PveTaskInfo } from './types.js';

/**
 * Timeline unifiée (« flight recorder ») — piste C1, GitHub #49.
 *
 * Fusion chronologique de 4 sources (3 en lecture live + 1 store persisté) :
 * - **tâches PVE** (`/cluster/tasks`, cache poller 60 s — fetch live, zéro
 *   duplication, rétention bornée côté PVE) ;
 * - **transitions d'alarmes** (store JSONL borné `data/timeline-events.jsonl`
 *   — l'état courant des règles ne suffit pas : il FAUT l'historique) ;
 * - **up/down nœuds** (même store — flips observés par le poller à chaque tick) ;
 * - **audit admin** (`data/admin-audit.jsonl`, chaîne HMAC — lecture live,
 *   VISIBLE ADMIN UNIQUEMENT, décision utilisateur 2026-12-11).
 *
 * Corrélation « peu avant » : par événement, nombre d'autres événements dans
 * ±10 min (plafond 120) — CORRLATION, PAS causalité (spéc PegaProx clean-room).
 */

/** Fenêtre par défaut de la timeline (24 h). */
export const TIMELINE_DEFAULT_RANGE_MS = 24 * 3_600_000;
/** Fenêtre maximale consultable (30 j — rétention du store borné). */
export const TIMELINE_MAX_RANGE_MS = 30 * 24 * 3_600_000;
/** Fenêtre de corrélation « peu avant » (±10 min). */
export const TIMELINE_CORRELATION_WINDOW_MS = 600_000;
/** Plafond du compteur de corrélation (spéc PegaProx). */
export const TIMELINE_CORRELATION_MAX = 120;
/** Palier de pagination par défaut. */
export const TIMELINE_DEFAULT_LIMIT = 200;
/** Palier de pagination maximum. */
export const TIMELINE_MAX_LIMIT = 1000;

/** Types d'événements de la timeline. */
export type TimelineKind = 'task' | 'alarm' | 'node' | 'admin';

/**
 * Événement unifié de la timeline (forme PLATE — les champs inapplicables au
 * kind sont absents ; l'UI rend selon `kind`).
 */
export interface TimelineEvent {
  /** instant (epoch ms) — tâches : `endtime ?? starttime` ; admin : parsé de l'ISO. */
  t: number;
  kind: TimelineKind;
  /** endpoint/portail source — `''` = global (événements admin, hors périmètre endpoint). */
  endpointId: string;
  /** périmètre optionnel (filtres + corrélation). */
  vmid?: number;
  node?: string;
  // --- kind=task ---
  /** type de tâche PVE (vzdump, qmstart, migrate…). */
  taskType?: string;
  /** statut brut PVE ('OK' ou message d'erreur — contrat 9.1, cf. #47). */
  taskStatus?: string;
  /** tâche encore en cours (endtime null). */
  taskRunning?: boolean;
  // --- kind=alarm ---
  ruleId?: string;
  ruleName?: string;
  metric?: MetricId;
  /** état AVANS/APRÈS la transition ('ok' | 'warn' | 'crit'). */
  from?: string;
  to?: string;
  value?: number | null;
  threshold?: number;
  // --- kind=node ---
  /** nouvel état du nœud après le flip (true = en ligne). */
  online?: boolean;
  // --- kind=admin ---
  actor?: string;
  action?: string;
  target?: string;
  /** nombre d'AUTRES événements dans ±10 min (plafonné TIMELINE_CORRELATION_MAX). */
  nearby?: number;
}

/**
 * Événement PERSISTÉ (store JSONL `data/timeline-events.jsonl`) — seuls les
 * kinds non reconstruables sont stockés (alarmes + nœuds) ; tâches et audit
 * admin sont relu en live.
 */
export interface TimelineStoredEvent {
  t: number;
  kind: 'alarm' | 'node';
  // alarm :
  ruleId?: string;
  ruleName?: string;
  metric?: MetricId;
  targetKind?: TargetKind;
  endpointId?: string;
  vmid?: number;
  node?: string;
  label?: string;
  from?: string;
  to?: string;
  value?: number | null;
  threshold?: number;
  // node :
  online?: boolean;
}

/** Filtres de la timeline (route GET /api/timeline). */
export interface TimelineFilter {
  /** endpoint — absent = tous. */
  endpointId?: string;
  /** nœud (partiel, insensible à la casse) — absent = tous. */
  node?: string;
  /** vmid exact — absent = tous. */
  vmid?: number;
  /** kinds inclus — absent = tous. */
  kinds?: TimelineKind[];
  /** borne basse (epoch ms, inclus). */
  fromMs: number;
  /** borne haute (epoch ms, inclus). */
  toMs: number;
}

/** Tâche PVE → événement timeline. `t` = fin (ou début si en cours). */
export function timelineTaskEvent(task: PveTaskInfo, endpointId: string): TimelineEvent {
  const tSec = task.endtime ?? task.starttime;
  const vmidNum = task.id !== '' && Number.isFinite(Number(task.id)) ? Number(task.id) : undefined;
  return {
    t: tSec * 1000,
    kind: 'task',
    endpointId,
    ...(vmidNum !== undefined ? { vmid: vmidNum } : {}),
    node: task.node,
    taskType: task.type,
    taskStatus: task.status,
    taskRunning: task.endtime == null,
  };
}

/** Entrée d'audit admin → événement timeline (périmètre GLOBAL — endpointId ''). */
export function timelineAdminEvent(entry: AdminAuditEntry): TimelineEvent {
  const t = Date.parse(entry.t);
  return {
    t: Number.isFinite(t) ? t : 0,
    kind: 'admin',
    endpointId: '',
    actor: entry.actor.username,
    action: entry.action,
    ...(entry.target !== undefined ? { target: entry.target } : {}),
  };
}

/**
 * Filtre les événements (périmètre + kinds + fenêtre). Les événements ADMIN
 * (endpointId '') sont EXCLU dès qu'un filtre endpoint est appliqué (actions
 * globales = bruit dans un périmètre cluster/nœud).
 */
export function timelineFilterEvents(events: TimelineEvent[], f: TimelineFilter): TimelineEvent[] {
  const kinds = f.kinds && f.kinds.length > 0 ? new Set(f.kinds) : null;
  const nodeQ = f.node?.trim().toLowerCase();
  return events.filter((e) => {
    if (e.t < f.fromMs || e.t > f.toMs) return false;
    if (kinds && !kinds.has(e.kind)) return false;
    if (f.endpointId != null && f.endpointId !== '' && e.endpointId !== f.endpointId) return false;
    if (nodeQ && !(e.node ?? '').toLowerCase().includes(nodeQ)) return false;
    if (f.vmid != null && e.vmid !== f.vmid) return false;
    return true;
  });
}

/** Tri DESC par instant (stable — ordre d'arrivée en cas d'ex æquo). */
export function timelineSortDesc(events: TimelineEvent[]): TimelineEvent[] {
  return [...events].sort((a, b) => b.t - a.t);
}

/**
 * Corrélation « peu avant » : pour CHAQUE événement, nombre d'AUTRES événements
 * dans ±`windowMs` (plafonné à `max`). Deux pointeurs sur la liste TRIE ASC —
 * O(n). Retourne une NOUVELLE liste **dans l'ORDRE D'ENTRÉE** (les entrées
 * sont clonées avec `nearby` — l'appelant garde son tri, ex. desc). À appeler
 * sur l'ensemble FILTRÉ (avant pagination) : la corrélation compte dans tout
 * le périmètre, pas seulement la page affichée.
 */
export function timelineNearby(
  events: TimelineEvent[],
  windowMs: number = TIMELINE_CORRELATION_WINDOW_MS,
  max: number = TIMELINE_CORRELATION_MAX,
): TimelineEvent[] {
  const n = events.length;
  const indexed = events.map((e, i) => ({ e, i })).sort((a, b) => a.e.t - b.e.t);
  const counts = new Array<number>(n);
  let lo = 0;
  let hi = 0;
  for (let k = 0; k < n; k++) {
    const t = indexed[k]!.e.t;
    while (lo < n && indexed[lo]!.e.t < t - windowMs) lo++;
    while (hi < n && indexed[hi]!.e.t <= t + windowMs) hi++;
    // [lo, hi) contient l'événement lui-même → on retire 1 (les « AUTRES »).
    counts[indexed[k]!.i] = Math.min(Math.max(0, hi - lo - 1), max);
  }
  // L'ordre d'ENTRÉE est préservé (le tri desc de l'appelant n'est pas écrasé).
  return events.map((e, i) => ({ ...e, nearby: counts[i] ?? 0 }));
}

/**
 * Compteurs journaliers (D8 / socle S8.2) — écrits **À L'APPEND** du store
 * persisté (jamais relus en agrégat dans la timeline) : transitions du jour,
 * pour les KPI futurs (page de statut, ALM-C). Optionnel dans
 * `TimelineResponse` (D6 : ajouts seulement — la v1 les ignore).
 */
export interface TimelineDailyCounters {
  alarmFire: number;
  alarmClear: number;
  nodeUp: number;
  nodeDown: number;
}

/** Réponse de GET /api/timeline. */
export interface TimelineResponse {
  /** page courante (tri desc, `nearby` renseigné). */
  events: TimelineEvent[];
  /** total APRÈS filtrage (avant pagination) — pour « charger plus ». */
  total: number;
  limit: number;
  offset: number;
  /** true si les actions admin sont incluses (user admin) — l'UI ajuste les filtres. */
  adminVisible: boolean;
  /** instant du calcul (ms). */
  fetchedAt: number;
  /** compteurs DU JOUR (D8/S8.2) — absent si le store de compteurs n'est pas branché. */
  daily?: TimelineDailyCounters;
}
