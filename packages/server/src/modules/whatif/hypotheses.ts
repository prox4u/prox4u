import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { WhatIfHypothesis, WhatIfHypothesisPatch } from '@prox4u/shared';

/**
 * 61 WIF-F1 (plan 61) — store des HYPOTHÈSES what-if nommées
 * (`data/whatif-hypotheses.json`) : partagées entre utilisateurs (création
 * authentifiée), suppression admin. Écriture atomique tmp → rename ; JSON
 * corrompu = liste vide (best-effort, jamais bloquant).
 */
export class WhatIfHypothesisStore {
  private list: WhatIfHypothesis[] = [];

  constructor(private filePath: string) {}

  init(): void {
    if (!existsSync(this.filePath)) return;
    try {
      const raw = readFileSync(this.filePath, 'utf8');
      const data = JSON.parse(raw) as unknown;
      if (Array.isArray(data)) {
        this.list = data.filter(
          (h): h is WhatIfHypothesis =>
            typeof h === 'object' && h !== null && typeof (h as WhatIfHypothesis).id === 'string' && typeof (h as WhatIfHypothesis).name === 'string',
        );
      }
    } catch {
      this.list = [];
    }
  }

  all(): WhatIfHypothesis[] {
    return [...this.list];
  }

  get(id: string): WhatIfHypothesis | null {
    return this.list.find((h) => h.id === id) ?? null;
  }

  create(name: string, author: string, patch: WhatIfHypothesisPatch): WhatIfHypothesis {
    const h: WhatIfHypothesis = { id: randomUUID(), name, author, dateMs: Date.now(), patch };
    this.list.push(h);
    this.persist();
    return h;
  }

  remove(id: string): boolean {
    const before = this.list.length;
    this.list = this.list.filter((h) => h.id !== id);
    if (this.list.length === before) return false;
    this.persist();
    return true;
  }

  private persist(): void {
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.list, null, 2), 'utf8');
    renameSync(tmp, this.filePath);
  }
}

/** Validation STRICTE d'un patch hypothèse (objet libre sinon) — null = invalide. */
export function parseHypothesisPatch(v: unknown): WhatIfHypothesisPatch | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const vmids = (x: unknown): number[] | null => {
    if (x === undefined) return undefined as unknown as number[] | null;
    if (!Array.isArray(x)) return null;
    const out: number[] = [];
    for (const it of x) {
      if (typeof it !== 'number' || !Number.isInteger(it) || it <= 0) return null;
      out.push(it);
    }
    return out;
  };
  const patch: WhatIfHypothesisPatch = {};
  const addHa = vmids(o.addHaVmids);
  if (addHa === null) return null;
  if (addHa !== undefined) patch.addHaVmids = addHa;
  const removeHa = vmids(o.removeHaVmids);
  if (removeHa === null) return null;
  if (removeHa !== undefined) patch.removeHaVmids = removeHa;
  const rep = vmids(o.addReplicatedVmids);
  if (rep === null) return null;
  if (rep !== undefined) patch.addReplicatedVmids = rep;
  if (o.sharedStorages !== undefined) {
    if (!Array.isArray(o.sharedStorages) || o.sharedStorages.some((s) => typeof s !== 'string' || s === '')) return null;
    patch.sharedStorages = o.sharedStorages as string[];
  }
  return patch;
}