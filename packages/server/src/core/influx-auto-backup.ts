import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { copyRetryDue, nextPolicyRun, resolvePolicyForInstance } from '@prox4u/shared';
import type { AppContext } from './poller.js';
import { shardClientsWithIds } from './influx-shards.js';
import type { InfluxArchiver } from './influx-archiver.js';
import { diskGuardBytes, statfsFreeBytes, type InfluxBackupPolicyStore } from './influx-backup-policy.js';
import { TaskBusyError } from './task-store.js';

/**
 * Chantier 31 lot 4a — sauvegardes AUTOMATIQUES d'InfluxDB.
 * INF-E (plan 54) — modèle « politique par base + tâches K3 » (D2/D3) :
 *
 * Objectif : minimiser la fenêtre de perte en cas de WAL corrompu (la carte
 * « Réparation & redémarrage » met les WAL en quarantaine SANS les réinjecter —
 * les données entre la dernière sauvegarde et le crash sont perdues).
 *
 * Un tick (60 s, K2 — worker uniquement) évalue les échéances PAR GROUPE
 * (instance × base) et soumet AU PLUS UNE tâche `influxdb.backup` (K3, acteur
 * dédié) : base avec entrée de politique (`data/influx-backup-policy.json`) →
 * échéance daily/weekly à heure locale ; sinon → intervalle GLOBAL
 * (`data/influx-backup.json` : `enabled` maître + `intervalHours` + `keepPerDb`
 * en repli — sémantique lot 4a conservée). La dernière sauvegarde par groupe
 * est lue sur DISQUE (manifestes compagnons — survit aux redémarrages).
 *
 * La rétention (keep count/days) et la purge ne sont plus au planificateur :
 * elles suivent chaque sauvegarde RÉUSSIE dans le handler de tâche (D3b).
 * Garde disque (D8) + backoff 30 min par groupe en échec. Les sauvegardes
 * MANUELLES ne sont jamais purgées (héritage lot 4a).
 */

export interface InfluxBackupConfig {
  /** false = planificateur inactif (l'intervalle reste conservé). */
  enabled: boolean;
  /** Intervalle entre cycles (heures, 1–720). */
  intervalHours: number;
  /** Nombre d'auto-sauvegardes conservées par (instance, base) — la purge ne touche QUE les auto. */
  keepPerDb: number;
  /**
   * INF-E (plan 54 — D4) — vérification SHA-256 + lignes APRÈS chaque sauvegarde
   * réussie (défaut false ; champ ABSENT quand inactif — forme JSON minimale).
   */
  verifyAfterBackup?: boolean;
  /**
   * INF-E (plan 54 — D5) — dossier de copie externe (repli env
   * INFLUX_BACKUP_COPY_DIR). ABSENT = fonctionnalité absente (zéro coût).
   * Toute échec de copie est NON BLOQUANT (état compagnon `copy` + warn).
   */
  copyDir?: string;
}

/** État exposé aux routes (GET /api/influxdb + GET /api/admin/influx-backup). */
export interface InfluxAutoBackupState {
  enabled: boolean;
  intervalHours: number;
  keepPerDb: number;
  /** INF-E (D4) — vérification après chaque succès (absent = désactivée). */
  verifyAfterBackup?: boolean;
  /** INF-E (D5) — dossier de copie externe (absent = désactivée). */
  copyDir?: string;
  /** Un cycle est en cours (verrou anti-réentrance). */
  running: boolean;
  /** ISO du dernier cycle terminé (mémoire du process, sinon fichier persisté). */
  lastRunAt: string | null;
  /** Epoch ms du prochain cycle programmé (null = inactif). */
  nextRunAt: number | null;
  /** Détail du dernier cycle (process courant uniquement). */
  lastResult: { files: number; errors: string[]; pruned: number } | null;
}

const MAX_INTERVAL_HOURS = 720;
const MAX_KEEP = 365;

