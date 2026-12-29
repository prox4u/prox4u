/**
 * INF-D (plan 53 — spec 07 §D/I5) — restauration maîtrisée InfluxDB : types
 * partagés + helpers PURS (aucune I/O — testable, réutilisés par le serveur
 * `core/influx-archiver.ts` + les routes et le dialogue web `influxdb_v2`).
 *
 * Options de restauration (corps de `POST /api/influxdb/actions/database/restore`,
 * étendu ADD-ONLY — D8 : sans nouveaux champs, comportement + réponses
 * IDENTIQUES à l'existant) :
 * - `target`   : `original` (append base d'origine — défaut, non-régression) |
 *                `new-db` (base NOUVELLE `targetDb`) | `replace` (destructif) ;
 * - `targetDb` : nom de la base cible (requis si `target=new-db`) ;
 * - `tables`   : sous-ensemble des tables du manifeste (absent = TOUTES) ;
 * - `from`/`to`: plage de dates `[from, to)` en epoch SECONDES (optionnelle) ;
 * - `dryRun`   : essai à blanc — lit le ZIP, compte, NE WRITE RIEN ;
 * - `force`    : requis pour `replace` hors essai à blanc (garde-fou INF-C).
 *
 * Sémantique des cibles (D1) :
 * - `original` : append dans la base d'origine du manifeste (comportement actuel) ;
 * - `new-db`   : crée + restaure vers `targetDb` ; si `targetDb` existe déjà →
 *                erreur (pas d'écrasement silencieux — l'admin choisit `replace`) ;
 * - `replace`  : sauvegarde de sécurité → drop des tables sélectionnées →
 *                restauration (destructif ; `force` exigé hors dry-run).
 *
 * Précision (D6) : la restauration écrit en SECONDES (`influxTsToUnix`,
 * inchangé) ; l'essai à blanc SIGNALE (`subSecondRows`) si le backup contient
 * des horodatages sous-seconde (préserver les ns = reporté V2).
 */

/** Cible de restauration (spec 07 §D.1). */
export type RestoreTarget = 'original' | 'new-db' | 'replace';

/** Liste ordonnée des cibles (sélecteur UI + validation). */
export const RESTORE_TARGETS: readonly RestoreTarget[] = ['original', 'new-db', 'replace'];

/**
 * Raisons pour lesquelles une ligne est IGNORÉE (non écrite) — D5. Une étiquette
 * vide N'EST PAS une raison : elle est OMISE (la ligne est écrite, compteur
 * informatif `emptyTagOmitted` — bug IOx « Expected tag value » mesuré live
 * 20.2, cf. `influx-archiver.ts`).
 */
export type RestoreIgnoredReason = 'no-timestamp' | 'no-fields' | 'out-of-range' | 'rejected';

/** Ordre stable des raisons d'ignorance (UI + sérialisation). */
export const RESTORE_IGNORED_REASONS: readonly RestoreIgnoredReason[] = ['no-timestamp', 'no-fields', 'out-of-range', 'rejected'];

/**
 * Rapport de restauration PAR table (réelle ou essai à blanc) — SUPERSET du
 * legacy `{ table, rows, written, skipped }` (D8 add-only : les champs legacy
 * sont conservés, les nouveaux ajoutés).
 */
export interface RestoreTableReport {
  table: string;
  /** Nb de lignes du manifeste (référence). */
  rows: number;
  /** Lignes RÉELLEMENT écrites (legacy) — 0 en essai à blanc. */
  written: number;
  /** Total de lignes ignorées (legacy = somme des raisons ci-dessous). */
  skipped: number;
  /** Lignes écrites (réelle) ou ÉCRIVABLES (essai à blanc — `written`=0). */
  valid: number;
  /** Lignes ignorées par raison (D5). */
  ignored: Partial<Record<RestoreIgnoredReason, number>>;
  /** Lignes avec ≥ 1 étiquette vide/NULL omise (informatif — ligne écrite). */
  emptyTagOmitted: number;
  /** L'en-tête CSV correspond au manifeste (time/tags/champs présents). */
  schemaOk: boolean;
  /** Lignes à horodatage sous-seconde (D6 — seconde conservée, simple signal). */
  subSecondRows: number;
  /** 65 W1 — ns du CSV réécrits tels quels (mode 'preserve') pour cette table. */
  nsPreserved?: boolean;
}

/**
 * Rapport de restauration GLOBAL (réelle ou essai à blanc) — SUPERSET du legacy
 * `{ db, tables }` (D8 add-only). `db` reste la base cible (legacy : le web lit
 * `r.db` + somme `r.tables[].written`).
 */
