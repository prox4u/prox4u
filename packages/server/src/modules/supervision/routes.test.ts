import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import type { ParsedVmNet, VmAgentNetIf } from '@prox4u/shared';
import type { EndpointBackups } from '../../core/poller.js';
import { PveLimiter } from '../../core/pve-limiter.js';
import { clusterFilter, computeTopology, enrichVmAgentIps, retentionInputsFor } from './routes.js';

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

const net = (iface: string, mac: string | null, ip: string | null = null): ParsedVmNet => ({
  iface,
  bridge: 'vmbr0',
  ip,
  mac,
  tag: null,
});
const agent = (name: string, mac: string | null, ips: string[]): VmAgentNetIf => ({ name, mac, ips });

describe('clusterFilterStorage', () => {
  it('filtre strictement le cluster et échappe les quotes SQL', () => {
    expect(clusterFilter({} as never, 'ep1')).toBe("cluster = 'ep1'");
    expect(clusterFilter({} as never, "ep'1")).toBe("cluster = 'ep''1'");
    expect(clusterFilter({} as never, 'ep1')).not.toContain('COALESCE');
  });
});

describe('enrichVmAgentIps', () => {
  it('complète nets[].ip avec l’IP primaire (IPv4 d’abord) et renvoie la liste complète', () => {
    const r = enrichVmAgentIps(
      [net('net0', 'BC:24:11:CD:93:70'), net('net1', 'BC:24:11:AA:BA:50')],
      [
        agent('ens18', 'bc:24:11:cd:93:70', ['2a01:cb14::be24:11ff:fecd:9370/64', '192.168.1.190/24']),
        agent('ens19', 'bc:24:11:aa:ba:50', ['192.168.100.190/24']),
      ],
    );
    expect(r.nets[0].ip).toBe('192.168.1.190/24'); // v4 privilégiée sur la v6
    expect(r.nets[1].ip).toBe('192.168.100.190/24');
    expect(r.agentIps?.net0).toEqual(['2a01:cb14::be24:11ff:fecd:9370/64', '192.168.1.190/24']);
    expect(r.agentIps?.net1).toEqual(['192.168.100.190/24']);
  });

  it('ne remplace pas une IP de config (LXC)', () => {
    const r = enrichVmAgentIps(
      [net('eth0', 'BC:24:11:00:00:01', '10.0.0.5/24')],
      [agent('eth0', 'bc:24:11:00:00:01', ['172.17.0.2/16'])],
    );
    expect(r.nets[0].ip).toBe('10.0.0.5/24');
  });

  it('interfaces agent absentes de la config → ignorées, pas d’agentIps si rien ne joint', () => {
    const r = enrichVmAgentIps(
      [net('net0', 'BC:24:11:AA:BB:CC')],
      [agent('docker0', '96:55:c7:00:00:00', ['172.17.0.1/16'])],
    );
    expect(r.agentIps).toBeUndefined();
    expect(r.nets[0].ip).toBeNull();
  });

  it('liste agent vide → nets inchangées (même référence)', () => {
    const nets = [net('net0', 'BC:24:11:AA:BB:CC')];
    const r = enrichVmAgentIps(nets, []);
    expect(r.nets).toBe(nets);
    expect(r.agentIps).toBeUndefined();
  });

  it('interface agent sans IP → pas d’entrée dans agentIps', () => {
    const r = enrichVmAgentIps(
      [net('net0', 'BC:24:11:AA:BB:CC')],
      [agent('nic0', 'bc:24:11:aa:bb:cc', [])],
    );
    expect(r.agentIps).toBeUndefined();
    expect(r.nets[0].ip).toBeNull();
  });
});

