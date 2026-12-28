/**
 * INF-E (plan 54 — spec 07 §E/I6) — politique de sauvegarde InfluxDB : types
 * partagés + helpers PURS (aucune I/O — testable, réutilisés par le serveur
 * `core/influx-backup-policy.ts` + `core/influx-auto-backup.ts`, les routes et
 * la carte web `influxdb_v2`).
 *
 * Politique (D2 — ADD-ONLY strict) : `data/influx-backup-policy.json` = liste
 * D'ENTRÉES par base `{ db, schedule: 'daily'|'weekly', time: 'HH:MM',
 * weekday?, keep?, tables?, enabled? }`. Une base AVEC entrée est planifiée par
 * sa politique (EXCLUE du cycle global — pas de double sauvegarde) ; une base
 * SANS entrée = intervalle global (`data/influx-backup.json` : `enabled` maître
 * + `intervalHours` + `keepPerDb` en repli — sémantique inchangée).
 * `schedule: 'cron'` → rejet EXPLICITE (D1 — reporté V2).
 *
 * Rétention (D3b) : après chaque sauvegarde RÉUSSIE (automatique OU manuelle —
 * lecture littérale spec « après chaque sauvegarde réussie »), par groupe
 * (instance, base) : supprime les plus anciens si position > `count` OU âge >
 * `days` (au moins une limite ; les deux critères étant des suffixes d'une liste
 * triée du plus récent au plus ancien, leur union = le MAX des deux dépassements).
 * Échec de la sauvegarde du jour → AUCUNE suppression (la rétention ne tourne
 * que sur succès). Les sauvegardes manuelles/importées/v1 ne sont JAMAIS purgées
 * (seules les `auto: true` — héritage lot 4a).
 *
 * Horodatages : heure LOCALE serveur (D13 — « chaque nuit à 02:00 » = attente
 * admin). Heure inexistante un jour de changement d'heure (spring forward) →
 * normalisation JS (avance au-delà du trou — à l'heure près le jour du
 * changement) ; les tests n'affirment PAS de comportement DST dure (TZ du
 * conteneur = UTC).
 */

// ---------------------------------------------------------------------------
// Planifications & contraintes
// ---------------------------------------------------------------------------

/** Planification d'une entrée de politique (D1 — `cron` reporté V2, rejeté). */
export type BackupPolicySchedule = 'daily' | 'weekly';

/** Liste ordonnée des planifications (sélecteur UI + validation). */
export const BACKUP_POLICY_SCHEDULES: readonly BackupPolicySchedule[] = ['daily', 'weekly'];

/** Nom de base (aligné sur les contraintes de noms des tâches InfluxDB). */
export const BACKUP_POLICY_DB_RE = /^[a-zA-Z0-9_-]{1,64}$/;

/** Nom de table (mesure InfluxDB — même alphabet, borné 128). */
export const BACKUP_POLICY_TABLE_RE = /^[a-zA-Z0-9_-]{1,128}$/;

/** Heure « HH:MM » 24 h (heure LOCALE serveur — D13). */
export const BACKUP_POLICY_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Bornes de rétention (alignées sur `keepPerDb` : MAX_KEEP = 365). */
export const BACKUP_KEEP_MAX_COUNT = 365;
export const BACKUP_KEEP_MAX_DAYS = 3650;

/** Plafond d'entrées de politique (sanity — le parc a quelques bases). */
export const BACKUP_POLICY_MAX_ENTRIES = 64;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Rétention par (instance, base) — D3b. Au moins une limite a d'effet. */
export interface BackupKeepPolicy {
  /** Nb MAX de sauvegardes automatiques conservées (les plus anciens au-delà sont purgés). */
  count?: number;
  /** Âge MAX en jours (au-delà = purgé). */
  days?: number;
}

