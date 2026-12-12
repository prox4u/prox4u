import type { FastifyInstance } from 'fastify';
import path from 'node:path';
import type { AppContext, Poller } from '../../core/poller.js';
import { registerPromExportRoutes } from './routes.js';
import { PromExportStore } from './store.js';

/**
 * Enregistrement du module Export Prometheus (piste H1, GitHub #69) :
 *  - GET /metrics — SCRAPE (Bearer token comparé en temps constant, 404 si
 *    désactivé/token faux ; hors /api → le guard cookie ne le couvre pas) ;
 *  - GET/PUT /api/admin/prom-export — admin (guard), audit HMAC, clé générée
 *    affichée une fois.
 *
 * Le store (data/prom-export.json) est créé ici (pas besoin du poller pour
 * l'uptime — unlike statuspage) ; le payload est reconstruit à la demande
 * depuis le dernier snapshot du poller (zéro nouvelle collecte).
 */
export function registerPromExportModule(app: FastifyInstance, ctx: AppContext, poller: Poller): void {
  const store = new PromExportStore(path.join(path.dirname(ctx.config.authFile), 'prom-export.json'), ctx.logger);
  store.init();
  registerPromExportRoutes(app, ctx, poller, store);
}