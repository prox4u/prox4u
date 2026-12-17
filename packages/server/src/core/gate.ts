/**
 * Sémaphore à priorités (règle **D7**, `01-chevauchements-transverses.md` —
 * budget de requêtes InfluxDB, priorité « interactif > fond »).
 *
 * File d'attente à DEUX priorités : au relâchement d'un slot, un attendant
 * `interactive` passe TOUJOURS avant un attendant `background` (FIFO à
 * l'intérieur de chaque priorité). Conséquence documentée : sous charge
 * interactive continue, une tâche de fond peut patienter longtemps (pas de
 * famine GARANTIE du fond — un age-limit anti-famine ne sera ajouté que si
 * une mesure le justifie).
 *
 * Utilisé par `InfluxQueryGate` (S4.3) ; le `PveLimiter` (S4.2) n'utilise que
 * la priorité `interactive` (pas de notion fond/interactif côté API PVE).
 */
export type GatePriority = 'interactive' | 'background';

/**
 * Sémaphore comptant `max` slots. `run(priority, fn)` acquiert un slot (ou
 * attend dans la file de sa priorité), exécute `fn`, libère TOUJOURS le slot
 * (try/finally — les erreurs de `fn` se propagent sans fuir un slot).
 */
export class PrioritySemaphore {
  private active = 0;
  /** Files d'attente : résolveurs FIFO par priorité. */
  private readonly queues: Record<GatePriority, Array<() => void>> = { interactive: [], background: [] };

  constructor(readonly max: number) {
    if (max < 1) throw new Error('PrioritySemaphore : max doit être ≥ 1');
  }

  async run<T>(priority: GatePriority, fn: () => Promise<T> | T): Promise<T> {
    await this.acquire(priority);
    try {
      return await fn();
    } finally {
      this.release();
    }
  }

  /** Nombre de tâches en cours d'exécution. */
  activeCount(): number {
    return this.active;
  }

  /** Nombre d'attendants (toutes priorités ou une seule). */
  pendingCount(priority?: GatePriority): number {
    return priority ? this.queues[priority].length : this.queues.interactive.length + this.queues.background.length;
  }

  private acquire(priority: GatePriority): Promise<void> {
    if (this.active < this.max) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.queues[priority].push(resolve);
    });
  }

  private release(): void {
    this.active -= 1;
    // Priorité STRICTE : interactif d'abord, puis fond (FIFO dans chaque file).
    const next = this.queues.interactive.shift() ?? this.queues.background.shift();
    if (next) {
      this.active += 1; // le slot passe directement au suivant
      next();
    }
  }
}