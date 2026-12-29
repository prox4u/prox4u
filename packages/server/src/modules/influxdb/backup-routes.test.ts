import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { strToU8, zipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { AppContext } from '../../core/poller.js';
import { InfluxBackupConfigStore } from '../../core/influx-auto-backup.js';
import { InfluxBackupPolicyStore } from '../../core/influx-backup-policy.js';
import { InfluxArchiver } from '../../core/influx-archiver.js';
import { TaskBusyError } from '../../core/task-store.js';
import { registerInfluxBackupAdminRoutes } from './backup-routes.js';

/**
 * Chantier 31 lot 4a — routes admin /api/admin/influx-backup :
 * GET (config + état + fichier) / PUT (validation 400 bad-influx-backup,
 * persistance store, reschedule immédiat, trace audit admin).
 * Le guard rôle admin est porté par le hook /api/admin/* (testé dans
 * modules/auth/guard.test.ts) — le harnais pose authUser comme shard-routes.test.ts.
 */

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'influx-bakroutes-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface AutoBackupMock {
  getState: ReturnType<typeof vi.fn>;
  reschedule: ReturnType<typeof vi.fn>;
}

interface PolicyStub {
  get: () => unknown[];
  /** `never[]` (type du fond) : le store RÉEL (set(BackupPolicyEntry[])) y est assignable. */
  set?: (entries: never[]) => void;
  getPath?: () => string;
}

function makeCtx(
  over: {
    store?: InfluxBackupConfigStore | null;
    auto?: AutoBackupMock;
    backupDir?: string;
    /** INF-E (plan 54 — D2/D7) — store de politique (réel ou stub). */
    policy?: PolicyStub | null;
    /** INF-E (D7) — archiver (listBackups pour l'état carte). */
    archiver?: unknown;
    /** INF-E (D7) — TaskStore (list des tâches failed pour l'état carte). */
    tasks?: { list: (filter?: unknown) => Array<Record<string, unknown>> } | null;
    /** INF-E (D7) — routeurs de shards (shardClientsWithIds). */
    influxShards?: { allWithIds: () => Array<{ client: Record<string, unknown>; endpointId: string | null }>; shardEndpointIds?: () => string[] } | null;
    /** INF-E (D4) — runner de tâches (submit pour la route verify). */
    runner?: { submit: ReturnType<typeof vi.fn> } | null;
  } = {},
): { ctx: AppContext; store: InfluxBackupConfigStore | null; auto: AutoBackupMock } {
  const store = over.store === null ? null : (over.store ?? new InfluxBackupConfigStore(path.join(dir, 'influx-backup.json'), logger, { intervalHours: 24, keepPerDb: 7 }));
  store?.init();
  const auto: AutoBackupMock = over.auto ?? {
    getState: vi.fn(() => ({ enabled: true, intervalHours: 24, keepPerDb: 7, running: false, lastRunAt: null, nextRunAt: null, lastResult: null })),
    reschedule: vi.fn(),
  };
  const ctx = {
    logger,
    // INF-E (plan 54 — D6) : la route DELETE lit ctx.config.influx.backupDir.
    config: { influx: { backupDir: over.backupDir ?? path.join(dir, 'backups') } },
    // INF-E (D7) : client « global » pour shardClientsWithIds (repli sans shards).
    influx: { enabled: true, rawDb: 'raw', aggDb: 'consolidated', rrdDb: 'rrd' },
    influxShards: over.influxShards ?? undefined,
    archiver: over.archiver ?? undefined,
    tasks: over.tasks ?? undefined,
    tasksRunner: over.runner ?? undefined,
    influxBackupStore: store ?? undefined,
    influxBackupPolicy: over.policy ?? undefined,
    autoBackup: store ? (auto as never) : undefined,
    auth: {
      store: { userById: (id: string) => ({ id, username: `user-${id}` }) },
      audit: { append: vi.fn() },
    },
  } as unknown as AppContext;
  return { ctx, store, auto };
}

async function boot(ctx: AppContext): Promise<FastifyInstance> {
  const app = Fastify();
  app.addHook('onRequest', async (req) => {
    req.authUser = { id: 'u1', username: 'u1', role: 'admin', groupIds: [] };
  });
  registerInfluxBackupAdminRoutes(app, ctx);
  await app.ready();
  return app;
}

