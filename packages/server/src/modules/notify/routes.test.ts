import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { AppContext } from '../../core/poller.js';
import { NotifyChannelStore } from './store.js';
import { registerNotifyRoutes } from './routes.js';

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

describe('registerNotifyRoutes', () => {
  let dir: string;
  let app: FastifyInstance;
  let store: NotifyChannelStore;
  let appended: Array<{ action: string; target?: string }> = [];
  let testChannel: ReturnType<typeof vi.fn>;
  let removeRefs: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'notify-routes-'));
    store = new NotifyChannelStore(path.join(dir, 'notify-channels.json'), logger);
    store.init();
    testChannel = vi.fn(async () => ({ ok: true, message: 'HTTP 200' }));
    removeRefs = vi.fn();
    const ctx = {
      logger,
      notifyStore: store,
      notifier: { testChannel },
      nsca: { removeNotifyChannelRefs: removeRefs },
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
        groupIds: [],
      };
      done();
    });
    registerNotifyRoutes(app, ctx);
    await app.ready();
    appended = [];
  });

  afterEach(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const valid = { name: 'Slack NOC', type: 'slack', url: 'https://hooks.slack.com/services/T00/B00/secret' };

  it('GET → canaux sanitisés (URL masquée) + canManage', async () => {
    await app.inject({ method: 'POST', url: '/api/admin/notify/channels', payload: valid });
    const res = await app.inject({ method: 'GET', url: '/api/notify/channels' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { channels: Array<{ url: string }>; canManage: boolean };
    expect(body.canManage).toBe(true);
    expect(body.channels[0].url).toBe('https://hooks.slack.com/••••');
    expect(JSON.stringify(body)).not.toContain('secret');
  });

  it('POST valide → 201 + audit ; POST invalide (schéma) → 400', async () => {
    const post = await app.inject({ method: 'POST', url: '/api/admin/notify/channels', payload: valid });
    expect(post.statusCode).toBe(201);
    expect(appended.map((a) => a.action)).toContain('notify.channel.create');

    const bad = await app.inject({ method: 'POST', url: '/api/admin/notify/channels', payload: { ...valid, url: 'ftp://x/y' } });
    expect(bad.statusCode).toBe(400);
    expect((bad.json() as { code: string }).code).toBe('bad-channel');
    const bad2 = await app.inject({ method: 'POST', url: '/api/admin/notify/channels', payload: { ...valid, type: 'matrix' } });
    expect(bad2.statusCode).toBe(400);
  });

  it('PUT avec URL masquée → inchangée ; PUT avec nouvelle URL → changée', async () => {
    const post = await app.inject({ method: 'POST', url: '/api/admin/notify/channels', payload: valid });
    const id = (post.json() as { channel: { id: string } }).channel.id;

    const putSame = await app.inject({
      method: 'PUT',
      url: `/api/admin/notify/channels/${id}`,
      payload: { name: 'Slack NOC v2', url: 'https://hooks.slack.com/••••' },
    });
    expect(putSame.statusCode).toBe(200);
    const store1 = store.get(id)!;
    expect(store1.name).toBe('Slack NOC v2');
    expect(store1.url).toBe(valid.url); // inchangée (masque = no-op)

    const putNew = await app.inject({
      method: 'PUT',
      url: `/api/admin/notify/channels/${id}`,
      payload: { url: 'https://hooks.slack.com/services/T00/B00/NEW' },
    });
    expect(putNew.statusCode).toBe(200);
    expect(store.get(id)!.url).toBe('https://hooks.slack.com/services/T00/B00/NEW');
    expect(appended.map((a) => a.action)).toContain('notify.channel.update');
  });

  it('PUT id inconnu → 404', async () => {
    const put = await app.inject({ method: 'PUT', url: '/api/admin/notify/channels/inconnu', payload: { enabled: false } });
    expect(put.statusCode).toBe(404);
  });

  it('DELETE → 200 + nettoyage des refs règles + audit ; 2ᵉ DELETE → 404', async () => {
    const post = await app.inject({ method: 'POST', url: '/api/admin/notify/channels', payload: valid });
    const id = (post.json() as { channel: { id: string } }).channel.id;

    const del = await app.inject({ method: 'DELETE', url: `/api/admin/notify/channels/${id}` });
    expect(del.statusCode).toBe(200);
    expect(removeRefs).toHaveBeenCalledWith(id); // nettoyage des refs règles
    expect(appended.map((a) => a.action)).toContain('notify.channel.delete');
    const del2 = await app.inject({ method: 'DELETE', url: `/api/admin/notify/channels/${id}` });
    expect(del2.statusCode).toBe(404);
  });

  it('POST test → notifier.testChannel appelé ; id inconnu → 404', async () => {
    const post = await app.inject({ method: 'POST', url: '/api/admin/notify/channels', payload: valid });
    const id = (post.json() as { channel: { id: string } }).channel.id;
    const test = await app.inject({ method: 'POST', url: `/api/admin/notify/channels/${id}/test` });
    expect(test.statusCode).toBe(200);
    expect(testChannel).toHaveBeenCalledWith(id);
    const test404 = await app.inject({ method: 'POST', url: '/api/admin/notify/channels/inconnu/test' });
    expect(test404.statusCode).toBe(404);
  });
});