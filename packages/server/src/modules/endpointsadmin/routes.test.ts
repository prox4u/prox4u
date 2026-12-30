import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import type { AppContext, Poller } from '../../core/poller.js';
import { Poller as PollerImpl } from '../../core/poller.js';
import { registerEndpointsAdmin } from './routes.js';

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

function seedDoc(): Record<string, unknown> {
  return {
    default: 'ep-a',
    endpoints: [
      { id: 'ep-a', name: 'A', url: 'https://a:8006', user: 'supervision@pam', tokenId: 'T1', tokenValue: 'secret-a' },
      { id: 'ep-b', name: 'B', url: 'https://b:8006', user: 'u', tokenId: 'T2', tokenValue: 'secret-b' },
    ],
    pbs: [
      {
        id: 'pbs1',
        name: 'P',
        url: 'https://pbs:8007',
        apiId: 'prox4u@pbs!prox4u',
        apiToken: 'secret-p',
        serves: ['ep-a'],
        shares: { 'ep-a': 100 },
      },
    ],
  };
}

function makeCtx(auditAppend: ReturnType<typeof vi.fn>, rts: AppContext['endpoints'], opts: { mock?: boolean } = {}): AppContext {
  return {
    config: {
      mock: opts.mock ?? false,
      tlsRejectUnauthorized: false,
      endpoints: [],
      pbs: [],
      defaultEndpointId: 'ep-a',
    },
    endpoints: rts,
    logger,
    auth: { audit: { append: auditAppend } },
  } as unknown as AppContext;
}

function fakeRt(id: string) {
  return { id, name: id, url: `https://${id}:8006`, source: {}, sites: [] } as unknown as AppContext['endpoints'][number];
}

