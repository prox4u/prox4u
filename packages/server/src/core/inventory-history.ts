import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { InvHistorySnapshot } from '@prox4u/shared';

/**
 * 58d INV-F5 (plan 58) — journal des snapshots journaliers d'inventaire :
 * `data/inventory-history.jsonl` (1 ligne JSON par jour, keep 30 jours).
 * Écrit par le worker K2 des exports programmés (même acteur) ; lecture par
 * GET /api/inventory-history. Lignes corrompues ignorées (best-effort).
 */
export const INVENTORY_HISTORY_KEEP_DAYS = 30;

/** Clé de jour LOCALE (`YYYY-MM-DD`) — un snapshot par jour civil. */
export function dayKey(atMs: number): string {
  const d = new Date(atMs);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Échéance PURE : un snapshot du jour courant absent → écrire. */
export function inventoryHistoryDue(nowMs: number, snapshots: InvHistorySnapshot[]): boolean {
  const today = dayKey(nowMs);
  return !snapshots.some((s) => dayKey(s.at) === today);
}

/** Purge PURE : conserve les `keepDays` jours civils les plus récents. */
export function pruneHistory(snapshots: InvHistorySnapshot[], keepDays: number): InvHistorySnapshot[] {
  const seen = new Set<string>();
  const kept: InvHistorySnapshot[] = [];
  const sorted = [...snapshots].sort((a, b) => b.at - a.at);
  for (const s of sorted) {
    const k = dayKey(s.at);
    if (seen.has(k)) continue; // doublon de jour → ignoré
    if (kept.length >= keepDays) break;
    seen.add(k);
    kept.push(s);
  }
  return kept;
}

export class InventoryHistoryStore {
  constructor(private filePath: string) {}

  /** Tous les snapshots (tri at DESC) — lignes corrompues ignorées. */
  read(): InvHistorySnapshot[] {
    if (!existsSync(this.filePath)) return [];
    let raw: string;
    try {
      raw = readFileSync(this.filePath, 'utf8');
    } catch {
      return [];
    }
    const out: InvHistorySnapshot[] = [];
    for (const line of raw.split('\n')) {
      const t = line.trim();
      if (!t) continue;
      try {
        const v = JSON.parse(t) as InvHistorySnapshot;
        if (v && typeof v.at === 'number' && Array.isArray(v.machines)) out.push(v);
      } catch {
        // ligne corrompue → ignorée
      }
    }
    out.sort((a, b) => b.at - a.at);
    return out;
  }

  /** Ajoute un snapshot + purge bornée (réécrit le fichier, atomique tmp → rename). */
  appendAndPrune(snap: InvHistorySnapshot): InvHistorySnapshot[] {
    const kept = pruneHistory([...this.read(), snap], INVENTORY_HISTORY_KEEP_DAYS);
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, kept.map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf8');
    renameSync(tmp, this.filePath);
    return kept;
  }
}