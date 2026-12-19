import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { HealthConfig } from '@prox4u/shared';
import type { AppContext } from '../../core/poller.js';
import { healthSchema, healthWritePath, parseHealthBackupPayload, reloadTunableConfigs } from '../../core/config.js';

/**
 * Module « Health Score » — GET/PUT /api/admin/health-backup (plan 28 —
 * onglet Administration « Health Score »). Pénalité « Backup » du Health
 * Score (health.json section `backup` — **désactivée par défaut** : VMs
 * DÉMARRÉES sans backup / dont le backup dépasse le seuil).
 *
 * GET → `{ config: section backup EFFECTIVE, file: chemin d'écriture }`.
 * PUT → remplace UNIQUEMENT la section `backup` de health.json :
 *   - validation zod (`parseHealthBackupPayload` — 400 `bad-health-backup`
 *     sans rien écrire si invalide) ;
 *   - **FUSION** avec le fichier DISQUE (source d'écriture — thresholds /
 *     pénalités PRÉSERVÉS ; absent → repli sur la config effective) +
 *     re-validation `healthSchema` (defense in depth) ;
 *   - écriture atomique (fichier temporaire + rename) ;
 *   - rechargement IMMÉDIAT (`reloadTunableConfigs` — le hot-reload du
 *     poller le ferait au tick suivant de toute façon) ;
 *   - tracé dans le journal d'audit admin (chaîne HMAC) : action
 *     « healthBackup.update » avec l'ancien et le nouveau backup.
 *
 * Toutes les routes sont sous /api/admin/* → guard rôle admin (hook du module
 * auth — pattern overcommit).
 */
export function registerHealthModule(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/admin/health-backup', async () => {
    return { config: ctx.config.health.backup, file: healthWritePath() };
  });

  app.put('/api/admin/health-backup', async (req, reply) => {
    const parsed = parseHealthBackupPayload(req.body);
    if (!parsed.ok) {
      return reply.code(400).send({ error: 'invalid', code: 'bad-health-backup', message: parsed.message });
    }

    const file = healthWritePath();
    const before = ctx.config.health.backup;

    // Fusion : fichier DISQUE d'abord (source d'écriture), repli sur la config
    // effective si absent. Un fichier existant invalide → 400 (jamais d'écrasement).
    let base: HealthConfig;
    try {
      if (existsSync(file)) {
        base = healthSchema.parse(JSON.parse(readFileSync(file, 'utf8')) as unknown);
      } else {
        base = ctx.config.health;
      }
    } catch (err) {
      return reply.code(400).send({ error: 'invalid', code: 'bad-health-file', message: (err as Error).message });
    }

    const merged: HealthConfig = { ...base, backup: parsed.config };
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
      renameSync(tmp, file);
    } catch (err) {
      ctx.logger.warn(`health.json : écriture échouée (${(err as Error).message})`);
      return reply.code(500).send({ error: 'write failed', message: (err as Error).message });
    }

    // Application immédiate (le hot-reload du poller la ferait au tick suivant,
    // mais l'admin attend un retour cohérent instantané — pattern overcommit).
    reloadTunableConfigs(ctx.config, ctx.logger);

    const actorId = req.authUser?.id;
    if (actorId) {
      const username = ctx.auth.store.userById(actorId)?.username ?? actorId;
      ctx.auth.audit.append({ id: actorId, username }, 'healthBackup.update', 'health.json', {
        backupBefore: before,
        backupAfter: ctx.config.health.backup,
      });
    }

    return { config: ctx.config.health.backup, file };
  });
}