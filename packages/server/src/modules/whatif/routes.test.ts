import { describe, expect, it, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AppContext, Poller } from '../../core/poller.js';
import type { DataSource } from '../../core/data-source.js';
import { WhatIfCriticalityStore } from '../../core/whatif-criticality.js';
import { activeThresholds, buildWhatIfTopology, parseHaSids, resetWhatIfTopologyCache } from './collect.js';
import { registerWhatIf } from './routes.js';

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

beforeEach(() => resetWhatIfTopologyCache());

// --- Collecteur (pur) ---------------------------------------------------------

describe('parseHaSids', () => {
  it('extrait les sid des règles HA (formes attendues)', () => {
    expect(parseHaSids([{ sid: 'vm:105' }, { sid: 'ct:300', state: 1 }, { sid: 'vm:106' }])).toEqual(['vm:105', 'ct:300', 'vm:106']);
  });
  it('formes inattendues → [] (jamais d’erreur)', () => {
    expect(parseHaSids(null)).toEqual([]);
    expect(parseHaSids('x')).toEqual([]);
    expect(parseHaSids([null, 3, {}, { sid: 7 }])).toEqual([]);
  });
});

describe('activeThresholds', () => {
  it('plus bas des règles ACTIVES par famille (CPU/RAM)', () => {
    expect(
      activeThresholds([
        { metric: 'cpu_pct', threshold: 90, active: true },
        { metric: 'cpu_pct', threshold: 80, active: true },
        { metric: 'node_cpu_pct', threshold: 95, active: true },
        { metric: 'ram_pct', threshold: 85, active: true },
        { metric: 'ram_pct', threshold: 70, active: false },
      ]),
    ).toEqual({ cpuPct: 80, ramPct: 85 });
  });
  it('aucune règle → nulls', () => {
    expect(activeThresholds([])).toEqual({ cpuPct: null, ramPct: null });
  });
});

// --- Routes (Fastify inject) ---------------------------------------------------

function mockSource(over: Partial<DataSource> = {}): DataSource {
  return {
    getStorage: async () => [
      { storage: 'local-lvm', type: 'lvmthin', content: ['images'], shared: false },
      { storage: 'shared-nfs', type: 'nfs', content: ['images'], shared: true },
      { storage: 'pbs-backup', type: 'pbs', content: ['backup'] },
    ],
    getPveJson: async (p: string) => (p === '/cluster/ha/resources' ? [{ sid: 'vm:105' }, { sid: 'ct:300' }] : null),
    getVmConfig: async (_node: string, vmid: number) => ({
      cpuAlloc: 2,
      os: 'Linux',
      pool: null,
      nets: vmid === 101 ? [{ iface: 'net0', bridge: 'vmbr0', ip: null, mac: null, tag: null }] : [{ iface: 'net0', bridge: 'vmbr0', ip: null, mac: null, tag: null }, { iface: 'net1', bridge: 'vmbr1', ip: null, mac: null, tag: null }],
      disks: vmid === 101 ? [{ storage: 'local-lvm', sizeBytes: 32e9 }] : [{ storage: 'shared-nfs', sizeBytes: 16e9 }],
      tags: vmid === 101 ? ['critical'] : undefined,
      autostart: false,
    }),
    ...over,
  } as unknown as DataSource;
}

const VMS = [
  { vmid: 101, name: 'srv-web', node: 'pve1', type: 'qemu', status: 'running', cpuPct: 10, memBytes: 4e9, maxmemBytes: 8e9, pressure: null, diskBytes: null, maxdiskBytes: null, cpuAllocCores: 2, os: 'Linux', uptimeSec: 100, netInBps: null, netOutBps: null, diskReadBps: null, diskWriteBps: null, ipAddresses: [], agentActive: null },
  { vmid: 105, name: 'srv-app', node: 'pve1', type: 'qemu', status: 'running', cpuPct: 5, memBytes: 2e9, maxmemBytes: 4e9, pressure: null, diskBytes: null, maxdiskBytes: null, cpuAllocCores: 2, os: 'Linux', uptimeSec: 100, netInBps: null, netOutBps: null, diskReadBps: null, diskWriteBps: null, ipAddresses: [], agentActive: null },
  { vmid: 300, name: 'ct-lxc', node: 'pve2', type: 'lxc', status: 'running', cpuPct: 1, memBytes: 1e9, maxmemBytes: 2e9, pressure: null, diskBytes: null, maxdiskBytes: null, cpuAllocCores: 1, os: 'LXC', uptimeSec: 100, netInBps: null, netOutBps: null, diskReadBps: null, diskWriteBps: null, ipAddresses: [], agentActive: null },
];

