import type { FastifyInstance } from 'fastify';
import type { AppContext, Poller } from '../../core/poller.js';
import { registerInfluxDbRoutes } from './routes.js';
import { registerInfluxShardAdminRoutes } from './shard-routes.js';
import { registerInfluxBackupAdminRoutes } from './backup-routes.js';
import { registerInfluxDbTasks } from './tasks.js';

/**
 * Module « InfluxDB » (P4) — auto-monitoring d'InfluxDB 3 Core.
 *  - GET /api/influxdb : état + compteurs d'écriture + stats lecture + headroom fichiers
 *    (+ `shards` : santé des instances sharded par endpoint — GitHub #18)
 *  - /api/admin/influx-shards : administration des shards (dormant si liste vide)
 *  - /api/admin/influx-backup : configuration des sauvegardes automatiques
 *    (chantier 31 lot 4a — globale + shards, purge auto-only)
 *
 * Les alertes InfluxDB (influxdb-down / write-drops / file-headroom) sont
 * calculées par le poller et poussées dans le snapshot WS (cf. poller.ts).
 */
export function registerInfluxDbModule(app: FastifyInstance, ctx: AppContext, poller: Poller): void {
  registerInfluxDbRoutes(app, ctx, poller);
  registerInfluxShardAdminRoutes(app, ctx);
  registerInfluxBackupAdminRoutes(app, ctx);
  registerInfluxDbTasks(ctx);
}
