import { createReadStream, existsSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ExpectedNode, FreshnessDatum, InfluxConsolidationState, InfluxCounterSample, InfluxExploreField, InfluxExplorePreviewResponse, InfluxExploreResponse, InfluxFreshnessResponse, InfluxHistoryPoint, InfluxHistoryRange, InfluxHistoryResponse, InfluxLossWindow, InfluxLossWindowKey, InfluxLossesResponse, InfluxResourcesResponse, RestoreReport } from '@prox4u/shared';
import { buildFreshnessModel, buildInfluxResources, computeInfluxSizing, computeWindowLoss, emptyLossWindow, FRESHNESS_THRESHOLD_FACTOR, INFLUX_FRESHNESS_SOURCES, normalizeRestoreOptions } from '@prox4u/shared';
import type { AppContext } from '../../core/poller.js';
import type { CollectedData } from '../../core/collected-data.js';
import { influxTsToUnix, type InfluxClient, type InfluxQueryStats, type InfluxWriteStats } from '../../core/influx.js';
import { fanOutQuery, shardClients } from '../../core/influx-shards.js';
import type { InfluxAutoBackupState } from '../../core/influx-auto-backup.js';
import { TERMINAL_STATUSES, TaskBusyError, type SystemTask, type TaskStatus } from '../../core/task-store.js';
import { INFLUX_TASK_KINDS } from './tasks.js';
import { repairStatus, type RepairReport, type RestartReport } from './repair.js';

/**
 * Module « InfluxDB 3 Core » — vision + action (plan-module-influxdb.md).
 *
 * LECTURE (ouverte à toute session) :
 *  - GET /api/influxdb          : état (ping/version/bases), compteurs d'écriture,
 *                                 stats de lecture, headroom fichiers + canAct.
 *  - GET /api/influxdb/history  : série temporelle (file, abandons, latence, enfilement)
 *                                 depuis influxdb_self (base raw), buckets adaptatifs,
 *                                 cache 5 min.
 *  - GET /api/influxdb/tables   : liste des tables d'une base (défaut consolidated)
 *                                 via information_schema (filtre schema iox), cache 5 min.
 *
 * ACTIONS (guard : rôle admin OU membre d'un groupe INFLUX_ACTION_GROUPS) :
 *  - POST /api/influxdb/actions/flush               : flush immédiat de la file.
 *  - POST /api/influxdb/actions/archive/run         : cycle d'archivage immédiat.
 *  - POST /api/influxdb/actions/archive/reset       : réinitialise l'état d'archivage.
 *  - POST /api/influxdb/actions/export              : export CSV ad-hoc multi-tables
 *                                                     (tables[] + range → 1 ZIP,
 *                                                     1 CSV par table ; repli table
 *                                                     single → [table]). Sans param
 *                                                     → JSON { ok, file, exports } +
 *                                                     écriture disque ; ?download=1
 *                                                     → ZIP streamé depuis le fichier
 *                                                     temporaire (lot 20.3 : plus de
 *                                                     buffer entier en mémoire ; le
 *                                                     temporaire est supprimé après
 *                                                     envoi) + X-Export-Summary.
 *  - GET  /api/influxdb/actions/download            : télécharge un fichier d'export
 *                                                     (pattern export-*, dossier
 *                                                     d'archivage) ou de sauvegarde
 *                                                     (pattern backup-*.zip, dossier
 *                                                     de sauvegardes) — Content-
 *                                                     Disposition attachment.
 *  - POST /api/influxdb/actions/database/recreate   : drop + create (rétention).
 *  - POST /api/influxdb/actions/database/backup     : sauvegarde complète d'une base
 *                                                     → ZIP persistant (1 CSV/table +
 *                                                     manifest.json) dans backupDir.
 *  - POST /api/influxdb/actions/database/restore    : restaure une sauvegarde (ZIP)
 *                                                     → base d'origine (createDatabase
 *                                                     + createTable + line-protocol
 *                                                     par lots de 1000).
 *  - POST /api/influxdb/actions/database/drop       : supprime une base (destructif) ;
 *                                                     `backup: true` → sauvegarde
 *                                                     préalable obligatoire.
 *  - POST /api/influxdb/actions/table/drop          : supprime une table (destructif).
 *
 * CHANTIER 30 (module InfluxDB V2 — diagnostic / redémarrage / réparation WAL) :
 *  - GET  /api/influxdb/repair-status               : diagnostic (gate canAct) —
 *                                                     sonde docker + état conteneur
 *                                                     + WAL corrompus/0 octet +
 *                                                     quarantaine récente.
 *  - POST /api/influxdb/actions/restart             : ADMIN STRICT (contrôle
 *                                                     explicite en plus du guard
 *                                                     canAct) — `docker restart`
 *                                                     + attente de santé (tâche
 *                                                     K3 `influxdb.restart`).
 *  - POST /api/influxdb/actions/repair              : ADMIN STRICT — stop → WAL
 *                                                     corrompus en QUANTAINE
 *                                                     réversible → start → santé
 *                                                     (tâche K3 `influxdb.repair`).
 *                                                     Kinds HORS whitelist générique
 *                                                     POST /tasks (pas de contournement).
 *
 * LECTURE sauvegardes (ouverte à toute session, comme /tables) :
 *  - GET /api/influxdb/backups                      : liste des sauvegardes (manifeste).
 *
 * TÂCHES (lot 20.4, INF-A/I2 — socle K3) :
 *  - POST /api/influxdb/tasks        : soumission { kind, params } → 202 { id, task }
 *                                      (kinds : influxdb.backup|restore|export|archive.run —
 *                                      400 bad-kind ; 409 busy/duplicate si une tâche est
 *                                      déjà active ; 503 runner-missing en rôle edge).
 *                                      ÉCRITURE : admin OU groupe INFLUX_ACTION_GROUPS.
 *  - GET  /api/influxdb/tasks        : liste (filtres kind/status/limit) — ouvert session.
 *  - GET  /api/influxdb/tasks/:id    : détail d'une tâche — ouvert session.
 *  - POST /api/influxdb/tasks/:id/cancel : annulation coopérative (200 / 404 / 409).
 *
 * Les actions legacy (/actions/database/backup|restore, /actions/export,
 * /actions/archive/run) PASSENT DÉSORMAIS PAR UNE TÂCHE (submitAndWait —
 * poll 250 ms, borne 5 min) mais conservent EXACTEMENT leur JSON précédent
 * (plan 07 A2.8 — actions-panel inchangé) ; l'audit `influxdb.action` est
 * conservé + l'entrée tâche `influxdb.task` arrive via onTaskEvent (index.ts).
 *
 * Chaque action est loggée dans l'audit admin (action `influxdb.action`).
 * Les noms db/table sont validés (`/^[a-zA-Z0-9_-]+$/`) avant toute interpolation.
 */

function influxReady(ctx: AppContext): boolean {
  return !!ctx.influx && ctx.influx.enabled;
}

/** Noms de bases/tables : alphanumérique + `_`/`-`, borné (pas d'injection SQL/chemin). */
const NAME_RE = /^[a-zA-Z0-9_-]+$/;
function validName(s: unknown): s is string {
  return typeof s === 'string' && s.length > 0 && s.length <= 64 && NAME_RE.test(s);
}

/**
 * 69 W3 (INF-F D3) — `shard` ADD-ONLY : instance cible d'une action (shard
 * nommé — CONNU — ou globale par défaut). Échec immédiat sur id inconnu
 * (D2 plan 69 : `forEndpoint` retomberait silencieusement sur la globale —
 * jamais pour une action explicite).
 */
function shardTarget(ctx: AppContext, shard: unknown): { client: InfluxClient; endpointId: string | null } | { error: string } {
  if (shard === undefined || shard === null || shard === '') return { client: ctx.influx, endpointId: null };
  if (typeof shard !== 'string' || !validName(shard)) return { error: 'instance invalide' };
  if (!ctx.influxShards?.shardEndpointIds().includes(shard)) {
    return { error: `instance « ${shard} » inconnue (shard non configuré)` };
  }
  return { client: ctx.influxShards.forEndpoint(shard), endpointId: shard };
}

/** Rétention InfluxDB (ex. `2y`, `365d`) — absente = infinie. */
const RETENTION_RE = /^\d+(s|m|h|d|w|y)$/;

/**
 * canAct : même logique que le guard — rôle admin OU membre d'un des groupes
 * configurés (INFLUX_ACTION_GROUPS). Calculé serveur pour que le front masque/
 * affiche le panneau Actions sans connaître la liste des groupes.
 */
function canAct(ctx: AppContext, req: FastifyRequest): boolean {
  const u = req.authUser;
  if (!u) return false;
  if (u.role === 'admin') return true;
  const allowed = new Set(ctx.config.influxActionGroups);
  return u.groupIds.some((gid) => allowed.has(ctx.auth.store.groupById(gid)?.name ?? ''));
}

