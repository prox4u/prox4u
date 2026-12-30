import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../../core/poller.js';
import { ENV_THEMES, ENV_KEYS } from './keys.js';
import { mergeEnvFile, parseEnvKeys } from './mutations.js';
import { readEnvFile, writeEnvFile } from './envfile.js';

/**
 * Plan 74 (lot ③ du plan 73 — éditeur .env REPORTÉ puis livré) :
 * - GET  /api/admin/env — catalogue des clés connues (thème + sensible +
 *   défini/absent dans le FICHIER) — les VALEURS ne sont JAMAIS renvoyées ;
 * - PUT  /api/admin/env — patch { CLÉ: valeur } (vide = conserver), merge
 *   ligne à ligne + écriture atomique (backup .bak + chmod 600) + audit HMAC.
 *
 * Write-only TOTAL (posture clusters.json) : aucune valeur lue ni renvoyée,
 * aucune valeur dans les logs/audit (seuls les NOMS de clés sont tracés).
 * Le .env est boot-seul → toute modification exige un redémarrage du service
 * (`requiresRestart: true`, bandeau UI).
 */

const ADMIN_MSG = 'admin-only';

function admin(req: { authUser?: { id: string; username: string; role: string } }) {
  return req.authUser && req.authUser.role === 'admin' ? req.authUser : null;
}

const envPatchSchema = z.object({
  patch: z
    .record(z.string().regex(/^[A-Z][A-Za-z0-9_]*$/), z.string().max(8192))
    .refine((p) => Object.keys(p).length <= 64, 'trop de clés d’un coup (≤ 64)'),
});

export function registerEnvAdmin(app: FastifyInstance, ctx: AppContext): void {
  /** GET — catalogue SANS VALEURS (write-only garanti : rien n'est lu du fichier). */
  app.get('/api/admin/env', async (req, reply) => {
    if (!admin(req)) return reply.code(403).send({ error: ADMIN_MSG });
    try {
      const content = readEnvFile();
      const defined = parseEnvKeys(content);
      reply.send({
        exists: content.trim() !== '',
        themes: ENV_THEMES.map((t) => ({
          id: t.id,
          keys: t.keys.map((key) => ({
            key,
            sensitive: ENV_KEYS[key]!.sensitive,
            ...(ENV_KEYS[key]!.warn ? { warn: ENV_KEYS[key]!.warn } : {}),
            isSet: defined.has(key),
          })),
        })),
        fetchedAt: Date.now(),
      });
    } catch (err) {
      reply.code(500).send({ error: (err as Error).message });
    }
  });

  /** PUT — patch write-only (vide = conserver) ; audit : NOMS de clés seulement. */
  app.put('/api/admin/env', async (req, reply) => {
    const user = admin(req);
    if (!user) return reply.code(403).send({ error: ADMIN_MSG });
    const parsed = envPatchSchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues.map((i) => i.message).join(' · ') });
    try {
      const merged = mergeEnvFile(readEnvFile(), parsed.data.patch);
      if (merged.updated.length === 0 && merged.added.length === 0) {
        reply.send({ ok: true, updated: [], added: [], requiresRestart: false });
        return;
      }
      writeEnvFile(merged.content); // atomique + backup .bak + chmod 600
      ctx.auth.audit.append(user, 'env.update', '-', {
        updated: merged.updated,
        added: merged.added,
      });
      reply.send({ ok: true, updated: merged.updated, added: merged.added, requiresRestart: true });
    } catch (err) {
      reply.code(422).send({ error: (err as Error).message });
    }
  });
}