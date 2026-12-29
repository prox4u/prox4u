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

/** Planification d'une entrée de politique — 68 W1 : `cron` ajouté (réservé plan 54 D1). */
export type BackupPolicySchedule = 'daily' | 'weekly' | 'cron';

/** Liste ordonnée des planifications (sélecteur UI + validation). */
export const BACKUP_POLICY_SCHEDULES: readonly BackupPolicySchedule[] = ['daily', 'weekly', 'cron'];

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
  /** 68 W1 — expression cron 5 champs (présente SI schedule=cron, absente sinon). */
  cron?: string;
  /** 'HH:MM' — heure locale serveur (D13). Placeholder '00:00' si cron (inutilisé). */
  time: string;
  /** Jour ISO (1=lundi..7=dimanche) — REQUIS si `weekly`, RETIRÉ si `daily` (D2). */
  weekday?: number;
  /** Rétention de cette base (absente → repli `keepPerDb` global, D2). */
  keep?: BackupKeepPolicy;
  /** Sous-ensemble de tables à sauvegarder (absent = TOUTES, D12). */
  tables?: string[];
  /** 68 W2 — plage PAR table (epoch s, [from,to)) — absent/sans clé = complète. */
  ranges?: Record<string, BackupPolicyRange>;
  /** 69 W1 (INF-F) — instances ciblées (ids shards) — absent/vide = TOUTES. */
  endpoints?: string[];
  /** Défaut `true` (D2). */
  enabled: boolean;
}

/** Entrée BRUTE (JSON fichier / corps PUT — forme non fiable). */
/** 68 W2 — plage bornée par table (epoch secondes, [from, to) ; null = non borné). */
export interface BackupPolicyRange {
  from: number | null;
  to: number | null;
}

export interface BackupPolicyEntryInput {
  db?: unknown;
  schedule?: unknown;
  /** 68 W1 — expression cron 5 champs (REQUISE si schedule=cron). */
  cron?: unknown;
  time?: unknown;
  weekday?: unknown;
  keep?: unknown;
  tables?: unknown;
  /** 68 W2 — { table: { from, to } } (epoch s). */
  ranges?: unknown;
  /** 69 W1 (INF-F) — tableau d'ids d'instances (shards). */
  endpoints?: unknown;
  enabled?: unknown;
}

/** Résultat de normalisation : `{ entries }` ou `{ error }` (la route mappe en 400). */
export type BackupPolicyResult = { entries: BackupPolicyEntry[] } | { error: string };

/**
 * 69 W1 (INF-F) — politique EFFECTIVE d'un groupe (instance × base), PURE.
 * Règles :
 * - `enabled:false` → jamais retenue (correctif — le champ était ignoré) ;
 * - entrée AVEC `endpoints` non vide → ne couvre que les instances listées
 *   (l'instance globale — `endpointId:null` — n'est JAMAIS ciblable : les ids
 *   validés sont des ids de shards — D2 plan 69) ;
 * - **spécifique prime** : une entrée avec endpoints couvrant l'instance
 *   l'emporte sur une entrée sans endpoints ; à spécificité égale, la
 *   PREMIÈRE en ordre fichier (déterministe) ;
 * - aucune candidate → null (intervalle global).
 */