describe('GET /api/admin/influx-backup', () => {
  it('config + état + fichier', async () => {
    const { ctx, store } = makeCtx();
    const app = await boot(ctx);
    const res = await app.inject({ method: 'GET', url: '/api/admin/influx-backup' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { config: unknown; state: unknown; file: string };
    expect(body.config).toEqual({ enabled: true, intervalHours: 24, keepPerDb: 7 });
    expect(body.state).toMatchObject({ enabled: true });
    expect(body.file).toBe(store?.getPath());
    await app.close();
  });

  it('store non monté → 503', async () => {
    const { ctx } = makeCtx({ store: null });
    const app = await boot(ctx);
    const res = await app.inject({ method: 'GET', url: '/api/admin/influx-backup' });
    expect(res.statusCode).toBe(503);
    await app.close();
  });
});

describe('PUT /api/admin/influx-backup', () => {
  it('payload valide → store mis à jour, reschedule immédiat, audit tracé (avant/après)', async () => {
    const { ctx, store, auto } = makeCtx();
    const app = await boot(ctx);
    const res = await app.inject({
      method: 'PUT',
      url: '/api/admin/influx-backup',
      payload: { enabled: true, intervalHours: 12, keepPerDb: 30 },
    });
    expect(res.statusCode).toBe(200);
    expect(store?.get()).toEqual({ enabled: true, intervalHours: 12, keepPerDb: 30 });
    expect(auto.reschedule).toHaveBeenCalledTimes(1);
    const audit = (ctx.auth.audit.append as unknown as ReturnType<typeof vi.fn>);
    expect(audit).toHaveBeenCalledTimes(1);
    const [actor, action, target, details] = audit.mock.calls[0]!;
    expect(action).toBe('influxBackup.update');
    expect(target).toBe('influx-backup.json');
    expect(details).toMatchObject({ before: { intervalHours: 24 }, after: { intervalHours: 12, keepPerDb: 30 } });
    expect(actor).toMatchObject({ id: 'u1' });
    // Persisté sur disque.
    const onDisk = JSON.parse(readFileSync(store?.getPath() as string, 'utf8')) as Record<string, unknown>;
    expect(onDisk).toMatchObject({ intervalHours: 12, keepPerDb: 30 });
    await app.close();
  });

  it('payload partiel → champs omis conservés', async () => {
    const { ctx, store } = makeCtx();
    const app = await boot(ctx);
    const res = await app.inject({ method: 'PUT', url: '/api/admin/influx-backup', payload: { keepPerDb: 3 } });
    expect(res.statusCode).toBe(200);
    expect(store?.get()).toEqual({ enabled: true, intervalHours: 24, keepPerDb: 3 });
    await app.close();
  });

  it('réactivation d’une config désactivée → intervalle conservé (24 h seed env)', async () => {
    const file = path.join(dir, 'influx-backup.json');
    const { writeFileSync } = await import('node:fs');
    // Forme écrite par le constructeur quand l'env donne intervalle 0 : enabled false, intervalle 24.
    writeFileSync(file, JSON.stringify({ enabled: false, intervalHours: 24, keepPerDb: 7 }));
    const store = new InfluxBackupConfigStore(file, logger, { intervalHours: 24, keepPerDb: 7 });
    store.init();
    const { ctx } = makeCtx({ store });
    const app = await boot(ctx);
    const res = await app.inject({ method: 'PUT', url: '/api/admin/influx-backup', payload: { enabled: true } });
    expect(res.statusCode).toBe(200);
    expect(store.get()).toEqual({ enabled: true, intervalHours: 24, keepPerDb: 7 });
    await app.close();
  });

  it('payloads invalides → 400 bad-influx-backup, store inchangé', async () => {
    const { ctx, store } = makeCtx();
    const app = await boot(ctx);
    for (const payload of [
      { intervalHours: 0 }, // hors bornes (1..720)
      { intervalHours: 1.5 }, // non entier
      { keepPerDb: 0 }, // hors bornes
      { keepPerDb: 366 }, // hors bornes
      { enabled: 'oui' }, // non booléen
      [1, 2], // tableau
    ]) {
      const res = await app.inject({ method: 'PUT', url: '/api/admin/influx-backup', payload: payload as never });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: 'bad-influx-backup' });
    }
    // Chaîne JSON (content-type explicite — sans, light-my-request envoie 415).
    const resStr = await app.inject({
      method: 'PUT',
      url: '/api/admin/influx-backup',
      headers: { 'content-type': 'application/json' },
      payload: '"pas-un-objet"',
    });
    expect(resStr.statusCode).toBe(400);
    expect(store?.get()).toEqual({ enabled: true, intervalHours: 24, keepPerDb: 7 });
    await app.close();
  });

  it('store non monté → 503', async () => {
    const { ctx } = makeCtx({ store: null });
    const app = await boot(ctx);
    const res = await app.inject({ method: 'PUT', url: '/api/admin/influx-backup', payload: { enabled: true } });
    expect(res.statusCode).toBe(503);
    await app.close();
  });
});

// ---------------------------------------------------------------------------
// INF-E (plan 54) — champs D4/D5 au PUT + suppression manuelle D6
// ---------------------------------------------------------------------------

describe('PUT /api/admin/influx-backup — INF-E (D4 verifyAfterBackup / D5 copyDir)', () => {
  it('payload valide → champs persistés (trim copyDir) + audit after complet', async () => {
    const { ctx, store } = makeCtx();
    const app = await boot(ctx);
    const res = await app.inject({
      method: 'PUT',
      url: '/api/admin/influx-backup',
      payload: { verifyAfterBackup: true, copyDir: '  /mnt/copies  ' },
    });
    expect(res.statusCode).toBe(200);
    expect(store?.get()).toMatchObject({ verifyAfterBackup: true, copyDir: '/mnt/copies' });
    const onDisk = JSON.parse(readFileSync(store?.getPath() as string, 'utf8')) as Record<string, unknown>;
    expect(onDisk).toMatchObject({ verifyAfterBackup: true, copyDir: '/mnt/copies' });
    const audit = ctx.auth.audit.append as unknown as ReturnType<typeof vi.fn>;
    expect(audit.mock.calls[0]![3]).toMatchObject({ after: { verifyAfterBackup: true, copyDir: '/mnt/copies' } });
    await app.close();
  });

  it('copyDir null → vidage ; champs omis → conservés', async () => {
    const { ctx, store } = makeCtx();
    const app = await boot(ctx);
    await app.inject({ method: 'PUT', url: '/api/admin/influx-backup', payload: { verifyAfterBackup: true, copyDir: '/mnt/x' } });
    const res = await app.inject({ method: 'PUT', url: '/api/admin/influx-backup', payload: { copyDir: null } });
    expect(res.statusCode).toBe(200);
    expect(store?.get().copyDir).toBeUndefined();
    expect(store?.get().verifyAfterBackup).toBe(true); // conservé (omis du payload)
    await app.close();
  });

  it('valeurs invalides → 400 bad-influx-backup (store inchangé)', async () => {
    const { ctx, store } = makeCtx();
    const app = await boot(ctx);
    for (const payload of [
      { verifyAfterBackup: 'oui' }, // non booléen
      { copyDir: 42 }, // non chaîne
      { copyDir: 'a\nb' }, // caractère de contrôle
      { copyDir: 'x'.repeat(4097) }, // borné 4096
    ]) {
      const res = await app.inject({ method: 'PUT', url: '/api/admin/influx-backup', payload });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: 'bad-influx-backup' });
    }
    expect(store?.get()).toEqual({ enabled: true, intervalHours: 24, keepPerDb: 7 });
    await app.close();
  });
});