function makeCtx(auditAppend: ReturnType<typeof vi.fn>, source: DataSource): AppContext {
  return {
    config: { mock: true } as AppContext['config'],
    endpoints: [{ id: 'e1', name: 'E1', url: 'https://pve:8006', source, sites: [] }],
    logger,
    influx: { enabled: false } as AppContext['influx'],
    auth: {
      store: {} as AppContext['auth']['store'],
      sessions: {} as AppContext['auth']['sessions'],
      provider: {} as AppContext['auth']['provider'],
      audit: { append: auditAppend } as unknown as AppContext['auth']['audit'],
    },
    hub: {} as AppContext['hub'],
    nsca: { listRules: () => [{ metric: 'cpu_pct', threshold: 90, active: true }, { metric: 'ram_pct', threshold: 85, active: true }] },
  } as unknown as AppContext;
}

function mockPoller(replicatedVmids: number[] = []): Poller {
  return {
    getMulti: () => ({ endpoints: [{ id: 'e1', name: 'E1', snapshot: { vms: VMS, nodes: [] } }] }),
    getEndpointReplications: async () => replicatedVmids.map((vmid) => ({ vmid, node: 'pve1', name: `vm${vmid}`, lastResult: 'ok', lastEndAgeHours: 1 })),
  } as unknown as Poller;
}

function makeStore(): { store: WhatIfCriticalityStore; dir: string } {
  const dir = mkdtempSync(path.join(tmpdir(), 'whatif-routes-'));
  return { store: new WhatIfCriticalityStore(path.join(dir, 'whatif-criticality.json'), logger), dir };
}

async function buildApp(role: 'admin' | 'user' | undefined, opts: { source?: DataSource; replicated?: number[] } = {}) {
  const auditAppend = vi.fn();
  const app = Fastify();
  app.addHook('preHandler', (req, _reply, done) => {
    if (role) (req as { authUser?: unknown }).authUser = { id: 'u1', username: role, role, groupIds: [] };
    done();
  });
  const { store, dir } = makeStore();
  registerWhatIf(app, makeCtx(auditAppend, opts.source ?? mockSource()), mockPoller(opts.replicated ?? []), store);
  await app.ready();
  return { app, auditAppend, store, dir };
}