export function resolvePolicyForInstance(
  entries: readonly BackupPolicyEntry[],
  db: string,
  endpointId: string | null,
): BackupPolicyEntry | null {
  const candidates = entries.filter((e) => e.db === db && e.enabled !== false);
  const targeted = candidates.find(
    (e) => endpointId != null && e.endpoints != null && e.endpoints.length > 0 && e.endpoints.includes(endpointId),
  );
  if (targeted) return targeted;
  const general = candidates.find((e) => e.endpoints == null || e.endpoints.length === 0);
  return general ?? null;
}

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
  const seenDbs = new Map<string, boolean>(); // 69 W1 — db → entrée ciblée (endpoints non vides)
  for (const [i, item] of raw.entries()) {
    const o = (typeof item === 'object' && item !== null && !Array.isArray(item) ? item : {}) as BackupPolicyEntryInput;
    const at = `entrée #${i + 1}`;

    // --- db -------------------------------------------------------------------
    if (typeof o.db !== 'string' || !BACKUP_POLICY_DB_RE.test(o.db)) {
      return { error: `${at} : \`db\` requis (1-64 car. : [a-zA-Z0-9_-])` };
    }
    // --- endpoints (69 W1 INF-F — add-only ; ids d'instances, non vide) --------
    let endpoints: string[] | undefined;
    if (o.endpoints !== undefined && o.endpoints !== null) {
      if (!Array.isArray(o.endpoints) || o.endpoints.length === 0) {
        return { error: `${at} : \`endpoints\` doit être un tableau NON VIDE d'ids (absent = toutes les instances)` };
      }
      const seenIds = new Set<string>();
      endpoints = [];
      for (const id of o.endpoints as unknown[]) {
        if (typeof id !== 'string' || !BACKUP_POLICY_DB_RE.test(id)) {
          return { error: `${at} : \`endpoints\` : id d'instance invalide (${String(id)})` };
        }
        if (seenIds.has(id)) return { error: `${at} : \`endpoints\` : id en DOUBLE (${id})` };
        seenIds.add(id);
        endpoints.push(id);
      }
    }

    // 69 W1 (INF-F) — doublon `db` : REJETÉ seulement si les DEUX entrées sont
    // générales (recouvrement total ambigu). Générale + ciblée = déterministe
    // (spécifique prime — resolvePolicyForInstance) ; ciblée + ciblée = le
    // recouvrement d'ids est rejeté en fin de normalisation.
    if (seenDbs.has(o.db) && seenDbs.get(o.db) === false && endpoints === undefined) {
      return { error: `${at} : \`db\` « ${o.db} » en DOUBLE` };
    }
    if (endpoints === undefined) seenDbs.set(o.db, false);

    // --- schedule (68 W1 : cron ACCEPTÉ + expression validée) -------------------
    let schedule: BackupPolicySchedule;
    if (typeof o.schedule !== 'string' || !BACKUP_POLICY_SCHEDULES.includes(o.schedule as BackupPolicySchedule)) {
      return { error: `${at} : \`schedule\` doit être un de : ${BACKUP_POLICY_SCHEDULES.join(', ')}` };
    }
    schedule = o.schedule as BackupPolicySchedule;

    // --- cron (68 W1 — requis + valide si schedule=cron ; RETIRÉ sinon) ---------
    let cron: string | undefined;
    if (schedule === 'cron') {
      if (typeof o.cron !== 'string' || o.cron.trim().length === 0) {
        return { error: `${at} : \`cron\` requis (expression 5 champs) pour schedule=cron` };
      }
      const cp = parseCron(o.cron);
      if (cp.error) return { error: `${at} : \`cron\` invalide : ${cp.error}` };
      cron = o.cron.trim();
    }

    // --- time (HH:MM, heure locale serveur — D13 ; placeholder si cron) ---------
    let time: string;
    if (typeof o.time !== 'string' || !BACKUP_POLICY_TIME_RE.test(o.time)) {
      if (schedule === 'cron') time = '00:00'; // placeholder inutilisé (l'expr porte l'heure)
      else return { error: `${at} : \`time\` requis au format HH:MM (00:00-23:59, heure locale serveur)` };
    } else {
      time = o.time;
    }

    // --- weekday (requis si weekly, retiré si daily) ---------------------------
    let weekday: number | undefined;
    if (schedule === 'cron') weekday = undefined; // 68 W1 — porte l'expr cron
    else if (schedule === 'weekly') {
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

    // --- ranges (68 W2 — add-only ; forme bornée, clés = noms de tables) -------
    let ranges: Record<string, BackupPolicyRange> | undefined;
    if (o.ranges !== undefined && o.ranges !== null) {
      if (typeof o.ranges !== 'object' || Array.isArray(o.ranges)) {
        return { error: `${at} : \`ranges\` doit être un objet { table: { from, to } }` };
      }
      ranges = {};
      for (const [tbl, r] of Object.entries(o.ranges as Record<string, unknown>)) {
        if (typeof tbl !== 'string' || !BACKUP_POLICY_TABLE_RE.test(tbl)) {
          return { error: `${at} : \`ranges\` : nom de table invalide (${tbl})` };
        }
        const rr = (typeof r === 'object' && r !== null ? r : {}) as { from?: unknown; to?: unknown };
        const rf = rr.from === undefined || rr.from === null ? null : Number(rr.from);
        const rt = rr.to === undefined || rr.to === null ? null : Number(rr.to);
        if (rf !== null && (!Number.isFinite(rf) || rf < 0)) return { error: `${at} : \`ranges[${tbl}].from\` doit être un epoch secondes ≥ 0` };
        if (rt !== null && (!Number.isFinite(rt) || rt < 0)) return { error: `${at} : \`ranges[${tbl}].to\` doit être un epoch secondes ≥ 0` };
        if (rf !== null && rt !== null && rt <= rf) return { error: `${at} : \`ranges[${tbl}].to\` doit être > \`from\`` };
        ranges[tbl] = { from: rf, to: rt };
      }
      if (Object.keys(ranges).length === 0) ranges = undefined;
    }

    entries.push({
      db: o.db,
      schedule,
      ...(cron !== undefined ? { cron } : {}), // 68 W1 — add-only
      time,
      ...(weekday !== undefined ? { weekday } : {}),
      ...(keep !== undefined ? { keep } : {}),
      ...(tables !== undefined ? { tables } : {}),
      ...(ranges !== undefined ? { ranges } : {}), // 68 W2 — add-only
      ...(endpoints !== undefined ? { endpoints } : {}), // 69 W1 — add-only
      enabled: o.enabled === undefined ? true : o.enabled,
    });
  }
  // 69 W1 (INF-F) — anti-ambiguïté même db : deux entrées SANS endpoints
  // (recouvrement total) OU endpoints qui se recouvrent → coverage floue.
  const byDb = new Map<string, BackupPolicyEntry[]>();
  for (const e of entries) byDb.set(e.db, [...(byDb.get(e.db) ?? []), e]);
  for (const [db, list] of byDb) {
    if (list.length < 2) continue;
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i].endpoints ?? [];
        const b = list[j].endpoints ?? [];
        if (a.some((id) => b.includes(id))) {
          return { error: `entrée « ${db} » : \`endpoints\` en DOUBLE entre deux politiques (instance couverte deux fois)` };
        }
      }
    }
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
/**
 * 68 W1 — parse UN champ cron (numérique uniquement) : étoile seule, `n`, `a-b`,
 * étole-pas (`star/s`), `a-b/s`, `n/s` (n..max), listes virgules. Erreur sinon.
 */
