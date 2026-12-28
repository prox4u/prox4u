import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * 58c INV-F6 (plan 58) — config add-only des exports d'inventaire programmés
 * (`data/inventory-export-schedule.json`) : `{enabled, intervalHours, format}`,
 * défauts intégrés si le fichier est absent (pattern `audit.json`/`overcommit.json`
 * + {@link InfluxBackupConfigStore}). Hot-reload par mtime au `get()` (le poller
 * et les routes lisent la config sans redémarrage).
 */
export const INV_EXPORT_FORMATS = ['csv', 'json', 'xls'] as const;
export type InvExportFormat = (typeof INV_EXPORT_FORMATS)[number];

export interface InvExportSchedule {
  /** false = planificateur inactif (l'intervalle reste conservé). */
  enabled: boolean;
  /** heures entre deux exports automatiques (1–720). */
  intervalHours: number;
  format: InvExportFormat;
}

/** Défauts intégrés (fichier absent) — add-only strict. */
export const INV_EXPORT_DEFAULTS: InvExportSchedule = { enabled: false, intervalHours: 24, format: 'csv' };
/** Bornes de l'intervalle (heures). */
export const INV_EXPORT_MAX_INTERVAL_HOURS = 720;
/** Conservation des artefacts dans `data/inventory-exports/` (les plus anciens purgés). */
export const INV_EXPORT_KEEP = 10;

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.floor(v) : Number.NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function normFormat(v: unknown, fallback: InvExportFormat): InvExportFormat {
  return typeof v === 'string' && (INV_EXPORT_FORMATS as readonly string[]).includes(v) ? (v as InvExportFormat) : fallback;
}

interface ScheduleFile {
  enabled?: unknown;
  intervalHours?: unknown;
  format?: unknown;
}

export class InventoryExportScheduleStore {
  private file: InvExportSchedule = { ...INV_EXPORT_DEFAULTS };
  private lastMtimeMs = -1;

  constructor(
    private filePath: string,
    private logger: Pick<Console, 'info' | 'warn' | 'error'> = console,
  ) {}

  /** Charge (ou crée depuis les défauts). Fail-fast si le fichier est corrompu. */
  init(): void {
    this.reload();
    if (!existsSync(this.filePath)) {
      mkdirSync(path.dirname(this.filePath), { recursive: true });
      this.persist();
      this.logger.info(
        `exports programmés inventaire : ${this.file.enabled ? `toutes les ${this.file.intervalHours} h` : 'DÉSACTIVÉS'} (${this.file.format})`,
      );
    }
  }

  /** Config courante — rechargée si le fichier a changé sur disque (mtime). */
  get(): InvExportSchedule {
    if (existsSync(this.filePath)) {
      const m = statSync(this.filePath).mtimeMs;
      if (m !== this.lastMtimeMs) this.reload();
    }
    return { ...this.file };
  }

  /** Mise à jour admin (clamp + écriture atomique tmp → rename). */
  set(patch: Partial<InvExportSchedule>): InvExportSchedule {
    const cur = this.file;
    this.file = {
      enabled: patch.enabled === undefined ? cur.enabled : patch.enabled === true,
      intervalHours: clampInt(patch.intervalHours, 1, INV_EXPORT_MAX_INTERVAL_HOURS, cur.intervalHours),
      format: normFormat(patch.format, cur.format),
    };
    this.persist();
    this.logger.info(
      `exports programmés inventaire : ${this.file.enabled ? `toutes les ${this.file.intervalHours} h` : 'DÉSACTIVÉS'} (${this.file.format})`,
    );
    return { ...this.file };
  }

  private reload(): void {
    if (!existsSync(this.filePath)) return;
    this.lastMtimeMs = statSync(this.filePath).mtimeMs;
    let raw: string;
    try {
      raw = readFileSync(this.filePath, 'utf8');
    } catch (err) {
      throw new Error(`data/inventory-export-schedule.json illisible : ${(err as Error).message}`);
    }
    let data: ScheduleFile;
    try {
      data = JSON.parse(raw) as ScheduleFile;
    } catch (err) {
      throw new Error(`data/inventory-export-schedule.json invalide (JSON) : ${(err as Error).message}`);
    }
    if (typeof data !== 'object' || data === null) {
      throw new Error('data/inventory-export-schedule.json invalide : objet attendu');
    }
    this.file = {
      enabled: data.enabled === undefined ? INV_EXPORT_DEFAULTS.enabled : data.enabled === true,
      intervalHours: clampInt(data.intervalHours, 1, INV_EXPORT_MAX_INTERVAL_HOURS, INV_EXPORT_DEFAULTS.intervalHours),
      format: normFormat(data.format, INV_EXPORT_DEFAULTS.format),
    };
  }

  private persist(): void {
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.file, null, 2), 'utf8');
    renameSync(tmp, this.filePath);
  }
}