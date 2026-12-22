import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppContext } from './poller.js';
import { InfluxAutoBackup, InfluxBackupConfigStore } from './influx-auto-backup.js';
import { InfluxArchiver } from './influx-archiver.js';

/**
 * Chantier 31 lot 4a — sauvegardes automatiques InfluxDB :
 * - InfluxBackupConfigStore (data/influx-backup.json : création, lecture,
 *   fail-fast corrompu, set/setLastRunAt persistés) ;
 * - InfluxAutoBackup.runCycle (globale + shards × raw/agg/rrd, tolérance
 *   partielle, purge, état) ;
 * - InfluxArchiver.pruneAutoBackups (auto-only par groupe, manuels et v1
 *   JAMAIS purgés, compagnons supprimés).
 */

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'influx-autobak-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function storeFile(): string {
  return path.join(dir, 'influx-backup.json');
}

describe('InfluxBackupConfigStore', () => {
  it('fichier absent → créé depuis les défauts env (intervalle > 0 = activé)', () => {
    const file = storeFile();
    const store = new InfluxBackupConfigStore(file, logger, { intervalHours: 24, keepPerDb: 7 });
    store.init();
    expect(existsSync(file)).toBe(true);
    expect(store.get()).toEqual({ enabled: true, intervalHours: 24, keepPerDb: 7 });
    const persisted = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    expect(persisted).toMatchObject({ enabled: true, intervalHours: 24, keepPerDb: 7 });
  });

  it('env intervalle 0 → désactivé au démarrage (enabled false, intervalle conservé 24)', () => {
    const store = new InfluxBackupConfigStore(storeFile(), logger, { intervalHours: 0, keepPerDb: 5 });
    store.init();
    expect(store.get()).toEqual({ enabled: false, intervalHours: 24, keepPerDb: 5 });
  });

  it('fichier existant → lu tel quel (lastRunAt persisté)', () => {
    const file = storeFile();
    writeFileSync(file, JSON.stringify({ enabled: false, intervalHours: 48, keepPerDb: 3, lastRunAt: '2026-12-22T08:00:00.000Z' }));
    const store = new InfluxBackupConfigStore(file, logger, { intervalHours: 24, keepPerDb: 7 });
    store.init();
    expect(store.get()).toEqual({ enabled: false, intervalHours: 48, keepPerDb: 3 });
    expect(store.getLastRunAt()).toBe('2026-12-22T08:00:00.000Z');
  });

  it('JSON corrompu → fail-fast au init (pattern InfluxShardStore)', () => {
    writeFileSync(storeFile(), '{ pas du json');
    const store = new InfluxBackupConfigStore(storeFile(), logger, { intervalHours: 24, keepPerDb: 7 });
    expect(() => store.init()).toThrow(/invalide|illisible/i);
  });

  it('enabled non booléen → fail-fast', () => {
    writeFileSync(storeFile(), JSON.stringify({ enabled: 'oui' }));
    const store = new InfluxBackupConfigStore(storeFile(), logger, { intervalHours: 24, keepPerDb: 7 });
    expect(() => store.init()).toThrow(/enabled/);
  });

  it('set() + setLastRunAt() → persistés (écriture atomique tmp → rename)', () => {
    const file = storeFile();
    const store = new InfluxBackupConfigStore(file, logger, { intervalHours: 24, keepPerDb: 7 });
    store.init();
    store.set({ enabled: true, intervalHours: 12, keepPerDb: 30 });
    store.setLastRunAt('2026-12-22T09:00:00.000Z');
    const reloaded = new InfluxBackupConfigStore(file, logger, { intervalHours: 24, keepPerDb: 7 });
    reloaded.init();
    expect(reloaded.get()).toEqual({ enabled: true, intervalHours: 12, keepPerDb: 30 });
    expect(reloaded.getLastRunAt()).toBe('2026-12-22T09:00:00.000Z');
    expect(existsSync(`${file}.tmp`)).toBe(false);
  });

  it('get() renvoie une copie (mutation externe sans effet)', () => {
    const store = new InfluxBackupConfigStore(storeFile(), logger, { intervalHours: 24, keepPerDb: 7 });
    store.init();
    const cfg = store.get();
    cfg.intervalHours = 999;
    expect(store.get().intervalHours).toBe(24);
  });
});