/** Traces une action dans l'audit admin (acteur = user de la session). */
function auditAction(ctx: AppContext, req: FastifyRequest, target: string, details?: Record<string, unknown>): void {
  const actorId = req.authUser?.id;
  if (!actorId) return;
  const username = ctx.auth.store.userById(actorId)?.username ?? actorId;
  ctx.auth.audit.append({ id: actorId, username }, 'influxdb.action', target, details);
}

/**
 * INF-C (plan 29) : bases « actives » — écrites par la collecte (global + shards).
 * Protégées contre la suppression / la recréation sans `force: true` explicite :
 * la collecte les recréerait / réécrirait dedans immédiatement.
 */
function activeDbs(ctx: AppContext): Set<string> {
  const s = new Set<string>();
  for (const c of shardClients(ctx)) {
    s.add(c.rawDb);
    s.add(c.aggDb);
  }
  return s;
}

/**
 * INF-C (plan 29) : une action critique ne peut pas être lancée pendant qu'une
 * tâche est en cours sur la même base (409). Les tâches sans paramètre `db`
 * (restauration par fichier par ex.) ne bloquent jamais.
 */
function taskBusyOnDb(ctx: AppContext, db: string): boolean {
  const t = ctx.tasks?.activeTask();
  if (!t) return false;
  const p = t.params as { db?: string } | undefined;
  return p?.db === db;
}

// ---------- Attente de tâche (actions legacy via le socle K3, lot 20.4) ----------

/**
 * Limites d'attente de `submitAndWait` : poll du store toutes les `pollMs`,
 * borne `timeoutMs` (5 min — un backup/restore/export légitime peut durer ;
 * au-delà, 504 task-timeout). MUTABLE en test (voir routes.test.ts : un test
 * resserre les bornes au lieu d'attendre 5 minutes réelles).
 */
export const TASK_WAIT = { pollMs: 250, timeoutMs: 5 * 60_000 };

/** Statuts de tâche acceptés en query param de GET /api/influxdb/tasks. */
const TASK_STATUSES = new Set<string>(['queued', 'running', 'succeeded', 'failed', 'cancelled']);

/** Résumé d'une tâche active (réponses 409 busy/duplicate). */
function activeBrief(t: SystemTask): { id: string; kind: string; status: string } {
  return { id: t.id, kind: t.kind, status: t.status };
}

/**
 * Clé de « même cible » pour le dédoublonnage : même kind ET params pertinents
 * égaux (db / file / tables triées + plage + format). Deux soumissions de la
 * même action sur la même cible → 409 `duplicate` (sinon le verrou store
 * renverrait `busy` — le cas « même kind, cible différente »).
 */
function taskTargetKey(kind: string, params: unknown): string {
  const p = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>;
  switch (kind) {
    case 'influxdb.backup':
      return JSON.stringify({ db: p.db ?? null });
    case 'influxdb.restore':
      // INF-D (plan 53) : la cible (target/targetDb) et l'essai à blanc font
      // partie de l'identité — un dry-run et une restauration réelle du même
      // fichier sont des actions DISTINCTES (pas de doublon croisé).
      return JSON.stringify({
        file: p.file ?? null,
        target: p.target ?? 'original',
        targetDb: p.targetDb ?? null,
        dryRun: p.dryRun === true,
      });
    case 'influxdb.export': {
      const tables = Array.isArray(p.tables) ? [...new Set(p.tables.map(String))].sort() : [];
      return JSON.stringify({ tables, from: p.from ?? null, to: p.to ?? null, format: p.format ?? 'csv' });
    }
    default:
      return ''; // archive.run : pas de cible — toute 2ᵉ soumission est un doublon
  }
}

/** Sentinelle : `submitAndWait` a ENVOYÉ la réponse d'erreur, le caller rend null. */
const WAIT_FAILED = Symbol('task-wait-failed');

/**
 * Soumet une tâche et attend sa fin (actions LEGACY — plan 07 A2.8 : le
 * contrat JSON des routes /actions/* est inchangé, l'exécution passe par le
 * socle K3). Poll du store toutes les TASK_WAIT.pollMs, borné
 * TASK_WAIT.timeoutMs.
 *
 * Retourne le `result` de la tâche, ou WAIT_FAILED si la réponse d'erreur HTTP
 * a déjà été envoyée : busy/doublon (409), tâche annulée (409), échec (500 —
 * « backup not found » conservé en 404 file-not-found comme la route restore
 * legacy), runner absent (503), timeout (504 task-timeout).
 */
async function submitAndWait(
  ctx: AppContext,
  req: FastifyRequest,
  reply: FastifyReply,
  kind: string,
  params: unknown,
): Promise<unknown | typeof WAIT_FAILED> {
  const runner = ctx.tasksRunner;
  const store = ctx.tasks;
  if (!runner || !store) {
    await reply.code(503).send({ error: 'unavailable', code: 'runner-missing' });
    return WAIT_FAILED;
  }
  let task: SystemTask;
  try {
    task = runner.submit(kind, params, req.authUser?.id);
  } catch (err) {
    if (err instanceof TaskBusyError) {
      await reply.code(409).send({ error: 'busy', code: 'busy', active: activeBrief(err.active) });
      return WAIT_FAILED;
    }
    throw err;
  }
  const deadline = Date.now() + TASK_WAIT.timeoutMs;
  for (;;) {
    const cur = store.get(task.id);
    if (!cur) {
      await reply.code(500).send({ error: 'internal', code: 'task-lost', taskId: task.id });
      return WAIT_FAILED;
    }
    if (cur.status === 'succeeded') return cur.result;
    if (cur.status === 'cancelled') {
      await reply.code(409).send({ error: 'conflict', code: 'task-cancelled', taskId: cur.id });
      return WAIT_FAILED;
    }
    if (cur.status === 'failed') {
      // Restore legacy : « backup not found » / ZIP sans manifeste → 404
      // (comportement d'avant tâches, préserve le contrat de l'UI).
      // INF-D (plan 53) : « table hors manifeste » → 400 (liste blanche D2),
      // « database already exists » → 409 (new-db, cible déjà prise — D1).
      if (/backup not found|sans manifeste/i.test(cur.error ?? '')) {
        await reply.code(404).send({ error: 'not-found', code: 'file-not-found' });
      } else if (/table hors manifeste/i.test(cur.error ?? '')) {
        await reply.code(400).send({ error: 'invalid', code: 'bad-table', message: cur.error });
      } else if (/database already exists/i.test(cur.error ?? '')) {
        await reply.code(409).send({ error: 'conflict', code: 'db-exists', message: cur.error });
      } else {
        await reply
          .code(500)
          .send({ error: 'task-failed', code: 'task-failed', message: cur.error ?? null, taskId: cur.id });
      }
      return WAIT_FAILED;
    }
    if (Date.now() >= deadline) {
      await reply.code(504).send({ error: 'timeout', code: 'task-timeout', taskId: cur.id });
      return WAIT_FAILED;
    }
    await new Promise((resolve) => setTimeout(resolve, TASK_WAIT.pollMs));
  }
}

/**
 * Santé d'un shard (GitHub #18) : ping + version + bases + compteurs d'écriture
 * + headroom fichiers. Chaque sous-lecture est bornée (3–5 s) et défensive —
 * un shard injoignable renvoie ping:false + vides, sans casser la route.
 */
async function buildShardHealth(ctx: AppContext, endpointId: string, url: string): Promise<InfluxShardHealth> {
  const c = ctx.influxShards?.forEndpoint(endpointId) ?? ctx.influx;
  if (!c.enabled) {
    return {
      endpointId, url, enabled: false, ping: false, version: null, databases: [],
      write: c.getStats(), fileEstimate: c.fileEstimate(),
    };
  }
  const [ping, info, databases] = await Promise.all([c.ping(), c.getServerInfo(), c.listDatabases()]);
  return {
    endpointId, url, enabled: true, ping, version: info.version, databases,
    write: c.getStats(), fileEstimate: c.fileEstimate(),
  };
}

/** Liste des shards configurés (vide si sharding dormant). */
function configuredShards(ctx: AppContext): Array<{ endpointId: string; url: string }> {
  return ctx.influxShardStore?.getShards().map((s) => ({ endpointId: s.endpointId, url: s.url })) ?? [];
}

// ---------- Types de réponse ----------

