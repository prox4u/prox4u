import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { DriftEvent, DriftEventType } from '@prox4u/shared';

/**
 * Journal des ÉVÉNEMENTS de dérive (DRF-E1, plan 52 — spec 11 §E-1) : un
 * fichier JSONL PAR endpoint — `data/config-drift/events-<endpointId>.jsonl`
 * (chmod 600, gitignoré via data/) — une ligne par événement `{ t, endpointId,
 * type, path, category, op?, before?, after?, author?, comment? }` (type shared
 * `DriftEvent`).
 *
 * Émis par :
 * - le TICK poller (`appeared` / `resolved` — delta prev vs current du journal,
 *   clé de fusion `driftMergeDiffs` : même path + même `after` persiste) ;
 * - la route d'acceptation (`accepted` — DOUBLE écriture avec
 *   `DriftAcceptJournal`, celui-ci INCHANGÉ pour la compat rollback).
 *
 * Rétention BORNÉE : {@link DRIFT_EVENT_MAX} (1000) événements par endpoint —
 * les plus récents survivent (réécriture atomique au-delà du plafond).
 * Robuste : lecture tolérante aux lignes corrompues (ignorées) ; l'append ne
 * lève JAMAIS (best-effort — pattern `DriftAcceptJournal` : un tick ou une
 * acceptation réussie ne doit pas échouer sur un souci disque du journal).
 */

/** Plafond d'événements par endpoint (les plus récents survivent). */
export const DRIFT_EVENT_MAX = 1000;

/** Filtres de lecture (route GET /api/config-drift/events). */
export interface DriftEventQuery {
  /** type unique ('appeared'|'resolved'|'accepted') — absent = tous. */
  type?: DriftEventType;
  /** borne basse (epoch ms, INCLUSIVE) — absente = sans borne. */
  from?: number;
  /** borne haute (epoch ms, INCLUSIVE) — absente = sans borne. */
  to?: number;
  /** sous-chaîne de chemin (insensible à la casse) — absente = toutes. */
  pathQuery?: string;
  /** plafond de retours (les plus récents d'abord) — défaut 200. */
  limit?: number;
}

export class DriftEventJournal {
  constructor(
    private readonly dir: string,
    private readonly logger?: Pick<Console, 'warn'>,
  ) {}

  private file(endpointId: string): string {
    return path.join(this.dir, `events-${endpointId}.jsonl`);
  }

  /** Lecture tolérante d'un fichier (lignes corrompues ignorées). Ne lève jamais. */
  private readEvents(endpointId: string): DriftEvent[] {
    try {
      const f = this.file(endpointId);
      if (!existsSync(f)) return [];
      return readFileSync(f, 'utf8')
        .split('\n')
        .filter((l) => l.trim() !== '')
        .flatMap((l) => {
          try {
            const e = JSON.parse(l) as DriftEvent;
            if (typeof e.t !== 'number' || typeof e.path !== 'string' || typeof e.type !== 'string') return [];
            return [e];
          } catch {
            return []; // ligne corrompue (coupure d'écriture) — ignorée
          }
        });
    } catch (err) {
      this.logger?.warn(`drift-events : lecture ${endpointId} impossible — ${(err as Error).message}`);
      return [];
    }
  }

  /**
   * Ajoute un ou plusieurs événements (rétention bornée, écriture ATOMIQUE
   * tmp + rename, chmod 600). Ne lève jamais.
   */
  append(endpointId: string, events: DriftEvent[]): void {
    if (events.length === 0) return;
    try {
      const kept = [...this.readEvents(endpointId), ...events].slice(-DRIFT_EVENT_MAX);
      mkdirSync(this.dir, { recursive: true });
      const f = this.file(endpointId);
      const tmp = f + '.tmp';
      writeFileSync(tmp, kept.map((e) => JSON.stringify(e)).join('\n') + '\n', { mode: 0o600 });
      renameSync(tmp, f);
    } catch (err) {
      // Best-effort : le journal ne doit jamais casser le tick ni l'acceptation.
      this.logger?.warn(`drift-events : journalisation ${endpointId} impossible — ${(err as Error).message}`);
    }
  }

  /**
   * Événements d'un endpoint (ou de TOUS si `endpointId` absent), tri DESC
   * (plus récent d'abord), filtres + plafond. Ne lève jamais.
   */
  list(endpointId: string | undefined, q: DriftEventQuery = {}): DriftEvent[] {
    try {
      let all: DriftEvent[];
      if (endpointId != null && endpointId !== '') {
        all = this.readEvents(endpointId);
      } else {
        all = [];
        if (existsSync(this.dir)) {
          for (const f of readdirSync(this.dir)) {
            const m = /^events-(.+)\.jsonl$/.exec(f);
            if (m == null) continue;
            all.push(...this.readEvents(m[1]!));
          }
        }
      }
      const filtered = all.filter((e) => {
        if (q.type != null && e.type !== q.type) return false;
        if (q.from != null && e.t < q.from) return false;
        if (q.to != null && e.t > q.to) return false;
        if (q.pathQuery != null && q.pathQuery !== '' && !e.path.toLowerCase().includes(q.pathQuery.toLowerCase())) return false;
        return true;
      });
      filtered.sort((a, b) => b.t - a.t);
      const limit = q.limit != null && q.limit > 0 ? Math.min(q.limit, DRIFT_EVENT_MAX) : 200;
      return filtered.slice(0, limit);
    } catch (err) {
      this.logger?.warn(`drift-events : liste impossible — ${(err as Error).message}`);
      return [];
    }
  }
}