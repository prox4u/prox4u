import { createWriteStream, existsSync, mkdirSync, renameSync, statSync, statfsSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';
import type { AppContext } from '../../core/poller.js';
import type { InfluxBackupConfig } from '../../core/influx-auto-backup.js';
import { shardClientsWithIds } from '../../core/influx-shards.js';
import { TaskBusyError } from '../../core/task-store.js';
import { BACKUP_FILE_RE } from './tasks.js';
import {
  deriveBackupStatus,
  nextPolicyRun,
  normalizeBackupPolicy,
  policyWindowMs,
  type BackupGroupState,
  type InfluxBackupStatusResponse,
  resolvePolicyForInstance,
} from '@prox4u/shared';

/**
 * Chantier 31 lot 4a — administration des sauvegardes automatiques InfluxDB.
 *
 * Toutes les routes sont sous /api/admin/* → guard rôle admin (hook du module
 * auth — même mécanisme que /api/admin/influx-shards et /api/admin/health-backup).
 * La config est persistée dans data/influx-backup.json (InfluxBackupConfigStore)
 * et le planificateur est reprogrammé à chaud (reschedule) — sans redémarrage.
 *
 *  - GET /api/admin/influx-backup → config + état du planificateur + fichier
 *  - PUT /api/admin/influx-backup → remplace la config (validation, audit
 *    admin tracé, reschedule immédiat) — pattern health-backup. INF-E (plan 54) :
 *    + `verifyAfterBackup` (D4) et `copyDir` (D5) add-only.
 *  - POST /api/admin/influx-backup/delete → suppression manuelle d'une
 *    sauvegarde (D6 — sync, audit `influxBackup.delete`).
 *  - GET /api/influx-backup/status → état carte « Sauvegardes » (D7 — PAS
 *    admin : toute session ; états purs shared `deriveBackupStatus`).
 *  - GET/PUT /api/admin/influx-backup/policy → politique par base (D2 —
 *    validation shared `normalizeBackupPolicy`, reschedule à chaud, audit
 *    `influxBackup.policy.update`).
 *  - POST /api/admin/influx-backup/verify → tâche K3 `influxdb.backup.verify`
 *    (D4 — hors whitelist utilisateur, comme restart/repair).
 *  - POST /api/admin/influx-backup/import → import d'une sauvegarde ZIP
 *    externe (D10 — multipart streamé, manifeste interne REQUIS, jamais
 *    purgé, audit `influxBackup.import`).
 *
 * Périmètre couvert par un cycle (rappel UI) : instance globale + CHAQUE shard
 * (shardClientsWithIds) × ses bases raw/agg/rrd ; la purge (keepPerDb) ne
 * supprime QUE des sauvegardes automatiques (jamais les manuelles).
 */

const MAX_INTERVAL_HOURS = 720;
const MAX_KEEP = 365;

/** Validation du corps PUT → { config } ou { error, code, message }. */
function parsePayload(
  body: unknown,
  current: InfluxBackupConfig,
): { config?: InfluxBackupConfig; error?: string; code?: string; message?: string } {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { error: 'invalid', code: 'bad-influx-backup', message: 'le corps doit être un objet { enabled, intervalHours, keepPerDb, verifyAfterBackup?, copyDir? }' };
  }
  const o = body as Record<string, unknown>;
  const enabled = o.enabled === undefined ? current.enabled : o.enabled;
  if (typeof enabled !== 'boolean') {
    return { error: 'invalid', code: 'bad-influx-backup', message: '`enabled` doit être un booléen' };
  }
  // Intervalle : fourni sinon conservé ; 0 hérité de l'env (désactivé au
  // démarrage) → repli 24 h pour qu'un ré-armement ait un intervalle valide.
  const intervalHours =
    o.intervalHours === undefined ? (current.intervalHours >= 1 ? current.intervalHours : 24) : o.intervalHours;
  if (typeof intervalHours !== 'number' || !Number.isInteger(intervalHours) || intervalHours < 1 || intervalHours > MAX_INTERVAL_HOURS) {
    return { error: 'invalid', code: 'bad-influx-backup', message: `\`intervalHours\` doit être un entier de 1 à ${MAX_INTERVAL_HOURS}` };
  }
  const keepPerDb = o.keepPerDb === undefined ? current.keepPerDb : o.keepPerDb;
  if (typeof keepPerDb !== 'number' || !Number.isInteger(keepPerDb) || keepPerDb < 1 || keepPerDb > MAX_KEEP) {
    return { error: 'invalid', code: 'bad-influx-backup', message: `\`keepPerDb\` doit être un entier de 1 à ${MAX_KEEP}` };
  }
  // INF-E (plan 54 — D4) — vérification après chaque succès (booléen ; absent = conservé).
  const verifyAfterBackup = o.verifyAfterBackup === undefined ? current.verifyAfterBackup : o.verifyAfterBackup;
  if (verifyAfterBackup !== undefined && typeof verifyAfterBackup !== 'boolean') {
    return { error: 'invalid', code: 'bad-influx-backup', message: '`verifyAfterBackup` doit être un booléen' };
  }
  // INF-E (plan 54 — D5) — dossier de copie externe (chaîne bornée ou null pour
  // vider ; absent = conservé). Validation défensive — le store rejette aussi.
  const copyDirRaw = o.copyDir === undefined ? current.copyDir : o.copyDir;
  let copyDir: string | undefined;
  if (copyDirRaw !== undefined && copyDirRaw !== null) {
    if (typeof copyDirRaw !== 'string') {
      return { error: 'invalid', code: 'bad-influx-backup', message: '`copyDir` doit être une chaîne ou null' };
    }
    const t = copyDirRaw.trim();
    if (t.length > 4096 || /[\r\n\0]/.test(t)) {
      return { error: 'invalid', code: 'bad-influx-backup', message: '`copyDir` invalide (bornes/caractères)' };
    }
    copyDir = t === '' ? undefined : t;
  }
  return {
    config: {
      enabled,
      intervalHours,
      keepPerDb,
      ...(verifyAfterBackup !== undefined ? { verifyAfterBackup } : {}),
      ...(copyDir !== undefined ? { copyDir } : {}),
    },
  };
}

