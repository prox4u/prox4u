/**
 * Bus d'événements en mémoire (règle **K5**, `01-chevauchements-transverses.md` §1).
 *
 * Données vivantes produites en fond → PUBLIÉES sur un canal ; les routes / le WS
 * lisent la dernière publication. Jamais de lecture de la mémoire d'un moteur
 * depuis une route. En mono-instance : `MemoryBus` (ici). En Kubernetes (Lot 3) :
 * une implémentation Redis pub/sub derrière la même interface (`publish` →
 * canal Redis + `SET <canal>:last`), sans toucher aux producteurs/consommateurs.
 *
 * Canaux SÉPARÉS du snapshot principal (sa taille compte sur Redis — risque
 * noté au plan k8s). Chaque canal porte un payload typé par son consommateur.
 */
export type BusChannel = string;
export type BusHandler = (payload: unknown) => void;

export interface EventBus {
  /** Publie sur un canal (synchrone ; les abonnés sont appelés dans l'ordre d'inscription). */
  publish(channel: BusChannel, payload: unknown): void;
  /** Abonne un handler ; retourne la fonction de désabonnement. */
  subscribe(channel: BusChannel, handler: BusHandler): () => void;
}

/** Canal « modules-changed » : un module a été activé/désactivé globalement → le hub pousse le message aux clients WS (reboot SPA prévu). */
export const BUS_CHANNEL_MODULES_CHANGED = 'modules-changed';

/**
 * Canal « task-update » (S2.2, K3/K5) : progression ou transition d'une tâche
 * système (TaskRunner → store). Payload : `{ id, kind, status, progress }`.
 * Le hub WS peut relayer ; consommateur front prévu (page « Tâches système »).
 */
export const BUS_CHANNEL_TASK_UPDATE = 'task-update';

/**
 * Bus en mémoire — implémentation mono-instance. Erreurs d'un abonné ISOLÉES
 * (un handler défaillant ne bloque ni les autres abonnés ni le producteur).
 */
export class MemoryBus implements EventBus {
  private readonly handlers = new Map<BusChannel, Set<BusHandler>>();

  constructor(private readonly onError?: (channel: BusChannel, err: unknown) => void) {}

  publish(channel: BusChannel, payload: unknown): void {
    const set = this.handlers.get(channel);
    if (!set || set.size === 0) return;
    // Copie : un handler peut se désabonner pendant la diffusion.
    for (const handler of [...set]) {
      try {
        handler(payload);
      } catch (err) {
        this.onError?.(channel, err);
      }
    }
  }

  subscribe(channel: BusChannel, handler: BusHandler): () => void {
    let set = this.handlers.get(channel);
    if (!set) {
      set = new Set();
      this.handlers.set(channel, set);
    }
    set.add(handler);
    return () => {
      set.delete(handler);
      if (set.size === 0) this.handlers.delete(channel);
    };
  }
}
