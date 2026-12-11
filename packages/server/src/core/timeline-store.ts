import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { TimelineStoredEvent } from '@prox4u/shared';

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
 * **Rotation bornée** (double cap — décision utilisateur 2026-12-11) :
 * - `maxLines` (défaut 50 000) — au-delà, réécriture en gardant les plus récents ;
 * - `maxAgeMs` (défaut 30 j) — purgé à la compaction ET au filter en lecture.
 *
 * Robuste : une erreur d'écriture ne lève JAMAIS (le store alimenté par le
 * poller et l'engine ne doit pas casser la collecte ni les alarmes) — warning.
 */
export class TimelineEventStore {
  constructor(
    private filePath: string,
    private logger: Pick<Console, 'info' | 'warn' | 'error'>,
    /** Plafond de lignes (défaut 50 000) — injectable pour les tests. */
    private maxLines: number = 50_000,
    /** Âge maximum des lignes conservées (défaut 30 j). */
    private maxAgeMs: number = 30 * 24 * 3_600_000,
  ) {}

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
   * Trie ASC par instant. La purge par ÂGE est aussi appliquée ici (sans
   * réécriture) : la timeline ne remonte jamais au-delà de maxAgeMs.
   */
  list(sinceMs: number): TimelineStoredEvent[] {
    const cutoff = Math.max(sinceMs, Date.now() - this.maxAgeMs);
    if (!existsSync(this.filePath)) return [];
    const out: TimelineStoredEvent[] = [];
    for (const raw of this.readLines()) {
      try {
        const e = JSON.parse(raw) as TimelineStoredEvent;
        if (typeof e.t === 'number' && e.t >= cutoff) out.push(e);
      } catch {
        // ligne corrompue (coupure d'écriture) → ignorée
      }
    }
    return out.sort((a, b) => a.t - b.t).slice(-this.maxLines);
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
   * Compaction : conserve les `maxLines` lignes les plus récentes ET dans
   * `maxAgeMs`. Écriture ATOMIQUE (fichier temporaire + rename). Silencieuse
   * si rien à purger (pas de relecture inutile au quotidien — appelée tous les
   * 500 appends seulement).
   */
  private compact(): void {
    try {
      const lines = this.readLines();
      const cutoff = Date.now() - this.maxAgeMs;
      let kept = lines;
      if (lines.length > this.maxLines) kept = lines.slice(-this.maxLines);
      kept = kept.filter((raw) => {
        try {
          const e = JSON.parse(raw) as TimelineStoredEvent;
          return typeof e.t === 'number' && e.t >= cutoff;
        } catch {
          return false; // corrompue → purgée
        }
      });
      if (kept.length === lines.length) return;
      const tmp = this.filePath + '.tmp';
      writeFileSync(tmp, kept.length > 0 ? kept.join('\n') + '\n' : '', { mode: 0o600 });
      renameSync(tmp, this.filePath);
      this.logger.info(`timeline : compaction ${lines.length} → ${kept.length} lignes`);
    } catch (err) {
      this.logger.warn(`timeline : compaction impossible — ${(err as Error).message}`);
    }
  }
}
