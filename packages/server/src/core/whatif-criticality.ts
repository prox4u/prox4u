import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { mergeWhatIfCriticality, type WhatIfCriticalityConfig } from '@prox4u/shared';

/**
 * Config de criticité What-if / SPOF (E5, GitHub #52) :
 * `data/whatif-criticality.json` (chmod 600, gitignoré via data/), hot-reload —
 * le fichier est relu à CHAQUE requête (mtime) comme chargeback.json / audit.json.
 *
 * Shape :
 * ```json
 * {
 *   "tagWeights": { "critical": 3, "important": 2 },  // poids par tag PVE
 *   "vms": { "105": 5 }                               // surcharges admin par VMID
 * }
 * ```
 * Tout champ absent → défauts intégrés (`WHATIF_DEFAULT_CRITICALITY`) — module
 * dormant sans fichier, comme les défauts d'overcommit.json.
 */
export interface WhatIfCriticalityFile {
  tagWeights?: Record<string, number>;
  vms?: Record<string, number>;
}

export class WhatIfCriticalityStore {
  private cache: { mtimeMs: number; data: WhatIfCriticalityFile } | null = null;

  constructor(
    private file: string,
    private logger: Pick<Console, 'info' | 'warn' | 'error'>,
  ) {}

  private read(): WhatIfCriticalityFile {
    try {
      if (!existsSync(this.file)) return {};
      const { mtimeMs } = statSync(this.file);
      if (this.cache && this.cache.mtimeMs === mtimeMs) return this.cache.data;
      const data = JSON.parse(readFileSync(this.file, 'utf8')) as WhatIfCriticalityFile;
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

  /** Écriture ATOMIQUE (tmp + rename, chmod 600). Ne lève jamais. */
  save(data: WhatIfCriticalityFile): boolean {
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = this.file + '.tmp';
      writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
      renameSync(tmp, this.file);
      this.cache = null; // force la relecture
      return true;
    } catch (err) {
      this.logger.warn(`whatif-criticality : écriture impossible — ${(err as Error).message}`);
      return false;
    }
  }
}