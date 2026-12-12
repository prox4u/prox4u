import type { FastifyInstance } from 'fastify';
import type { AppContext, Poller } from '../../core/poller.js';
import { registerNodeTrends } from './routes.js';

/**
 * Enregistrement du module Tendances nœuds (G4, GitHub #63) :
 * GET /api/node-trends?endpoint=[&days=] (session) — table Telegraf
 * node_metrics (sparklines CPU/RAM de la matrice nœuds tous clusters).
 */
export function registerNodeTrendsModule(app: FastifyInstance, ctx: AppContext, poller: Poller): void {
  registerNodeTrends(app, ctx, poller);
}