import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackupPolicyEntry } from '@prox4u/shared';
import type { AppContext } from './poller.js';
import { AUTO_BACKUP_ACTOR, InfluxAutoBackup, InfluxBackupConfigStore } from './influx-auto-backup.js';
import { InfluxArchiver } from './influx-archiver.js';
import { TaskBusyError } from './task-store.js';

/**
 * Chantier 31 lot 4a — sauvegardes automatiques InfluxDB ; INF-E (plan 54) :
 * - InfluxBackupConfigStore (data/influx-backup.json : création, lecture,
 *   fail-fast corrompu, set/setLastRunAt persistés) ;
 * - InfluxAutoBackup.runTick (INF-E D2/D3 — échéances PAR GROUPE : politique
 *   daily/weekly vs intervalle global, une tâche K3 par tick, acteur dédié,
 *   backoff 30 min, verrou TaskBusyError reporté, garde disque D8) ;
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

describe('InfluxBackupConfigStore — INF-E (plan 54 — D4/D5) : verifyAfterBackup + copyDir', () => {
  it('défauts : champs ABSENTS quand inactifs (forme JSON minimale) ; copyDir = repli env', () => {
    const store = new InfluxBackupConfigStore(storeFile(), logger, { intervalHours: 24, keepPerDb: 7 });
    store.init();
    const cfg = store.get();
    expect(cfg).toEqual({ enabled: true, intervalHours: 24, keepPerDb: 7 }); // sans verifyAfterBackup ni copyDir
    const withEnv = new InfluxBackupConfigStore(storeFile(), logger, { intervalHours: 24, keepPerDb: 7, copyDir: '/mnt/copies' });
    withEnv.init();
    expect(withEnv.get()).toEqual({ enabled: true, intervalHours: 24, keepPerDb: 7, copyDir: '/mnt/copies' });
  });

  it('fichier existant : champs chargés ; copyDir null → désactivé (pas de repli env) ; absent → repli env', () => {
    const file = storeFile();
    writeFileSync(file, JSON.stringify({ enabled: true, intervalHours: 12, keepPerDb: 5, verifyAfterBackup: true, copyDir: '  /data/copies  ' }));
    const store = new InfluxBackupConfigStore(file, logger, { intervalHours: 24, keepPerDb: 7, copyDir: '/env-fallback' });
    store.init();
    expect(store.get()).toMatchObject({ verifyAfterBackup: true, copyDir: '/data/copies' }); // trim
    // copyDir absent du fichier → repli env du constructeur.
    writeFileSync(file, JSON.stringify({ enabled: true, intervalHours: 12, keepPerDb: 5 }));
    const store2 = new InfluxBackupConfigStore(file, logger, { intervalHours: 24, keepPerDb: 7, copyDir: '/env-fallback' });
    store2.init();
    expect(store2.get().copyDir).toBe('/env-fallback');
    // copyDir null → désactivé (pas de repli env).
    writeFileSync(file, JSON.stringify({ enabled: true, intervalHours: 12, keepPerDb: 5, copyDir: null }));
    const store3 = new InfluxBackupConfigStore(file, logger, { intervalHours: 24, keepPerDb: 7, copyDir: '/env-fallback' });
    store3.init();
    expect(store3.get().copyDir).toBeUndefined();
  });

  it('types invalides au chargement → fail-fast (convention du store)', () => {
    const file = storeFile();
    writeFileSync(file, JSON.stringify({ copyDir: 42 }));
    const store = new InfluxBackupConfigStore(file, logger, { intervalHours: 24, keepPerDb: 7 });
    expect(() => store.init()).toThrow(/copyDir/);
    writeFileSync(file, JSON.stringify({ verifyAfterBackup: 'oui' }));
    const store2 = new InfluxBackupConfigStore(file, logger, { intervalHours: 24, keepPerDb: 7 });
    expect(() => store2.init()).toThrow(/verifyAfterBackup/);
  });

  it('set() : persistance des champs actifs + effacement (keys absentes du JSON)', () => {
    const file = storeFile();
    const store = new InfluxBackupConfigStore(file, logger, { intervalHours: 24, keepPerDb: 7 });
    store.init();
    store.set({ enabled: true, intervalHours: 24, keepPerDb: 7, verifyAfterBackup: true, copyDir: '/mnt/copies' });
    const onDisk = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    expect(onDisk).toMatchObject({ verifyAfterBackup: true, copyDir: '/mnt/copies' });
    store.set({ enabled: true, intervalHours: 24, keepPerDb: 7 });
    expect(store.get().verifyAfterBackup).toBeUndefined();
    expect(store.get().copyDir).toBeUndefined();
    const reloaded = new InfluxBackupConfigStore(file, logger, { intervalHours: 24, keepPerDb: 7 });
    reloaded.init();
    expect(reloaded.get()).toEqual({ enabled: true, intervalHours: 24, keepPerDb: 7 });
  });
});

// ---------------------------------------------------------------------------
// Planificateur — archiver factice (backupDatabase/prune mockés)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Planificateur (INF-E plan 54 — tick 60 s + tâches K3) — harnais factice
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

/** Un client à base unique (dédoublonnée) — tests ciblés « une seule base ». */
function singleClient(db: string): Array<{ client: FakeClient; endpointId: string | null }> {
  return [{ client: { rawDb: db, aggDb: db, rrdDb: db }, endpointId: null }];
}

