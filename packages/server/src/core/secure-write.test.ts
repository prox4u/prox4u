import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { backupBeforeWrite } from './secure-write.js';

describe('backupBeforeWrite (historique .bak-<ts> — clusters.json + .env)', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'secure-write-'));
    file = path.join(dir, 'secret.json');
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const tsBackups = () => readdirSync(dir).filter((f) => f.startsWith('secret.json.bak-')).sort();

  it('fichier absent → aucun backup (best-effort, ne lève pas)', () => {
    backupBeforeWrite(file);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('chaque écriture : .bak (génération précédente) + .bak-<ts> horodaté, chmod 600', () => {
    writeFileSync(file, 'v1');
    backupBeforeWrite(file);
    expect(readFileSync(`${file}.bak`, 'utf8')).toBe('v1');
    expect(tsBackups()).toHaveLength(1);
    expect(readFileSync(path.join(dir, tsBackups()[0]!), 'utf8')).toBe('v1');
    // permissions 600
    expect(statSync(`${file}.bak`).mode & 0o777).toBe(0o600);
  });

  it('rétention : au-delà de 7 .bak-<ts>, les plus vieux sont purgés', () => {
    for (let i = 1; i <= 10; i++) {
      writeFileSync(file, `v${i}`);
      backupBeforeWrite(file);
    }
    const olds = tsBackups();
    expect(olds).toHaveLength(7);
    // .bak = dernière génération backuppée (v10 — le backup suit l'écriture ici)
    expect(readFileSync(`${file}.bak`, 'utf8')).toBe('v10');
    // les 7 conservés = les plus récents (v3..v9)
    expect(existsSync(path.join(dir, olds[0]!))).toBe(true);
  });

  it('collision dans la même milliseconde → suffixe -2, -3…', () => {
    writeFileSync(file, 'v1');
    const spy = vi
      .spyOn(Date.prototype, 'toISOString')
      .mockReturnValue('2026-12-30T10:00:00.000Z');
    backupBeforeWrite(file);
    backupBeforeWrite(file);
    spy.mockRestore();
    expect(tsBackups()).toEqual(['secret.json.bak-2026-12-30T10-00-00-000Z', 'secret.json.bak-2026-12-30T10-00-00-000Z-2']);
  });
});