// ---------------------------------------------------------------------------
// Planificateur — archiver factice (backupDatabase/prune mockés)
// ---------------------------------------------------------------------------

interface FakeClient {
  rawDb: string;
  aggDb: string;
  rrdDb: string;
}

function makeCtx(backups: Array<{ client: FakeClient; endpointId: string | null }>, over: { enabled?: boolean } = {}): AppContext {
  return {
    config: { influx: { backupDir: dir } },
    logger,
    influx: { enabled: over.enabled ?? true },
    influxShards: { allWithIds: () => backups },
  } as unknown as AppContext;
}

function fakeClients(): Array<{ client: FakeClient; endpointId: string | null }> {
  return [
    { client: { rawDb: 'raw', aggDb: 'consolidated', rrdDb: 'rrd' }, endpointId: null },
    { client: { rawDb: 'raw', aggDb: 'agg-b', rrdDb: 'rrd' }, endpointId: 'ep-a' },
  ];
}

function makeArchiverMock(): {
  backupDatabase: ReturnType<typeof vi.fn>;
  pruneAutoBackups: ReturnType<typeof vi.fn>;
} {
  return {
    backupDatabase: vi.fn(async (db: string) => ({ file: `backup-${db}.zip`, tables: [], totalRows: 0 })),
    pruneAutoBackups: vi.fn(() => ({ deleted: [], kept: 0 })),
  };
}

