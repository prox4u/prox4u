/**
 * Journal d'audit des actions d'administration (complément issue #2).
 *
 * Une entrée trace UNE action admin (création/modif user, groupes, catalogue,
 * reset mdp, import/export, réconciliation du catalogue). Les mots de passe ne
 * sont JAMAIS tracés — seule l'action et ses métadonnées (champs modifiés,
 * comptes, cibles) le sont.
 *
 * Le stockage (fichier JSONL append-only) est côté serveur ; ce module ne porte
 * que les types, la liste des actions connues et la pagination/filtrage purs
 * (testés ici, réutilisés par la route GET /api/admin/audit).
 *
 * Intégrité cryptographique (issue #15) : quand une clé HMAC est configurée
 * (AUDIT_HMAC_KEY), chaque ligne signée porte `seq`/`prev`/`sig` —
 *  - `sig`  : HMAC-SHA256 de la ligne canonique (détecte la MODIFICATION
 *             d'un champ — `prev` est exclu : c'est la chaîne qui le garde) ;
 *  - `prev` : SHA-256 de la ligne canonique précédente, ou `GENESIS` en tête
 *             de chaîne (détecte une SUPPRESSION — la chaîne se rompt) ;
 *  - une ancre signée (côté serveur) borne le fichier : sa disparition/modification
 *             et sa désynchronisation détectent la troncature TÊTE/FILE.
 * Les types du rapport de vérification et la sérialisation canonique (pure,
 * sans crypto — le HMAC vit côté serveur, node:crypto) sont ici pour rester
 * testés. Réimplémentation clean-room (idées PegaProx, aucun code copié).
 */

/**
 * Marqueur de tête de chaîne : la PREMIÈRE ligne signée d'un fichier porte
 * `prev = GENESIS`, et la tête conservée après une rotation légitime est
 * re-marquée `GENESIS` par le serveur (sans casser la chaîne : `prev` n'est
 * pas couvert par `sig`, il chainé sur le hash canonique de la ligne).
 */
export const AUDIT_GENESIS = 'GENESIS';

/** Acteur d'une action admin (l'admin qui l'a effectuée). */
export interface AdminAuditActor {
  id: string;
  username: string;
}

/** Une entrée du journal d'audit admin. */
export interface AdminAuditEntry {
  /** Horodatage ISO (UTC). */
  t: string;
  /** Admin à l'origine de l'action. */
  actor: AdminAuditActor;
  /** Code machine de l'action (ex. `user.create`, `group.update`). */
  action: string;
  /** Cible de l'action (username, nom de groupe, id de module). */
  target?: string;
  /** Détails (champs modifiés, comptes, cibles). Jamais de mot de passe. */
  details?: Record<string, unknown>;
  /** N° d'ordre de la chaîne d'intégrité (1er = 1) — absent si ligne non signée (issue #15). */
  seq?: number;
  /** SHA-256 (hex) de la ligne canonique précédente, ou `GENESIS` en tête de chaîne. */
  prev?: string;
  /** Signature HMAC-SHA256 (hex) de la ligne canonique — `sig` ne se signe pas elle-même. */
  sig?: string;
}

/** Actions admin connues (filtres + i18n). */
export const ADMIN_AUDIT_ACTIONS = [
  'user.create',
  'user.update',
  'user.reset-password',
  // 63 lot 3c — changement self-service tracé (angle mort de la restauration
  // de hash du 29/12 corrigé).
  'user.change-password',
  'group.create',
  'group.update',
  'group.delete',
  'group.members',
  'group.modules',
  'module.toggle',
  'catalog.sync',
  'backup.import',
  'backup.export',
  'influxdb.action',
  'config-drift.baseline',
  'chargeback.update',
] as const;

export type AdminAuditAction = (typeof ADMIN_AUDIT_ACTIONS)[number];

export interface AdminAuditPageOptions {
  /** Nombre d'entrées par page (défaut 50, borné ≥ 1). */
  limit?: number;
  /** Décalage depuis la PLUS RÉCENTE entrée (défaut 0). */
  offset?: number;
  /** Filtre sur l'action (égalité exacte). */
  action?: string;
  /** Filtre sur le username de l'acteur. */
  actor?: string;
}

export interface AdminAuditPage {
  /** Entrées de la page, de la plus récente à la plus ancienne. */
  entries: AdminAuditEntry[];
  /** Nombre total d'entrées correspondant aux filtres. */
  total: number;
}