// ---------------------------------------------------------------------------
// Store — data/influx-backup.json (gitignoré, écriture atomique, fail-fast)
// ---------------------------------------------------------------------------

interface BackupFile {
  enabled?: unknown;
  intervalHours?: unknown;
  keepPerDb?: unknown;
  lastRunAt?: unknown;
  /** INF-E (plan 54 — D4/D5) — champs add-only (absents = défauts). */
  verifyAfterBackup?: unknown;
  copyDir?: unknown;
}

/**
 * INF-E (plan 54 — D5) — normalisation du champ `copyDir` : undefined →
 * `fallback` (défaut env) ; null/'' → undefined (désactivé) ; chaîne validée
 * (bornée 4096, sans caractères de contrôle) ; type invalide → fail-fast
 * (même convention que assertBool/clampInt).
 */
function normCopyDir(v: unknown, fallback?: string): string | undefined {
  if (v === undefined) return fallback;
  if (v === null || v === '') return undefined;
  if (typeof v !== 'string') {
    throw new Error('data/influx-backup.json invalide : `copyDir` doit être une chaîne ou null');
  }
  const t = v.trim();
  if (t === '') return undefined;
  if (t.length > 4096 || /[\r\n\0]/.test(t)) {
    throw new Error('data/influx-backup.json invalide : `copyDir` invalide (bornes/caractères)');
  }
  return t;
}

/**
 * Stockage de la config des sauvegardes automatiques : un seul fichier
 * data/influx-backup.json (+ `lastRunAt` persisté pour le rattrapage au
 * démarrage). Mêmes garanties que data/influx-shards.json (cache mémoire +
 * écriture atomique tmp → rename ; corrompu = fail-fast au init()).
 */
export class InfluxBackupConfigStore {
  private file: InfluxBackupConfig;
  private lastRunAt: string | null = null;

  constructor(
    private filePath: string,
    private logger: Pick<Console, 'info' | 'warn' | 'error'>,
    /** Défauts initiaux (env) — utilisés seulement si le fichier est absent. */
    defaults: { intervalHours: number; keepPerDb: number; /** INF-E D5 — repli env INFLUX_BACKUP_COPY_DIR. */ copyDir?: string },
  ) {
    const interval = clampInt(defaults.intervalHours, 0, MAX_INTERVAL_HOURS, 24);
    const copyDir = normCopyDir(defaults.copyDir);
    this.file = {
      enabled: interval > 0,
      intervalHours: interval > 0 ? interval : 24,
      keepPerDb: clampInt(defaults.keepPerDb, 1, MAX_KEEP, 7),
      // INF-E (D4/D5) — champs ABSENTS quand inactifs (forme JSON minimale,
      // add-only strict) ; verifyAfterBackup n'a pas de repli env (défaut false).
      ...(copyDir !== undefined ? { copyDir } : {}),
    };
  }

