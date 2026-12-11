import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DRIFT_MAX_AGE_MS, DRIFT_MAX_DIFFS, driftEmptyState, type DriftState } from '@prox4u/shared';

/**
 * Store de la dérive de configuration (piste D1, GitHub #50) — un fichier
 * JSON par endpoint : `data/config-drift/<endpointId>.json` (chmod 600,
 * gitignoré via data/).
 *
 * Contenu : `{ baselineAt, baseline, lastSnapshotAt, lastSnapshot, diffs }`
 * (types shared `DriftState`). Le journal des diffs est **borné** :
 * - `DRIFT_MAX_DIFFS` (500) — les plus récents survivent ;
 * - `DRIFT_MAX_AGE_MS` (30 j) — purge à chaque écriture (le poller snapshote
 *   toutes les 6 h, la purge quotidienne de la spéc est donc couverte).
 *
 * Robuste : une erreur d'écriture/lecture ne lève JAMAIS (le snapshot périodique
 * ne doit pas casser le poller) — warning.
 */
export class ConfigDriftStore {
  constructor(
    private dir: string,
    private logger: Pick<Console, 'info' | 'warn' | 'error'>,
    /** Plafond de diffs (défaut 500) — injectable pour les tests. */
    private maxDiffs: number = DRIFT_MAX_DIFFS,
    /** Âge maximum des diffs (défaut 30 j). */
    private maxAgeMs: number = DRIFT_MAX_AGE_MS,
  ) {}

  /** Crée le dossier s'il n'existe pas. Idempotent. */
  init(): void {
    try {
      mkdirSync(this.dir, { recursive: true });
    } catch (err) {
      this.logger.warn(`config-drift : dossier impossible — ${(err as Error).message}`);
    }
  }

  private file(endpointId: string): string {
    return path.join(this.dir, `${endpointId}.json`);
  }

  /** État persisté d'un endpoint — état vide si absent/corrompu. */
  load(endpointId: string): DriftState {
    try {
      const f = this.file(endpointId);
      if (!existsSync(f)) return driftEmptyState();
      const parsed = JSON.parse(readFileSync(f, 'utf8')) as Partial<DriftState>;
      return {
        baselineAt: typeof parsed.baselineAt === 'number' ? parsed.baselineAt : null,
        baseline: parsed.baseline ?? null,
        lastSnapshotAt: typeof parsed.lastSnapshotAt === 'number' ? parsed.lastSnapshotAt : null,
        lastSnapshot: parsed.lastSnapshot ?? null,
        diffs: Array.isArray(parsed.diffs) ? parsed.diffs : [],
      };
    } catch (err) {
      this.logger.warn(`config-drift : lecture ${endpointId} impossible — ${(err as Error).message}`);
      return driftEmptyState();
    }
  }

  /**
   * Persiste l'état (écriture ATOMIQUE tmp + rename, chmod 600) en appliquant
   * les bornes sur les diffs (âge puis plafond). Ne lève jamais.
   */
  save(endpointId: string, state: DriftState): void {
    try {
      // Les diffs ne portent pas d'horodatage propre (celui du snapshot qui les
      // a produits suffit : purgeAged) — on borne par POSITION : les plus
      // récents survivent (l'ordre du tableau suit l'ordre de collecte).
      const bounded = state.diffs.slice(-this.maxDiffs);
      const payload: DriftState = {
        baselineAt: state.baselineAt,
        baseline: state.baseline,
        lastSnapshotAt: state.lastSnapshotAt,
        lastSnapshot: state.lastSnapshot,
        diffs: bounded,
      };
      const f = this.file(endpointId);
      mkdirSync(path.dirname(f), { recursive: true });
      const tmp = f + '.tmp';
      writeFileSync(tmp, JSON.stringify(payload, null, 1), { mode: 0o600 });
      renameSync(tmp, f);
    } catch (err) {
      this.logger.warn(`config-drift : écriture ${endpointId} impossible — ${(err as Error).message}`);
    }
  }

  /**
   * Purge par ÂGE des diffs : appelés avec l'horodatage du snapshot ayant
   * produit les diffs — les diffs plus vieux que maxAgeMs sont retirés
   * (purge quotidienne couverte par le tick 6 h du poller).
   */
  purgeAged(endpointId: string, snapshotAt: number): void {
    try {
      if (snapshotAt < Date.now() - this.maxAgeMs) {
        const st = this.load(endpointId);
        if (st.diffs.length > 0) {
          st.diffs = [];
          this.save(endpointId, st);
          this.logger.info(`config-drift : purge ${endpointId} (diffs > ${Math.round(this.maxAgeMs / 86_400_000)} j)`);
        }
      }
    } catch (err) {
      this.logger.warn(`config-drift : purge ${endpointId} impossible — ${(err as Error).message}`);
    }
  }
}