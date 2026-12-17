import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  aggregateStatusIncidents,
  deriveGlobalStatus,
  STATUS_INCIDENT_WINDOW_MS,
  type StatusPayload,
} from '@prox4u/shared';
import type { AppContext } from '../../core/poller.js';
import type { CollectedData } from '../../core/collected-data.js';
import type { StatusPageStore } from './store.js';

/**
 * Routes « Status page publique » (piste H3, GitHub #58).
 *
 * Côté ADMIN (/api/admin/status-page → guard rôle admin) :
 *  - GET  → vue sanitisée (enabled, clé masquée « ••••XXXX », maintenance,
 *           uptime30d par endpoint) — la clé en clair ne quitte JAMAIS le
 *           serveur après génération (affichée une fois, pattern NSCA #42).
 *  - PUT  → { enabled?, maintenance?, regenerateKey? } + audit HMAC. La clé
 *           fraîchement générée est renvoyée UNE fois dans la réponse.
 *
 * Route PUBLIQUE (ajoutée à la liste publique du guard auth) :
 *  - GET /api/status?key=… → payload agrégé (statut global, endpoints avec
 *    health/quorum/nœuds/uptime, incidents 14 j via timeline C1, maintenance).
 *    Clé absente / erronée / page désactivée → 404 (ne fuite pas l'existence).
 *    Comparaison en TEMPS CONSTANT (crypto.timingSafeEqual).
 */

const putSchema = z
  .object({
    enabled: z.boolean(),
    maintenance: z.object({ active: z.boolean(), message: z.string().max(280) }),
    regenerateKey: z.boolean(),
  })
  .partial();

function traceAudit(ctx: AppContext, req: FastifyRequest, action: string, target: string, details?: Record<string, unknown>): void {
  const actorId = req.authUser?.id;
  if (!actorId) return;
  const username = ctx.auth.store.userById(actorId)?.username ?? actorId;
  ctx.auth.audit.append({ id: actorId, username }, action, target, details);
}

/** Comparaison en temps constant de deux chaînes (longueurs différentes → false). */
export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

export function registerStatusPageRoutes(app: FastifyInstance, ctx: AppContext, collected: CollectedData, store: StatusPageStore): void {
  // --- Admin ---------------------------------------------------------------------
  app.get('/api/admin/status-page', async () => store.adminView());

  app.put('/api/admin/status-page', async (req, reply) => {
    const parsed = putSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid', code: 'bad-status-page', message: 'payload invalide' });
    }
    const p = parsed.data;
    if (p.enabled == null && p.maintenance == null && p.regenerateKey == null) {
      return reply.code(400).send({ error: 'invalid', code: 'bad-status-page', message: 'rien à modifier' });
    }
    const newKey = store.update(p);
    traceAudit(ctx, req, 'statuspage.update', 'status-page', {
      enabled: p.enabled,
      maintenance: p.maintenance ? { active: p.maintenance.active } : undefined,
      regenerateKey: p.regenerateKey === true,
    });
    const view = store.adminView();
    // La clé fraîchement générée est renvoyée UNE SEULE fois (jamais persistée
    // en clair côté client — l'admin la copie maintenant).
    return newKey ? { ...view, key: newKey } : view;
  });

  // --- Public (clé en query param, guard auth exempté) ---------------------------
  app.get('/api/status', async (req, reply) => {
    const cfg = store.get();
    const key = (req.query as { key?: string }).key ?? '';
    if (!cfg.enabled || cfg.key == null || cfg.key === '' || !safeEqual(key, cfg.key)) {
      return reply.code(404).send({ error: 'not found' });
    }
    const multi = collected.getMulti();
    if (!multi) return reply.code(503).send({ error: 'snapshot not ready' });

    const now = Date.now();
    const endpoints = multi.endpoints.map((e) => ({
      id: e.id,
      name: e.name,
      ok: e.ok,
      healthScore: e.snapshot?.health.score ?? null,
      quorum: e.snapshot ? (e.snapshot.cluster.quorumState === 'ok' ? true : e.snapshot.cluster.quorumState === 'lost' ? false : null) : null,
      nodesOnline: e.snapshot?.cluster.nodesOnline ?? 0,
      nodesTotal: e.snapshot?.cluster.nodesTotal ?? 0,
      uptime30d: store.uptimePct(e.id),
    }));
    const incidents = aggregateStatusIncidents(ctx.timeline?.list(now - STATUS_INCIDENT_WINDOW_MS) ?? [], now);

    const payload: StatusPayload = {
      status: deriveGlobalStatus(multi.endpoints.map((e) => ({ ok: e.ok }))),
      generatedAt: now,
      maintenance: { ...cfg.maintenance },
      endpoints,
      incidents,
    };
    return payload;
  });
}