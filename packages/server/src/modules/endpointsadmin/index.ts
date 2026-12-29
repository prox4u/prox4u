import type { FastifyInstance } from 'fastify';
import type { AppContext, Poller } from '../../core/poller.js';
import { registerEndpointsAdmin } from './routes.js';

/**
 * Enregistrement du module admin « Serveurs surveillés » (plan 73) :
 * CRUD clusters.json (endpoints/PBS/topologie, tokens write-only) + sondes
 * + reload à chaud. Toutes les routes sont ADMIN + audit HMAC.
 */
export function registerEndpointsAdminModule(app: FastifyInstance, ctx: AppContext, poller: Poller): void {
  registerEndpointsAdmin(app, ctx, poller);
}