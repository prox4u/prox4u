import type { FastifyInstance } from 'fastify';
import type { AppContext, Poller } from '../../core/poller.js';
import { TopologySyncChecker } from './sync.js';

/**
 * Enregistrement du module topologysync : service de fond (aucune route) qui
 * synchronise automatiquement `topology.nodes[]` de clusters.json avec les
 * nœuds réels des clusters PVE (ajout auto des nœuds nouveaux + rechargement
 * à chaud ; nœuds obsolètes signalés via ctx.topologySync → page admin).
 *
 * Garde-fous : mode mock → inerte ; rôle 'edge' → non démarré (même règle K2
 * que le moteur d'alarmes : pas de double écriture depuis un edge).
 */
export function registerTopologySync(app: FastifyInstance, ctx: AppContext, poller: Poller): void {
  if (ctx.config.mock) return;
  if ((ctx.role ?? 'all') === 'edge') return;
  const checker = new TopologySyncChecker(ctx, poller);
  ctx.topologySync = checker;
  checker.start();
  app.addHook('onClose', async () => {
    checker.stop(); // sûr même sans démarrage (timers null)
  });
}