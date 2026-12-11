import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { AppContext, Poller } from '../../core/poller.js';
import { registerStatusPageRoutes, safeEqual } from './routes.js';
import { StatusPageStore } from './store.js';

/**
 * Tests des routes status page (H3 #58) : admin (vue sanitisée, clé une fois,
 * audit) + publique (404 désactivé/sans clé/mauvaise clé, 200 payload agrégé,
 * 503 snapshot pas prêt).
 */

function fakePoller(multi: unknown): Poller {
  return { getMulti: () => multi } as unknown as Poller;
}

function multiFixture() {
  return {
    generatedAt: Date.now(),
    mock: false,
    defaultEndpointId: 'proxmox',
    overcommit: {},
    globalPra: null,
    influx: null,
    endpoints: [
      {
        id: 'proxmox',
        name: 'Proxmox',
        ok: true,
        snapshot: {
          health: { score: 82, label: 'nominal', penalties: [] },
          cluster: { name: 'c1', nodesOnline: 2, nodesTotal: 2, quorum: 2, quorumState: 'ok', qdevice: 'up', quorumDetail: null },
        },
      },
      {
        id: 'site2',
        name: 'Site 2',
        ok: false,
        snapshot: null,
      },
    ],
  };
}

describe('routes status page (H3 #58)', () => {
  let dir: string;
  let app: FastifyInstance;
  let store: StatusPageStore;
  let appended: Array<{ action: string; target?: string }>;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'statuspage-routes-'));
    appended = [];
    store = new StatusPageStore(path.join(dir, 'status-page.json'), { warn: () => {} } as never);
    store.init();
    const ctx = {
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      timeline: {
        list: () => [
          { kind: 'alarm', t: Date.now() - 3600_000, ruleId: 'r1', ruleName: 'CPU nœud', endpointId: 'proxmox', label: 'pve1', from: 'ok', to: 'warn' },
          { kind: 'node', t: Date.now() - 1800_000, endpointId: 'proxmox', node: 'pve1', label: 'pve1', to: 'down' },
        ],
      },
      auth: { store: { userById: () => ({ username: 'test-admin' }) }, audit: { append: (_actor: unknown, action: string, target?: string) => appended.push({ action, target }) } },
    } as unknown as AppContext;
    app = Fastify();
    app.addHook('preHandler', (req, _reply, done) => {
      (req as unknown as { authUser?: unknown }).authUser = { id: 'u1', username: 'test-admin', role: 'admin', groupIds: [] };
      done();
    });
    registerStatusPageRoutes(app, ctx, fakePoller(multiFixture()), store);
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  describe('safeEqual', () => {
    it('identiques → true ; différentes / longueurs inégales → false', () => {
      expect(safeEqual('abc', 'abc')).toBe(true);
      expect(safeEqual('abc', 'abd')).toBe(false);
      expect(safeEqual('abc', 'ab')).toBe(false);
      expect(safeEqual('', '')).toBe(true);
    });
  });

  describe('admin', () => {
    it('GET → vue sanitisée (désactivé par défaut, pas de clé)', async () => {
      const res = await app.inject({ method: 'GET', url: '/api/admin/status-page' });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { enabled: boolean; keySet: boolean; keyMasked: string | null; uptime30d: Record<string, number | null> };
      expect(body.enabled).toBe(false);
      expect(body.keySet).toBe(false);
      expect(body.keyMasked).toBeNull();
      expect(body.uptime30d).toEqual({});
    });

    it('PUT regenerateKey → clé hex 32 renvoyée UNE fois + audit HMAC', async () => {
      const res = await app.inject({ method: 'PUT', url: '/api/admin/status-page', payload: { regenerateKey: true } });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { key?: string; keySet: boolean; keyMasked: string | null };
      expect(body.key).toMatch(/^[0-9a-f]{32}$/);
      expect(body.keySet).toBe(true);
      expect(body.keyMasked).toBe(`••••${body.key!.slice(-4)}`);
      expect(appended.map((a) => a.action)).toContain('statuspage.update');
      // relecture : plus de clé en clair
      const again = await app.inject({ method: 'GET', url: '/api/admin/status-page' });
      const body2 = again.json() as { key?: string; keyMasked: string | null };
      expect(body2.key).toBeUndefined();
      expect(body2.keyMasked).not.toBeNull();
    });

    it('PUT {} vide → 400 ; PUT maintenance → 200 sans clé', async () => {
      const empty = await app.inject({ method: 'PUT', url: '/api/admin/status-page', payload: {} });
      expect(empty.statusCode).toBe(400);
      const res = await app.inject({ method: 'PUT', url: '/api/admin/status-page', payload: { maintenance: { active: true, message: 'Test' } } });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { key?: string; maintenance: { active: boolean } };
      expect(body.key).toBeUndefined();
      expect(body.maintenance.active).toBe(true);
    });
  });

  describe('public /api/status', () => {
    it('désactivé → 404 même avec la bonne clé', async () => {
      const put = await app.inject({ method: 'PUT', url: '/api/admin/status-page', payload: { regenerateKey: true } });
      const key = (put.json() as { key: string }).key;
      const res = await app.inject({ method: 'GET', url: `/api/status?key=${key}` });
      expect(res.statusCode).toBe(404);
    });

    it('activé sans clé / sans query / mauvaise clé → 404', async () => {
      await app.inject({ method: 'PUT', url: '/api/admin/status-page', payload: { enabled: true } });
      expect((await app.inject({ method: 'GET', url: '/api/status' })).statusCode).toBe(404);
      expect((await app.inject({ method: 'GET', url: '/api/status?key=mauvaise' })).statusCode).toBe(404);
      const put = await app.inject({ method: 'PUT', url: '/api/admin/status-page', payload: { regenerateKey: true } });
      const key = (put.json() as { key: string }).key;
      expect((await app.inject({ method: 'GET', url: `/api/status?key=${key}x` })).statusCode).toBe(404); // longueur inégale
    });

    it('activé + bonne clé → 200 payload agrégé (statut, endpoints, incidents, maintenance)', async () => {
      const put = await app.inject({
        method: 'PUT',
        url: '/api/admin/status-page',
        payload: { enabled: true, regenerateKey: true, maintenance: { active: true, message: 'Fenêtre de maintenance' } },
      });
      const key = (put.json() as { key: string }).key;
      store.recordTick('proxmox', true);
      store.recordTick('proxmox', true);
      store.flush();

      const res = await app.inject({ method: 'GET', url: `/api/status?key=${key}` });
      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        status: string;
        maintenance: { active: boolean; message: string };
        endpoints: Array<{ id: string; ok: boolean; healthScore: number | null; quorum: boolean | null; nodesOnline: number; nodesTotal: number; uptime30d: number | null }>;
        incidents: Array<{ ruleId: string; targetLabel: string; to: string }>;
      };
      // 1 endpoint ok, 1 down → degraded
      expect(body.status).toBe('degraded');
      expect(body.maintenance).toEqual({ active: true, message: 'Fenêtre de maintenance' });
      const ep1 = body.endpoints.find((e) => e.id === 'proxmox')!;
      expect(ep1).toMatchObject({ ok: true, healthScore: 82, quorum: true, nodesOnline: 2, nodesTotal: 2, uptime30d: 100 });
      const ep2 = body.endpoints.find((e) => e.id === 'site2')!;
      expect(ep2).toMatchObject({ ok: false, healthScore: null, quorum: null, nodesOnline: 0, nodesTotal: 0 });
      // incidents : seule la transition d'alarme (pas le flip nœud)
      expect(body.incidents).toHaveLength(1);
      expect(body.incidents[0]).toMatchObject({ ruleId: 'r1', targetLabel: 'pve1', to: 'warn' });
    });

    it('snapshot pas prêt (poller sans multi) → 503', async () => {
      const put = await app.inject({ method: 'PUT', url: '/api/admin/status-page', payload: { enabled: true, regenerateKey: true } });
      const key = (put.json() as { key: string }).key;
      const app2 = Fastify();
      app2.addHook('preHandler', (req, _reply, done) => {
        (req as unknown as { authUser?: unknown }).authUser = { id: 'u1', username: 'test-admin', role: 'admin', groupIds: [] };
        done();
      });
      const ctx = {
        auth: { store: { userById: () => ({ username: 'test-admin' }) }, audit: { append: () => {} } },
      } as unknown as AppContext;
      registerStatusPageRoutes(app2, ctx, fakePoller(null), store);
      await app2.ready();
      const res = await app2.inject({ method: 'GET', url: `/api/status?key=${key}` });
      expect(res.statusCode).toBe(503);
      await app2.close();
    });
  });
});