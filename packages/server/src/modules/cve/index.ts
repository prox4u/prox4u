import type { FastifyInstance } from 'fastify';
import type { AppContext, Poller } from '../../core/poller.js';
import { registerNodeCveRoutes } from './routes.js';

/**
 * Enregistrement du module CVE par nœud (F2, GitHub #56) :
 * GET /api/node-cves?endpoint= (session) — tables Telegraf node_cve +
 * cve_packages (script exec prox4u-telegraf-cve.sh, debsecan --format detail).
 */
export function registerNodeCveModule(app: FastifyInstance, ctx: AppContext, poller: Poller): void {
  registerNodeCveRoutes(app, ctx, poller);
}
