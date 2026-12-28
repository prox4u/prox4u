import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { AppContext } from '../../core/poller.js';
import { InfluxBackupConfigStore } from '../../core/influx-auto-backup.js';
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

function makeCtx(
  over: { store?: InfluxBackupConfigStore | null; auto?: AutoBackupMock; backupDir?: string } = {},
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
    influxBackupStore: store ?? undefined,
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