export interface RestoreReport {
  /** Base cible (d'origine ou `targetDb`) — champ legacy `db`. */
  db: string;
  /** Mode de cible appliqué. */
  target: RestoreTarget;
  /** true = essai à blanc (rien n'a été écrit). */
  dryRun: boolean;
  /** Rapports par table (ordre du manifeste). */
  tables: RestoreTableReport[];
  /** Avertissements non bloquants (précision sous-seconde, backup de sécurité…). */
  warnings: string[];
  /**
   * INF-F (plan 55 — D1) — instance d'écriture EFFECTIVE : `endpointId` du
   * manifeste (shard) ou de l'override ; `null` = instance globale. Add-only.
   */
  instance?: string | null;
}

/** Options de restauration brutes (corps POST — tout optionnel, add-only D8). */
export interface RestoreOptionsInput {
  target?: unknown;
  targetDb?: unknown;
  tables?: unknown;
  from?: unknown;
  to?: unknown;
  dryRun?: unknown;
  force?: unknown;
  /** INF-F (plan 55 — D2) — override d'instance : undefined = manifeste, null = global explicite, string = shard. */
  instance?: unknown;
  /**
   * 65 W1 (INF-D V2) — précision d'horodatage à la restauration :
   * 'preserve' (défaut — ns du CSV réécrits tels quels) | 'seconds'
   * (troncature seconde = comportement historique).
   */
  ns?: unknown;
  /**
   * 65 W1 (INF-D V2) — plage PAR table (epoch s, [from, to)) : prime sur la
   * plage globale pour la table concernée ; clés = tables du manifeste
   * (liste blanche validée côté serveur).
   */
  ranges?: unknown;
}

/** 65 W1 — mode de précision d'horodatage à la restauration. */
export type RestoreNsMode = 'preserve' | 'seconds';

/** 65 W1 — plage bornée par table. */
export interface RestoreTableRange {
  from: number | null;
  to: number | null;
}

/** Options normalisées (après `normalizeRestoreOptions` — défauts appliqués). */
export interface NormalizedRestoreOptions {
  target: RestoreTarget;
  /** '' sauf si `target='new-db'`. */
  targetDb: string;
  /** null = TOUTES les tables du manifeste. */
  tables: string[] | null;
  /** epoch secondes, INCLUS (null = sans borne basse). */
  from: number | null;
  /** epoch secondes, EXCLU (null = sans borne haute). */
  to: number | null;
  dryRun: boolean;
  force: boolean;
  /**
   * INF-F (plan 55 — D2) — cible d'écriture override : `undefined` = instance
   * du manifeste (défaut D1) ; `null` = instance globale explicite ; `string` =
   * shard nommé (validé contre le routeur côté serveur — cible inconnue → erreur).
   */
  instance?: string | null;
  /** 65 W1 — précision d'horodatage (défaut 'preserve'). */
  ns: RestoreNsMode;
  /** 65 W1 — plages par table (null = aucune plage dédiée ; globale sinon). */
  ranges: Record<string, RestoreTableRange> | null;
}

/**
 * Contrainte du nom de base cible (`target=new-db`) : commence par une minuscule
 * ou un chiffre, puis `[a-z0-9_-]`, 1 à 64 caractères (aligné sur les contraintes
 * de noms InfluxDB + pas de traversée).
 */
export const RESTORE_TARGET_DB_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Résultat de normalisation : `{ options }` ou `{ error }` (la route mappe en 400). */
export type RestoreOptionsResult = { options: NormalizedRestoreOptions } | { error: string };

/**
 * Normalisation LÂCHE + validation des options de restauration (PURE — la route
 * mappe `error` en 400). Défauts : `target='original'`, `tables=null` (toutes),
 * pas de plage, `dryRun=false`, `force=false`. Validations (D1-D3) :
 * - `target` ∈ {@link RESTORE_TARGETS} ;
 * - `target='new-db'` → `targetDb` requis + {@link RESTORE_TARGET_DB_RE} ;
 * - `target='replace'` + `!dryRun` → `force` requis (écriture destructrice ; un
 *   essai à blanc n'écrit rien → `force` non exigé) ;
 * - `tables` : tableau NON VIDE de noms (1-128 car.) — `[]` → erreur ; absent →
 *   toutes (la whitelist contre le manifeste est validée côté serveur) ;
 * - `from`/`to` : nombres finis ≥ 0 ; les deux présents → `to > from`.
 */
