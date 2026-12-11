import { z } from 'zod';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AppContext } from '../../core/poller.js';

/**
 * Routes « Annonces in-app » (bannières — piste G8, GitHub #45).
 *
 * Côté USER (guard session, tous rôles) :
 *  - GET  /api/announcements        → annonces ACTIVES pour l'utilisateur courant
 *                                     (ciblage rôles/groupes, expiration, ack) ;
 *  - POST /api/announcements/:id/ack → accuse réception (masque la bannière
 *                                     pour cet utilisateur, si ackRequired).
 *
 * Côté ADMIN (/api/admin/* → guard rôle admin) :
 *  - GET    /api/admin/announcements     → toutes (y compris brouillons/expirées) ;
 *  - POST   /api/admin/announcements     → crée (validation zod, audit HMAC) ;
 *  - PUT    /api/admin/announcements/:id → patch partiel (audit HMAC) ;
 *  - DELETE /api/admin/announcements/:id → supprime (audit HMAC).
 *
 * Persistance data/announcements.json (AnnouncementStore — écriture atomique,
 * chmod 600). Le front rafraîchit GET /api/announcements toutes les 5 min +
 * après accusé (pas de push WS : une annonce n'est pas urgente à la seconde).
 */

const targetSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('all') }),
  z.object({ mode: z.literal('roles'), roles: z.array(z.enum(['admin', 'user'])).min(1) }),
  z.object({ mode: z.literal('groups'), groupIds: z.array(z.string().min(1)).min(1) }),
]);

const payloadSchema = z.object({
  textFr: z.string().trim().min(1).max(500),
  textEn: z.string().trim().max(500).optional(),
  target: targetSchema,
  /** expiration (unix ms) — null/absent = pas d'expiration */
  expiresAt: z.number().int().positive().nullable().optional(),
  ackRequired: z.boolean().default(false),
  active: z.boolean().default(true),
});

/** Message ZodError aplatifié « chemin : erreur » (pattern #42). */
function zodMessage(err: unknown): string {
  return err instanceof z.ZodError
    ? err.issues.map((i) => `${i.path.join('.') || '(racine)'} : ${i.message}`).join(' · ')
    : (err as Error).message;
}

export function registerAnnouncementsModule(app: FastifyInstance, ctx: AppContext): void {
  const store = ctx.announcements;
  if (!store) return; // mock de test sans store → routes inactives

  // --- Côté user -----------------------------------------------------------------
  app.get('/api/announcements', async (req, reply) => {
    const u = req.authUser;
    if (!u) return reply.code(401).send({ error: 'unauthenticated' });
    return { announcements: store.visibleFor({ id: u.id, role: u.role, groupIds: u.groupIds }) };
  });

  app.post('/api/announcements/:id/ack', async (req, reply) => {
    const u = req.authUser;
    if (!u) return reply.code(401).send({ error: 'unauthenticated' });
    const { id } = req.params as { id: string };
    if (!store.ack(id, u.id)) return reply.code(404).send({ error: 'unknown announcement' });
    return { ok: true };
  });

  // --- Côté admin ----------------------------------------------------------------
  app.get('/api/admin/announcements', async () => {
    return { announcements: store.list() };
  });

  app.post('/api/admin/announcements', async (req, reply) => {
    const parsed = payloadSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid', code: 'bad-announcement', message: zodMessage(parsed.error) });
    }
    const a = store.create({
      textFr: parsed.data.textFr,
      textEn: parsed.data.textEn,
      target: parsed.data.target,
      expiresAt: parsed.data.expiresAt ?? null,
      ackRequired: parsed.data.ackRequired,
      active: parsed.data.active,
    });
    traceAudit(ctx, req, 'announcement.create', a.id, { textFr: a.textFr, target: a.target.mode });
    return reply.code(201).send({ announcement: a });
  });

  app.put('/api/admin/announcements/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!store.get(id)) return reply.code(404).send({ error: 'unknown announcement' });
    const parsed = payloadSchema.partial().safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid', code: 'bad-announcement', message: zodMessage(parsed.error) });
    }
    store.update(id, parsed.data);
    const a = store.get(id);
    traceAudit(ctx, req, 'announcement.update', id, { patch: Object.keys(parsed.data) });
    return { announcement: a };
  });

  app.delete('/api/admin/announcements/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!store.remove(id)) return reply.code(404).send({ error: 'unknown announcement' });
    traceAudit(ctx, req, 'announcement.delete', id);
    return { ok: true };
  });
}

/** Trace une action admin dans le journal d'audit (chaîne HMAC) — pattern #42. */
function traceAudit(ctx: AppContext, req: FastifyRequest, action: string, target: string, details?: Record<string, unknown>): void {
  const actorId = req.authUser?.id;
  if (!actorId) return;
  const username = ctx.auth.store.userById(actorId)?.username ?? actorId;
  ctx.auth.audit.append({ id: actorId, username }, action, target, details);
}