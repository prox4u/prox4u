import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Announcement } from '@prox4u/shared';
import type { AppContext } from '../../core/poller.js';
import { registerAnnouncementsModule } from './index.js';
import { AnnouncementStore, announcementVisibleFor } from './store.js';

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

describe('announcementVisibleFor', () => {
  const base: Announcement = {
    id: 'a1',
    textFr: 'Maintenance ce soir',
    target: { mode: 'all' },
    createdAt: '2026-12-11T00:00:00.000Z',
    expiresAt: null,
    ackRequired: false,
    active: true,
    acknowledgedBy: [],
  };
  const viewer = { id: 'u1', role: 'user', groupIds: ['g1'] };

  it('mode all → visible', () => {
    expect(announcementVisibleFor(base, viewer)).toBe(true);
  });

  it('inactive ou expirée → masquée', () => {
    expect(announcementVisibleFor({ ...base, active: false }, viewer)).toBe(false);
    expect(announcementVisibleFor({ ...base, expiresAt: Date.now() - 1000 }, viewer)).toBe(false);
    expect(announcementVisibleFor({ ...base, expiresAt: Date.now() + 60_000 }, viewer)).toBe(true);
  });

  it('ciblage rôles / groupes', () => {
    expect(announcementVisibleFor({ ...base, target: { mode: 'roles', roles: ['admin'] } }, viewer)).toBe(false);
    expect(announcementVisibleFor({ ...base, target: { mode: 'roles', roles: ['user'] } }, viewer)).toBe(true);
    expect(announcementVisibleFor({ ...base, target: { mode: 'groups', groupIds: ['g2'] } }, viewer)).toBe(false);
    expect(announcementVisibleFor({ ...base, target: { mode: 'groups', groupIds: ['g1', 'g2'] } }, viewer)).toBe(true);
  });

  it('ackRequired + déjà accusé → masquée', () => {
    expect(announcementVisibleFor({ ...base, ackRequired: true }, viewer)).toBe(true);
    expect(announcementVisibleFor({ ...base, ackRequired: true, acknowledgedBy: ['u1'] }, viewer)).toBe(false);
  });
});

describe('AnnouncementStore', () => {
  let dir: string;
  let store: AnnouncementStore;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'announcements-'));
    store = new AnnouncementStore(path.join(dir, 'announcements.json'), logger);
    store.init();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('crée / liste / patch / supprime (persisté)', () => {
    const a = store.create({ textFr: 'Hello', target: { mode: 'all' }, expiresAt: null, ackRequired: false, active: true });
    expect(a.id).toBeTruthy();
    expect(a.createdAt).toBeTruthy();
    expect(store.list()).toHaveLength(1);
    expect(store.update(a.id, { active: false })).toBe(true);
    expect(store.list()[0].active).toBe(false);
    expect(store.update('inconnu', { active: true })).toBe(false);
    expect(store.remove(a.id)).toBe(true);
    expect(store.list()).toHaveLength(0);
    // rechargement depuis le disque
    const store2 = new AnnouncementStore(path.join(dir, 'announcements.json'), logger);
    store2.init();
    expect(store2.list()).toHaveLength(0);
  });

  it('ack idempotent + visibleFor', () => {
    const a = store.create({ textFr: 'Hi', target: { mode: 'all' }, expiresAt: null, ackRequired: true, active: true });
    const v = { id: 'u1', role: 'user', groupIds: [] };
    expect(store.visibleFor(v)).toHaveLength(1);
    expect(store.ack(a.id, 'u1')).toBe(true);
    expect(store.ack(a.id, 'u1')).toBe(true); // idempotent
    expect(store.visibleFor(v)).toHaveLength(0);
    expect(store.ack('inconnu', 'u1')).toBe(false);
  });

  it('fichier corrompu → init fail-fast', () => {
    writeFileSync(path.join(dir, 'announcements.json'), '{ pas du json');
    expect(() => new AnnouncementStore(path.join(dir, 'announcements.json'), logger).init()).toThrow();
  });
});