  /** Charge (ou crée depuis les défauts env). Fail-fast si le fichier est corrompu. */
  init(): void {
    if (existsSync(this.filePath)) {
      let raw: string;
      try {
        raw = readFileSync(this.filePath, 'utf8');
      } catch (err) {
        throw new Error(`data/influx-backup.json illisible : ${(err as Error).message}`);
      }
      let data: BackupFile;
      try {
        data = JSON.parse(raw) as BackupFile;
      } catch (err) {
        throw new Error(`data/influx-backup.json invalide (JSON) : ${(err as Error).message}`);
      }
      if (typeof data !== 'object' || data === null) {
        throw new Error('data/influx-backup.json invalide : objet attendu');
      }
      // INF-E (D4/D5) — add-only : champs absents du fichier = défauts (verify
      // false sans repli env ; copyDir repli env du constructeur). Type invalide
      // = fail-fast (convention du store).
      const verifyAfterBackup =
        data.verifyAfterBackup === undefined ? undefined : assertBool(data.verifyAfterBackup, 'verifyAfterBackup');
      const copyDir = normCopyDir(data.copyDir, this.file.copyDir);
      this.file = {
        enabled: data.enabled === undefined ? true : assertBool(data.enabled, 'enabled'),
        intervalHours:
          data.intervalHours === undefined ? this.file.intervalHours : clampInt(data.intervalHours, 1, MAX_INTERVAL_HOURS, this.file.intervalHours),
        keepPerDb: data.keepPerDb === undefined ? this.file.keepPerDb : clampInt(data.keepPerDb, 1, MAX_KEEP, this.file.keepPerDb),
        ...(verifyAfterBackup !== undefined ? { verifyAfterBackup } : {}),
        ...(copyDir !== undefined ? { copyDir } : {}),
      };
      this.lastRunAt = typeof data.lastRunAt === 'string' && data.lastRunAt !== '' ? data.lastRunAt : null;
      this.logger.info(
        `sauvegarde auto InfluxDB : ${this.file.enabled ? `toutes les ${this.file.intervalHours} h` : 'DÉSACTIVÉE'} (conservation ${this.file.keepPerDb}/base)`,
      );
      return;
    }
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    this.persist();
    this.logger.info(
      `sauvegarde auto InfluxDB : data/influx-backup.json créé (${this.file.enabled ? `toutes les ${this.file.intervalHours} h` : 'désactivé'}, conservation ${this.file.keepPerDb}/base)`,
    );
  }

  /** Config courante (copie — l'appelant ne peut pas muter le cache). */
  get(): InfluxBackupConfig {
    return { ...this.file };
  }

  /** Remplace la config (PUT admin) + persiste. */
  set(cfg: InfluxBackupConfig): void {
    // INF-E (D4/D5) — add-only : les nouveaux champs ne sont écrits que s'ils
    // sont actifs (forme JSON minimale ; undefined = défaut absent).
    const copyDir = normCopyDir(cfg.copyDir);
    this.file = {
      enabled: cfg.enabled,
      intervalHours: clampInt(cfg.intervalHours, 1, MAX_INTERVAL_HOURS, this.file.intervalHours),
      keepPerDb: clampInt(cfg.keepPerDb, 1, MAX_KEEP, this.file.keepPerDb),
      ...(cfg.verifyAfterBackup !== undefined ? { verifyAfterBackup: cfg.verifyAfterBackup } : {}),
      ...(copyDir !== undefined ? { copyDir } : {}),
    };
    this.persist();
  }

  /** ISO du dernier cycle (persisté — survit aux redémarrages) ou null. */
  getLastRunAt(): string | null {
    return this.lastRunAt;
  }

  /** Persiste l'horodatage du dernier cycle terminé. */
  setLastRunAt(iso: string): void {
    this.lastRunAt = iso;
    this.persist();
  }

  /** Chemin du fichier (exposé par la route admin — pattern health-backup). */
  getPath(): string {
    return this.filePath;
  }