interface TickHarnessOpts {
  clients?: Array<{ client: FakeClient; endpointId: string | null }>;
  /** Retour de listBackups() — dernière sauvegarde par groupe (manifestes). */
  listBackups?: Array<Record<string, unknown>>;
  /** ctx.influx.enabled (défaut true). */
  influxEnabled?: boolean;
  /** Runner démarré ? (défaut true — K2). */
  runnerStarted?: boolean;
  /** submit lève TaskBusyError (verrou K3 occupé). */
  busy?: boolean;
  /** Mesure d'espace libre injectée (garde disque D8) — null = skip (défaut). */
  freeBytes?: number | null;
  /** Entrées de politique (store factice). */
  policies?: BackupPolicyEntry[];
  /** Intervalle global (défaut 24 h). */
  intervalHours?: number;
}

function makeTickHarness(opts: TickHarnessOpts = {}) {
  const clients = opts.clients ?? fakeClients();
  const submit = vi.fn((_kind?: string, _params?: unknown, _actor?: string): { id: string } => ({ id: 't1' }));
  if (opts.busy) {
    submit.mockImplementation(() => {
      throw new TaskBusyError({ id: 'x', kind: 'influxdb.restore', status: 'running', createdAt: '' } as never);
    });
  }
  const ctx = {
    config: { influx: { backupDir: dir } },
    logger,
    influx: { enabled: opts.influxEnabled ?? true },
    influxShards: { allWithIds: () => clients },
    tasksRunner: { isStarted: () => opts.runnerStarted ?? true, submit },
    tasks: { activeTask: () => null },
  } as unknown as AppContext;
  const archiver = {
    listBackups: vi.fn(() => opts.listBackups ?? []),
    backupDatabase: vi.fn(),
    pruneGroup: vi.fn(),
    pruneAutoBackups: vi.fn(),
  } as never;
  const store = new InfluxBackupConfigStore(storeFile(), logger, { intervalHours: opts.intervalHours ?? 24, keepPerDb: 7 });
  store.init();
  const policyStore = { get: () => opts.policies ?? [] } as never;
  const free = opts.freeBytes;
  const auto = new InfluxAutoBackup(ctx, archiver, store, policyStore, () => (free === undefined ? null : free));
  return { ctx, archiver, store, auto, submit };
}

/** Sauvegarde auto «fake » pour listBackups (groupe = endpointId ?? '' | db). */
function autoBackupEntry(db: string, ageMs: number, endpointId?: string): Record<string, unknown> {
  return {
    file: `backup-${endpointId ? `${endpointId}-` : ''}${db}-x.zip`,
    db,
    createdAt: new Date(Date.now() - ageMs).toISOString(),
    size: 1000,
    tables: 1,
    rows: 0,
    tableList: [],
    auto: true,
    ...(endpointId ? { endpointId } : {}),
  };
}

/** 68 W3 — variante avec état de copie (sweep réessai). */
function autoBackupWithCopy(db: string, ageMs: number, copy: Record<string, unknown>, endpointId?: string): Record<string, unknown> {
  return { ...autoBackupEntry(db, ageMs, endpointId), copy };
}

const isoDow = (d: Date): number => {
  const x = d.getDay();
  return x === 0 ? 7 : x;
};

