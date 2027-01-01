import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { MaintenanceWindow, TimelineStoredEvent } from '@prox4u/shared';
import type { CollectedData } from '../../core/collected-data.js';
import type { TimelineEventStore } from '../../core/timeline-store.js';
import type { MaintenanceWindowStore } from '../maintenance/store.js';
import type { Poller } from '../../core/poller.js';
import type { AuthContext } from '../auth/runtime.js';
import { NscaStore } from './store.js';
import { registerAlarmRoutes } from './routes.js';
import { countHostServices, deleteCenteronHost, deleteCenteronService, provisionService } from './provision.js';

// Mock du provisioning et de l'envoi NSCA (pas de vrai Centreon en test).
vi.mock('./provision.js', () => ({
  provisionService: vi.fn(async () => ({ ok: true, message: 'provisionné (mock)' })),
  deleteCenteronService: vi.fn(async () => ({ status: 'deleted', message: 'service supprimé (mock)' })),
  // Orphelin (GitHub #21) : comptage de services + suppression d'hôte.
  countHostServices: vi.fn(async () => 0),
  deleteCenteronHost: vi.fn(async () => ({ status: 'deleted', message: 'hôte supprimé (mock)' })),
}));
vi.mock('./nsca.js', () => ({
  sendNsca: vi.fn(async () => ({ ok: true, code: null, message: 'trame acceptée (mock)' })),
}));

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const poller = { getMulti: () => null } as unknown as Poller;
/** Mock auth : userById('u1') → alice (les routes /ack en ont besoin) + audit R7a. */
const auditAppend = vi.fn();
const auth = {
  store: { userById: (id: string) => (id === 'u1' ? { id, username: 'alice', role: 'admin' as const } : undefined) },
  audit: { append: auditAppend },
} as unknown as AuthContext;

