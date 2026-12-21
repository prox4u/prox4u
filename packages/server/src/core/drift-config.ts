import path from 'node:path';
import { driftResolveIntervalMs } from '@prox4u/shared';
import { JsonDocStore } from './doc-store.js';

/**
 * Config de la dérive de configuration (D8-lite, plan 29) :
 * `data/drift.json` (chmod 600, gitignoré via data/), hot-reload — le fichier
 * est relu à CHAQUE tick (mtime), comme whatif-criticality.json / audit.json.
 *
 * Shape :
 * ```json
 * { "intervalHours": 6 }
 * ```
 * Tout champ absent → défauts intégrés (`driftResolveIntervalMs` : 6 h,
 * plancher 15 min) — module dormant sans fichier, comme les défauts
 * d'overcommit.json.
 */
export interface DriftConfigFile {
  /** Intervalle entre deux snapshots en HEURES (défaut 6, min 0,25 = 15 min). */
  intervalHours?: number;
}

export class DriftConfigStore {
  private cache: { mtimeMs: number; data: DriftConfigFile } | null = null;
  private readonly docs: JsonDocStore;
  private readonly key: string;

  constructor(
    file: string,
    private logger: Pick<Console, 'info' | 'warn' | 'error'>,
  ) {
    this.docs = new JsonDocStore(path.dirname(file), logger);
    this.key = path.basename(file, '.json');
  }

  private read(): DriftConfigFile {
    try {
      const mtimeMs = this.docs.statMtime(this.key);
      if (mtimeMs == null) return {}; // fichier absent → défauts intégrés
      if (this.cache && this.cache.mtimeMs === mtimeMs) return this.cache.data;
      const data = this.docs.getDoc<DriftConfigFile>(this.key);
      // JSON illisible → dernière bonne valeur connue, sinon défauts (le warn
      // est journalisé par le doc-store).
      if (data == null) return this.cache?.data ?? {};
      this.cache = { mtimeMs, data };
      return data;
    } catch (err) {
      this.logger.warn(`drift-config : lecture impossible — ${(err as Error).message}`);
      return this.cache?.data ?? {};
    }
  }

  /**
   * Intervalle EFFECTIF entre deux snapshots (ms) — fusion défauts intégrés
   * (`driftResolveIntervalMs` : absent/invalide → 6 h, plancher 15 min).
   */
  getIntervalMs(): number {
    return driftResolveIntervalMs(this.read().intervalHours);
  }
}