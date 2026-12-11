import { writeFileSync, mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../../core/poller.js';
import { overcommitWritePath, parseOvercommitPayload, reloadOvercommitConfig } from '../../core/config.js';

/**
 * Module « Seuils d'usage » (fichier overcommit.json — onglet Administration).
 *
 * GET /api/admin/overcommit → la config EFFECTIVE courante (hot-reload, poussée
 *   en WS dans le snapshot multi — les graphiques la lisent via useOvercommitConfig).
 * PUT /api/admin/overcommit → remplace overcommit.json :
 *   - validation par le MÊME schéma zod que le chargement fichier
 *     (parseOvercommitPayload : critPct ≥ warnPct, bornes 0–100, échelles…) —
 *     un payload invalide est rejeté (400) sans rien écrire ;
 *   - écriture atomique (fichier temporaire + rename) au chemin de priorité de
 *     chargement (racine), dossier créé si besoin ;
 *   - rechargement IMMÉDIAT (reloadOvercommitConfig) — pas d'attente du tick
 *     suivant — puis le poller pousse la nouvelle config en WS : tous les
 *     graphiques (bandes + lignes markLine), badges et barres se mettent à jour.
 *   - tracé dans le journal d'audit admin (chaîne HMAC) : action
 *     « overcommit.update » avec l'ancien et le nouveau usage.
 *
 * Toutes les routes sont sous /api/admin/* → guard rôle admin (hook du module
 * auth, enregistré en premier — voir skill general §auth).
 */
export function registerOvercommitModule(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/admin/overcommit', async () => {
    return { config: ctx.config.overcommit, file: overcommitWritePath() };
  });

  app.put('/api/admin/overcommit', async (req, reply) => {
    const parsed = parseOvercommitPayload(req.body);
    if (!parsed.ok) {
      return reply.code(400).send({ error: 'invalid', code: 'bad-overcommit', message: parsed.message });
    }

    const file = overcommitWritePath();
    const before = ctx.config.overcommit.usage;
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(parsed.config, null, 2)}\n`, 'utf8');
      renameSync(tmp, file);
    } catch (err) {
      ctx.logger.warn(`overcommit.json : écriture échouée (${(err as Error).message})`);
      return reply.code(500).send({ error: 'write failed', message: (err as Error).message });
    }

    // Application immédiate (le hot-reload du poller la ferait de toute façon au
    // tick suivant, mais l'admin attend un retour cohérent instantané).
    reloadOvercommitConfig(ctx.config, ctx.logger);

    const actorId = req.authUser?.id;
    if (actorId) {
      const username = ctx.auth.store.userById(actorId)?.username ?? actorId;
      ctx.auth.audit.append({ id: actorId, username }, 'overcommit.update', 'overcommit.json', {
        usageBefore: before,
        usageAfter: ctx.config.overcommit.usage,
      });
    }

    return { config: ctx.config.overcommit, file };
  });
}