describe('POST /api/admin/influx-backup/delete (INF-E plan 54 — D6)', () => {
  function mkBackup(backupDir: string, file = 'backup-raw-2026-12-28-010000.zip'): string {
    mkdirSync(backupDir, { recursive: true });
    writeFileSync(path.join(backupDir, file), 'ZIP-factice');
    writeFileSync(path.join(backupDir, `${file.slice(0, -'.zip'.length)}.manifest.json`), JSON.stringify({ db: 'raw' }));
    return file;
  }

  it('sauvegarde existante → ZIP + compagnon supprimés, réponse { deleted }, audit influxBackup.delete', async () => {
    const backupDir = path.join(dir, 'backups');
    const file = mkBackup(backupDir);
    const { ctx } = makeCtx({ backupDir });
    const app = await boot(ctx);
    const res = await app.inject({ method: 'POST', url: '/api/admin/influx-backup/delete', payload: { file } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ deleted: file });
    expect(existsSync(path.join(backupDir, file))).toBe(false);
    expect(existsSync(path.join(backupDir, `${file.slice(0, -'.zip'.length)}.manifest.json`))).toBe(false);
    const audit = ctx.auth.audit.append as unknown as ReturnType<typeof vi.fn>;
    expect(audit).toHaveBeenCalledTimes(1);
    const [actor, action, target, details] = audit.mock.calls[0]!;
    expect(action).toBe('influxBackup.delete');
    expect(target).toBe(file);
    expect(details).toEqual({ file });
    expect(actor).toMatchObject({ id: 'u1' });
    await app.close();
  });

  it('sauvegarde inconnue → 404 file-not-found', async () => {
    const { ctx } = makeCtx();
    const app = await boot(ctx);
    const res = await app.inject({
      method: 'POST',
      url: '/api/admin/influx-backup/delete',
      payload: { file: 'backup-raw-2020-01-01-000000.zip' },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: 'file-not-found' });
    await app.close();
  });

  it('noms invalides (traversée, format, absent) → 400 bad-file', async () => {
    const backupDir = path.join(dir, 'backups');
    mkBackup(backupDir);
    const { ctx } = makeCtx({ backupDir });
    const app = await boot(ctx);
    for (const payload of [
      { file: '../../etc/passwd' }, // traversée
      { file: 'evil.zip' }, // préfixe backup- requis
      { file: 'backup-x.zip; rm -rf /' }, // caractères interdits
      { file: 42 }, // non chaîne
      {}, // file absent
    ]) {
      const res = await app.inject({ method: 'POST', url: '/api/admin/influx-backup/delete', payload });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: 'bad-file' });
    }
    // Aucune suppression n'a eu lieu.
    expect(existsSync(path.join(backupDir, 'backup-raw-2026-12-28-010000.zip'))).toBe(true);
    await app.close();
  });
});

// ---------------------------------------------------------------------------
// INF-E (plan 54 — D7/D2/D4) : état carte « Sauvegardes », politique, verify
// ---------------------------------------------------------------------------

interface StatusGroup {
  endpointId: string | null;
  db: string;
  status: string;
  nextRunAt: number | null;
  last: unknown;
  verify: { ok: boolean } | null;
  copy: { ok: boolean; error?: string } | null;
}

