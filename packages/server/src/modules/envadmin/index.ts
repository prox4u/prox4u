import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../../core/poller.js';
import { registerEnvAdmin } from './routes.js';

/**
 * Enregistrement du module admin « Environnement (.env) » (plan 74 — lot ③
 * du plan 73 reporté) : catalogue write-only + patch ligne à ligne.
 */
export function registerEnvAdminModule(app: FastifyInstance, ctx: AppContext): void {
  registerEnvAdmin(app, ctx);
}