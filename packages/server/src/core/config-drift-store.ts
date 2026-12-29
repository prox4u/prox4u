import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  DRIFT_MAX_AGE_MS,
  DRIFT_MAX_DIFFS,
  DRIFT_MAX_SNAPSHOTS,
  driftEmptyState,
  type DriftSnapshot,
  type DriftState,
} from '@prox4u/shared';

/**
 * Store de la dérive de configuration (piste D1, GitHub #50) — un fichier
 * JSON par endpoint : `data/config-drift/<endpointId>.json` (chmod 600,
 * gitignoré via data/).
 *
 * Contenu : `{ baselineAt, baseline, lastSnapshotAt, lastSnapshot, diffs,
 * diffTotal }` (types shared `DriftState`). Le journal des diffs est **borné** :
 * - `DRIFT_MAX_DIFFS` (500) — les plus récents survivent ; le total PRÉ-
 *   troncature est persisté (`diffTotal`, D6-lite plan 29) ;
 * - `DRIFT_MAX_AGE_MS` (30 j) — `purgeAged` filtre par âge RÉEL de chaque
 *   diff (`lastSeenAt`, repli `lastSnapshotAt` pour les legacy) — le poller
 *   snapshote toutes les 6 h, la purge quotidienne de la spéc est couverte.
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
        // D6-lite (plan 29) — add-only : fichier legacy sans diffTotal → absent.
        ...(typeof parsed.diffTotal === 'number' ? { diffTotal: parsed.diffTotal } : {}),
        // Plan 71 (DRF-V2/E1) — add-only : historique borné (legacy absent →
        // l'historique se remplit au premier snapshot ; dégradation gracieuse).
        ...(Array.isArray(parsed.snapshots)
          ? { snapshots: parsed.snapshots.filter(isPlainSnapshot).slice(-DRIFT_MAX_SNAPSHOTS) }
          : {}),
      };
    } catch (err) {
      this.logger.warn(`config-drift : lecture ${endpointId} impossible — ${(err as Error).message}`);
      return driftEmptyState();
    }
  }

  /**
   * Persiste l'état (écriture ATOMIQUE tmp + rename, chmod 600) en appliquant
   * les bornes sur les diffs (plafond par position ; l'âge est purgé par
   * `purgeAged`). Ne lève jamais.
   *
   * D6-lite (plan 29) : le total PRÉ-plafond est persisté dans `diffTotal`
   * (l'affichage « N affichés sur M » sait que le journal est tronqué) ;
   * `diffs` ne porte que les plus récents (l'ordre du tableau suit l'ordre de
   * collecte, chacun horodaté `firstSeenAt`/`lastSeenAt` par `driftMergeDiffs`).
   */
  save(endpointId: string, state: DriftState): void {
    try {
      const bounded = state.diffs.slice(-this.maxDiffs);
      const payload: DriftState = {
        baselineAt: state.baselineAt,
        baseline: state.baseline,
        lastSnapshotAt: state.lastSnapshotAt,
        lastSnapshot: state.lastSnapshot,
        diffs: bounded,
        diffTotal: state.diffs.length,
        // Plan 71 (DRF-V2/E1) — historique borné N=30 (le plus récent en DERNIER).
        // Absent de l'état entrant (legacy) → clé absente du fichier (add-only).
        ...(state.snapshots != null
          ? { snapshots: state.snapshots.filter(isPlainSnapshot).slice(-DRIFT_MAX_SNAPSHOTS) }
          : {}),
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
   * Purge par ÂGE RÉEL des diffs (D6-lite — plan 29) : l'ancienne version
   * comparait l'horodatage du snapshot (`snapshotAt < now - maxAge`) — jamais
   * vrai quand l'appelant passe l'heure courante (purge MORTE). Chaque diff
   * est désormais filtré sur son âge : `lastSeenAt` (fusion `driftMergeDiffs`)
   * si présent, sinon `lastSnapshotAt` (diffs legacy pré-5b) ; absent des deux
   * → conservé (âge inconnu). `now` = heure courante (le poller passe l'heure
   * du tick). Les diffs purgés sont ceux qui N'ONT PAS été reconfirmés par
   * un snapshot depuis plus de maxAgeMs (endpoint down prolongé).
   */
  purgeAged(endpointId: string, now: number): void {
    try {
      const st = this.load(endpointId);
      if (st.diffs.length === 0) return;
      const kept = st.diffs.filter((d) => {
        const seen = d.lastSeenAt ?? st.lastSnapshotAt;
        return seen == null || now - seen <= this.maxAgeMs;
      });
      if (kept.length !== st.diffs.length) {
        st.diffs = kept;
        this.save(endpointId, st);
        this.logger.info(
          `config-drift : purge ${endpointId} (${kept.length} diff(s) conservé(s), ${st.diffs.length - kept.length} figé(s) > ${Math.round(this.maxAgeMs / 86_400_000)} j retiré(s))`,
        );
      }
    } catch (err) {
      this.logger.warn(`config-drift : purge ${endpointId} impossible — ${(err as Error).message}`);
    }
  }

  // --- DRF-D3 (plan 52 — spec 11 §D-3) : modèles de cohérence inter-clusters

  /**
   * Chemin d'un modèle — `data/config-drift/templates/<nom>.json`. NOM BORNÉ
   * `[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}` (pas de traversée de chemin, pas d'espace)
   * — `null` si invalide (défense en profondeur ; la route valide aussi).
   */
  private templateFile(name: string): string | null {
    if (!DRIFT_TEMPLATE_NAME_RE.test(name)) return null;
    return path.join(this.dir, 'templates', `${name}.json`);
  }

  private readTemplateFile(f: string): DriftTemplate | null {
    try {
      const parsed = JSON.parse(readFileSync(f, 'utf8')) as Partial<DriftTemplate>;
      if (typeof parsed.name !== 'string' || typeof parsed.createdAt !== 'number' || parsed.snapshot == null) return null;
      if (!isPlainSnapshot(parsed.snapshot)) return null;
      return {
        name: parsed.name,
        endpointId: typeof parsed.endpointId === 'string' ? parsed.endpointId : '',
        createdAt: parsed.createdAt,
        snapshot: parsed.snapshot,
      };
    } catch {
      return null; // fichier corrompu — ignoré (jamais bloquant)
    }
  }

  /** Liste des modèles — MÉTADONNÉES seules (le snapshot ne sort pas de l'API). */
  listTemplates(): DriftTemplateMeta[] {
    try {
      const dir = path.join(this.dir, 'templates');
      if (!existsSync(dir)) return [];
      const out: DriftTemplateMeta[] = [];
      for (const f of readdirSync(dir)) {
        if (!f.endsWith('.json')) continue;
        const tpl = this.readTemplateFile(path.join(dir, f));
        if (tpl == null) continue;
        out.push({ name: tpl.name, endpointId: tpl.endpointId, createdAt: tpl.createdAt, collectedAt: tpl.snapshot.collectedAt });
      }
      out.sort((a, b) => b.createdAt - a.createdAt); // plus récent d'abord
      return out;
    } catch (err) {
      this.logger.warn(`config-drift : liste des modèles impossible — ${(err as Error).message}`);
      return [];
    }
  }

  /** Charge un modèle — `null` si inconnu/invalide/corrompu. */
  loadTemplate(name: string): DriftTemplate | null {
    const f = this.templateFile(name);
    if (f == null || !existsSync(f)) return null;
    return this.readTemplateFile(f);
  }

  /**
   * Crée/écrase un modèle (écriture ATOMIQUE tmp + rename, chmod 600 — même
   * pattern que `save`). Ne lève jamais. `false` = nom invalide ou écriture
   * impossible.
   */
  saveTemplate(t: DriftTemplate): boolean {
    const f = this.templateFile(t.name);
    if (f == null) return false;
    try {
      mkdirSync(path.dirname(f), { recursive: true });
      const tmp = f + '.tmp';
      writeFileSync(tmp, JSON.stringify(t, null, 1), { mode: 0o600 });
      renameSync(tmp, f);
      return true;
    } catch (err) {
      this.logger.warn(`config-drift : écriture modèle ${t.name} impossible — ${(err as Error).message}`);
      return false;
    }
  }

  /** Supprime un modèle — `true` si supprimé. Ne lève jamais. */
  deleteTemplate(name: string): boolean {
    const f = this.templateFile(name);
    if (f == null) return false;
    try {
      if (!existsSync(f)) return false;
      unlinkSync(f);
      return true;
    } catch (err) {
      this.logger.warn(`config-drift : suppression modèle ${name} impossible — ${(err as Error).message}`);
      return false;
    }
  }
}

/**
 * DRF-D3 (plan 52) — nom de modèle de cohérence borné : commence par une
 * LETTRE ou un CHIFFRE, puis `[a-zA-Z0-9._-]`, 1 à 64 caractères (pas de
 * traversée de chemin — pas de `/`). Partagé route + store (défense en
 * profondeur).
 */
export const DRIFT_TEMPLATE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

/** Modèle de cohérence COMPLET (avec snapshot — usage interne serveur). */
export interface DriftTemplate {
  name: string;
  /** Endpoint d'origine (information — le modèle survit à la suppression de l'endpoint). */
  endpointId: string;
  createdAt: number;
  /** Snapshot normalisé de l'endpoint au moment de la création. */
  snapshot: DriftSnapshot;
}

/** Métadonnées d'un modèle (liste — le snapshot ne sort PAS de l'API). */
export type DriftTemplateMeta = Omit<DriftTemplate, 'snapshot'> & { collectedAt: number };

/** Garde de forme d'un snapshot lu sur disque (défense contre les corruptions). */
function isPlainSnapshot(v: unknown): v is DriftSnapshot {
  return typeof v === 'object' && v !== null && typeof (v as DriftSnapshot).collectedAt === 'number' && typeof (v as DriftSnapshot).categories === 'object';
}