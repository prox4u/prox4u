import { z } from 'zod';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { maskWebhookUrl, type NotifyChannel } from '@prox4u/shared';
import type { AppContext } from '../../core/poller.js';

/** Copie sanitisée pour l'API (URL masquée — le secret ne quitte jamais le serveur). */
export function sanitizeChannel(c: NotifyChannel) {
  return {
    id: c.id,
    name: c.name,
    type: c.type,
    url: maskWebhookUrl(c.url),
    allowPrivate: c.allowPrivate,
    enabled: c.enabled,
    stats: { ...c.stats },
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  };
}

/**
 * Routes « Notifications » (piste A1, GitHub #46).
 *
 * Côté USER (guard session, tous rôles) :
 *  - GET /api/notify/channels → canaux SANITISÉS (URL masquée) + `canManage`
 *    — consommé par l'onglet admin ET le formulaire de règle (multi-select).
 *
 * Côté ADMIN (/api/admin/notify/* → guard rôle admin) :
 *  - POST   /api/admin/notify/channels       → crée (zod, audit HMAC)
 *  - PUT    /api/admin/notify/channels/:id   → patch (URL masquée = inchangée,
 *                                              pattern secrets NSCA #42)
 *  - DELETE /api/admin/notify/channels/:id   → supprime + nettoie les refs
 *                                              `notifyChannels` des règles
 *  - POST   /api/admin/notify/channels/:id/test → envoi d'un événement test
 */

const channelSchema = z.object({
  name: z.string().trim().min(1).max(80),
  type: z.enum(['slack', 'discord', 'teams', 'ntfy', 'generic']),
  url: z
    .string()
    .trim()
    .min(1)
    .refine((v) => /^https?:\/\//i.test(v), { message: 'URL http/https requise' }),
  allowPrivate: z.boolean().default(false),
  enabled: z.boolean().default(true),
});

const patchSchema = channelSchema.partial();

/** Message ZodError aplatifié (pattern #42/#45). */
function zodMessage(err: unknown): string {
  return err instanceof z.ZodError
    ? err.issues.map((i) => `${i.path.join('.') || '(racine)'} : ${i.message}`).join(' · ')
    : (err as Error).message;
}

export function registerNotifyRoutes(app: FastifyInstance, ctx: AppContext): void {
  const store = ctx.notifyStore;
  if (!store) return; // mock de test sans store → routes inactives

  // --- Côté user --------------------------------------------------------------
  app.get('/api/notify/channels', async (req, reply) => {
    const u = req.authUser;
    if (!u) return reply.code(401).send({ error: 'unauthenticated' });
    return {
      channels: store.list().map(sanitizeChannel),
      canManage: u.role === 'admin',
    };
  });

  // --- Côté admin ----------------------------------------------------------------
  app.post('/api/admin/notify/channels', async (req, reply) => {
    const parsed = channelSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid', code: 'bad-channel', message: zodMessage(parsed.error) });
    }
    const c = store.create(parsed.data);
    traceAudit(ctx, req, 'notify.channel.create', c.id, { type: c.type, name: c.name });
    return reply.code(201).send({ channel: sanitizeChannel(c) });
  });

  app.put('/api/admin/notify/channels/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const existing = store.get(id);
    if (!existing) return reply.code(404).send({ error: 'unknown channel' });
    const parsed = patchSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid', code: 'bad-channel', message: zodMessage(parsed.error) });
    }
    const patch = { ...parsed.data };
    // URL masquée renvoyée (relecture UI) → « inchangée » (pattern secrets NSCA).
    if (patch.url != null && patch.url === maskWebhookUrl(existing.url)) delete patch.url;
    store.update(id, patch);
    const c = store.get(id);
    traceAudit(ctx, req, 'notify.channel.update', id, { patch: Object.keys(patch) });
    return { channel: c ? sanitizeChannel(c) : null };
  });

  app.delete('/api/admin/notify/channels/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!store.remove(id)) return reply.code(404).send({ error: 'unknown channel' });
    // Nettoyage des références dans les règles d'alarme (le fan-out ignorerait
    // de toute façon les ids inconnus — on garde les règles propres).
    ctx.nsca?.removeNotifyChannelRefs(id);
    traceAudit(ctx, req, 'notify.channel.delete', id);
    return { ok: true };
  });

  app.post('/api/admin/notify/channels/:id/test', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!store.get(id)) return reply.code(404).send({ error: 'unknown channel' });
    const res = await ctx.notifier!.testChannel(id);
    return reply.code(res.ok ? 200 : 502).send({ ok: res.ok, message: res.message });
  });
}

/** Trace une action admin dans le journal d'audit (chaîne HMAC) — pattern #42. */
function traceAudit(ctx: AppContext, req: FastifyRequest, action: string, target: string, details?: Record<string, unknown>): void {
  const actorId = req.authUser?.id;
  if (!actorId) return;
  const username = ctx.auth.store.userById(actorId)?.username ?? actorId;
  ctx.auth.audit.append({ id: actorId, username }, action, target, details);
}