describe('registerAlarmRoutes', () => {
  let dir: string;
  let app: FastifyInstance;
  let store: NscaStore;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'nsca-routes-'));
    store = new NscaStore(path.join(dir, 'centreon-nsca.json'), logger);
    store.init();
    app = Fastify();
    // Le guard auth n'est pas enregistré en test → on pose `authUser` à la main.
    app.addHook('onRequest', async (req) => {
      (req as { authUser?: unknown }).authUser = { id: 'u1', role: 'admin', groupIds: [] };
    });
    const { registerAlarmRoutes } = await import('./routes.js');
    registerAlarmRoutes(app, store, dir, poller, auth);
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  function validRule(over: Record<string, unknown> = {}) {
    return {
      name: 'CPU prod',
      target: { kind: 'vm', endpointId: 'e1', vmid: 100, label: 'vm-100' },
      metric: 'cpu_pct',
      operator: '>',
      threshold: 90,
      confirmSeconds: 300,
      severity: 'crit',
      pollerId: 'linux',
      centreonHost: 'vm-100',
      centreonService: 'Prox4u-Alarm-CPU',
      messageTemplate: '{{vm}} CPU {{value}}%',
      active: true,
      ...over,
    };
  }

  it('GET /api/alarms → règles + pollers + stats + métriques dispo', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/alarms' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.rules).toEqual([]);
    expect(body.pollers.map((p: { id: string }) => p.id)).toEqual(['linux', 'windows', 'infra']);
    expect(body.metrics.vm).toContain('cpu_pct');
    expect(body.metrics.node).toContain('node_online');
    // hook du beforeEach : authUser role=admin → canManage true
    expect(body.canManage).toBe(true);
  });

  it('GET /api/alarms → canManage : false sans droit, true pour un membre du groupe autorisé', async () => {
    const { registerAlarmRoutes: reg } = await import('./routes.js');
    const buildApp = async (authUser: { id: string; role: string; groupIds: string[] }) => {
      const app2 = Fastify();
      app2.addHook('onRequest', async (req) => {
        (req as { authUser?: unknown }).authUser = authUser;
      });
      const auth2 = {
        store: {
          userById: () => undefined,
          groupById: (gid: string) => (gid === 'g-exp' ? { id: gid, name: 'Exploitations' } : undefined),
        },
      } as unknown as AuthContext;
      reg(app2, store, dir, poller, auth2, undefined, ['Exploitations']);
      await app2.ready();
      return app2;
    };
    const plain = await buildApp({ id: 'u2', role: 'user', groupIds: [] });
    expect((await plain.inject({ method: 'GET', url: '/api/alarms' })).json().canManage).toBe(false);
    await plain.close();
    const member = await buildApp({ id: 'u3', role: 'user', groupIds: ['g-exp'] });
    expect((await member.inject({ method: 'GET', url: '/api/alarms' })).json().canManage).toBe(true);
    await member.close();
  });

  it('R4 (ALM-B.1) : noDataSeconds borné serveur + noDataState validé (POST/PATCH)', async () => {
    // noDataSeconds hors bornes → borné (0 ou 60–86400 s), jamais rejeté s'il ≥ 0.
    const res = await app.inject({ method: 'POST', url: '/api/alarms/rules', payload: { ...validRule(), noDataSeconds: 5 } });
    expect(res.statusCode).toBe(201);
    expect(res.json().rule.noDataSeconds).toBe(60); // borné bas
    const res2 = await app.inject({ method: 'POST', url: '/api/alarms/rules', payload: { ...validRule(), name: 'r2', centreonService: 'S2', noDataState: 'bof' } });
    expect(res2.statusCode).toBe(400);
    expect(res2.json().fields).toContain('noDataState');
    const id = res.json().rule.id;
    const bad = await app.inject({ method: 'PATCH', url: `/api/alarms/rules/${id}`, payload: { noDataState: 'bof' } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().code).toBe('bad-no-data-state');
    const neg = await app.inject({ method: 'PATCH', url: `/api/alarms/rules/${id}`, payload: { noDataSeconds: -1 } });
    expect(neg.statusCode).toBe(400);
    const ok = await app.inject({ method: 'PATCH', url: `/api/alarms/rules/${id}`, payload: { noDataSeconds: 99_999, noDataState: 'keep' } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().rule.noDataSeconds).toBe(86_400); // borné haut
    expect(ok.json().rule.noDataState).toBe('keep');
  });

  it('POST /api/alarms/rules → crée + provisionne + upsert le mapping', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/alarms/rules', payload: validRule() });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.rule.name).toBe('CPU prod');
    expect(body.rule.provisionStatus).toBe('ok');
    expect(body.provision.ok).toBe(true);
    // mapping VM→hôte créé (override manuel)
    expect(store.listMappings()).toHaveLength(1);
    expect(store.listMappings()[0].centreonHost).toBe('vm-100');
  });

  it('POST /api/alarms/rules → 400 si champs manquants', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/alarms/rules', payload: { name: '' } });
    expect(res.statusCode).toBe(400);
    expect(res.json().fields).toContain('name');
  });

  // --- Point B (issue GitHub #8) — règles Ceph (cible cluster) ---
  it('POST /api/alarms/rules → ceph_pool_usage sans pool → 400 (target.pool manquant)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/alarms/rules',
      payload: validRule({
        name: 'r-ceph-pool',
        target: { kind: 'cluster', endpointId: 'e1', label: 'e1' },
        metric: 'ceph_pool_usage',
        operator: '>',
        threshold: 80,
      }),
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().fields).toContain('target.pool');
  });

  it('POST /api/alarms/rules → métrique Ceph avec kind=node → 400 (kind doit être cluster)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/alarms/rules',
      payload: validRule({
        name: 'r-ceph-badkind',
        target: { kind: 'node', endpointId: 'e1', node: 'proxmox1', label: 'proxmox1' },
        metric: 'ceph_health',
        operator: '=',
        threshold: 0,
      }),
    });
    expect(res.statusCode).toBe(400);
  });

  it('POST /api/alarms/rules → ceph_health (cible cluster, sans pool) → accepté', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/alarms/rules',
      payload: validRule({
        name: 'r-ceph-health',
        target: { kind: 'cluster', endpointId: 'e1', label: 'e1' },
        metric: 'ceph_health',
        operator: '=',
        threshold: 0,
        severity: 'crit',
      }),
    });
    expect(res.statusCode).toBe(201);
  });

  it('POST /api/alarms/rules → conserve le FSID Ceph dans target.clusterId', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/alarms/rules',
      payload: validRule({
        name: 'r-ceph-fsid',
        target: { kind: 'cluster', endpointId: 'e1', clusterId: 'fsid-b', label: 'e1 / fsid-b' },
        metric: 'ceph_health',
        operator: '=',
        threshold: 0,
      }),
    });
    expect(res.statusCode).toBe(201);
    expect(store.listRules().find((rule) => rule.name === 'r-ceph-fsid')?.target.clusterId).toBe('fsid-b');
  });

  // --- INF-G (plan 56, MASTER 6.4) — cible kind=influx + whitelist INFLUX ---
  it('POST /api/alarms/rules → kind influx : endpointId non requis + métrique INFLUX acceptée', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/alarms/rules',
      payload: validRule({
        name: 'r-influx',
        target: { kind: 'influx', endpointId: '', label: 'InfluxDB' },
        metric: 'influx_consolidation_lag_min',
        centreonService: 'Prox4u-Alarm-CONS-LAG',
      }),
    });
    expect(res.statusCode).toBe(201);
    // Métrique hors whitelist → 400 `metric` (leçon plan 55 a91ee4d).
    const bad = await app.inject({
      method: 'POST',
      url: '/api/alarms/rules',
      payload: validRule({ name: 'r-bof', target: { kind: 'influx', endpointId: '', label: 'X' }, metric: 'bof', centreonService: 'S-bof' }),
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().fields).toContain('metric');
  });

  // --- ALM-F (plan 57 F1) — duplication + packs import/export ---
  it('POST /api/alarms/rules/:id/duplicate → 201 + nom (copie)/(copie 2) ; 404 si absente', async () => {
    const created = await app.inject({ method: 'POST', url: '/api/alarms/rules', payload: validRule() });
    const id = created.json().rule.id;
    const dup = await app.inject({ method: 'POST', url: `/api/alarms/rules/${id}/duplicate` });
    expect(dup.statusCode).toBe(201);
    expect(dup.json().rule.name).toContain('(copie)');
    const dup2 = await app.inject({ method: 'POST', url: `/api/alarms/rules/${id}/duplicate` });
    expect(dup2.json().rule.name).toContain('(copie 2)');
    const missing = await app.inject({ method: 'POST', url: '/api/alarms/rules/nope/duplicate' });
    expect(missing.statusCode).toBe(404);
  });

  it('packs : export définitions ; import dryRun compté ; import réel ; collision signalée', async () => {
    await app.inject({ method: 'POST', url: '/api/alarms/rules', payload: validRule() });
    const exp = await app.inject({ method: 'GET', url: '/api/alarms/packs/export' });
    expect(exp.statusCode).toBe(200);
    expect(exp.json().rules).toHaveLength(1);
    expect(exp.json().rules[0].id).toBeUndefined(); // définitions seules
    const renamed = [{ ...exp.json().rules[0], name: 'r-import' }];
    const dry = await app.inject({ method: 'POST', url: '/api/alarms/packs/import', payload: { version: 1, rules: renamed, dryRun: true } });
    expect(dry.json().created).toBe(1); // dryRun = comptage, PAS de création
    const again = await app.inject({ method: 'GET', url: '/api/alarms/packs/export' });
    expect(again.json().rules).toHaveLength(1);
    const real = await app.inject({ method: 'POST', url: '/api/alarms/packs/import', payload: { version: 1, rules: renamed } });
    expect(real.json().created).toBe(1);
    const coll = await app.inject({ method: 'POST', url: '/api/alarms/packs/import', payload: { version: 1, rules: renamed } });
    expect(coll.json().created).toBe(0);
    expect(coll.json().results[0].error).toBe('rule-name-exists');
    const bad = await app.inject({ method: 'POST', url: '/api/alarms/packs/import', payload: { version: 2, rules: [] } });
    expect(bad.statusCode).toBe(400);
  });

  // --- 6.1 ALM-F (plan 57 F2) — groupes de règles ---
  it('groupes : CRUD (201/409/404/patch/delete) + règle kind group (201, groupId requis)', async () => {
    const created = await app.inject({ method: 'POST', url: '/api/alarms/rules', payload: validRule() });
    const rid = created.json().rule.id;
    const g = await app.inject({ method: 'POST', url: '/api/alarms/groups', payload: { name: 'grp-lab', endpointId: 'e1', ruleIds: [rid] } });
    expect(g.statusCode).toBe(201);
    const gid = g.json().group.id;
    const dup = await app.inject({ method: 'POST', url: '/api/alarms/groups', payload: { name: 'grp-lab', endpointId: 'e1', ruleIds: [] } });
    expect(dup.statusCode).toBe(409);
    const list = await app.inject({ method: 'GET', url: '/api/alarms/groups' });
    expect(list.json().groups).toHaveLength(1);
    const patch = await app.inject({ method: 'PATCH', url: `/api/alarms/groups/${gid}`, payload: { name: 'grp-lab2' } });
    expect(patch.json().group.name).toBe('grp-lab2');
    const missing = await app.inject({ method: 'PATCH', url: '/api/alarms/groups/nope', payload: { name: 'x' } });
    expect(missing.statusCode).toBe(404);
    // Règle kind group : 201 avec groupId ; 400 sans.
    const rule = await app.inject({
      method: 'POST',
      url: '/api/alarms/rules',
      payload: validRule({ name: 'r-group', target: { kind: 'group', endpointId: '', label: 'grp-lab2', groupId: gid }, metric: 'group_alarm_count', centreonService: 'Prox4u-Alarm-GROUP-ALARM' }),
    });
    expect(rule.statusCode).toBe(201);
    const noGid = await app.inject({
      method: 'POST',
      url: '/api/alarms/rules',
      payload: validRule({ name: 'r-group2', target: { kind: 'group', endpointId: '', label: 'x' }, metric: 'group_alarm_count', centreonService: 'S-g2' }),
    });
    expect(noGid.statusCode).toBe(400);
    expect(noGid.json().fields).toContain('target');
    const del = await app.inject({ method: 'DELETE', url: `/api/alarms/groups/${gid}` });
    expect(del.statusCode).toBe(200);
    const del404 = await app.inject({ method: 'DELETE', url: `/api/alarms/groups/${gid}` });
    expect(del404.statusCode).toBe(404);
  });

  // --- 6.2 BKP-A (plan 57) — cible kind=pbs + whitelist PBS ---
  it('POST /api/alarms/rules → kind pbs : serverId requis + métrique PBS acceptée ; serverId manquant → 400', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/alarms/rules',
      payload: validRule({
        name: 'r-pbs',
        target: { kind: 'pbs', endpointId: '', serverId: 'pbs1', label: 'PBS labo' },
        metric: 'pbs_job_failures',
        centreonService: 'Prox4u-Alarm-PBS-JOB-FAIL',
      }),
    });
    expect(res.statusCode).toBe(201);
    const noServer = await app.inject({
      method: 'POST',
      url: '/api/alarms/rules',
      payload: validRule({ name: 'r-pbs2', target: { kind: 'pbs', endpointId: '', label: 'X' }, metric: 'pbs_job_failures', centreonService: 'S-pbs2' }),
    });
    expect(noServer.statusCode).toBe(400);
    expect(noServer.json().fields).toContain('target');
  });

  it('POST /api/alarms/rules → 409 si nom déjà pris', async () => {
    await app.inject({ method: 'POST', url: '/api/alarms/rules', payload: validRule() });
    const res = await app.inject({ method: 'POST', url: '/api/alarms/rules', payload: validRule() });
    expect(res.statusCode).toBe(409);
  });

  // --- ALM-E (plan 47, D1) — palier WARNING (règle deux niveaux) ----------------

  it('POST /api/alarms/rules → persiste warnThreshold', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/alarms/rules', payload: validRule({ warnThreshold: 70 }) });
    expect(res.statusCode).toBe(201);
    expect(res.json().rule.warnThreshold).toBe(70);
  });

  it('POST /api/alarms/rules → 400 si warnThreshold ≥ threshold (op « > »)', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/alarms/rules', payload: validRule({ warnThreshold: 95 }) });
    expect(res.statusCode).toBe(400);
    expect(res.json().fields).toContain('warnThreshold');
  });

  it('POST /api/alarms/rules → 400 si warnThreshold avec op « = » (pas de deux paliers)', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/alarms/rules', payload: validRule({ operator: '=', warnThreshold: 70 }) });
    expect(res.statusCode).toBe(400);
    expect(res.json().fields).toContain('warnThreshold');
  });

  it('PATCH /api/alarms/rules/:id → pose / dégage warnThreshold ; 400 si incohérent (valeurs EFFECTIVES)', async () => {
    const created = (await app.inject({ method: 'POST', url: '/api/alarms/rules', payload: validRule() })).json();
    const id = created.rule.id;
    const set = await app.inject({ method: 'PATCH', url: `/api/alarms/rules/${id}`, payload: { warnThreshold: 70 } });
    expect(set.statusCode).toBe(200);
    expect(set.json().rule.warnThreshold).toBe(70);
    const bad = await app.inject({ method: 'PATCH', url: `/api/alarms/rules/${id}`, payload: { warnThreshold: 90 } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().code).toBe('bad-warn-threshold');
    // Cohérence contre le palier CRIT EFFECTIF : threshold baissé à 60 → warn 70 incohérent.
    const badEff = await app.inject({ method: 'PATCH', url: `/api/alarms/rules/${id}`, payload: { threshold: 60 } });
    expect(badEff.statusCode).toBe(400);
    const clear = await app.inject({ method: 'PATCH', url: `/api/alarms/rules/${id}`, payload: { warnThreshold: null } });
    expect(clear.statusCode).toBe(200);
    expect(clear.json().rule.warnThreshold).toBeNull();
  });

  it('PATCH /api/alarms/rules/:id → toggle actif', async () => {
    const created = (await app.inject({ method: 'POST', url: '/api/alarms/rules', payload: validRule() })).json();
    const id = created.rule.id;
    const res = await app.inject({ method: 'PATCH', url: `/api/alarms/rules/${id}`, payload: { active: false } });
    expect(res.statusCode).toBe(200);
    expect(res.json().rule.active).toBe(false);
  });

  it('DELETE /api/alarms/rules/:id → supprime le service Centreon PUIS la règle (GitHub #20)', async () => {
    const created = (await app.inject({ method: 'POST', url: '/api/alarms/rules', payload: validRule() })).json();
    const res = await app.inject({ method: 'DELETE', url: `/api/alarms/rules/${created.rule.id}` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, centreon: 'deleted' });
    expect(store.listRules()).toHaveLength(0);
    // le service Centreon a été supprimé avec les bons args
    expect(deleteCenteronService).toHaveBeenCalledWith(
      expect.anything(), 'vm-100', 'Prox4u-Alarm-CPU', expect.anything(),
    );
  });

  it('DELETE → service absent de Centreon (not-found) → règle supprimée (idempotent)', async () => {
    vi.mocked(deleteCenteronService).mockResolvedValueOnce({ status: 'not-found', message: 'absent' });
    const created = (await app.inject({ method: 'POST', url: '/api/alarms/rules', payload: validRule() })).json();
    const res = await app.inject({ method: 'DELETE', url: `/api/alarms/rules/${created.rule.id}` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, centreon: 'not-found' });
    expect(store.listRules()).toHaveLength(0);
  });

  it('DELETE → Centreon injoignable (error) → règle conservée en « suppression en attente »', async () => {
    vi.mocked(deleteCenteronService).mockResolvedValueOnce({ status: 'error', message: 'ECONNREFUSED' });
    const created = (await app.inject({ method: 'POST', url: '/api/alarms/rules', payload: validRule() })).json();
    const res = await app.inject({ method: 'DELETE', url: `/api/alarms/rules/${created.rule.id}` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: false, pending: true, centreon: 'pending' });
    // la règle reste, marquée en attente
    expect(store.listRules()).toHaveLength(1);
    const r = store.ruleById(created.rule.id)!;
    expect(r.pendingDeletion).toBe(true);
    expect(r.pendingDeletionError).toBe('ECONNREFUSED');
    expect(store.listPendingDeletions()).toHaveLength(1);
  });

  it('DELETE → 404 si règle absente', async () => {
    const res = await app.inject({ method: 'DELETE', url: '/api/alarms/rules/nope' });
    expect(res.statusCode).toBe(404);
    expect(deleteCenteronService).not.toHaveBeenCalled();
  });

  // --- Orphelin (GitHub #21) : suppression de l'hôte auto-créé par Prox4u ---

  it('POST → provisionService hostCreated=true → hôte tracké dans managedHosts', async () => {
    vi.mocked(provisionService).mockResolvedValueOnce({ ok: true, hostCreated: true, message: 'créé (mock)' });
    await app.inject({ method: 'POST', url: '/api/alarms/rules', payload: validRule() });
    expect(store.isManagedHost('vm-100')).toBe(true);
    expect(store.listManagedHosts()).toEqual([{ host: 'vm-100', pollerId: 'linux' }]);
  });

  it('POST → provisionService hostCreated absent (hôte préexistant) → pas tracké', async () => {
    await app.inject({ method: 'POST', url: '/api/alarms/rules', payload: validRule() });
    expect(store.isManagedHost('vm-100')).toBe(false);
  });

  it('DELETE → hôte orphelin (managed + aucune règle + 0 service) → hôte supprimé', async () => {
    const created = (await app.inject({ method: 'POST', url: '/api/alarms/rules', payload: validRule() })).json();
    store.addManagedHost('vm-100', 'linux'); // simule hôte auto-créé par Prox4u
    const res = await app.inject({ method: 'DELETE', url: `/api/alarms/rules/${created.rule.id}` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, centreon: 'deleted', hostDeleted: true });
    expect(store.listRules()).toHaveLength(0);
    expect(deleteCenteronHost).toHaveBeenCalledWith(expect.anything(), 'vm-100', expect.anything());
    expect(store.isManagedHost('vm-100')).toBe(false); // retiré du tracking
  });

  it('DELETE → hôte encore ciblé par une autre règle → hôte conservé', async () => {
    const r1 = (await app.inject({ method: 'POST', url: '/api/alarms/rules', payload: validRule() })).json();
    // 2ᵉ règle ciblant le même hôte (r2) → l'hôte ne doit pas être supprimé.
    await app.inject({
      method: 'POST', url: '/api/alarms/rules',
      payload: validRule({ name: 'CPU prod 2', centreonService: 'Prox4u-Alarm-CPU-2' }),
    });
    store.addManagedHost('vm-100', 'linux');
    const res = await app.inject({ method: 'DELETE', url: `/api/alarms/rules/${r1.rule.id}` });
    expect(res.json()).toMatchObject({ ok: true, hostDeleted: false });
    expect(deleteCenteronHost).not.toHaveBeenCalled();
    expect(store.isManagedHost('vm-100')).toBe(true); // toujours tracké
    expect(store.listRules()).toHaveLength(1); // r2 reste
  });

  it('DELETE → hôte avec service restant (sonde admin) → hôte conservé', async () => {
    const created = (await app.inject({ method: 'POST', url: '/api/alarms/rules', payload: validRule() })).json();
    store.addManagedHost('vm-100', 'linux');
    vi.mocked(countHostServices).mockResolvedValueOnce(1); // 1 service restant
    const res = await app.inject({ method: 'DELETE', url: `/api/alarms/rules/${created.rule.id}` });
    expect(res.json()).toMatchObject({ ok: true, hostDeleted: false });
    expect(deleteCenteronHost).not.toHaveBeenCalled();
    expect(store.isManagedHost('vm-100')).toBe(true);
  });

  it('DELETE → hôte orphelin mais suppression hôte en échec → règle en attente', async () => {
    const created = (await app.inject({ method: 'POST', url: '/api/alarms/rules', payload: validRule() })).json();
    store.addManagedHost('vm-100', 'linux');
    vi.mocked(deleteCenteronHost).mockResolvedValueOnce({ status: 'error', message: 'ECONNREFUSED' });
    const res = await app.inject({ method: 'DELETE', url: `/api/alarms/rules/${created.rule.id}` });
    expect(res.json()).toMatchObject({ ok: false, pending: true, centreon: 'pending' });
    expect(store.listRules()).toHaveLength(1); // la règle reste (réessai)
    expect(store.ruleById(created.rule.id)!.pendingDeletion).toBe(true);
    expect(store.isManagedHost('vm-100')).toBe(true); // toujours tracké
  });

  it('DELETE → hôte non géré (créé par l\'admin) → jamais supprimé', async () => {
    const created = (await app.inject({ method: 'POST', url: '/api/alarms/rules', payload: validRule() })).json();
    // hôte PAS dans managedHosts (créé à la main par l'admin Centreon)
    const res = await app.inject({ method: 'DELETE', url: `/api/alarms/rules/${created.rule.id}` });
    expect(res.json()).toMatchObject({ ok: true, hostDeleted: false });
    expect(deleteCenteronHost).not.toHaveBeenCalled();
  });

  it('POST /api/alarms/rules/:id/test → envoie une trame de test', async () => {
    const created = (await app.inject({ method: 'POST', url: '/api/alarms/rules', payload: validRule() })).json();
    const res = await app.inject({ method: 'POST', url: `/api/alarms/rules/${created.rule.id}/test` });
    expect(res.statusCode).toBe(200);
    expect(res.json().ok).toBe(true);
    expect(res.json().code).toBe(0);
  });

  it('POST /api/alarms/rules/:id/provision → re-provisionne', async () => {
    const created = (await app.inject({ method: 'POST', url: '/api/alarms/rules', payload: validRule() })).json();
    const res = await app.inject({ method: 'POST', url: `/api/alarms/rules/${created.rule.id}/provision` });
    expect(res.statusCode).toBe(200);
    expect(res.json().ok).toBe(true);
    expect(store.ruleById(created.rule.id)!.provisionStatus).toBe('ok');
  });

  it('PUT /api/alarms/config → masque les mots de passe à la relecture', async () => {
    await app.inject({
      method: 'PUT',
      url: '/api/alarms/config',
      payload: { config: { enabled: true, clapiHost: 'central', clapiUser: 'clapi', clapiPassword: 'secret', nsca: { server: 'central', port: 5668, encrypt: true, password: 'nspass' } } },
    });
    const res = await app.inject({ method: 'GET', url: '/api/alarms/config' });
    const cfg = res.json().config;
    expect(cfg.enabled).toBe(true);
    expect(cfg.clapiHost).toBe('central');
    expect(cfg.clapiPassword).toBe('••••••'); // jamais en clair
    expect(cfg.nsca.password).toBe('••••••');
  });

  it('PUT /api/alarms/config → le masque « inchangé » conserve le mot de passe', async () => {
    await app.inject({
      method: 'PUT',
      url: '/api/alarms/config',
      payload: { config: { clapiPassword: 'secret' } },
    });
    // re-PUT avec le masque → le vrai mot de passe doit subsister
    await app.inject({
      method: 'PUT',
      url: '/api/alarms/config',
      payload: { config: { clapiPassword: '••••••', clapiUser: 'newuser' } },
    });
    expect(store.getConfig().clapiPassword).toBe('secret');
    expect(store.getConfig().clapiUser).toBe('newuser');
  });

  // --- Moteur v2 (GitHub #5) : hystérésis / suppression / ack ---

  it('POST /api/alarms/rules → persistance hystérésis + durée minimale (v2)', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/alarms/rules', payload: validRule({ recoveryThreshold: 80, suppressSeconds: 300 }) });
    expect(res.statusCode).toBe(201);
    const rule = res.json().rule;
    expect(rule.recoveryThreshold).toBe(80);
    expect(rule.suppressSeconds).toBe(300);
    expect(rule.acknowledgedAt).toBeNull();
    expect(rule.acknowledgedBy).toBeNull();
  });

  it('POST /api/alarms/rules → 400 si recoveryThreshold du mauvais côté (op « > »)', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/alarms/rules', payload: validRule({ recoveryThreshold: 95 }) }); // 95 ≥ 90
    expect(res.statusCode).toBe(400);
    expect(res.json().fields).toContain('recoveryThreshold');
  });

  it('POST /api/alarms/rules → 400 si suppressSeconds négatif', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/alarms/rules', payload: validRule({ suppressSeconds: -5 }) });
    expect(res.statusCode).toBe(400);
    expect(res.json().fields).toContain('suppressSeconds');
  });

  it('PATCH /api/alarms/rules/:id → 400 bad-recovery-threshold (incohérent avec op/seuil)', async () => {
    const created = (await app.inject({ method: 'POST', url: '/api/alarms/rules', payload: validRule() })).json();
    const res = await app.inject({ method: 'PATCH', url: `/api/alarms/rules/${created.rule.id}`, payload: { recoveryThreshold: 95 } });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('bad-recovery-threshold');
  });

  it('PATCH /api/alarms/rules/:id → recoveryThreshold null (désactive l\'hystérésis)', async () => {
    const created = (await app.inject({ method: 'POST', url: '/api/alarms/rules', payload: validRule({ recoveryThreshold: 80 }) })).json();
    const res = await app.inject({ method: 'PATCH', url: `/api/alarms/rules/${created.rule.id}`, payload: { recoveryThreshold: null } });
    expect(res.statusCode).toBe(200);
    expect(res.json().rule.recoveryThreshold).toBeNull();
  });

  it('POST /api/alarms/rules/:id/ack → pose acknowledgedAt + acknowledgedBy (user session)', async () => {
    const created = (await app.inject({ method: 'POST', url: '/api/alarms/rules', payload: validRule() })).json();
    const res = await app.inject({ method: 'POST', url: `/api/alarms/rules/${created.rule.id}/ack` });
    expect(res.statusCode).toBe(200);
    const rule = res.json().rule;
    expect(rule.acknowledgedAt).toBeTypeOf('number');
    expect(rule.acknowledgedBy).toBe('alice');
  });

  it('POST /api/alarms/rules/:id/unack → retire l\'ack', async () => {
    const created = (await app.inject({ method: 'POST', url: '/api/alarms/rules', payload: validRule() })).json();
    await app.inject({ method: 'POST', url: `/api/alarms/rules/${created.rule.id}/ack` });
    const res = await app.inject({ method: 'POST', url: `/api/alarms/rules/${created.rule.id}/unack` });
    expect(res.statusCode).toBe(200);
    expect(res.json().rule.acknowledgedAt).toBeNull();
    expect(res.json().rule.acknowledgedBy).toBeNull();
  });

  it('POST /api/alarms/rules/:id/ack → 404 si règle inconnue', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/alarms/rules/rule_inconnue/ack' });
    expect(res.statusCode).toBe(404);
  });

  it('R7a (ALM-C) : création + ack + unack tracés dans l\'audit admin', async () => {
    const created = (await app.inject({ method: 'POST', url: '/api/alarms/rules', payload: validRule() })).json();
    expect(auditAppend).toHaveBeenCalledWith(
      { id: 'u1', username: 'alice' },
      'alarm.create',
      created.rule.id,
      expect.objectContaining({ name: expect.any(String) }),
    );
    auditAppend.mockClear();
    await app.inject({ method: 'POST', url: `/api/alarms/rules/${created.rule.id}/ack` });
    expect(auditAppend).toHaveBeenCalledWith({ id: 'u1', username: 'alice' }, 'alarm.ack', created.rule.id, expect.any(Object));
    await app.inject({ method: 'POST', url: `/api/alarms/rules/${created.rule.id}/unack` });
    expect(auditAppend).toHaveBeenCalledWith({ id: 'u1', username: 'alice' }, 'alarm.unack', created.rule.id, expect.any(Object));
  });
});