/** Entrée de politique NORMALISÉE (défauts appliqués — après `normalizeBackupPolicy`). */
export interface BackupPolicyEntry {
  /** Nom de base (clé — appliquée à toutes les instances ; le manifeste `endpointId` distingue). */
  db: string;
  schedule: BackupPolicySchedule;
  /** 'HH:MM' — heure locale serveur (D13). */
  time: string;
  /** Jour ISO (1=lundi..7=dimanche) — REQUIS si `weekly`, RETIRÉ si `daily` (D2). */
  weekday?: number;
  /** Rétention de cette base (absente → repli `keepPerDb` global, D2). */
  keep?: BackupKeepPolicy;
  /** Sous-ensemble de tables à sauvegarder (absent = TOUTES, D12). */
  tables?: string[];
  /** Défaut `true` (D2). */
  enabled: boolean;
}

/** Entrée BRUTE (JSON fichier / corps PUT — forme non fiable). */
export interface BackupPolicyEntryInput {
  db?: unknown;
  schedule?: unknown;
  time?: unknown;
  weekday?: unknown;
  keep?: unknown;
  tables?: unknown;
  enabled?: unknown;
}

/** Résultat de normalisation : `{ entries }` ou `{ error }` (la route mappe en 400). */
export type BackupPolicyResult = { entries: BackupPolicyEntry[] } | { error: string };

// ---------------------------------------------------------------------------
// Normalisation + validation (PURE — la route mappe `error` en 400)
// ---------------------------------------------------------------------------

/**
 * Normalise + valide la liste d'entrées (D2). Règles :
 * - `raw` = tableau (vide = OK — toutes les bases retombent sur l'intervalle global) ;
 *   borné à {@link BACKUP_POLICY_MAX_ENTRIES} ;
 * - `db` : {@link BACKUP_POLICY_DB_RE}, SANS doublon ;
 * - `schedule` ∈ {@link BACKUP_POLICY_SCHEDULES} — la chaîne `'cron'` produit un
 *   message DÉDIÉ « cron → V2 » (D1) ;
 * - `time` : {@link BACKUP_POLICY_TIME_RE} ;
 * - `weekday` : requis entier 1–7 si `weekly` ; RETIRÉ si `daily` ;
 * - `keep` : objet — `count` entier 1–365 et/ou `days` entier 1–3650 (les deux
 *   absents = équivalent à `keep` absent — toléré) ;
 * - `tables` : tableau NON VIDE de noms {@link BACKUP_POLICY_TABLE_RE} (dédupliquées,
 *   ordre conservé) — absent = toutes ;
 * - `enabled` : booléen (défaut `true`).
 */
