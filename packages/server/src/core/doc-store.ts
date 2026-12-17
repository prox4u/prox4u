import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Store de documents (règle **K1**, `01-chevauchements-transverses.md` §1) :
 * tout état durable passe par un store `get/put` par document — JAMAIS de `fs`
 * direct dans une route ou un composant. Une clé de document par store.
 *
 * En mono-instance : `JsonDocStore` (un fichier `<dir>/<clé>.json` par document,
 * écriture atomique tmp → rename, chmod 600 — le pattern déjà employé par les
 * ~12 stores historiques, factorisé ici). En Kubernetes (Lot 2) : une
 * implémentation SQLite (`node:sqlite`, table `documents(key, value, updated_at)`,
 * writer unique = worker) derrière la MÊME interface — les stores migrent sans
 * changer d'API publique.
 */
export interface DocumentStore {
  /** Document par clé — `null` si absent OU illisible (l'implémentation journalise). */
  getDoc<T = unknown>(key: string): T | null;
  /** Écriture atomique (tmp → rename). Lève en cas d'échec disque. */
  putDoc(key: string, value: unknown): void;
  /** Suppression idempotente (no-op si absent). */
  deleteDoc(key: string): void;
  /** Clés présentes (option : préfixe), triées. */
  listKeys(prefix?: string): string[];
}

type Logger = Pick<Console, 'info' | 'warn' | 'error'>;

/** Clé de document → nom de fichier sûr (tout sauf [A-Za-z0-9._@-] → `_`). */
function safeKey(key: string): string {
  return key.replace(/[^A-Za-z0-9._@-]/g, '_');
}

/**
 * Implémentation JSON mono-instance de `DocumentStore`. Sémantique préservée
 * des stores historiques : fichier absent → `null` ; JSON corrompu → warn +
 * `null` (jamais de throw côté lecture) ; écriture atomique chmod 600.
 */
export class JsonDocStore implements DocumentStore {
  constructor(
    private readonly dir: string,
    private readonly logger?: Logger,
    private readonly indent: number | undefined = 2,
  ) {}

  private fileFor(key: string): string {
    return path.join(this.dir, `${safeKey(key)}.json`);
  }

  getDoc<T = unknown>(key: string): T | null {
    try {
      const file = this.fileFor(key);
      if (!existsSync(file)) return null;
      return JSON.parse(readFileSync(file, 'utf8')) as T;
    } catch (err) {
      this.logger?.warn(`doc-store « ${key} » : lecture impossible — ${(err as Error).message}`);
      return null;
    }
  }

  putDoc(key: string, value: unknown): void {
    mkdirSync(this.dir, { recursive: true });
    const file = this.fileFor(key);
    const tmp = file + '.tmp';
    writeFileSync(tmp, this.indent != null ? JSON.stringify(value, null, this.indent) : JSON.stringify(value), { mode: 0o600 });
    renameSync(tmp, file);
  }

  deleteDoc(key: string): void {
    try {
      const file = this.fileFor(key);
      if (existsSync(file)) unlinkSync(file);
    } catch (err) {
      this.logger?.warn(`doc-store « ${key} » : suppression impossible — ${(err as Error).message}`);
    }
  }

  listKeys(prefix?: string): string[] {
    try {
      if (!existsSync(this.dir)) return [];
      return readdirSync(this.dir)
        .filter((f) => f.endsWith('.json'))
        .map((f) => f.slice(0, -'.json'.length))
        .filter((k) => prefix == null || k.startsWith(prefix))
        .sort();
    } catch (err) {
      this.logger?.warn(`doc-store : listage impossible — ${(err as Error).message}`);
      return [];
    }
  }

  /**
   * mtime (ms) d'un document — `null` si absent. DÉTAIL d'implémentation (hors
   * interface K1) : sert les stores qui gardent un cache mtime (hot-reload sans
   * re-parse à chaque appel). L'implémentation SQLite du Lot 2 n'en aura pas
   * besoin (writer unique + invalidated par événement K8).
   */
  statMtime(key: string): number | null {
    try {
      const file = this.fileFor(key);
      if (!existsSync(file)) return null;
      return statSync(file).mtimeMs;
    } catch {
      return null;
    }
  }
}