describe('InfluxAutoBackup.runCycle', () => {
  it('globale + shard × bases (dédoublonnées) → backupDatabase(auto, endpointId) puis purge', async () => {
    const clients = fakeClients();
    const ctx = makeCtx(clients);
    const archiver = makeArchiverMock();
    const store = new InfluxBackupConfigStore(storeFile(), logger, { intervalHours: 24, keepPerDb: 7 });
    store.init();
    const auto = new InfluxAutoBackup(ctx, archiver as never, store);

    await auto.runCycle();

    // globale : raw/consolidated/rrd (3) + ep-a : raw/agg-b/rrd (3, « rrd » déjà
    // compté pour la globale mais dédoublonnage PAR instance) = 6 appels.
    expect(archiver.backupDatabase).toHaveBeenCalledTimes(6);
    expect(archiver.backupDatabase).toHaveBeenCalledWith('raw', { client: clients[0]!.client, auto: true, endpointId: null });
    expect(archiver.backupDatabase).toHaveBeenCalledWith('agg-b', { client: clients[1]!.client, auto: true, endpointId: 'ep-a' });
    expect(archiver.pruneAutoBackups).toHaveBeenCalledWith(7);

    const state = auto.getState();
    expect(state.lastResult).toEqual({ files: 6, errors: [], pruned: 0 });
    expect(state.lastRunAt).not.toBeNull();
    expect(store.getLastRunAt()).not.toBeNull();
  });

  it('tolérance partielle : une base en échec n’arrête pas les autres (erreur collectée)', async () => {
    const clients = fakeClients();
    const ctx = makeCtx(clients);
    const archiver = makeArchiverMock();
    archiver.backupDatabase.mockImplementation(async (db: string) => {
      if (db === 'consolidated') throw new Error('connexion refusée');
      return { file: `backup-${db}.zip`, tables: [], totalRows: 0 };
    });
    const store = new InfluxBackupConfigStore(storeFile(), logger, { intervalHours: 24, keepPerDb: 7 });
    store.init();
    const auto = new InfluxAutoBackup(ctx, archiver as never, store);

    await auto.runCycle();

    expect(archiver.backupDatabase).toHaveBeenCalledTimes(6);
    const state = auto.getState();
    expect(state.lastResult?.files).toBe(5);
    expect(state.lastResult?.errors).toEqual(['global/consolidated : connexion refusée']);
  });

  it('désactivé (enabled false) → no-op (aucun backup, aucun état)', async () => {
    const ctx = makeCtx(fakeClients());
    const archiver = makeArchiverMock();
    const store = new InfluxBackupConfigStore(storeFile(), logger, { intervalHours: 24, keepPerDb: 7 });
    store.init();
    store.set({ enabled: false, intervalHours: 24, keepPerDb: 7 });
    const auto = new InfluxAutoBackup(ctx, archiver as never, store);

    await auto.runCycle();

    expect(archiver.backupDatabase).not.toHaveBeenCalled();
    expect(auto.getState().lastResult).toBeNull();
  });

  it('client influx désactivé (INFLUX_TOKEN vide) → no-op', async () => {
    const ctx = makeCtx(fakeClients(), { enabled: false });
    const archiver = makeArchiverMock();
    const store = new InfluxBackupConfigStore(storeFile(), logger, { intervalHours: 24, keepPerDb: 7 });
    store.init();
    const auto = new InfluxAutoBackup(ctx, archiver as never, store);

    await auto.runCycle();

    expect(archiver.backupDatabase).not.toHaveBeenCalled();
  });

  it('start() : jamais de run → premier cycle sous 60 s (rattrapage) ; nextRunAt exposé', () => {
    const ctx = makeCtx(fakeClients());
    const archiver = makeArchiverMock();
    const store = new InfluxBackupConfigStore(storeFile(), logger, { intervalHours: 24, keepPerDb: 7 });
    store.init();
    const auto = new InfluxAutoBackup(ctx, archiver as never, store);
    const before = Date.now();
    auto.start();
    const next = auto.getState().nextRunAt;
    expect(next).not.toBeNull();
    expect(next!).toBeGreaterThanOrEqual(before + 55_000);
    expect(next!).toBeLessThanOrEqual(before + 65_000);
    auto.stop();
    expect(auto.getState().nextRunAt).toBeNull();
  });

  it('start() : dernier run récent (fichier) → programmé à l’échéance (dernier + intervalle)', () => {
    const file = storeFile();
    writeFileSync(file, JSON.stringify({ enabled: true, intervalHours: 24, keepPerDb: 7, lastRunAt: new Date().toISOString() }));
    const store = new InfluxBackupConfigStore(file, logger, { intervalHours: 24, keepPerDb: 7 });
    store.init();
    const auto = new InfluxAutoBackup(makeCtx(fakeClients()), makeArchiverMock() as never, store);
    auto.start();
    const next = auto.getState().nextRunAt!;
    // Dernier run « à l'instant » → prochain cycle ≈ +24 h (pas 60 s).
    expect(next).toBeGreaterThan(Date.now() + 23 * 3_600_000);
    auto.stop();
  });

  it('reschedule() après PUT : désactivation → inactif (nextRunAt null)', () => {
    const ctx = makeCtx(fakeClients());
    const store = new InfluxBackupConfigStore(storeFile(), logger, { intervalHours: 24, keepPerDb: 7 });
    store.init();
    const auto = new InfluxAutoBackup(ctx, makeArchiverMock() as never, store);
    auto.start();
    expect(auto.getState().nextRunAt).not.toBeNull();
    store.set({ enabled: false, intervalHours: 24, keepPerDb: 7 });
    auto.reschedule();
    expect(auto.getState().nextRunAt).toBeNull();
    auto.stop();
  });
});

// ---------------------------------------------------------------------------
// Purge — vrai archiver, backupDir tmp avec ZIP (vides) + manifestes compagnons
// ---------------------------------------------------------------------------