export function normalizeBackupPolicy(raw: unknown): BackupPolicyResult {
  if (!Array.isArray(raw)) {
    return { error: 'la politique doit être une liste d’entrées [{ db, schedule, time, … }]' };
  }
  if (raw.length > BACKUP_POLICY_MAX_ENTRIES) {
    return { error: `trop d’entrées (${raw.length} > ${BACKUP_POLICY_MAX_ENTRIES})` };
  }
  const entries: BackupPolicyEntry[] = [];
  const seen = new Set<string>();
  for (const [i, item] of raw.entries()) {
    const o = (typeof item === 'object' && item !== null && !Array.isArray(item) ? item : {}) as BackupPolicyEntryInput;
    const at = `entrée #${i + 1}`;

    // --- db -------------------------------------------------------------------
    if (typeof o.db !== 'string' || !BACKUP_POLICY_DB_RE.test(o.db)) {
      return { error: `${at} : \`db\` requis (1-64 car. : [a-zA-Z0-9_-])` };
    }
    if (seen.has(o.db)) return { error: `${at} : \`db\` « ${o.db} » en DOUBLE` };
    seen.add(o.db);

    // --- schedule (cron → V2, message dédié — D1) ------------------------------
    let schedule: BackupPolicySchedule;
    if (o.schedule === 'cron') {
      return { error: `${at} : \`schedule: 'cron'\` → V2 (daily/weekly disponibles)` };
    }
    if (typeof o.schedule !== 'string' || !BACKUP_POLICY_SCHEDULES.includes(o.schedule as BackupPolicySchedule)) {
      return { error: `${at} : \`schedule\` doit être un de : ${BACKUP_POLICY_SCHEDULES.join(', ')} (cron → V2)` };
    }
    schedule = o.schedule as BackupPolicySchedule;

    // --- time (HH:MM, heure locale serveur — D13) ------------------------------
    if (typeof o.time !== 'string' || !BACKUP_POLICY_TIME_RE.test(o.time)) {
      return { error: `${at} : \`time\` requis au format HH:MM (00:00-23:59, heure locale serveur)` };
    }
    const time = o.time;

    // --- weekday (requis si weekly, retiré si daily) ---------------------------
    let weekday: number | undefined;
    if (schedule === 'weekly') {
      if (typeof o.weekday !== 'number' || !Number.isInteger(o.weekday) || o.weekday < 1 || o.weekday > 7) {
        return { error: `${at} : \`weekday\` requis (entier 1-7, 1=lundi..7=dimanche) pour schedule=weekly` };
      }
      weekday = o.weekday;
    } else if (o.weekday !== undefined && (typeof o.weekday !== 'number' || !Number.isInteger(o.weekday) || o.weekday < 1 || o.weekday > 7)) {
      return { error: `${at} : \`weekday\` invalide (entier 1-7) — ignoré pour schedule=daily mais présent` };
    }

    // --- keep (count et/ou days — au moins une limite a d'effet) ---------------
    let keep: BackupKeepPolicy | undefined;
    if (o.keep !== undefined) {
      if (typeof o.keep !== 'object' || o.keep === null || Array.isArray(o.keep)) {
        return { error: `${at} : \`keep\` doit être un objet { count?, days? }` };
      }
      const k = o.keep as { count?: unknown; days?: unknown };
      keep = {};
      if (k.count !== undefined) {
        if (typeof k.count !== 'number' || !Number.isInteger(k.count) || k.count < 1 || k.count > BACKUP_KEEP_MAX_COUNT) {
          return { error: `${at} : \`keep.count\` doit être un entier de 1 à ${BACKUP_KEEP_MAX_COUNT}` };
        }
        keep.count = k.count;
      }
      if (k.days !== undefined) {
        if (typeof k.days !== 'number' || !Number.isInteger(k.days) || k.days < 1 || k.days > BACKUP_KEEP_MAX_DAYS) {
          return { error: `${at} : \`keep.days\` doit être un entier de 1 à ${BACKUP_KEEP_MAX_DAYS}` };
        }
        keep.days = k.days;
      }
      if (keep.count === undefined && keep.days === undefined) keep = undefined; // {} = équivalent absent (toléré)
    }

    // --- tables (absent = toutes — D12) ----------------------------------------
    let tables: string[] | undefined;
    if (o.tables !== undefined) {
      if (
        !Array.isArray(o.tables) ||
        o.tables.length === 0 ||
        !o.tables.every((t) => typeof t === 'string' && BACKUP_POLICY_TABLE_RE.test(t))
      ) {
        return { error: `${at} : \`tables\` doit être une liste non vide de noms (${BACKUP_POLICY_TABLE_RE.source})` };
      }
      tables = [...new Set(o.tables as string[])];
    }

    // --- enabled (défaut true) --------------------------------------------------
    if (o.enabled !== undefined && typeof o.enabled !== 'boolean') {
      return { error: `${at} : \`enabled\` doit être un booléen` };
    }

    entries.push({
      db: o.db,
      schedule,
      time,
      ...(weekday !== undefined ? { weekday } : {}),
      ...(keep !== undefined ? { keep } : {}),
      ...(tables !== undefined ? { tables } : {}),
      enabled: o.enabled === undefined ? true : o.enabled,
    });
  }
  return { entries };
}

// ---------------------------------------------------------------------------
// Fenêtres & échéances (purs — D7/D13)
// ---------------------------------------------------------------------------

