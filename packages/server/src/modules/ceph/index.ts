import type { FastifyInstance } from 'fastify';
import type { AppContext, Poller } from '../../core/poller.js';
import { registerCephRoutes } from './routes.js';

/**
 * Enregistrement du module Ceph (issue GitHub #8 — Phase 1B) :
 *  - registerCephRoutes : GET /api/ceph?endpoint= — santé du cluster Ceph
 *    (HEALTH/checks/flags, monitors, OSDs, PGs, pools, I/O clients, réseaux,
 *    versions, CephFS/RGW si présents), cache 1 min, dégradation douce.
 * Source : tables InfluxDB écrites par le script Telegraf exec
 * `prox4u-telegraf-ceph.sh` (CLI `ceph` sur le nœud mon — aucun exporter mgr).
 */
export function registerCephModule(app: FastifyInstance, ctx: AppContext, _poller: Poller): void {
  registerCephRoutes(app, ctx);
}