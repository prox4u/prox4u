import { randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { JsonDocStore } from './doc-store.js';

/**
 * Store d'artefacts (règle **K4**, `01-chevauchements-transverses.md` §1) :
 * les fichiers produits par des tâches longues (ZIP de sauvegarde InfluxDB,
 * exports CSV/JSON volumineux, rapports…) sont persistés ici — les routes ne
 * font jamais de `fs` direct vers des chemins construits à la volée.
 *
 * Implémentation mono-instance : `LocalArtifactStore` — données dans
 * `data/artifacts/<id>.<ext>`, métadonnées sidecar `<id>.json` dans le
 * sous-dossier `meta/` (JsonDocStore — écritures atomiques K1). En
 * Kubernetes (Lot 2) : backend objet/S3 derrière la MÊME interface.
 *
 * Rétention : `prune(maxAgeMs)` (défaut 7 jours) + `deleteByTaskIds()`
 * (cascade quand les tâches sont purgées par le TaskStore, K3).
 */
export interface ArtifactRef {
  id: string;
  /** Type d'artefact (ex. `influxdb.backup`, `inventory.export`, `whatif.report`). */
  kind: string;
  /** Nom de fichier proposé au téléchargement (Content-Disposition). */
  filename: string;
  sizeBytes: number;
  contentType: string;
  /** ISO 8601. */
  createdAt: string;
  createdBy?: string;
  /** Tâche à laquelle l'artefact est associé (cascade de suppression). */
  taskId?: string;
}

export interface ArtifactPutMeta {
  contentType?: string;
  createdBy?: string;
  taskId?: string;
}

export interface ArtifactListFilter {
  kind?: string;
  taskId?: string;
  /** Défaut 100, plafond 1000. */
  limit?: number;
}

export interface ArtifactStore {
  /** Écrit l'artefact (atomique) + sa métadonnée. Retourne la référence. */
  put(kind: string, filename: string, data: Buffer | Uint8Array, meta?: ArtifactPutMeta): ArtifactRef;
  /**
   * Idem `put` mais depuis un fichier DÉJÀ SUR DISQUE (copie atomique `.tmp` →
   * rename) : les octets ne sont PAS chargés en mémoire — indispensable pour
   * les artefacts volumineux (ZIP d'export InfluxDB, dizaines de Mo ; lot 20.4).
   * `srcPath` doit exister (lève sinon).
   */
  putFile(kind: string, filename: string, srcPath: string, meta?: ArtifactPutMeta): ArtifactRef;
  /** Référence + contenu, ou null si inconnu/fichier disparu. */
  get(id: string): { ref: ArtifactRef; data: Buffer } | null;
  stat(id: string): ArtifactRef | null;
  /** Chemin du fichier de données, ou null si inconnu/purgé (stream sans chargement). */
  filePath(id: string): string | null;
  /** Triées de la plus récente à la plus ancienne. */
  list(filter?: ArtifactListFilter): ArtifactRef[];
  delete(id: string): boolean;
  /** Cascade : supprime les artefacts liés aux tâches purgeées (K3). */
  deleteByTaskIds(taskIds: string[]): number;
  /** Supprime les artefacts plus vieux de `maxAgeMs` (défaut 7 j). Retourne les IDs supprimés. */
  prune(maxAgeMs?: number): string[];
}

export const ARTIFACT_PRUNE_DEFAULT_MAX_AGE_MS = 7 * 24 * 3_600_000;

type Logger = Pick<Console, 'info' | 'warn' | 'error'>;

/** Extension de fichier sûre (sinon « bin ») — jamais de traversal ni d'espace. */
function safeExt(filename: string): string {
  const ext = path.extname(filename).slice(1).toLowerCase();
  return /^[a-z0-9]{1,10}$/.test(ext) ? ext : 'bin';
}

const CONTENT_TYPES: Record<string, string> = {
  zip: 'application/zip',
  csv: 'text/csv; charset=utf-8',
  json: 'application/json; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  pdf: 'application/pdf',
  gz: 'application/gzip',
};

/**
 * Implémentation mono-instance : un fichier de données `<id>.<ext>` + une
 * métadonnée JSON par artefact (`meta/` via JsonDocStore). Le fichier de
 * données est écrit atomiquement (tmp → rename, chmod 600).
 */
export class LocalArtifactStore implements ArtifactStore {
  private readonly meta: JsonDocStore;

  constructor(
    private readonly dir: string,
    private readonly logger?: Logger,
  ) {
    this.meta = new JsonDocStore(path.join(dir, 'meta'), logger);
  }

  /** Extension du fichier de données = extension du filename (sécurisée). */
  private dataFile(ref: ArtifactRef): string {
    const raw = path.extname(ref.filename).slice(1).toLowerCase();
    const ext = /^[a-z0-9]{1,10}$/.test(raw) ? raw : 'bin';
    return path.join(this.dir, `${ref.id}.${ext}`);
  }

  put(kind: string, filename: string, data: Buffer | Uint8Array, meta: ArtifactPutMeta = {}): ArtifactRef {
    mkdirSync(this.dir, { recursive: true });
    const id = randomUUID();
    const ext = safeExt(filename);
    const file = path.join(this.dir, `${id}.${ext}`);
    const tmp = file + '.tmp';
    writeFileSync(tmp, data, { mode: 0o600 });
    renameSync(tmp, file);
    const ref: ArtifactRef = {
      id,
      kind,
      filename: path.basename(filename) || `${id}.${ext}`,
      sizeBytes: data.byteLength,
      contentType: meta.contentType ?? CONTENT_TYPES[ext] ?? 'application/octet-stream',
      createdAt: new Date().toISOString(),
      createdBy: meta.createdBy,
      taskId: meta.taskId,
    };
    this.meta.putDoc(id, ref);
    return ref;
  }

  putFile(kind: string, filename: string, srcPath: string, meta: ArtifactPutMeta = {}): ArtifactRef {
    mkdirSync(this.dir, { recursive: true });
    const id = randomUUID();
    const ext = safeExt(filename);
    const file = path.join(this.dir, `${id}.${ext}`);
    const tmp = file + '.tmp';
    // Copie atomique SANS chargement mémoire (cf. put) : .tmp → rename, chmod 600.
    copyFileSync(srcPath, tmp);
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
    const ref: ArtifactRef = {
      id,
      kind,
      filename: path.basename(filename) || `${id}.${ext}`,
      sizeBytes: statSync(file).size,
      contentType: meta.contentType ?? CONTENT_TYPES[ext] ?? 'application/octet-stream',
      createdAt: new Date().toISOString(),
      createdBy: meta.createdBy,
      taskId: meta.taskId,
    };
    this.meta.putDoc(id, ref);
    return ref;
  }

  get(id: string): { ref: ArtifactRef; data: Buffer } | null {
    const ref = this.stat(id);
    if (!ref) return null;
    try {
      const file = this.dataFile(ref);
      if (!existsSync(file)) return null;
      return { ref, data: readFileSync(file) };
    } catch (err) {
      this.logger?.warn(`artifact-store « ${id} » : lecture impossible — ${(err as Error).message}`);
      return null;
    }
  }

  stat(id: string): ArtifactRef | null {
    return this.meta.getDoc<ArtifactRef>(id);
  }

  list(filter?: ArtifactListFilter): ArtifactRef[] {
    let rows = this.meta.listKeys().map((k) => this.meta.getDoc<ArtifactRef>(k)).filter((r): r is ArtifactRef => r != null);
    if (filter?.kind) rows = rows.filter((r) => r.kind === filter.kind);
    if (filter?.taskId) rows = rows.filter((r) => r.taskId === filter.taskId);
    rows.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
    const limit = Math.min(Math.max(1, filter?.limit ?? 100), 1000);
    return rows.slice(0, limit);
  }

  delete(id: string): boolean {
    const ref = this.stat(id);
    if (!ref) return false;
    try {
      const file = this.dataFile(ref);
      if (existsSync(file)) unlinkSync(file);
    } catch (err) {
      this.logger?.warn(`artifact-store « ${id} » : suppression fichier impossible — ${(err as Error).message}`);
    }
    this.meta.deleteDoc(id);
    return true;
  }

  deleteByTaskIds(taskIds: string[]): number {
    if (taskIds.length === 0) return 0;
    const ids = new Set(taskIds);
    const doomed = this.list().filter((r) => r.taskId != null && ids.has(r.taskId));
    for (const r of doomed) this.delete(r.id);
    return doomed.length;
  }

  prune(maxAgeMs = ARTIFACT_PRUNE_DEFAULT_MAX_AGE_MS): string[] {
    const cutoff = Date.now() - maxAgeMs;
    const removed: string[] = [];
    for (const ref of this.list()) {
      const at = Date.parse(ref.createdAt);
      if (!Number.isNaN(at) && at < cutoff) {
        this.delete(ref.id);
        removed.push(ref.id);
      }
    }
    return removed;
  }

  /** Chemin du fichier de données d'une référence (tests/câblage). */
  filePath(id: string): string | null {
    const ref = this.stat(id);
    if (!ref) return null;
    const file = this.dataFile(ref);
    return existsSync(file) ? file : null;
  }

  /** mtime (ms) du fichier de données — null si absent (diagnostic). */
  dataMtime(id: string): number | null {
    const file = this.filePath(id);
    if (!file) return null;
    try {
      return statSync(file).mtimeMs;
    } catch {
      return null;
    }
  }
}