export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;

/** Fenêtre d'une planification (D7 — états + rattrapage) : daily 24 h, weekly 7 j. */
export function policyWindowMs(schedule: BackupPolicySchedule): number {
  return schedule === 'weekly' ? 7 * DAY_MS : DAY_MS;
}

/** Marge de l'état « ok » : max(1 h, 10 % de la fenêtre) (D7). */
export function backupStatusMarginMs(windowMs: number): number {
  return Math.max(HOUR_MS, Math.round(windowMs * 0.1));
}

/**
 * Prochaine occurrence STRICTEMENT après `fromMs` (epoch ms), heure LOCALE
 * serveur (D13). `daily` : chaque jour à `time` ; `weekly` : chaque semaine le
 * `weekday` ISO (1=lundi..7=dimanche) à `time`. Heure inexistante un jour de
 * changement d'heure → normalisation JS (avance au-delà du trou).
 */
export function nextPolicyRun(
  entry: Pick<BackupPolicyEntry, 'schedule' | 'time' | 'weekday'>,
  fromMs: number,
): number {
  const [hh, mm] = entry.time.split(':').map(Number);
  const base = new Date(fromMs);
  // 8 candidats (offset 0..7) : couvrent daily (aujourd'hui/demain) ET weekly
  // (même jour passé → +7 j au maximum).
  for (let offset = 0; offset <= 7; offset++) {
    const day = new Date(base.getFullYear(), base.getMonth(), base.getDate() + offset, hh, mm, 0, 0);
    if (entry.schedule === 'weekly') {
      const jsDow = day.getDay(); // 0=dimanche..6=samedi
      const iso = jsDow === 0 ? 7 : jsDow;
      if (iso !== (entry.weekday ?? 1)) continue;
    }
    const t = day.getTime();
    if (t > fromMs) return t;
  }
  // Inatteignable avec des entrées valides (un candidat daily existe sous 7 j) — filet.
  return fromMs + DAY_MS;
}

// ---------------------------------------------------------------------------
// Rétention (pur — D3b)
// ---------------------------------------------------------------------------

/**
 * Nb d'entrées les PLUS ANCIENNES à PURGER dans un groupe trié du plus récent au
 * plus ancien (D3b — `position > count` OU `âge > days` ; les deux critères sont
 * des suffixes d'une liste triée → leur union = le MAX des dépassements).
 * `keep` absent/sans limite → 0 (aucune purge). Âge strict : exactement
 * `days` jours = CONSERVÉ (`createdAt < now - days*DAY` → purgé).
 */
export function retentionPruneCount(
  groupSortedDesc: Array<{ createdAtMs: number }>,
  keep: BackupKeepPolicy | null | undefined,
  nowMs: number,
): number {
  if (!keep) return 0;
  let n = 0;
  if (keep.count !== undefined) n = Math.max(0, groupSortedDesc.length - keep.count);
  if (keep.days !== undefined) {
    const limitMs = nowMs - keep.days * DAY_MS;
    const firstOld = groupSortedDesc.findIndex((g) => g.createdAtMs < limitMs);
    if (firstOld >= 0) n = Math.max(n, groupSortedDesc.length - firstOld);
  }
  return n;
}

/** Rétention EFFECTIVE d'une base (D2 — politique d'abord, repli global). */
export function resolveKeep(entry: BackupPolicyEntry | null | undefined, globalKeepPerDb: number): BackupKeepPolicy {
  const k = entry?.keep;
  const count = k?.count ?? globalKeepPerDb;
  return k?.days !== undefined ? { count, days: k.days } : { count };
}

// ---------------------------------------------------------------------------
// État d'un groupe (pur — D7, carte « Sauvegardes »)
// ---------------------------------------------------------------------------

/** État d'un groupe (instance, base) pour la carte (D7). */
export type BackupGroupStatus = 'ok' | 'failed' | 'late' | 'never';