describe('computeTopology — erreurs VM et concurrence bornée', () => {
  const resource = (vmid: number, status: 'running' | 'stopped' = 'stopped') => ({
    vmid,
    name: `vm-${vmid}`,
    type: 'qemu' as const,
    status,
    node: 'pve1',
    template: false,
    netin: 0,
    netout: 0,
  });

  it('marque une config illisible sans faire échouer les autres VM', async () => {
    const source = {
      getNetwork: async () => [],
      getResources: async () => [resource(100), resource(101)],
      getVmConfig: async (_node: string, vmid: number) => (vmid === 100 ? null : { nets: [net('net0', 'BC:24:11:00:00:01')] }),
      getVmAgentNets: async () => [],
      getLxcInterfaces: async () => [],
    };
    const topo = await computeTopology({ id: 'ep-test', source } as never, new PveLimiter(2));
    expect(topo.vms.find((v) => v.vmid === 100)?.configError).toBe('configuration VM indisponible');
    expect(topo.vms.find((v) => v.vmid === 101)?.configError).toBeUndefined();
    expect(topo.vms.find((v) => v.vmid === 101)?.nets).toHaveLength(1);
  });

  it('conserve la config et marque les IPs live indisponibles', async () => {
    const source = {
      getNetwork: async () => [],
      getResources: async () => [resource(100, 'running')],
      getVmConfig: async () => ({ nets: [net('net0', 'BC:24:11:00:00:01')] }),
      getVmAgentNets: async () => {
        throw new Error('agent down');
      },
      getLxcInterfaces: async () => [],
    };
    const topo = await computeTopology({ id: 'ep-test', source } as never, new PveLimiter(1));
    expect(topo.vms[0]?.nets).toHaveLength(1);
    expect(topo.vms[0]?.configError).toContain('agent down');
  });

  it('utilise PveLimiter.map pour borner les lectures de configuration', async () => {
    let active = 0;
    let maxActive = 0;
    let releaseAll = false;
    const waiters: Array<() => void> = [];
    const source = {
      getNetwork: async () => [],
      getResources: async () => [resource(100), resource(101), resource(102), resource(103)],
      getVmConfig: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        if (!releaseAll) await new Promise<void>((resolve) => waiters.push(resolve));
        active -= 1;
        return { nets: [] };
      },
      getVmAgentNets: async () => [],
      getLxcInterfaces: async () => [],
    };
    const pending = computeTopology({ id: 'ep-test', source } as never, new PveLimiter(2));
    await vi.waitFor(() => expect(waiters.length).toBeGreaterThanOrEqual(2));
    releaseAll = true;
    for (const release of waiters.splice(0)) release();
    await pending;
    expect(maxActive).toBe(2);
  });
});

// --- BKP-F (plan 33 vague 3) : entrées de rétention du plateau datastore --------------

function backups(over: Partial<EndpointBackups> = {}): EndpointBackups {
  return { jobs: [], states: [], storagesScanned: [], fetchedAt: 0, ...over };
}

describe('retentionInputsFor (BKP-F)', () => {
  it('backups absents → politique vide (pas de plateau)', () => {
    expect(retentionInputsFor(null, 'local')).toEqual({});
  });

  it('job activé couvrant le datastore → politique parsée + taille marginale moyenne', () => {
    const b = backups({
      jobs: [{ id: 'nightly', enabled: true, storage: 'backup-dir', pruneBackups: 'keep-last=7,keep-daily=14' }],
      states: [
        { vmid: 101, name: 'a', node: 'pve1', type: 'qemu', isTemplate: false, lastBackupAtSec: 1, lastBackupSize: 10e9, lastBackupVolid: 'backup-dir:backup/vzdump-qemu-101-x.vma.zst', lastAttempt: null, jobIds: [], pbsRuns30d: null },
        { vmid: 102, name: 'b', node: 'pve1', type: 'qemu', isTemplate: false, lastBackupAtSec: 1, lastBackupSize: 20e9, lastBackupVolid: 'backup-dir:backup/vzdump-qemu-102-x.vma.zst', lastAttempt: null, jobIds: [], pbsRuns30d: null },
        { vmid: 103, name: 'c', node: 'pve1', type: 'qemu', isTemplate: false, lastBackupAtSec: 1, lastBackupSize: 99e9, lastBackupVolid: 'autre:backup/vzdump-qemu-103-x.vma.zst', lastAttempt: null, jobIds: [], pbsRuns30d: null },
      ],
    });
    const r = retentionInputsFor(b, 'backup-dir');
    expect(r.prune).toEqual({ last: 7, hourly: 0, daily: 14, weekly: 0, monthly: 0, yearly: 0 });
    expect(r.marginalBytesPerSnapshot).toBe(15e9); // (10+20)/2 — « autre: » exclu
  });

  it('plusieurs jobs couvrants → MAX par bucket (fusion documentée)', () => {
    const b = backups({
      jobs: [
        { id: 'j1', enabled: true, storage: 'ds', pruneBackups: 'keep-last=7,keep-daily=14' },
        { id: 'j2', enabled: true, storage: 'ds', pruneBackups: 'keep-last=3,keep-weekly=4' },
      ],
    });
    const r = retentionInputsFor(b, 'ds');
    expect(r.prune).toEqual({ last: 7, hourly: 0, daily: 14, weekly: 4, monthly: 0, yearly: 0 });
    expect(r.marginalBytesPerSnapshot).toBeNull(); // aucun fichier → pas de marginale
  });

  it('job désactivé / autre datastore / sans prune-backups → ignoré', () => {
    const disabled = backups({ jobs: [{ id: 'j', enabled: false, storage: 'ds', pruneBackups: 'keep-daily=7' }] });
    expect(retentionInputsFor(disabled, 'ds').prune).toBeUndefined();
    const other = backups({ jobs: [{ id: 'j', enabled: true, storage: 'autre', pruneBackups: 'keep-daily=7' }] });
    expect(retentionInputsFor(other, 'ds').prune).toBeUndefined();
    const noPolicy = backups({ jobs: [{ id: 'j', enabled: true, storage: 'ds' }, { id: 'k', enabled: true, storage: 'ds', pruneBackups: 'keep-all=1' }] });
    expect(retentionInputsFor(noPolicy, 'ds').prune).toBeUndefined();
  });

  it('fichiers sans taille rapportée (null / 0) → exclus de la marginale', () => {
    const b = backups({
      jobs: [{ id: 'j', enabled: true, storage: 'ds', pruneBackups: 'keep-daily=7' }],
      states: [
        { vmid: 1, name: 'a', node: 'n', type: 'qemu', isTemplate: false, lastBackupAtSec: 1, lastBackupSize: null, lastBackupVolid: 'ds:backup/x', lastAttempt: null, jobIds: [], pbsRuns30d: null },
        { vmid: 2, name: 'b', node: 'n', type: 'qemu', isTemplate: false, lastBackupAtSec: 1, lastBackupSize: 0, lastBackupVolid: 'ds:backup/y', lastAttempt: null, jobIds: [], pbsRuns30d: null },
      ],
    });
    const r = retentionInputsFor(b, 'ds');
    expect(r.prune).toBeDefined(); // la politique existe quand même
    expect(r.marginalBytesPerSnapshot).toBeNull();
  });
});

