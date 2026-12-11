import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { computeUptimePct, type StatusMaintenance, type StatusUptimeDay } from '@prox4u/shared';

/**
 * Store de la status page publique (piste H3, GitHub #58) : un seul fichier
 * data/status-page.json (gitignoré, chmod 600, écriture atomique tmp → rename),
 * cache en mémoire. Mêmes garanties que data/notify-channels.json.
 *
 * Format : { version: 1, enabled, key?, maintenance, uptime }.
 *
 * `key` est un secret : JAMAIS exposée en clair par l'API après génération
 * (affichée UNE fois à la création/régénération, masquée à la relecture —
 * pattern secrets NSCA #42 / notify A1).
 *
 * Uptime : accumulation en mémoire par endpoint {jour → {ticks, upTicks}},
 * flush THROTTLED (60 s max) — le tick poller (5 s) ne touche pas le disque.
 * Purge des jours au-delà de UPTIME_RETENTION_DAYS (30 j) à chaque flush.
 */

const UPTIME_RETENTION_DAYS = 30;
const FLUSH_INTERVAL_MS = 60_000;

interface StatusPageFile {
  version: 1;
  enabled: boolean;
  /** clé d'accès publique (hex 32) — absente si jamais générée. */
  key?: string;
  maintenance: StatusMaintenance;
  /** endpointId → jour ISO (YYYY-MM-DD) → comptage. */
  uptime: Record<string, Record<string, StatusUptimeDay>>;
}

/** Vue admin sanitisée (jamais la clé en clair). */
export interface StatusPageAdminView {
  enabled: boolean;
  keySet: boolean;
  /** 4 derniers caractères de la clé (reconnaissance), null si absente. */
  keyMasked: string | null;
  maintenance: StatusMaintenance;
  /** uptime % 30 j par endpoint (null si pas encore de données). */
  uptime30d: Record<string, number | null>;
}

function defaultFile(): StatusPageFile {
  return { version: 1, enabled: false, maintenance: { active: false, message: '' }, uptime: {} };
}

/** Jour ISO (UTC) — clé de la map uptime. */
export function dayKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export class StatusPageStore {
  private file: StatusPageFile = defaultFile();
  /** accumulation en mémoire (non flushée) — endpointId → jour → comptage. */
  private pending: Record<string, Record<string, StatusUptimeDay>> = {};
  /** dernier flush (throttle 60 s — initialisé à la construction). */
  private lastFlush = Date.now();

  constructor(
    private filePath: string,
    private logger: Pick<Console, 'warn'>,
  ) {}

  init(): void {
    try {
      if (existsSync(this.filePath)) {
        this.file = { ...defaultFile(), ...(JSON.parse(readFileSync(this.filePath, 'utf8')) as StatusPageFile) };
        if (!this.file.maintenance) this.file.maintenance = { active: false, message: '' };
      } else {
        this.save();
      }
      this.purgeAged(Date.now());
    } catch (err) {
      this.logger.warn(`status-page : chargement impossible (${(err as Error).message}) — défauts`);
      this.file = defaultFile();
    }
  }

  private save(): void {
    try {
      mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.file, null, 2), 'utf8');
      chmodSync(tmp, 0o600);
      renameSync(tmp, this.filePath);
    } catch (err) {
      this.logger.warn(`status-page : écriture impossible : ${(err as Error).message}`);
    }
  }

  get(): StatusPageFile {
    return this.file;
  }

  /** Vue admin sanitisée (clé masquée — jamais de clair). */
  adminView(): StatusPageAdminView {
    return {
      enabled: this.file.enabled,
      keySet: this.file.key != null && this.file.key !== '',
      keyMasked: this.file.key ? `••••${this.file.key.slice(-4)}` : null,
      maintenance: { ...this.file.maintenance },
      uptime30d: Object.fromEntries(
        Object.entries(this.file.uptime).map(([id, days]) => [id, computeUptimePct(days)]),
      ),
    };
  }

  /** Bascule activation + maintenance. Retourne la clé SI elle vient d'être générée. */
  update(patch: { enabled?: boolean; maintenance?: Partial<StatusMaintenance>; regenerateKey?: boolean }): string | null {
    let newKey: string | null = null;
    if (patch.enabled != null) this.file.enabled = patch.enabled;
    if (patch.maintenance) {
      this.file.maintenance = {
        active: patch.maintenance.active ?? this.file.maintenance.active,
        message: patch.maintenance.message ?? this.file.maintenance.message,
      };
    }
    if (patch.regenerateKey) {
      newKey = randomBytes(16).toString('hex'); // 32 caractères hex
      this.file.key = newKey;
    }
    this.save();
    return newKey;
  }

  /**
   * Accumule un tick poller (fire-and-forget, jamais d'exception). Flush
   * throttled 60 s + purge 30 j — le tick (5 s) ne touche pas le disque.
   */
  recordTick(endpointId: string, ok: boolean, nowMs = Date.now()): void {
    try {
      const byEndpoint = (this.pending[endpointId] ??= {});
      const day = (byEndpoint[dayKey(nowMs)] ??= { ticks: 0, upTicks: 0 });
      day.ticks += 1;
      if (ok) day.upTicks += 1;
      if (nowMs - this.lastFlush >= FLUSH_INTERVAL_MS) this.flush(nowMs);
    } catch {
      /* jamais d'exception depuis le poller */
    }
  }

  /** Fusionne l'accumulation mémoire dans le fichier + purge 30 j + flush. */
  flush(nowMs = Date.now()): void {
    this.lastFlush = nowMs;
    if (Object.keys(this.pending).length > 0) {
      for (const [id, days] of Object.entries(this.pending)) {
        const target = (this.file.uptime[id] ??= {});
        for (const [day, c] of Object.entries(days)) {
          const cur = (target[day] ??= { ticks: 0, upTicks: 0 });
          cur.ticks += c.ticks;
          cur.upTicks += c.upTicks;
        }
      }
      this.pending = {};
      this.purgeAged(nowMs);
      this.save();
    }
  }

  /** Uptime % 30 j d'un endpoint (null si pas encore de données). */
  uptimePct(endpointId: string): number | null {
    return computeUptimePct(this.file.uptime[endpointId]);
  }

  private purgeAged(nowMs: number): void {
    const cutoff = dayKey(nowMs - UPTIME_RETENTION_DAYS * 24 * 3600 * 1000);
    for (const [id, days] of Object.entries(this.file.uptime)) {
      for (const day of Object.keys(days)) {
        if (day < cutoff) delete days[day];
      }
      if (Object.keys(days).length === 0) delete this.file.uptime[id];
    }
  }
}