export interface InfluxDbResponse {
  enabled: boolean;
  ping: boolean;
  version: string | null;
  databases: Array<{ name: string; retention: string | null }>;
  write: InfluxWriteStats;
  query: InfluxQueryStats;
  fileEstimate: {
    chunkDays: number;
    chunkFiles: number;
    yearFiles: number;
    fileLimit: number;
    headroom: 'ok' | 'warn' | 'crit';
  };
  /** état d'archivage (consolidated → CSV) — null si l'archiver n'est pas monté. */
  archive: { lastArchivedTs: number; archiveDir: string; fileCount: number; totalBytes: number } | null;
  /** true si la session peut lancer les actions (admin ou groupe configuré). */
  canAct: boolean;
  /**
   * Shards InfluxDB par endpoint (GitHub #18) — santé de chaque instance sharded
   * (ping/version/bases/compteurs d'écriture/headroom). Vide si aucun shard
   * configuré (sharding dormant). L'instance globale est le corps de la réponse.
   */
  shards: InfluxShardHealth[];
  /**
   * Chantier 31 lot 4a — état des sauvegardes automatiques (add-only) : config
   * effective + dernier/prochain cycle. null si le planificateur n'est pas monté.
   */
  autoBackup?: InfluxAutoBackupState | null;
  /**
   * INF-B/B1 (plan 33) — état du consolidateur (add-only) : borne consolidée,
   * retard, dernier cycle, échecs, état par instance. null si non monté (mocks).
   */
  consolidation?: InfluxConsolidationState | null;
}

/** Santé d'un shard (même forme que le corps global, sans archive/canAct). */
export interface InfluxShardHealth {
  endpointId: string;
  url: string;
  enabled: boolean;
  ping: boolean;
  version: string | null;
  databases: Array<{ name: string; retention: string | null }>;
  write: InfluxWriteStats;
  fileEstimate: {
    chunkDays: number;
    chunkFiles: number;
    yearFiles: number;
    fileLimit: number;
    headroom: 'ok' | 'warn' | 'crit';
  };
}

/** Buckets adaptatifs par échelle unifiée (5m → tous) : granularité proportionnée à la fenêtre. */
const HISTORY_TF: Record<InfluxHistoryRange, { bucket: string; window: string; bucketSec: number }> = {
  '5m': { bucket: '1 minute', window: '5 minutes', bucketSec: 60 },
  hour: { bucket: '1 minute', window: '1 hour', bucketSec: 60 },
  day: { bucket: '5 minutes', window: '24 hours', bucketSec: 300 },
  week: { bucket: '15 minutes', window: '7 days', bucketSec: 900 },
  month: { bucket: '1 hour', window: '30 days', bucketSec: 3600 },
  year: { bucket: '6 hours', window: '365 days', bucketSec: 21600 },
  all: { bucket: '1 day', window: '3650 days', bucketSec: 86400 },
};
const HISTORY_CACHE_TTL_MS = 5 * 60_000;
// INF-B/B5 — explorateur : cache 15 min par base (spec 07 §B5 — stats à la
// demande, jamais en fond de tick).
const EXPLORE_CACHE_TTL_MS = 15 * 60_000;
// INF-B/B6 — ressources serveur (/metrics) : cache 60 s (spec 07 §B6).
const RESOURCES_CACHE_TTL_MS = 60_000;

// INF-B/B4 — fraîcheur : fenêtre 24 h (limite de fichiers InfluxDB 3 Core) + cache 1 min.
const FRESHNESS_WINDOW_SEC = 86_400;
const FRESHNESS_WINDOW = '24 hours';
const FRESHNESS_CACHE_TTL_MS = 60_000;

/**
 * Convertit une valeur SQL en nombre OU null (INF-B/B3 — santé plus juste) :
 * null/NaN → `null` = donnée INCONNUE (jamais un faux 0). Utilisé pour les
 * valeurs d'`InfluxHistoryPoint` — les buckets réels dont une colonne serait
 * null restent honnêtes (« pas de donnée » plutôt que « zéro »).
 */
