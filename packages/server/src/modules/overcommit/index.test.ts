import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { DEFAULT_OVERCOMMIT_CONFIG, type OvercommitConfig } from '@prox4u/shared';
import type { AppContext } from '../../core/poller.js';
import { registerOvercommitModule } from './index.js';

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

/**
 * Routes admin « Seuils d'usage » (overcommit.json).
 * Le chemin d'écriture est celui de PRIORITÉ de chargement (process.cwd()) →
 * les tests basculent dans un tmpdir (process.chdir) pour ne jamais écrire
 * dans le dépôt, et restaurent le cwd original après chaque test.
 */
describe('registerOvercommitModule', () => {
  let dir: string;
  let app: FastifyInstance;
  let originalCwd: string;
  let config: { overcommit: OvercommitConfig; overcommitMtime: number };
  let appended: Array<{ action: string; target?: string; details?: Record<string, unknown> }> = [];

  beforeEach(async () => {
    originalCwd = process.cwd();
    dir = mkdtempSync(path.join(tmpdir(), 'overcommit-routes-'));
    process.chdir(dir);
    appended = [];
    config = { overcommit: DEFAULT_OVERCOMMIT_CONFIG, overcommitMtime: 0 };
    const ctx = {
      config,
      logger,
      auth: {
        store: { userById: () => ({ username: 'test-admin' }) },
        audit: { append: (_actor: unknown, action: string, target?: string, details?: Record<string, unknown>) => appended.push({ action, target, details }) },
      },
    } as unknown as AppContext;
    app = Fastify();
    // Simule le guard auth (req.authUser posé en production par le module auth).
    app.addHook('preHandler', (req, _reply, done) => {
      (req as unknown as { authUser?: { id: string; username: string } }).authUser = { id: 'u1', username: 'test-admin' };
      done();
    });
    registerOvercommitModule(app, ctx);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    process.chdir(originalCwd);
    rmSync(dir, { recursive: true, force: true });
  });

  it('GET → config effective + chemin d’écriture', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/admin/overcommit' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { config: OvercommitConfig; file: string };
    expect(body.config.usage).toEqual(DEFAULT_OVERCOMMIT_CONFIG.usage);
    expect(body.file).toBe(path.join(dir, 'overcommit.json'));
    expect(existsSync(body.file)).toBe(false); // pas de fichier tant qu'aucune écriture
  });

  it('PUT valide → écrit le fichier, met à jour la config en mémoire, trace l’audit', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/api/admin/overcommit',
      payload: { usage: { warnPct: 60, critPct: 80 } },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { config: OvercommitConfig };
    expect(body.config.usage).toEqual({ warnPct: 60, critPct: 80 });
    // Defaults complétés par le schéma (échelle, risque, provision).
    expect(body.config.cpu).toEqual(DEFAULT_OVERCOMMIT_CONFIG.cpu);
    expect(config.overcommit.usage).toEqual({ warnPct: 60, critPct: 80 }); // reload immédiat
    const written = JSON.parse(readFileSync(path.join(dir, 'overcommit.json'), 'utf8')) as { usage: { warnPct: number } };
    expect(written.usage.warnPct).toBe(60);
    expect(appended).toHaveLength(1);
    expect(appended[0]).toMatchObject({ action: 'overcommit.update', target: 'overcommit.json' });
    expect(appended[0].details?.usageBefore).toEqual(DEFAULT_OVERCOMMIT_CONFIG.usage);
    expect(appended[0].details?.usageAfter).toEqual({ warnPct: 60, critPct: 80 });
  });

  it('PUT invalide (crit < warn) → 400, rien n’est écrit', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/api/admin/overcommit',
      payload: { usage: { warnPct: 90, critPct: 80 } },
    });
    expect(res.statusCode).toBe(400);
    const body = res.json() as { code: string };
    expect(body.code).toBe('bad-overcommit');
    expect(existsSync(path.join(dir, 'overcommit.json'))).toBe(false);
    expect(appended).toHaveLength(0);
  });

  it('PUT hors bornes (> 100) → 400', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/api/admin/overcommit',
      payload: { usage: { warnPct: 70, critPct: 120 } },
    });
    expect(res.statusCode).toBe(400);
    expect(existsSync(path.join(dir, 'overcommit.json'))).toBe(false);
  });
});