describe('GET /api/network-topology — propagation des bonds (TOP-A)', () => {
  /**
   * La route mappe NodeNetwork → TopologyNode : les bonds collectés par la source
   * DOIVENT transiter (sinon la sémantique d'impact bond côté shared est inerte).
   * Mock : site 0 (bat-a) = motif bond (`bond0` ← nic0+nic1, vmbr0 ← bond0) ;
   * sites 1-2 = NIC directe (`bonds: []`).
   */
  it('transmet les bonds de la source vers la topologie (site bond + site NIC directe)', async () => {
    const { MockSource } = await import('../../core/mock-source.js');
    const { registerSupervision } = await import('./routes.js');
    const app = Fastify();
    const ep = {
      id: 'mock-ep',
      name: 'Mock',
      url: 'https://mock:8006',
      source: new MockSource('nominal'),
      sites: [],
    };
    const ctx = {
      endpoints: [ep as never],
      logger,
      config: { defaultEndpointId: 'mock-ep' } as never,
    };
    registerSupervision(app, ctx as never, {} as never);
    const res = await app.inject({ method: 'GET', url: '/api/network-topology' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { topologies: Array<{ endpointId: string; nodes: Array<{ node: string; bonds: unknown; bridges: Array<{ name: string; ports: string[] }> }> }> };
    const nodes = body.topologies[0].nodes;
    const bonded = nodes.find((n) => n.node === 'pve1')!;
    expect(bonded.bonds).toEqual([{ name: 'bond0', slaves: ['nic0', 'nic1'], active: true }]);
    expect(bonded.bridges.find((b) => b.name === 'vmbr0')!.ports).toEqual(['bond0']);
    const direct = nodes.find((n) => n.node === 'pve4')!;
    expect(direct.bonds).toEqual([]);
    expect(direct.bridges.find((b) => b.name === 'vmbr0')!.ports).toEqual(['nic0']);
  });
});

describe('GET /api/network-topology — erreurs par endpoint', () => {
  it('retourne l’erreur au lieu d’omettre silencieusement l’endpoint', async () => {
    const { registerSupervision } = await import('./routes.js');
    const app = Fastify();
    const ep = {
      id: 'broken',
      source: {
        getNetwork: async () => {
          throw new Error('PVE down');
        },
        getResources: async () => [],
      },
    };
    registerSupervision(
      app,
      { endpoints: [ep as never], logger, role: 'edge', config: { defaultEndpointId: 'broken' } as never } as never,
      {} as never,
    );
    const res = await app.inject({ method: 'GET', url: '/api/network-topology' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      topologies: [],
      errors: [{ endpointId: 'broken', error: 'PVE down', cached: false }],
    });
    await app.close();
  });

  it('signale un cache périmé servi après un échec', async () => {
    const { registerSupervision } = await import('./routes.js');
    const app = Fastify();
    let fail = false;
    const ep = {
      id: 'stale',
      source: {
        getNetwork: async () => {
          if (fail) throw new Error('PVE down');
          return [];
        },
        getResources: async () => [],
      },
    };
    registerSupervision(
      app,
      { endpoints: [ep as never], logger, role: 'edge', config: { defaultEndpointId: 'stale' } as never } as never,
      {} as never,
    );
    const now = Date.now();
    const dateSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const first = await app.inject({ method: 'GET', url: '/api/network-topology' });
      expect(first.json().errors).toEqual([]);
      fail = true;
      dateSpy.mockReturnValue(now + 6 * 60 * 1000);
      const second = await app.inject({ method: 'GET', url: '/api/network-topology' });
      expect(second.json().topologies).toHaveLength(1);
      expect(second.json().errors).toEqual([{ endpointId: 'stale', error: 'PVE down', cached: true }]);
    } finally {
      dateSpy.mockRestore();
      await app.close();
    }
  });
});
