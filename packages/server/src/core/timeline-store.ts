import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { TimelineStoredEvent } from '@prox4u/shared';
import type { TimelineCountersStore } from './timeline-counters.js';

/**
 * Store JSONL des événements de timeline PERSISTÉS (piste C1, GitHub #49) —
 * `data/timeline-events.jsonl` (chmod 600, gitignoré via data/).
 *
 * Seuls les kinds NON RECONSTRUIBLES sont stockés :
 * - transitions d'alarmes (fire/clear — l'état courant des règles ne suffit pas) ;
 * - flips up/down des nœuds (observés par le poller à chaque tick).
 * Les tâches PVE et l'audit admin sont relu EN LIVE à la demande (cache poller /
 * JSONL HMAC) — zéro duplication ici.
 *
 * **Rotation bornée PAR CATÉGORIE** (D8, socle S8.1 — décision utilisateur
 * 2026-12-11 révisée) :
 * - plafonds séparés `{ alarm: 30 000, node: 5 000 }` (défauts
 *   `DEFAULT_TIMELINE_LIMITS`, injectables) — une tempête d'alarmes ne chasse
 *   plus les flips nœuds ; un NOMBRE au constructeur s'applique à chaque
 *   catégorie (rétrocompat) ;
 * - `maxAgeMs` (défaut 30 j) — purgé à la compaction ET au filter en lecture.
 *
 * Robuste : une erreur d'écriture ne lève JAMAIS (le store alimenté par le
 * poller et l'engine ne doit pas casser la collecte ni les alarmes) — warning.
 */

/** Plafonds de lignes par catégorie d'événement (D8 / S8.1). */
export interface TimelineCategoryLimits {
  alarm: number;
  node: number;
}

/** Défauts : 30 k alarmes + 5 k flips nœuds (total 35 k < l'ancien cap global 50 k). */
export const DEFAULT_TIMELINE_LIMITS: TimelineCategoryLimits = { alarm: 30_000, node: 5_000 };

export class TimelineEventStore {
  private readonly limits: TimelineCategoryLimits;

  constructor(
    private filePath: string,
    private logger: Pick<Console, 'info' | 'warn' | 'error'>,
    /** Plafond PAR catégorie, ou un nombre appliqué à chaque catégorie (rétrocompat). */
    maxLines: number | TimelineCategoryLimits = DEFAULT_TIMELINE_LIMITS,
    /** Âge maximum des lignes conservées (défaut 30 j). */
    private maxAgeMs: number = 30 * 24 * 3_600_000,
    /**
     * Compteurs journaliers (D8/S8.2) : incrémentés À CHAQUE append réussi
     * (point unique). Optionnel — absent des mocks de tests.
     */
    private counters: TimelineCountersStore | null = null,
  ) {
    this.limits = typeof maxLines === 'number' ? { alarm: maxLines, node: maxLines } : maxLines;
  }

  /** Plafond d'une catégorie — kind inattendu (donnée anomal) → cap alarme (le plus large). */
  private capFor(kind: string): number {
    const caps: Record<string, number> = { alarm: this.limits.alarm, node: this.limits.node };
    return caps[kind] ?? this.limits.alarm;
  }

  /** Crée le fichier vide (chmod 600) s'il n'existe pas. Idempotent. */
  init(): void {
    if (existsSync(this.filePath)) return;
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    writeFileSync(this.filePath, '');
    chmodSync(this.filePath, 0o600);
  }

  /**
   * Ajoute un événement (append-only). Ne lève jamais — warning si échec.
   * Déclenche la compaction tous les 500 appends (compteur léger, pas de
   * relecture à chaque ligne).
   */
  append(event: TimelineStoredEvent): void {
    try {
      appendFileSync(this.filePath, JSON.stringify(event) + '\n', { mode: 0o600 });
      // Compteurs journaliers (D8/S8.2) — APRÈS l'append réussi (si l'écriture
      // échoue, le compteur n'est pas touché). Fire-and-forget : n'élève jamais.
      this.counters?.increment(event);
      this.appendsSinceCompact++;
      if (this.appendsSinceCompact >= 500) {
        this.appendsSinceCompact = 0;
        this.compact();
      }
    } catch (err) {
      this.logger.warn(`timeline : écriture de l'événement impossible — ${(err as Error).message}`);
    }
  }

  private appendsSinceCompact = 0;

  /**
   * Événements dans [sinceMs, ∞) — lignes corrompues ignorées (défensif).
   * Cap PAR catégorie (les plus récentes de chaque kind), puis tri ASC GLOBAL
   * par instant. La purge par ÂGE est aussi appliquée ici (sans réécriture) :
   * la timeline ne remonte jamais au-delà de maxAgeMs.
   */
  list(sinceMs: number): TimelineStoredEvent[] {
    const cutoff = Math.max(sinceMs, Date.now() - this.maxAgeMs);
    if (!existsSync(this.filePath)) return [];
    const byKind = new Map<string, TimelineStoredEvent[]>();
    for (const raw of this.readLines()) {
      try {
        const e = JSON.parse(raw) as TimelineStoredEvent;
        if (typeof e.t !== 'number' || e.t < cutoff) continue;
        const arr = byKind.get(e.kind);
        if (arr) arr.push(e);
        else byKind.set(e.kind, [e]);
      } catch {
        // ligne corrompue (coupure d'écriture) → ignorée
      }
    }
    const out: TimelineStoredEvent[] = [];
    for (const [kind, events] of byKind) {
      const cap = this.capFor(kind);
      out.push(...(events.length > cap ? events.slice(-cap) : events));
    }
    return out.sort((a, b) => a.t - b.t);
  }

  private readLines(): string[] {
    try {
      return readFileSync(this.filePath, 'utf8')
        .split('\n')
        .filter((l) => l.length > 0);
    } catch {
      return [];
    }
  }

  /**
   * Compaction : conserve par catégorie les `capFor(kind)` lignes les plus
   * récentes, dans `maxAgeMs`, et purge les lignes corrompues. Écriture
   * ATOMIQUE (fichier temporaire + rename), retri ASC global. Silencieuse si
   * rien à purger (pas de relecture inutile au quotidien — appelée tous les
   * 500 appends seulement).
   */
  private compact(): void {
    try {
      const lines = this.readLines();
      const cutoff = Date.now() - this.maxAgeMs;
      const byKind = new Map<string, Array<{ raw: string; t: number }>>();
      for (const raw of lines) {
        try {
          const e = JSON.parse(raw) as TimelineStoredEvent;
          if (typeof e.t !== 'number' || e.t < cutoff) continue; // périmée
          const arr = byKind.get(e.kind);
          if (arr) arr.push({ raw, t: e.t });
          else byKind.set(e.kind, [{ raw, t: e.t }]);
        } catch {
          // corrompue → purgée
        }
      }
      const kept: Array<{ raw: string; t: number }> = [];
      for (const [kind, arr] of byKind) {
        const cap = this.capFor(kind);
        kept.push(...(arr.length > cap ? arr.slice(-cap) : arr));
      }
      if (kept.length === lines.length) return;
      kept.sort((a, b) => a.t - b.t);
      const tmp = this.filePath + '.tmp';
      writeFileSync(tmp, kept.length > 0 ? kept.map((k) => k.raw).join('\n') + '\n' : '', { mode: 0o600 });
      renameSync(tmp, this.filePath);
      this.logger.info(`timeline : compaction ${lines.length} → ${kept.length} lignes (plafonds par catégorie)`);
    } catch (err) {
      this.logger.warn(`timeline : compaction impossible — ${(err as Error).message}`);
    }
  }
}
