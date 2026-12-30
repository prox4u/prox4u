import type { z } from 'zod';
import { clustersSchema, clustersDocToConfigs } from '../../core/config.js';
import type { AppContext, Poller } from '../../core/poller.js';
import { buildRuntimes, loadSites } from '../../core/endpoints-runtime.js';
import { readClusters } from './write.js';

/**
 * Plan 73 (suite — sync topo automatique) — rechargement À CHAUD des endpoints
 * extrait de la route `POST /api/admin/endpoints/reload` à l'identique, pour
 * être réutilisé par le module topologysync (écriture auto de clusters.json →
 * application immédiate sans restart).
 *
 * Atomicité : nouveaux runtimes construits D'ABORD (caFile KO → lève, RIEN n'est
 * muté), puis swap (ctx.config + ctx.endpoints + poller.states).
 */
export function hotReloadEndpoints(ctx: AppContext, poller: Poller): { added: string[]; removed: string[]; kept: string[] } {
  const doc = readClusters();
  const cfgs = clustersDocToConfigs(doc as unknown as z.infer<typeof clustersSchema>);
  const allSites = loadSites(process.cwd());
  const rts = buildRuntimes(cfgs.endpoints, allSites, ctx.logger, ctx.config.tlsRejectUnauthorized);
  const oldIds = new Set(ctx.endpoints.map((e) => e.id));
  const newIds = new Set(rts.map((e) => e.id));
  // Swap (après construction réussie uniquement) :
  ctx.config.endpoints = cfgs.endpoints;
  ctx.config.pbs = cfgs.pbs;
  ctx.config.defaultEndpointId = cfgs.defaultEndpointId;
  ctx.endpoints.length = 0;
  ctx.endpoints.push(...rts);
  poller.reloadEndpoints(rts);
  return {
    added: rts.map((r) => r.id).filter((id) => !oldIds.has(id)),
    removed: [...oldIds].filter((id) => !newIds.has(id)),
    kept: rts.map((r) => r.id).filter((id) => oldIds.has(id)),
  };
}