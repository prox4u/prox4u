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
// --- A2 (GitHub #57) : canal Email SMTP -----------------------------------------

describe('routes notify — canal SMTP (A2 #57)', () => {
  let dir: string;
  let app: FastifyInstance;
  let store: NotifyChannelStore;

  const validSmtp = {
    name: 'Mail ops',
    type: 'smtp',
    allowPrivate: true,
    enabled: true,
    smtp: {
      host: 'smtp.interne.local',
      port: 587,
      security: 'starttls',
      user: 'alerte',
      pass: 's3cret',
      from: 'prox4u@test.local',
      to: ['ops@test.local', 'dev@test.local'],
    },
  };

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'notify-smtp-'));
    store = new NotifyChannelStore(path.join(dir, 'notify-channels.json'), logger);
    store.init();
    const ctx = {
      logger,
      notifyStore: store,
      notifier: { testChannel: async () => ({ ok: true, message: 'ok' }) },
      nsca: { removeNotifyChannelRefs: () => {} },
      auth: { store: { userById: () => ({ username: 'test-admin' }) }, audit: { append: () => {} } },
    } as unknown as AppContext;
    app = Fastify();
    app.addHook('preHandler', (req, _reply, done) => {
      (req as unknown as { authUser?: unknown }).authUser = { id: 'u1', username: 'test-admin', role: 'admin', groupIds: [] };
      done();
    });
    registerNotifyRoutes(app, ctx);
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('POST smtp valide → 201, pass masquée à la relecture, url vide', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/admin/notify/channels', payload: validSmtp });
    expect(res.statusCode).toBe(201);
    const c = (res.json() as { channel: Record<string, unknown> }).channel;
    expect(c.type).toBe('smtp');
    expect(c.url).toBe('••••'); // maskWebhookUrl('') → masque
    const smtp = c.smtp as { pass: string; host: string };
    expect(smtp.pass).toBe('••••'); // jamais de clair
    expect(smtp.host).toBe('smtp.interne.local');
  });

  it('POST smtp : destinataire invalide / to vide / port hors bornes → 400', async () => {
    const bad1 = await app.inject({ method: 'POST', url: '/api/admin/notify/channels', payload: { ...validSmtp, smtp: { ...validSmtp.smtp, to: ['pas-un-email'] } } });
    expect(bad1.statusCode).toBe(400);
    const bad2 = await app.inject({ method: 'POST', url: '/api/admin/notify/channels', payload: { ...validSmtp, smtp: { ...validSmtp.smtp, to: [] } } });
    expect(bad2.statusCode).toBe(400);
    const bad3 = await app.inject({ method: 'POST', url: '/api/admin/notify/channels', payload: { ...validSmtp, smtp: { ...validSmtp.smtp, port: 99999 } } });
    expect(bad3.statusCode).toBe(400);
  });

  it('POST webhook inchangé par A2 (url requise)', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/admin/notify/channels', payload: { name: 'Slack', type: 'slack', url: 'https://hooks.slack.com/x' } });
    expect(res.statusCode).toBe(201);
    const bad = await app.inject({ method: 'POST', url: '/api/admin/notify/channels', payload: { name: 'Slack', type: 'slack' } });
    expect(bad.statusCode).toBe(400);
  });

  it('PUT pass masquée → mot de passe inchangé (pattern secrets NSCA)', async () => {
    const post = await app.inject({ method: 'POST', url: '/api/admin/notify/channels', payload: validSmtp });
    const id = (post.json() as { channel: { id: string } }).channel.id;
    const put = await app.inject({ method: 'PUT', url: `/api/admin/notify/channels/${id}`, payload: { smtp: { pass: '••••', from: 'autre@test.local' } } });
    expect(put.statusCode).toBe(200);
    const c = store.get(id)!;
    expect(c.smtp!.pass).toBe('s3cret'); // inchangé
    expect(c.smtp!.from).toBe('autre@test.local'); // patch appliqué
  });

  it('PUT webhook → smtp sans réglages smtp → 400 (normalisation champs requis)', async () => {
    const post = await app.inject({ method: 'POST', url: '/api/admin/notify/channels', payload: { name: 'Slack', type: 'slack', url: 'https://hooks.slack.com/x' } });
    const id = (post.json() as { channel: { id: string } }).channel.id;
    const put = await app.inject({ method: 'PUT', url: `/api/admin/notify/channels/${id}`, payload: { type: 'smtp' } });
    expect(put.statusCode).toBe(400);
    expect((put.json() as { message?: string }).message).toContain('host');
  });

  it('GET /api/notify/channels → pass masquée', async () => {
    await app.inject({ method: 'POST', url: '/api/admin/notify/channels', payload: validSmtp });
    const res = await app.inject({ method: 'GET', url: '/api/notify/channels' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { channels: Array<{ smtp?: { pass: string } }> };
    expect(body.channels[0].smtp!.pass).toBe('••••');
  });
});
