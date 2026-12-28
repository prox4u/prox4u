import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import type { InvHistorySnapshot } from '@prox4u/shared';
import type { AppContext } from './poller.js';
import type { InventoryExportScheduleStore } from './inventory-export-schedule.js';
import { inventoryHistoryDue, type InventoryHistoryStore } from './inventory-history.js';

/**
 * 58c INV-F6 (plan 58) — worker K2 des exports d'inventaire programmés : tick
 * 60 s (acteur dédié, même pattern que {@link InfluxAutoBackup}), échéance =
 * aucun artefact ou âge du plus récent ≥ intervalle ; soumission K3 `inventory.
 * export` (une tâche à la fois — verrou K3, TaskBusyError reporté au tick
 * suivant). Jamais bloquant : les erreurs sont journalisées.
 */
export const INVENTORY_EXPORT_ACTOR = 'inventory-export';
export const INVENTORY_EXPORT_TICK_MS = 60_000;

/**
 * Échéance PURE (testée sans HTTP) : jamais d'artefact → immédiate (rattrapage) ;
 * sinon âge du plus récent ≥ intervalle.
 */
export function inventoryExportDue(nowMs: number, newestArtifactMs: number | null, intervalMs: number): boolean {
  if (newestArtifactMs == null) return true;
  return nowMs - newestArtifactMs >= intervalMs;
}

/** Artefacts du répertoire (mtime desc) — best-effort ([] si absent). */
export function listExportArtifacts(dir: string): Array<{ name: string; size: number; mtimeMs: number }> {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: Array<{ name: string; size: number; mtimeMs: number }> = [];
  for (const name of names) {
    if (!/^inventory-[\w.-]+$/.test(name)) continue;
    try {
      const st = statSync(path.join(dir, name));
      out.push({ name, size: st.size, mtimeMs: st.mtimeMs });
    } catch {
      // fichier disparu entre readdir et stat → ignoré
    }
  }
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out;
}

export class InventoryExportWorker {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private ctx: AppContext,
    private store: InventoryExportScheduleStore,
    private exportDir: string,
    /** 58d INV-F6→F5 — snapshot journalier d'inventaire (même worker/acteur). */
    private history?: InventoryHistoryStore,
    private collectHistory?: () => Promise<InvHistorySnapshot>,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.runTick(), INVENTORY_EXPORT_TICK_MS);
    // N'empêche pas le processus de se terminer (tests, shutdown).
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Un tick — PUBLIC pour les tests. Ne lève jamais. */
  runTick(): void {
    this.tryScheduledExport();
    // 58d INV-F5 (plan 58) — snapshot journalier d'inventaire (indépendant de
    // l'échéance d'export) : un par jour civil, purge 30 jours. Best-effort.
    void this.writeHistorySnapshot();
  }

  /** Échéance d'export programmé — ne lève jamais. */
  private tryScheduledExport(): void {
    try {
      const cfg = this.store.get();
      if (!cfg.enabled || cfg.intervalHours < 1) return;
      const runner = this.ctx.tasksRunner;
      if (!runner?.isStarted()) return; // K2 — runner pas encore démarré
      const artifacts = listExportArtifacts(this.exportDir);
      const intervalMs = cfg.intervalHours * 3_600_000;
      if (!inventoryExportDue(Date.now(), artifacts[0]?.mtimeMs ?? null, intervalMs)) return;
      runner.submit('inventory.export', { auto: true }, INVENTORY_EXPORT_ACTOR);
      this.ctx.logger.info('exports programmés inventaire : tâche soumise (tick)');
    } catch (err) {
      this.ctx.logger.warn(`exports programmés inventaire : tick en échec — ${(err as Error).message}`);
    }
  }

  /** Snapshot du jour si absent — ne lève jamais. */
  async writeHistorySnapshot(): Promise<void> {
    if (!this.history || !this.collectHistory) return;
    try {
      const snaps = this.history.read();
      if (!inventoryHistoryDue(Date.now(), snaps)) return;
      const snap = await this.collectHistory();
      this.history.appendAndPrune(snap);
      this.ctx.logger.info(`historique inventaire : snapshot écrit (${snap.machines.length} machines)`);
    } catch (err) {
      this.ctx.logger.warn(`historique inventaire : snapshot en échec — ${(err as Error).message}`);
    }
  }
}