export function normalizeRestoreOptions(raw: unknown): RestoreOptionsResult {
  const o = (typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw : {}) as RestoreOptionsInput;

  // --- target (défaut 'original') -------------------------------------------
  const targetRaw = o.target === undefined ? 'original' : o.target;
  if (typeof targetRaw !== 'string' || !RESTORE_TARGETS.includes(targetRaw as RestoreTarget)) {
    return { error: `\`target\` doit être un de : ${RESTORE_TARGETS.join(', ')}` };
  }
  const target = targetRaw as RestoreTarget;

  // --- targetDb (requis uniquement pour new-db) -----------------------------
  let targetDb = '';
  if (target === 'new-db') {
    if (typeof o.targetDb !== 'string' || !RESTORE_TARGET_DB_RE.test(o.targetDb)) {
      return { error: '`targetDb` requis pour target=new-db (1-64 car. : [a-z0-9][a-z0-9_-])' };
    }
    targetDb = o.targetDb;
  }

  // --- dryRun / force (booléens) --------------------------------------------
  const dryRun = o.dryRun === undefined ? false : o.dryRun;
  if (typeof dryRun !== 'boolean') return { error: '`dryRun` doit être un booléen' };
  const force = o.force === undefined ? false : o.force;
  if (typeof force !== 'boolean') return { error: '`force` doit être un booléen' };

  // --- replace = destructif → force exigé HORS essai à blanc (D1) -----------
  if (target === 'replace' && !dryRun && !force) {
    return { error: 'target=replace exige `force: true` (destructif — sauvegarde de sécurité + drop des tables)' };
  }

  // --- tables (whitelist manifeste validée côté serveur) ---------------------
  let tables: string[] | null = null;
  if (o.tables !== undefined) {
    if (
      !Array.isArray(o.tables) ||
      o.tables.length === 0 ||
      !o.tables.every((t) => typeof t === 'string' && t.length > 0 && t.length <= 128)
    ) {
      return { error: '`tables` doit être une liste non vide de noms (1-128 car.)' };
    }
    tables = [...new Set(o.tables as string[])];
  }

  // --- plage [from, to) en epoch secondes (D3) ------------------------------
  const from = o.from === undefined || o.from === null ? null : Number(o.from);
  const to = o.to === undefined || o.to === null ? null : Number(o.to);
  if (from !== null && (!Number.isFinite(from) || from < 0)) return { error: '`from` doit être un epoch secondes ≥ 0' };
  if (to !== null && (!Number.isFinite(to) || to < 0)) return { error: '`to` doit être un epoch secondes ≥ 0' };
  if (from !== null && to !== null && to <= from) return { error: '`to` doit être > `from` (intervalle [from, to))' };

  // --- instance (INF-F plan 55 — D2, add-only) -------------------------------
  // undefined = pas d'override (instance du manifeste) ; null = global explicite ;
  // string = shard nommé (la validité « existe dans le routeur » est vérifiée
  // côté serveur — la normalisation PURE ne connaît pas la config).
  let instance: string | null | undefined;
  if (o.instance !== undefined) {
    if (o.instance === null) {
      instance = null;
    } else if (typeof o.instance === 'string' && o.instance.length > 0 && o.instance.length <= 128) {
      instance = o.instance;
    } else {
      return { error: '`instance` doit être une chaîne non vide ou null' };
    }
  }

  // --- ns (65 W1 — add-only, défaut preserve) --------------------------------
  const nsRaw = o.ns === undefined ? 'preserve' : o.ns;
  if (nsRaw !== 'preserve' && nsRaw !== 'seconds') {
    return { error: "`ns` doit être 'preserve' ou 'seconds'" };
  }
  const ns = nsRaw as RestoreNsMode;

  // --- ranges par table (65 W1 — add-only ; clés validées manifeste côté route) --
  let ranges: Record<string, RestoreTableRange> | null = null;
  if (o.ranges !== undefined && o.ranges !== null) {
    if (typeof o.ranges !== 'object' || Array.isArray(o.ranges)) {
      return { error: '`ranges` doit être un objet { table: { from, to } }' };
    }
    ranges = {};
    for (const [tbl, r] of Object.entries(o.ranges as Record<string, unknown>)) {
      if (typeof tbl !== 'string' || tbl.length === 0 || tbl.length > 128) {
        return { error: '`ranges` : nom de table invalide (1-128 car.)' };
      }
      const rr = (typeof r === 'object' && r !== null ? r : {}) as { from?: unknown; to?: unknown };
      const rf = rr.from === undefined || rr.from === null ? null : Number(rr.from);
      const rt = rr.to === undefined || rr.to === null ? null : Number(rr.to);
      if (rf !== null && (!Number.isFinite(rf) || rf < 0)) return { error: '`ranges[table].from` doit être un epoch secondes ≥ 0' };
      if (rt !== null && (!Number.isFinite(rt) || rt < 0)) return { error: '`ranges[table].to` doit être un epoch secondes ≥ 0' };
      if (rf !== null && rt !== null && rt <= rf) return { error: '`ranges[table].to` doit être > `from`' };
      ranges[tbl] = { from: rf, to: rt };
    }
    if (Object.keys(ranges).length === 0) ranges = null;
  }

  return { options: { target, targetDb, tables, from, to, dryRun, force, instance, ns, ranges } };
}