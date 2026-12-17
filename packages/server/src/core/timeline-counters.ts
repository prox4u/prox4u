import type { TimelineDailyCounters, TimelineStoredEvent } from '@prox4u/shared';
import { JsonDocStore } from './doc-store.js';

/**
 * Compteurs journaliers de la timeline — socle **S8.2** (règle **D8** :
 * agrégats calculés À L'ÉCRITURE plutôt que relus dans la timeline).
 *
 * Un document `JsonDocStore` (K1) PAR JOUR : `timeline-2026-12-17` =
 * `{ alarmFire, alarmClear, nodeUp, nodeDown }`. Incrémenté par
 * `TimelineEventStore.append()` (point unique) — fire-and-forget : une erreur
 * d'écriture ne lève JAMAIS (les compteurs alimentent des KPI, pas la collecte).
 *
 * Rétention : les documents dont la journée est entièrement antérieure à
 * `purgeOlderThan` sont supprimés à l'ouverture (borné, comme la timeline).
 *
 * Les tâches PVE et l'audit admin NE sont pas comptés ici : ils sont relus en
 * live à la demande (pas d'état persisté à agréger).
 */

const DOC_PREFIX = 'timeline-';
const DAY_MS = 24 * 3_600_000;

type Logger = Pick<Console, 'info' | 'warn' | 'error'>;

/** Clé de document d'une journée (date LOCALE du timestamp de l'événement). */
export function timelineDayKey(t: number): string {
  const d = new Date(t);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${DOC_PREFIX}${d.getFullYear()}-${mm}-${dd}`;
}

/** Lecture défensive : tout champ absent/non numérique → 0 (jamais de NaN). */
function asCounters(v: unknown): TimelineDailyCounters {
  const o = (typeof v === 'object' && v !== null ? v : {}) as Record<string, unknown>;
  const n = (x: unknown): number => (typeof x === 'number' && Number.isFinite(x) && x >= 0 ? Math.floor(x) : 0);
  return { alarmFire: n(o.alarmFire), alarmClear: n(o.alarmClear), nodeUp: n(o.nodeUp), nodeDown: n(o.nodeDown) };
}

export class TimelineCountersStore {
  private readonly docs: JsonDocStore;

  constructor(dir: string, private readonly logger: Logger) {
    this.docs = new JsonDocStore(dir, logger);
  }

  /**
   * Incrémente le document du jour de l'ÉVÉNEMENT (`event.t`, pas « maintenant »
   * — les backfills tombent dans la bonne journée). Ne lève jamais.
   */
  increment(event: TimelineStoredEvent): void {
    try {
      const key = timelineDayKey(event.t);
      const c = asCounters(this.docs.getDoc(key));
      if (event.kind === 'alarm') {
        if (event.to === 'ok') c.alarmClear += 1;
        else c.alarmFire += 1;
      } else if (event.kind === 'node') {
        if (event.online === true) c.nodeUp += 1;
        else if (event.online === false) c.nodeDown += 1;
        else return; // flip sans état → non compté
      } else {
        return; // kind inattendu (donnée anomal) → non compté
      }
      this.docs.putDoc(key, c);
    } catch (err) {
      this.logger.warn(`timeline counters : incrément impossible — ${(err as Error).message}`);
    }
  }

  /** Compteurs d'AUJOURD'HUI (zéros si aucun document — lecture défensive). */
  today(): TimelineDailyCounters {
    try {
      return asCounters(this.docs.getDoc(timelineDayKey(Date.now())));
    } catch {
      return { alarmFire: 0, alarmClear: 0, nodeUp: 0, nodeDown: 0 };
    }
  }

  /** Supprime les documents dont la journée est entièrement hors rétention. */
  purgeOlderThan(maxAgeMs: number): number {
    let removed = 0;
    try {
      const cutoff = Date.now() - maxAgeMs;
      for (const key of this.docs.listKeys(DOC_PREFIX)) {
        const m = /^timeline-(\d{4})-(\d{2})-(\d{2})$/.exec(key);
        if (!m) continue; // clé inattendue → jamais touchée (défensif)
        const dayStart = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
        if (dayStart + DAY_MS <= cutoff) {
          this.docs.deleteDoc(key);
          removed++;
        }
      }
      if (removed > 0) this.logger.info(`timeline counters : ${removed} document(s) journalier(s) purgé(s)`);
    } catch (err) {
      this.logger.warn(`timeline counters : purge impossible — ${(err as Error).message}`);
    }
    return removed;
  }
}