/** Ordre stable des états (UI + sérialisation). */
export const BACKUP_GROUP_STATUSES: readonly BackupGroupStatus[] = ['ok', 'failed', 'late', 'never'];

/** Entrées de {@link deriveBackupStatus} (epoch ms — null = jamais). */
export interface BackupStatusInput {
  /** Epoch ms de la dernière sauvegarde AUTOMATIQUE réussie (null = jamais). */
  lastSuccessAt: number | null;
  /** Epoch ms de la dernière tentative ÉCHOUÉE (historique K3 TaskStore — null = aucune). */
  lastFailedAt: number | null;
  /** Fenêtre de la planification effective ({@link policyWindowMs} ou intervalle global — D7). */
  windowMs: number;
  nowMs: number;
}

/**
 * État dérivé (D7) :
 * - `failed` : dernière tentative ÉCHOUÉE et aucune réussite depuis ;
 * - `never`  : jamais de réussite automatique (et pas d'échec tracé — planificateur actif) ;
 * - `ok`     : réussite dans la fenêtre + marge ({@link backupStatusMarginMs}) ;
 * - `late`   : réussite trop vieille SANS échec tracé (ex. serveur éteint).
 * Repli disque-seul si l'historique K3 a purgé les vieilles tâches (documenté D7).
 */
export function deriveBackupStatus(input: BackupStatusInput): BackupGroupStatus {
  const { lastSuccessAt, lastFailedAt, windowMs, nowMs } = input;
  if (lastFailedAt !== null && (lastSuccessAt === null || lastFailedAt > lastSuccessAt)) return 'failed';
  if (lastSuccessAt === null) return 'never';
  const threshold = windowMs + backupStatusMarginMs(windowMs);
  return nowMs - lastSuccessAt <= threshold ? 'ok' : 'late';
}

// ---------------------------------------------------------------------------
// Payload carte « Sauvegardes » (GET /api/influx-backup/status — D7)
// ---------------------------------------------------------------------------

/** État d'un groupe (instance, base) — carte « Sauvegardes ». */
export interface BackupGroupState {
  /** null = instance globale (endpoint du shard sinon — sélecteur → INF-F). */
  endpointId: string | null;
  db: string;
  /** Dernière sauvegarde AUTOMATIQUE (manifeste compagnon) — null = jamais. */
  last: { file: string; createdAt: string; size: number; tables: number; rows: number } | null;
  /** Epoch ms (dérivation d'état — historique K3 + manifestes). */
  lastSuccessAt: number | null;
  lastFailedAt: number | null;
  status: BackupGroupStatus;
  /** Prochaine exécution programmée (epoch ms) — null = planificateur inactif. */
  nextRunAt: number | null;
  /** Politique effective de la base (null = intervalle global — D2). */
  policy: BackupPolicyEntry | null;
  /** Vérification de la dernière sauvegarde (compagnon — D4) — null = jamais vérifiée. */
  verify: { at: string; ok: boolean; note?: string } | null;
  /** Copie externe de la dernière sauvegarde (D5 — JAMAIS bloquante) — null = sans copie. */
  copy: { dir: string; at: string; ok: boolean; error?: string } | null;
}

/** Réponse GET /api/influx-backup/status (auth module — pas admin). */
export interface InfluxBackupStatusResponse {
  groups: BackupGroupState[];
  /** Systèmes de fichiers (backupDir + copyDir si configuré) — `fs.statfs`. */
  disks: Array<{ path: string; free: number; total: number }>;
  scheduler: {
    enabled: boolean;
    running: boolean;
    intervalHours: number;
    keepPerDb: number;
    /** D4 — vérification enchaînée après chaque sauvegarde réussie. */
    verifyAfterBackup: boolean;
    /** D5 — dossier de copie externe effectif (config, repli env) — null = désactivée. */
    copyDir: string | null;
    lastRunAt: string | null;
    lastResult: { files: number; errors: string[]; pruned: number } | null;
  };
  fetchedAt: number;
}