describe('routes endpointsadmin (plan 73)', () => {
  let dir: string;
  let cwd0: string;
  let file: string;

  beforeEach(() => {
    cwd0 = process.cwd();
    dir = mkdtempSync(path.join(tmpdir(), 'endpointsadmin-'));
    file = path.join(dir, 'clusters.json');
    writeFileSync(file, JSON.stringify(seedDoc(), null, 2), { mode: 0o600 });
    process.chdir(dir);
  });
  afterEach(() => {
    process.chdir(cwd0);
    rmSync(dir, { recursive: true, force: true });
  });

  async function buildApp(role: 'admin' | 'user' | undefined, rts?: AppContext['endpoints'], opts?: { mock?: boolean }) {
    const auditAppend = vi.fn();
    const ctx = makeCtx(auditAppend, rts ?? [fakeRt('ep-a'), fakeRt('ep-b')], opts);
    const app = Fastify();
    app.addHook('preHandler', (req, _reply, done) => {
      if (role) (req as { authUser?: unknown }).authUser = { id: 'u1', username: role, role, groupIds: [] };
      done();
    });
    registerEndpointsAdmin(app, ctx, {} as Poller);
    await app.ready();
    return { app, ctx, auditAppend };
  }

  it('GET : liste SANS SECRETS (write-only) + hasToken + topologie', async () => {
    const { app } = await buildApp('admin');
    const res = await app.inject({ method: 'GET', url: '/api/admin/endpoints' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { endpoints: Array<{ id: string; hasToken: boolean }>; pbs: Array<{ hasToken: boolean }> };
    expect(body.endpoints.map((e) => e.id)).toEqual(['ep-a', 'ep-b']);
    expect(body.endpoints.every((e) => e.hasToken)).toBe(true);
    expect(res.body).not.toContain('secret-a');
    expect(res.body).not.toContain('secret-p');
    await app.close();
  });

  it('GET : obsoleteNodes exposés depuis ctx.topologySync (module topologysync)', async () => {
    const { app, ctx } = await buildApp('admin');
    ctx.topologySync = { getObsoleteNodes: (id) => (id === 'ep-a' ? ['n-gone'] : []) };
    const res = await app.inject({ method: 'GET', url: '/api/admin/endpoints' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { endpoints: Array<{ id: string; obsoleteNodes?: string[] }> };
    expect(body.endpoints.find((e) => e.id === 'ep-a')!.obsoleteNodes).toEqual(['n-gone']);
    expect(body.endpoints.find((e) => e.id === 'ep-b')!.obsoleteNodes).toEqual([]);
    await app.close();
  });

  it('403 non-admin sur toutes les routes', async () => {
    const { app } = await buildApp('user');
    for (const [method, url] of [
      ['GET', '/api/admin/endpoints'],
      ['POST', '/api/admin/endpoints'],
      ['DELETE', '/api/admin/endpoints/ep-a'],
      ['POST', '/api/admin/endpoints/reload'],
    ] as const) {
      const res = await app.inject({ method, url, payload: method === 'POST' ? {} : undefined });
      expect(res.statusCode).toBe(403);
    }
    await app.close();
  });

  it('POST création + GET sans le secret + PUT sans tokenValue → CONSERVÉ (round-trip write-only)', async () => {
    const { app } = await buildApp('admin');
    const created = await app.inject({
      method: 'POST',
      url: '/api/admin/endpoints',
      payload: { id: 'ep-c', name: 'C', url: 'https://c:8006', user: 'u', tokenId: 'T3', tokenValue: 'secret-c' },
    });
    expect(created.statusCode).toBe(200);
    expect(created.json()).toMatchObject({ ok: true, created: true, requiresReload: true });
    // Le secret est dans le fichier…
    expect(readFileSync(file, 'utf8')).toContain('secret-c');
    // …mais JAMAIS dans les réponses API.
    const got = await app.inject({ method: 'GET', url: '/api/admin/endpoints' });
    expect(got.body).not.toContain('secret-c');
    // Édition sans tokenValue → conservé ; avec → rotate.
    await app.inject({
      method: 'POST',
      url: '/api/admin/endpoints',
      payload: { id: 'ep-c', name: 'C2', url: 'https://c:8006', user: 'u', tokenId: 'T3' },
    });
    expect(readFileSync(file, 'utf8')).toContain('secret-c');
    await app.inject({
      method: 'POST',
      url: '/api/admin/endpoints',
      payload: { id: 'ep-c', name: 'C', url: 'https://c:8006', user: 'u', tokenId: 'T3', tokenValue: 'rotated-c' },
    });
    const doc = JSON.parse(readFileSync(file, 'utf8')) as { endpoints: Array<{ id: string; tokenValue: string }> };
    expect(doc.endpoints.find((e) => e.id === 'ep-c')!.tokenValue).toBe('rotated-c');
    await app.close();
  });

  it('POST création sans tokenValue → 422 ; caFile absolu/traversée → 422', async () => {
    const { app } = await buildApp('admin');
    const noTok = await app.inject({
      method: 'POST',
      url: '/api/admin/endpoints',
      payload: { id: 'ep-x', name: 'X', url: 'https://x:8006', user: 'u', tokenId: 'T' },
    });
    expect(noTok.statusCode).toBe(422);
    const abs = await app.inject({
      method: 'POST',
      url: '/api/admin/endpoints',
      payload: { id: 'ep-x', name: 'X', url: 'https://x:8006', user: 'u', tokenId: 'T', tokenValue: 'v', caFile: '/etc/passwd' },
    });
    expect(abs.statusCode).toBe(422);
    const trav = await app.inject({
      method: 'POST',
      url: '/api/admin/endpoints',
      payload: { id: 'ep-x', name: 'X', url: 'https://x:8006', user: 'u', tokenId: 'T', tokenValue: 'v', caFile: 'certs/../../etc/passwd' },
    });
    expect(trav.statusCode).toBe(422);
    await app.close();
  });

  it('DELETE : refs PBS nettoyées + default reclé ; dernière suppression refusée (422)', async () => {
    const { app } = await buildApp('admin');
    const del = await app.inject({ method: 'DELETE', url: '/api/admin/endpoints/ep-a' });
    expect(del.statusCode).toBe(200);
    const doc = JSON.parse(readFileSync(file, 'utf8')) as { default?: string; pbs: Array<{ serves: string[]; shares: Record<string, number> }> };
    expect(doc.default).toBe('ep-b');
    expect(doc.pbs[0]!.serves).toEqual([]);
    expect(doc.pbs[0]!.shares).toEqual({});
    // ep-b est le DERNIER endpoint → refusé (invariant clusters.json min(1)).
    const last = await app.inject({ method: 'DELETE', url: '/api/admin/endpoints/ep-b' });
    expect(last.statusCode).toBe(422);
    expect(last.json().error).toMatch(/au moins un endpoint/);
    // Le fichier est intact (ép-b toujours présent).
    const doc2 = JSON.parse(readFileSync(file, 'utf8')) as { endpoints: Array<{ id: string }> };
    expect(doc2.endpoints.map((e) => e.id)).toEqual(['ep-b']);
    await app.close();
  });

  it('probe : endpoint injoignable → {ok:false} ; probe-topology inconnu → 404 ; probe-pbs injoignable → ok:false', async () => {
    const { app } = await buildApp('admin');
    const p = await app.inject({
      method: 'POST',
      url: '/api/admin/endpoints/probe',
      payload: { url: 'https://127.0.0.1:9', user: 'u', tokenId: 'T', tokenValue: 'v' },
    });
    expect(p.statusCode).toBe(200);
    expect(p.json().ok).toBe(false);
    const t = await app.inject({
      method: 'POST',
      url: '/api/admin/endpoints/probe-topology',
      payload: { endpointId: 'inconnu' },
    });
    expect(t.statusCode).toBe(404);
    const b = await app.inject({
      method: 'POST',
      url: '/api/admin/endpoints/probe-pbs',
      payload: { url: 'https://127.0.0.1:9', apiId: 'a!b', apiToken: 'v' },
    });
    expect(b.statusCode).toBe(200);
    expect(b.json().ok).toBe(false);
    await app.close();
  });

  it('probe-topology : fusion sur `current` — édition manuelle non sauvée du formulaire PRÉSERVÉE', async () => {
    const source = {
      getPveJson: async (p: string) => {
        if (p === '/nodes') return [{ node: 'n1' }];
        if (p === '/cluster/resources') return [{ type: 'node', node: 'n1', ip: '10.0.0.1' }];
        if (p === '/nodes/n1') return { comment: '' };
        return null;
      },
    };
    const rts = [{ id: 'ep-a', name: 'A', url: 'https://a:8006', source, sites: [] }] as unknown as AppContext['endpoints'];
    const { app } = await buildApp('admin', rts);
    const res = await app.inject({
      method: 'POST',
      url: '/api/admin/endpoints/probe-topology',
      payload: { endpointId: 'ep-a', current: [{ name: 'manuel', site: 'S_MANUEL', batiment: 'B', salle: 'X' }] },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { nodes: Array<{ name: string; site: string; url?: string }>; added: string[] };
    // La ligne manuelle (ni fichier ni PVE) est conservée ; le nœud sondé ajouté avec son url.
    expect(body.nodes.map((n) => n.name)).toEqual(['manuel', 'n1']);
    expect(body.nodes.find((n) => n.name === 'manuel')!.site).toBe('S_MANUEL');
    expect(body.nodes.find((n) => n.name === 'n1')!.url).toBe('https://10.0.0.1:8006');
    expect(body.added).toEqual(['n1']);
    await app.close();
  });

  describe('reload (Poller réel — conservation d’état + atomicité)', () => {
    it('endpoint ajouté au fichier → reload : added/kept, ctx+poller alignés, état CONSERVÉ', async () => {
      const rts = [fakeRt('ep-a'), fakeRt('ep-b')];
      const ctx = makeCtx(vi.fn(), rts);
      const poller = new PollerImpl(ctx, {} as AppContext['hub']);
      // Marque l'état d'ep-a (snapshot « conservé »).
      const internals = poller as unknown as { states: Map<string, { snapshot: unknown }> };
      internals.states.get('ep-a')!.snapshot = { marker: 'garde' };
      const app = Fastify();
      app.addHook('preHandler', (req, _reply, done) => {
        (req as { authUser?: unknown }).authUser = { id: 'u1', username: 'admin', role: 'admin', groupIds: [] };
        done();
      });
      registerEndpointsAdmin(app, ctx, poller);
      await app.ready();
      // Ajout ep-c DIRECTEMENT dans le fichier (simule un POST préalable).
      const doc = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
      (doc.endpoints as unknown[]).push({ id: 'ep-c', name: 'C', url: 'https://c:8006', user: 'u', tokenId: 'T3', tokenValue: 'secret-c' });
      writeFileSync(file, JSON.stringify(doc));
      const res = await app.inject({ method: 'POST', url: '/api/admin/endpoints/reload' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ ok: true, added: ['ep-c'], kept: ['ep-a', 'ep-b'], removed: [] });
      expect(ctx.endpoints.map((e) => e.id)).toEqual(['ep-a', 'ep-b', 'ep-c']);
      expect(internals.states.size).toBe(3);
      expect(internals.states.get('ep-a')!.snapshot).toEqual({ marker: 'garde' }); // conservation
      await app.close();
    });

    it('caFile illisible → 422 et RIEN n’est muté (atomicité construire-puis-swap)', async () => {
      const rts = [fakeRt('ep-a'), fakeRt('ep-b')];
      const ctx = makeCtx(vi.fn(), rts);
      const poller = new PollerImpl(ctx, {} as AppContext['hub']);
      const app = Fastify();
      app.addHook('preHandler', (req, _reply, done) => {
        (req as { authUser?: unknown }).authUser = { id: 'u1', username: 'admin', role: 'admin', groupIds: [] };
        done();
      });
      registerEndpointsAdmin(app, ctx, poller);
      await app.ready();
      const doc = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
      (doc.endpoints as unknown[]).push({
        id: 'ep-d',
        name: 'D',
        url: 'https://d:8006',
        user: 'u',
        tokenId: 'T4',
        tokenValue: 'v',
        caFile: 'certs/absent-pour-test.pem',
      });
      writeFileSync(file, JSON.stringify(doc));
      const res = await app.inject({ method: 'POST', url: '/api/admin/endpoints/reload' });
      expect(res.statusCode).toBe(422);
      expect(ctx.endpoints.map((e) => e.id)).toEqual(['ep-a', 'ep-b']); // inchangé
      expect((poller as unknown as { states: Map<string, unknown> }).states.size).toBe(2); // inchangé
      await app.close();
    });

    it('mode mock → 422', async () => {
      const { app } = await buildApp('admin', undefined, { mock: true });
      const res = await app.inject({ method: 'POST', url: '/api/admin/endpoints/reload' });
      expect(res.statusCode).toBe(422);
      await app.close();
    });
  });
});