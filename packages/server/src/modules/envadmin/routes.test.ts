import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import type { AppContext } from '../../core/poller.js';
import { registerEnvAdmin } from './routes.js';

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

const SECRET_ENV = '# fichier de test\nPORT=8080\nINFLUX_TOKEN=super-secret-token\nAUDIT_HMAC_KEY=deadbeef\n';

function makeCtx(auditAppend: ReturnType<typeof vi.fn>): AppContext {
  return { config: { mock: false }, logger, auth: { audit: { append: auditAppend } } } as unknown as AppContext;
}

describe('routes envadmin (plan 74 — éditeur .env write-only)', () => {
  let dir: string;
  let cwd0: string;
  let file: string;

  beforeEach(() => {
    cwd0 = process.cwd();
    dir = mkdtempSync(path.join(tmpdir(), 'envadmin-'));
    file = path.join(dir, '.env');
    writeFileSync(file, SECRET_ENV, { mode: 0o600 });
    process.chdir(dir);
  });
  afterEach(() => {
    process.chdir(cwd0);
    rmSync(dir, { recursive: true, force: true });
  });

  async function buildApp(role: 'admin' | 'user' | undefined) {
    const auditAppend = vi.fn();
    const ctx = makeCtx(auditAppend);
    const app = Fastify();
    app.addHook('preHandler', (req, _reply, done) => {
      if (role) (req as { authUser?: unknown }).authUser = { id: 'u1', username: role, role, groupIds: [] };
      done();
    });
    registerEnvAdmin(app, ctx);
    await app.ready();
    return { app, ctx, auditAppend };
  }

  it('GET : catalogue SANS VALEURS — aucun secret dans la réponse, isSet exact', async () => {
    const { app } = await buildApp('admin');
    const res = await app.inject({ method: 'GET', url: '/api/admin/env' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      exists: boolean;
      themes: Array<{ id: string; keys: Array<{ key: string; sensitive: boolean; isSet: boolean; warn?: string }> }>;
    };
    expect(body.exists).toBe(true);
    // Aucun secret dans la réponse (write-only TOTAL).
    expect(res.body).not.toContain('super-secret-token');
    expect(res.body).not.toContain('deadbeef');
    expect(res.body).not.toContain('8080');
    const all = body.themes.flatMap((t) => t.keys);
    const byKey = new Map(all.map((k) => [k.key, k]));
    expect(byKey.get('PORT')).toMatchObject({ isSet: true, sensitive: false });
    expect(byKey.get('INFLUX_TOKEN')).toMatchObject({ isSet: true, sensitive: true });
    expect(byKey.get('AUDIT_HMAC_KEY')).toMatchObject({ isSet: true, sensitive: true, warn: 'hmac' });
    expect(byKey.get('PVE_TOKEN_VALUE')).toMatchObject({ isSet: false });
    await app.close();
  });

  it('403 non-admin sur GET et PUT', async () => {
    const { app } = await buildApp('user');
    expect((await app.inject({ method: 'GET', url: '/api/admin/env' })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PUT', url: '/api/admin/env', payload: { patch: { PORT: '1' } } })).statusCode).toBe(403);
    await app.close();
  });

  it('PUT : patch écrit (atomique + .bak + chmod 600) ; valeurs JAMAIS dans la réponse ; audit = noms seulement', async () => {
    const { app, auditAppend } = await buildApp('admin');
    const res = await app.inject({
      method: 'PUT',
      url: '/api/admin/env',
      payload: { patch: { PORT: '9090', MOCK: '1' } },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, updated: ['PORT'], added: ['MOCK'], requiresRestart: true });
    // Aucune valeur dans la réponse API.
    expect(res.body).not.toContain('9090');
    // Fichier : PORT remplacé, MOCK ajouté, commentaire + secret INTACTS.
    const content = readFileSync(file, 'utf8');
    expect(content).toContain('PORT=9090');
    expect(content).toContain('MOCK=1');
    expect(content).toContain('# fichier de test');
    expect(content).toContain('INFLUX_TOKEN=super-secret-token');
    // Backup + permissions.
    expect(readFileSync(`${file}.bak`, 'utf8')).toBe(SECRET_ENV);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    // Audit : noms de clés SEULEMENT (jamais les valeurs).
    expect(auditAppend).toHaveBeenCalledWith(expect.objectContaining({ username: 'admin' }), 'env.update', '-', {
      updated: ['PORT'],
      added: ['MOCK'],
    });
    expect(JSON.stringify(auditAppend.mock.calls[0])).not.toContain('9090');
    await app.close();
  });

  it('PUT : clé inconnue → 422, fichier INTACT ; patch vide → no-op sans audit', async () => {
    const { app, auditAppend } = await buildApp('admin');
    const bad = await app.inject({ method: 'PUT', url: '/api/admin/env', payload: { patch: { INCONNUE: 'x' } } });
    expect(bad.statusCode).toBe(422);
    expect(readFileSync(file, 'utf8')).toBe(SECRET_ENV);
    const noop = await app.inject({ method: 'PUT', url: '/api/admin/env', payload: { patch: { PORT: '' } } });
    expect(noop.statusCode).toBe(200);
    expect(noop.json()).toMatchObject({ requiresRestart: false });
    expect(readFileSync(file, 'utf8')).toBe(SECRET_ENV);
    expect(auditAppend).not.toHaveBeenCalled();
    await app.close();
  });

  it('PUT sans .env existant → fichier créé (600)', async () => {
    rmSync(file);
    expect(existsSync(file)).toBe(false);
    const { app } = await buildApp('admin');
    const res = await app.inject({ method: 'PUT', url: '/api/admin/env', payload: { patch: { PORT: '8080' } } });
    expect(res.statusCode).toBe(200);
    expect(readFileSync(file, 'utf8')).toBe('PORT=8080\n');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    await app.close();
  });
});