/**
 * Filtre + pagin le journal d'audit. `entries` est fourni en ordre
 * chronologique (plus ancien d'abord) ; le résultat est renvoyé de la plus
 * récente à la plus ancienne, `offset` étant compté depuis la plus récente.
 * Fonction pure (testée) — la lecture du fichier est côté serveur.
 */
export function pageAuditEntries(
  entries: AdminAuditEntry[],
  opts: AdminAuditPageOptions = {},
): AdminAuditPage {
  const limit = Math.max(1, Math.floor(opts.limit ?? 50));
  const offset = Math.max(0, Math.floor(opts.offset ?? 0));
  let filtered = entries;
  if (opts.action) filtered = filtered.filter((e) => e.action === opts.action);
  if (opts.actor) filtered = filtered.filter((e) => e.actor.username === opts.actor);
  const newestFirst = [...filtered].reverse();
  return { entries: newestFirst.slice(offset, offset + limit), total: filtered.length };
}

// --- Intégrité cryptographique (issue #15) -----------------------------------

/** Raison pour laquelle une ligne signée du journal est signalée comme altérée. */
export type AdminAuditTamperReason =
  /** Le HMAC recomputé ne correspond pas à `sig` (un champ couvert a changé). */
  | 'signature'
  /** `prev` ne correspond pas au hash canonique de la ligne signée précédente (suppression possible). */
  | 'chain';

/** Une ligne altérée du journal, telle que rapportée par la vérification. */
export interface AdminAuditTamperedLine {
  /** N° de la ligne dans le fichier (1-based, lignes vides ignorées). */
  line: number;
  /** N° d'ordre de la chaîne si présent sur la ligne. */
  seq?: number;
  reason: AdminAuditTamperReason;
}

/**
 * État de l'ancre signée (`data/admin-audit.anchor.json`) :
 * - `ok` : ancre présente, signature valide et synchronisée avec la dernière ligne signée ;
 * - `missing` : des lignes signées existent mais aucune ancre (clé ajoutée après coup, ou écriture best-effort en échec) ;
 * - `tampered` : ancre illisible ou sa signature ne correspond pas ;
 * - `mismatch` : ancre valide mais désynchronisée (nombre/dernière ligne signée modifiés) → troncature ;
 * - `unchecked` : pas de clé (rien à vérifier) ou aucune ligne signée.
 */
export type AdminAuditAnchorStatus = 'ok' | 'missing' | 'tampered' | 'mismatch' | 'unchecked';

/** Rapport de vérification d'intégrité du journal d'audit admin. */
export interface AdminAuditVerifyReport {
  /** `AUDIT_HMAC_KEY` configurée → les signatures peuvent être recomputées. */
  keyAvailable: boolean;
  /** Lignes parsables (JSON valide), corrompues exclues = signées + legacy. */
  total: number;
  /** Lignes au JSON invalide (comptées, jamais ignorées silencieusement ici). */
  corrupt: number;
  /** Lignes portant une signature (`sig`). */
  signed: number;
  /** Lignes sans signature (entries antérieures à la configuration de la clé). */
  legacy: number;
  /** Lignes signées dont la signature ET le chaînage sont valides (0 sans clé). */
  valid: number;
  /** Lignes au signature ou au chaînage invalide. */
  tampered: AdminAuditTamperedLine[];
  /** Chaîne rompue (suppression/insertion possible) OU ancre désynchronisée (troncature). */
  truncated: boolean;
  /** État de l'ancre signée. */
  anchor: AdminAuditAnchorStatus;
}

/**
 * Sérialisation CANONIQUE d'une ligne signée du journal : mêmes clés, même
 * ordre fixe — `prev` et `sig` EXCLUES (`prev` chainé séparément, `sig` ne se
 * signe pas elle-même). Déterministe : `sig` = HMAC(key, canonique) à
 * l'écriture, recomputé à la vérification depuis les champs parsés (l'ordre
 * des clés survit à JSON.parse/stringify). `details` conserve l'ordre stocké
 * (round-trip stable). Fonction pure (testée) — le crypto vit côté serveur.
 */
export function canonicalAuditLine(entry: AdminAuditEntry): string {
  return JSON.stringify({
    t: entry.t,
    actor: { id: entry.actor.id, username: entry.actor.username },
    action: entry.action,
    ...(entry.target !== undefined ? { target: entry.target } : {}),
    ...(entry.details !== undefined ? { details: entry.details } : {}),
    ...(entry.seq !== undefined ? { seq: entry.seq } : {}),
  });
}
