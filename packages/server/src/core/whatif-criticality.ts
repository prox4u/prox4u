import path from 'node:path';
import { mergeWhatIfCriticality, type WhatIfCriticalityConfig, type WhatIfOutcomeKind } from '@prox4u/shared';
import { JsonDocStore } from './doc-store.js';

/**
 * Config de criticité What-if / SPOF (E5, GitHub #52) :
 * `data/whatif-criticality.json` (chmod 600, gitignoré via data/), hot-reload —
 * le fichier est relu à CHAQUE requête (mtime) comme chargeback.json / audit.json.
 *
 * **Pilote K1 (S1.4)** : l'E/S fichier passe par `JsonDocStore` (store de
 * documents — plus de `fs` direct ici). Cache mtime conservé. API publique
 * inchangée.
 *
 * Shape :
 * ```json
 * {
 *   "tagWeights": { "critical": 3, "important": 2 },  // poids par tag PVE (globaux)
 *   "clusterTagWeights": { "e1": { "critical": 5 } }, // W8.1 — surcharge PAR cluster
 *   "poolWeights": { "prod": 4 },                     // W8.1 — poids par pool PVE
 *   "vms": { "e1/105": 5 },                            // surcharges admin (W8.1 :
 *                                                     // clé endpoint/vmid, ou joker astérisque
 *                                                     // + /vmid = toutes clusters ; legacy
 *                                                     // "105" nu = toutes clusters)
 *   "outcomeWeights": { "down": 1, "moved": 0.05 }   // gravité par outcome (W1, plan 29)
 * }
 * ```
 * Tout champ absent → défauts intégrés (`WHATIF_DEFAULT_CRITICALITY`) — module
 * dormant sans fichier, comme les défauts d'overcommit.json.
 */
export interface WhatIfCriticalityFile {
  tagWeights?: Record<string, number>;
  /** W8.1 (plan 10) — surcharge de `tagWeights` par cluster (clé = endpointId). */
  clusterTagWeights?: Record<string, Record<string, number>>;
  /** W8.1 (plan 10) — poids par pool PVE (clé = nom du pool). */
  poolWeights?: Record<string, number>;
  vms?: Record<string, number>;
  /** W1 (plan 29) — gravité par outcome pour le score SPOF (fusion partielle avec les défauts). */
  outcomeWeights?: Partial<Record<WhatIfOutcomeKind, number>>;
}

export class WhatIfCriticalityStore {
  private cache: { mtimeMs: number; data: WhatIfCriticalityFile } | null = null;
  private readonly docs: JsonDocStore;
  private readonly key: string;

  constructor(
    file: string,
    private logger: Pick<Console, 'info' | 'warn' | 'error'>,
  ) {
    this.docs = new JsonDocStore(path.dirname(file), logger);
    this.key = path.basename(file, '.json');
  }

  private read(): WhatIfCriticalityFile {
    try {
      const mtimeMs = this.docs.statMtime(this.key);
      if (mtimeMs == null) return {}; // fichier absent → défauts intégrés
      if (this.cache && this.cache.mtimeMs === mtimeMs) return this.cache.data;
      const data = this.docs.getDoc<WhatIfCriticalityFile>(this.key);
      // JSON illisible → dernière bonne valeur connue, sinon défauts (le warn
      // est journalisé par le doc-store).
      if (data == null) return this.cache?.data ?? {};
      this.cache = { mtimeMs, data };
      return data;
    } catch (err) {
      this.logger.warn(`whatif-criticality : lecture impossible — ${(err as Error).message}`);
      return this.cache?.data ?? {};
    }
  }

  /** Config EFFECTIVE (fusion défauts intégrés ⊕ fichier). */
  getConfig(): WhatIfCriticalityConfig {
    return mergeWhatIfCriticality(this.read());
  }

  /** Fichier brut (GET admin — l'UI édite la shape complète). */
  getFile(): WhatIfCriticalityFile {
    return JSON.parse(JSON.stringify(this.read())) as WhatIfCriticalityFile;
  }

  /** Écriture ATOMIQUE (tmp + rename, chmod 600 — via le doc-store K1). Ne lève jamais. */
  save(data: WhatIfCriticalityFile): boolean {
    try {
      this.docs.putDoc(this.key, data);
      this.cache = null; // force la relecture
      return true;
    } catch (err) {
      this.logger.warn(`whatif-criticality : écriture impossible — ${(err as Error).message}`);
      return false;
    }
  }
}
