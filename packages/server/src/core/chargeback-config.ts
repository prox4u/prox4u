import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DEFAULT_CHARGEBACK_RATES, type ChargebackRates } from '@prox4u/shared';

/**
 * Config des taux chargeback/énergie (lot 3 « pistes PegaProx », GitHub #51) :
 * `data/chargeback.json` (chmod 600, gitignoré via data/), hot-reload — le
 * fichier est relu à CHAQUE requête (mtime) comme overcommit.json / audit.json.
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

  constructor(
    private file: string,
    private logger: Pick<Console, 'info' | 'warn' | 'error'>,
  ) {}

  private read(): ChargebackFile {
    try {
      if (!existsSync(this.file)) return {};
      const { mtimeMs } = statSync(this.file);
      if (this.cache && this.cache.mtimeMs === mtimeMs) return this.cache.data;
      const data = JSON.parse(readFileSync(this.file, 'utf8')) as ChargebackFile;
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

  /** Écriture ATOMIQUE (tmp + rename, chmod 600). Ne lève jamais. */
  save(data: ChargebackFile): boolean {
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = this.file + '.tmp';
      writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
      renameSync(tmp, this.file);
      this.cache = null; // force la relecture
      return true;
    } catch (err) {
      this.logger.warn(`chargeback : écriture impossible — ${(err as Error).message}`);
      return false;
    }
  }
}