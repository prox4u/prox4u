import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../../core/poller.js';
import type { InfluxBackupConfig } from '../../core/influx-auto-backup.js';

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
 *    admin tracé, reschedule immédiat) — pattern health-backup.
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
    return { error: 'invalid', code: 'bad-influx-backup', message: 'le corps doit être un objet { enabled, intervalHours, keepPerDb }' };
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
  return { config: { enabled, intervalHours, keepPerDb } };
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
}