function numOrNull(v: string | number | null | undefined): number | null {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * Complète la série d'historique : 1 point par bucket entre le 1er et le dernier
 * point réel. Un bucket sans data (serveur/InfluxDB arrêté) n'est pas renvoyé par
 * la requête SQL — sans comblement, ECharts relie linéairement les points restants
 * et dessine une fausse pente à travers le trou. Règle INF-B/B3 : pas de data →
 * `null` (santé INCONNUE — le front dessine un trou `connectNulls: false` + une
 * zone grisée, jamais un faux 0 qui ferait passer une panne pour « file vide »).
 * Série déjà continue → retournée telle quelle (fast path, zéro copie).
 */
function fillHistoryGaps(points: InfluxHistoryPoint[], bucketSec: number): InfluxHistoryPoint[] {
  if (points.length < 2) return points;
  const first = points[0].t;
  const last = points[points.length - 1].t;
  if (last - first === (points.length - 1) * bucketSec) return points;
  const byT = new Map(points.map((p) => [p.t, p]));
  const out: InfluxHistoryPoint[] = [];
  for (let t = first; t <= last; t += bucketSec) {
    out.push(byT.get(t) ?? { t, queueDepth: null, dropped: null, queryMs: null, enqueued: null, failedBatches: null });
  }
  return out;
}

export function registerInfluxDbRoutes(app: FastifyInstance, ctx: AppContext, collected?: CollectedData): void {
  const historyCache = new Map<string, { at: number; value: InfluxHistoryResponse }>();
  const tablesCache = new Map<string, { at: number; value: string[] }>();
  // INF-B/B2 — pertes fenêtrées : cache 5 min (comme l'historique — 3 requêtes
  // max() par appel, inutiles à plus haute fréquence).
  const lossesCache = { at: 0, value: null as InfluxLossesResponse | null };
  // INF-B/B5 — explorateur : cache 15 min PAR base (spec 07 §B5 — count/min/max
  // à la demande, jamais en fond de tick).
  const exploreCache = new Map<string, { at: number; value: InfluxExploreResponse }>();
  // INF-B/B6 — ressources serveur : cache 60 s (y compris le cas « indisponible »
  // — éviter de marteler un /metrics mort).
  const resourcesCache = { at: 0, value: null as InfluxResourcesResponse | null };

  /**
   * D7 (plan 32) — toute requête InfluxDB INTERACTIVE passe par le budget de
   * requêtes (`ctx.influxQueryGate`, concurrence bornée, priorité interactif >
   * fond). Optionnel : absent des mocks de tests → appel direct.
   */
  const gateQuery = <T>(fn: () => Promise<T>): Promise<T> =>
    ctx.influxQueryGate ? ctx.influxQueryGate.interactive(fn) : fn();
  // INF-B/B4 — fraîcheur des sources : cache 1 min (les requêtes max(time) 24 h
  // coûtent cher sur gros parc — spec 07 §B4 ; le fan-out shards est inside fanOutQuery).
  const freshnessCache = { at: 0, value: null as InfluxFreshnessResponse | null };

  // ---------- LECTURE ----------

  app.get('/api/influxdb', async (req, _reply): Promise<InfluxDbResponse> => {
    const influx = ctx.influx;
    const can = canAct(ctx, req);
    const archive = ctx.archiver ? ctx.archiver.getState() : null;
    // INF-B/B1 — état du consolidateur (null si non monté — mocks de tests).
    const consolidation = ctx.consolidator?.getState() ?? null;
    // Shards (GitHub #18) : santé de chaque instance sharded, en parallèle du global.
    const shardConfigs = configuredShards(ctx);
    const shards = await Promise.all(shardConfigs.map((s) => buildShardHealth(ctx, s.endpointId, s.url)));
    if (!influx.enabled) {
      return {
        enabled: false,
        ping: false,
        version: null,
        databases: [],
        write: influx.getStats(),
        query: influx.getQueryStats(),
        fileEstimate: influx.fileEstimate(),
        archive,
        canAct: can,
        shards,
        autoBackup: ctx.autoBackup?.getState() ?? null,
        consolidation,
      };
    }
    // Sous-lectures indépendantes et bornées : une qui échoue ne casse pas la route.
    const [ping, info, databases] = await Promise.all([influx.ping(), influx.getServerInfo(), influx.listDatabases()]);
    return {
      enabled: true,
      ping,
      version: info.version,
      databases,
      write: influx.getStats(),
      query: influx.getQueryStats(),
      fileEstimate: influx.fileEstimate(),
      archive,
      canAct: can,
      shards,
      autoBackup: ctx.autoBackup?.getState() ?? null,
      consolidation,
    };
  });

  app.get('/api/influxdb/history', async (req, _reply): Promise<InfluxHistoryResponse> => {
    const q = req.query as { range?: string };
    const range: InfluxHistoryRange =
      q.range && q.range in HISTORY_TF ? (q.range as InfluxHistoryRange) : 'day';
    const cached = historyCache.get(range);
    if (cached && Date.now() - cached.at < HISTORY_CACHE_TTL_MS) return cached.value;

    let value: InfluxHistoryResponse;
    if (influxReady(ctx)) {
      try {
        const { bucket, window, bucketSec } = HISTORY_TF[range];
        const rows = await ctx.influx.querySql<Record<string, string | number | null>>(
          ctx.influx.rawDb,
          `SELECT date_bin(INTERVAL '${bucket}', time) AS t,
                  max(queue_depth) AS queue_depth,
                  max(dropped_total) AS dropped_total,
                  avg(last_query_ms) AS query_ms,
                  max(enqueued_total) AS enqueued_total,
                  max(failed_batches_total) AS failed_batches_total
           FROM influxdb_self
           WHERE time >= now() - INTERVAL '${window}'
           GROUP BY t ORDER BY t`,
        );
        value = {
          range,
          points: fillHistoryGaps(
            rows.map((r) => ({
              t: influxTsToUnix(r.t),
              queueDepth: numOrNull(r.queue_depth),
              dropped: numOrNull(r.dropped_total),
              queryMs: numOrNull(r.query_ms),
              enqueued: numOrNull(r.enqueued_total),
              failedBatches: numOrNull(r.failed_batches_total),
            })),
            bucketSec,
          ),
          source: rows.length > 0 ? 'influx' : 'empty',
        };
      } catch (err) {
        ctx.logger.warn(`influxdb-history(${range}) : InfluxDB indisponible (${(err as Error).message})`);
        value = { range, points: [], source: 'empty' };
      }
    } else {
      value = { range, points: [], source: 'disabled' };
    }
    historyCache.set(range, { at: Date.now(), value });
    return value;
  });

  // ---------- INF-B/B2 : pertes fenêtrées depuis influxdb_self (spec 07 §B2) ----------

  /**
   * Fenêtres de pertes (figées) → bucket/fenêtre SQL — réutilise les échelles de
   * l'historique (24 h → 5 min, 7 j → 15 min, 30 j → 1 h). La résolution = bucket :
   * une remise à zéro survenue DANS un bucket peut être masquée par le max() —
   * limite documentée (computeWindowLoss).
   */
  const LOSSES_WINDOWS: Record<InfluxLossWindowKey, { bucket: string; window: string }> = {
    '24h': { bucket: HISTORY_TF.day.bucket, window: HISTORY_TF.day.window },
    '7d': { bucket: HISTORY_TF.week.bucket, window: HISTORY_TF.week.window },
    '30d': { bucket: HISTORY_TF.month.bucket, window: HISTORY_TF.month.window },
  };

  app.get('/api/influxdb/losses', async (_req, _reply): Promise<InfluxLossesResponse> => {
    const cached = lossesCache.value;
    if (cached && Date.now() - lossesCache.at < HISTORY_CACHE_TTL_MS) return cached;
    // Compteurs DEPUIS le démarrage (mémoire du processus courant — toujours
    // disponibles, même si InfluxDB est indisponible : c'est le compteur brut,
    // remis à zéro au restart — l'UI le libelle explicitement).
    const s = ctx.influx.getStats();
    const sinceStartup = { dropped: s.dropped, failedBatches: s.failedBatches, flushed: s.flushed };
    const zeroWindows = (): Record<InfluxLossWindowKey, InfluxLossWindow> => ({
      '24h': emptyLossWindow(),
      '7d': emptyLossWindow(),
      '30d': emptyLossWindow(),
    });
    let value: InfluxLossesResponse;
    if (!influxReady(ctx)) {
      value = { sinceStartup, windows: zeroWindows(), source: 'disabled' };
    } else {
      try {
        const entries = await Promise.all(
          (Object.keys(LOSSES_WINDOWS) as InfluxLossWindowKey[]).map(async (key) => {
            const { bucket, window } = LOSSES_WINDOWS[key];
            const rows = await ctx.influx.querySql<Record<string, string | number | null>>(
              ctx.influx.rawDb,
              `SELECT date_bin(INTERVAL '${bucket}', time) AS t,
                      max(dropped_total) AS dropped,
                      max(failed_batches_total) AS failed_batches,
                      max(flushed_total) AS flushed
               FROM influxdb_self
               WHERE time >= now() - INTERVAL '${window}'
               GROUP BY t ORDER BY t`,
            );
            const samples: InfluxCounterSample[] = rows.map((r) => ({
              t: influxTsToUnix(r.t),
              dropped: numOrNull(r.dropped),
              failedBatches: numOrNull(r.failed_batches),
              flushed: numOrNull(r.flushed),
            }));
            return [key, computeWindowLoss(samples)] as const;
          }),
        );
        value = {
          sinceStartup,
          windows: Object.fromEntries(entries) as Record<InfluxLossWindowKey, InfluxLossWindow>,
          source: entries.some(([, w]) => w.samples > 0) ? 'influx' : 'empty',
        };
      } catch (err) {
        ctx.logger.warn(`influxdb-losses : InfluxDB indisponible (${(err as Error).message})`);
        value = { sinceStartup, windows: zeroWindows(), source: 'empty' };
      }
    }
    lossesCache.value = value;
    lossesCache.at = Date.now();
    return value;
  });

  // ---------- INF-B/B5 : explorateur des bases (spec 07 §B5) ----------

  /**
   * Explorateur LECTURE SEULE (ouvert aux sessions, comme /tables) : par base,
   * les tables avec leur schéma (tags/champs typés) et des stats bornées
   * (count/min/max) — requêtes INTERACTIVES passées par le gate D7, cache
   * serveur 15 min par base. Chaque table est isolée : schéma ou stats en
   * échec → `null`/`[]` (honnête), jamais un 500 ni un faux 0.
   */
  app.get('/api/influxdb/explore', async (req, reply) => {
    const q = req.query as { db?: string };
    const db = q.db ?? ctx.influx.rawDb;
    if (!validName(db)) return reply.code(400).send({ error: 'invalid', code: 'bad-db' });
    const cached = exploreCache.get(db);
    if (cached && Date.now() - cached.at < EXPLORE_CACHE_TTL_MS) return cached.value;
    if (!influxReady(ctx)) return { db, tables: [], fetchedAt: Date.now() };
    try {
      const names = await gateQuery(() => ctx.influx.listTables(db));
      const tables = await Promise.all(
        names.map(async (name): Promise<InfluxExploreResponse['tables'][number]> => {
          let tags: string[] = [];
          let fields: InfluxExploreField[] = [];
          let rowCount: number | null = null;
          let firstAt: number | null = null;
          let lastAt: number | null = null;
          if (validName(name)) {
            try {
              const schema = await gateQuery(() => ctx.influx.tableSchema(db, name));
              if (schema) {
                tags = schema.tags;
                fields = schema.fields.map((f) => ({ name: f.name, type: f.type }));
              }
            } catch {
              /* schéma illisible → vide (honnête) */
            }
            try {
              const rows = await gateQuery(() =>
                ctx.influx.querySql<Record<string, string | number | null>>(
                  db,
                  `SELECT count() AS n, min(time) AS first_time, max(time) AS last_time FROM "${name}"`,
                ),
              );
              const r = rows[0];
              if (r) {
                rowCount = numOrNull(r.n);
                firstAt = r.first_time == null ? null : influxTsToUnix(r.first_time);
                lastAt = r.last_time == null ? null : influxTsToUnix(r.last_time);
              }
            } catch {
              /* stats KO → null (jamais un faux 0) */
            }
          }
          return { name, tags, fields, rowCount, firstAt, lastAt };
        }),
      );
      const value: InfluxExploreResponse = { db, tables, fetchedAt: Date.now() };
      exploreCache.set(db, { at: Date.now(), value });
      return value;
    } catch (err) {
      ctx.logger.warn(`influxdb-explore(${db}) : InfluxDB indisponible (${(err as Error).message})`);
      return { db, tables: [], fetchedAt: Date.now() };
    }
  });

  /**
   * Aperçu des 50 DERNIÈRES lignes d'une table (spec 07 §B5) — `LIMIT 50`,
   * chaînes tronquées à 200 caractères, gate D7. Pas de cache (clic utilisateur,
   * requête bornée). `truncated: true` = exactement 50 lignes (il peut y en
   * avoir davantage au-delà).
   */
  app.get('/api/influxdb/explore/preview', async (req, reply) => {
    const q = req.query as { db?: string; table?: string };
    const db = q.db ?? ctx.influx.rawDb;
    const table = q.table ?? '';
    if (!validName(db) || !validName(table)) return reply.code(400).send({ error: 'invalid', code: 'bad-params' });
    if (!influxReady(ctx)) return reply.code(503).send({ error: 'unavailable', code: 'influx-disabled' });
    try {
      const rows = await gateQuery(() =>
        ctx.influx.querySql<Record<string, string | number | null>>(
          db,
          `SELECT * FROM "${table}" ORDER BY time DESC LIMIT 50`,
        ),
      );
      const columns = rows.length > 0 ? Object.keys(rows[0]) : [];
      const truncate = (v: string | number | null): string | number | null =>
        typeof v === 'string' && v.length > 200 ? `${v.slice(0, 200)}…` : v;
      const value: InfluxExplorePreviewResponse = {
        db,
        table,
        columns,
        rows: rows.map((r) => columns.map((c) => truncate(r[c] ?? null))),
        truncated: rows.length === 50,
      };
      return value;
    } catch (err) {
      ctx.logger.warn(`influxdb-explore-preview(${db}.${table}) : ${(err as Error).message}`);
      return reply.code(502).send({ error: 'preview-failed', code: 'query-failed' });
    }
  });

  // ---------- INF-B/B6 : ressources du serveur InfluxDB (spec 07 §B6) ----------

  /**
   * Ressources via `/metrics` Prometheus (Bearer — `InfluxClient.getMetrics`) :
   * pool mémoire DataFusion, cache Parquet (+ hit rate), écritures serveur.
   * Parsing PUR shared (`buildInfluxResources`) — métrique absente = `null`
   * (jamais un faux 0) ; `/metrics` injoignable = `available: false` (l'UI
   * n'affiche rien d'inventé). Pas de CPU processus côté InfluxDB 3 Core.
   * Cache 60 s (y compris le cas indisponible).
   */
  app.get('/api/influxdb/resources', async (): Promise<InfluxResourcesResponse> => {
    const now = Date.now();
    if (resourcesCache.value && now - resourcesCache.at < RESOURCES_CACHE_TTL_MS) return resourcesCache.value;
    const text = influxReady(ctx) ? await ctx.influx.getMetrics() : null;
    const value = buildInfluxResources(text, now);
    resourcesCache.value = value;
    resourcesCache.at = now;
    return value;
  });

  // ---------- INF-B/B4 : fraîcheur des sources (spec 07 §B4) ----------

  app.get('/api/influxdb/freshness', async (_req, _reply): Promise<InfluxFreshnessResponse> => {
    const now = Date.now();
    const sources = INFLUX_FRESHNESS_SOURCES.map((s) => ({
      id: s.id,
      labelKey: s.labelKey,
      writer: s.writer,
      expectedSec: s.expectedSec,
      thresholdSec: FRESHNESS_THRESHOLD_FACTOR * s.expectedSec,
    }));
    const emptyCounts = { ok: 0, late: 0, silent: 0, never: 0, na: 0 };
    if (freshnessCache.value && now - freshnessCache.at < FRESHNESS_CACHE_TTL_MS) return freshnessCache.value;
    if (!influxReady(ctx)) {
      // InfluxDB désactivé → réponse honnête (enabled:false), PAS mise en cache
      // (l'état peut changer à tout moment).
      return { enabled: false, fetchedAt: now, windowSec: FRESHNESS_WINDOW_SEC, sources, rows: [], counts: emptyCounts };
    }
    // Nœuds attendus = nœuds du snapshot WS (un nœud sans aucune donnée Telegraf
    // apparaîtra « jamais vu »). Cluster = id de l'endpoint.
    const expected: ExpectedNode[] = [];
    // B1 : nb de VM EN MARCHE par nœud — `vm_metrics` muet + 0 VM running =
    // silence attendu (`na`) : une VM arrêtée ne produit aucune métrique runtime.
    const runningVmCountByNode: Record<string, number> = {};
    const multi = collected?.getMulti();
    for (const ep of multi?.endpoints ?? []) {
      for (const n of ep.snapshot?.nodes ?? []) {
        expected.push({ cluster: ep.id, node: n.node });
        // tout nœud attendu vaut 0 VM running par défaut, incrémenté ci-dessous —
        // sinon un nœud sans VM running serait ABSENT de la map (undefined ≠ 0)
        // et B1 ne se déclencherait pas.
        if (runningVmCountByNode[n.node] === undefined) runningVmCountByNode[n.node] = 0;
      }
      for (const vm of ep.snapshot?.vms ?? []) {
        if (vm.node && vm.status === 'running') runningVmCountByNode[vm.node] = (runningVmCountByNode[vm.node] ?? 0) + 1;
      }
    }
    // Une requête PAR SOURCE : dernier point par nœud (fenêtre 24 h — limite de
    // fichiers), fan-out shards (fanOutQuery). Table absente / échec → pas de
    // donnée pour cette source (muet/jamais vu, jamais une erreur 500).
    const data: Record<string, FreshnessDatum[]> = {};
    await Promise.all(
      INFLUX_FRESHNESS_SOURCES.map(async (s) => {
        try {
          const clusterSel = s.writer === 'poller' ? 'cluster, ' : '';
          const clusterGrp = s.writer === 'poller' ? ', cluster' : '';
          const rows = await fanOutQuery(
            ctx,
            'raw',
            `SELECT ${clusterSel}node, max(time) AS t FROM ${s.table} ` +
              `WHERE time >= now() - INTERVAL '${FRESHNESS_WINDOW}' GROUP BY node${clusterGrp}`,
          );
          data[s.id] = rows
            .filter((r) => r.node != null && r.t != null)
            .map((r) => ({
              node: String(r.node),
              lastTs: influxTsToUnix(r.t),
              ...(s.writer === 'poller' && r.cluster != null ? { cluster: String(r.cluster) } : {}),
            }));
        } catch {
          data[s.id] = [];
        }
      }),
    );
    const model = buildFreshnessModel({ now: Math.floor(now / 1000), windowSec: FRESHNESS_WINDOW_SEC, data, expected, runningVmCountByNode });
    const value: InfluxFreshnessResponse = {
      enabled: true,
      fetchedAt: now,
      windowSec: FRESHNESS_WINDOW_SEC,
      sources,
      rows: model.rows,
      counts: model.counts,
    };
    freshnessCache.at = now;
    freshnessCache.value = value;
    return value;
  });

  app.get('/api/influxdb/tables', async (req, reply) => {
    if (!influxReady(ctx)) return reply.code(404).send({ error: 'not-found', code: 'influx-disabled' });
    const q = req.query as { db?: string; shard?: string };
    // Sharding (GitHub #18) : `?shard=<endpointId>` → tables de la base du shard
    // (repli global si endpoint inconnu / sharding dormant).
    const client = q.shard ? ctx.influxShards?.forEndpoint(q.shard) ?? ctx.influx : ctx.influx;
    const db = q.db ?? client.aggDb;
    if (!validName(db)) return reply.code(400).send({ error: 'invalid', code: 'bad-db' });
    const cacheKey = `${q.shard ?? 'global'}/${db}`;
    const cached = tablesCache.get(cacheKey);
    if (cached && Date.now() - cached.at < HISTORY_CACHE_TTL_MS) return { db, tables: cached.value };
    // Défensif : InfluxDB indispo en cours de requête → [] (pas de crash de la route).
    const tables = await client.listTables(db);
    tablesCache.set(cacheKey, { at: Date.now(), value: tables });
    return { db, tables };
  });

  app.get('/api/influxdb/backups', async (_req, reply) => {
    if (!ctx.archiver) return reply.code(503).send({ error: 'unavailable', code: 'archiver-missing' });
    return { backups: ctx.archiver.listBackups() };
  });

  /**
   * Calculateur de dimensionnement (P3, GitHub #19) : parc réel (VMs/nœuds/
   * datastores du dernier poll) + tick → config recommandée + justification +
   * avertissements si la config actuelle est sous-dimensionnée. Lecture seule.
   */
  app.get('/api/influxdb/sizing', async (_req, reply) => {
    if (!collected) return reply.code(503).send({ error: 'unavailable', code: 'poller-missing' });
    const input = collected.getSizingInput();
    const sizing = computeInfluxSizing({
      ...input,
      current: {
        queueMax: ctx.config.influx.queueMax,
        flushMaxLines: ctx.config.influx.flushMaxLines,
        queryFileLimit: ctx.config.influx.queryFileLimit,
      },
    });
    return { input, sizing };
  });

  // ---------- ACTIONS (guard : admin ou groupe configuré) ----------

  app.post('/api/influxdb/actions/flush', async (req, reply) => {
    if (!influxReady(ctx)) return reply.code(404).send({ error: 'not-found', code: 'influx-disabled' });
    await ctx.influx.flush();
    const s = ctx.influx.getStats();
    auditAction(ctx, req, 'flush');
    return { ok: true, queueDepth: s.queueDepth, flushed: s.flushed };
  });

  app.post('/api/influxdb/actions/archive/run', async (req, reply) => {
    if (!ctx.archiver) return reply.code(503).send({ error: 'unavailable', code: 'archiver-missing' });
    // Lot 20.4 : passe par une tâche (socle K3) — JSON { ok, archived } inchangé.
    const r = await submitAndWait(ctx, req, reply, 'influxdb.archive.run', {});
    if (r === WAIT_FAILED) return;
    auditAction(ctx, req, 'archive/run', { archived: r });
    return { ok: true, archived: r };
  });

  app.post('/api/influxdb/actions/archive/reset', async (req, reply) => {
    if (!ctx.archiver) return reply.code(503).send({ error: 'unavailable', code: 'archiver-missing' });
    const lastArchivedTs = ctx.archiver.resetState();
    auditAction(ctx, req, 'archive/reset', { lastArchivedTs });
    return { ok: true, lastArchivedTs };
  });

  app.post('/api/influxdb/actions/export', async (req, reply) => {
    if (!ctx.archiver) return reply.code(503).send({ error: 'unavailable', code: 'archiver-missing' });
    const body = (req.body ?? {}) as {
      tables?: string[];
      table?: string;
      from?: number;
      to?: number;
      format?: 'csv' | 'parquet';
    };
    // tables[] (multi-export → ZIP) ; repli legacy table (string) → [table].
    const tables =
      Array.isArray(body.tables) && body.tables.length > 0
        ? [...new Set(body.tables)]
        : validName(body.table)
          ? [body.table]
          : null;
    if (!tables) return reply.code(400).send({ error: 'invalid', code: 'bad-table' });
    if (!tables.every((t) => validName(t))) return reply.code(400).send({ error: 'invalid', code: 'bad-table' });
    const from = Number(body.from);
    const to = Number(body.to);
    if (!Number.isFinite(from) || !Number.isFinite(to) || from <= 0 || to <= 0 || from >= to) {
      return reply.code(400).send({ error: 'invalid', code: 'bad-range' });
    }
    // format (GitHub #15) : 'csv' (défaut) ou 'parquet' (1 fichier/tranche de 30 j).
    const format: 'csv' | 'parquet' = body.format ?? 'csv';
    if (format !== 'csv' && format !== 'parquet') {
      return reply.code(400).send({ error: 'invalid', code: 'bad-format' });
    }
    // Lot 20.4 : les deux modes passent par une tâche `influxdb.export`
    // (socle K3 — le handler écrit le ZIP en flux, 20.3, et dépose l'artefact
    // K4). Le contrat JSON/binaire et les en-têtes sont inchangés.
    const r = await submitAndWait(ctx, req, reply, 'influxdb.export', { tables, from, to, format });
    if (r === WAIT_FAILED) return;
    const res = r as { filename: string; file: string; exports: Array<{ table: string; rows: number | null; files: number }> };
    // ?download=1 : téléchargement direct. Lot 20.3 (INF-A, I1c) : le ZIP est
    // écrit sur disque par le builder EN FLUX puis streamé (plus de buffer
    // entier en mémoire) ; le fichier temporaire est supprimé après envoi
    // (événement 'close' du stream, émis après finish OU erreur/abort client).
    // Résumé dans X-Export-Summary (JSON), en-têtes et réponse inchangés.
    if ((req.query as { download?: string }).download === '1') {
      const rows = res.exports.reduce((s, e) => s + (e.rows ?? 0), 0);
      auditAction(ctx, req, 'export', { tables, from, to, rows, format, mode: 'download' });
      reply.header('Content-Type', 'application/zip');
      reply.header('Content-Disposition', `attachment; filename="${res.filename}"`);
      reply.header('X-Export-Summary', JSON.stringify({ tables: res.exports.length, rows, format, file: res.filename }));
      const stream = createReadStream(res.file);
      stream.on('close', () => {
        try {
          unlinkSync(res.file);
        } catch {
          // déjà supprimé (double fermeture) — sans impact
        }
      });
      return reply.send(stream);
    }
    auditAction(ctx, req, 'export', {
      tables,
      from,
      to,
      rows: res.exports.reduce((s, e) => s + (e.rows ?? 0), 0),
      format,
    });
    return { ok: true, file: res.file, exports: res.exports };
  });

  app.get('/api/influxdb/actions/download', async (req, reply) => {
    if (!ctx.archiver) return reply.code(503).send({ error: 'unavailable', code: 'archiver-missing' });
    const file = (req.query as { file?: string }).file ?? '';
    // Fichiers d'export ad-hoc (ZIP/CSV, dossier d'archivage) ou de sauvegarde
    // (ZIP, dossier de sauvegardes) : basename + pattern fixe → pas de path
    // traversal (aucun « / » possible).
    let baseDir: string;
    if (/^export-[\w.-]+\.(zip|csv)$/.test(file)) {
      baseDir = path.resolve(ctx.config.influx.archiveDir);
    } else if (/^backup-[\w.-]+\.zip$/.test(file)) {
      baseDir = path.resolve(ctx.config.influx.backupDir);
    } else {
      return reply.code(400).send({ error: 'invalid', code: 'bad-file' });
    }
    const full = path.join(baseDir, file);
    if (!full.startsWith(baseDir + path.sep)) {
      return reply.code(400).send({ error: 'invalid', code: 'bad-file' });
    }
    if (!existsSync(full)) return reply.code(404).send({ error: 'not-found', code: 'file-not-found' });
    reply.header('Content-Type', file.endsWith('.zip') ? 'application/zip' : 'text/csv; charset=utf-8');
    reply.header('Content-Disposition', `attachment; filename="${file}"`);
    // En flux (plan 20, lot 20.2 — INF-A/I1b) : plus de lecture mémoire du
    // fichier entier ; Fastify pipe le stream (backpressure géré). octets,
    // en-têtes et statuts inchangés.
    return reply.send(createReadStream(full));
  });

  app.post('/api/influxdb/actions/database/recreate', async (req, reply) => {
    if (!influxReady(ctx)) return reply.code(404).send({ error: 'not-found', code: 'influx-disabled' });
    const body = (req.body ?? {}) as { db?: string; retention?: string; force?: boolean; backup?: boolean; shard?: unknown };
    if (!validName(body.db)) return reply.code(400).send({ error: 'invalid', code: 'bad-db' });
    if (body.retention !== undefined && !RETENTION_RE.test(body.retention)) {
      return reply.code(400).send({ error: 'invalid', code: 'bad-retention' });
    }
    // 69 W3 (INF-F D3) — `shard` add-only : TOUTE l'action (vérif, pré-sauvegarde,
    // drop+create) suit la cible — cohérence exigeante sur action destructive.
    const tgt = shardTarget(ctx, body.shard);
    if ('error' in tgt) return reply.code(400).send({ error: 'invalid', code: 'unknown-instance', message: tgt.error });
    const dbs = await tgt.client.listDatabases();
    if (!dbs.some((d) => d.name === body.db)) return reply.code(404).send({ error: 'not-found', code: 'db-not-found' });
    // INF-C : base active → `force: true` explicite requis ; tâche en cours sur la
    // même base → 409 (pas d'action destructive pendant un traitement).
    if (body.force !== true && activeDbs(ctx).has(body.db)) {
      return reply.code(400).send({ error: 'invalid', code: 'force-required', message: 'base active — la collecte va la réécrire ; « force: true » explicite requis' });
    }
    if (taskBusyOnDb(ctx, body.db)) {
      return reply.code(409).send({ error: 'busy', code: 'task-running', message: 'une tâche est déjà en cours sur cette base' });
    }
    // INF-C : sauvegarde préalable (`backup: true`, case cochée par défaut côté web)
    // — doit réussir avant le drop+create (sinon l'action n'a pas lieu).
    let backupFile: string | null = null;
    if (body.backup) {
      if (!ctx.archiver) return reply.code(503).send({ error: 'unavailable', code: 'archiver-missing' });
      // 69 W3 — pré-sauvegarde sur la cible (sans shard : appel mono-argument
      // STRICTEMENT identique à l'historique — add-only intégral).
      const b = tgt.endpointId
        ? await ctx.archiver.backupDatabase(body.db, { client: tgt.client, endpointId: tgt.endpointId })
        : await ctx.archiver.backupDatabase(body.db);
      backupFile = b.file;
    }
    await tgt.client.dropDatabase(body.db);
    await tgt.client.createDatabase(body.db, body.retention);
    auditAction(ctx, req, 'database/recreate', { db: body.db, retention: body.retention ?? null, backup: backupFile, ...(tgt.endpointId ? { shard: tgt.endpointId } : {}) });
    return { ok: true, db: body.db, retention: body.retention ?? null, backup: backupFile };
  });

  app.post('/api/influxdb/actions/database/backup', async (req, reply) => {
    if (!influxReady(ctx)) return reply.code(404).send({ error: 'not-found', code: 'influx-disabled' });
    if (!ctx.archiver) return reply.code(503).send({ error: 'unavailable', code: 'archiver-missing' });
    const body = (req.body ?? {}) as { db?: string; shard?: unknown };
    if (!validName(body.db)) return reply.code(400).send({ error: 'invalid', code: 'bad-db' });
    // 69 W3 (INF-F D3) — `shard` add-only : cible l'instance du shard (connue).
    const tgt = shardTarget(ctx, body.shard);
    if ('error' in tgt) return reply.code(400).send({ error: 'invalid', code: 'unknown-instance', message: tgt.error });
    const dbs = await tgt.client.listDatabases();
    if (!dbs.some((d) => d.name === body.db)) return reply.code(404).send({ error: 'not-found', code: 'db-not-found' });
    // Lot 20.4 : passe par une tâche `influxdb.backup` (socle K3 — progression
    // par table, annulable) ; JSON de réponse inchangé (plan 07 A2.8).
    // 69 W3 — `endpointId` add-only (le handler cible le client du shard).
    const r = await submitAndWait(ctx, req, reply, 'influxdb.backup', { db: body.db, ...(tgt.endpointId ? { endpointId: tgt.endpointId } : {}) });
    if (r === WAIT_FAILED) return;
    const res = r as { file: string; tables: Array<{ table: string; rows: number }>; totalRows: number };
    auditAction(ctx, req, 'database/backup', { db: body.db, file: res.file, tables: res.tables.length, rows: res.totalRows, ...(tgt.endpointId ? { shard: tgt.endpointId } : {}) });
    return { ok: true, db: body.db, file: res.file, dir: ctx.config.influx.backupDir, tables: res.tables, totalRows: res.totalRows };
  });

  app.post('/api/influxdb/actions/database/restore', async (req, reply) => {
    if (!influxReady(ctx)) return reply.code(404).send({ error: 'not-found', code: 'influx-disabled' });
    if (!ctx.archiver) return reply.code(503).send({ error: 'unavailable', code: 'archiver-missing' });
    const body = (req.body ?? {}) as { file?: string };
    // basename + pattern fixe → pas de path traversal (aucun « / » possible).
    if (typeof body.file !== 'string' || !/^backup-[\w.-]+\.zip$/.test(body.file)) {
      return reply.code(400).send({ error: 'invalid', code: 'bad-file' });
    }
    // INF-D (plan 53) — options ADD-ONLY (D8/D9 : pas de nouvelle route,
    // dryRun + cible dans le corps). Normalisation + validation (D1-D3),
    // erreur → 400 AVANT toute soumission de tâche. Sans options :
    // comportement strictement identique à 20.2.
    const norm = normalizeRestoreOptions(body);
    if ('error' in norm) {
      return reply.code(400).send({ error: 'invalid', code: 'bad-options', message: norm.error });
    }
    const o = norm.options;
    // new-db (D1) : pré-check 409 si la cible existe déjà (pas d'écrasement
    // silencieux — pattern INF-C : échec AVANT soumission ; l'archiver re-vérifie).
    if (o.target === 'new-db') {
      const dbs = await ctx.influx.listDatabases();
      if (dbs.some((d) => d.name === o.targetDb)) {
        return reply.code(409).send({ error: 'conflict', code: 'db-exists', message: `base « ${o.targetDb} » déjà existante` });
      }
    }
    // Lot 20.4 : passe par une tâche `influxdb.restore` (signal 20.2). Le
    // « backup not found » est mappé en 404 par submitAndWait (contrat legacy).
    // INF-D : les options voyagent en params de la tâche (le handler les
    // re-normalise défensivement) ; legacy = { file } seul.
    const params: Record<string, unknown> = { file: body.file };
    if (o.target !== 'original') params.target = o.target;
    if (o.targetDb) params.targetDb = o.targetDb;
    if (o.tables) params.tables = o.tables;
    if (o.from !== null) params.from = o.from;
    if (o.to !== null) params.to = o.to;
    if (o.dryRun) params.dryRun = true;
    if (o.force) params.force = true;
    // INF-F (plan 55 — D2) : override d'instance add-only (undefined = manifeste).
    if (o.instance !== undefined) params.instance = o.instance;
    // 65 W1 (INF-D V2) — add-only : ns + plages par table (striés à la
    // sérialisation quand absents → contrat legacy inchangé).
    if (o.ns !== 'preserve') params.ns = o.ns;
    if (o.ranges !== null) params.ranges = o.ranges;
    const r = await submitAndWait(ctx, req, reply, 'influxdb.restore', params);
    if (r === WAIT_FAILED) return;
    // Rapport = SUPERSET (D8) : champs legacy (db, tables[].written/skipped)
    // conservés ; target/dryRun/warnings ajoutés en suffixe (undefined sous
    // mock → striés à la sérialisation, contrat legacy préservé).
    const res = r as RestoreReport;
    // Audit : traçabilité essai à blanc + cible (INF-D) — champs conditionnels
    // (payload d'audit legacy strictement identique sans options).
    auditAction(ctx, req, 'database/restore', {
      file: body.file,
      db: res.db,
      tables: res.tables.length,
      rows: res.tables.reduce((s, t) => s + t.written, 0),
      ...(o.target !== 'original' ? { target: o.target } : {}),
      ...(o.dryRun ? { dryRun: true } : {}),
    });
    // INF-F (plan 55 — D1) : l'instance d'écriture EFFECTIVE voyage dans la
    // réponse (add-only ; undefined strié à la sérialisation → contrat legacy
    // inchangé ; null = globale explicite). Sans ce champ le dialogue web
    // retombait sur « Instance globale » quelle que soit la cible routée.
    return { ok: true, db: res.db, tables: res.tables, target: res.target, dryRun: res.dryRun, warnings: res.warnings, instance: res.instance };
  });

  app.post('/api/influxdb/actions/database/drop', async (req, reply) => {
    if (!influxReady(ctx)) return reply.code(404).send({ error: 'not-found', code: 'influx-disabled' });
    const body = (req.body ?? {}) as { db?: string; backup?: boolean; force?: boolean; shard?: unknown };
    if (!validName(body.db)) return reply.code(400).send({ error: 'invalid', code: 'bad-db' });
    // 69 W3 (INF-F D3) — `shard` add-only : toute l'action suit la cible.
    const tgt = shardTarget(ctx, body.shard);
    if ('error' in tgt) return reply.code(400).send({ error: 'invalid', code: 'unknown-instance', message: tgt.error });
    const dbs = await tgt.client.listDatabases();
    if (!dbs.some((d) => d.name === body.db)) return reply.code(404).send({ error: 'not-found', code: 'db-not-found' });
    // INF-C : base active → `force: true` explicite requis ; tâche en cours sur la
    // même base → 409.
    if (body.force !== true && activeDbs(ctx).has(body.db)) {
      return reply.code(400).send({ error: 'invalid', code: 'force-required', message: 'base active — la collecte va la réécrire ; « force: true » explicite requis' });
    }
    if (taskBusyOnDb(ctx, body.db)) {
      return reply.code(409).send({ error: 'busy', code: 'task-running', message: 'une tâche est déjà en cours sur cette base' });
    }
    // `backup: true` → sauvegarde préalable OBLIGATOIRE (doit réussir) avant le drop.
    let backupFile: string | null = null;
    if (body.backup) {
      if (!ctx.archiver) return reply.code(503).send({ error: 'unavailable', code: 'archiver-missing' });
      // 69 W3 — pré-sauvegarde sur la cible (sans shard : appel mono-argument
      // STRICTEMENT identique à l'historique — add-only intégral).
      const b = tgt.endpointId
        ? await ctx.archiver.backupDatabase(body.db, { client: tgt.client, endpointId: tgt.endpointId })
        : await ctx.archiver.backupDatabase(body.db);
      backupFile = b.file;
    }
    await tgt.client.dropDatabase(body.db);
    auditAction(ctx, req, 'database/drop', { db: body.db, backup: backupFile, ...(tgt.endpointId ? { shard: tgt.endpointId } : {}) });
    return { ok: true, db: body.db, backup: backupFile };
  });

  app.post('/api/influxdb/actions/table/drop', async (req, reply) => {
    if (!influxReady(ctx)) return reply.code(404).send({ error: 'not-found', code: 'influx-disabled' });
    const body = (req.body ?? {}) as { db?: string; table?: string; backup?: boolean; shard?: unknown };
    if (!validName(body.db) || !validName(body.table)) return reply.code(400).send({ error: 'invalid', code: 'bad-name' });
    // 69 W3 (INF-F D3) — `shard` add-only : toute l'action suit la cible.
    const tgt = shardTarget(ctx, body.shard);
    if ('error' in tgt) return reply.code(400).send({ error: 'invalid', code: 'unknown-instance', message: tgt.error });
    // INF-C : tâche en cours sur la même base → 409 ; base puis table doivent
    // exister avant le drop (avant : drop silencieux sur une table absente).
    if (taskBusyOnDb(ctx, body.db)) {
      return reply.code(409).send({ error: 'busy', code: 'task-running', message: 'une tâche est déjà en cours sur cette base' });
    }
    const dbs = await tgt.client.listDatabases();
    if (!dbs.some((d) => d.name === body.db)) return reply.code(404).send({ error: 'not-found', code: 'db-not-found' });
    const tables = await tgt.client.listTables(body.db);
    if (!tables.includes(body.table)) return reply.code(404).send({ error: 'not-found', code: 'table-not-found' });
    // INF-C : sauvegarde préalable (`backup: true`) — sauvegarde la base ENTIÈRE
    // (la table est restaurable depuis elle ; pas de restauration à la table).
    let backupFile: string | null = null;
    if (body.backup) {
      if (!ctx.archiver) return reply.code(503).send({ error: 'unavailable', code: 'archiver-missing' });
      // 69 W3 — pré-sauvegarde sur la cible (sans shard : appel mono-argument
      // STRICTEMENT identique à l'historique — add-only intégral).
      const b = tgt.endpointId
        ? await ctx.archiver.backupDatabase(body.db, { client: tgt.client, endpointId: tgt.endpointId })
        : await ctx.archiver.backupDatabase(body.db);
      backupFile = b.file;
    }
    await tgt.client.dropTable(body.db, body.table);
    auditAction(ctx, req, 'table/drop', { db: body.db, table: body.table, backup: backupFile, ...(tgt.endpointId ? { shard: tgt.endpointId } : {}) });
    return { ok: true, db: body.db, table: body.table, backup: backupFile };
  });

  // ---------- CHANTIER 30 — diagnostic / redémarrage / réparation (module V2) ----------
  //
  // D1 (décision utilisateur 2026-12-21) : restart/repair = ADMIN STRICT — le
  // guard global /api/influxdb/actions/* laisse passer les groupes
  // INFLUX_ACTION_GROUPS, d'où le contrôle admin EXPLICITE en plus ; repair-status
  // = gate canAct. Les kinds `influxdb.restart|repair` ne sont PAS dans
  // INFLUX_TASK_KINDS (soumission générique POST /tasks = canAct → contournement
  // du admin-only : interdit). Single-flight : verrou « une tâche active » du
  // store K3 (409 busy).

  app.get('/api/influxdb/repair-status', async (req, reply) => {
    if (!canAct(ctx, req)) return reply.code(403).send({ error: 'forbidden', code: 'influx-actions-group' });
    try {
      reply.send(await repairStatus(ctx));
    } catch (err) {
      reply.code(500).send({ error: 'internal', code: 'repair-status', message: (err as Error).message });
    }
  });

  app.post('/api/influxdb/actions/restart', async (req, reply) => {
    const user = req.authUser;
    if (!user || user.role !== 'admin') return reply.code(403).send({ error: 'admin-only', code: 'admin-required' });
    const r = await submitAndWait(ctx, req, reply, 'influxdb.restart', {});
    if (r === WAIT_FAILED) return;
    const res = r as RestartReport;
    // Audit même en échec (ok:false → 422) : la TENTATIVE est tracée (ops d'infra).
    auditAction(ctx, req, 'restart', { ok: res.ok, durationMs: res.durationMs, healthy: res.healthy });
    if (!res.ok) return reply.code(422).send(res);
    reply.send(res);
  });

  app.post('/api/influxdb/actions/repair', async (req, reply) => {
    const user = req.authUser;
    if (!user || user.role !== 'admin') return reply.code(403).send({ error: 'admin-only', code: 'admin-required' });
    const r = await submitAndWait(ctx, req, reply, 'influxdb.repair', {});
    if (r === WAIT_FAILED) return;
    const res = r as RepairReport;
    auditAction(ctx, req, 'repair', {
      ok: res.ok,
      durationMs: res.durationMs,
      healthy: res.healthy,
      quarantined: res.quarantined?.length ?? 0,
      failed: res.failed?.length ?? 0,
    });
    if (!res.ok) return reply.code(422).send(res);
    reply.send(res);
  });

  // ---------- TÂCHES (lot 20.4, INF-A/I2 — socle K3) ----------
  //
  // ÉCRITURE (POST) : guard = admin OU groupe INFLUX_ACTION_GROUPS (préfixe
  // /api/influxdb/tasks, guard.ts). LECTURE (GET) : ouverte à toute session
  // (comme /backups). Le verrou « une seule tâche active à la fois » est DANS
  // le store (TaskBusyError) ; le doublon même cible est détecté avant submit.

  app.post('/api/influxdb/tasks', async (req, reply) => {
    if (!influxReady(ctx)) return reply.code(404).send({ error: 'not-found', code: 'influx-disabled' });
    if (!ctx.archiver) return reply.code(503).send({ error: 'unavailable', code: 'archiver-missing' });
    const runner = ctx.tasksRunner;
    const store = ctx.tasks;
    if (!runner || !store) return reply.code(503).send({ error: 'unavailable', code: 'runner-missing' });
    const body = (req.body ?? {}) as { kind?: string; params?: unknown };
    if (typeof body.kind !== 'string' || !(INFLUX_TASK_KINDS as readonly string[]).includes(body.kind)) {
      return reply.code(400).send({ error: 'invalid', code: 'bad-kind' });
    }
    // Doublon : même kind ET mêmes params pertinents déjà actif → 409 duplicate
    // (le cas « même kind, cible différente » tombe en 409 busy via le store).
    const active = store.activeTask();
    if (
      active &&
      active.kind === body.kind &&
      taskTargetKey(body.kind, active.params) === taskTargetKey(body.kind, body.params)
    ) {
      return reply.code(409).send({ error: 'busy', code: 'duplicate', active: activeBrief(active) });
    }
    try {
      const task = runner.submit(body.kind, body.params, req.authUser?.id);
      return reply.code(202).send({ id: task.id, task });
    } catch (err) {
      if (err instanceof TaskBusyError) {
        return reply.code(409).send({ error: 'busy', code: 'busy', active: activeBrief(err.active) });
      }
      throw err;
    }
  });

  app.get('/api/influxdb/tasks', async (req, reply) => {
    const store = ctx.tasks;
    if (!store) return reply.code(503).send({ error: 'unavailable', code: 'tasks-missing' });
    const q = req.query as { kind?: string; status?: string; limit?: string };
    const status = q.status && TASK_STATUSES.has(q.status) ? (q.status as TaskStatus) : undefined;
    const limitN = Number(q.limit);
    const limit = Number.isFinite(limitN) && limitN > 0 ? Math.min(Math.floor(limitN), 500) : 50;
    // Le store est GLOBAL (socle K3 partagé) : sans filtre kind, on ne liste
    // que les tâches InfluxDB (préfixe) — le plafond du store (1000) est
    // demandé, puis filtrage + slice à `limit`.
    let tasks = store.list({ kind: q.kind, status, limit: 1000 });
    if (!q.kind) tasks = tasks.filter((t) => t.kind.startsWith('influxdb.'));
    return { tasks: tasks.slice(0, limit) };
  });

  app.get('/api/influxdb/tasks/:id', async (req, reply) => {
    const store = ctx.tasks;
    if (!store) return reply.code(503).send({ error: 'unavailable', code: 'tasks-missing' });
    const id = (req.params as { id: string }).id;
    const task = store.get(id);
    if (!task || !task.kind.startsWith('influxdb.')) {
      return reply.code(404).send({ error: 'not-found', code: 'task-not-found' });
    }
    return { task };
  });

  app.post('/api/influxdb/tasks/:id/cancel', async (req, reply) => {
    const runner = ctx.tasksRunner;
    const store = ctx.tasks;
    if (!runner || !store) return reply.code(503).send({ error: 'unavailable', code: 'runner-missing' });
    const id = (req.params as { id: string }).id;
    const task = store.get(id);
    if (!task || !task.kind.startsWith('influxdb.')) {
      return reply.code(404).send({ error: 'not-found', code: 'task-not-found' });
    }
    if (TERMINAL_STATUSES.includes(task.status)) {
      return reply.code(409).send({ error: 'conflict', code: 'task-finished', status: task.status });
    }
    // Annulation coopérative : statut cancelled + abort du signal (le handler
    // surveille ; les writers .part se nettoient en échec — 20.1/20.2/20.3).
    const ok = runner.cancel(id);
    if (!ok) {
      // race : la tâche est passée en terminal entre la lecture et le cancel.
      return reply.code(409).send({ error: 'conflict', code: 'task-finished' });
    }
    return { ok: true };
  });
}
