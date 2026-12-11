import type { FastifyInstance } from 'fastify';
import type { AppContext, Poller } from '../../core/poller.js';
import { registerTaskCenter } from './routes.js';

/**
 * Enregistrement du module Task center (C2, GitHub #53) :
 * GET /api/tasks (session) — tâches PVE récentes/échouées/migrations,
 * source cache poller 60 s d'A3 (zéro nouvelle collecte PVE).
 */
export function registerTaskCenterModule(app: FastifyInstance, ctx: AppContext, poller: Poller): void {
  registerTaskCenter(app, ctx, poller);
}