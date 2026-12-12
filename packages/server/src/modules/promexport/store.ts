import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Store du token de scrape Prometheus (piste H1, GitHub #69) — pattern
 * status page (#58) : clé générée/régénérée côté admin, affichée UNE fois,
 * masquée à la relecture, jamais de clair au repos côté client.
 */
export interface PromExportFile {
  enabled: boolean;
  key: string | null;
}

export interface PromExportAdminView {
  enabled: boolean;
  keySet: boolean;
  keyMasked: string | null;
}

function defaultFile(): PromExportFile {
  return { enabled: false, key: null };
}

export class PromExportStore {
  private file: PromExportFile = defaultFile();

  constructor(
    private filePath: string,
    private logger: Pick<Console, 'warn'>,
  ) {}

  init(): void {
    try {
      if (existsSync(this.filePath)) {
        this.file = { ...defaultFile(), ...(JSON.parse(readFileSync(this.filePath, 'utf8')) as PromExportFile) };
      } else {
        this.save();
      }
    } catch (err) {
      this.logger.warn(`prom-export : chargement impossible (${(err as Error).message}) — défauts`);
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
      this.logger.warn(`prom-export : écriture impossible : ${(err as Error).message}`);
    }
  }

  get(): PromExportFile {
    return this.file;
  }

  /** Vue admin sanitisée (clé masquée — jamais de clair). */
  adminView(): PromExportAdminView {
    return {
      enabled: this.file.enabled,
      keySet: this.file.key != null && this.file.key !== '',
      keyMasked: this.file.key ? `••••${this.file.key.slice(-4)}` : null,
    };
  }

  /** Bascule activation + régénération. Retourne la clé SI elle vient d'être générée. */
  update(patch: { enabled?: boolean; regenerateKey?: boolean }): string | null {
    let newKey: string | null = null;
    if (patch.enabled != null) this.file.enabled = patch.enabled;
    if (patch.regenerateKey === true) {
      this.file.key = randomBytes(16).toString('hex'); // 32 hex — pattern #58
      newKey = this.file.key;
    }
    this.save();
    return newKey;
  }
}