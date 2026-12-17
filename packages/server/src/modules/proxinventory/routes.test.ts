import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import type { PveVmResource } from '@prox4u/shared';
import type { DataSource } from '../../core/data-source.js';
import type { AppContext, EndpointRuntime, Poller } from '../../core/poller.js';
import { registerProxInventory } from './routes.js';

/** VM de test minimale (QEMU tournant). */
function vm(vmid: number): PveVmResource {
  return { vmid, name: `vm-${vmid}`, type: 'qemu', status: 'running', node: 'n1', cpu: 0, maxmem: 1024, mem: 512, maxdisk: 4096, disk: 2048, netin: 0, netout: 0, diskread: 0, diskwrite: 0, uptime: 0 };
}

/** Source stub qui compte les appels : getResources (1 par compute) + getAgentBundle (1 par VM). */
function makeSource(vms: PveVmResource[]) {
  let resources = 0;
  let bundles = 0;
  const source = {
    isMock: true,
    getResources: async () => {
      resources += 1;
      return vms;
    },
    getAgentBundle: async () => {
      bundles += 1;
      return { fs: null, osinfo: null, nets: [], hostName: null };
    },
    cachedFsUsage: () => undefined,
  } as unknown as DataSource;
  return { source, resources: () => resources, bundles: () => bundles };
}

function makeCtx(endpoints: EndpointRuntime[]): AppContext {
  return {
    config: {} as AppContext['config'],
    endpoints,
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    influx: {} as AppContext['influx'],
    auth: {} as AppContext['auth'],
    userConfig: {} as AppContext['userConfig'],
    hub: {} as AppContext['hub'],
  };
}

const poller = {} as Poller;
const CACHE_TTL_MS = 5 * 60 * 1000; // même valeur que routes.ts
const REFRESH_MIN_INTERVAL_MS = 30 * 1000; // même valeur que routes.ts (throttle INV-B F2)

