import type { JsonDocStore } from './doc-store.js';

/**
 * Journal des ACCEPTATIONS d'écarts de dérive (DRF-C/C1, plan 33 vague 3 —
 * spec 11 §C) : « c'est normal, applique à la référence » tracé avec l'auteur
 * et le commentaire. Store K1 (JsonDocStore — un document `events`, écriture
 * atomique) ; rétention BORNÉE : les `DRIFT_ACCEPT_MAX_EVENTS` événements les
 * plus récents survivent (les anciens sont éjectés — l'audit HMAC des routes
 * admin reste la trace complète).
 *
 * L'append ne lève JAMAIS (best-effort — une acceptation réussie ne doit pas
 * échouer sur un souci disque du journal).
 */

/** Un événement d'acceptation (un clic « Accepter » = un événement). */
export interface DriftAcceptEvent {
  /** instant (ms) de l'acceptation. */
  at: number;
  endpointId: string;
  actorId: string;
  username: string;
  /** commentaire libre de l'admin (null si absent) — borné côté route. */
  comment: string | null;
  /** chemins demandés. */
  paths: string[];
  /** chemins réellement appliqués à la référence. */
  applied: string[];
  /** chemins ignorés + raison. */
  skipped: Array<{ path: string; reason: string }>;
}

/** Plafond du journal (les plus récents survivent). */
export const DRIFT_ACCEPT_MAX_EVENTS = 200;

const CLAVE = 'events';

export class DriftAcceptJournal {
  constructor(
    private readonly docs: JsonDocStore,
    private readonly logger?: Pick<Console, 'warn'>,
  ) {}

  /** Événements du journal (ordre chronologique) — [] si absent/corrompu. */
  list(): DriftAcceptEvent[] {
    try {
      const raw = this.docs.getDoc<unknown>(CLAVE);
      if (!Array.isArray(raw)) return [];
      return raw.filter((e): e is DriftAcceptEvent => {
        if (typeof e !== 'object' || e === null) return false;
        const o = e as Record<string, unknown>;
        return (
          typeof o.at === 'number' &&
          typeof o.endpointId === 'string' &&
          typeof o.actorId === 'string' &&
          typeof o.username === 'string' &&
          Array.isArray(o.paths) &&
          Array.isArray(o.applied)
        );
      });
    } catch {
      return [];
    }
  }

  /** Ajoute un événement (rétention bornée). Ne lève jamais. */
  append(event: DriftAcceptEvent): void {
    try {
      const events = [...this.list(), event].slice(-DRIFT_ACCEPT_MAX_EVENTS);
      this.docs.putDoc(CLAVE, events);
    } catch (err) {
      // Best-effort : le journal ne doit jamais casser l'acceptation.
      this.logger?.warn(`drift-accepts : journalisation impossible — ${(err as Error).message}`);
    }
  }
}