import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { DEFAULT_HEALTH_CONFIG, type HealthConfig } from '@prox4u/shared';
import type { AppContext } from '../../core/poller.js';
import { registerHealthModule } from './index.js';

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

/**
 * Routes admin « Health Score » (plan 28 — health.json section `backup`).
 * Le chemin d'écriture est celui de PRIORITÉ de chargement (process.cwd()) →
 * les tests basculent dans un tmpdir (process.chdir) pour ne jamais écrire
 * dans le dépôt, et restaurent le cwd original après chaque test.
 */
describe('registerHealthModule', () => {
  let dir: string;
  let app: FastifyInstance;
  let originalCwd: string;
  let config: { health: HealthConfig; healthMtime: number };
  let appended: Array<{ action: string; target?: string; details?: Record<string, unknown> }> = [];

  beforeEach(async () => {
    originalCwd = process.cwd();
    dir = mkdtempSync(path.join(tmpdir(), 'health-routes-'));
    process.chdir(dir);
    appended = [];
    config = { health: DEFAULT_HEALTH_CONFIG, healthMtime: 0 };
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
    registerHealthModule(app, ctx);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    process.chdir(originalCwd);
    rmSync(dir, { recursive: true, force: true });
  });

  it('GET → section backup effective (désactivée par défaut) + chemin d’écriture', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/admin/health-backup' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { config: HealthConfig['backup']; file: string };
    expect(body.config).toEqual({ enabled: false, staleHours: 48, runningNoBackup: 20, stale: 10 });
    expect(body.file).toBe(path.join(dir, 'health.json'));
    expect(existsSync(body.file)).toBe(false); // pas de fichier tant qu'aucune écriture
  });

  it('PUT valide → écrit la section, met à jour la config en mémoire, trace l’audit', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/api/admin/health-backup',
      payload: { enabled: true, staleHours: 24, runningNoBackup: 15, stale: 5 },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { config: HealthConfig['backup'] };
    expect(body.config).toEqual({ enabled: true, staleHours: 24, runningNoBackup: 15, stale: 5 });
    expect(config.health.backup).toEqual({ enabled: true, staleHours: 24, runningNoBackup: 15, stale: 5 }); // reload immédiat
    const written = JSON.parse(readFileSync(path.join(dir, 'health.json'), 'utf8')) as HealthConfig;
    expect(written.backup.enabled).toBe(true);
    // Sections existantes préservées (défauts écrits explicitement — fichier créé).
    expect(written.thresholds).toEqual(DEFAULT_HEALTH_CONFIG.thresholds);
    expect(written.penalties).toEqual(DEFAULT_HEALTH_CONFIG.penalties);
    expect(appended).toHaveLength(1);
    expect(appended[0]).toMatchObject({ action: 'healthBackup.update', target: 'health.json' });
    expect(appended[0].details?.backupBefore).toEqual(DEFAULT_HEALTH_CONFIG.backup);
    expect(appended[0].details?.backupAfter).toEqual({ enabled: true, staleHours: 24, runningNoBackup: 15, stale: 5 });
  });

  it('FUSION CLÉ : health.json existant avec seuils/pénalités perso → PUT backup les PRÉSERVE', async () => {
    const custom: HealthConfig = {
      thresholds: { warn: 60, crit: 85, praWarn: 60, praCrit: 90, healthNominal: 80, healthDegraded: 50 },
      penalties: { ...DEFAULT_HEALTH_CONFIG.penalties, nodeDown: 30 },
      backup: DEFAULT_HEALTH_CONFIG.backup,
      ceph: DEFAULT_HEALTH_CONFIG.ceph,
    };
    writeFileSync(path.join(dir, 'health.json'), `${JSON.stringify(custom, null, 2)}\n`, 'utf8');
    const res = await app.inject({
      method: 'PUT',
      url: '/api/admin/health-backup',
      payload: { enabled: true },
    });
    expect(res.statusCode).toBe(200);
    const written = JSON.parse(readFileSync(path.join(dir, 'health.json'), 'utf8')) as HealthConfig;
    expect(written.thresholds).toEqual(custom.thresholds); // PRÉSERVÉS
    expect(written.penalties.nodeDown).toBe(30); // PRÉSERVÉ
    expect(written.backup).toEqual({ enabled: true, staleHours: 48, runningNoBackup: 20, stale: 10 }); // défauts complétés
  });

  it('PUT partiel ({ enabled }) → défauts complétés par le schéma', async () => {
    const res = await app.inject({ method: 'PUT', url: '/api/admin/health-backup', payload: { enabled: true } });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { config: HealthConfig['backup'] }).config).toEqual({
      enabled: true,
      staleHours: 48,
      runningNoBackup: 20,
      stale: 10,
    });
  });

  it('PUT invalide (enabled « yes », staleHours 0, points négatifs) → 400, rien n’est écrit', async () => {
    for (const payload of [{ enabled: 'yes' }, { staleHours: 0 }, { runningNoBackup: -1 }, { stale: -5 }]) {
      const res = await app.inject({ method: 'PUT', url: '/api/admin/health-backup', payload });
      expect(res.statusCode).toBe(400);
      expect((res.json() as { code: string }).code).toBe('bad-health-backup');
    }
    expect(existsSync(path.join(dir, 'health.json'))).toBe(false);
    expect(appended).toHaveLength(0);
  });

  it('health.json existant INVALIDE → 400 bad-health-file, rien n’est écrasé', async () => {
    const bad = { thresholds: { warn: 999 } }; // schéma invalide
    writeFileSync(path.join(dir, 'health.json'), JSON.stringify(bad), 'utf8');
    const res = await app.inject({ method: 'PUT', url: '/api/admin/health-backup', payload: { enabled: true } });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { code: string }).code).toBe('bad-health-file');
    expect(readFileSync(path.join(dir, 'health.json'), 'utf8')).toBe(JSON.stringify(bad)); // intact
  });
});