export function parseCronField(part: string, min: number, max: number): { error?: string; set?: Set<number> } {
  const set = new Set<number>();
  for (const piece of part.split(',')) {
    const p = piece.trim();
    if (p.length === 0) return { error: `segment vide dans « ${part} »` };
    const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(p);
    if (!m) return { error: `segment invalide : « ${p} »` };
    const step = m[2] === undefined ? 1 : Number(m[2]);
    if (step < 1) return { error: `pas invalide : « ${p} »` };
    let lo = min;
    let hi = max;
    if (m[1] !== '*') {
      const [a, b] = m[1].split('-').map(Number);
      lo = a;
      hi = b === undefined ? (m[2] !== undefined ? max : a) : b;
      if (a < min || hi > max || hi < lo) return { error: `hors bornes [${min}-${max}] : « ${p} »` };
    }
    for (let v = lo; v <= hi; v += step) set.add(v);
  }
  return { set };
}

/** Champs cron parsés (sets 0-based ; dow 0=dimanche..6=samedi). */
export interface CronFields {
  minute: Set<number>;
  hour: Set<number>;
  dom: Set<number>;
  mon: Set<number>;
  dow: Set<number>;
  /** true si le champ n'est pas `*` — règle Vixie dom/dow OR quand les DEUX restreints. */
  domRestricted: boolean;
  dowRestricted: boolean;
}

