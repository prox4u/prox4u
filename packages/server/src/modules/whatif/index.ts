import type { FastifyInstance } from 'fastify';
import path from 'node:path';
import type { AppContext, Poller } from '../../core/poller.js';
import { WhatIfCriticalityStore } from '../../core/whatif-criticality.js';
import { registerWhatIf } from './routes.js';

/**
 * Enregistrement du module What-if / SPOF (E5, GitHub #52) :
 * GET /api/whatif + /api/whatif/spof + /api/whatif/elements (session) +
 * GET/PUT /api/admin/whatif-criticality (admin, audit HMAC). Criticité dans
 * data/whatif-criticality.json (hot-reload mtime, défauts intégrés si absent).
 */
export function registerWhatIfModule(app: FastifyInstance, ctx: AppContext, poller: Poller): void {
  // Store partagé (créé dans index.ts, posé sur ctx) ; repli local (mocks).
  const store = ctx.whatifCriticality ?? new WhatIfCriticalityStore(path.join(path.dirname(ctx.config.authFile), 'whatif-criticality.json'), ctx.logger);
  registerWhatIf(app, ctx, poller, store);
}