export function registerInfluxBackupAdminRoutes(app: FastifyInstance, ctx: AppContext): void {
  // INF-E (plan 54 — D10, commit ⑥) — upload multipart pour l'import de
  // sauvegarde. Streaming (jamais le ZIP en mémoire — piège 4) ; plafond 4 Go
  // (max labo 532 Mo × marge). `throwFileSizeLimit` défaut true → l'excès de
  // taille lève FST_REQ_FILE_TOO_LARGE (413), attrapé par la route.
  void app.register(multipart, { limits: { fileSize: 4 * 1024 * 1024 * 1024 } });

  app.get('/api/admin/influx-backup', async (_req, reply) => {
    const store = ctx.influxBackupStore;
    if (!store) return reply.code(503).send({ error: 'unavailable', message: 'store des sauvegardes non monté' });
    return { config: store.get(), state: ctx.autoBackup?.getState() ?? null, file: store.getPath() };
  });

  app.put('/api/admin/influx-backup', async (req, reply) => {
    const store = ctx.influxBackupStore;
    if (!store) return reply.code(503).send({ error: 'unavailable', message: 'store des sauvegardes non monté' });

    const before = store.get();
    const parsed = parsePayload(req.body, before);
    if (!parsed.config) {
      return reply.code(400).send({ error: parsed.error, code: parsed.code, message: parsed.message });
    }

    store.set(parsed.config);

    // Application immédiate : reprogrammation du planificateur (le rattrapage
    // au prochain cycle ferait attendre — l'admin attend un retour cohérent,
    // pattern health-backup « reloadTunableConfigs immédiat »).
    ctx.autoBackup?.reschedule();

    // Trace admin (journal d'audit HMAC — chaîne healthBackup.update).
    const actorId = req.authUser?.id;
    if (actorId) {
      const username = ctx.auth.store.userById(actorId)?.username ?? actorId;
      ctx.auth.audit.append({ id: actorId, username }, 'influxBackup.update', 'influx-backup.json', { before, after: parsed.config });
    }

    ctx.logger.info(
      `sauvegarde auto InfluxDB : config mise à jour (${parsed.config.enabled ? `toutes les ${parsed.config.intervalHours} h` : 'désactivée'}, conservation ${parsed.config.keepPerDb}/base)`,
    );
    return { config: store.get(), state: ctx.autoBackup?.getState() ?? null };
  });

  /**
   * INF-E (plan 54 — D6) — suppression MANUELLE d'une sauvegarde (toute :
   * manuelle/auto/importée — pas de restriction auto). SYNCHRONE (rapide, pas
   * de tâche) : unlink ZIP + compagnon ; nom validé par BACKUP_FILE_RE
   * (aucune traversée possible : \w.- uniquement) ; trace audit HMAC
   * `influxBackup.delete` (chaîne healthBackup.update).
   */
  app.post('/api/admin/influx-backup/delete', async (req, reply) => {
    const backupDir = ctx.config.influx.backupDir;
    const body = typeof req.body === 'object' && req.body !== null && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : null;
    const file = body?.file;
    if (typeof file !== 'string' || !BACKUP_FILE_RE.test(file)) {
      return reply.code(400).send({ error: 'invalid', code: 'bad-file', message: '`file` invalide (format backup-….zip attendu)' });
    }
    const full = path.join(backupDir, file);
    if (!existsSync(full)) {
      return reply.code(404).send({ error: 'not-found', code: 'file-not-found' });
    }
    unlinkSync(full);
    // Compagnon (peut manquer — v1 jamais migré) : best-effort.
    try {
      unlinkSync(path.join(backupDir, `${file.slice(0, -'.zip'.length)}.manifest.json`));
    } catch {
      // absent — le ZIP est parti, c'est l'essentiel
    }
    const actorId = req.authUser?.id;
    if (actorId) {
      const username = ctx.auth.store.userById(actorId)?.username ?? actorId;
      ctx.auth.audit.append({ id: actorId, username }, 'influxBackup.delete', file, { file });
    }
    ctx.logger.info(`sauvegarde InfluxDB : suppression manuelle de « ${file} »`);
    return { deleted: file };
  });

  /**
   * INF-E (plan 54 — D7) — état de la carte « Sauvegardes ». PAS admin (toute
   * session — guard transversal) : l'état est une lecture, les ACTIONS
   * (verify/delete/policy) restent admin. Par (instance, base) : dernière
   * sauvegarde AUTO (manifestes disque — source de vérité), état PUR
   * {@link deriveBackupStatus} (ok/failed/late/never — échecs tracés dans
   * l'historique K3 TaskStore, repli disque-seul si purgé), prochaine
   * exécution, état verify/copie de la dernière sauvegarde ; + systèmes de
   * fichiers (backupDir + copyDir si configuré) ; + état du planificateur.
   */
  app.get('/api/influx-backup/status', async (_req, reply) => {
    const store = ctx.influxBackupStore;
    const archiver = ctx.archiver;
    if (!store || !archiver) {
      return reply.code(503).send({ error: 'unavailable', message: 'store/archiver des sauvegardes non monté' });
    }
    const cfg = store.get();
    // 69 W1 (INF-F) — politique effective PAR groupe (même résolution que le worker).
    const policyEntries = ctx.influxBackupPolicy?.get() ?? [];
    const now = Date.now();

    // Dernière sauvegarde AUTO par groupe (manifestes compagnons — même source
    // que le planificateur) ; verify/copy relayés (D4/D5).
    type LastAuto = { file: string; createdAt: string; size: number; tables: number; rows: number; createdAtMs: number; verify?: BackupGroupState['verify']; copy?: BackupGroupState['copy'] };
    const lastByGroup = new Map<string, LastAuto>();
    for (const b of archiver.listBackups()) {
      if (b.auto !== true) continue; // manuelles/importées → hors carte « état des sauvegardes auto »
      const t = Date.parse(b.createdAt);
      if (!Number.isFinite(t)) continue;
      const key = `${b.endpointId ?? ''}|${b.db}`;
      const cur = lastByGroup.get(key);
      if (!cur || t > cur.createdAtMs) {
        lastByGroup.set(key, {
          file: b.file,
          createdAt: b.createdAt,
          size: b.size,
          tables: b.tables,
          rows: b.rows,
          createdAtMs: t,
          verify: b.verify,
          copy: b.copy,
        });
      }
    }

    // Dernière tentative ÉCHOUÉE par groupe (historique K3 TaskStore — D7).
    // Repli disque-seul si les vieilles tâches ont été purgées (documenté).
    const lastFailedByGroup = new Map<string, number>();
    for (const task of ctx.tasks?.list({ status: 'failed', kind: 'influxdb.backup', limit: 200 }) ?? []) {
      const p = (task.params && typeof task.params === 'object' ? task.params : {}) as Record<string, unknown>;
      if (typeof p.db !== 'string') continue;
      const t = task.finishedAt ? Date.parse(task.finishedAt) : NaN;
      if (!Number.isFinite(t)) continue;
      const key = `${typeof p.endpointId === 'string' ? p.endpointId : ''}|${p.db}`;
      const cur = lastFailedByGroup.get(key);
      if (cur == null || t > cur) lastFailedByGroup.set(key, t);
    }

    // Groupes = même énumération que le planificateur (instances × bases).
    const groups: BackupGroupState[] = [];
    for (const { client, endpointId } of shardClientsWithIds(ctx)) {
      for (const db of [...new Set([client.rawDb, client.aggDb, client.rrdDb])]) {
        const key = `${endpointId ?? ''}|${db}`;
        const entry = resolvePolicyForInstance(policyEntries, db, endpointId);
        const last = lastByGroup.get(key) ?? null;
        const lastSuccessAt = last?.createdAtMs ?? null;
        const lastFailedAt = lastFailedByGroup.get(key) ?? null;
        const windowMs = entry ? policyWindowMs(entry.schedule) : cfg.intervalHours * 3_600_000;
        const status = deriveBackupStatus({ lastSuccessAt, lastFailedAt, windowMs, nowMs: now });
        // Prochaine exécution (D7) — null = planificateur inactif. Échéance
        // déjà passée (late/never) ou jamais sauvegardé → le prochain tick
        // (≤ 60 s) la soumet : on affiche « maintenant » plutôt qu'un passé.
        let nextRunAt: number | null = null;
        if (cfg.enabled && ctx.influx?.enabled) {
          const computed = entry
            ? lastSuccessAt != null
              ? nextPolicyRun(entry, lastSuccessAt)
              : now
            : lastSuccessAt != null
              ? lastSuccessAt + windowMs
              : now;
          nextRunAt = computed > now ? computed : now;
        }
        groups.push({
          endpointId,
          db,
          last: last ? { file: last.file, createdAt: last.createdAt, size: last.size, tables: last.tables, rows: last.rows } : null,
          lastSuccessAt,
          lastFailedAt,
          status,
          nextRunAt,
          policy: entry,
          verify: last?.verify ?? null,
          copy: last?.copy ?? null,
        });
      }
    }

    // Systèmes de fichiers (D7) : statfs sur backupDir (+ copyDir si configuré
    // et distinct). Dossier absent/illisible → sauté (défensif — carte sans
    // l'entrée disque plutôt qu'une réponse en échec).
    const disks: Array<{ path: string; free: number; total: number }> = [];
    for (const p of [ctx.config.influx.backupDir, cfg.copyDir]) {
      if (!p || disks.some((d) => d.path === p)) continue;
      try {
        const s = statfsSync(p);
        disks.push({ path: p, free: Number(s.bavail) * Number(s.bsize), total: Number(s.blocks) * Number(s.bsize) });
      } catch {
        // dossier absent/illisible — défensif
      }
    }

    const st = ctx.autoBackup?.getState();
    const payload: InfluxBackupStatusResponse = {
      groups,
      disks,
      scheduler: {
        enabled: st?.enabled ?? cfg.enabled,
        running: st?.running ?? false,
        intervalHours: st?.intervalHours ?? cfg.intervalHours,
        keepPerDb: st?.keepPerDb ?? cfg.keepPerDb,
        verifyAfterBackup: st?.verifyAfterBackup === true,
        copyDir: st?.copyDir ?? cfg.copyDir ?? null,
        lastRunAt: st?.lastRunAt ?? null,
        lastResult: st?.lastResult ?? null,
      },
      fetchedAt: now,
    };
    return payload;
  });

  // ---------------------------------------------------------------------------
  // INF-E (plan 54 — D2) — politique de sauvegarde PAR BASE (admin)
  // ---------------------------------------------------------------------------

  /** Entrées courantes de data/influx-backup-policy.json (+ chemin — éditeur). */
  app.get('/api/admin/influx-backup/policy', async (_req, reply) => {
    const policy = ctx.influxBackupPolicy;
    if (!policy) return reply.code(503).send({ error: 'unavailable', message: 'store de politique non monté' });
    return { entries: policy.get(), file: policy.getPath() };
  });

  /**
   * Remplace la politique (PUT admin) : validation via {@link normalizeBackupPolicy}
   * (shared — bornes, `cron` → message V2 dédié, `weekday` requis si weekly, dbs
   * en DOUBLE refusés), persistance atomique, RESCHEDULE À CHAUD du
   * planificateur (piège 13 — pattern PUT influx-backup), audit HMAC
   * `influxBackup.policy.update` (avant/après). Corps : `{ entries: [...] }` ou
   * le tableau nu.
   */
  app.put('/api/admin/influx-backup/policy', async (req, reply) => {
    const policy = ctx.influxBackupPolicy;
    if (!policy) return reply.code(503).send({ error: 'unavailable', message: 'store de politique non monté' });
    const body = typeof req.body === 'object' && req.body !== null && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : null;
    const raw = body && 'entries' in body ? body.entries : req.body;
    const norm = normalizeBackupPolicy(raw);
    if ('error' in norm) {
      return reply.code(400).send({ error: 'invalid', code: 'bad-influx-backup-policy', message: norm.error });
    }
    // 69 W2 (INF-F D2) — ids `endpoints` validés contre les instances RÉELLES
    // (shards configurés) : échec immédiat plutôt qu'une politique muette.
    const shardIds = new Set(ctx.influxShards?.shardEndpointIds() ?? []);
    for (const e of norm.entries) {
      for (const id of e.endpoints ?? []) {
        if (!shardIds.has(id)) {
          return reply
            .code(400)
            .send({
              error: 'invalid',
              code: 'unknown-instance',
              message: `instance « ${id} » inconnue (shards configurés : ${[...shardIds].join(', ') || 'aucun'})`,
            });
        }
      }
    }
    const before = policy.get();
    policy.set(norm.entries);
    // Application immédiate : échéances/rétention recalculées au prochain tick.
    ctx.autoBackup?.reschedule();
    const actorId = req.authUser?.id;
    if (actorId) {
      const username = ctx.auth.store.userById(actorId)?.username ?? actorId;
      ctx.auth.audit.append({ id: actorId, username }, 'influxBackup.policy.update', 'influx-backup-policy.json', { before, after: norm.entries });
    }
    ctx.logger.info(`politique de sauvegarde InfluxDB : ${norm.entries.length} entrée(s) (PUT admin)`);
    return { entries: policy.get(), file: policy.getPath() };
  });

  /**
   * INF-E (plan 54 — D4) — vérification d'une sauvegarde comme tâche K3
   * `influxdb.backup.verify` (HORS whitelist utilisateur — route admin seule,
   * comme restart/repair) : le handler relit le ZIP EN FLUX (empreinte +
   * lignes), persiste le résultat dans le compagnon. 202 { id, task } ;
   * 409 si une tâche est déjà active (verrou K3).
   */
  app.post('/api/admin/influx-backup/verify', async (req, reply) => {
    const runner = ctx.tasksRunner;
    if (!runner) return reply.code(503).send({ error: 'unavailable', code: 'tasks-missing' });
    const body = typeof req.body === 'object' && req.body !== null && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : null;
    const file = body?.file;
    if (typeof file !== 'string' || !BACKUP_FILE_RE.test(file)) {
      return reply.code(400).send({ error: 'invalid', code: 'bad-file', message: '`file` invalide (format backup-….zip attendu)' });
    }
    if (!existsSync(path.join(ctx.config.influx.backupDir, file))) {
      return reply.code(404).send({ error: 'not-found', code: 'file-not-found' });
    }
    try {
      const task = runner.submit('influxdb.backup.verify', { file }, req.authUser?.id);
      return reply.code(202).send({ id: task.id, task });
    } catch (err) {
      if (err instanceof TaskBusyError) {
        return reply.code(409).send({ error: 'busy', code: 'busy', active: { id: err.active.id, kind: err.active.kind } });
      }
      throw err;
    }
  });

  /**
   * 68 W3 (INF-E V2) — recopie manuelle d'une sauvegarde vers `copyDir`
   * (réessayage borné côté worker en complément). Miroir strict de verify :
   * admin, nom validé, fichier présent, tâche K3 `influxdb.backup.copy`,
   * 202 { id, task } ; occupé → 409 busy.
   */
  app.post('/api/admin/influx-backup/copy', async (req, reply) => {
    const runner = ctx.tasksRunner;
    if (!runner) return reply.code(503).send({ error: 'unavailable', code: 'tasks-missing' });
    const body = typeof req.body === 'object' && req.body !== null && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : null;
    const file = body?.file;
    if (typeof file !== 'string' || !BACKUP_FILE_RE.test(file)) {
      return reply.code(400).send({ error: 'invalid', code: 'bad-file', message: '`file` invalide (format backup-….zip attendu)' });
    }
    if (!existsSync(path.join(ctx.config.influx.backupDir, file))) {
      return reply.code(404).send({ error: 'not-found', code: 'file-not-found' });
    }
    try {
      const task = runner.submit('influxdb.backup.copy', { file }, req.authUser?.id);
      return reply.code(202).send({ id: task.id, task });
    } catch (err) {
      if (err instanceof TaskBusyError) {
        return reply.code(409).send({ error: 'busy', code: 'busy', active: { id: err.active.id, kind: err.active.kind } });
      }
      throw err;
    }
  });

  /**
   * INF-E (plan 54 — D10, commit ⑥) — import d'une sauvegarde ZIP externe
   * (admin strict — préfixe /api/admin). Téléversement borné 4 Go (max labo
   * 532 Mo), STREAMÉ vers `<backupDir>/.import-<ts>.part` (jamais en mémoire —
   * piège 4) avec empreinte SHA-256 calculée AU PASSAGE (Transform parallèle —
   * octets reçus = octets du fichier final).
   *
   * Le manifeste INTERNE `manifest.json` est REQUIS (toutes les sauvegardes
   * Prox4u l'ont — v1 comprises) : relu EN FLUX via
   * {@link InfluxArchiver.readZipManifest} (mémoire bornée) et validé de forme
   * — sinon 422 `not-a-prox4u-backup` (« import réservé aux sauvegardes
   * Prox4u »). Puis nom normalisé `backup-import-<yyyymmdd-HHMMSS>.zip`
   * (collision → suffixe -2, -3…) → rename → compagnon
   * `{...manifest, imported:true, importedAt, sha256}` SANS le drapeau `auto`
   * (sémantique D3b : JAMAIS purgé par la rétention) — verify/copy hérités
   * retirés (état vierge pour ce fichier). Audit HMAC `influxBackup.import`.
   *
   * Route SYNCHRONE (traitement serveur léger — l'upload est client-borné).
   * Erreurs : taille > plafond → 413 `file-too-large` ; tout autre échec
   * (multipart invalide, flux coupé, disque) → 400 `bad-import` ; le `.part`
   * est TOUJOURS nettoyé en cas d'échec (piège 11 : atterrit DIRECTEMENT dans
   * backupDir — pas de dossier intermédiaire).
   */
  app.post('/api/admin/influx-backup/import', async (req, reply) => {
    const archiver = ctx.archiver;
    if (!archiver) return reply.code(503).send({ error: 'unavailable', code: 'archiver-missing' });
    const backupDir = ctx.config.influx.backupDir;
    const part = path.join(backupDir, `.import-${Date.now()}.part`);
    try {
      mkdirSync(backupDir, { recursive: true });
      const data = await req.file();
      if (!data) {
        return reply.code(400).send({ error: 'invalid', code: 'bad-import', message: 'aucun fichier (champ multipart « file » attendu)' });
      }
      // Stream → .part + hash parallèle (chaque octet reçu est hashé au passage).
      const hash = createHash('sha256');
      const hasher = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          hash.update(chunk);
          cb(null, chunk);
        },
      });
      const out = createWriteStream(part);
      await pipeline(data.file, hasher, out);
      const sha256 = hash.digest('hex');

      // Manifeste interne REQUIS (validation de forme — mémoire bornée).
      const manifest = await archiver.readZipManifest(part);
      if (!manifest) {
        unlinkSync(part);
        return reply
          .code(422)
          .send({ error: 'invalid', code: 'not-a-prox4u-backup', message: 'manifest.json interne absent ou invalide — import réservé aux sauvegardes Prox4u' });
      }

      // Nom normalisé (BACKUP_FILE_RE compatible) + collision → -2, -3…
      const now = new Date();
      const p2 = (n: number): string => String(n).padStart(2, '0');
      const stamp = `${now.getFullYear()}${p2(now.getMonth() + 1)}${p2(now.getDate())}-${p2(now.getHours())}${p2(now.getMinutes())}${p2(now.getSeconds())}`;
      let file = `backup-import-${stamp}.zip`;
      for (let n = 2; existsSync(path.join(backupDir, file)); n++) {
        file = `backup-import-${stamp}-${n}.zip`;
      }
      renameSync(part, path.join(backupDir, file));

      // Compagnon — importé, JAMAIS purgé (auto retiré), état verify/copy vierge.
      const { auto: _auto, verify: _verify, copy: _copy, ...rest } = manifest;
      const iso = now.toISOString();
      try {
        writeFileSync(
          path.join(backupDir, `${file.slice(0, -'.zip'.length)}.manifest.json`),
          JSON.stringify({ ...rest, imported: true, importedAt: iso, sha256 }, null, 2),
        );
      } catch (err) {
        // Best-effort (le ZIP final est la preuve — listBackups migre paresseusement).
        ctx.logger.warn(`sauvegarde InfluxDB : compagnon d'import non écrit (${(err as Error).message})`);
      }

      const size = statSync(path.join(backupDir, file)).size;
      const actorId = req.authUser?.id;
      if (actorId) {
        const username = ctx.auth.store.userById(actorId)?.username ?? actorId;
        ctx.auth.audit.append({ id: actorId, username }, 'influxBackup.import', file, { file, db: manifest.db, size, sha256 });
      }
      ctx.logger.info(`sauvegarde InfluxDB : import « ${file} » (base « ${manifest.db} », ${size} o, ${manifest.tables.length} tables)`);
      return {
        imported: file,
        db: manifest.db,
        size,
        tables: manifest.tables.length,
        rows: manifest.tables.reduce((s, t) => s + (Number(t.rows) || 0), 0),
      };
    } catch (err) {
      // Nettoyage systématique du .part (aucun résidu en cas d'échec).
      try {
        unlinkSync(part);
      } catch {
        // absent (échec avant création / déjà renommé)
      }
      const code = (err as { code?: string }).code;
      if (code === 'FST_REQ_FILE_TOO_LARGE') {
        return reply.code(413).send({ error: 'invalid', code: 'file-too-large', message: 'fichier trop volumineux (plafond 4 Go)' });
      }
      return reply.code(400).send({ error: 'invalid', code: 'bad-import', message: (err as Error).message ?? 'import en échec' });
    }
  });
}