/** 68 W1 — parse une expression cron 5 champs (minute heure dom mon dow). */
export function parseCron(expr: string): { error?: string } & Partial<CronFields> {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return { error: 'cron : 5 champs attendus (minute heure jour mois jourSemaine)' };
  const minute = parseCronField(parts[0], 0, 59);
  if (minute.error) return { error: `cron minute : ${minute.error}` };
  const hour = parseCronField(parts[1], 0, 23);
  if (hour.error) return { error: `cron heure : ${hour.error}` };
  const dom = parseCronField(parts[2], 1, 31);
  if (dom.error) return { error: `cron jour : ${dom.error}` };
  const mon = parseCronField(parts[3], 1, 12);
  if (mon.error) return { error: `cron mois : ${mon.error}` };
  const dow = parseCronField(parts[4], 0, 7);
  if (dow.error) return { error: `cron jourSemaine : ${dow.error}` };
  const dowSet = dow.set as Set<number>;
  if (dowSet.has(7)) {
    dowSet.delete(7); // 7 = dimanche ≡ 0 (Vixie)
    dowSet.add(0);
  }
  return {
    minute: minute.set,
    hour: hour.set,
    dom: dom.set,
    mon: mon.set,
    dow: dowSet,
    domRestricted: parts[2] !== '*',
    dowRestricted: parts[4] !== '*',
  };
}

/**
 * 68 W1 — prochaine occurrence STRICTEMENT > fromMs (heure LOCALE serveur, même
 * convention que daily/weekly D13). Balayage minute par minute borné à 366 j ;
 * null si inatteignable. Règle Vixie : dom ET dow restreints → OR, sinon AND.
 */
export function nextCronAfter(expr: string, fromMs: number): number | null {
  const p = parseCron(expr);
  if (p.error || p.minute == null || p.hour == null || p.dom == null || p.mon == null || p.dow == null) {
    return null;
  }
  const d = new Date(fromMs);
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);
  const limit = fromMs + 366 * DAY_MS;
  while (d.getTime() <= limit) {
    const jsDow = d.getDay(); // 0=dim..6=sam ≡ set dow
    const domOk = p.dom.has(d.getDate());
    const dowOk = p.dow.has(jsDow);
    const dayOk = p.domRestricted && p.dowRestricted ? domOk || dowOk : domOk && dowOk;
    if (dayOk && p.mon.has(d.getMonth() + 1) && p.hour.has(d.getHours()) && p.minute.has(d.getMinutes())) {
      return d.getTime();
    }
    d.setMinutes(d.getMinutes() + 1);
  }
  return null;
}

export function nextPolicyRun(
  entry: Pick<BackupPolicyEntry, 'schedule' | 'time' | 'weekday' | 'cron'>,
  fromMs: number,
): number {
  // 68 W1 — cron : prochaine occurrence de l'expression (null = filet 24 h).
  if (entry.schedule === 'cron') {
    const t = nextCronAfter(entry.cron ?? '', fromMs);
    return t ?? fromMs + DAY_MS;
  }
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
/**
 * 68 W3 — réessai borné de la copie externe (INF-E V2) : une copie EN ÉCHEC
 * est retentée au plus {@link COPY_RETRY_MAX} fois, avec au moins
 * {@link COPY_RETRY_THROTTLE_MS} entre deux tentatives (anti-tempête si la
 * cible reste injoignable). `attempts`/`lastTryAt` sont add-only dans le
 * compagnon (absents = état historique : 1 tentative initiale, pas de suivi).
 */
export const COPY_RETRY_MAX = 3;
export const COPY_RETRY_THROTTLE_MS = 15 * 60_000;

/** true si une nouvelle tentative de copie est DÉUE (échec + sous le cap + throttle écoulé). */
export function copyRetryDue(
  copy: { ok: boolean; attempts?: number; lastTryAt?: number } | null | undefined,
  nowMs: number,
  maxAttempts: number = COPY_RETRY_MAX,
  throttleMs: number = COPY_RETRY_THROTTLE_MS,
): boolean {
  if (!copy || copy.ok) return false; // pas de copie ou copie réussie → rien à réessayer
  const attempts = copy.attempts ?? 1; // état historique (sans suivi) = 1 tentative faite
  if (attempts >= maxAttempts) return false; // cap atteint → réessai MANUEL uniquement
  if (copy.lastTryAt == null) return true; // échec initial sans horodatage → réessai immédiat
  return nowMs - copy.lastTryAt >= throttleMs;
}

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
  copy: { dir: string; at: string; ok: boolean; error?: string; attempts?: number; lastTryAt?: number } | null;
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