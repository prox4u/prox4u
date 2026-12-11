import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../../core/poller.js';
import { registerApiLatency } from './routes.js';

/**
 * Enregistrement du module Latence API PVE (G5, GitHub #55) :
 * GET /api/api-latency (session) — historique des latences poller
 * (table Influx pve_api_latency, 1 ligne/tick, zéro appel PVE supplémentaire).
 */
export function registerApiLatencyModule(app: FastifyInstance, ctx: AppContext): void {
  registerApiLatency(app, ctx);
}