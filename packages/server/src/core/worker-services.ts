import { ensureInfluxDatabases } from './influx.js';
import type { Poller } from './poller.js';
import type { AppContext } from './poller.js';
import type { InfluxConsolidator } from './influx-consolidator.js';
import type { InfluxArchiver } from './influx-archiver.js';
import type { TaskRunner } from './task-runner.js';

/**
 * Rôle du processus (règle **K2**, `01-chevauchements-transverses.md` §1).
 * Couture posée par S1.3 — la variable d'env `ROLE` n'arrive qu'au Lot 1
 * Kubernetes : aujourd'hui le rôle est toujours `'all'` (comportement actuel
 * exact). `edge` = API + WS sans services de fond ; `worker` = services de
 * fond sans serveur HTTP (le Lot 1 branchera le drapeau).
 */
export type WorkerRole = 'all' | 'edge' | 'worker';

/** Services de fond démarrés au boot — instances créées par index.ts. */
export interface WorkerServices {
  poller: Poller;
  consolidator: InfluxConsolidator;
  archiver: InfluxArchiver;
  /**
   * Exécuteur de tâches système (S2.2, K3) — optionnel (mocks de tests).
   * `start()` n'est appelé qu'ici : en rôle `edge`, le runner ne démarre
   * jamais et `submit` lève (K2).
   */
  runner?: TaskRunner;
}

/**
 * Point UNIQUE de démarrage des services de fond (K2) : bases InfluxDB,
 * poller, consolidateur, archiver. En mono-instance (`role` absent ou `'all'`)
 * : comportement identique à l'appel direct des `start()` d'avant S1.3.
 *
 * En Kubernetes (Lot 1) : `ROLE=edge` saute cet appel (un edge ne poll JAMAIS
 * et n'écrit jamais dans InfluxDB — pas de double envoi NSCA, pas de double
 * polling). Le moteur d'alarmes (centreonnsca) applique le même garde-fou à
 * son `engine.start()`.
 */
export function startWorkerServices(ctx: AppContext, services: WorkerServices): void {
  const role = ctx.role ?? 'all';
  if (role === 'edge') {
    ctx.logger.info('rôle edge — services de fond (poller, consolidateur, archiver) non démarrés');
    return;
  }

  // Bases InfluxDB (raw 31 j + consolidated ∞) : non bloquant, repli RRD si absent.
  // Le global + chaque shard (dormant si aucun) obtiennent leurs bases.
  if (ctx.influx.enabled && !ctx.config.mock) {
    void ensureInfluxDatabases(ctx.influx, ctx.logger);
    for (const c of ctx.influxShards?.all() ?? []) {
      if (c !== ctx.influx) void ensureInfluxDatabases(c, ctx.logger);
    }
  }

  services.poller.start();
  services.consolidator.start();
  services.archiver.start();
  // Exécuteur de tâches système (S2.2) : seul le worker exécute (K2).
  services.runner?.start();
}