describe('registerProxInventory', () => {
  it('cold start : calcule, met en cache, puis sert le cache (pas de recompute)', async () => {
    const { source, resources, bundles } = makeSource([vm(100), vm(101)]);
    const ep: EndpointRuntime = { id: 'e1', name: 'E1', url: 'https://x', source, sites: [] };
    const app = Fastify();
    registerProxInventory(app, makeCtx([ep]), poller);

    const r1 = await app.inject('/api/proxmox-inventory');
    expect(r1.statusCode).toBe(200);
    expect(r1.json().endpoints).toHaveLength(1);
    expect(r1.json().endpoints[0].vms).toHaveLength(2);
    expect(resources()).toBe(1); // un compute
    expect(bundles()).toBe(2); // un bundle par VM

    const r2 = await app.inject('/api/proxmox-inventory');
    expect(r2.json().endpoints[0].vms).toHaveLength(2);
    expect(resources()).toBe(1); // cache 5 min → pas de recompute
    expect(bundles()).toBe(2);
    await app.close();
  });

  it('endpoint down au cold start : entrée error visible (INV-B F4 — ne disparaît plus)', async () => {
    const source = {
      isMock: true,
      getResources: async () => {
        throw new Error('down');
      },
      getAgentBundle: async () => ({ fs: null, osinfo: null, nets: [], hostName: null }),
      cachedFsUsage: () => undefined,
    } as unknown as DataSource;
    const ep: EndpointRuntime = { id: 'e2', name: 'E2', url: 'https://x', source, sites: [] };
    const app = Fastify();
    registerProxInventory(app, makeCtx([ep]), poller);

    const r1 = await app.inject('/api/proxmox-inventory');
    expect(r1.statusCode).toBe(200);
    // Avant INV-B : `endpoints: []` (silencieux). Maintenant : une entrée avec l'erreur.
    expect(r1.json().endpoints).toHaveLength(1);
    expect(r1.json().endpoints[0]).toMatchObject({ endpointId: 'e2', endpointName: 'E2', vms: [], error: 'down' });
    await app.close();
  });

  it('INV-B F2/F3 : ?refresh=1 recompute malgré le cache frais ; computedAt = âge réel', async () => {
    vi.useFakeTimers();
    try {
      const { source, resources } = makeSource([vm(100)]);
      const ep: EndpointRuntime = { id: 'e-refresh', name: 'ER', url: 'https://x', source, sites: [] };
      const app = Fastify();
      registerProxInventory(app, makeCtx([ep]), poller);

      const r1 = await app.inject('/api/proxmox-inventory'); // cold
      expect(resources()).toBe(1);
      const at1 = r1.json().endpoints[0].computedAt;
      expect(at1).toBeTypeOf('number');
      expect(r1.json().endpoints[0].stale).toBe(false);

      // Cache FRAIS (< 5 min) : requête normale → pas de recompute.
      vi.advanceTimersByTime(1000);
      await app.inject('/api/proxmox-inventory');
      expect(resources()).toBe(1);

      // Refresh forcé → recompute SYNCHRONE malgré le cache frais.
      const r2 = await app.inject('/api/proxmox-inventory?refresh=1');
      expect(resources()).toBe(2);
      expect(r2.json().endpoints[0].computedAt).toBeGreaterThanOrEqual(at1);

      // Throttle anti-abus : 2e refresh forcé < 30 s → pas de recompute, cache servi.
      vi.advanceTimersByTime(REFRESH_MIN_INTERVAL_MS - 1000);
      const r3 = await app.inject('/api/proxmox-inventory?refresh=1');
      expect(resources()).toBe(2);
      expect(r3.json().endpoints[0].vms).toHaveLength(1);

      // Au-delà de 30 s → refresh forcé à nouveau effectif.
      vi.advanceTimersByTime(1500);
      await app.inject('/api/proxmox-inventory?refresh=1');
      expect(resources()).toBe(3);
      await app.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('INV-B F4 : refresh forcé en échec avec cache → valeur stale servie + error ; sans cache → entrée vide + error', async () => {
    let down = false;
    const source = {
      isMock: true,
      getResources: async () => {
        if (down) throw new Error('panne');
        return [vm(100)];
      },
      getAgentBundle: async () => ({ fs: null, osinfo: null, nets: [], hostName: null }),
      cachedFsUsage: () => undefined,
    } as unknown as DataSource;
    const ep: EndpointRuntime = { id: 'e-deg', name: 'ED', url: 'https://x', source, sites: [] };
    const app = Fastify();
    registerProxInventory(app, makeCtx([ep]), poller);

    // Cache d'abord, puis panne + refresh forcé → le cache périmé est servi avec l'erreur.
    // (Pas de throttle : le refresh forcé INITIAL n'a pas encore d'horodatage → il passe.)
    await app.inject('/api/proxmox-inventory');
    down = true;
    const r = await app.inject('/api/proxmox-inventory?refresh=1');
    expect(r.json().endpoints[0]).toMatchObject({ vms: [{ vmid: 100 }] as unknown[] });
    expect(r.json().endpoints[0].error).toBe('panne');
    expect(r.json().endpoints[0].stale).toBe(true);

    // Sans cache (2e app) → entrée vide + error.
    const app2 = Fastify();
    registerProxInventory(app2, makeCtx([{ id: 'e-cold', name: 'EC', url: 'https://x', source, sites: [] } as EndpointRuntime]), poller);
    const r2 = await app2.inject('/api/proxmox-inventory?refresh=1');
    expect(r2.json().endpoints[0]).toMatchObject({ endpointId: 'e-cold', vms: [], error: 'panne' });
    await app.close();
    await app2.close();
  });

  it('INV-B F4 : cold start parallèle — le 2e endpoint est calculé pendant que le 1er attend', async () => {
    // ep lent : getResources ne résout qu'à un signal externe.
    let releaseSlow: (() => void) | undefined;
    const slowStarted = vi.fn();
    const fastDone = vi.fn();
    const slowEp: EndpointRuntime = {
      id: 'slow', name: 'S', url: 'https://x', sites: [],
      source: {
        isMock: true,
        getResources: async () => {
          slowStarted();
          await new Promise<void>((r) => { releaseSlow = r; });
          return [vm(1)];
        },
        getAgentBundle: async () => ({ fs: null, osinfo: null, nets: [], hostName: null }),
        cachedFsUsage: () => undefined,
      } as unknown as DataSource,
    };
    const fastEp: EndpointRuntime = {
      id: 'fast', name: 'F', url: 'https://x', sites: [],
      source: {
        isMock: true,
        getResources: async () => {
          fastDone();
          return [vm(2)];
        },
        getAgentBundle: async () => ({ fs: null, osinfo: null, nets: [], hostName: null }),
        cachedFsUsage: () => undefined,
      } as unknown as DataSource,
    };
    const app = Fastify();
    registerProxInventory(app, makeCtx([slowEp, fastEp]), poller);

    const pending = app.inject('/api/proxmox-inventory');
    await vi.waitFor(() => expect(slowStarted).toHaveBeenCalled());
    // AVANT que le lent ne finisse : le rapide a déjà commencé (parallèle, pas for…await).
    expect(fastDone).toHaveBeenCalled();
    releaseSlow?.();
    const r = await pending;
    expect(r.json().endpoints.map((e: { endpointId: string }) => e.endpointId)).toEqual(['slow', 'fast']); // ordre conservé
    await app.close();
  });

  it('stale-while-revalidate : sert la valeur périmée immédiatement + recompute background single-flight', async () => {
    vi.useFakeTimers();
    try {
      const { source, resources } = makeSource([vm(100), vm(101)]);
      const ep: EndpointRuntime = { id: 'e3', name: 'E3', url: 'https://x', source, sites: [] };
      const app = Fastify();
      registerProxInventory(app, makeCtx([ep]), poller);

      // 1er chargement (cold) : calcule et met en cache.
      const r1 = await app.inject('/api/proxmox-inventory');
      expect(r1.json().endpoints[0].vms).toHaveLength(2);
      expect(resources()).toBe(1);

      // Péremption du cache (5 min + un battement).
      vi.advanceTimersByTime(CACHE_TTL_MS + 10);

      // Requête sur cache périmé : sert IMMÉDIATEMENT l'ancienne valeur (2 VMs) et
      // déclenche un recompute en background (ne bloque pas la réponse).
      const r2 = await app.inject('/api/proxmox-inventory');
      expect(r2.json().endpoints[0].vms).toHaveLength(2); // valeur stale servie
      await vi.advanceTimersByTimeAsync(0); // laisse le recompute background terminer
      expect(resources()).toBe(2); // un seul recompute

      // single-flight : péremme à nouveau puis tire DEUX requêtes concurrentes sur cache
      // périmé → UN seul recompute (le 2e voit le 1e en vol et ne relance pas).
      vi.advanceTimersByTime(CACHE_TTL_MS + 10);
      const before = resources();
      const [ra, rb] = await Promise.all([
        app.inject('/api/proxmox-inventory'),
        app.inject('/api/proxmox-inventory'),
      ]);
      expect(ra.json().endpoints[0].vms).toHaveLength(2);
      expect(rb.json().endpoints[0].vms).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(0); // termine le recompute en vol
      expect(resources() - before).toBe(1); // pas 2 — single-flight

      await app.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('E12 : hostname réel (agent QGA) prioritaire sur la config PVE ; repli config si agent muet', async () => {
    const vms = [
      { ...vm(100), hostname: 'cfg-vm-100' },
      { ...vm(101), hostname: 'cfg-vm-101' },
    ];
    const source = {
      isMock: true,
      getResources: async () => vms,
      getAgentBundle: async (_node: string, vmid: number) =>
        vmid === 100
          ? { fs: null, osinfo: null, nets: [], hostName: 'vmia-real' }
          : { fs: null, osinfo: null, nets: [], hostName: null },
      cachedFsUsage: () => undefined,
    } as unknown as DataSource;
    const ep: EndpointRuntime = { id: 'e12', name: 'E12', url: 'https://x', source, sites: [] };
    const app = Fastify();
    registerProxInventory(app, makeCtx([ep]), poller);

    const r = await app.inject('/api/proxmox-inventory');
    const rows = r.json().endpoints[0].vms as Array<{ vmid: number; hostname: string | null }>;
    const byVmid = new Map(rows.map((row) => [row.vmid, row]));
    expect(byVmid.get(100)?.hostname).toBe('vmia-real'); // agent d'abord (hostname réel OS)
    expect(byVmid.get(101)?.hostname).toBe('cfg-vm-101'); // repli config PVE (LXC / agent muet)
    await app.close();
  });
});
