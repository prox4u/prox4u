import type { AppContext } from '../../core/poller.js';
import type { TaskHandlerContext } from '../../core/task-runner.js';
import { TERMINAL_STATUSES, type SystemTask } from '../../core/task-store.js';
import { shardClientsWithIds } from '../../core/influx-shards.js';
import { BACKUP_POLICY_TABLE_RE, normalizeRestoreOptions, resolveKeep } from '@prox4u/shared';
import { repairInfluxWal, restartInflux } from './repair.js';

/**
 * Tâches système InfluxDB (plan 20, lot 20.4 — INF-A, I2) : PREMIER
 * consommateur du socle K3 (`TaskStore` / `TaskRunner` / `ArtifactStore`).
 *
 * Seven handlers, enregistrés auprès du TaskRunner (`registerInfluxDbTasks`,
 * appelé depuis `registerInfluxDbModule`) — les quatre premiers dans la
 * whitelist générique `INFLUX_TASK_KINDS` :
 *  - `influxdb.backup`      { db, endpointId?, tables?, auto? } → backupDatabase
 *                           (progression par table ; INF-E plan 54 — params
 *                           ADD-ONLY du planificateur de politique + après
 *                           chaque succès : rétention D3b, vérification D4 et
 *                           copie externe D5 — best-effort, jamais bloquant)
 *  - `influxdb.restore`     { file, target?, targetDb?, tables?, from?, to?, dryRun?, force? }
 *                           → restoreBackup (signal 20.2 ; options INF-D plan 53)
 *  - `influxdb.export`      { tables, from, to, format }    → buildTablesZip + artefact K4 (putFile)
 *  - `influxdb.archive.run` { }                             → runNow
 *  - `influxdb.backup.verify` { file } (INF-E plan 54 — D4 : HORS whitelist,
 *                                  admin strict, route /api/admin/influx-backup/verify)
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

/** Pattern des fichiers de sauvegarde (même regex que la route restore legacy).
 *  Exporté : la route admin DELETE (INF-E plan 54 — D6) valide ses `file` avec. */
