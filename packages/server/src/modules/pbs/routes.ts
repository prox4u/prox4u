import type { FastifyInstance } from 'fastify';
import { pbsSummary, type PbsResponse } from '@prox4u/shared';
import type { Poller } from '../../core/poller.js';

/**
 * Module PBS (Proxmox Backup Server) — piste B2, GitHub #70.
 *
 * GET /api/pbs : datastores (capacity + guests/âge), jobs prune/sync/verify,
 * tâches récentes, forecast de saturation (régression PBS) — PAR serveur PBS
 * (section `pbs` de clusters.json, cache poller 15 min). Lecture seule.
 * Alimente la section « PBS » de la page /backups.
 */
export function registerPbs(app: FastifyInstance, poller: Poller): void {
  app.get('/api/pbs', async (_req, reply) => {
    const servers = await poller.getPbsServers();
    const body: PbsResponse = {
      servers: servers.map((s) => ({ ...s, summary: pbsSummary(s, s.fetchedAtSec) })),
    };
    reply.send(body);
  });
}