function writeBackup(backupDir: string, file: string, manifest: Record<string, unknown> | null): void {
  writeFileSync(path.join(backupDir, file), 'ZIP-factice'); // prune ne lit jamais le ZIP
  if (manifest) writeFileSync(path.join(backupDir, file.replace(/\.zip$/, '.manifest.json')), JSON.stringify(manifest));
}

describe('InfluxArchiver.pruneAutoBackups', () => {
  function archiverWith(backupDir: string): InfluxArchiver {
    const ctx = {
      config: { influx: { backupDir } },
      logger,
    } as unknown as AppContext;
    return new InfluxArchiver(ctx);
  }

  it('par (instance, base) : conserve les N auto les plus récents, supprime ZIP + compagnon', () => {
    const backupDir = path.join(dir, 'backups');
    mkdirSync(backupDir, { recursive: true });
    writeBackup(backupDir, 'backup-raw-2026-12-20-010000.zip', { db: 'raw', createdAt: '2026-12-20T01:00:00.000Z', auto: true, tables: [] });
    writeBackup(backupDir, 'backup-raw-2026-12-21-010000.zip', { db: 'raw', createdAt: '2026-12-21T01:00:00.000Z', auto: true, tables: [] });
    writeBackup(backupDir, 'backup-raw-2026-12-22-010000.zip', { db: 'raw', createdAt: '2026-12-22T01:00:00.000Z', auto: true, tables: [] });
    // Autre instance (shard) — groupe séparé.
    writeBackup(backupDir, 'backup-ep-a-raw-2026-12-22-010000.zip', { db: 'raw', createdAt: '2026-12-22T01:00:00.000Z', auto: true, endpointId: 'ep-a', tables: [] });
    // Manuel (pas de `auto`) — JAMAIS purgé.
    writeBackup(backupDir, 'backup-raw-2026-12-22-020000.zip', { db: 'raw', createdAt: '2026-12-22T02:00:00.000Z', tables: [] });
    // v1 sans compagnon — drapeau inconnu → JAMAIS purgé.
    writeBackup(backupDir, 'backup-raw-2026-12-19-010000.zip', null);

    const res = archiverWith(backupDir).pruneAutoBackups(2);

    expect(res.deleted).toEqual(['backup-raw-2026-12-20-010000.zip']);
    expect(res.kept).toBe(3); // 2 (global/raw) + 1 (ep-a/raw)
    expect(existsSync(path.join(backupDir, 'backup-raw-2026-12-20-010000.zip'))).toBe(false);
    expect(existsSync(path.join(backupDir, 'backup-raw-2026-12-20-010000.manifest.json'))).toBe(false);
    // Les protégés sont intacts.
    expect(existsSync(path.join(backupDir, 'backup-raw-2026-12-21-010000.zip'))).toBe(true);
    expect(existsSync(path.join(backupDir, 'backup-raw-2026-12-22-020000.zip'))).toBe(true);
    expect(existsSync(path.join(backupDir, 'backup-raw-2026-12-19-010000.zip'))).toBe(true);
    expect(existsSync(path.join(backupDir, 'backup-ep-a-raw-2026-12-22-010000.zip'))).toBe(true);
  });

  it('keepPerDb ≥ nombre d’autos → rien supprimé ; dossier absent → no-op', () => {
    const backupDir = path.join(dir, 'backups');
    mkdirSync(backupDir, { recursive: true });
    writeBackup(backupDir, 'backup-raw-2026-12-22-010000.zip', { db: 'raw', createdAt: '2026-12-22T01:00:00.000Z', auto: true, tables: [] });
    expect(archiverWith(backupDir).pruneAutoBackups(7)).toEqual({ deleted: [], kept: 1 });
    expect(archiverWith(path.join(dir, 'absent')).pruneAutoBackups(7)).toEqual({ deleted: [], kept: 0 });
  });
});