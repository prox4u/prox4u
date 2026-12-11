import { z } from 'zod';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { maskSecret, maskWebhookUrl, type NotifyChannel, type NotifySmtpSettings } from '@prox4u/shared';
import type { AppContext } from '../../core/poller.js';

/** Copie sanitisée pour l'API (URL masquée + mot de passe SMTP masqué — les secrets ne quittent jamais le serveur). */
export function sanitizeChannel(c: NotifyChannel) {
  return {
    id: c.id,
    name: c.name,
    type: c.type,
    url: maskWebhookUrl(c.url),
    allowPrivate: c.allowPrivate,
    // A2 #57 : le mot de passe SMTP est masqué (« •••• » = inchangé au PUT).
    smtp: c.smtp
      ? {
          host: c.smtp.host,
          port: c.smtp.port,
          security: c.smtp.security,
          user: c.smtp.user ?? '',
          pass: maskSecret(c.smtp.pass) ?? '',
          from: c.smtp.from,
          to: c.smtp.to,
        }
      : undefined,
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

const emailSchema = z.string().trim().min(3).max(254).regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, { message: 'adresse email invalide' });

const webhookSchema = z.object({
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

/** Canal Email SMTP (A2 #57) — `url` vide (les webhooks l'utilisent), réglages structurés. */
const smtpSchema = z.object({
  name: z.string().trim().min(1).max(80),
  type: z.literal('smtp'),
  url: z.string().trim().max(0).optional().default(''),
  allowPrivate: z.boolean().default(false),
  enabled: z.boolean().default(true),
  smtp: z.object({
    host: z.string().trim().min(1).max(255),
    port: z.number().int().min(1).max(65535).default(587),
    security: z.enum(['starttls', 'tls', 'none']).default('starttls'),
    user: z.string().trim().max(255).optional().default(''),
    pass: z.string().max(1024).optional().default(''),
    from: emailSchema,
    to: z.array(emailSchema).min(1).max(50),
  }),
});

const channelSchema = z.discriminatedUnion('type', [webhookSchema, smtpSchema]);

/**
 * Patch partiel — validé puis NORMALISÉ contre le canal existant (le type peut
 * changer : webhooks ↔ smtp ; les champs requis dépendent du type final).
 */
const patchSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    type: z.enum(['slack', 'discord', 'teams', 'ntfy', 'generic', 'smtp']),
    url: z.string().trim(),
    allowPrivate: z.boolean(),
    enabled: z.boolean(),
    smtp: z
      .object({
        host: z.string().trim().min(1).max(255),
        port: z.number().int().min(1).max(65535),
        security: z.enum(['starttls', 'tls', 'none']),
        user: z.string().trim().max(255),
        pass: z.string().max(1024),
        from: emailSchema,
        to: z.array(emailSchema).min(1).max(50),
      })
      .partial(),
  })
  .partial();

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
    const input = parsed.data;
    const c = store.create({
      name: input.name,
      type: input.type,
      url: input.type === 'smtp' ? '' : input.url,
      allowPrivate: input.allowPrivate,
      enabled: input.enabled,
      ...(input.type === 'smtp' ? { smtp: input.smtp } : {}),
    });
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
    // Mot de passe SMTP masqué → « inchangé » (maskSecret renvoie toujours « •••• »).
    if (patch.smtp?.pass != null && patch.smtp.pass === maskSecret('••••')) delete patch.smtp.pass;

    // Normalisation contre le canal existant : le type FINAL décide des champs requis.
    const finalType = patch.type ?? existing.type;
    const update: Partial<Omit<NotifyChannel, 'id' | 'createdAt' | 'stats'>> = {};
    if (patch.name != null) update.name = patch.name;
    if (patch.allowPrivate != null) update.allowPrivate = patch.allowPrivate;
    if (patch.enabled != null) update.enabled = patch.enabled;
    if (patch.url != null) update.url = patch.url;
    if (finalType === 'smtp') {
      const merged: NotifySmtpSettings = {
        ...(existing.smtp ?? { host: '', port: 587, security: 'starttls' as const, user: '', pass: '', from: '', to: [] }),
        ...patch.smtp,
      };
      if (!merged.host || !merged.from || merged.to.length === 0) {
        return reply.code(400).send({ error: 'invalid', code: 'bad-channel', message: 'smtp : host, from et au moins un destinataire requis' });
      }
      update.type = 'smtp';
      update.url = '';
      update.smtp = merged;
    } else {
      // webhooks : l'URL effective (patch ou existante) doit rester http/https.
      const finalUrl = update.url ?? existing.url;
      if (!/^https?:\/\//i.test(finalUrl)) {
        return reply.code(400).send({ error: 'invalid', code: 'bad-channel', message: 'URL http/https requise' });
      }
      if (patch.type != null) update.type = patch.type;
    }
    store.update(id, update);
    const c = store.get(id);
    traceAudit(ctx, req, 'notify.channel.update', id, { patch: Object.keys(update) });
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