import { existsSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../../core/poller.js';
import type { InfluxBackupConfig } from '../../core/influx-auto-backup.js';
import { BACKUP_FILE_RE } from './tasks.js';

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
}