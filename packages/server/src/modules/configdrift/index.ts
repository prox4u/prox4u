import type { FastifyInstance } from 'fastify';
import type { AppContext, Poller } from '../../core/poller.js';
import { registerConfigDrift } from './routes.js';

/**
 * Enregistrement du module Dérive de configuration (piste D1, GitHub #50) :
 * GET /api/config-drift (session) + POST /api/admin/config-drift/baseline
 * (admin, audit HMAC). Le snapshot périodique 6 h et la baseline auto sont
 * portés par le Poller (`driftTick`) + le ConfigDriftStore. Lecture seule PVE.
 */
export function registerConfigDriftModule(app: FastifyInstance, ctx: AppContext, poller: Poller): void {
  registerConfigDrift(app, ctx, poller);
}