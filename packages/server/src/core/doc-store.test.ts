import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { JsonDocStore } from './doc-store.js';

function tmpDir(): string {
  return mkdtempSync(path.join(tmpdir(), 'doc-store-'));
}

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

describe('JsonDocStore (K1 — S1.4)', () => {
  it('getDoc : absent → null ; présent → valeur', () => {
    const dir = tmpDir();
    const docs = new JsonDocStore(dir, logger);
    expect(docs.getDoc('missing')).toBeNull();
    docs.putDoc('config', { a: 1 });
    expect(docs.getDoc('config')).toEqual({ a: 1 });
    rmSync(dir, { recursive: true, force: true });
  });

  it('getDoc : JSON corrompu → null + warn (jamais de throw)', () => {
    const dir = tmpDir();
    writeFileSync(path.join(dir, 'bad.json'), '{ pas du json', 'utf8');
    const warns: string[] = [];
    const docs = new JsonDocStore(dir, { ...logger, warn: (m: string) => warns.push(String(m)) });
    expect(docs.getDoc('bad')).toBeNull();
    expect(warns).toHaveLength(1);
    rmSync(dir, { recursive: true, force: true });
  });

  it('putDoc : fichier <clé>.json, pretty 2 indentations, chmod 600, atomique (pas de .tmp résiduel)', () => {
    const dir = tmpDir();
    const docs = new JsonDocStore(dir, logger);
    docs.putDoc('mes-config', { b: 2 });
    const file = path.join(dir, 'mes-config.json');
    expect(readFileSync(file, 'utf8')).toBe('{\n  "b": 2\n}');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(docs.listKeys()).toEqual(['mes-config']); // pas de mes-config.tmp.json
    rmSync(dir, { recursive: true, force: true });
  });

  it('clé sanitizée : caractères sûrs uniquement dans le nom de fichier', () => {
    const dir = tmpDir();
    const docs = new JsonDocStore(dir, logger);
    docs.putDoc('user:config/../../evil', { x: 1 });
    // Aucun fichier ne quitte le dossier (le '/' et '..' sont neutralisés).
    expect(docs.listKeys()[0]).toMatch(/^user_config/);
    rmSync(dir, { recursive: true, force: true });
  });

  it('deleteDoc : supprime ; idempotent si absent', () => {
    const dir = tmpDir();
    const docs = new JsonDocStore(dir, logger);
    docs.putDoc('a', 1);
    docs.deleteDoc('a');
    expect(docs.getDoc('a')).toBeNull();
    expect(() => docs.deleteDoc('jamais-posé')).not.toThrow();
    rmSync(dir, { recursive: true, force: true });
  });

  it('listKeys : tri + préfixe ; dossier absent → []', () => {
    const dir = tmpDir();
    const docs = new JsonDocStore(dir, logger);
    docs.putDoc('zzz', 1);
    docs.putDoc('aaa', 2);
    docs.putDoc('alarm:rules', 3);
    expect(docs.listKeys()).toEqual(['aaa', 'alarm:rules'.replace(/[^A-Za-z0-9._@-]/g, '_'), 'zzz']);
    expect(docs.listKeys('aaa')).toEqual(['aaa']);
    expect(new JsonDocStore(path.join(dir, 'absent'), logger).listKeys()).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });

  it('statMtime : null si absent, > 0 si présent, change après écriture', async () => {
    const dir = tmpDir();
    const docs = new JsonDocStore(dir, logger);
    expect(docs.statMtime('x')).toBeNull();
    docs.putDoc('x', { v: 1 });
    const m1 = docs.statMtime('x');
    expect(m1).toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, 10));
    docs.putDoc('x', { v: 2 });
    expect(docs.statMtime('x')).toBeGreaterThanOrEqual(m1!);
    rmSync(dir, { recursive: true, force: true });
  });
});
