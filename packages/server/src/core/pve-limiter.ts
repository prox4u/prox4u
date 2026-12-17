import { PrioritySemaphore } from './gate.js';

/**
 * Limiteur PVE GLOBAL PAR ENDPOINT (règle **D7**, `01-chevauchements-transverses.md`) :
 * un budget de concurrence partagé par endpoint, quel que soit le module
 * appelant (poller, Inventaire, Dérive, What-if, groupes d'alarmes…). Remplace
 * à mesure les `mapLimit` locaux (chaque module bornait SA propre vague sans
 * voir celle des autres — l'API PVE de l'endpoint encaissait la somme).
 *
 * Pas de priorité fond/interactif côté PVE : tout passe `interactive` (le
 * worker pollera via la même clé). Par processus — en Kubernetes (Lot 1), un
 * worker unique pollera ; pas de limiteur distribué prévu au plan k8s.
 */

/** Concurrence globale par défaut par endpoint (constante exportée, ajustable). */
export const PVE_DEFAULT_CONCURRENCY = 16;

export class PveLimiter {
  private readonly semaphores = new Map<string, PrioritySemaphore>();

  constructor(readonly concurrency = PVE_DEFAULT_CONCURRENCY) {}

  private semFor(endpointId: string): PrioritySemaphore {
    let sem = this.semaphores.get(endpointId);
    if (!sem) {
      sem = new PrioritySemaphore(this.concurrency);
      this.semaphores.set(endpointId, sem);
    }
    return sem;
  }

  /** Exécute `fn` sous le budget de l'endpoint (slot partagé entre appelants). */
  run<T>(endpointId: string, fn: () => Promise<T> | T): Promise<T> {
    return this.semFor(endpointId).run('interactive', fn);
  }

  /**
   * Batch borné : au plus `concurrency` appels EN PARALLÈLE POUR CET APPEL,
   * chacun sous le budget global de l'endpoint. Résultats dans l'ordre des
   * `items` (comme `mapLimit`).
   */
  async map<T, R>(endpointId: string, items: T[], fn: (item: T, index: number) => Promise<R>, concurrency?: number): Promise<R[]> {
    const cap = Math.max(1, Math.min(concurrency ?? this.concurrency, this.concurrency));
    const out: R[] = new Array(items.length);
    let i = 0;
    await Promise.all(
      Array.from({ length: Math.min(cap, items.length) }, async () => {
        for (;;) {
          const idx = i++;
          if (idx >= items.length) return;
          out[idx] = await this.run(endpointId, () => fn(items[idx], idx));
        }
      }),
    );
    return out;
  }

  /** Tâches en cours pour un endpoint (observabilité / tests). */
  activeCount(endpointId: string): number {
    return this.semaphores.get(endpointId)?.activeCount() ?? 0;
  }
}