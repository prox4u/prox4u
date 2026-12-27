import type { AppContext } from '../../core/poller.js';
import type { TaskHandlerContext } from '../../core/task-runner.js';
import { TERMINAL_STATUSES, type SystemTask } from '../../core/task-store.js';
import { normalizeRestoreOptions } from '@prox4u/shared';
import { repairInfluxWal, restartInflux } from './repair.js';

/**
 * Tâches système InfluxDB (plan 20, lot 20.4 — INF-A, I2) : PREMIER
 * consommateur du socle K3 (`TaskStore` / `TaskRunner` / `ArtifactStore`).
 *
 * Six handlers, enregistrés auprès du TaskRunner (`registerInfluxDbTasks`,
 * appelé depuis `registerInfluxDbModule`) — les quatre premiers dans la
 * whitelist générique `INFLUX_TASK_KINDS` :
 *  - `influxdb.backup`      { db }                          → backupDatabase (progression par table)
 *  - `influxdb.restore`     { file, target?, targetDb?, tables?, from?, to?, dryRun?, force? }
 *                           → restoreBackup (signal 20.2 ; options INF-D plan 53)
 *  - `influxdb.export`      { tables, from, to, format }    → buildTablesZip + artefact K4 (putFile)
 *  - `influxdb.archive.run` { }                             → runNow
 *  - `influxdb.restart`     { }   (chantier 30 — HORS whitelist : admin strict,
 *                                  routes /actions/restart uniquement)
 *  - `influxdb.repair`      { }   (chantier 30 — idem, /actions/repair)
 *
 * La validation des params est DANS le handler (le handler est le contrat :
 * mêmes regex que les routes) — un paramètre invalide produit une tâche
 * `failed` avec un message explicite, pas une exception à la soumission.
 *
 * Annulation : le runner abort le signal ; les handlers le transmettent à
 * l'archiver (vérifié entre tables/tranches — `.part` nettoyé par les writers).
 * `runNow` ne surveille pas le signal : un cycle lancé se termine (la tâche
 * annulée garde son statut terminal — le résultat est ignoré par le runner).
 *
 * Audit (C9) : `influxTaskAuditHook` — une entrée `influxdb.task` par tâche
 * TERMINALE (branché sur TaskRunner.onTaskEvent dans index.ts).
 */

/** Kinds de tâches InfluxDB (whitelist de POST /api/influxdb/tasks). */
export const INFLUX_TASK_KINDS = [
  'influxdb.backup',
  'influxdb.restore',
  'influxdb.export',
  'influxdb.archive.run',
] as const;
export type InfluxTaskKind = (typeof INFLUX_TASK_KINDS)[number];

/** Pattern des fichiers de sauvegarde (même regex que la route restore legacy). */
const BACKUP_FILE_RE = /^backup-[\w.-]+\.zip$/;
/** Noms db/table : alphanumérique + `_`/`-`, borné (même règle que routes.ts). */
const NAME_RE = /^[a-zA-Z0-9_-]+$/;

function validName(s: unknown): s is string {
  return typeof s === 'string' && s.length > 0 && s.length <= 64 && NAME_RE.test(s);
}

/** Params d'une tâche (objet libre — défaut {} si absent). */
function paramsOf(task: SystemTask): Record<string, unknown> {
  return task.params && typeof task.params === 'object' ? (task.params as Record<string, unknown>) : {};
}

function requireArchiver(ctx: AppContext): NonNullable<AppContext['archiver']> {
  const archiver = ctx.archiver;
  if (!archiver) throw new Error('archiver indisponible (InfluxDB désactivé ?)');
  return archiver;
}

/**
 * Enregistre les 4 handlers de tâches InfluxDB auprès du runner.
 * No-op si `ctx.tasksRunner` est absent (mocks de tests, rôle edge).
 */
