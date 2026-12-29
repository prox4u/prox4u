import { describe, expect, it, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AppContext, EndpointBackups, Poller } from '../../core/poller.js';
import type { DataSource } from '../../core/data-source.js';
import type { BackupGuestState, PbsServerData } from '@prox4u/shared';
import { WhatIfCriticalityStore } from '../../core/whatif-criticality.js';
import { activeThresholds, buildWhatIfTopology, parseHaGroups, parseHaResources, parseHaSids, resetWhatIfTopologyCache } from './collect.js';
import { WhatIfHypothesisStore } from './hypotheses.js';
import { WhatIfHistoryStore } from './history.js';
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

describe('parseHaResources / parseHaGroups (W5, plan 29)', () => {
  it('parseHaResources : sid + state + group (parsing LARGE)', () => {
    expect(parseHaResources([
      { sid: 'vm:105', state: 'started', group: 'g1' },
      { sid: 'ct:300' },
      { state: 'x' }, // sans sid → ignoré
      null,
      3,
    ])).toEqual([
      { sid: 'vm:105', state: 'started', group: 'g1' },
      { sid: 'ct:300' },
    ]);
    expect(parseHaResources(null)).toEqual([]);
    expect(parseHaResources('x')).toEqual([]);
  });
  it('parseHaGroups : nodes « all »/absent → null (pas de restriction) ; csv → liste', () => {
    const m = parseHaGroups([
      { group: 'g1', nodes: 'all' },
      { group_id: 'g2', nodes: 'pve1,pve2' },
      { id: 'g3' },
      { nodes: 'pve1' }, // sans identifiant → ignoré
    ]);
    expect(m.get('g1')).toBeNull();
    expect(m.get('g2')).toEqual(['pve1', 'pve2']);
    expect(m.get('g3')).toBeNull();
    expect(m.size).toBe(3);
    expect(parseHaGroups(null).size).toBe(0);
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
    // WIF-E3 (plan 45) — réseau physique minimal : 1 nœud, bond LACP 2 esclaves,
    // pont vmbr0 portant le bond (→ switch interne : aucun switch inféré).
    getNetwork: async () => [
      {
        node: 'pve1',
        online: true,
        ip: null,
        nics: [
          { name: 'eno1', ip: null, subnet: null, comment: null },
          { name: 'eno2', ip: null, subnet: null, comment: null },
        ],
        bonds: [{ name: 'bond0', slaves: ['eno1', 'eno2'] }],
        bridges: [{ name: 'vmbr0', ip: null, subnet: '192.168.1.0/24', gateway: null, ports: ['bond0'], comment: null }],
      },
    ],
    getResources: async () => VMS.map((v) => ({ ...v, template: v.vmid === 300 ? 1 : 0 })),
    getVmAgentNets: async () => [],
    getLxcInterfaces: async () => [],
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

function makeCtx(auditAppend: ReturnType<typeof vi.fn>, source: DataSource, sites: AppContext['endpoints'][number]['sites'] = []): AppContext {
  return {
    config: { mock: true } as AppContext['config'],
    endpoints: [{ id: 'e1', name: 'E1', url: 'https://pve:8006', source, sites }],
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

function mockPoller(replicatedVmids: number[] = [], backups: EndpointBackups | null = null, nodes: unknown[] = [], pbs: PbsServerData[] = []): Poller {
  return {
    // WIF-E1 (plan 45) — `nodes` : capacités du snapshot pour le verdict PRA
    // de la panne de nœud (NodeHealth casté — le harnais n'en construit que
    // les champs lus par topologyFor).
    getMulti: () => ({ endpoints: [{ id: 'e1', name: 'E1', snapshot: { vms: VMS, nodes: nodes as never } }] }),
    getEndpointReplications: async () => replicatedVmids.map((vmid) => ({ vmid, node: 'pve1', name: `vm${vmid}`, lastResult: 'ok', lastEndAgeHours: 1 })),
    // WIF-C (plan 45) — état de backup pour /api/whatif/resilience (null = indisponible).
    getEndpointBackups: async () => backups,
    // WIF-D (plan 46) — serveurs PBS pour le scénario backup_failure.
    getPbsServers: async () => pbs,
  } as unknown as Poller;
}

function makeStore(): { store: WhatIfCriticalityStore; dir: string } {
  const dir = mkdtempSync(path.join(tmpdir(), 'whatif-routes-'));
  return { store: new WhatIfCriticalityStore(path.join(dir, 'whatif-criticality.json'), logger), dir };
}

async function buildApp(
  role: 'admin' | 'user' | undefined,
  opts: { source?: DataSource; replicated?: number[]; sites?: AppContext['endpoints'][number]['sites']; backups?: EndpointBackups | null; nodes?: unknown[]; pbs?: PbsServerData[] } = {},
) {
  const auditAppend = vi.fn();
  const app = Fastify();
  app.addHook('preHandler', (req, _reply, done) => {
    if (role) (req as { authUser?: unknown }).authUser = { id: 'u1', username: role, role, groupIds: [] };
    done();
  });
  const { store, dir } = makeStore();
  // 61 WIF-F1 (plan 61) — store hypothèses (même dossier de test).
  const hypotheses = new WhatIfHypothesisStore(path.join(dir, 'whatif-hypotheses.json'));
  hypotheses.init();
  // 61 WIF-F2 (plan 61) — store historique (lecture seule dans ces tests).
  const history = new WhatIfHistoryStore(path.join(dir, 'whatif-history'));
  registerWhatIf(app, makeCtx(auditAppend, opts.source ?? mockSource(), opts.sites ?? []), mockPoller(opts.replicated ?? [], opts.backups ?? null, opts.nodes ?? [], opts.pbs ?? []), store, hypotheses, history);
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

  it('règle HA lue depuis PVE (vm:105) + stockage non partagé → down ha-no-storage (W5.2)', async () => {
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
    // W5.2 (plan 29) : la HA relancera la VM mais ses disques (stockage local
    // en panne, sans réplication) sont perdus → down (plus « restarted »).
    expect(o105).toMatchObject({ kind: 'down', reason: 'ha-no-storage', assertion: 'known' });
    rmSync(dir, { recursive: true, force: true });
    await app.close();
    await app2.app.close();
  });

  it('réplication fraîche SANS règle HA → manual-recovery (W4 plan 63 lot 2)', async () => {
    const { app, dir } = await buildApp('user', { replicated: [101] });
    const res = await app.inject({ method: 'GET', url: '/api/whatif?endpoint=e1&element=local-lvm' });
    const body = res.json() as { outcomes: Array<{ vmid: number; kind: string; reason: string; assertion: string }> };
    expect(body.outcomes[0]).toMatchObject({ vmid: 101, kind: 'manual-recovery', reason: 'replicated-no-ha', assertion: 'calculated' });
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

  it('W3.3 (plan 29) : élément COMPOSÉ bridge:vmbr0@pve2 → seule la VM du nœud', async () => {
    const { app, dir } = await buildApp('user');
    const res = await app.inject({ method: 'GET', url: '/api/whatif?endpoint=e1&scenario=network_failure&element=bridge:vmbr0@pve2' });
    const body = res.json() as { outcomes: Array<{ vmid: number; kind: string; reason: string }> };
    // VM 300 (pve2) : vmbr0 touché, vmbr1 = autre connectivité → degraded.
    // 101/105 (pve1) : hors périmètre (nœud de l'élément).
    expect(body.outcomes).toHaveLength(1);
    expect(body.outcomes[0]).toMatchObject({ vmid: 300, kind: 'degraded', reason: 'net-degraded' });
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });

  it('W6 (plan 29) : config illisible → VM unknown (config-unreadable) + compteur /elements', async () => {
    const { app, dir } = await buildApp('user', {
      source: mockSource({
        getVmConfig: async (_n: string, vmid: number) => {
          if (vmid === 101) throw new Error('config illisible');
          return {
            cpuAlloc: 2, os: 'Linux', pool: null,
            nets: [{ iface: 'net0', bridge: 'vmbr0', ip: null, mac: null, tag: null }],
            disks: [{ storage: 'shared-nfs', sizeBytes: 16e9 }],
            tags: undefined,
            autostart: false,
          };
        },
      }),
    });
    // Élément legacy local-lvm (sans nœud) : 101 (mapping inconnu) → unknown ;
    // 105/300 (disques sur shared-nfs) → non affectés.
    const res = await app.inject({ method: 'GET', url: '/api/whatif?endpoint=e1&element=local-lvm' });
    const body = res.json() as { outcomes: Array<{ vmid: number; kind: string; reason: string; assertion: string }> };
    expect(body.outcomes).toHaveLength(1);
    expect(body.outcomes[0]).toMatchObject({ vmid: 101, kind: 'unknown', reason: 'config-unreadable', assertion: 'assumed' });
    const els = await app.inject({ method: 'GET', url: '/api/whatif/elements?endpoint=e1' });
    expect((els.json() as { mappingUnknownCount: number }).mappingUnknownCount).toBe(1);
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

  it('W8.1 (plan 10) : surcharge endpoint/vmid > tag ; collectedAt tracé', async () => {
    const { app, store, dir } = await buildApp('user');
    store.save({ vms: { 'e1/101': 5 } });
    const res = await app.inject({ method: 'GET', url: '/api/whatif?endpoint=e1&scenario=storage_failure&element=local-lvm' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { outcomes: Array<{ vmid: number; criticality: number; criticalitySource: string }>; collectedAt: number };
    const o101 = body.outcomes.find((o) => o.vmid === 101);
    // Surcharge exacte e1/101 = 5 — gagne sur le tag « critical » ×3 (défaut).
    expect(o101).toMatchObject({ criticality: 5, criticalitySource: 'override' });
    // W8.4 (plan 10) — instant de la collecte (stable en cache).
    expect(body.collectedAt).toBeTypeOf('number');
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });
});

describe('GET /api/whatif/spof + /elements', () => {
  it('classement par élément (storage) : local-lvm@pve1 devant shared-nfs', async () => {
    const { app, dir } = await buildApp('user');
    const res = await app.inject({ method: 'GET', url: '/api/whatif/spof?endpoint=e1' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { results: Array<{ element: { id: string; node?: string }; spofScore: number; outcomes: unknown[] }> };
    // W1 : local-lvm (élément PAR NŒUD pve1 — W3) : 101 down ×1,0 (tag critical ×3) = 3 ;
    // W5.3 : shared-nfs (élément partagé + HA 105/300) → down ha-shared-down ×1,0 chacun = 2
    expect(body.results[0].element.id).toBe('local-lvm');
    expect(body.results[0].element.node).toBe('pve1');
    expect(body.results[0].spofScore).toBe(3);
    expect(body.results[1].element.id).toBe('shared-nfs');
    expect(body.results[1].element.node).toBeUndefined();
    expect(body.results[1].spofScore).toBe(2);
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });

  it('scénario réseau → candidates = bridges PAR NŒUD (W3)', async () => {
    const { app, dir } = await buildApp('user');
    const res = await app.inject({ method: 'GET', url: '/api/whatif/spof?endpoint=e1&scenario=network_failure' });
    const body = res.json() as { results: Array<{ element: { kind: string; id: string; node?: string } }> };
    // 101+105 sur pve1 (vmbr0 ; 105 a aussi vmbr1), 300 sur pve2 (vmbr0+vmbr1) → 4 éléments.
    expect(body.results.map((r) => `${r.element.id}@${r.element.node}`).sort()).toEqual([
      'vmbr0@pve1', 'vmbr0@pve2', 'vmbr1@pve1', 'vmbr1@pve2',
    ]);
    expect(body.results.every((r) => r.element.kind === 'bridge')).toBe(true);
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });

  it('/elements liste datastores (par nœud si local) + bridges + compteurs', async () => {
    const { app, dir } = await buildApp('user');
    const res = await app.inject({ method: 'GET', url: '/api/whatif/elements?endpoint=e1' });
    const body = res.json() as { elements: Array<{ kind: string; id: string; node?: string }>; vmCount: number; haCount: number; mappingUnknownCount: number };
    expect(body.vmCount).toBe(3);
    expect(body.haCount).toBe(2);
    // W2 (plan 29) : les datastores de type PBS ne sont plus candidats.
    // W3 : local-lvm (non partagé, sans `nodes` PVE) → élément par nœud déduit des VMs (pve1) ;
    // shared-nfs (partagé) → élément unique.
    expect(body.elements).toEqual([
      { kind: 'storage', id: 'local-lvm', node: 'pve1' },
      { kind: 'storage', id: 'shared-nfs' },
    ]);
    expect(body.mappingUnknownCount).toBe(0);
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });

  it('W8.3 (plan 10) : ?endpoint=all — fusion + endpointId tamponné (résultat ET outcomes)', async () => {
    const { app, dir } = await buildApp('user');
    const res = await app.inject({ method: 'GET', url: '/api/whatif/spof?endpoint=all&scenario=storage_failure' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      endpointId: string;
      thresholds: null;
      collectedAt: number;
      results: Array<{ endpointId?: string; outcomes: Array<{ endpointId?: string }> }>;
    };
    expect(body.endpointId).toBe('all');
    // Seuils par endpoint ≠ un seul seuil → pas de fusion sémantique.
    expect(body.thresholds).toBeNull();
    expect(body.collectedAt).toBeTypeOf('number');
    expect(body.results.length).toBeGreaterThan(0);
    for (const r of body.results) {
      expect(r.endpointId).toBe('e1');
      for (const o of r.outcomes) expect(o.endpointId).toBe('e1');
    }
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });

  it('W9.5 (plan 10) : classement réseau prend en compte la VLAN taguée', async () => {
    const { app, dir } = await buildApp('user');
    const noVlan = await app.inject({ method: 'GET', url: '/api/whatif/spof?endpoint=e1&scenario=network_failure' });
    const withVlan = await app.inject({ method: 'GET', url: '/api/whatif/spof?endpoint=e1&scenario=network_failure&vlan=10' });
    const a = noVlan.json() as { results: Array<{ element: { id: string }; affectedCount: number }> };
    const b = withVlan.json() as { results: Array<{ element: { id: string }; affectedCount: number }> };
    // Sans VLAN : vmbr0 touche 101 (carte unique → down). Avec VLAN 10 : aucune
    // carte taguée 10 dans le mock → 0 impact (la VLAN restreint le périmètre).
    const br0 = a.results.find((r) => r.element.id === 'vmbr0');
    const br0v = b.results.find((r) => r.element.id === 'vmbr0');
    expect(br0?.affectedCount).toBeGreaterThan(0);
    expect(br0v?.affectedCount).toBe(0);
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });
});

// --- WIF-D (plan 46) — panne PBS = perte de protection -------------------------

/** Serveur PBS factice : 1 datastore `ds1` avec 2 guests (101, 105 — 5 h). */
function mockPbs(): PbsServerData[] {
  const nowSec = Math.floor(Date.now() / 1000);
  return [
    {
      id: 'srv1',
      name: 'Serveur Un',
      url: 'https://pbs:8007',
      fetchedAtSec: nowSec,
      datastores: [
        {
          name: 'ds1',
          path: null,
          comment: null,
          gcSchedule: null,
          maintenanceMode: null,
          totalBytes: 1e9,
          usedBytes: 5e8,
          availBytes: 5e8,
          guests: [
            { backupType: 'vm', backupId: '101', lastBackupAtSec: nowSec - 5 * 3600, backupCount: 3, lastBackupSizeBytes: 2e9, comment: null },
            { backupType: 'vm', backupId: '105', lastBackupAtSec: nowSec - 5 * 3600, backupCount: 2, lastBackupSizeBytes: 1e9, comment: null },
          ],
          snapshots: [],
          error: null,
        },
      ],
      jobs: [],
      tasks: [],
      forecasts: [],
      error: null,
    },
  ];
}

describe('GET /api/whatif — backup_failure (WIF-D, plan 46)', () => {
  function states5h(): BackupGuestState[] {
    const nowSec = Math.floor(Date.now() / 1000);
    const g = (vmid: number, over: Partial<BackupGuestState> = {}): BackupGuestState => ({
      vmid,
      name: `vm${vmid}`,
      node: 'pve1',
      type: 'qemu',
      isTemplate: false,
      lastBackupAtSec: nowSec - 5 * 3600,
      lastBackupSize: null,
      lastBackupVolid: `pve-pbs:backup/vm/${vmid}/last`,
      lastAttempt: null,
      jobIds: [],
      pbsRuns30d: null,
      ...over,
    });
    return [g(101), g(105), g(300, { isTemplate: true, name: 'ct-lxc', type: 'lxc', lastBackupAtSec: nowSec - 3600 })];
  }

  it('panne datastore PBS : outcomes protection-lost + verdict (sans réplication → no-source)', async () => {
    const { app, dir } = await buildApp('user', {
      pbs: mockPbs(),
      backups: { jobs: [], states: states5h(), storagesScanned: [], fetchedAt: Date.now() },
    });
    const res = await app.inject({ method: 'GET', url: '/api/whatif?endpoint=e1&scenario=backup_failure&element=backup%3Asrv1%2Fds1' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      outcomes: Array<{ vmid: number; kind: string; reason: string; backup: { rpoAfterHours: number | null; rtoAfter: string } }>;
      protection: { affectedCount: number; noSourceCount: number } | null;
    };
    expect(body.outcomes.map((o) => o.vmid).sort()).toEqual([101, 105]);
    // 101 : sans HA ni réplication → RTO `none` ; 105 : règle HA du mock (vm:105)
    // mais sans réplication → RTO `restart` (RPO ∞ dans les deux cas).
    const o101 = body.outcomes.find((o) => o.vmid === 101);
    const o105 = body.outcomes.find((o) => o.vmid === 105);
    expect(o101!.kind).toBe('protection-lost');
    expect(o101!.reason).toBe('backup-lost-no-source');
    expect(o101!.backup).toEqual({ rpoAfterHours: null, rtoAfter: 'none' });
    expect(o105!.kind).toBe('protection-lost');
    expect(o105!.reason).toBe('backup-lost-no-source');
    expect(o105!.backup).toEqual({ rpoAfterHours: null, rtoAfter: 'restart' });
    expect(body.protection).toMatchObject({ affectedCount: 2, noSourceCount: 2 });
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });

  it('réplication fraîche sur une VM → reason replication pour elle seule', async () => {
    const { app, dir } = await buildApp('user', {
      replicated: [105],
      pbs: mockPbs(),
      backups: { jobs: [], states: states5h(), storagesScanned: [], fetchedAt: Date.now() },
    });
    const res = await app.inject({ method: 'GET', url: '/api/whatif?endpoint=e1&scenario=backup_failure&element=backup%3Asrv1%2Fds1' });
    const body = res.json() as { outcomes: Array<{ vmid: number; reason: string }> };
    expect(body.outcomes.find((o) => o.vmid === 105)?.reason).toBe('backup-lost-replication');
    expect(body.outcomes.find((o) => o.vmid === 101)?.reason).toBe('backup-lost-no-source');
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });

  it('élément invalide → 400', async () => {
    const { app, dir } = await buildApp('user');
    const res = await app.inject({ method: 'GET', url: '/api/whatif?endpoint=e1&scenario=backup_failure&element=xyz' });
    expect(res.statusCode).toBe(400);
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });

  it('éléments candidates groupés par serveur (label + group)', async () => {
    const { app, dir } = await buildApp('user', { pbs: mockPbs() });
    const res = await app.inject({ method: 'GET', url: '/api/whatif/elements?endpoint=e1&scenario=backup_failure' });
    expect(res.statusCode).toBe(200);
    const els = (res.json() as { elements: Array<{ kind: string; id: string; server?: string; label?: string; group?: string }> }).elements;
    expect(els).toEqual([{ kind: 'backup', id: 'ds1', server: 'srv1', label: 'Serveur Un · ds1', group: 'Serveur Un' }]);
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });

  it('classement SPOF panne PBS : score protection-lost > 0', async () => {
    const { app, dir } = await buildApp('user', {
      pbs: mockPbs(),
      backups: { jobs: [], states: states5h(), storagesScanned: [], fetchedAt: Date.now() },
    });
    const res = await app.inject({ method: 'GET', url: '/api/whatif/spof?endpoint=e1&scenario=backup_failure' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { results: Array<{ element: { id: string }; spofScore: number }> };
    const ds = body.results.find((r) => r.element.id === 'ds1');
    expect(ds).toBeDefined();
    expect(ds!.spofScore).toBeGreaterThan(0);
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });
});

describe('GET /api/whatif — physical_network (WIF-E3, plan 45)', () => {
  it('bond coupé : vm101 down (carte unique), vm105 dégradée (autre carte)', async () => {
    const { app, dir } = await buildApp('user');
    const res = await app.inject({ method: 'GET', url: '/api/whatif?endpoint=e1&scenario=physical_network&element=bond:pve1:bond0' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { outcomes: Array<{ vmid: number; kind: string; reason: string }>; element: { kind: string; id: string } };
    expect(body.element).toMatchObject({ kind: 'network', id: 'bond:pve1:bond0' });
    const o101 = body.outcomes.find((o) => o.vmid === 101);
    const o105 = body.outcomes.find((o) => o.vmid === 105);
    expect(o101).toMatchObject({ kind: 'down', reason: 'net-down' });
    expect(o105).toMatchObject({ kind: 'degraded', reason: 'net-degraded' });
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });

  it('élément inconnu → 400 ; éléments candidates groupés (iswitch/bond/nic)', async () => {
    const { app, dir } = await buildApp('user');
    const bad = await app.inject({ method: 'GET', url: '/api/whatif?endpoint=e1&scenario=physical_network&element=xyz' });
    expect(bad.statusCode).toBe(400);
    const el = await app.inject({ method: 'GET', url: '/api/whatif/elements?endpoint=e1&scenario=physical_network' });
    expect(el.statusCode).toBe(200);
    const els = (el.json() as { elements: Array<{ kind: string; id: string; group?: string; label?: string }> }).elements;
    // vmbr0 porte un switch inféré (groupe « sw ») ; pas de switch interne ici ;
    // bond + 2 NICs.
    expect(els.map((e) => e.id)).toContain('bond:pve1:bond0');
    expect(els.map((e) => e.id)).toContain('nic:pve1:eno1');
    expect(els.map((e) => e.id)).toContain('nic:pve1:eno2');
    const sw = els.find((e) => e.group === 'sw');
    expect(sw).toBeDefined();
    expect(sw!.id.startsWith('sw:')).toBe(true);
    expect(els.map((e) => e.id)).not.toContain('br:pve1:vmbr0'); // pont porteur d'un switch
    expect(els.every((e) => e.kind === 'network' && e.label != null)).toBe(true);
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });

  it('classement SPOF réseau physique : scores par élément', async () => {
    const { app, dir } = await buildApp('user');
    const res = await app.inject({ method: 'GET', url: '/api/whatif/spof?endpoint=e1&scenario=physical_network' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { results: Array<{ element: { kind: string; id: string }; spofScore: number }> };
    const bond = body.results.find((r) => r.element.id === 'bond:pve1:bond0');
    expect(bond).toBeDefined();
    expect(bond!.spofScore).toBeGreaterThan(0); // vm101 down (running) → score > 0
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });
});

describe('GET /api/whatif — node_failure + verdict PRA (WIF-E1, plan 45)', () => {
  const NODES = [
    { node: 'pve1', cpus: 8, memTotalBytes: 32e9 },
    { node: 'pve2', cpus: 8, memTotalBytes: 32e9 },
  ];

  it('panne de nœud : outcomes par protection + champ absorption (PRA)', async () => {
    const { app, dir } = await buildApp('user', { nodes: NODES });
    const res = await app.inject({ method: 'GET', url: '/api/whatif?endpoint=e1&scenario=node_failure&element=pve1' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      outcomes: Array<{ vmid: number; kind: string; reason: string }>;
      absorption: { verdict: string; absorptionPct: number | null; demand: { cpu: number }; freeElsewhere: { cpu: number } } | null;
    };
    // pve1 en panne → VMs 101 (sans HA → down) + 105 (HA + disque partagé → moved) ;
    // 300 (pve2) non touchée.
    expect(body.outcomes).toHaveLength(2);
    const o101 = body.outcomes.find((o) => o.vmid === 101);
    const o105 = body.outcomes.find((o) => o.vmid === 105);
    expect(o101).toMatchObject({ kind: 'down', reason: 'no-ha-down' });
    expect(o105).toMatchObject({ kind: 'moved', reason: 'ha-shared-moved' });
    // Verdict PRA : demande pve1 = 4 cœurs (2+2) ; libre pve2 = 7 cœurs → 57,1 % ≤ 70.
    expect(body.absorption).not.toBeNull();
    expect(body.absorption!.verdict).toBe('absorbed');
    expect(body.absorption!.absorptionPct).toBeCloseTo(57.1, 1);
    expect(body.absorption!.demand.cpu).toBe(4);
    expect(body.absorption!.freeElsewhere.cpu).toBe(7);
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });

  it('mono-nœud → verdict na ; éléments candidates = un par nœud', async () => {
    const { app, dir } = await buildApp('user', { nodes: [NODES[0]] });
    const res = await app.inject({ method: 'GET', url: '/api/whatif?endpoint=e1&scenario=node_failure&element=pve1' });
    expect((res.json() as { absorption: { verdict: string } }).absorption.verdict).toBe('na');
    const el = await app.inject({ method: 'GET', url: '/api/whatif/elements?endpoint=e1&scenario=node_failure' });
    expect(el.statusCode).toBe(200);
    const els = (el.json() as { elements: Array<{ kind: string; id: string }> }).elements;
    // Mono-nœud → un seul élément candidate.
    expect(els).toEqual([{ kind: 'node', id: 'pve1' }]);
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });
});

describe('GET /api/whatif/resilience (WIF-C, plan 45)', () => {
  const NOW_SEC = Math.floor(Date.now() / 1000);
  const SITES = [{ id: 's1', name: 'Site Labo', nodes: ['pve1'] }];

  function states(): BackupGuestState[] {
    return [
      // 101 : backup il y a 5 h, PAS de HA (le mock n'a que vm:105/ct:300),
      // carte réseau UNIQUE (net0) → restore + drapeaux no-ha/no-replication/single-nic.
      { vmid: 101, name: 'srv-web', node: 'pve1', type: 'qemu', isTemplate: false, lastBackupAtSec: NOW_SEC - 5 * 3600, lastBackupSize: null, lastBackupVolid: null, lastAttempt: null, jobIds: [], pbsRuns30d: null },
      // 105 : JAMAIS backupé, mais HA (vm:105) + réplication fraîche (1 h) →
      // relocate, RPO 1 h (source réplication), drapeau no-backup seul.
      { vmid: 105, name: 'srv-app', node: 'pve1', type: 'qemu', isTemplate: false, lastBackupAtSec: null, lastBackupSize: null, lastBackupVolid: null, lastAttempt: null, jobIds: [], pbsRuns30d: null },
      // 106 : AUCUNE protection (ni backup, ni HA, ni réplication) ET absente de
      // la collecte whatif (interfaces inconnues → PAS de drapeau single-nic).
      { vmid: 106, name: 'vm-orphan', node: 'pve1', type: 'qemu', isTemplate: false, lastBackupAtSec: null, lastBackupSize: null, lastBackupVolid: null, lastAttempt: null, jobIds: [], pbsRuns30d: null },
      // 300 : TEMPLATE → exclu du calcul.
      { vmid: 300, name: 'ct-lxc', node: 'pve2', type: 'lxc', isTemplate: true, lastBackupAtSec: NOW_SEC - 3600, lastBackupSize: null, lastBackupVolid: null, lastAttempt: null, jobIds: [], pbsRuns30d: null },
    ];
  }

  it('400 sans endpoint ; 404 endpoint inconnu', async () => {
    const { app, dir } = await buildApp('user');
    const noEp = await app.inject({ method: 'GET', url: '/api/whatif/resilience' });
    expect(noEp.statusCode).toBe(400);
    const unk = await app.inject({ method: 'GET', url: '/api/whatif/resilience?endpoint=nope' });
    expect(unk.statusCode).toBe(404);
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });

  it('503 si les backups sont indisponibles', async () => {
    const { app, dir } = await buildApp('user', { backups: null });
    const res = await app.inject({ method: 'GET', url: '/api/whatif/resilience?endpoint=e1' });
    expect(res.statusCode).toBe(503);
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });

  it('joint backup + HA + réplication + sites : RPO/RTO/drapeaux par VM, template exclu, agrégat site', async () => {
    const { app, dir } = await buildApp('user', {
      replicated: [105],
      backups: { jobs: [], states: states(), storagesScanned: ['shared-nfs'], fetchedAt: Date.now() },
      sites: SITES,
    });
    const res = await app.inject({ method: 'GET', url: '/api/whatif/resilience?endpoint=e1' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      rows: Array<{ vmid: number; rpoHours: number | null; rpoSource: string; rto: string; flags: string[]; site: string | null }>;
      sites: Array<{ site: string | null; vmCount: number; maxRpoHours: number | null; noRpoCount: number; rtoCounts: Record<string, number>; atRiskCount: number }>;
    };
    // Template 300 exclu → 3 lignes (101, 105, 106).
    expect(body.rows).toHaveLength(3);
    const r101 = body.rows.find((r) => r.vmid === 101);
    expect(r101).toBeDefined();
    expect(r101!.rpoSource).toBe('backup');
    expect(r101!.rpoHours).toBeCloseTo(5, 1);
    expect(r101!.rto).toBe('restore'); // pas de HA (vm:101 absent du mock)
    expect(r101!.flags).toEqual(['no-ha', 'no-replication', 'single-nic']);
    expect(r101!.site).toBe('Site Labo');
    const r105 = body.rows.find((r) => r.vmid === 105);
    expect(r105).toBeDefined();
    expect(r105!.rpoSource).toBe('replication');
    expect(r105!.rpoHours).toBe(1);
    expect(r105!.rto).toBe('relocate'); // HA vm:105 + réplication fraîche
    expect(r105!.flags).toEqual(['no-backup']);
    const r106 = body.rows.find((r) => r.vmid === 106);
    expect(r106).toBeDefined();
    expect(r106!.rpoHours).toBeNull(); // aucune protection → sentinelle ∞
    expect(r106!.rpoSource).toBe('none');
    expect(r106!.rto).toBe('restore');
    // Absente de la collecte whatif → interfaces inconnues → PAS de single-nic.
    expect(r106!.flags).toEqual(['no-backup', 'no-ha', 'no-replication']);
    // Agrégat site : 3 VMs, RPO fini max ≈ 5 h, 1 sans RPO finie, 3 à risque.
    expect(body.sites).toHaveLength(1);
    expect(body.sites[0].site).toBe('Site Labo');
    expect(body.sites[0].vmCount).toBe(3);
    expect(body.sites[0].maxRpoHours).toBeCloseTo(5, 1);
    expect(body.sites[0].noRpoCount).toBe(1);
    expect(body.sites[0].atRiskCount).toBe(3);
    expect(body.sites[0].rtoCounts).toEqual({ relocate: 1, restart: 0, restore: 2, unknown: 0 });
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
    // W8.1 (plan 10) : la clé legacy « 105 » est MIGRÉE en forme joker « */105 » à l'écriture.
    expect(store.getConfig()).toMatchObject({ tagWeights: { critical: 5, important: 2 }, vms: { '*/105': 4 } });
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

  it('W8.1 (plan 10) : PUT admin — clés endpoint/vmid + joker acceptées, legacy migré, clusterTagWeights/poolWeights validés', async () => {
    const { app, store, dir } = await buildApp('admin');
    const ok = await app.inject({
      method: 'PUT',
      url: '/api/admin/whatif-criticality',
      payload: {
        vms: { 'e1/105': 4, '*/106': 3, '107': 2 },
        clusterTagWeights: { e1: { critical: 7 } },
        poolWeights: { prod: 5 },
      },
    });
    expect(ok.statusCode).toBe(200);
    // Legacy « 107 » migré en forme joker « */107 » ; les formes nouvelles inchangées.
    expect(store.getFile().vms).toEqual({ 'e1/105': 4, '*/106': 3, '*/107': 2 });
    expect(store.getFile().clusterTagWeights).toEqual({ e1: { critical: 7 } });
    expect(store.getFile().poolWeights).toEqual({ prod: 5 });
    // Clés / poids invalides → 400 sans écriture.
    expect((await app.inject({ method: 'PUT', url: '/api/admin/whatif-criticality', payload: { vms: { 'e1/abc': 1 } } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: '/api/admin/whatif-criticality', payload: { poolWeights: { prod: -1 } } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: '/api/admin/whatif-criticality', payload: { clusterTagWeights: { e1: { critical: 'x' } } } })).statusCode).toBe(400);
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });
});
// =========================================================================
// 61 WIF-F1 (plan 61) — hypothèses nommées : CRUD + run avant/après.
// =========================================================================
describe('/api/whatif/hypotheses (61 WIF-F1)', () => {
  it('POST crée (authentifié) + GET liste ; nom invalide → 400', async () => {
    const { app, dir } = await buildApp('user');
    const bad = await app.inject({ method: 'POST', url: '/api/whatif/hypotheses', payload: { name: '  ', patch: {} } });
    expect(bad.statusCode).toBe(400);
    const ok = await app.inject({ method: 'POST', url: '/api/whatif/hypotheses', payload: { name: '+HA srv-app', patch: { addHaVmids: [105] } } });
    expect(ok.statusCode).toBe(201);
    const created = ok.json() as { hypothesis: { id: string; author: string; patch: { addHaVmids: number[] } } };
    expect(created.hypothesis.author).toBe('user');
    expect(created.hypothesis.patch.addHaVmids).toEqual([105]);
    const list = await app.inject({ method: 'GET', url: '/api/whatif/hypotheses' });
    expect((list.json() as { hypotheses: unknown[] }).hypotheses).toHaveLength(1);
    // Persistance disque : le fichier existe et relit la même entrée.
    const h2 = new WhatIfHypothesisStore(path.join(dir, 'whatif-hypotheses.json'));
    h2.init();
    expect(h2.all().map((h) => h.name)).toEqual(['+HA srv-app']);
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });

  it('POST sans session → 401 ; DELETE non-admin → 403 (même store), admin → ok', async () => {
    const anon = await buildApp(undefined);
    expect((await anon.app.inject({ method: 'POST', url: '/api/whatif/hypotheses', payload: { name: 'x', patch: {} } })).statusCode).toBe(401);
    await anon.app.close();
    // 403 : création + suppression dans la MÊME app (store par app).
    const u = await buildApp('user');
    const hu = (await u.app.inject({ method: 'POST', url: '/api/whatif/hypotheses', payload: { name: 'h', patch: {} } })).json() as { hypothesis: { id: string } };
    expect((await u.app.inject({ method: 'DELETE', url: `/api/whatif/hypotheses/${hu.hypothesis.id}` })).statusCode).toBe(403);
    await u.app.close();
    // 200 : même schéma côté admin.
    const a = await buildApp('admin');
    const ha = (await a.app.inject({ method: 'POST', url: '/api/whatif/hypotheses', payload: { name: 'h', patch: {} } })).json() as { hypothesis: { id: string } };
    expect((await a.app.inject({ method: 'DELETE', url: `/api/whatif/hypotheses/${ha.hypothesis.id}` })).statusCode).toBe(200);
    expect((await a.app.inject({ method: 'DELETE', url: '/api/whatif/hypotheses/inconnu' })).statusCode).toBe(404);
    rmSync(a.dir, { recursive: true, force: true });
    await a.app.close();
  });

  it('POST .../run : « +réplication sur 101 » → down 101 devient manual-recovery (gain réel, sans toucher PVE)', async () => {
    const { app, dir } = await buildApp('user');
    // 101 a ses disques sur local-lvm (LOCAL) : la HA seule ne suffirait pas
    // (disques perdus — sémantique documentée node_failure) ; la réplication
    // fraîche fait basculer la VM → moved.
    const hid = (await app.inject({ method: 'POST', url: '/api/whatif/hypotheses', payload: { name: '+réplication 101', patch: { addReplicatedVmids: [101] } } })).json() as { hypothesis: { id: string } };
    const res = await app.inject({
      method: 'POST',
      url: `/api/whatif/hypotheses/${hid.hypothesis.id}/run`,
      payload: { endpoint: 'e1', scenario: 'node_failure', element: 'pve1' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      countsBefore: { down: number; moved: number };
      countsAfter: { down: number; moved: number };
      gain: { down: number; moved: number; manualRecovery: number };
    };
    // Sans patch : 101 down (panne nœud, disques locaux). Avec réplication SANS
    // règle HA : manual-recovery (W4 plan 63 lot 2 — promotion manuelle du réplica).
    expect(body.countsBefore.down).toBe(body.countsAfter.down + 1);
    expect(body.gain.down).toBe(-1);
    expect(body.gain.moved).toBe(0);
    expect(body.gain.manualRecovery).toBe(1);
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });

  it('run élément inconnu (forme réseau invalide) → 400 ; hypothèse inconnue → 404', async () => {
    const { app, dir } = await buildApp('user');
    const hid = (await app.inject({ method: 'POST', url: '/api/whatif/hypotheses', payload: { name: 'h', patch: {} } })).json() as { hypothesis: { id: string } };
    expect(
      (await app.inject({ method: 'POST', url: `/api/whatif/hypotheses/${hid.hypothesis.id}/run`, payload: { endpoint: 'e1', scenario: 'physical_network', element: 'bidon' } })).statusCode,
    ).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/whatif/hypotheses/inconnue/run', payload: { endpoint: 'e1', element: 'local-lvm' } })).statusCode).toBe(404);
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });
});

describe('GET /api/whatif/synthesis (61 WIF-F3)', () => {
  it('vue all : une ligne par endpoint (top SPOF + verdict PRA + RTO)', async () => {
    const { app, dir } = await buildApp('user', { nodes: [{ node: 'pve1', cpus: 8, memTotalBytes: 16e9 }, { node: 'pve2', cpus: 8, memTotalBytes: 16e9 }] });
    const res = await app.inject({ method: 'GET', url: '/api/whatif/synthesis?endpoint=all' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { rows: Array<{ endpointId: string; topSpof: unknown[]; verdict: string; rtoMax: string }> };
    expect(body.rows.length).toBe(1);
    expect(body.rows[0]!.endpointId).toBe('e1');
    expect(Array.isArray(body.rows[0]!.topSpof)).toBe(true);
    // backups indisponibles dans ce harnais → rtoMax sentinelle 'unknown'.
    expect(body.rows[0]!.rtoMax).toBe('unknown');
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });

  it('endpoint inconnu → lignes vides (pas de 500 muet)', async () => {
    const { app, dir } = await buildApp('user');
    const res = await app.inject({ method: 'GET', url: '/api/whatif/synthesis?endpoint=inconnu' });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { rows: unknown[] }).rows).toHaveLength(0);
    rmSync(dir, { recursive: true, force: true });
    await app.close();
  });
});