  private persist(): void {
    const payload: BackupFile = { ...this.file, ...(this.lastRunAt ? { lastRunAt: this.lastRunAt } : {}) };
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    renameSync(tmp, this.filePath);
  }
}

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  const n = typeof v === 'number' ? v : Number.parseInt(String(v ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function assertBool(v: unknown, field: string): boolean {
  if (typeof v !== 'boolean') throw new Error(`data/influx-backup.json invalide : \`${field}\` doit être un booléen`);
  return v;
}

// ---------------------------------------------------------------------------
// Planificateur (INF-E plan 54 — modèle « tick 60 s + tâches K3 », D3)
// ---------------------------------------------------------------------------

/** Acteur des tâches soumises par le planificateur (distinction manuelles). */
export const AUTO_BACKUP_ACTOR = 'influx-backup-policy';

/** Tick fixe : évaluation des échéances par groupe (rattrapage naturel — un groupe
 *  échu est soumis au premier tick ; un échec → backoff {@link RETRY_BACKOFF_MS}). */
const TICK_MS = 60_000;

/** Backoff entre deux tentatives pour un MÊME groupe en échec (mémoire process —
 *  au redémarrage, une nouvelle tentative immédiate est possible : acceptable). */
const RETRY_BACKOFF_MS = 30 * 60_000;

function fmtGiB(bytes: number): string {
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GiB`;
}

/**
 * Planificateur des sauvegardes automatiques (K2 — démarré uniquement en
 * worker). Un tick toutes les 60 s évalue les échéANCES PAR GROUPE
 * (instance × base) et soumet AU PLUS UNE tâche de sauvegarde (verrou K3 « une
 * tâche à la fois » — `TaskBusyError` reportée au tick suivant) :
 * - base AVEC entrée de politique (D2) → échéance = `nextPolicyRun` (daily/weekly,
 *   heure locale serveur — D13) depuis la dernière sauvegarde auto réussie ;
 * - base SANS entrée → intervalle GLOBAL (`intervalHours`) depuis sa dernière
 *   sauvegarde auto réussie (sémantique lot 4a, par groupe) ;
 * - jamais sauvegardée → échéance immédiate (rattrapage au démarrage conservé) ;
 * - la dernière sauvegarde par groupe est LUE SUR DISQUE (manifestes compagnons —
 *  source de vérité, survit aux redémarrages, aucun nouvel état à persister).
 *
 * Garde disque (D8) avant soumission ; rétention/vérification/copie = APRÈS le
 * succès, dans le handler de tâche (D3b/D4/D5 — commit ③). Ne lève jamais.
 */
export class InfluxAutoBackup {
  private timer: NodeJS.Timeout | null = null;
  private nextRunAt: number | null = null;
  private lastResult: { files: number; errors: string[]; pruned: number } | null = null;
  /** Horodatage interne du dernier cycle (epoch ms) — null si jamais tourné dans ce process. */
  private lastResultAtMs: number | null = null;
  /** groupKey → epoch ms de la dernière soumission/échec (backoff — mémoire process). */
  private lastAttemptAt = new Map<string, number>();
  /** groupKey → message de la garde disque (carte « Sauvegardes » — commit ④). */
  private guardErrors = new Map<string, string>();

  constructor(
    private ctx: AppContext,
    private archiver: InfluxArchiver,
    private store: InfluxBackupConfigStore,
    /** INF-E (plan 54 — D2) — politique par base ; absent = toutes les bases en intervalle global. */
    private policyStore?: InfluxBackupPolicyStore,
    /** Mesure d'espace libre injectable (tests) — défaut {@link statfsFreeBytes}. */
    private freeBytes: (dir: string) => number | null = statfsFreeBytes,
  ) {}

  /** Programme le premier tick (≤ 60 s — rattrapage des groupes échus). */
  start(): void {
    this.scheduleNext();
  }

  /** Stoppe le planificateur (shutdown). */
  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.nextRunAt = null;
  }

  /** Reprogramme immédiatement (PUT admin — intervalle/activation/politique changés). */
  reschedule(): void {
    this.scheduleNext();
  }

  getState(): InfluxAutoBackupState {
    const cfg = this.store.get();
    return {
      ...cfg,
      // « Cycle en cours » = une tâche de sauvegarde SOUMISE PAR LE PLANIFICATEUR
      // est active (acteur dédié — les manuelles ne le sont pas).
      running: this.isActiveSchedulerTask(),
      // Process courant d'abord (détail complet), sinon horodatage persisté.
      lastRunAt: this.lastResultAtMs != null ? new Date(this.lastResultAtMs).toISOString() : this.store.getLastRunAt(),
      nextRunAt: this.nextRunAt,
      lastResult: this.lastResult,
    };
  }

  /** Erreurs de garde disque par groupe (carte — commit ④). Lecture seule. */
  getGuardErrors(): ReadonlyMap<string, string> {
    return this.guardErrors;
  }

  private isActiveSchedulerTask(): boolean {
    const active = this.ctx.tasks?.activeTask?.() ?? null;
    return active != null && active.kind === 'influxdb.backup' && active.actor === AUTO_BACKUP_ACTOR;
  }

  /**
   * Un tick : évalue les échéances par groupe et soumet AU PLUS UNE tâche
   * (`influxdb.backup`, acteur {@link AUTO_BACKUP_ACTOR}). PUBLIC pour les
   * tests (+ éventuelle route admin « évaluer les échéances maintenant »).
   * Ne lève jamais (les erreurs par groupe sont collectées dans `lastResult.errors`).
   */
  runTick(): void {
    const cfg = this.store.get();
    if (!cfg.enabled || cfg.intervalHours < 1) return; // désactivé → no-op
    if (!this.ctx.influx?.enabled) return; // client influx désactivé (INFLUX_TOKEN vide)
    const runner = this.ctx.tasksRunner;
    if (!runner?.isStarted()) return; // K2 — rôle edge / runner pas encore démarré
    const now = Date.now();
    // Dernière sauvegarde AUTO par groupe — manifestes sur DISQUE (source de
    // vérité, survit aux redémarrages). listBackups ne lève jamais.
    const lastByGroup = new Map<string, { createdAtMs: number; size: number; file: string; copy?: { ok: boolean; attempts?: number; lastTryAt?: number } }>();
    for (const b of this.archiver.listBackups()) {
      if (b.auto !== true) continue; // manuelles/importées → hors planificateur
      const key = `${b.endpointId ?? ''}|${b.db}`;
      const t = Date.parse(b.createdAt);
      const createdAtMs = Number.isFinite(t) ? t : 0;
      const cur = lastByGroup.get(key);
      if (!cur || createdAtMs > cur.createdAtMs) lastByGroup.set(key, { createdAtMs, size: b.size, file: b.file, copy: b.copy });
    }
    // 69 W1 (INF-F) — politique EFFECTIVE par groupe (instance × base) : les
    // entrées portent `endpoints` (ids shards) — absentes = toutes instances.
    const policyEntries = this.policyStore?.get() ?? [];
    const intervalMs = cfg.intervalHours * 3_600_000;
    const errors: string[] = [];
    let submitted = 0;

    outer: for (const { client, endpointId } of shardClientsWithIds(this.ctx)) {
      // Dédoublonnage : un shard peut hériter des noms de bases globaux.
      const dbs = [...new Set([client.rawDb, client.aggDb, client.rrdDb])];
      for (const db of dbs) {
        const key = `${endpointId ?? ''}|${db}`;
        const entry = resolvePolicyForInstance(policyEntries, db, endpointId);
        const last = lastByGroup.get(key);
        // Échéance (D2/D3) : politique → nextPolicyRun ; global → intervalle
        // depuis la dernière réussite ; jamais sauvegardée → immédiate (rattrapage).
        const due =
          last == null
            ? true
            : entry
              ? now >= nextPolicyRun(entry, last.createdAtMs)
              : now - last.createdAtMs >= intervalMs;
        if (!due) continue;
        // Backoff : échec/garde récente → pas de tempête de retries (30 min).
        const la = this.lastAttemptAt.get(key);
        if (la != null && now - la < RETRY_BACKOFF_MS) continue;
        // Garde disque (D8) : groupe SAUTÉ (pas de tâche en échec — pas de spam).
        const free = this.freeBytes(this.ctx.config.influx.backupDir);
        if (free != null) {
          const guard = diskGuardBytes(last?.size);
          if (free < guard) {
            this.lastAttemptAt.set(key, now);
            const msg = `espace disque insuffisant (${fmtGiB(free)} libres < ${fmtGiB(guard)} requis)`;
            this.guardErrors.set(key, msg);
            errors.push(`${endpointId ?? 'global'}/${db} : ${msg}`.slice(0, 200));
            this.ctx.logger.warn(`sauvegarde auto InfluxDB : ${endpointId ?? 'global'}/${db} — ${msg}`);
            continue;
          }
        }
        this.guardErrors.delete(key);
        // Soumission K3 — params ADD-ONLY (le handler valide ; actor dédié).
        try {
          runner.submit(
            'influxdb.backup',
            {
              db,
              ...(endpointId ? { endpointId } : {}),
              ...(entry?.tables ? { tables: entry.tables } : {}),
              ...(entry?.ranges ? { ranges: entry.ranges } : {}), // 68 W2 — add-only
              auto: true,
            },
            AUTO_BACKUP_ACTOR,
          );
          this.lastAttemptAt.set(key, now);
          submitted++;
          this.ctx.logger.info(
            `sauvegarde auto InfluxDB : tâche soumise (${endpointId ?? 'global'}/${db}${entry ? ' — politique' : ' — intervalle global'})`,
          );
          break outer; // une tâche à la fois (verrou K3) — le tick suivant continue
        } catch (err) {
          if (err instanceof TaskBusyError) {
            // Une tâche est active (manuelle ou policy) → on reporte SANS backoff.
            errors.push(`verrou tâches occupé (${err.active.kind}) — ${endpointId ?? 'global'}/${db} reporté au tick suivant`);
            break outer;
          }
          this.lastAttemptAt.set(key, now);
          errors.push(`${endpointId ?? 'global'}/${db} : soumission en échec — ${(err as Error).message}`.slice(0, 200));
        }
      }
    }

    // 68 W3 — réessai borné des copies externes : dernière sauvegarde AUTO par
    // groupe avec copie EN ÉCHEC (attempts < cap, throttle écoulé) → tâche
    // `influxdb.backup.copy`. Seulement si AUCUNE sauvegarde n'est soumise
    // (verrou K3 — une tâche à la fois) ; occupé → tick suivant (throttle).
    if (cfg.copyDir && submitted === 0) {
      for (const last of lastByGroup.values()) {
        if (!copyRetryDue(last.copy, now)) continue;
        try {
          runner.submit('influxdb.backup.copy', { file: last.file }, AUTO_BACKUP_ACTOR);
          submitted++;
        } catch (err) {
          if (err instanceof TaskBusyError) break;
          errors.push(`réessai copie « ${last.file} » en échec — ${(err as Error).message}`.slice(0, 200));
        }
      }
    }

    if (submitted > 0 || errors.length > 0) {
      // `pruned` : la rétention est passée dans le handler de tâche (D3b) —
      // le planificateur ne purge plus (champ conservé pour la forme UI lot 4b).
      this.lastResult = { files: submitted, errors, pruned: 0 };
      if (submitted > 0) {
        this.lastResultAtMs = Date.now();
        this.store.setLastRunAt(new Date(this.lastResultAtMs).toISOString());
      }
    }
  }

  private scheduleNext(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.nextRunAt = null;
    const cfg = this.store.get();
    if (!cfg.enabled || cfg.intervalHours < 1) return; // désactivé → inactif
    // Tick FIXE 60 s : l'évaluation d'échéance se fait dans `runTick` (rattrapage
    // naturel — un groupe échu est soumis au premier tick ; inutile de dorire
    // jusqu'à l'échéance exacte, le coût d'un tick est négligeable).
    this.nextRunAt = Date.now() + TICK_MS;
    this.timer = setTimeout(() => {
      try {
        this.runTick();
      } catch (err) {
        this.ctx.logger.warn(`sauvegarde auto InfluxDB : tick en échec — ${(err as Error).message}`);
      }
      this.scheduleNext();
    }, TICK_MS);
    // Node : ne pas retenir l'arrêt du process pour le timer.
    this.timer.unref?.();
  }
}