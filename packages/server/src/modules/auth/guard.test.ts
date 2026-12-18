import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { User } from '@prox4u/shared';
import { AdminAuditStore } from './admin-audit.js';
import { hashPassword } from './password.js';
import { SessionStore, SESSION_COOKIE } from './session.js';
import { AuthStore } from './store.js';
import { LocalProvider } from './providers.js';
import { registerAuthGuard } from './guard.js';
import type { AuthContext } from './runtime.js';

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

describe('registerAuthGuard', () => {
  let dir: string;
  let app: FastifyInstance;
  let auth: AuthContext;
  let admin: User;
  let user: User;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'auth-guard-'));
    const store = new AuthStore(path.join(dir, 'auth.json'), logger);
    await store.init(hashPassword);
    admin = store.listUsers().find((u) => u.role === 'admin')!;
    user = store.createUser({
      username: 'carol',
      displayName: 'Carol',
      passwordHash: await hashPassword('carol1234'),
      role: 'user',
      groupIds: [],
    });
    const audit = new AdminAuditStore(path.join(dir, 'admin-audit.jsonl'), logger);
    audit.init();
    auth = { store, sessions: new SessionStore(3_600_000), provider: new LocalProvider(store), audit };
    app = Fastify();
    // Groupes autorisés aux actions InfluxDB ET à la gestion des règles
    // d'alarme (défaut production — variables dédiées par module).
    registerAuthGuard(app, auth, ['Administrateurs', 'Exploitations'], ['Administrateurs', 'Exploitations']);
    // routes dummy pour tester le filtrage du guard
    app.get('/api/admin/state', async () => ({ ok: 'admin' }));
    app.get('/api/alarms/config', async () => ({ ok: 'config-read' }));
    app.put('/api/alarms/config', async () => ({ ok: 'config-write' }));
    app.get('/api/alarms/rules', async () => ({ ok: 'rules-read' }));
    app.post('/api/alarms/rules', async () => ({ ok: 'rules-create' }));
    app.patch('/api/alarms/rules/:id', async () => ({ ok: 'rules-update' }));
    app.delete('/api/alarms/rules/:id', async () => ({ ok: 'rules-delete' }));
    app.post('/api/alarms/rules/:id/test', async () => ({ ok: 'rules-test' }));
    app.post('/api/alarms/rules/:id/provision', async () => ({ ok: 'rules-provision' }));
    app.post('/api/alarms/rules/:id/ack', async () => ({ ok: 'rules-ack' }));
    app.post('/api/alarms/rules/:id/unack', async () => ({ ok: 'rules-unack' }));
    app.get('/api/dashboard', async () => ({ ok: 'dash' }));
    app.post('/api/influxdb/actions/flush', async () => ({ ok: 'flush' }));
    app.post('/api/influxdb/actions/database/drop', async () => ({ ok: 'drop' }));
    app.get('/api/influxdb', async () => ({ ok: 'influx-read' }));
    // Tâches InfluxDB (lot 20.4) : écritures restreintes, lecture ouverte.
    app.post('/api/influxdb/tasks', async () => ({ ok: 'tasks-submit' }));
    app.get('/api/influxdb/tasks', async () => ({ ok: 'tasks-list' }));
    app.post('/api/influxdb/tasks/t1/cancel', async () => ({ ok: 'tasks-cancel' }));
    app.post('/api/auth/login', async () => ({ ok: 'login' }));
    app.get('/api/health', async () => ({ ok: 'health' }));
    app.get('/sample', async () => 'sample-page');
    app.get('/public-spa', async () => 'spa');
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const cookie = (u: User) => `${SESSION_COOKIE}=${auth.sessions.create(u.id)}`;

  it('public : /api/auth/login et /api/health passent sans session', async () => {
    expect((await app.inject({ method: 'POST', url: '/api/auth/login' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/health' })).statusCode).toBe(200);
  });

  it('sans session → 401 sur toute route protégée', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/dashboard' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/sample' })).statusCode).toBe(401);
  });

  it('avec session non-admin → les routes de module passent', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/dashboard', headers: { cookie: cookie(user) } })).statusCode).toBe(200);
    // lecture de la config alarms reste accessible (masquée)
    expect((await app.inject({ method: 'GET', url: '/api/alarms/config', headers: { cookie: cookie(user) } })).statusCode).toBe(200);
  });

  it('PUT /api/alarms/config réservé aux admins (403 non-admin, 200 admin)', async () => {
    expect((await app.inject({ method: 'PUT', url: '/api/alarms/config', headers: { cookie: cookie(user) } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PUT', url: '/api/alarms/config', headers: { cookie: cookie(admin) } })).statusCode).toBe(200);
  });

  it('/api/admin/* réservé aux admins', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/admin/state', headers: { cookie: cookie(user) } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/admin/state', headers: { cookie: cookie(admin) } })).statusCode).toBe(200);
  });

  it('/sample exige une session (plus de contenu public)', async () => {
    expect((await app.inject({ method: 'GET', url: '/sample' })).statusCode).toBe(401);
    const res = await app.inject({ method: 'GET', url: '/sample', headers: { cookie: cookie(user) } });
    expect(res.statusCode).toBe(200);
    expect(res.payload).toBe('sample-page');
  });

  it('les statiques / SPA restent publiques', async () => {
    expect((await app.inject({ method: 'GET', url: '/public-spa' })).statusCode).toBe(200);
  });

  it('compte désactivé → session invalidée immédiatement', async () => {
    const tok = auth.sessions.create(user.id);
    auth.store.updateUser(user.id, { active: false });
    expect((await app.inject({ method: 'GET', url: '/api/dashboard', headers: { cookie: `${SESSION_COOKIE}=${tok}` } })).statusCode).toBe(401);
  });

  describe('actions InfluxDB (groupes Administrateurs/Exploitations)', () => {
    let adminGroup: { id: string };
    let expGroup: { id: string };
    let otherGroup: { id: string };
    let userAdmin: User;
    let userExp: User;
    let userOther: User;

    beforeEach(() => {
      adminGroup = auth.store.createGroup('Administrateurs', 'groupe admin');
      expGroup = auth.store.createGroup('Exploitations', 'groupe exploitation');
      otherGroup = auth.store.createGroup('Autres', 'groupe hors périmètre');
      userAdmin = auth.store.createUser({
        username: 'dave', displayName: 'Dave', passwordHash: 'h', role: 'user', groupIds: [adminGroup.id],
      });
      userExp = auth.store.createUser({
        username: 'erin', displayName: 'Erin', passwordHash: 'h', role: 'user', groupIds: [expGroup.id],
      });
      userOther = auth.store.createUser({
        username: 'frank', displayName: 'Frank', passwordHash: 'h', role: 'user', groupIds: [otherGroup.id],
      });
    });

    it('rôle admin → 200 sur les actions', async () => {
      expect((await app.inject({ method: 'POST', url: '/api/influxdb/actions/flush', headers: { cookie: cookie(admin) } })).statusCode).toBe(200);
    });

    it('membre d’un groupe autorisé (Administrateurs) → 200', async () => {
      expect((await app.inject({ method: 'POST', url: '/api/influxdb/actions/flush', headers: { cookie: cookie(userAdmin) } })).statusCode).toBe(200);
    });

    it('membre d’un groupe autorisé (Exploitations) → 200', async () => {
      expect((await app.inject({ method: 'POST', url: '/api/influxdb/actions/database/drop', headers: { cookie: cookie(userExp) } })).statusCode).toBe(200);
    });

    it('hors groupes autorisés → 403 influx-actions-group', async () => {
      const res = await app.inject({ method: 'POST', url: '/api/influxdb/actions/flush', headers: { cookie: cookie(userOther) } });
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('influx-actions-group');
    });

    it('aucun groupe → 403', async () => {
      expect((await app.inject({ method: 'POST', url: '/api/influxdb/actions/flush', headers: { cookie: cookie(user) } })).statusCode).toBe(403);
    });

    it('la LECTURE (/api/influxdb) reste ouverte à toute session', async () => {
      expect((await app.inject({ method: 'GET', url: '/api/influxdb', headers: { cookie: cookie(user) } })).statusCode).toBe(200);
      expect((await app.inject({ method: 'GET', url: '/api/influxdb', headers: { cookie: cookie(userOther) } })).statusCode).toBe(200);
    });

    // Lot 20.4 : les ÉCRITURES de tâches suivent les mêmes groupes que les
    // actions ; la LECTURE des tâches reste ouverte à toute session.
    it('POST /api/influxdb/tasks : admin → 200', async () => {
      expect((await app.inject({ method: 'POST', url: '/api/influxdb/tasks', headers: { cookie: cookie(admin) } })).statusCode).toBe(200);
    });

    it('POST /api/influxdb/tasks : membre d’un groupe autorisé → 200', async () => {
      expect((await app.inject({ method: 'POST', url: '/api/influxdb/tasks', headers: { cookie: cookie(userAdmin) } })).statusCode).toBe(200);
      expect((await app.inject({ method: 'POST', url: '/api/influxdb/tasks/t1/cancel', headers: { cookie: cookie(userExp) } })).statusCode).toBe(200);
    });

    it('POST /api/influxdb/tasks : hors groupes autorisés → 403 influx-actions-group', async () => {
      const res = await app.inject({ method: 'POST', url: '/api/influxdb/tasks', headers: { cookie: cookie(userOther) } });
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('influx-actions-group');
      expect((await app.inject({ method: 'POST', url: '/api/influxdb/tasks/t1/cancel', headers: { cookie: cookie(user) } })).statusCode).toBe(403);
    });

    it('GET /api/influxdb/tasks : la LECTURE reste ouverte à toute session', async () => {
      expect((await app.inject({ method: 'GET', url: '/api/influxdb/tasks', headers: { cookie: cookie(user) } })).statusCode).toBe(200);
      expect((await app.inject({ method: 'GET', url: '/api/influxdb/tasks', headers: { cookie: cookie(userOther) } })).statusCode).toBe(200);
    });
  });

  describe('règles d\'alarme — écritures (ALARM_ACTION_GROUPS)', () => {
    let adminGroup: { id: string };
    let expGroup: { id: string };
    let otherGroup: { id: string };
    let userAdmin: User;
    let userExp: User;
    let userOther: User;

    beforeEach(() => {
      adminGroup = auth.store.createGroup('Administrateurs', 'groupe admin');
      expGroup = auth.store.createGroup('Exploitations', 'groupe exploitation');
      otherGroup = auth.store.createGroup('Autres', 'groupe hors périmètre');
      userAdmin = auth.store.createUser({
        username: 'hank', displayName: 'Hank', passwordHash: 'h', role: 'user', groupIds: [adminGroup.id],
      });
      userExp = auth.store.createUser({
        username: 'ivy', displayName: 'Ivy', passwordHash: 'h', role: 'user', groupIds: [expGroup.id],
      });
      userOther = auth.store.createUser({
        username: 'judy', displayName: 'Judy', passwordHash: 'h', role: 'user', groupIds: [otherGroup.id],
      });
    });

    const writes = [
      { method: 'POST', url: '/api/alarms/rules' },
      { method: 'PATCH', url: '/api/alarms/rules/r1' },
      { method: 'DELETE', url: '/api/alarms/rules/r1' },
      { method: 'POST', url: '/api/alarms/rules/r1/test' },
      { method: 'POST', url: '/api/alarms/rules/r1/provision' },
    ] as const;

    it('rôle admin → 200 sur toutes les écritures', async () => {
      for (const w of writes) {
        const res = await app.inject({ ...w, headers: { cookie: cookie(admin) } });
        expect(res.statusCode, `${w.method} ${w.url}`).toBe(200);
      }
    });

    it('membre d\'« Exploitations » → 200 (création, édition, suppression, test, provision)', async () => {
      for (const w of writes) {
        const res = await app.inject({ ...w, headers: { cookie: cookie(userExp) } });
        expect(res.statusCode, `${w.method} ${w.url}`).toBe(200);
      }
    });

    it('membre d\'« Administrateurs » → 200', async () => {
      const res = await app.inject({ method: 'POST', url: '/api/alarms/rules', headers: { cookie: cookie(userAdmin) } });
      expect(res.statusCode).toBe(200);
    });

    it('user hors groupes → 403 alarm-actions-group sur toutes les écritures', async () => {
      for (const w of writes) {
        const res = await app.inject({ ...w, headers: { cookie: cookie(userOther) } });
        expect(res.statusCode, `${w.method} ${w.url}`).toBe(403);
        expect(res.json().code).toBe('alarm-actions-group');
      }
      // user sans aucun groupe
      const res = await app.inject({ method: 'POST', url: '/api/alarms/rules', headers: { cookie: cookie(user) } });
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('alarm-actions-group');
    });

    it('lecture + ack/unack ouverts à toute session (même hors groupes)', async () => {
      const get = await app.inject({ method: 'GET', url: '/api/alarms/rules', headers: { cookie: cookie(userOther) } });
      expect(get.statusCode).toBe(200);
      const ack = await app.inject({ method: 'POST', url: '/api/alarms/rules/r1/ack', headers: { cookie: cookie(user) } });
      expect(ack.statusCode).toBe(200);
      const unack = await app.inject({ method: 'POST', url: '/api/alarms/rules/r1/unack', headers: { cookie: cookie(userOther) } });
      expect(unack.statusCode).toBe(200);
    });

    it('PUT /api/alarms/config reste réservé aux admins (pas aux groupes)', async () => {
      expect((await app.inject({ method: 'PUT', url: '/api/alarms/config', headers: { cookie: cookie(userExp) } })).statusCode).toBe(403);
      expect((await app.inject({ method: 'PUT', url: '/api/alarms/config', headers: { cookie: cookie(admin) } })).statusCode).toBe(200);
    });
  });
});
