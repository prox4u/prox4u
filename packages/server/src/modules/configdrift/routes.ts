import type { FastifyInstance } from 'fastify';
import { DRIFT_CATEGORIES, driftCountByCategory } from '@prox4u/shared';
import type { AppContext, Poller } from '../../core/poller.js';

/**
 * Module Dérive de configuration (piste D1, GitHub #50) :
 * - GET  /api/config-drift[?endpoint=]      (session) — état + diffs bornés
 *   d'un endpoint, ou résumé par endpoint (KPIs page /drift) ; `diffTotal`
 *   (D6-lite, plan 29) = total PRÉ-troncature du journal ;
 * - POST /api/admin/config-drift/baseline   (ADMIN uniquement, audit HMAC) —
 *   collecte fraîche + pose en baseline (diffs purgés) ;
 * - POST /api/admin/config-drift/snapshot   (ADMIN uniquement, audit HMAC —
 *   D8-lite, plan 29) — instantané À LA DEMANDE sans toucher la baseline.
 *
 * Lecture seule côté PVE (décision 2026-12-10) : la seule écriture est le
 * store local `data/config-drift/<endpointId>.json`.
 */
export function registerConfigDrift(app: FastifyInstance, ctx: AppContext, poller: Poller): void {
  app.get('/api/config-drift', async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const endpointId = typeof q.endpoint === 'string' && q.endpoint !== '' ? q.endpoint : undefined;
    const fetchedAt = Date.now();
    if (endpointId) {
      const st = poller.getEndpointDrift(endpointId);
      reply.send({
        endpointId,
        hasBaseline: st.baseline != null && st.baselineAt != null,
        baselineAt: st.baselineAt,
        lastSnapshotAt: st.lastSnapshotAt,
        diffs: st.diffs,
        /** D6-lite (plan 29) — total des écarts AVANT troncature du journal. */
        diffTotal: st.diffTotal ?? st.diffs.length,
        counts: driftCountByCategory(st.diffs),
        /** D1 (plan 29) — éléments non lus du dernier snapshot (null = complet). */
        partial: st.lastSnapshot?.partial ?? null,
        categories: DRIFT_CATEGORIES,
        fetchedAt,
      });
      return;
    }
    reply.send({
      endpoints: ctx.endpoints.map((ep) => {
        const st = poller.getEndpointDrift(ep.id);
        return {
          endpointId: ep.id,
          hasBaseline: st.baseline != null && st.baselineAt != null,
          baselineAt: st.baselineAt,
          lastSnapshotAt: st.lastSnapshotAt,
          diffCount: st.diffTotal ?? st.diffs.length,
        };
      }),
      categories: DRIFT_CATEGORIES,
      fetchedAt,
    });
  });

  app.post('/api/admin/config-drift/baseline', async (req, reply) => {
    const user = req.authUser;
    if (!user || user.role !== 'admin') return reply.code(403).send({ error: 'admin-only' });
    const body = (req.body ?? {}) as { endpoint?: unknown };
    const endpointId = typeof body.endpoint === 'string' ? body.endpoint.trim() : '';
    if (endpointId === '') return reply.code(400).send({ error: 'endpoint requis' });
    const res = await poller.resetDriftBaseline(endpointId);
    if (!res.ok) return reply.code(422).send(res);
    ctx.auth.audit.append({ id: user.id, username: user.username }, 'config-drift.baseline', endpointId);
    reply.send(res);
  });

  // D8-lite (plan 29) — instantané À LA DEMANDE (le bouton « Vérifier
  // maintenant » UI arrivera avec DRF-B/R9) : snapshot frais SANS toucher la
  // baseline ; sans baseline → auto-posée (message explicite du poller).
  app.post('/api/admin/config-drift/snapshot', async (req, reply) => {
    const user = req.authUser;
    if (!user || user.role !== 'admin') return reply.code(403).send({ error: 'admin-only' });
    const body = (req.body ?? {}) as { endpoint?: unknown };
    const endpointId = typeof body.endpoint === 'string' ? body.endpoint.trim() : '';
    if (endpointId === '') return reply.code(400).send({ error: 'endpoint requis' });
    const res = await poller.takeDriftSnapshot(endpointId);
    if (!res.ok) return reply.code(422).send(res);
    ctx.auth.audit.append({ id: user.id, username: user.username }, 'config-drift.snapshot', endpointId);
    reply.send(res);
  });
}