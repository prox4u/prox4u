import { mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { InvVm } from '@prox4u/shared';
import { invToFormat } from '@prox4u/shared';
import type { AppContext } from '../../core/poller.js';
import type { TaskHandlerContext } from '../../core/task-runner.js';
import { INV_EXPORT_FORMATS, INV_EXPORT_KEEP, type InventoryExportScheduleStore, type InvExportFormat } from '../../core/inventory-export-schedule.js';
import { listExportArtifacts } from '../../core/inventory-export-worker.js';
import { computeInventory } from './routes.js';

/**
 * 58c INV-F6 (plan 58) — tâche K3 `inventory.export` : collecte l'inventaire
 * consolidé (même `computeInventory` que la route, caches agent partagés),
 * sérialise via `invToFormat` (CSV/JSON/XLS — grille WYSIWYG identique aux
 * exports manuels) et écrit l'artefact dans `data/inventory-exports/`
 * (conservation {@link INV_EXPORT_KEEP}, purge des plus anciens). Validation
 * des params DANS le handler (le handler est le contrat) : format invalide →
 * repli sur la config ; tâche `failed` avec message explicite sinon.
 */

/** Noms à purger au-delà de `keep` (liste mtime DESC — les plus anciens en queue). */
export function pruneKeep(artifacts: Array<{ name: string }>, keep: number): string[] {
  return artifacts.slice(Math.max(keep, 0)).map((a) => a.name);
}

/** Horodatage de fichier : `20261228-2215` (même esprit que `datedFilename`). */
export function invExportStamp(nowMs: number): string {
  const d = new Date(nowMs);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

export function registerProxInventoryTasks(
  ctx: AppContext,
  store: InventoryExportScheduleStore,
  exportDir: string,
): void {
  const runner = ctx.tasksRunner;
  if (!runner) return;
  runner.register('inventory.export', async (tctx: TaskHandlerContext) => {
    const params = (tctx.task.params && typeof tctx.task.params === 'object' ? tctx.task.params : {}) as Record<string, unknown>;
    const fmt: InvExportFormat =
      typeof params.format === 'string' && (INV_EXPORT_FORMATS as readonly string[]).includes(params.format)
        ? (params.format as InvExportFormat)
        : store.get().format;
    const endpointNames: Record<string, string> = {};
    const vms: InvVm[] = [];
    const eps = ctx.endpoints;
    for (let i = 0; i < eps.length; i++) {
      const ep = eps[i];
      tctx.report({ current: i + 1, total: eps.length, label: ep.id });
      const inv = await computeInventory(ep);
      endpointNames[ep.id] = ep.name;
      vms.push(...inv.vms);
    }
    vms.sort((a, b) => a.vmid - b.vmid || a.host.localeCompare(b.host));
    const content = invToFormat(fmt, vms, { locale: 'fr', endpointNames, generatedAt: Date.now() });
    const name = `inventory-${invExportStamp(Date.now())}.${fmt}`;
    mkdirSync(exportDir, { recursive: true });
    const tmp = path.join(exportDir, `${name}.part`);
    writeFileSync(tmp, content, 'utf8');
    renameSync(tmp, path.join(exportDir, name));
    // Conservation bornée — best-effort (jamais bloquant).
    try {
      for (const old of pruneKeep(listExportArtifacts(exportDir), INV_EXPORT_KEEP)) {
        unlinkSync(path.join(exportDir, old));
      }
    } catch {
      // purge best-effort
    }
    return { file: name, size: Buffer.byteLength(content), rows: vms.length, format: fmt };
  });
}