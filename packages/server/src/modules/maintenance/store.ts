import { randomUUID } from 'node:crypto';
import type { MaintenanceWindow } from '@prox4u/shared';
import { parseMaintenanceWindow } from '@prox4u/shared';
import { JsonDocStore } from '../../core/doc-store.js';

/**
 * Store des fenêtres de maintenance — socle **S7** (règle **K1** : `JsonDocStore`,
 * écriture atomique chmod 600 — JAMAIS de `fs` direct ici). Document unique
 * `maintenance-windows` = `{ windows: [...] }` (pattern audit-acks).
 *
 * Rétention bornée (discipline timeline) : les fenêtres terminées depuis plus
 * de 30 jours sont purgées à la LISTE (sans réécriture si rien à purger).
 * Lecture défensive : document absent/corrompu → liste vide (warn), jamais de
 * throw — le store alimente des routes, pas la collecte.
 */

const DOC_KEY = 'maintenance-windows';
const RETENTION_MS = 30 * 24 * 3_600_000;

type Logger = Pick<Console, 'info' | 'warn' | 'error'>;

/** Champs saisis par l'admin (id/auteur/effects : serveur). */
export interface MaintenanceInput {
  scope: MaintenanceWindow['scope'];
  endpointId: string;
  node?: string;
  vmid?: number;
  tag?: string;
  ruleId?: string;
  start: number;
  end: number;
  motif: string;
  ticket?: string;
}

interface MaintenanceDoc {
  windows: MaintenanceWindow[];
}

export class MaintenanceWindowStore {
  private readonly docs: JsonDocStore;

  constructor(dir: string, private readonly logger: Logger) {
    this.docs = new JsonDocStore(dir, logger);
  }

  private read(): MaintenanceDoc {
    const doc = this.docs.getDoc<MaintenanceDoc>(DOC_KEY);
    if (doc == null || !Array.isArray(doc.windows)) {
      if (doc != null) this.logger.warn('maintenance : document illisible — liste vidée');
      return { windows: [] };
    }
    return doc;
  }

  /** Toutes les fenêtres — purge (bornée 30 j) appliquée silencieusement. */
  list(): MaintenanceWindow[] {
    const doc = this.read();
    const cutoff = Date.now() - RETENTION_MS;
    const kept = doc.windows.filter((w) => w.end >= cutoff);
    if (kept.length !== doc.windows.length) {
      this.docs.putDoc(DOC_KEY, { windows: kept });
      this.logger.info(`maintenance : ${doc.windows.length - kept.length} fenêtre(s) expirée(s) purgée(s)`);
    }
    return kept;
  }

  get(id: string): MaintenanceWindow | null {
    return this.read().windows.find((w) => w.id === id) ?? null;
  }

  /**
   * Création — id généré serveur, validation STRICTE via
   * `parseMaintenanceWindow` (shared, source unique). `null` si le body est
   * malformé (l'appelant renvoie 400).
   */
  create(input: MaintenanceInput, author: string): MaintenanceWindow | null {
    const w = parseMaintenanceWindow({ ...input, id: randomUUID(), author });
    if (w == null) return null;
    const doc = this.read();
    doc.windows.push(w);
    this.docs.putDoc(DOC_KEY, doc);
    return w;
  }

  /** Édition (patch) — `author`/`id`/`effects` conservés ; revalidation complète. */
  update(id: string, patch: Partial<MaintenanceInput>): MaintenanceWindow | null {
    const doc = this.read();
    const i = doc.windows.findIndex((w) => w.id === id);
    if (i < 0) return null;
    const cur = doc.windows[i];
    const merged = parseMaintenanceWindow({
      id,
      author: cur.author,
      scope: patch.scope ?? cur.scope,
      endpointId: patch.endpointId ?? cur.endpointId,
      node: patch.node !== undefined ? patch.node : cur.node,
      vmid: patch.vmid !== undefined ? patch.vmid : cur.vmid,
      tag: patch.tag !== undefined ? patch.tag : cur.tag,
      ruleId: patch.ruleId !== undefined ? patch.ruleId : cur.ruleId,
      start: patch.start ?? cur.start,
      end: patch.end ?? cur.end,
      motif: patch.motif ?? cur.motif,
      ticket: patch.ticket !== undefined ? patch.ticket : cur.ticket,
    });
    if (merged == null) return null;
    doc.windows[i] = merged;
    this.docs.putDoc(DOC_KEY, doc);
    return merged;
  }

  remove(id: string): boolean {
    const doc = this.read();
    const kept = doc.windows.filter((w) => w.id !== id);
    if (kept.length === doc.windows.length) return false;
    this.docs.putDoc(DOC_KEY, { windows: kept });
    return true;
  }
}