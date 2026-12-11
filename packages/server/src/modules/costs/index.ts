import type { FastifyInstance } from 'fastify';
import path from 'node:path';
import type { AppContext, Poller } from '../../core/poller.js';
import { ChargebackConfigStore } from '../../core/chargeback-config.js';
import { registerCosts } from './routes.js';

/**
 * Enregistrement du module Analytics coûts (lot 3, GitHub #51) :
 * GET /api/costs + /api/costs/export (session) + GET/PUT /api/admin/chargeback
 * (admin, audit HMAC). Taux dans data/chargeback.json (hot-reload mtime).
 */
export function registerCostsModule(app: FastifyInstance, ctx: AppContext, poller: Poller): void {
  // Store partagé (créé dans index.ts, posé sur ctx) ; repli local (mocks).
  const store = ctx.chargebackConfig ?? new ChargebackConfigStore(path.join(path.dirname(ctx.config.authFile), 'chargeback.json'), ctx.logger);
  registerCosts(app, ctx, poller, store);
}