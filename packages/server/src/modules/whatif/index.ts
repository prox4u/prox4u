import type { FastifyInstance } from 'fastify';
import path from 'node:path';
import type { AppContext, Poller } from '../../core/poller.js';
import { WhatIfCriticalityStore } from '../../core/whatif-criticality.js';
import { WhatIfHypothesisStore } from './hypotheses.js';
import { WhatIfHistoryStore, WhatIfHistoryWorker } from './history.js';
import { registerWhatIf } from './routes.js';

/**
 * Enregistrement du module What-if / SPOF (E5, GitHub #52) :
 * GET /api/whatif + /api/whatif/spof + /api/whatif/elements (session) +
 * GET/PUT /api/admin/whatif-criticality (admin, audit HMAC). Criticité dans
 * data/whatif-criticality.json (hot-reload mtime, défauts intégrés si absent).
 * 61 WIF-F1 (plan 61) : + hypothèses nommées data/whatif-hypotheses.json
 * (GET/POST/DELETE /api/whatif/hypotheses + POST .../run avant/après).
 * 61 WIF-F2 (plan 61) : + historique quotidien data/whatif-history/<ep>.json
 * (worker K2, keep 90 j, GET /api/whatif/history) + timeline `whatif`.
 */
export function registerWhatIfModule(app: FastifyInstance, ctx: AppContext, poller: Poller): void {
  // Store partagé (créé dans index.ts, posé sur ctx) ; repli local (mocks).
  const store = ctx.whatifCriticality ?? new WhatIfCriticalityStore(path.join(path.dirname(ctx.config.authFile), 'whatif-criticality.json'), ctx.logger);
  // 61 WIF-F1 — store des hypothèses (même dossier data/, écriture atomique).
  const hypotheses = new WhatIfHypothesisStore(path.join(path.dirname(ctx.config.authFile), 'whatif-hypotheses.json'));
  hypotheses.init();
  // 61 WIF-F2 — historique quotidien + worker K2 (garde-fou rôle edge interne).
  const history = new WhatIfHistoryStore(path.join(path.dirname(ctx.config.authFile), 'whatif-history'));
  const historyWorker = new WhatIfHistoryWorker(ctx, poller, store, history);
  historyWorker.start();
  registerWhatIf(app, ctx, poller, store, hypotheses, history);
}