describe('InfluxAutoBackup.runTick (INF-E plan 54 — D2/D3)', () => {
  it('jamais sauvegardé → échéance immédiate : UNE tâche par tick (verrou K3), params + acteur dédiés', () => {
    const h = makeTickHarness({ freeBytes: 100 * 1024 * 1024 * 1024 });
    h.auto.runTick();
    expect(h.submit).toHaveBeenCalledTimes(1);
    expect(h.submit).toHaveBeenCalledWith('influxdb.backup', { db: 'raw', auto: true }, AUTO_BACKUP_ACTOR);
    // Tick suivant : « raw » en backoff → « consolidated » (ordre des bases).
    h.auto.runTick();
    expect(h.submit).toHaveBeenCalledTimes(2);
    expect(h.submit.mock.calls[1]![1]).toMatchObject({ db: 'consolidated', auto: true });
    // État : dernier cycle + lastRunAt persisté.
    expect(h.auto.getState().lastResult).toEqual({ files: 1, errors: [], pruned: 0 });
    expect(h.auto.getState().lastRunAt).not.toBeNull();
    expect(h.store.getLastRunAt()).not.toBeNull();
  });

  it('groupe global : réussite récente (< intervalle) → pas échu ; la base jamais sauvegardée suit', () => {
    const h = makeTickHarness({
      clients: singleClient('raw'),
      listBackups: [autoBackupEntry('raw', 10 * 60_000)], // 10 min < 24 h
      freeBytes: 100 * 1024 * 1024 * 1024,
    });
    h.auto.runTick();
    expect(h.submit).not.toHaveBeenCalled();
  });

  it('politique daily récente → PAS échu même si l’intervalle global est écoulé (pas de double sauvegarde, D2)', () => {
    // Intervalle global 1 h ; dernière réussite il y a 2 h (l'intervalle serait échu).
    // Politique daily ANCRÉE à now+3 h (déterministe à toute heure — une heure
    // figée comme « 03:00 » rendrait le test dépendant de l'heure d'exécution) :
    // la prochaine occurrence est STRICTEMENT FUTUNE → PAS échu.
    const plus3 = new Date(Date.now() + 3 * 3_600_000);
    const time = `${String(plus3.getHours()).padStart(2, '0')}:${String(plus3.getMinutes()).padStart(2, '0')}`;
    const h = makeTickHarness({
      clients: singleClient('consolidated'),
      listBackups: [autoBackupEntry('consolidated', 2 * 3_600_000)],
      intervalHours: 1,
      policies: [{ db: 'consolidated', schedule: 'daily', time, enabled: true }],
      freeBytes: 100 * 1024 * 1024 * 1024,
    });
    h.auto.runTick();
    expect(h.submit).not.toHaveBeenCalled();
  });

  it('politique : occurrence dépassée → échu, tables de l’entrée transmises (D12)', () => {
    const h = makeTickHarness({
      clients: singleClient('consolidated'),
      listBackups: [autoBackupEntry('consolidated', 2 * 86_400_000)], // il y a 2 jours
      policies: [{ db: 'consolidated', schedule: 'daily', time: '02:00', tables: ['zfs', 'cpu'], enabled: true }],
      freeBytes: 100 * 1024 * 1024 * 1024,
    });
    h.auto.runTick();
    expect(h.submit).toHaveBeenCalledTimes(1);
    expect(h.submit).toHaveBeenCalledWith('influxdb.backup', { db: 'consolidated', tables: ['zfs', 'cpu'], auto: true }, AUTO_BACKUP_ACTOR);
  });

  it('politique weekly : mauvais jour → pas échu ; jour correspondant dépassé → échu', () => {
    const today = isoDow(new Date());
    const tomorrow = (today % 7) + 1;
    // Dernier run IL Y A 26 h (hier, à heure proche) — déterministe à toute heure :
    // - « demain » : la première occurrence du jour demain (00:00) est toujours
    //   STRICTEMENT FUTUNE (demain ≠ aujourd'hui ≠ hier) → pas échu ;
    // - « aujourd'hui » : l'occurrence 00:00 d'aujourd'hui est toujours DÉJÀ
    //   PASSÉE (nous sommes dans la journée) → échu.
    // (Avec 8 jours d'écart, TOUTE occurrence weekly serait par construction
    // dans le passé — le mauvais jour ne serait jamais « pas échu ».)
    const yesterday = 26 * 3_600_000;
    // Mauvais jour (demain) : prochaine occurrence = demain 00:00 → pas échu.
    const h1 = makeTickHarness({
      clients: singleClient('consolidated'),
      listBackups: [autoBackupEntry('consolidated', yesterday)],
      policies: [{ db: 'consolidated', schedule: 'weekly', time: '00:00', weekday: tomorrow, enabled: true }],
      freeBytes: 100 * 1024 * 1024 * 1024,
    });
    h1.auto.runTick();
    expect(h1.submit).not.toHaveBeenCalled();
    // Bon jour (aujourd'hui) 00:00 dépassé → échu.
    const h2 = makeTickHarness({
      clients: singleClient('consolidated'),
      listBackups: [autoBackupEntry('consolidated', yesterday)],
      policies: [{ db: 'consolidated', schedule: 'weekly', time: '00:00', weekday: today, enabled: true }],
      freeBytes: 100 * 1024 * 1024 * 1024,
    });
    h2.auto.runTick();
    expect(h2.submit).toHaveBeenCalledTimes(1);
  });

  it('backoff 30 min : le même groupe n’est pas resoumis au tick suivant', () => {
    const h = makeTickHarness({ clients: singleClient('raw'), freeBytes: 100 * 1024 * 1024 * 1024 });
    h.auto.runTick();
    expect(h.submit).toHaveBeenCalledTimes(1);
    h.auto.runTick();
    h.auto.runTick();
    expect(h.submit).toHaveBeenCalledTimes(1); // backoff — pas de tempête de retries
  });

  it('verrou K3 occupé (TaskBusyError) → reporté SANS backoff (retry au tick suivant)', () => {
    const h = makeTickHarness({ clients: singleClient('raw'), busy: true, freeBytes: 100 * 1024 * 1024 * 1024 });
    h.auto.runTick();
    expect(h.submit).toHaveBeenCalledTimes(1);
    h.auto.runTick();
    expect(h.submit).toHaveBeenCalledTimes(2); // retry immédiat (pas de backoff)
    expect(h.auto.getState().lastResult?.errors[0]).toContain('verrou tâches occupé');
  });

  it('désactivé (enabled false) / influx désactivé / runner non démarré → no-op', () => {
    const h1 = makeTickHarness({ clients: singleClient('raw') });
    h1.store.set({ enabled: false, intervalHours: 24, keepPerDb: 7 });
    h1.auto.runTick();
    expect(h1.submit).not.toHaveBeenCalled();

    const h2 = makeTickHarness({ clients: singleClient('raw'), influxEnabled: false });
    h2.auto.runTick();
    expect(h2.submit).not.toHaveBeenCalled();

    const h3 = makeTickHarness({ clients: singleClient('raw'), runnerStarted: false });
    h3.auto.runTick();
    expect(h3.submit).not.toHaveBeenCalled();
  });

  it('garde disque (D8) : espace insuffisant → groupe sauté, aucune tâche, erreur collectée', () => {
    const h = makeTickHarness({ clients: singleClient('raw'), freeBytes: 1024 }); // 1 KiB < 2 GiB
    h.auto.runTick();
    expect(h.submit).not.toHaveBeenCalled();
    expect(h.auto.getState().lastResult?.errors[0]).toContain('espace disque insuffisant');
    expect(h.auto.getGuardErrors().size).toBe(1);
  });

  it('shard : endpointId transmis dans les params (groupe par instance)', () => {
    const h = makeTickHarness({
      listBackups: [
        autoBackupEntry('raw', 0),
        autoBackupEntry('consolidated', 0),
        autoBackupEntry('rrd', 0),
      ], // globales récentes ; ep-a jamais sauvegardé
      freeBytes: 100 * 1024 * 1024 * 1024,
    });
    h.auto.runTick();
    expect(h.submit).toHaveBeenCalledTimes(1);
    expect(h.submit).toHaveBeenCalledWith('influxdb.backup', { db: 'raw', endpointId: 'ep-a', auto: true }, AUTO_BACKUP_ACTOR);
  });

  it('getState().running = tâche active du planificateur (acteur dédié) — pas les manuelles', () => {
    const h = makeTickHarness({ clients: singleClient('raw') });
    expect(h.auto.getState().running).toBe(false);
    (h.ctx.tasks as { activeTask: () => unknown }).activeTask = () => ({
      id: 't2', kind: 'influxdb.backup', status: 'running', createdAt: '', actor: AUTO_BACKUP_ACTOR,
    });
    expect(h.auto.getState().running).toBe(true);
    (h.ctx.tasks as { activeTask: () => unknown }).activeTask = () => ({
      id: 't3', kind: 'influxdb.backup', status: 'running', createdAt: '', actor: 'test-admin',
    });
    expect(h.auto.getState().running).toBe(false); // manuelle → hors planificateur
  });

  it('start() : tick fixe ≤ 60 s (rattrapage naturel) ; nextRunAt null quand désactivé / stop()', () => {
    const h = makeTickHarness();
    const before = Date.now();
    h.auto.start();
    const next = h.auto.getState().nextRunAt;
    expect(next).not.toBeNull();
    expect(next!).toBeGreaterThanOrEqual(before + 55_000);
    expect(next!).toBeLessThanOrEqual(before + 65_000);
    h.auto.stop();
    expect(h.auto.getState().nextRunAt).toBeNull();
  });

  it('start() : dernier run récent (fichier) → tick toujours ≤ 60 s (l’échéance par groupe est évaluée dans runTick)', () => {
    writeFileSync(storeFile(), JSON.stringify({ enabled: true, intervalHours: 24, keepPerDb: 7, lastRunAt: new Date().toISOString() }));
    const store = new InfluxBackupConfigStore(storeFile(), logger, { intervalHours: 24, keepPerDb: 7 });
    store.init();
    const ctx = makeCtx(fakeClients());
    const archiver = { listBackups: vi.fn(() => []), backupDatabase: vi.fn(), pruneGroup: vi.fn() } as never;
    const auto = new InfluxAutoBackup(ctx, archiver, store, undefined, () => null);
    auto.start();
    const next = auto.getState().nextRunAt!;
    expect(next).toBeLessThanOrEqual(Date.now() + 65_000);
    auto.stop();
  });

  it('reschedule() après PUT : désactivation → inactif (nextRunAt null)', () => {
    const h = makeTickHarness();
    h.auto.start();
    expect(h.auto.getState().nextRunAt).not.toBeNull();
    h.store.set({ enabled: false, intervalHours: 24, keepPerDb: 7 });
    h.auto.reschedule();
    expect(h.auto.getState().nextRunAt).toBeNull();
    h.auto.stop();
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


describe('68 W3 — sweep réessai copie (runTick)', () => {
  it('copie échouée (sous cap + throttle écoulé) → submit influxdb.backup.copy', () => {
    const h = makeTickHarness({
      clients: singleClient('raw'),
      listBackups: [autoBackupWithCopy('raw', 3_600_000, { dir: '/tmp/copies', at: new Date().toISOString(), ok: false, error: 'x', attempts: 1, lastTryAt: Date.now() - 20 * 60_000 })],
    });
    h.store.set({ enabled: true, intervalHours: 24, keepPerDb: 7, copyDir: '/tmp/copies' });
    h.auto.runTick();
    expect(h.submit).toHaveBeenCalledWith('influxdb.backup.copy', { file: 'backup-raw-x.zip' }, expect.anything());
  });

  it('cap atteint (attempts ≥ 3) → AUCUN submit', () => {
    const h = makeTickHarness({
      clients: singleClient('raw'),
      listBackups: [autoBackupWithCopy('raw', 3_600_000, { dir: '/tmp/copies', at: new Date().toISOString(), ok: false, error: 'x', attempts: 3, lastTryAt: Date.now() - 20 * 60_000 })],
    });
    h.store.set({ enabled: true, intervalHours: 24, keepPerDb: 7, copyDir: '/tmp/copies' });
    h.auto.runTick();
    expect(h.submit).not.toHaveBeenCalled();
  });

  it('throttle non écoulé (< 15 min) → AUCUN submit', () => {
    const h = makeTickHarness({
      clients: singleClient('raw'),
      listBackups: [autoBackupWithCopy('raw', 3_600_000, { dir: '/tmp/copies', at: new Date().toISOString(), ok: false, error: 'x', attempts: 1, lastTryAt: Date.now() - 60_000 })],
    });
    h.store.set({ enabled: true, intervalHours: 24, keepPerDb: 7, copyDir: '/tmp/copies' });
    h.auto.runTick();
    expect(h.submit).not.toHaveBeenCalled();
  });

  it('copyDir absent → AUCUN submit même si copie échouée', () => {
    const h = makeTickHarness({
      clients: singleClient('raw'),
      listBackups: [autoBackupWithCopy('raw', 3_600_000, { dir: '/tmp/copies', at: new Date().toISOString(), ok: false, error: 'x', attempts: 1, lastTryAt: Date.now() - 20 * 60_000 })],
    });
    h.store.set({ enabled: true, intervalHours: 24, keepPerDb: 7 });
    h.auto.runTick();
    expect(h.submit).not.toHaveBeenCalled();
  });

  it('sauvegarde DUE en même temps → la sauvegarde prime, pas le sweep (une tâche K3)', () => {
    const h = makeTickHarness({
      clients: singleClient('raw'),
      listBackups: [autoBackupWithCopy('raw', 25 * 3_600_000, { dir: '/tmp/copies', at: new Date().toISOString(), ok: false, error: 'x', attempts: 1, lastTryAt: Date.now() - 20 * 60_000 })],
      intervalHours: 24,
    });
    h.store.set({ enabled: true, intervalHours: 24, keepPerDb: 7, copyDir: '/tmp/copies' });
    h.auto.runTick();
    expect(h.submit).toHaveBeenCalledTimes(1);
    expect(h.submit).toHaveBeenCalledWith('influxdb.backup', expect.objectContaining({ db: 'raw' }), expect.anything());
  });
});


describe('69 W1 — INF-F : politique par instance (worker)', () => {
  it("endpoints=['ep-a'] → seule le groupe ep-a suit la politique (globale = intervalle)", () => {
    const h = makeTickHarness({
      clients: fakeClients(),
      listBackups: [
        // globale : toutes récentes (1 h) → pas échues (intervalle 24 h)
        autoBackupEntry('raw', 3_600_000),
        autoBackupEntry('consolidated', 3_600_000),
        autoBackupEntry('rrd', 3_600_000),
        // ep-a : raw VIEUX (politique daily échue) ; agg-b/rrd récentes
        autoBackupWithCopy('raw', 25 * 3_600_000, { dir: '/x', at: '', ok: true }, 'ep-a'),
        autoBackupEntry('agg-b', 3_600_000, 'ep-a'),
        autoBackupEntry('rrd', 3_600_000, 'ep-a'),
      ],
      policies: [{ db: 'raw', schedule: 'daily', time: '02:00', enabled: true, endpoints: ['ep-a'] }],
    });
    h.auto.runTick();
    expect(h.submit).toHaveBeenCalledTimes(1);
    expect(h.submit).toHaveBeenCalledWith(
      'influxdb.backup',
      expect.objectContaining({ db: 'raw', endpointId: 'ep-a' }),
      expect.anything(),
    );
  });

  it('entrées endpoints disjointes même db → chacune ciblée (pas d\'ambiguïté)', () => {
    const h = makeTickHarness({
      clients: fakeClients(),
      listBackups: [
        autoBackupEntry('raw', 3_600_000),
        autoBackupEntry('consolidated', 3_600_000),
        autoBackupEntry('rrd', 3_600_000),
        autoBackupEntry('raw', 25 * 3_600_000, 'ep-a'),
        autoBackupEntry('agg-b', 3_600_000, 'ep-a'),
        autoBackupEntry('rrd', 3_600_000, 'ep-a'),
      ],
      policies: [
        { db: 'raw', schedule: 'daily', time: '02:00', enabled: true, endpoints: ['ep-a'] },
        { db: 'raw', schedule: 'daily', time: '02:00', enabled: true, endpoints: ['ep-b'] },
      ],
    });
    h.auto.runTick();
    // ep-a échue → soumise AVEC endpointId ; ep-b n'existe pas (hors clients) → rien.
    expect(h.submit).toHaveBeenCalledTimes(1);
    expect(h.submit).toHaveBeenCalledWith('influxdb.backup', expect.objectContaining({ endpointId: 'ep-a' }), expect.anything());
  });

  it('enabled:false → politique ignorée (repli intervalle global — correctif 69 W1)', () => {
    const h = makeTickHarness({
      clients: singleClient('raw'),
      listBackups: [autoBackupEntry('raw', 25 * 3_600_000)],
      policies: [{ db: 'raw', schedule: 'daily', time: '02:00', enabled: false }],
    });
    h.auto.runTick();
    expect(h.submit).toHaveBeenCalledTimes(1);
    const params = h.submit.mock.calls[0][1] as Record<string, unknown>;
    expect(params).toMatchObject({ db: 'raw', auto: true });
    expect(params.endpointId).toBeUndefined(); // globale — pas de politique ciblée
  });
});
