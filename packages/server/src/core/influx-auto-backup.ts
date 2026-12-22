import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { AppContext } from './poller.js';
import { shardClientsWithIds } from './influx-shards.js';
import type { InfluxArchiver } from './influx-archiver.js';

/**
 * Chantier 31 lot 4a — sauvegardes AUTOMATIQUES d'InfluxDB.
 *
 * Objectif : minimiser la fenêtre de perte en cas de WAL corrompu (la carte
 * « Réparation & redémarrage » met les WAL en quarantaine SANS les réinjecter —
 * les données entre la dernière sauvegarde et le crash sont perdues). Un cycle
 * sauvegarde CHAQUE instance (globale + shards, `shardClientsWithIds`) × ses
 * bases raw/agg/rrd via `InfluxArchiver.backupDatabase` (manifeste `auto: true`),
 * puis purge les auto-sauvegardes au-delà de `keepPerDb` par (instance, base) —
 * les sauvegardes MANUELLES ne sont jamais purgées.
 *
 * Config : data/influx-backup.json (store atomique, pattern InfluxShardStore),
 * initialisé depuis l'env (INFLUX_BACKUP_INTERVAL_HOURS / INFLUX_BACKUP_KEEP_PER_DB)
 * puis édité par la page admin (GET/PUT /api/admin/influx-backup — lot 4b).
 *
 * Programmation : setTimeout re-chainé (reschedule à chaque PUT) ; rattrapage au
 * démarrage si le dernier run (persisté `lastRunAt`) a dépassé l'intervalle →
 * premier cycle sous 60 s (pas d'attente de 24 h après un redémarrage).
 */

export interface InfluxBackupConfig {
  /** false = planificateur inactif (l'intervalle reste conservé). */
  enabled: boolean;
  /** Intervalle entre cycles (heures, 1–720). */
  intervalHours: number;
  /** Nombre d'auto-sauvegardes conservées par (instance, base) — la purge ne touche QUE les auto. */
  keepPerDb: number;
}

