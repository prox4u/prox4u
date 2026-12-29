import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { diskGuardBytes, InfluxBackupPolicyStore, statfsFreeBytes, sweepStaleParts } from './influx-backup-policy.js';

/**
 * INF-E (plan 54) — store de la politique par base
 * (data/influx-backup-policy.json : atomicité, fail-fast, chmod, copies) +
 * helpers worker K2 : garde disque D8 (seuil + statfs) et balayage des
 * `.part` orphelins D11.
 */

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'influx-bakpol-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function policyFile(): string {
  return path.join(dir, 'influx-backup-policy.json');
}

describe('InfluxBackupPolicyStore', () => {
  it('fichier absent → créé vide (liste JSON) + log', () => {
    const file = policyFile();
    const store = new InfluxBackupPolicyStore(file, logger);
    store.init();
    expect(existsSync(file)).toBe(true);
    expect(store.get()).toEqual([]);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual([]);
    expect(store.getPath()).toBe(file);
  });

  it('fichier existant valide → chargé et normalisé (défauts appliqués)', () => {
    const file = policyFile();
    writeFileSync(file, JSON.stringify([{ db: 'consolidated', schedule: 'daily', time: '02:00' }]));
    const store = new InfluxBackupPolicyStore(file, logger);
    store.init();
    expect(store.get()).toEqual([{ db: 'consolidated', schedule: 'daily', time: '02:00', enabled: true }]);
  });

  it('JSON corrompu → fail-fast au init (pattern InfluxBackupConfigStore)', () => {
    writeFileSync(policyFile(), '{ pas du json');
    const store = new InfluxBackupPolicyStore(policyFile(), logger);
    expect(() => store.init()).toThrow(/invalide|illisible/i);
  });

  it('entrée cron (68 W1) → acceptée si expression valide ; fail-fast sinon', () => {
    writeFileSync(policyFile(), JSON.stringify([{ db: 'raw', schedule: 'cron', cron: '30 4 * * *', enabled: true }]));
    const store = new InfluxBackupPolicyStore(policyFile(), logger);
    expect(() => store.init()).not.toThrow();
    writeFileSync(policyFile(), JSON.stringify([{ db: 'raw', schedule: 'cron', cron: '60 * * * *', enabled: true }]));
    const bad = new InfluxBackupPolicyStore(policyFile(), logger);
    expect(() => bad.init()).toThrow(/cron/);
  });

  it('set() → persisté (atomic tmp → rename, chmod 600) + rechargé tel quel', () => {
    const file = policyFile();
    const store = new InfluxBackupPolicyStore(file, logger);
    store.init();
    store.set([{ db: 'raw', schedule: 'weekly', time: '04:30', weekday: 3, keep: { count: 5, days: 30 }, tables: ['cpu'], enabled: true }]);
    expect(existsSync(`${file}.tmp`)).toBe(false);
    const reloaded = new InfluxBackupPolicyStore(file, logger);
    reloaded.init();
    expect(reloaded.get()).toEqual(store.get());
    expect(reloaded.get()[0]!.keep).toEqual({ count: 5, days: 30 });
  });

  it('get() renvoie des COPIES (mutation externe sans effet — tables/keep)', () => {
    const file = policyFile();
    const store = new InfluxBackupPolicyStore(file, logger);
    store.init();
    store.set([{ db: 'raw', schedule: 'daily', time: '02:00', tables: ['cpu', 'mem'], enabled: true }]);
    const entries = store.get();
    entries[0]!.tables!.push('disk');
    entries[0]!.db = 'muté';
    expect(store.get()[0]!.tables).toEqual(['cpu', 'mem']);
    expect(store.get()[0]!.db).toBe('raw');
  });
});

describe('diskGuardBytes (D8) + statfsFreeBytes', () => {
  it('seuil : plancher 2 GiB ; 1,25 × dernière sauvegarde au-delà', () => {
    const GiB = 1024 * 1024 * 1024;
    expect(diskGuardBytes(undefined)).toBe(2 * GiB); // jamais sauvegardé → 2 GiB (défaut 200 MiB < plancher)
    expect(diskGuardBytes(0)).toBe(2 * GiB);
    expect(diskGuardBytes(4 * GiB)).toBe(5 * GiB); // 1,25 × 4 GiB
    expect(diskGuardBytes(1 * GiB)).toBe(2 * GiB); // 1,25 GiB < plancher
  });

  it('statfsFreeBytes : dossier réel → > 0 ; dossier absent → null', () => {
    const free = statfsFreeBytes(dir);
    expect(free).not.toBeNull();
    expect(free!).toBeGreaterThan(0);
    expect(statfsFreeBytes(path.join(dir, 'absent'))).toBeNull();
  });
});

describe('sweepStaleParts (D11)', () => {
  function part(name: string, ageMs: number): string {
    const full = path.join(dir, name);
    writeFileSync(full, 'tronqué');
    const t = (Date.now() - ageMs) / 1000;
    utimesSync(full, t, t);
    return full;
  }

  it('.part âges > 10 min supprimés (log par fichier) ; récents et non-.part intacts', () => {
    const old1 = part('backup-raw-x.zip.part', 20 * 60_000);
    const old2 = part('backup-consolidated-y.zip.part', 11 * 60_000);
    const fresh = part('backup-raw-z.zip.part', 60_000); // récent — on ne touche à rien
    const zip = part('backup-raw-w.zip', 99 * 60_000); // pas un .part
    const removed = sweepStaleParts(dir, logger);
    expect(removed).toBe(2);
    expect(existsSync(old1)).toBe(false);
    expect(existsSync(old2)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(zip)).toBe(true);
  });

  it('maxAgeMs personnalisable ; dossier absent → 0 (no-op silencieux)', () => {
    const p = part('backup-raw-x.zip.part', 5 * 60_000);
    expect(sweepStaleParts(dir, logger, 60_000)).toBe(1); // âge 5 min > 1 min → supprimé
    expect(existsSync(p)).toBe(false);
    expect(sweepStaleParts(path.join(dir, 'absent'), logger)).toBe(0);
  });
});