export const BACKUP_FILE_RE = /^backup-[\w.-]+\.zip$/;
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
 * INF-E (plan 54 — D3b/Q5) — rétention après une sauvegarde RÉUSSIE : keep résolu
 * par base (entrée de politique d'abord — count/days — sinon `keepPerDb` global),
 * puis {@link InfluxArchiver.pruneGroup} (AUTO uniquement — manuelles/importées
 * JAMAIS purgées). BEST-EFFORT : un échec de rétention ne fait jamais échouer la
 * sauvegarde (le ZIP est déjà sur disque — la purge est un confort, pas un risque).
 */
function applyRetentionAfterBackup(
  ctx: AppContext,
  archiver: NonNullable<AppContext['archiver']>,
  endpointId: string | null,
  db: string,
): void {
  try {
    const policy = ctx.influxBackupPolicy?.get().find((e) => e.db === db && e.enabled !== false) ?? null;
    const keep = resolveKeep(policy, ctx.influxBackupStore?.get().keepPerDb ?? 7);
    const res = archiver.pruneGroup(endpointId, db, keep);
    if (res.deleted.length > 0) {
      ctx.logger.info(
        `sauvegarde auto InfluxDB : rétention ${endpointId ?? 'global'}/${db} — ${res.deleted.length} purge(s) (keep ${JSON.stringify(keep)})`,
      );
    }
  } catch (err) {
    ctx.logger.warn(`sauvegarde auto InfluxDB : rétention ${endpointId ?? 'global'}/${db} en échec — ${(err as Error).message}`);
  }
}

/**
 * INF-E (plan 54 — D4/D5) — enchaînement APRÈS une sauvegarde RÉUSSIE :
 * 1. vérification SHA-256 + lignes si `verifyAfterBackup` (résultat persisté
 *    dans le compagnon — réécriture atomique du petit JSON) ;
 * 2. copie externe si `copyDir` (atomique ; JAMAIS bloquante — exigence Q2
 *    2026-12-28 : cible inexistante/non inscriptible/pleine → état erreur +
 *    warn, la sauvegarde + rétention + vérification ont déjà continué).
 * S'applique aux sauvegardes manuelles AUSSI (même handler — cohérent avec la
 * rétention D3b). NE LÈVE JAMAIS : la tâche garde son résultat de sauvegarde.
 */
async function applyPostBackupChain(
  ctx: AppContext,
  archiver: NonNullable<AppContext['archiver']>,
  file: string,
): Promise<void> {
  const cfg = ctx.influxBackupStore?.get();
  if (!cfg) return;
  const at = (): string => new Date().toISOString();
  // D4 — vérification (flag global, défaut false).
  if (cfg.verifyAfterBackup === true) {
    try {
      const v = await archiver.verifyBackup(file);
      archiver.updateBackupCompanion(file, { verify: { at: at(), ok: v.ok, note: v.note } });
      if (v.ok) {
        ctx.logger.info(`sauvegarde InfluxDB : vérification « ${file} » OK${v.note ? ` (${v.note})` : ''}`);
      } else {
        ctx.logger.warn(`sauvegarde InfluxDB : vérification « ${file} » EN ÉCHEC${v.note ? ` (${v.note})` : ''}`);
      }
    } catch (err) {
      ctx.logger.warn(`sauvegarde InfluxDB : vérification « ${file} » impossible — ${(err as Error).message}`);
    }
  }
  // D5 — copie externe (toute échec → état compagnon `copy` + warn, jamais de crash).
  if (cfg.copyDir) {
    try {
      const c = await archiver.copyBackup(file, cfg.copyDir);
      archiver.updateBackupCompanion(file, {
        copy: c.ok
          ? { dir: cfg.copyDir, at: at(), ok: true }
          : // 68 W3 — échec suivi : tentative 1 horodatée (réessai borné par le sweep).
            { dir: cfg.copyDir, at: at(), ok: false, error: c.error, attempts: 1, lastTryAt: Date.now() },
      });
      if (c.ok) {
        ctx.logger.info(`sauvegarde InfluxDB : copie « ${file} » → ${cfg.copyDir}`);
      } else {
        ctx.logger.warn(`sauvegarde InfluxDB : copie « ${file} » → ${cfg.copyDir} EN ÉCHEC — ${c.error} (sauvegarde conservée)`);
      }
    } catch (err) {
      // 68 W3 — exception inattendue : même suivi (tentative 1 horodatée).
      archiver.updateBackupCompanion(file, {
        copy: { dir: cfg.copyDir, at: at(), ok: false, error: (err as Error).message, attempts: 1, lastTryAt: Date.now() },
      });
      ctx.logger.warn(`sauvegarde InfluxDB : copie « ${file} » impossible — ${(err as Error).message}`);
    }
  }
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
    const p = paramsOf(task);
    const db = p.db;
    if (!validName(db)) throw new Error('paramètres invalides : db');
    // INF-E (plan 54) — params ADD-ONLY (planificateur de politique, D2/D3/D12) :
    // `endpointId` (shard), `tables` (sous-ensemble), `auto` (marqueur manifeste).
    // Absents = comportement actuel exact (sauvegarde manuelle, instance globale).
    const endpointId = p.endpointId === undefined || p.endpointId === null ? null : p.endpointId;
    if (endpointId !== null && (typeof endpointId !== 'string' || !validName(endpointId))) {
      throw new Error('paramètres invalides : endpointId');
    }
    let tables: string[] | undefined;
    if (p.tables !== undefined) {
      if (
        !Array.isArray(p.tables) ||
        p.tables.length === 0 ||
        !p.tables.every((t) => typeof t === 'string' && BACKUP_POLICY_TABLE_RE.test(t))
      ) {
        throw new Error('paramètres invalides : tables');
      }
      tables = [...new Set(p.tables as string[])];
    }
    let client: ReturnType<typeof shardClientsWithIds>[number]['client'] | undefined;
    if (endpointId !== null) {
      client = shardClientsWithIds(ctx).find((x) => (x.endpointId ?? null) === endpointId)?.client;
      if (!client) throw new Error(`instance « ${endpointId} » inconnue (shard absent ?)`);
    }
    const r = await archiver.backupDatabase(db, {
      signal,
      ...(client ? { client } : {}),
      ...(endpointId !== null ? { endpointId } : {}),
      ...(p.auto === true ? { auto: true } : {}),
      ...(tables ? { tables } : {}),
      // 68 W2 — plages par table add-only (le store politique a déjà normalisé).
      ...(p.ranges && typeof p.ranges === 'object' && !Array.isArray(p.ranges)
        ? { ranges: p.ranges as Record<string, { from: number | null; to: number | null }> }
        : {}),
      onTable: (done, total, table) => report({ current: done, total, label: table }),
    });
    // INF-E (plan 54 — D3b/Q5) — rétention après CHAQUE sauvegarde réussie
    // (automatique OU manuelle — lecture littérale spec), par (instance, base).
    // Best-effort : un échec de rétention ne fait JAMAIS échouer la sauvegarde.
    applyRetentionAfterBackup(ctx, archiver, endpointId, db);
    // INF-E (plan 54 — D4/D5) — enchaînement : vérification (si
    // verifyAfterBackup) puis copie externe (si copyDir) — best-effort, jamais
    // bloquant (la tâche garde son résultat de sauvegarde).
    await applyPostBackupChain(ctx, archiver, r.file);
    return r;
  });

  // INF-E (plan 54 — D4) — vérification d'une sauvegarde (tâche K3) : HORS
  // whitelist utilisateur (INFLUX_TASK_KINDS inchangée) — route admin
  // POST /api/admin/influx-backup/verify seule, comme restart/repair. Relit
  // le ZIP EN FLUX (empreinte SHA-256 + lignes CSV vs manifeste — jamais
  // readFileSync, piège 4) ; résultat persisté dans le compagnon.
  runner.register('influxdb.backup.verify', async ({ task, signal }: TaskHandlerContext) => {
    const archiver = requireArchiver(ctx);
    const file = paramsOf(task).file;
    if (typeof file !== 'string' || !BACKUP_FILE_RE.test(file)) {
      throw new Error('paramètres invalides : file');
    }
    const v = await archiver.verifyBackup(file, { signal });
    archiver.updateBackupCompanion(file, { verify: { at: new Date().toISOString(), ok: v.ok, note: v.note } });
    return v;
  });

  // 68 W3 — recopie manuelle / réessai borné (INF-E V2) : copie UN fichier
  // existant vers cfg.copyDir ; échec → compagnon maj (attempts/lastTryAt).
  runner.register('influxdb.backup.copy', async ({ task }: TaskHandlerContext) => {
    const archiver = requireArchiver(ctx);
    const file = paramsOf(task).file;
    if (typeof file !== 'string' || !BACKUP_FILE_RE.test(file)) {
      throw new Error('paramètres invalides : file');
    }
    const cfg = ctx.influxBackupStore?.get();
    if (!cfg?.copyDir) throw new Error('copyDir non configuré (admin → Sauvegarde InfluxDB)');
    const c = await archiver.copyBackup(file, cfg.copyDir);
    const at = new Date().toISOString();
    if (c.ok) {
      archiver.updateBackupCompanion(file, { copy: { dir: cfg.copyDir, at, ok: true } });
      return { ok: true };
    }
    // Échec : attempts incrémentés (l'état historique sans suivi compte pour 1).
    const prev = archiver.listBackups().find((b) => b.file === file)?.copy;
    const attempts = (prev && !prev.ok ? prev.attempts ?? 1 : 0) + 1;
    archiver.updateBackupCompanion(file, {
      copy: { dir: cfg.copyDir, at, ok: false, error: c.error, attempts, lastTryAt: Date.now() },
    });
    return { ok: false, error: c.error, attempts };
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
      instance: o.instance, // INF-F (plan 55 — D2) : undefined = instance du manifeste
      ns: o.ns, // 65 W1 (INF-D V2) — add-only (défaut preserve)
      ranges: o.ranges, // 65 W1 (INF-D V2) — plages par table (add-only)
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