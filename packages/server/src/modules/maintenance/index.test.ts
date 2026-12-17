import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import type { MaintenanceWindow } from '@prox4u/shared';
import type { AppContext } from '../../core/poller.js';
import { MaintenanceWindowStore } from './store.js';
import { registerMaintenanceModule } from './index.js';

const logger = { info: () => {}, warn: () => {}, error: () => {} };
const T0 = Date.parse('2026-12-17T12:00:00Z');
const DOC_FILE = 'maintenance-windows.json';

describe('MaintenanceWindowStore (socle S7.2 — K1)', () => {
  let dir: string;
  let store: MaintenanceWindowStore;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'maintenance-store-'));
    store = new MaintenanceWindowStore(dir, logger);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const input = {
    scope: 'vm' as const,
    endpointId: 'ep1',
    vmid: 101,
    start: T0,
    end: T0 + 3_600_000,
    motif: 'Remplacement disque',
  };

  it('create → id généré serveur (uuid), author + effects figés, lu par list()', () => {
    const w = store.create(input, 'jdupont');
    expect(w).not.toBeNull();
    expect(w!.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(w!.author).toBe('jdupont');
    expect(w!.effects).toEqual({ alarms: 'muted', drift: 'planned', statusPage: 'banner' });
    const listed = store.list();
    expect(listed).toHaveLength(1);
    expect(listed[0].id).toBe(w!.id);
    // un second create → id différent
    const w2 = store.create({ ...input, vmid: 102 }, 'jdupont');
    expect(w2!.id).not.toBe(w!.id);
    expect(store.list()).toHaveLength(2);
  });

  it('create malformé → null (validation shared parseMaintenanceWindow)', () => {
    // scope=vm sans vmid
    expect(store.create({ scope: 'vm', endpointId: 'ep1', start: T0, end: T0 + 1, motif: 'm' }, 'a')).toBeNull();
    // vmid ≤ 0
    expect(store.create({ ...input, vmid: 0 }, 'a')).toBeNull();
    // end <= start
    expect(store.create({ ...input, end: T0 }, 'a')).toBeNull();
    // motif vide
    expect(store.create({ ...input, motif: '  ' }, 'a')).toBeNull();
    // scope inconnu
    expect(store.create({ ...input, scope: 'grille' as never }, 'a')).toBeNull();
    expect(store.list()).toHaveLength(0);
  });

  it('update → patch appliqué, id/author conservés, revalidation complète', () => {
    const w = store.create(input, 'jdupont');
    const upd = store.update(w!.id, { end: w!.end + 7_200_000, motif: 'Prolongé' });
    expect(upd).not.toBeNull();
    expect(upd!.id).toBe(w!.id);
    expect(upd!.author).toBe('jdupont');
    expect(upd!.end).toBe(w!.end + 7_200_000);
    expect(upd!.motif).toBe('Prolongé');
    expect(upd!.vmid).toBe(101); // champs non patchés conservés
    expect(store.list()).toHaveLength(1);
  });

  it('update id inconnu → null ; patch invalide → null (rien n’est écrit)', () => {
    const w = store.create(input, 'jdupont');
    expect(store.update('inconnu', { motif: 'x' })).toBeNull();
    expect(store.update(w!.id, { end: T0 - 1 })).toBeNull(); // end <= start
    expect(store.get(w!.id)!.motif).toBe('Remplacement disque'); // inchangé
  });

  it('remove → true puis false ; get → null', () => {
    const w = store.create(input, 'jdupont');
    expect(store.remove(w!.id)).toBe(true);
    expect(store.remove(w!.id)).toBe(false);
    expect(store.get(w!.id)).toBeNull();
    expect(store.list()).toHaveLength(0);
  });

  it('purge 30 j : les fenêtres terminées depuis +30 j disparaissent à la liste', () => {
    const ancient: MaintenanceWindow = {
      id: 'ancienne',
      scope: 'cluster',
      endpointId: 'ep1',
      start: T0 - 40 * 24 * 3_600_000,
      end: T0 - 31 * 24 * 3_600_000,
      motif: 'Vieille',
      author: 'a',
      effects: { alarms: 'muted', drift: 'planned', statusPage: 'banner' },
    };
    const fresh: MaintenanceWindow = { ...ancient, id: 'fraiche', start: Date.now(), end: Date.now() + 1000 };
    writeFileSync(path.join(dir, DOC_FILE), JSON.stringify({ windows: [ancient, fresh] }));
    const listed = store.list();
    expect(listed.map((w) => w.id)).toEqual(['fraiche']);
    // la purge est persistée (réécriture du document)
    expect(store.list()).toHaveLength(1);
  });

  it('fichier corrompu → liste vide (warn), jamais de throw', () => {
    writeFileSync(path.join(dir, DOC_FILE), '{ pas du json');
    expect(store.list()).toEqual([]);
    expect(store.get('x')).toBeNull();
    // la lecture corrompue ne bloque pas la création
    expect(store.create(input, 'a')).not.toBeNull();
  });

  it('document sans `windows` (tableau) → liste vide', () => {
    writeFileSync(path.join(dir, DOC_FILE), JSON.stringify({ nope: true }));
    expect(store.list()).toEqual([]);
  });
});