// ---------------------------------------------------------------------------
// Métriques capteurs (GitHub #4) — validation des cibles + cibles du formulaire
// ---------------------------------------------------------------------------

describe('registerAlarmRoutes — règles capteurs (GitHub #4)', () => {
  let dir: string;
  let app: FastifyInstance;
  let store: NscaStore;
  const sensorData = {
    smart: [{ node: 'proxmox1', device: '/dev/sda', model: 'WDC', serialNo: null, healthOk: true, tempC: 35, powerOnHours: null, powerCycleCount: null, reallocatedSectors: null, pendingSectors: null, uncorrectableSectors: null, udmaCrcErrors: null, percentageUsed: null, availableSpare: null, criticalWarning: null, lastSeen: 1 }],
    sensors: [{ node: 'proxmox1', chip: 'amdgpu-pci-2300', feature: 'mem', tempInput: 70, tempCrit: 110, fanInput: null, inInput: null, lastSeen: 1 }],
    zfs: [],
    zfsPools: [{ node: 'proxmox1', arcHits: null, arcMisses: null, arcSize: null, arcCacheSize: null, poolName: 'rpool', poolState: 'ONLINE', poolSize: null, poolAllocated: null, poolFree: null, lastSeen: 1 }],
    failedUnits: [],
    units: [{ node: 'proxmox1', name: 'pve-firewall.service', active: 'active', sub: 'running', load: 'loaded', lastSeen: 1 }],
  };

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'nsca-routes-sensor-'));
    store = new NscaStore(path.join(dir, 'centreon-nsca.json'), logger);
    store.init();
    app = Fastify();
    app.addHook('onRequest', async (req) => {
      (req as { authUser?: unknown }).authUser = { id: 'u1', role: 'admin', groupIds: [] };
    });
    const { registerAlarmRoutes } = await import('./routes.js');
    registerAlarmRoutes(app, store, dir, poller, auth, async () => sensorData);
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  function sensorRule(over: Record<string, unknown> = {}) {
    return {
      name: 'SMART temp',
      target: { kind: 'node', endpointId: 'e1', node: 'proxmox1', device: '/dev/sda', label: 'proxmox1 / /dev/sda' },
      metric: 'smart_temp_c',
      operator: '>',
      threshold: 80,
      confirmSeconds: 300,
      severity: 'crit',
      pollerId: 'linux',
      centreonHost: 'proxmox1',
      centreonService: 'Prox4u-Alarm-SMART-TEMP',
      messageTemplate: '{{vm}} SMART {{value}}°C',
      active: true,
      ...over,
    };
  }

  it('GET /api/alarms → les métriques capteurs sont dans la liste node', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/alarms' });
    const body = res.json();
    for (const m of ['smart_temp_c', 'smart_health', 'sensor_temp_c', 'systemd_unit_failed', 'zfs_pool_state']) {
      expect(body.metrics.node).toContain(m);
    }
  });

  it('GET /api/alarms/targets → section sensors (smart/sensors/units/pools)', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/alarms/targets' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.sensors.smart).toHaveLength(1);
    expect(body.sensors.smart[0].device).toBe('/dev/sda');
    expect(body.sensors.sensors[0].chip).toBe('amdgpu-pci-2300');
    expect(body.sensors.units[0].name).toBe('pve-firewall.service');
    expect(body.sensors.pools[0].poolName).toBe('rpool');
  });

  it('POST règle capteur valide → 201', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/alarms/rules', payload: sensorRule() });
    expect(res.statusCode).toBe(201);
    expect(res.json().rule.target.device).toBe('/dev/sda');
  });

  it('POST smart_temp_c sans target.device → 400 (target.device)', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/alarms/rules', payload: sensorRule({ target: { kind: 'node', endpointId: 'e1', node: 'proxmox1', label: 'proxmox1' } }) });
    expect(res.statusCode).toBe(400);
    expect(res.json().fields).toContain('target.device');
  });

  it('POST sensor_temp_c sans chip/feature → 400 (chip + feature)', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/alarms/rules', payload: sensorRule({ metric: 'sensor_temp_c', target: { kind: 'node', endpointId: 'e1', node: 'proxmox1', label: 'proxmox1' } }) });
    expect(res.statusCode).toBe(400);
    const fields = res.json().fields;
    expect(fields).toContain('target.chip');
    expect(fields).toContain('target.feature');
  });

  it('POST systemd_unit_failed sans target.unit → 400', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/alarms/rules', payload: sensorRule({ metric: 'systemd_unit_failed', target: { kind: 'node', endpointId: 'e1', node: 'proxmox1', label: 'proxmox1' } }) });
    expect(res.statusCode).toBe(400);
    expect(res.json().fields).toContain('target.unit');
  });

  it('POST métrique capteur avec kind=vm → 400 (target.kind)', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/alarms/rules', payload: sensorRule({ target: { kind: 'vm', endpointId: 'e1', vmid: 100, device: '/dev/sda', label: 'vm-100' } }) });
    expect(res.statusCode).toBe(400);
    expect(res.json().fields.join(' ')).toContain('target.kind');
  });

  it('PATCH : changer vers une métrique capteur sans identifiant → 400 bad-sensor-target', async () => {
    const created = (await app.inject({ method: 'POST', url: '/api/alarms/rules', payload: sensorRule() })).json();
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/alarms/rules/${created.rule.id}`,
      payload: { metric: 'systemd_unit_failed', target: { kind: 'node', endpointId: 'e1', node: 'proxmox1', label: 'proxmox1' } },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('bad-sensor-target');
    expect(res.json().fields).toContain('target.unit');
  });
});

/**
 * R5 (ALM-B.3, plan 17) — empreinte d'identité + « Rattacher » : la création
 * d'une règle VM mémorise le NOM courant (snapshot) ; POST /:id/reattach le
 * recalcule après remplacement de la VM.
 */
describe('registerAlarmRoutes — R5 empreinte / rattachement', () => {
  let dir: string;
  let store: NscaStore;
  const vmSnap = { vmid: 100, name: 'vm-100', status: 'running' };

  /** App avec un snapshot (endpoint e1, VM #100 = vmSnap). */
  async function buildApp(vmName: string | null) {
    const multi = vmName === null
      ? { endpoints: [] }
      : { endpoints: [{ id: 'e1', snapshot: { vms: [{ ...vmSnap, name: vmName }], nodes: [], cluster: { quorumState: null, qdevice: 'unknown' } } }] };
    const collected = { getMulti: () => multi } as unknown as Parameters<typeof registerAlarmRoutes>[3];
    const app2 = Fastify();
    app2.addHook('onRequest', async (req) => {
      (req as { authUser?: unknown }).authUser = { id: 'u1', role: 'admin', groupIds: [] };
    });
    registerAlarmRoutes(app2, store, dir, collected, auth);
    await app2.ready();
    return app2;
  }

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'nsca-r5-routes-'));
    store = new NscaStore(path.join(dir, 'centreon-nsca.json'), logger);
    store.init();
  });

  it('POST /api/alarms/rules → targetFingerprint = nom courant du snapshot', async () => {
    const app2 = await buildApp('vm-100');
    try {
      const res = await app2.inject({ method: 'POST', url: '/api/alarms/rules', payload: validRulePayload() });
      expect(res.statusCode).toBe(201);
      expect(res.json().rule.targetFingerprint).toBe('vm-100');
    } finally {
      await app2.close();
    }
  });

  it('POST sans snapshot (VM absente) → repli sur le libellé du formulaire', async () => {
    const app2 = await buildApp(null);
    try {
      const res = await app2.inject({ method: 'POST', url: '/api/alarms/rules', payload: validRulePayload() });
      expect(res.statusCode).toBe(201);
      expect(res.json().rule.targetFingerprint).toBe('vm-100'); // label du formulaire
    } finally {
      await app2.close();
    }
  });

  it('POST /:id/reattach → empreinte + libellé recalculés depuis le snapshot', async () => {
    const r = store.createRule(ruleBase({ targetFingerprint: 'vm-100' }));
    const app2 = await buildApp('db03'); // le vmid 100 est maintenant « db03 »
    try {
      const res = await app2.inject({ method: 'POST', url: `/api/alarms/rules/${r.id}/reattach` });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.vmName).toBe('db03');
      expect(body.rule.targetFingerprint).toBe('db03');
      expect(body.rule.target.label).toBe('db03');
    } finally {
      await app2.close();
    }
  });

  it('POST /:id/reattach → 409 si la VM est absente du snapshot', async () => {
    const r = store.createRule(ruleBase({ targetFingerprint: 'vm-100' }));
    const app2 = await buildApp(null);
    try {
      const res = await app2.inject({ method: 'POST', url: `/api/alarms/rules/${r.id}/reattach` });
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toBe('target-introuvable');
    } finally {
      await app2.close();
    }
  });

  it('POST /:id/reattach → 400 sur une règle non-VM · 404 si inconnue', async () => {
    const nodeRule = store.createRule(ruleBase({ target: { kind: 'node', endpointId: 'e1', node: 'pve1', label: 'pve1' } }));
    const app2 = await buildApp('vm-100');
    try {
      const bad = await app2.inject({ method: 'POST', url: `/api/alarms/rules/${nodeRule.id}/reattach` });
      expect(bad.statusCode).toBe(400);
      expect(bad.json().code).toBe('not-a-vm-target');
      const missing = await app2.inject({ method: 'POST', url: '/api/alarms/rules/rule-inconnu/reattach' });
      expect(missing.statusCode).toBe(404);
    } finally {
      await app2.close();
    }
  });
});

/** Payload de création valide (VM #100). */
function validRulePayload() {
  return {
    name: 'CPU R5 routes',
    target: { kind: 'vm', endpointId: 'e1', vmid: 100, label: 'vm-100' },
    metric: 'cpu_pct',
    operator: '>',
    threshold: 90,
    confirmSeconds: 0,
    severity: 'crit',
    pollerId: 'linux',
    centreonHost: 'vm-100',
    centreonService: 'Prox4u-Alarm-CPU-R5',
    messageTemplate: '{{vm}} CPU {{value}}%',
    active: true,
  };
}

/** Base de règle pour store.createRule (tests de rattachement). */
function ruleBase(over: Record<string, unknown> = {}) {
  return {
    name: 'CPU R5 store',
    target: { kind: 'vm' as const, endpointId: 'e1', vmid: 100, label: 'vm-100' },
    metric: 'cpu_pct' as const,
    operator: '>' as const,
    threshold: 90,
    confirmSeconds: 0,
    severity: 'crit' as const,
    pollerId: 'linux',
    centreonHost: 'vm-100',
    centreonService: 'Prox4u-Alarm-CPU-R5',
    messageTemplate: '{{vm}} CPU {{value}}%',
    active: true,
    recoveryThreshold: null,
    suppressSeconds: 0,
    acknowledgedAt: null,
    acknowledgedBy: null,
    provisionStatus: 'ok' as const,
    provisionMessage: '',
    lastSendState: null,
    lastSendMessage: '',
    lastAlarmAt: null,
    lastOkSendAt: null,
    lastOutput: '',
    currentState: 'ok' as const,
    ...over,
  };
}

// ---------------------------------------------------------------------------
// ALM-D (plan 32 vague 2) — GET /api/alarms enrichi (endpoints + sourdine S7)
// + GET /api/alarms/rules/:id/history (panneau détail — store timeline).
// ---------------------------------------------------------------------------

describe('ALM-D — endpoints/maintenanceRuleIds + historique des transitions', () => {
  let dir: string;
  let store: NscaStore;
  let app: FastifyInstance;
  let timelineEvents: TimelineStoredEvent[];
  let maintenanceWindows: MaintenanceWindow[];

  /** Snapshot mock : e1 avec cluster + VM taguée + nœud ; e2 SANS snapshot (repli id). */
  const multi = {
    endpoints: [
      { id: 'e1', snapshot: { cluster: { name: 'CLUSTER-A' }, vms: [{ vmid: 100, tags: ['prod'] }], nodes: [{ node: 'pve1', online: true }] } },
      { id: 'e2' },
    ],
  };
  const collected = { getMulti: () => multi } as unknown as CollectedData;
  const timeline = { list: () => timelineEvents } as unknown as TimelineEventStore;
  const maintenance = { list: () => maintenanceWindows } as unknown as MaintenanceWindowStore;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-24T12:00:00Z'));
    dir = mkdtempSync(path.join(tmpdir(), 'nsca-almd-routes-'));
    store = new NscaStore(path.join(dir, 'centreon-nsca.json'), logger);
    store.init();
    timelineEvents = [];
    maintenanceWindows = [];
    app = Fastify();
    app.addHook('onRequest', async (req) => {
      (req as { authUser?: unknown }).authUser = { id: 'u1', role: 'admin', groupIds: [] };
    });
    registerAlarmRoutes(app, store, dir, collected, auth, undefined, [], { timeline, maintenance });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  it('endpoints : nom de cluster depuis le snapshot (K6), repli id sinon', async () => {
    const body = (await app.inject({ method: 'GET', url: '/api/alarms' })).json();
    expect(body.endpoints).toEqual([
      { id: 'e1', name: 'CLUSTER-A' },
      { id: 'e2', name: 'e2' },
    ]);
    expect(body.maintenanceRuleIds).toEqual([]);
  });

  it('maintenanceRuleIds : scope=rule + scope=tag (tags résolus depuis le snapshot)', async () => {
    const r1 = store.createRule(ruleBase({ name: 'r1' }));
    const r2 = store.createRule(ruleBase({ name: 'r2', centreonService: 'Prox4u-Alarm-CPU-R2' }));
    const r3 = store.createRule(ruleBase({
      name: 'r3',
      target: { kind: 'node', endpointId: 'e1', node: 'pve1', label: 'pve1' },
      metric: 'node_online',
      centreonService: 'Prox4u-Alarm-NODE',
    }));
    const now = Date.now();
    maintenanceWindows.push(
      { id: 'w1', scope: 'rule', endpointId: 'e1', ruleId: r1.id, start: now - 3_600_000, end: now + 3_600_000, motif: 'test', author: 'alice', effects: { alarms: 'muted', drift: 'planned', statusPage: 'banner' } },
      { id: 'w2', scope: 'tag', endpointId: 'e1', tag: 'prod', start: now - 3_600_000, end: now + 3_600_000, motif: 'test', author: 'alice', effects: { alarms: 'muted', drift: 'planned', statusPage: 'banner' } },
    );
    const body = (await app.inject({ method: 'GET', url: '/api/alarms' })).json();
    // r1 (scope=rule) + r2 (VM 100 porte « prod ») en sourdine ; r3 (nœud) non.
    expect([...body.maintenanceRuleIds].sort()).toEqual([r1.id, r2.id].sort());
    expect(body.maintenanceRuleIds).not.toContain(r3.id);
  });

  it('history : 404 si la règle n\'existe pas', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/alarms/rules/inconnue/history' });
    expect(res.statusCode).toBe(404);
  });

  it('history : transitions de la règle uniquement — tri asc, champs mappés, 100 max', async () => {
    const r = store.createRule(ruleBase({ name: 'r-hist' }));
    const other = store.createRule(ruleBase({ name: 'r-autre', centreonService: 'Prox4u-Alarm-AUTRE' }));
    const now = Date.now();
    // 120 transitions pour r (les 100 PLUS RÉCENTES conservées) + 1 autre règle + 1 nœud.
    for (let i = 0; i < 120; i++) {
      timelineEvents.push({ t: now - (120 - i) * 60_000, kind: 'alarm', ruleId: r.id, ruleName: r.name, from: 'ok', to: 'crit', value: 90 + i, threshold: 90 });
    }
    timelineEvents.push({ t: now - 30_000, kind: 'alarm', ruleId: other.id, ruleName: other.name, from: 'ok', to: 'warn', value: 5, threshold: 90 });
    timelineEvents.push({ t: now - 20_000, kind: 'node', node: 'pve1', online: false });
    const body = (await app.inject({ method: 'GET', url: `/api/alarms/rules/${r.id}/history` })).json();
    expect(body.ruleId).toBe(r.id);
    expect(body.events).toHaveLength(100);
    // Les 100 dernières (i = 20..119) — ordre ASC conservé, autres règles/kinds exclus.
    expect(body.events[0]).toEqual({ t: now - 100 * 60_000, from: 'ok', to: 'crit', value: 110, threshold: 90 });
    expect(body.events[99]).toEqual({ t: now - 60_000, from: 'ok', to: 'crit', value: 209, threshold: 90 });
    expect(body.events.every((e: { to: string }) => e.to === 'crit')).toBe(true);
  });

  it('history : liste vide sans store timeline (mocks) — règle existante', async () => {
    const app2 = Fastify();
    app2.addHook('onRequest', async (req) => {
      (req as { authUser?: unknown }).authUser = { id: 'u1', role: 'admin', groupIds: [] };
    });
    registerAlarmRoutes(app2, store, dir, { getMulti: () => null } as unknown as CollectedData, auth);
    await app2.ready();
    const r = store.createRule(ruleBase({ name: 'r-sans-tl' }));
    const res = await app2.inject({ method: 'GET', url: `/api/alarms/rules/${r.id}/history` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ruleId: r.id, events: [] });
    await app2.close();
  });
});
