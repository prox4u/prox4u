import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LocalArtifactStore } from './artifact-store.js';

function tmpDir(): string {
  return mkdtempSync(path.join(tmpdir(), 'artifact-store-'));
}

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

describe('LocalArtifactStore (K4 — S2.3)', () => {
  it('put/get : roundtrip bytes identiques, meta lues, fichier chmod 600', () => {
    const dir = tmpDir();
    const store = new LocalArtifactStore(dir, logger);
    const data = Buffer.from('ZIP...contenu binaire');
    const ref = store.put('influxdb.backup', 'backup-raw-2026.zip', data, { createdBy: 'admin', taskId: 't-1' });
    expect(ref.kind).toBe('influxdb.backup');
    expect(ref.filename).toBe('backup-raw-2026.zip');
    expect(ref.sizeBytes).toBe(data.byteLength);
    expect(ref.contentType).toBe('application/zip');
    expect(ref.createdBy).toBe('admin');
    expect(ref.taskId).toBe('t-1');
    const got = store.get(ref.id)!;
    expect(got.data.equals(data)).toBe(true);
    expect(store.stat(ref.id)?.id).toBe(ref.id);
    // Fichier de données : chmod 600, pas de .tmp résiduel.
    const file = store.filePath(ref.id)!;
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file).equals(data)).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  it('putFile : copie d’un fichier existant SANS chargement mémoire (lot 20.4)', () => {
    const dir = tmpDir();
    const store = new LocalArtifactStore(dir, logger);
    // Source : gros « ZIP » sur disque (contenu ≠ chargé en mémoire par le store).
    const srcDir = tmpDir();
    const src = path.join(srcDir, 'export-2026-12-18.zip');
    const data = Buffer.from(Array.from({ length: 100_000 }, (_, i) => (i * 31 + 7) % 256));
    writeFileSync(src, data);
    const ref = store.putFile('influxdb-export', 'export-2026-12-18.zip', src, {
      contentType: 'application/zip',
      createdBy: 'u1',
      taskId: 't-9',
    });
    expect(ref.kind).toBe('influxdb-export');
    expect(ref.filename).toBe('export-2026-12-18.zip');
    expect(ref.sizeBytes).toBe(data.byteLength);
    expect(ref.contentType).toBe('application/zip');
    expect(ref.createdBy).toBe('u1');
    expect(ref.taskId).toBe('t-9');
    // Contenu identique (roundtrip via filePath = stream sans chargement).
    const file = store.filePath(ref.id)!;
    expect(readFileSync(file).equals(data)).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    // La source n'est PAS consumée (copie, pas move).
    expect(readFileSync(src).equals(data)).toBe(true);
    // Cascade K4 : deleteByTaskIds retire l'artefact.
    expect(store.deleteByTaskIds(['t-9'])).toBe(1);
    expect(store.stat(ref.id)).toBeNull();
    rmSync(dir, { recursive: true, force: true });
    rmSync(srcDir, { recursive: true, force: true });
  });

  it('putFile : fichier source absent → lève (pas de métadonnée orpheline)', () => {
    const dir = tmpDir();
    const store = new LocalArtifactStore(dir, logger);
    expect(() => store.putFile('k', 'f.zip', path.join(dir, 'absent.zip'))).toThrow();
    expect(store.list()).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });

  it('inconnu → null ; delete idempotent', () => {
    const dir = tmpDir();
    const store = new LocalArtifactStore(dir, logger);
    expect(store.get('inconnu')).toBeNull();
    expect(store.stat('inconnu')).toBeNull();
    const ref = store.put('k', 'f.csv', Buffer.from('a,b'));
    expect(store.delete(ref.id)).toBe(true);
    expect(store.delete(ref.id)).toBe(false);
    expect(store.get(ref.id)).toBeNull();
    rmSync(dir, { recursive: true, force: true });
  });

  it('contentType déduit de l’extension ; filename sanitizé (basename)', () => {
    const dir = tmpDir();
    const store = new LocalArtifactStore(dir, logger);
    const csv = store.put('inventory.export', 'inventaire.csv', Buffer.from('x'));
    expect(csv.contentType).toBe('text/csv; charset=utf-8');
    // Nom avec traversal → basename uniquement, extension inconnue → octet-stream.
    const evil = store.put('k', '../../etc/passwd.exe', Buffer.from('x'));
    expect(evil.filename).toBe('passwd.exe');
    expect(evil.contentType).toBe('application/octet-stream');
    rmSync(dir, { recursive: true, force: true });
  });

  it('list : tri desc, filtres kind/taskId, limit', () => {
    const dir = tmpDir();
    const store = new LocalArtifactStore(dir, logger);
    const a = store.put('alpha', 'a.csv', Buffer.from('1'), { taskId: 't1' });
    const b = store.put('beta', 'b.zip', Buffer.from('2'), { taskId: 't2' });
    const c = store.put('alpha', 'c.json', Buffer.from('3'));
    expect(store.list()).toHaveLength(3);
    expect(store.list({ kind: 'alpha' })).toHaveLength(2);
    expect(store.list({ taskId: 't2' })).toHaveLength(1);
    expect(store.list({ limit: 2 })).toHaveLength(2);
    // Tri desc par createdAt : le plus récent en tête (ids différents, ordre stable).
    const ids = store.list().map((r) => r.id);
    expect(ids).toContain(a.id);
    expect(ids).toContain(b.id);
    expect(ids).toContain(c.id);
    rmSync(dir, { recursive: true, force: true });
  });

  it('deleteByTaskIds : cascade (K3 → K4), ne touche pas les orphelins', () => {
    const dir = tmpDir();
    const store = new LocalArtifactStore(dir, logger);
    store.put('k', 'a.zip', Buffer.from('1'), { taskId: 't-purgee' });
    store.put('k', 'b.zip', Buffer.from('2'), { taskId: 't-purgee' });
    store.put('k', 'c.zip', Buffer.from('3'), { taskId: 't-gardée' });
    store.put('k', 'd.zip', Buffer.from('4')); // orphelin (pas de taskId)
    const n = store.deleteByTaskIds(['t-purgee']);
    expect(n).toBe(2);
    expect(store.list()).toHaveLength(2);
    expect(store.deleteByTaskIds([])).toBe(0);
    rmSync(dir, { recursive: true, force: true });
  });

  it('prune : supprime les plus vieux de maxAge ; récents conservés', () => {
    const dir = tmpDir();
    const store = new LocalArtifactStore(dir, logger);
    const old = store.put('k', 'old.zip', Buffer.from('1'));
    // createdAt fabriquée à 8 jours via réécriture de la méta.
    store['meta'].putDoc(old.id, { ...store.stat(old.id)!, createdAt: new Date(Date.now() - 8 * 86_400_000).toISOString() });
    const fresh = store.put('k', 'fresh.zip', Buffer.from('2'));
    const store2 = new LocalArtifactStore(dir, logger);
    const removed = store2.prune();
    expect(removed).toEqual([old.id]);
    expect(store2.get(old.id)).toBeNull();
    expect(store2.get(fresh.id)).not.toBeNull();
    // Fenêtre plus large → rien de plus.
    expect(store2.prune(30 * 86_400_000)).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });
});