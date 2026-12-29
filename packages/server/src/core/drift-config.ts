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
 * { "intervalHours": 6, "exclusions": ["vm.*.lock", "vm.*.description"] }
 * ```
 * Tout champ absent → défauts intégrés (`driftResolveIntervalMs` : 6 h,
 * plancher 15 min ; `exclusions` : aucune) — module dormant sans fichier,
 * comme les défauts d'overcommit.json.
 *
 * DRF-C/C2 (plan 33) : `exclusions` = motifs de chemins de dérive (`*` par
 * segment — cf. `driftPathExcluded` shared) ; les écarts exclus ne sont PAS
 * comptés ni alarmés (filtrés à l'écriture par driftTick ET en lecture par
 * `getEndpointDrift` — effet immédiat au hot-reload, sans attendre le tick).
 */
export interface DriftConfigFile {
  /** Intervalle entre deux snapshots en HEURES (défaut 6, min 0,25 = 15 min). */
  intervalHours?: number;
  /** DRF-C/C2 — motifs de chemins exclus du comptage/d'alarme (défaut []). */
  exclusions?: string[];
  /**
   * 61 DRF-F1 (plan 61) — catégories NON collectées (défaut [] = toutes
   * actives). Utile pour les sources gourmandes en appels (firewall par VM)
   * ou non désirées au labo ; hot-reload mtime comme le reste.
   */
  disabledCategories?: string[];
}

/** DRF-C/C2 — plafond du nombre de motifs d'exclusion (borne défensive). */
export const DRIFT_MAX_EXCLUSIONS = 200;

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

  /**
   * DRF-C/C2 — motifs d'exclusion EFFECTIFS (hot-reload mtime) : chaînes seules,
   * trimées, dédoublonnées, bornées à `DRIFT_MAX_EXCLUSIONS`. Champ absent /
   * non-tableau → [] (aucune exclusion — comportement pré-DRF-C).
   */
  getExclusions(): string[] {
    const raw = this.read().exclusions;
    if (!Array.isArray(raw)) return [];
    const out: string[] = [];
    for (const v of raw) {
      if (typeof v !== 'string') continue;
      const t = v.trim();
      if (t === '' || out.includes(t)) continue;
      out.push(t);
      if (out.length >= DRIFT_MAX_EXCLUSIONS) break;
    }
    return out;
  }

  /**
   * 61 DRF-F1 (plan 61) — catégories désactivées (chaînes seules, trimées,
   * dédoublonnées). Absent / non-tableau → [] (toutes actives).
   */
  getDisabledCategories(): string[] {
    const raw = this.read().disabledCategories;
    if (!Array.isArray(raw)) return [];
    const out: string[] = [];
    for (const v of raw) {
      if (typeof v !== 'string') continue;
      const t = v.trim();
      if (t === '' || out.includes(t)) continue;
      out.push(t);
    }
    return out;
  }
}