describe('GET /api/influx-backup/status (INF-E plan 54 — D7)', () => {
  it('états par groupe (ok/late/failed/never) + verify/copy relayés + disques + scheduler', async () => {
    const backupDir = path.join(dir, 'backups');
    const copyDir = path.join(dir, 'copies');
    mkdirSync(backupDir, { recursive: true });
    mkdirSync(copyDir, { recursive: true });
    const now = Date.now();
    const store = new InfluxBackupConfigStore(path.join(dir, 'influx-backup.json'), logger, { intervalHours: 24, keepPerDb: 7, copyDir });
    store.init();
    const policy = new InfluxBackupPolicyStore(path.join(dir, 'influx-backup-policy.json'), logger);
    policy.init();
    policy.set([{ db: 'consolidated', schedule: 'daily', time: '02:00', enabled: true }]);
    const client = { rawDb: 'raw', aggDb: 'consolidated', rrdDb: 'rrd' };
    const { ctx } = makeCtx({
      store,
      backupDir,
      policy,
      archiver: {
        listBackups: () => [
          // global/raw : réussite auto il y a 1 h → ok (intervalle 24 h) + verify/copy relayés.
          {
            file: 'backup-raw-ok.zip', db: 'raw', createdAt: new Date(now - 3_600_000).toISOString(),
            size: 100, tables: 2, rows: 10, tableList: [], auto: true,
            verify: { at: new Date(now - 1_800_000).toISOString(), ok: true, note: 'empreinte conforme' },
            copy: { dir: copyDir, at: new Date(now - 1_700_000).toISOString(), ok: false, error: 'EACCES' },
          },
          // global/consolidated : politique daily, dernière réussite il y a 30 h → late
          // (fenêtre 24 h + marge max(1 h, 2,4 h) = 26,4 h < 30 h).
          {
            file: 'backup-consolidated-late.zip', db: 'consolidated', createdAt: new Date(now - 30 * 3_600_000).toISOString(),
            size: 50, tables: 1, rows: 5, tableList: [], auto: true,
          },
          // globale + shard ep-a (même dédoublonnage que le planificateur).
        ],
      },
      tasks: {
        list: () => [
          // global/rrd : tentative ÉCHOUÉE il y a 2 h, aucune réussite → failed.
          { id: 't-fail', kind: 'influxdb.backup', status: 'failed', params: { db: 'rrd', auto: true }, finishedAt: new Date(now - 2 * 3_600_000).toISOString() },
          // tâche sans params lisibles → ignorée.
          { id: 't-sans', kind: 'influxdb.backup', status: 'failed', params: null, finishedAt: new Date(now - 3_600_000).toISOString() },
        ],
      },
      influxShards: { allWithIds: () => [{ client, endpointId: null }, { client, endpointId: 'ep-a' }] },
      auto: {
        getState: vi.fn(() => ({
          enabled: true, intervalHours: 24, keepPerDb: 7, verifyAfterBackup: true, copyDir,
          running: false, lastRunAt: null, nextRunAt: null, lastResult: null,
        })),
        reschedule: vi.fn(),
      },
    });
    const app = await boot(ctx);
    const res = await app.inject({ method: 'GET', url: '/api/influx-backup/status' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { groups: StatusGroup[]; disks: Array<{ path: string; free: number; total: number }>; scheduler: Record<string, unknown>; fetchedAt: number };
    const byKey = new Map(body.groups.map((g) => [`${g.endpointId ?? ''}|${g.db}`, g]));
    // États dérivés (deriveBackupStatus — pur shared).
    expect(byKey.get('|raw')!.status).toBe('ok');
    expect(byKey.get('|consolidated')!.status).toBe('late');
    expect(byKey.get('|rrd')!.status).toBe('failed');
    expect(byKey.get('ep-a|raw')!.status).toBe('never'); // shard jamais sauvegardé
    expect(byKey.get('ep-a|raw')!.last).toBeNull();
    // verify/copy de la dernière sauvegarde relayés (D4/D5).
    expect(byKey.get('|raw')!.verify).toMatchObject({ ok: true });
    expect(byKey.get('|raw')!.copy).toMatchObject({ ok: false, error: 'EACCES' });
    // Prochaines exécutions : ok → future (dernière + 24 h) ; late/never → « maintenant » (tick ≤ 60 s).
    expect(byKey.get('|raw')!.nextRunAt!).toBeGreaterThan(body.fetchedAt);
    expect(byKey.get('|consolidated')!.nextRunAt).toBe(body.fetchedAt);
    expect(byKey.get('ep-a|raw')!.nextRunAt).toBe(body.fetchedAt);
    // Disques : backupDir + copyDir (réels, statfs).
    expect(body.disks.map((d) => d.path).sort()).toEqual([backupDir, copyDir].sort());
    for (const d of body.disks) {
      expect(d.free).toBeGreaterThan(0);
      expect(d.total).toBeGreaterThan(0);
    }
    // Scheduler : état du planificateur (verifyAfterBackup/copyDir mappés).
    expect(body.scheduler).toMatchObject({ enabled: true, running: false, intervalHours: 24, keepPerDb: 7, verifyAfterBackup: true, copyDir });
    await app.close();
  });

  it('store ou archiver absent → 503', async () => {
    const { ctx } = makeCtx({ store: null });
    const app1 = await boot(ctx);
    const res1 = await app1.inject({ method: 'GET', url: '/api/influx-backup/status' });
    expect(res1.statusCode).toBe(503);
    await app1.close();
    const { ctx: ctx2 } = makeCtx(); // archiver absent par défaut
    const app2 = await boot(ctx2);
    const res2 = await app2.inject({ method: 'GET', url: '/api/influx-backup/status' });
    expect(res2.statusCode).toBe(503);
    await app2.close();
  });

  it('planificateur désactivé → nextRunAt null (tous groupes)', async () => {
    const store = new InfluxBackupConfigStore(path.join(dir, 'influx-backup.json'), logger, { intervalHours: 24, keepPerDb: 7 });
    store.init();
    store.set({ enabled: false, intervalHours: 24, keepPerDb: 7 });
    const { ctx } = makeCtx({
      store,
      archiver: { listBackups: () => [] },
      auto: { getState: vi.fn(() => ({ enabled: false, intervalHours: 24, keepPerDb: 7, running: false, lastRunAt: null, nextRunAt: null, lastResult: null })), reschedule: vi.fn() },
    });
    const app = await boot(ctx);
    const res = await app.inject({ method: 'GET', url: '/api/influx-backup/status' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { groups: StatusGroup[] };
    expect(body.groups.every((g) => g.nextRunAt === null)).toBe(true);
    expect(body.groups.every((g) => g.status === 'never')).toBe(true);
    await app.close();
  });
});

describe('GET/PUT /api/admin/influx-backup/policy (INF-E plan 54 — D2)', () => {
  it('GET : entrées + fichier ; store non monté → 503', async () => {
    const policy = new InfluxBackupPolicyStore(path.join(dir, 'influx-backup-policy.json'), logger);
    policy.init();
    policy.set([{ db: 'consolidated', schedule: 'daily', time: '02:00', enabled: true }]);
    const { ctx } = makeCtx({ policy });
    const app = await boot(ctx);
    const res = await app.inject({ method: 'GET', url: '/api/admin/influx-backup/policy' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ entries: [{ db: 'consolidated', schedule: 'daily', time: '02:00' }], file: policy.getPath() });
    await app.close();
    const { ctx: ctx2 } = makeCtx({ policy: null });
    const app2 = await boot(ctx2);
    const res2 = await app2.inject({ method: 'GET', url: '/api/admin/influx-backup/policy' });
    expect(res2.statusCode).toBe(503);
    await app2.close();
  });

  it('PUT valide → persisté (normalisé) + reschedule immédiat + audit (avant/après) ; tableau nu accepté', async () => {
    const policy = new InfluxBackupPolicyStore(path.join(dir, 'influx-backup-policy.json'), logger);
    policy.init();
    const { ctx, auto } = makeCtx({ policy });
    const app = await boot(ctx);
    const res = await app.inject({
      method: 'PUT',
      url: '/api/admin/influx-backup/policy',
      payload: { entries: [{ db: 'consolidated', schedule: 'daily', time: '02:00', keep: { count: 14, days: 30 } }] },
    });
    expect(res.statusCode).toBe(200);
    expect(policy.get()).toEqual([{ db: 'consolidated', schedule: 'daily', time: '02:00', keep: { count: 14, days: 30 }, enabled: true }]);
    expect(auto.reschedule).toHaveBeenCalledTimes(1); // hot reload (piège 13)
    const audit = ctx.auth.audit.append as unknown as ReturnType<typeof vi.fn>;
    expect(audit).toHaveBeenCalledTimes(1);
    const [actor, action, target, details] = audit.mock.calls[0]!;
    expect(action).toBe('influxBackup.policy.update');
    expect(target).toBe('influx-backup-policy.json');
    expect(details).toMatchObject({ before: [], after: [{ db: 'consolidated', schedule: 'daily' }] });
    expect(actor).toMatchObject({ id: 'u1' });
    // Tableau NU accepté aussi.
    const res2 = await app.inject({
      method: 'PUT',
      url: '/api/admin/influx-backup/policy',
      payload: [{ db: 'raw', schedule: 'weekly', time: '04:30', weekday: 3 }],
    });
    expect(res2.statusCode).toBe(200);
    expect(policy.get()).toEqual([{ db: 'raw', schedule: 'weekly', time: '04:30', weekday: 3, enabled: true }]);
    await app.close();
  });

  it('PUT invalide → 400 bad-influx-backup-policy (cron → V2, db en DOUBLE, weekly sans weekday, non-tableau)', async () => {
    const policy = new InfluxBackupPolicyStore(path.join(dir, 'influx-backup-policy.json'), logger);
    policy.init();
    const { ctx, auto } = makeCtx({ policy });
    const app = await boot(ctx);
    const cron = await app.inject({
      method: 'PUT', url: '/api/admin/influx-backup/policy',
      payload: { entries: [{ db: 'raw', schedule: 'cron', time: '02:00' }] },
    });
    expect(cron.statusCode).toBe(400);
    expect(cron.json()).toMatchObject({ code: 'bad-influx-backup-policy' });
    // 68 W1 — cron SANS expression → 400 message porteur (remplace le rejet D1 « V2 »).
    expect(cron.json().message).toContain('cron');
    const dup = await app.inject({
      method: 'PUT', url: '/api/admin/influx-backup/policy',
      payload: { entries: [{ db: 'raw', schedule: 'daily', time: '02:00' }, { db: 'raw', schedule: 'weekly', time: '02:00', weekday: 1 }] },
    });
    expect(dup.statusCode).toBe(400);
    expect(dup.json().message).toContain('DOUBLE');
    const noWeekday = await app.inject({
      method: 'PUT', url: '/api/admin/influx-backup/policy',
      payload: { entries: [{ db: 'raw', schedule: 'weekly', time: '02:00' }] },
    });
    expect(noWeekday.statusCode).toBe(400);
    const notArray = await app.inject({ method: 'PUT', url: '/api/admin/influx-backup/policy', payload: { entries: 'non' } });
    expect(notArray.statusCode).toBe(400);
    // Store inchangé + pas de reschedule sur erreur.
    expect(policy.get()).toEqual([]);
    expect(auto.reschedule).not.toHaveBeenCalled();
    await app.close();
  });

  it('69 W2 — PUT endpoints : inconnu → 400 unknown-instance ; shard réel → 200', async () => {
    const policy = new InfluxBackupPolicyStore(path.join(dir, 'influx-backup-policy.json'), logger);
    policy.init();
    const { ctx } = makeCtx({
      policy,
      influxShards: { allWithIds: () => [], shardEndpointIds: () => ['ep-a'] },
    });
    const app = await boot(ctx);
    const bad = await app.inject({
      method: 'PUT', url: '/api/admin/influx-backup/policy',
      payload: { entries: [{ db: 'raw', schedule: 'daily', time: '02:00', endpoints: ['inconnu'] }] },
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toMatchObject({ code: 'unknown-instance' });
    expect(bad.json().message).toContain('inconnu');
    const ok = await app.inject({
      method: 'PUT', url: '/api/admin/influx-backup/policy',
      payload: { entries: [{ db: 'raw', schedule: 'daily', time: '02:00', endpoints: ['ep-a'] }] },
    });
    expect(ok.statusCode).toBe(200);
    expect(policy.get()[0].endpoints).toEqual(['ep-a']);
    // Sans shard configuré → tout idEndpoints est inconnu (échec immédiat).
    const { ctx: ctx2 } = makeCtx({ policy, influxShards: null });
    const app2 = await boot(ctx2);
    const bad2 = await app2.inject({
      method: 'PUT', url: '/api/admin/influx-backup/policy',
      payload: { entries: [{ db: 'raw', schedule: 'daily', time: '02:00', endpoints: ['ep-a'] }] },
    });
    expect(bad2.statusCode).toBe(400);
    expect(bad2.json()).toMatchObject({ code: 'unknown-instance' });
    await app.close();
    await app2.close();
  });

  it('68 W1 — PUT cron VALIDE → 200 + entrée persistée avec cron', async () => {
    const policy = new InfluxBackupPolicyStore(path.join(dir, 'influx-backup-policy.json'), logger);
    policy.init();
    const { ctx } = makeCtx({ policy });
    const app = await boot(ctx);
    const r = await app.inject({
      method: 'PUT', url: '/api/admin/influx-backup/policy',
      payload: { entries: [{ db: 'raw', schedule: 'cron', cron: '30 4 * * *', enabled: true }] },
    });
    expect(r.statusCode).toBe(200);
    expect(policy.get()).toEqual([{ db: 'raw', schedule: 'cron', cron: '30 4 * * *', time: '00:00', enabled: true }]);
    await app.close();
  });
});

describe('68 W3 — POST /api/admin/influx-backup/copy (INF-E V2)', () => {
  it('valide → 202 { id, task } kind copy ; nom invalide → 400 ; absent → 404 ; occupé → 409', async () => {
    const backupDir = path.join(dir, 'backups');
    mkdirSync(backupDir, { recursive: true });
    writeFileSync(path.join(backupDir, 'backup-raw-v.zip'), 'ZIP-factice');
    const submit = vi.fn(
      (kind: string, params?: unknown, actor?: string) => ({
        id: 't-c', kind, status: 'queued', createdAt: new Date().toISOString(), params, actor,
      }),
    );
    const { ctx } = makeCtx({ backupDir, runner: { submit } });
    const app = await boot(ctx);
    const ok = await app.inject({ method: 'POST', url: '/api/admin/influx-backup/copy', payload: { file: 'backup-raw-v.zip' } });
    expect(ok.statusCode).toBe(202);
    expect(ok.json().id).toBe('t-c');
    expect(ok.json().task.kind).toBe('influxdb.backup.copy');
    expect(submit).toHaveBeenCalledWith('influxdb.backup.copy', { file: 'backup-raw-v.zip' }, 'u1');
    for (const payload of [{ file: '../../etc/passwd' }, { file: 'evil.zip' }, { file: 42 }, {}]) {
      const res = await app.inject({ method: 'POST', url: '/api/admin/influx-backup/copy', payload });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: 'bad-file' });
    }
    const missing = await app.inject({ method: 'POST', url: '/api/admin/influx-backup/copy', payload: { file: 'backup-inconnu.zip' } });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ code: 'file-not-found' });
    submit.mockImplementation(() => {
      throw new TaskBusyError({ id: 't-x', kind: 'influxdb.restore', status: 'running', createdAt: '' } as never);
    });
    const busy = await app.inject({ method: 'POST', url: '/api/admin/influx-backup/copy', payload: { file: 'backup-raw-v.zip' } });
    expect(busy.statusCode).toBe(409);
    await app.close();
  });
});

describe('POST /api/admin/influx-backup/verify (INF-E plan 54 — D4)', () => {
  it('valide → 202 { id, task } (submit acteur) ; nom invalide → 400 ; absent → 404 ; runner absent → 503 ; occupé → 409', async () => {
    const backupDir = path.join(dir, 'backups');
    mkdirSync(backupDir, { recursive: true });
    writeFileSync(path.join(backupDir, 'backup-raw-v.zip'), 'ZIP-factice');
    const submit = vi.fn(
      (kind: string, params?: unknown, actor?: string) => ({
        id: 't-v', kind, status: 'queued', createdAt: new Date().toISOString(), params, actor,
      }),
    );
    const { ctx } = makeCtx({ backupDir, runner: { submit } });
    const app = await boot(ctx);
    const ok = await app.inject({ method: 'POST', url: '/api/admin/influx-backup/verify', payload: { file: 'backup-raw-v.zip' } });
    expect(ok.statusCode).toBe(202);
    expect(ok.json().id).toBe('t-v');
    expect(ok.json().task.kind).toBe('influxdb.backup.verify');
    expect(submit).toHaveBeenCalledWith('influxdb.backup.verify', { file: 'backup-raw-v.zip' }, 'u1');
    for (const payload of [{ file: '../../etc/passwd' }, { file: 'evil.zip' }, { file: 42 }, {}]) {
      const res = await app.inject({ method: 'POST', url: '/api/admin/influx-backup/verify', payload });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: 'bad-file' });
    }
    const missing = await app.inject({ method: 'POST', url: '/api/admin/influx-backup/verify', payload: { file: 'backup-inconnu.zip' } });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ code: 'file-not-found' });
    // Verrou K3 occupé → 409 busy.
    submit.mockImplementation(() => {
      throw new TaskBusyError({ id: 't-x', kind: 'influxdb.restore', status: 'running', createdAt: '' } as never);
    });
    const busy = await app.inject({ method: 'POST', url: '/api/admin/influx-backup/verify', payload: { file: 'backup-raw-v.zip' } });
    expect(busy.statusCode).toBe(409);
    expect(busy.json()).toMatchObject({ code: 'busy', active: { id: 't-x', kind: 'influxdb.restore' } });
    await app.close();
    // Runner absent (rôle edge) → 503.
    const { ctx: ctx2 } = makeCtx({ backupDir });
    const app2 = await boot(ctx2);
    const res2 = await app2.inject({ method: 'POST', url: '/api/admin/influx-backup/verify', payload: { file: 'backup-raw-v.zip' } });
    expect(res2.statusCode).toBe(503);
    await app2.close();
  });
});

