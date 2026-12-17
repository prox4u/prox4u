import path from 'node:path';
import { DEFAULT_CHARGEBACK_RATES, type ChargebackRates } from '@prox4u/shared';
import { JsonDocStore } from './doc-store.js';

/**
 * Config des taux chargeback/énergie (lot 3 « pistes PegaProx », GitHub #51) :
 * `data/chargeback.json` (chmod 600, gitignoré via data/), hot-reload — le
 * fichier est relu à CHAQUE requête (mtime) comme overcommit.json / audit.json.
 *
 * **Pilote K1 (S1.4)** : l'E/S fichier passe par `JsonDocStore` (store de
 * documents — plus de `fs` direct ici). Le cache mtime est conservé (hot-reload
 * sans re-parse à chaque appel ; `statMtime` est un détail d'implémentation,
 * hors interface K1). API publique inchangée.
 *
 * Shape :
 * ```json
 * {
 *   "default": { "cpuCoreHourEur": 0.005, ... },       // taux par défaut
 *   "endpoints": { "proxmox": { "cpuCoreHourEur": 0.007 } }, // override partiel
 *   "nodes": { "proxmox/pve1": { "idleW": 100 } }      // override énergie partiel
 * }
 * ```
 * Tout champ absent → valeur de `DEFAULT_CHARGEBACK_RATES` (module dormant
 * sans fichier, comme les défauts intégrés d'overcommit.json).
 */
export interface ChargebackFile {
  default?: Partial<ChargebackRates>;
  endpoints?: Record<string, Partial<ChargebackRates>>;
  nodes?: Record<string, Partial<ChargebackRates>>;
}

export class ChargebackConfigStore {
  private cache: { mtimeMs: number; data: ChargebackFile } | null = null;
  private readonly docs: JsonDocStore;
  private readonly key: string;

  constructor(
    file: string,
    private logger: Pick<Console, 'info' | 'warn' | 'error'>,
  ) {
    this.docs = new JsonDocStore(path.dirname(file), logger);
    this.key = path.basename(file, '.json');
  }

  private read(): ChargebackFile {
    try {
      const mtimeMs = this.docs.statMtime(this.key);
      if (mtimeMs == null) return {}; // fichier absent → défauts intégrés
      if (this.cache && this.cache.mtimeMs === mtimeMs) return this.cache.data;
      const data = this.docs.getDoc<ChargebackFile>(this.key);
      // JSON illisible → dernière bonne valeur connue, sinon défauts (le warn
      // est journalisé par le doc-store).
      if (data == null) return this.cache?.data ?? {};
      this.cache = { mtimeMs, data };
      return data;
    } catch (err) {
      this.logger.warn(`chargeback : lecture impossible — ${(err as Error).message}`);
      return this.cache?.data ?? {};
    }
  }

  /** Taux EFFECTIFS d'un endpoint (default ⊕ override endpoint). */
  ratesFor(endpointId: string): ChargebackRates {
    const f = this.read();
    return { ...DEFAULT_CHARGEBACK_RATES, ...f.default, ...f.endpoints?.[endpointId] };
  }

  /** Taux EFFECTIFS d'un nœud (`endpointId/node`, surcouche énergie). */
  ratesForNode(endpointId: string, node: string): ChargebackRates {
    const f = this.read();
    return { ...this.ratesFor(endpointId), ...f.nodes?.[`${endpointId}/${node}`] };
  }

  /** Fichier brut (GET admin — l'UI édite la shape complète). */
  getFile(): ChargebackFile {
    return JSON.parse(JSON.stringify(this.read())) as ChargebackFile;
  }

  /** Écriture ATOMIQUE (tmp + rename, chmod 600 — via le doc-store K1). Ne lève jamais. */
  save(data: ChargebackFile): boolean {
    try {
      this.docs.putDoc(this.key, data);
      this.cache = null; // force la relecture
      return true;
    } catch (err) {
      this.logger.warn(`chargeback : écriture impossible — ${(err as Error).message}`);
      return false;
    }
  }
}
