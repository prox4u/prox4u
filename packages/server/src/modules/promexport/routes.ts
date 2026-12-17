import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import { buildPrometheusPayload } from '@prox4u/shared';
import type { AppContext } from '../../core/poller.js';
import type { CollectedData } from '../../core/collected-data.js';
import type { PromExportStore } from './store.js';

/**
 * Routes export Prometheus (piste H1, GitHub #69).
 *
 * Côté ADMIN (/api/admin/prom-export → guard rôle admin) :
 *  - GET → vue sanitisée (enabled, clé masquée « ••••XXXX ») ;
 *  - PUT → { enabled?, regenerateKey? } + audit HMAC. La clé fraîchement
 *    générée est renvoyée UNE fois (pattern status page #58 / NSCA #42).
 *
 * Route SCRAPE (hors /api — le guard cookie ne la couvre pas) :
 *  - GET /metrics → payload OpenMetrics des KPIs calculés (snapshot poller,
 *    zéro nouvelle collecte). `Authorization: Bearer <clé>` comparé en TEMPS
 *    CONSTANT ; export désactivé / clé absente ou erronée → 404 (ne fuite pas
 *    l'existence — posture #58). Snapshot pas prêt → 503.
 */

const putSchema = z.object({ enabled: z.boolean(), regenerateKey: z.boolean() }).partial();

/** Comparaison en temps constant de deux chaînes (longueurs différentes → false). */
export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

export function registerPromExportRoutes(app: FastifyInstance, ctx: AppContext, collected: CollectedData, store: PromExportStore): void {
  // --- Admin -------------------------------------------------------------------
  app.get('/api/admin/prom-export', async () => store.adminView());

  app.put('/api/admin/prom-export', async (req, reply) => {
    const parsed = putSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid', code: 'bad-prom-export', message: 'payload invalide' });
    }
    const p = parsed.data;
    if (p.enabled == null && p.regenerateKey == null) {
      return reply.code(400).send({ error: 'invalid', code: 'bad-prom-export', message: 'rien à modifier' });
    }
    const newKey = store.update(p);
    const actorId = req.authUser?.id;
    if (actorId) {
      const username = ctx.auth.store.userById(actorId)?.username ?? actorId;
      ctx.auth.audit.append({ id: actorId, username }, 'promexport.update', 'prom-export', {
        enabled: p.enabled,
        regenerateKey: p.regenerateKey === true,
      });
    }
    const view = store.adminView();
    return newKey ? { ...view, key: newKey } : view;
  });

  // --- Scrape Prometheus (Bearer token, hors guard cookie) ----------------------
  app.get('/metrics', async (req, reply) => {
    const cfg = store.get();
    const header = (req.headers.authorization ?? '') as string;
    const token = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
    if (!cfg.enabled || cfg.key == null || cfg.key === '' || !safeEqual(token, cfg.key)) {
      return reply.code(404).send({ error: 'not found' });
    }
    const multi = collected.getMulti();
    if (!multi) return reply.code(503).send({ error: 'snapshot not ready' });
    reply.header('Content-Type', 'application/openmetrics-text; version=1.0.0; charset=utf-8');
    return reply.send(buildPrometheusPayload(multi, ctx.config.overcommit));
  });
}