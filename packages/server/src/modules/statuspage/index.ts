import type { FastifyInstance } from 'fastify';
import type { AppContext, Poller } from '../../core/poller.js';
import { registerStatusPageRoutes } from './routes.js';

/**
 * Enregistrement du module Status page publique (piste H3, GitHub #58) :
 *  - GET /api/status?key=… — PUBLIC (ajouté à la liste du guard auth), clé en
 *    query param comparée en temps constant, 404 si absente/erronée/désactivée ;
 *  - GET/PUT /api/admin/status-page — admin (guard), audit HMAC, clé générée
 *    affichée une fois (jamais de clair à la relecture).
 *
 * Le store (data/status-page.json, ctx.statusPage) est créé dans index.ts
 * serveur ; le poller y accumule les ticks par endpoint (uptime 30 j).
 */
export function registerStatusPageModule(app: FastifyInstance, ctx: AppContext, poller: Poller): void {
  const store = ctx.statusPage;
  if (!store) return; // mock de test sans store → pas de routes
  registerStatusPageRoutes(app, ctx, poller, store);
}