/** État exposé aux routes (GET /api/influxdb + GET /api/admin/influx-backup). */
export interface InfluxAutoBackupState {
  enabled: boolean;
  intervalHours: number;
  keepPerDb: number;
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
    defaults: { intervalHours: number; keepPerDb: number },
  ) {
    const interval = clampInt(defaults.intervalHours, 0, MAX_INTERVAL_HOURS, 24);
    this.file = {
      enabled: interval > 0,
      intervalHours: interval > 0 ? interval : 24,
      keepPerDb: clampInt(defaults.keepPerDb, 1, MAX_KEEP, 7),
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
      this.file = {
        enabled: data.enabled === undefined ? true : assertBool(data.enabled, 'enabled'),
        intervalHours:
          data.intervalHours === undefined ? this.file.intervalHours : clampInt(data.intervalHours, 1, MAX_INTERVAL_HOURS, this.file.intervalHours),
        keepPerDb: data.keepPerDb === undefined ? this.file.keepPerDb : clampInt(data.keepPerDb, 1, MAX_KEEP, this.file.keepPerDb),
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
    this.file = {
      enabled: cfg.enabled,
      intervalHours: clampInt(cfg.intervalHours, 1, MAX_INTERVAL_HOURS, this.file.intervalHours),
      keepPerDb: clampInt(cfg.keepPerDb, 1, MAX_KEEP, this.file.keepPerDb),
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
// Planificateur
// ---------------------------------------------------------------------------

/** Marge de rattrapage : si le dernier run a dépassé l'intervalle → cycle sous 60 s. */
const CATCH_UP_DELAY_MS = 60_000;

/**
 * Planificateur des sauvegardes automatiques. Un seul cycle à la fois (verrou) ;
 * un échec par (instance, base) n'arrête pas les autres (tolérance partielle —
 * pattern fanOutQuery) ; la purge suit le cycle complet.
 */
export class InfluxAutoBackup {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private nextRunAt: number | null = null;
  private lastResult: { files: number; errors: string[]; pruned: number } | null = null;

  constructor(
    private ctx: AppContext,
    private archiver: InfluxArchiver,
    private store: InfluxBackupConfigStore,
  ) {}

  /** Programme le premier cycle (rattrapage si le dernier run a dépassé l'intervalle). */
  start(): void {
    this.scheduleNext();
  }

  /** Stoppe le planificateur (shutdown). */
  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.nextRunAt = null;
  }

  /** Reprogramme immédiatement (PUT admin — intervalle/activation changés). */
  reschedule(): void {
    this.scheduleNext();
  }

  getState(): InfluxAutoBackupState {
    const cfg = this.store.get();
    return {
      ...cfg,
      running: this.running,
      // Process courant d'abord (détail complet), sinon horodatage persisté.
      lastRunAt: this.lastResultAtMs != null ? new Date(this.lastResultAtMs).toISOString() : this.store.getLastRunAt(),
      nextRunAt: this.nextRunAt,
      lastResult: this.lastResult,
    };
  }

  /**
   * Un cycle complet : chaque instance (globale + shards) × ses bases
   * raw/agg/rrd → backupDatabase (auto) ; puis purge keepPerDb. Ne lève jamais
   * (les erreurs par cible sont collectées dans lastResult.errors).
   */
  async runCycle(): Promise<void> {
    if (this.running) return;
    const cfg = this.store.get();
    if (!cfg.enabled || cfg.intervalHours < 1) return; // désactivé → no-op
    if (!this.ctx.influx?.enabled) return; // client influx désactivé (INFLUX_TOKEN vide)
    this.running = true;
    const files: string[] = [];
    const errors: string[] = [];
    try {
      for (const { client, endpointId } of shardClientsWithIds(this.ctx)) {
        // Dédoublonnage : un shard peut hériter des noms de bases globaux.
        const dbs = [...new Set([client.rawDb, client.aggDb, client.rrdDb])];
        for (const db of dbs) {
          try {
            const r = await this.archiver.backupDatabase(db, { client, auto: true, endpointId });
            files.push(r.file);
          } catch (err) {
            errors.push(`${endpointId ?? 'global'}/${db} : ${(err as Error).message}`.slice(0, 200));
          }
        }
      }
      let pruned = 0;
      try {
        pruned = this.archiver.pruneAutoBackups(cfg.keepPerDb).deleted.length;
      } catch (err) {
        errors.push(`purge : ${(err as Error).message}`.slice(0, 200));
      }
      const at = new Date().toISOString();
      this.lastResult = { files: files.length, errors, pruned };
      this.store.setLastRunAt(at);
      this.ctx.logger.info(
        `sauvegarde auto InfluxDB : ${files.length} backup(s)${errors.length > 0 ? `, ${errors.length} erreur(s)` : ''}${pruned > 0 ? `, ${pruned} purge(s)` : ''}`,
      );
      if (errors.length > 0) this.ctx.logger.warn(`sauvegarde auto InfluxDB : ${errors.join(' | ')}`);
    } finally {
      this.running = false;
    }
  }

  /** Horodatage interne du dernier cycle (epoch ms) — null si jamais tourné dans ce process. */
  private lastResultAtMs: number | null = null;

  private scheduleNext(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.nextRunAt = null;
    const cfg = this.store.get();
    if (!cfg.enabled || cfg.intervalHours < 1) return; // désactivé → inactif
    const intervalMs = cfg.intervalHours * 3_600_000;
    // Rattrapage : dernier run (persisté) plus vieux que l'intervalle (ou jamais)
    // → premier cycle sous 60 s ; sinon au prochain échéancier.
    const lastMs = this.lastResultAtMs ?? (this.store.getLastRunAt() ? Date.parse(this.store.getLastRunAt()!) : NaN);
    const due = Number.isFinite(lastMs) ? intervalMs - (Date.now() - lastMs) : 0;
    const delay = due <= 0 ? CATCH_UP_DELAY_MS : Math.min(due, intervalMs);
    this.nextRunAt = Date.now() + delay;
    this.timer = setTimeout(() => {
      void this.runCycle()
        .catch((err: Error) => this.ctx.logger.warn(`sauvegarde auto InfluxDB : cycle en échec (${err.message})`))
        .finally(() => {
          this.lastResultAtMs = Date.now();
          this.scheduleNext();
        });
    }, delay);
    // Node : ne pas retenir l'arrêt du process pour le timer.
    this.timer.unref?.();
  }
}