import type { FastifyInstance } from 'fastify';
import type { AppContext, Poller } from '../../core/poller.js';
import { registerJobs } from './routes.js';

/**
 * Enregistrement du module Jobs (S2, K3/K4) : lecture des tâches système
 * (GET /api/jobs, /api/jobs/:id, /api/jobs/:id/artifact) et des artefacts
 * (GET /api/artifacts). Lecture seule — la soumission viendra avec INF-A.
 */
export function registerJobsModule(app: FastifyInstance, ctx: AppContext, _poller: Poller): void {
  registerJobs(app, ctx);
}