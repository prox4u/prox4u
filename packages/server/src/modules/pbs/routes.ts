import type { FastifyInstance } from 'fastify';
import { pbsSummary, type PbsResponse } from '@prox4u/shared';
import type { CollectedData } from '../../core/collected-data.js';

/**
 * Module PBS (Proxmox Backup Server) — piste B2, GitHub #70.
 *
 * GET /api/pbs : datastores (capacity + guests/âge), jobs prune/sync/verify,
 * tâches récentes, forecast de saturation (régression PBS) — PAR serveur PBS
 * (section `pbs` de clusters.json, cache poller 15 min). Lecture seule.
 * `?refresh=1` (bouton « Rafraîchir ») : court-circuite le cache — un backup
 * PBS fait juste avant est visible immédiatement.
 * Alimente la section « PBS » de la page /backups.
 */
export function registerPbs(app: FastifyInstance, collected: CollectedData): void {
  app.get('/api/pbs', async (req, reply) => {
    const force = (req.query as { refresh?: string } | undefined)?.refresh === '1';
    const servers = await collected.getPbsServers(force);
    const body: PbsResponse = {
      servers: servers.map((s) => ({ ...s, summary: pbsSummary(s, s.fetchedAtSec) })),
    };
    reply.send(body);
  });
}