// ---------------------------------------------------------------------------
// INF-E (plan 54 — D10, commit ⑥) : import d'une sauvegarde ZIP externe
// (multipart streamé — manifeste interne REQUIS — jamais purgé — audit)
// ---------------------------------------------------------------------------

const BOUNDARY = '----prox4u-import-test-boundary';

/** Corps multipart/form-data minimal — un seul champ fichier « file ». */
function multipartBody(bytes: Buffer, fileName = 'copie-externe.zip'): Buffer {
  return Buffer.concat([
    Buffer.from(
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\nContent-Type: application/zip\r\n\r\n`,
    ),
    bytes,
    Buffer.from(`\r\n--${BOUNDARY}--\r\n`),
  ]);
}

/** ZIP de sauvegarde Prox4u factice (manifeste + 1 CSV) — octets réels. */
function backupZip(manifest: unknown): Buffer {
  return Buffer.from(
    zipSync({
      'manifest.json': strToU8(JSON.stringify(manifest)),
      'cpu.csv': strToU8('time,usage\n2026-01-01T00:00:00Z,1.5\n'),
    }),
  );
}

const VALID_MANIFEST = {
  db: 'raw',
  createdAt: '2026-12-20T00:00:00.000Z',
  influxVersion: '3.11.5',
  tables: [{ name: 'cpu', rows: 1, time: 'time', tags: [], fields: [{ name: 'usage', type: 'float64' }] }],
};

/** Archiver RÉEL — readZipManifest ne touche pas ctx (mémoire bornée). */
function realArchiver(backupDir: string): InfluxArchiver {
  return new InfluxArchiver({ config: { influx: { backupDir } }, logger } as unknown as AppContext);
}

const injectImport = (app: FastifyInstance, payload: Buffer, contentType = `multipart/form-data; boundary=${BOUNDARY}`) =>
  app.inject({ method: 'POST', url: '/api/admin/influx-backup/import', headers: { 'content-type': contentType }, payload });

describe('POST /api/admin/influx-backup/import (INF-E plan 54 — D10)', () => {
  it('ZIP Prox4u valide → 200 + nom normalisé + compagnon imported (SANS auto) + sha256 + audit', async () => {
    const backupDir = path.join(dir, 'backups');
    const { ctx } = makeCtx({ backupDir, archiver: realArchiver(backupDir) });
    const app = await boot(ctx);
    const res = await injectImport(app, multipartBody(backupZip(VALID_MANIFEST)));
    expect(res.statusCode).toBe(200);
    const body = res.json() as { imported: string; db: string; size: number; tables: number; rows: number };
    expect(body.imported).toMatch(/^backup-import-\d{8}-\d{6}\.zip$/);
    expect(body.db).toBe('raw');
    expect(body.tables).toBe(1);
    expect(body.rows).toBe(1);
    expect(body.size).toBeGreaterThan(0);
    // Fichier final + aucun résidu .import-*.part.
    const full = path.join(backupDir, body.imported);
    expect(existsSync(full)).toBe(true);
    expect(readdirSync(backupDir).filter((f) => f.startsWith('.import-'))).toHaveLength(0);
    // Compagnon : imported/importedAt/sha256 — SANS drapeau auto (jamais purgé D3b).
    const companion = JSON.parse(readFileSync(path.join(backupDir, `${body.imported.slice(0, -'.zip'.length)}.manifest.json`), 'utf8')) as Record<string, unknown>;
    expect(companion.imported).toBe(true);
    expect(typeof companion.importedAt).toBe('string');
    expect(Number.isFinite(Date.parse(companion.importedAt as string))).toBe(true);
    expect(companion.sha256).toBe(createHash('sha256').update(readFileSync(full)).digest('hex'));
    expect(companion.auto).toBeUndefined(); // héritage neutralisé (manifeste source sans auto ici)
    expect(companion.db).toBe('raw');
    expect(companion.tables).toEqual(VALID_MANIFEST.tables);
    // Audit HMAC.
    const audit = ctx.auth.audit.append as unknown as ReturnType<typeof vi.fn>;
    expect(audit).toHaveBeenCalledTimes(1);
    const [actor, action, target, details] = audit.mock.calls[0]!;
    expect(action).toBe('influxBackup.import');
    expect(target).toBe(body.imported);
    expect(details).toMatchObject({ file: body.imported, db: 'raw', size: body.size });
    expect(typeof (details as { sha256: string }).sha256).toBe('string');
    expect(actor).toMatchObject({ id: 'u1' });
    await app.close();
  });

  it('manifeste source avec auto:true + verify/copy → neutralisés dans le compagnon (jamais purgé, état vierge)', async () => {
    const backupDir = path.join(dir, 'backups');
    const { ctx } = makeCtx({ backupDir, archiver: realArchiver(backupDir) });
    const app = await boot(ctx);
    const res = await injectImport(
      app,
      multipartBody(
        backupZip({
          ...VALID_MANIFEST,
          auto: true,
          endpointId: 'ep-a',
          verify: { at: '2026-12-21T00:00:00.000Z', ok: true },
          copy: { dir: '/mnt/x', at: '2026-12-21T00:00:01.000Z', ok: true },
        }),
      ),
    );
    expect(res.statusCode).toBe(200);
    const body = res.json() as { imported: string };
    const companion = JSON.parse(readFileSync(path.join(backupDir, `${body.imported.slice(0, -'.zip'.length)}.manifest.json`), 'utf8')) as Record<string, unknown>;
    expect(companion.auto).toBeUndefined();
    expect(companion.verify).toBeUndefined();
    expect(companion.copy).toBeUndefined();
    expect(companion.endpointId).toBe('ep-a'); // fidèle à la source (groupe carte)
    await app.close();
  });

  it('ZIP sans manifest.json → 422 not-a-prox4u-backup + aucun résidu .part', async () => {
    const backupDir = path.join(dir, 'backups');
    const { ctx } = makeCtx({ backupDir, archiver: realArchiver(backupDir) });
    const app = await boot(ctx);
    const zipNoManifest = Buffer.from(zipSync({ 'cpu.csv': strToU8('time,usage\n2026-01-01T00:00:00Z,1.5\n') }));
    const res = await injectImport(app, multipartBody(zipNoManifest, 'au-cours.zip'));
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ code: 'not-a-prox4u-backup' });
    expect(readdirSync(backupDir).filter((f) => f.startsWith('.import-'))).toHaveLength(0);
    expect(readdirSync(backupDir).filter((f) => f.endsWith('.zip'))).toHaveLength(0);
    await app.close();
  });

  it('manifeste invalide (forme) ou JSON corrompu → 422 ; ZIP poubelle → 422', async () => {
    const backupDir = path.join(dir, 'backups');
    const { ctx } = makeCtx({ backupDir, archiver: realArchiver(backupDir) });
    const app = await boot(ctx);
    // tables non-tableau → forme inattendue.
    const badShape = await injectImport(app, multipartBody(backupZip({ db: 'raw', createdAt: '2026-12-20T00:00:00.000Z', tables: 'non' })));
    expect(badShape.statusCode).toBe(422);
    // manifest.json = JSON corrompu.
    const corrupt = Buffer.from(zipSync({ 'manifest.json': strToU8('{ pas du JSON') }));
    const badJson = await injectImport(app, multipartBody(corrupt));
    expect(badJson.statusCode).toBe(422);
    // ZIP complet de poubelle (pas de structure ZIP).
    const garbage = await injectImport(app, multipartBody(Buffer.from('ci nest surtout pas un ZIP')));
    expect(garbage.statusCode).toBe(422);
    expect(readdirSync(backupDir).filter((f) => f.startsWith('.import-'))).toHaveLength(0);
    await app.close();
  });

  it('pas de champ fichier / corps non multipart → 400 bad-import', async () => {
    const backupDir = path.join(dir, 'backups');
    const { ctx } = makeCtx({ backupDir, archiver: realArchiver(backupDir) });
    const app = await boot(ctx);
    // Multipart valide MAIS sans champ fichier (champ texte seul) → req.file() undefined.
    const noFile = Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="note"\r\n\r\nbonjour\r\n--${BOUNDARY}--\r\n`);
    const res1 = await injectImport(app, noFile);
    expect(res1.statusCode).toBe(400);
    expect(res1.json()).toMatchObject({ code: 'bad-import' });
    // Corps JSON (non multipart) → InvalidMultipartContentTypeError → 400 bad-import.
    const res2 = await app.inject({ method: 'POST', url: '/api/admin/influx-backup/import', payload: { file: 'backup-x.zip' } });
    expect(res2.statusCode).toBe(400);
    expect(res2.json()).toMatchObject({ code: 'bad-import' });
    expect(readdirSync(backupDir).filter((f) => f.startsWith('.import-'))).toHaveLength(0);
    await app.close();
  });

  it('archiver absent → 503 archiver-missing', async () => {
    const { ctx } = makeCtx(); // archiver absent par défaut
    const app = await boot(ctx);
    const res = await injectImport(app, multipartBody(backupZip(VALID_MANIFEST)));
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ code: 'archiver-missing' });
    await app.close();
  });

  it('collision de nom (même seconde — horloge figée) → suffixe -2, les deux cohabitent', async () => {
    vi.useFakeTimers({ toFake: ['Date'] }); // seuls Date simulés — le stream I/O reste réel
    try {
      vi.setSystemTime(new Date('2026-12-28T10:30:00'));
      const backupDir = path.join(dir, 'backups');
      const { ctx } = makeCtx({ backupDir, archiver: realArchiver(backupDir) });
      const app = await boot(ctx);
      const r1 = await injectImport(app, multipartBody(backupZip(VALID_MANIFEST)));
      const r2 = await injectImport(app, multipartBody(backupZip({ ...VALID_MANIFEST, db: 'consolidated' })));
      expect(r1.statusCode).toBe(200);
      expect(r2.statusCode).toBe(200);
      const b1 = r1.json() as { imported: string };
      const b2 = r2.json() as { imported: string };
      expect(b1.imported).toBe('backup-import-20261228-103000.zip');
      expect(b2.imported).toBe('backup-import-20261228-103000-2.zip');
      expect(existsSync(path.join(backupDir, b1.imported))).toBe(true);
      expect(existsSync(path.join(backupDir, b2.imported))).toBe(true);
      await app.close();
    } finally {
      vi.useRealTimers();
    }
  });
});