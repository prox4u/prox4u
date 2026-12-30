import type { FastifyInstance } from 'fastify';
import { emptyCephPayload, type CephPayload } from '@prox4u/shared';
import type { AppContext } from '../../core/poller.js';
import { fetchCephData } from './data.js';

const CACHE_TTL_MS = 60_000; // 1 min — le script Telegraf échantillonne ~60 s

interface CacheEntry {
  at: number;
  value: CephPayload;
}

/**
 * GET /api/ceph?endpoint= — santé du cluster Ceph (issue GitHub #8) :
 * HEALTH + checks + flags, monitors, OSDs (usage/état/latences), PGs, pools,
 * I/O clients, réseaux configurés, versions, CephFS/RGW si présents.
 * Cache 1 min par endpoint ; `source:'empty'` si rien n'est collecté
 * (dégradation douce — l'UI masque alors les blocs Ceph).
 */
export function registerCephRoutes(app: FastifyInstance, ctx: AppContext): void {
  const cache = new Map<string, CacheEntry>();

  app.get('/api/ceph', async (req, reply) => {
    const q = req.query as { endpoint?: string };
    const wanted = q.endpoint ?? ctx.config.defaultEndpointId ?? ctx.endpoints[0]?.id ?? '';
    const ep = ctx.endpoints.find((e) => e.id === wanted);
    if (!ep) {
      reply.code(404).send({ error: `unknown endpoint: ${wanted}` });
      return;
    }
    const cached = cache.get(ep.id);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
      reply.send(cached.value);
      return;
    }
    const nodes = ep.sites.flatMap((s) => s.nodes ?? []);
    let body: CephPayload;
    try {
      body = await fetchCephData(ctx, { nodes });
    } catch (err) {
      ctx.logger.warn(`ceph : données indisponibles (${(err as Error).message})`);
      body = emptyCephPayload();
    }
    cache.set(ep.id, { at: Date.now(), value: body });
    reply.send(body);
  });
}