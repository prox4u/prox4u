import { PrioritySemaphore, type GatePriority } from './gate.js';

/**
 * Budget de requêtes InfluxDB (règle **D7**, `01-chevauchements-transverses.md`) :
 * concurrence bornée + priorité **interactif > fond** — les routes (history,
 * explorateur, graphiques, essai de règle) passent devant le travail de fond
 * (poller, consolidateur, archiver) quand le budget est saturé. Les tâches
 * LOURDES (sauvegarde, export) ne passent pas par ici : elles iront par la
 * file de tâches K3 (S2).
 *
 * S4 livre le gate testé et posé sur `ctx.influxQueryGate` — l'encapsulation
 * de `InfluxClient.querySql` (le branchement runtime) est le job d'INF-B.
 */

/** Concurrence globale par défaut (constante exportée, ajustable). */
export const INFLUX_GATE_DEFAULT_CONCURRENCY = 6;

export class InfluxQueryGate {
  private readonly sem: PrioritySemaphore;

  constructor(readonly concurrency = INFLUX_GATE_DEFAULT_CONCURRENCY) {
    this.sem = new PrioritySemaphore(concurrency);
  }

  /** Requête INTERACTIVE (route HTTP — utilisateur qui attend). */
  interactive<T>(fn: () => Promise<T> | T): Promise<T> {
    return this.sem.run('interactive', fn);
  }

  /** Requête de FOND (poller, consolidateur, archiver) — cède devant l'interactif. */
  background<T>(fn: () => Promise<T> | T): Promise<T> {
    return this.sem.run('background', fn);
  }

  /** Forme générique (tests / usages exotiques). */
  run<T>(priority: GatePriority, fn: () => Promise<T> | T): Promise<T> {
    return this.sem.run(priority, fn);
  }

  /** Tâches en cours (observabilité / tests). */
  activeCount(): number {
    return this.sem.activeCount();
  }

  /** Attendants (toutes priorités ou une seule). */
  pendingCount(priority?: GatePriority): number {
    return this.sem.pendingCount(priority);
  }
}