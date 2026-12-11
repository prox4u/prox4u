import type { FastifyInstance } from 'fastify';
import type { AppContext, Poller } from '../../core/poller.js';
import { registerTimeline } from './routes.js';

/**
 * Enregistrement du module Timeline unifiée (piste C1, GitHub #49) :
 * GET /api/timeline — flight recorder fusionnant tâches PVE (live),
 * transitions d'alarmes + flips nœuds (store JSONL borné `ctx.timeline`,
 * alimenté par l'AlarmEngine et le Poller) et audit admin (live, admin
 * uniquement). Filtres périmètre/kinds/fenêtre + pagination + corrélation
 * « peu avant » ±10 min. Lecture seule.
 */
export function registerTimelineModule(app: FastifyInstance, ctx: AppContext, poller: Poller): void {
  registerTimeline(app, ctx, poller);
}