describe('registerMaintenanceModule', () => {
  let dir: string;
  let app: FastifyInstance;
  let store: MaintenanceWindowStore;
  let appended: Array<{ action: string; target?: string }> = [];

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'maintenance-routes-'));
    store = new MaintenanceWindowStore(dir, logger);
    const ctx = {
      logger,
      maintenance: store,
      auth: {
        store: { userById: () => ({ username: 'test-admin' }) },
        audit: { append: (_actor: unknown, action: string, target?: string) => appended.push({ action, target }) },
      },
    } as unknown as AppContext;
    app = Fastify();
    // Simule le guard auth (req.authUser posé en production par le module auth).
    app.addHook('preHandler', (req, _reply, done) => {
      (req as unknown as { authUser?: { id: string; username: string; role: string; groupIds: string[] } }).authUser = {
        id: 'u1',
        username: 'test-admin',
        role: 'admin',
        groupIds: ['g1'],
      };
      done();
    });
    registerMaintenanceModule(app, ctx);
    await app.ready();
    appended = [];
  });

  afterEach(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const valid = {
    scope: 'vm',
    endpointId: 'ep1',
    vmid: 101,
    start: T0,
    end: T0 + 3_600_000,
    motif: 'Remplacement disque',
    ticket: 'CHG-42',
  };

  it('POST → 201 + audit ; GET /api/maintenance → la fenêtre', async () => {
    const post = await app.inject({ method: 'POST', url: '/api/admin/maintenance', payload: valid });
    expect(post.statusCode).toBe(201);
    const { window } = post.json() as { window: MaintenanceWindow };
    expect(window.author).toBe('test-admin');
    expect(window.ticket).toBe('CHG-42');
    expect(appended).toHaveLength(1);
    expect(appended[0]).toMatchObject({ action: 'maintenance.create', target: window.id });

    const get = await app.inject({ method: 'GET', url: '/api/maintenance' });
    expect(get.statusCode).toBe(200);
    expect((get.json() as { windows: MaintenanceWindow[] }).windows).toHaveLength(1);
  });

  it('POST malformé (scope=vm sans vmid) → 400, rien n’est écrit, pas d’audit', async () => {
    const post = await app.inject({
      method: 'POST',
      url: '/api/admin/maintenance',
      payload: { scope: 'vm', endpointId: 'ep1', start: T0, end: T0 + 1, motif: 'm' },
    });
    expect(post.statusCode).toBe(400);
    expect((post.json() as { code: string }).code).toBe('bad-maintenance-window');
    expect(store.list()).toHaveLength(0);
    expect(appended).toHaveLength(0);
  });

  it('POST body absent → 400 (pas de throw)', async () => {
    const post = await app.inject({ method: 'POST', url: '/api/admin/maintenance', payload: {} });
    expect(post.statusCode).toBe(400);
  });

  it('PUT décale end → 200 + audit ; PUT inconnu → 404 ; PUT invalide → 400', async () => {
    const post = await app.inject({ method: 'POST', url: '/api/admin/maintenance', payload: valid });
    const { window } = post.json() as { window: MaintenanceWindow };

    const put = await app.inject({
      method: 'PUT',
      url: `/api/admin/maintenance/${window.id}`,
      payload: { end: window.end + 7_200_000 },
    });
    expect(put.statusCode).toBe(200);
    const upd = (put.json() as { window: MaintenanceWindow }).window;
    expect(upd.end).toBe(window.end + 7_200_000);
    expect(upd.motif).toBe('Remplacement disque'); // conservé
    expect(appended.at(-1)).toMatchObject({ action: 'maintenance.update', target: window.id });

    const unknown = await app.inject({ method: 'PUT', url: '/api/admin/maintenance/inconnu', payload: { motif: 'x' } });
    expect(unknown.statusCode).toBe(404);

    const bad = await app.inject({
      method: 'PUT',
      url: `/api/admin/maintenance/${window.id}`,
      payload: { end: T0 - 1 },
    });
    expect(bad.statusCode).toBe(400);
    expect(store.get(window.id)!.end).toBe(window.end + 7_200_000); // inchangé
  });

  it('DELETE → 204 + audit ; GET ensuite vide ; DELETE à nouveau → 404', async () => {
    const post = await app.inject({ method: 'POST', url: '/api/admin/maintenance', payload: valid });
    const { window } = post.json() as { window: MaintenanceWindow };

    const del = await app.inject({ method: 'DELETE', url: `/api/admin/maintenance/${window.id}` });
    expect(del.statusCode).toBe(204);
    expect(appended.at(-1)).toMatchObject({ action: 'maintenance.delete', target: window.id });

    const get = await app.inject({ method: 'GET', url: '/api/maintenance' });
    expect((get.json() as { windows: MaintenanceWindow[] }).windows).toHaveLength(0);

    const again = await app.inject({ method: 'DELETE', url: `/api/admin/maintenance/${window.id}` });
    expect(again.statusCode).toBe(404);
  });
});