export function registerInfluxDbTasks(ctx: AppContext): void {
  const runner = ctx.tasksRunner;
  if (!runner) return;

  runner.register('influxdb.backup', async ({ task, report, signal }: TaskHandlerContext) => {
    const archiver = requireArchiver(ctx);
    const db = paramsOf(task).db;
    if (!validName(db)) throw new Error('paramètres invalides : db');
    return archiver.backupDatabase(db, {
      signal,
      onTable: (done, total, table) => report({ current: done, total, label: table }),
    });
  });

  runner.register('influxdb.restore', async ({ task, report, signal }: TaskHandlerContext) => {
    const archiver = requireArchiver(ctx);
    const p = paramsOf(task);
    const file = p.file;
    if (typeof file !== 'string' || !BACKUP_FILE_RE.test(file)) {
      throw new Error('paramètres invalides : file');
    }
    // INF-D (plan 53) — options ADD-ONLY : re-normalisation défensive (la route
    // a déjà validé ; un appel direct sans options = comportement 20.2).
    const norm = normalizeRestoreOptions(p);
    if ('error' in norm) throw new Error(`paramètres invalides : ${norm.error}`);
    const o = norm.options;
    // L'existence est vérifiée PAR restoreBackup (message « backup not found »
    // identique — les routes legacy le mappent en 404 file-not-found, y compris
    // via submitAndWait sur l'échec de la tâche).
    return archiver.restoreBackup(file, {
      signal,
      target: o.target,
      targetDb: o.targetDb || undefined,
      tables: o.tables,
      from: o.from,
      to: o.to,
      dryRun: o.dryRun,
      force: o.force,
      onTable: (done, total, table) => report({ current: done, total, label: table }),
    });
  });

  runner.register('influxdb.export', async ({ task, report, signal }: TaskHandlerContext) => {
    const archiver = requireArchiver(ctx);
    const p = paramsOf(task);
    const tables = p.tables;
    if (!Array.isArray(tables) || tables.length === 0 || !tables.every((t) => validName(t))) {
      throw new Error('paramètres invalides : tables');
    }
    const from = Number(p.from);
    const to = Number(p.to);
    if (!Number.isFinite(from) || !Number.isFinite(to) || from <= 0 || to <= 0 || from >= to) {
      throw new Error('paramètres invalides : plage (from/to)');
    }
    const format = p.format ?? 'csv';
    if (format !== 'csv' && format !== 'parquet') throw new Error('paramètres invalides : format');
    const r = await archiver.buildTablesZip([...new Set(tables as string[])], from, to, format, {
      signal,
      onTable: (done, total, table) => report({ current: done, total, label: table }),
    });
    // Artefact K4 : copie ATOMIQUE du ZIP sur disque SANS chargement mémoire
    // (putFile) — lié à la tâche (cascade de suppression à la purge, K3/K4).
    // Échec de copie → tâche failed (mieux que perdre l'artefact silencieusement).
    let artifactId: string | undefined;
    if (ctx.artifacts) {
      const ref = ctx.artifacts.putFile('influxdb-export', r.filename, r.file, {
        contentType: 'application/zip',
        createdBy: task.actor,
        taskId: task.id,
      });
      artifactId = ref.id;
    }
    return { filename: r.filename, file: r.file, exports: r.exports, artifactId };
  });

  runner.register('influxdb.archive.run', async () => {
    const archiver = requireArchiver(ctx);
    return archiver.runNow();
  });

  // Chantier 30 — redémarrage / réparation WAL d'InfluxDB (module V2) :
  // ENREGISTRÉS auprès du runner mais VOLONTAIREMENT HORS de `INFLUX_TASK_KINDS`
  // (whitelist de POST /api/influxdb/tasks — gate canAct groupes) : ces ops
  // d'infra sont ADMIN STRICTES (décision D1, 2026-12-21) et ne passent que par
  // les routes legacy /actions/restart|repair (contrôle admin explicite).
  // L'audit terminal `influxdb.task` (hook) les couvre déjà (préfixe `influxdb.*`).
  runner.register('influxdb.restart', async ({ report, signal }: TaskHandlerContext) =>
    restartInflux(ctx, { onStep: (current, total, label) => report({ current, total, label }), signal }),
  );
  runner.register('influxdb.repair', async ({ report, signal }: TaskHandlerContext) =>
    repairInfluxWal(ctx, { onStep: (current, total, label) => report({ current, total, label }), signal }),
  );
}

/**
 * Hook d'audit des tâches (C9) — branché sur `TaskRunner.onTaskEvent`
 * (index.ts) : une entrée `influxdb.task` par tâche TERMINALE
 * (succeeded/failed/cancelled), avec durée, paramètres et erreur éventuelle.
 * Les tâches d'autres kinds (hors `influxdb.*`) sont ignorées. Le runner isole
 * déjà les erreurs du hook (try/catch + warn).
 */
export function influxTaskAuditHook(
  audit: {
    append: (
      actor: { id: string; username: string },
      action: string,
      target: string,
      details?: Record<string, unknown>,
    ) => void;
  },
  userById: (id: string) => { username: string } | null | undefined,
): (task: SystemTask) => void {
  return (task) => {
    if (!TERMINAL_STATUSES.includes(task.status)) return;
    if (!task.kind.startsWith('influxdb.')) return;
    const actor = task.actor;
    const username = actor ? (userById(actor)?.username ?? actor) : 'system';
    const started = task.createdAt ? Date.parse(task.createdAt) : Number.NaN;
    const finished = task.finishedAt ? Date.parse(task.finishedAt) : Number.NaN;
    const durationMs = Number.isFinite(started) && Number.isFinite(finished) ? finished - started : null;
    audit.append({ id: actor ?? 'system', username }, 'influxdb.task', task.kind, {
      taskId: task.id,
      status: task.status,
      durationMs,
      params: task.params ?? null,
      ...(task.error ? { error: task.error } : {}),
    });
  };
}