describe('GET /api/whatif', () => {
  it('panne datastore local-lvm → VM 101 down (tag critical ×3), score 3', async () => {
    const { app, dir } = await buildApp('user');
    const res = await app.inject({ method: 'GET', url: '/api/whatif?endpoint=e1&scenario=storage_failure&element=local-lvm' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { outcomes: Array<{ vmid: number; kind: string; assertion: string; criticality: number; criticalitySource: string }>; spofScore: number; thresholds: { cpuPct: number | null } };
    expect(body.outcomes).toHaveLength(1);
    expect(body.outcomes[0]).toMatchObject({ vmid: 101, kind: 'down', assertion: 'assumed', criticality: 3, criticalitySource: 'tag' });
    // W1 (plan 29) : down = 1,0 × criticité 3 (tag critical) = 3
    expect(body.spofScore).toBe(3);
    expect(body.thresholds.cpuPct).toBe(90);
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });

  it('règle HA lue depuis PVE (vm:105) → restarted sur datastore non partagé', async () => {
    const { app, dir } = await buildApp('user');
    // La VM 105 a ses disques sur shared-nfs (partagé) → pour tester HA+local,
    // on simule un datastore partagé=false portant ses disques :
    const source = mockSource({
      getStorage: async () => [{ storage: 'local-lvm', type: 'lvmthin', content: ['images'], used: null, total: null, shared: false }],
      getVmConfig: async (_n: string, _vmid: number) => ({
        cpuAlloc: 2, os: 'Linux', pool: null,
        nets: [{ iface: 'net0', bridge: 'vmbr0', ip: null, mac: null, tag: null }],
        disks: [{ storage: 'local-lvm', sizeBytes: 16e9 }],
      }),
    });
    const app2 = await buildApp('user', { source });
    const res = await app2.app.inject({ method: 'GET', url: '/api/whatif?endpoint=e1&element=local-lvm' });
    const body = res.json() as { outcomes: Array<{ vmid: number; kind: string; reason: string; assertion: string }> };
    const o105 = body.outcomes.find((o) => o.vmid === 105);
    expect(o105).toMatchObject({ kind: 'restarted', reason: 'ha-restart', assertion: 'known' });
    rmSync(dir, { recursive: true, force: true });
    await app.close();
    await app2.app.close();
  });

  it('réplication fraîche → moved (calculated) même sans HA', async () => {
    const { app, dir } = await buildApp('user', { replicated: [101] });
    const res = await app.inject({ method: 'GET', url: '/api/whatif?endpoint=e1&element=local-lvm' });
    const body = res.json() as { outcomes: Array<{ vmid: number; kind: string; reason: string; assertion: string }> };
    expect(body.outcomes[0]).toMatchObject({ vmid: 101, kind: 'moved', reason: 'ha-replicated', assertion: 'calculated' });
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });

  it('scénario réseau vmbr0 → 101 down (carte unique), 105 degraded (2ᵉ carte)', async () => {
    const { app, dir } = await buildApp('user');
    const res = await app.inject({ method: 'GET', url: '/api/whatif?endpoint=e1&scenario=network_failure&element=vmbr0' });
    const body = res.json() as { outcomes: Array<{ vmid: number; kind: string; reason: string }> };
    const byVmid = new Map(body.outcomes.map((o) => [o.vmid, o]));
    expect(byVmid.get(101)).toMatchObject({ kind: 'down', reason: 'net-down' });
    expect(byVmid.get(105)).toMatchObject({ kind: 'degraded', reason: 'net-degraded' });
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });

  it('endpoint inconnu → 404 ; sans element → 400', async () => {
    const { app, dir } = await buildApp('user');
    expect((await app.inject({ method: 'GET', url: '/api/whatif?endpoint=nope&element=x' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/api/whatif?endpoint=e1' })).statusCode).toBe(400);
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });
});

describe('GET /api/whatif/spof + /elements', () => {
  it('classement par élément (storage) : shared-nfs (2 VMs) devant local-lvm', async () => {
    const { app, dir } = await buildApp('user');
    const res = await app.inject({ method: 'GET', url: '/api/whatif/spof?endpoint=e1' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { results: Array<{ element: { id: string }; spofScore: number; outcomes: unknown[] }> };
    // W1 : local-lvm : 101 down ×1,0 (tag critical ×3) = 3 ; shared-nfs : 105+300 HA+partagé → moved ×0,05 chacun = 0,1
    expect(body.results[0].element.id).toBe('local-lvm');
    expect(body.results[0].spofScore).toBe(3);
    expect(body.results[1].element.id).toBe('shared-nfs');
    expect(body.results[1].spofScore).toBe(0.1);
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });

  it('scénario réseau → candidates = bridges uniquement', async () => {
    const { app, dir } = await buildApp('user');
    const res = await app.inject({ method: 'GET', url: '/api/whatif/spof?endpoint=e1&scenario=network_failure' });
    const body = res.json() as { results: Array<{ element: { kind: string; id: string } }> };
    expect(body.results.map((r) => r.element.id).sort()).toEqual(['vmbr0', 'vmbr1']);
    expect(body.results.every((r) => r.element.kind === 'bridge')).toBe(true);
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });

  it('/elements liste datastores + bridges + compteurs', async () => {
    const { app, dir } = await buildApp('user');
    const res = await app.inject({ method: 'GET', url: '/api/whatif/elements?endpoint=e1' });
    const body = res.json() as { elements: Array<{ kind: string; id: string }>; vmCount: number; haCount: number };
    expect(body.vmCount).toBe(3);
    expect(body.haCount).toBe(2);
    // W2 (plan 29) : les datastores de type PBS ne sont plus candidats.
    expect(body.elements.map((e) => e.id).sort()).toEqual(['local-lvm', 'shared-nfs']);
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });
});

describe('buildWhatIfTopology', () => {
  it('cache 5 min par endpoint (2ᵉ appel sans re-fetch)', async () => {
    const getStorage = vi.fn(mockSource().getStorage.bind(mockSource()));
    const source = mockSource({ getStorage });
    const args = { endpointId: 'e-cache', source, collected: mockPoller(), vms: VMS as never };
    await buildWhatIfTopology(args);
    await buildWhatIfTopology(args);
    expect(getStorage).toHaveBeenCalledTimes(1);
  });

  it('getStorage en échec → [] sans bloquer (posture robuste)', async () => {
    const source = mockSource({ getStorage: async () => { throw new Error('boom'); } });
    const topo = await buildWhatIfTopology({ endpointId: 'e-err', source, collected: mockPoller(), vms: VMS as never });
    expect(topo.storages).toEqual([]);
    expect(topo.vms).toHaveLength(3);
  });
});

describe('/api/admin/whatif-criticality', () => {
  it('GET admin → shape + défauts ; user → 403', async () => {
    const { app, dir } = await buildApp('admin');
    const res = await app.inject({ method: 'GET', url: '/api/admin/whatif-criticality' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { file: unknown; defaults: { tagWeights: Record<string, number> } };
    expect(body.defaults.tagWeights).toEqual({ critical: 3, important: 2 });
    rmSync(dir, { recursive: true, force: true });
    await app.close();
    const { app: app2, dir: dir2 } = await buildApp('user');
    expect((await app2.inject({ method: 'GET', url: '/api/admin/whatif-criticality' })).statusCode).toBe(403);
    rmSync(dir2, { recursive: true, force: true });
    await app2.close();
  });

  it('PUT admin → écriture + audit HMAC whatif.criticality ; validation vmid/poids', async () => {
    const { app, auditAppend, store, dir } = await buildApp('admin');
    const res = await app.inject({ method: 'PUT', url: '/api/admin/whatif-criticality', payload: { tagWeights: { critical: 5 }, vms: { '105': 4 } } });
    expect(res.statusCode).toBe(200);
    expect(auditAppend).toHaveBeenCalledWith({ id: 'u1', username: 'admin' }, 'whatif.criticality', 'whatif-criticality.json');
    expect(store.getConfig()).toMatchObject({ tagWeights: { critical: 5, important: 2 }, vms: { '105': 4 } });
    // vmid invalide
    expect((await app.inject({ method: 'PUT', url: '/api/admin/whatif-criticality', payload: { vms: { 'abc': 1 } } })).statusCode).toBe(400);
    // poids hors bornes
    expect((await app.inject({ method: 'PUT', url: '/api/admin/whatif-criticality', payload: { tagWeights: { critical: -1 } } })).statusCode).toBe(400);
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });

  it('W1 (plan 29) : PUT admin outcomeWeights — écriture + fusion défauts ; kinds/poids invalides → 400', async () => {
    const { app, store, dir } = await buildApp('admin');
    const res = await app.inject({
      method: 'PUT',
      url: '/api/admin/whatif-criticality',
      payload: { outcomeWeights: { down: 2, moved: 0.1 } },
    });
    expect(res.statusCode).toBe(200);
    // fusion PARTIELLE : down/moved écrasés, les autres kinds gardent leurs défauts.
    expect(store.getConfig().outcomeWeights).toMatchObject({ down: 2, moved: 0.1, degraded: 0.4, restarted: 0.3, unknown: 0.8 });
    // kind inconnu
    expect((await app.inject({ method: 'PUT', url: '/api/admin/whatif-criticality', payload: { outcomeWeights: { 'manual-recovery': 1 } } })).statusCode).toBe(400);
    // poids hors bornes
    expect((await app.inject({ method: 'PUT', url: '/api/admin/whatif-criticality', payload: { outcomeWeights: { down: -1 } } })).statusCode).toBe(400);
    // shape invalide
    expect((await app.inject({ method: 'PUT', url: '/api/admin/whatif-criticality', payload: { outcomeWeights: [1] } })).statusCode).toBe(400);
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });

  it('PUT user → 403 sans écriture', async () => {
    const { app, auditAppend, store, dir } = await buildApp('user');
    const res = await app.inject({ method: 'PUT', url: '/api/admin/whatif-criticality', payload: { vms: { '105': 4 } } });
    expect(res.statusCode).toBe(403);
    expect(auditAppend).not.toHaveBeenCalled();
    expect(store.getFile()).toEqual({});
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });
});