describe('registerAnnouncementsModule', () => {
  let dir: string;
  let app: FastifyInstance;
  let store: AnnouncementStore;
  let appended: Array<{ action: string; target?: string }> = [];

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'announcements-routes-'));
    store = new AnnouncementStore(path.join(dir, 'announcements.json'), logger);
    store.init();
    const ctx = {
      logger,
      announcements: store,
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
    registerAnnouncementsModule(app, ctx);
    await app.ready();
    appended = [];
  });

  afterEach(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const valid = { textFr: 'Maintenance ce soir 20h', target: { mode: 'all' }, ackRequired: false, active: true };

  it('POST admin → 201 + audit ; GET user → visible ; GET admin → toutes', async () => {
    const post = await app.inject({ method: 'POST', url: '/api/admin/announcements', payload: valid });
    expect(post.statusCode).toBe(201);
    const { announcement } = post.json() as { announcement: Announcement };
    expect(appended).toHaveLength(1);
    expect(appended[0].action).toBe('announcement.create');

    const userGet = await app.inject({ method: 'GET', url: '/api/announcements' });
    expect((userGet.json() as { announcements: Announcement[] }).announcements).toHaveLength(1);

    const adminGet = await app.inject({ method: 'GET', url: '/api/admin/announcements' });
    expect((adminGet.json() as { announcements: Announcement[] }).announcements).toHaveLength(1);
  });

  it('POST invalide (target groups vide) → 400, rien n’est écrit', async () => {
    const post = await app.inject({
      method: 'POST',
      url: '/api/admin/announcements',
      payload: { textFr: 'x', target: { mode: 'groups', groupIds: [] } },
    });
    expect(post.statusCode).toBe(400);
    const body = post.json() as { code: string };
    expect(body.code).toBe('bad-announcement');
    expect(store.list()).toHaveLength(0);
    expect(appended).toHaveLength(0);
  });

  it('POST textFr vide → 400', async () => {
    const post = await app.inject({ method: 'POST', url: '/api/admin/announcements', payload: { ...valid, textFr: '  ' } });
    expect(post.statusCode).toBe(400);
  });

  it('PUT patch (active false) → masquée côté user ; DELETE → 404 ensuite', async () => {
    const post = await app.inject({ method: 'POST', url: '/api/admin/announcements', payload: valid });
    const { announcement } = post.json() as { announcement: Announcement };

    const put = await app.inject({ method: 'PUT', url: `/api/admin/announcements/${announcement.id}`, payload: { active: false } });
    expect(put.statusCode).toBe(200);
    const userGet = await app.inject({ method: 'GET', url: '/api/announcements' });
    expect((userGet.json() as { announcements: Announcement[] }).announcements).toHaveLength(0);
    expect(appended.map((a) => a.action)).toContain('announcement.update');

    const del = await app.inject({ method: 'DELETE', url: `/api/admin/announcements/${announcement.id}` });
    expect(del.statusCode).toBe(200);
    const del2 = await app.inject({ method: 'DELETE', url: `/api/admin/announcements/${announcement.id}` });
    expect(del2.statusCode).toBe(404);
    expect(appended.map((a) => a.action)).toContain('announcement.delete');
  });

  it('PUT id inconnu → 404', async () => {
    const put = await app.inject({ method: 'PUT', url: '/api/admin/announcements/inconnu', payload: { active: true } });
    expect(put.statusCode).toBe(404);
  });

  it('ack user → la bannière ackRequired disparaît pour lui', async () => {
    const post = await app.inject({
      method: 'POST',
      url: '/api/admin/announcements',
      payload: { ...valid, ackRequired: true },
    });
    const { announcement } = post.json() as { announcement: Announcement };
    const ack = await app.inject({ method: 'POST', url: `/api/announcements/${announcement.id}/ack` });
    expect(ack.statusCode).toBe(200);
    const userGet = await app.inject({ method: 'GET', url: '/api/announcements' });
    expect((userGet.json() as { announcements: Announcement[] }).announcements).toHaveLength(0);
    // côté admin elle reste listée (avec acknowledgedBy)
    const adminGet = await app.inject({ method: 'GET', url: '/api/admin/announcements' });
    const all = (adminGet.json() as { announcements: Announcement[] }).announcements;
    expect(all[0].acknowledgedBy).toEqual(['u1']);
  });
});