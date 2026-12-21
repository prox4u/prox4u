import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_AUDIT_CONFIG, DEFAULT_HEALTH_CONFIG, DRIFT_MIN_INTERVAL_MS, DRIFT_SNAPSHOT_INTERVAL_MS, type AgentFsUsage, type PveNodeStatus, type PveVmResource, type Site } from '@prox4u/shared';
import { Poller, influxAlerts, vmDiskUsage, type AppContext, type EndpointRuntime } from './poller.js';
import { ConfigDriftStore } from './config-drift-store.js';
import { DriftConfigStore } from './drift-config.js';
import type { DataSource } from './data-source.js';
import type { InfluxClient } from './influx.js';

const GB = 1024 ** 3;

const node = (node: string, cpus: number, memGb: number): PveNodeStatus => ({
  node,
  online: true,
  cpu: 0,
  cpus,
  memTotal: memGb * GB,
  memUsed: 0,
  swapTotal: 0,
  swapUsed: 0,
  loadavg: null,
  uptime: 100,
  rootfsTotal: 100 * GB,
  rootfsUsed: 10 * GB,
  netin: 0,
  netout: 0,
});

const vm = (vmid: number, nodeName: string, cpuAlloc: number, memGb: number): PveVmResource => ({
  vmid,
  name: `vm-${vmid}`,
  type: 'qemu',
  status: 'running',
  node: nodeName,
  cpu: 0,
  cpuAlloc,
  mem: memGb * GB * 0.5,
  maxmem: memGb * GB,
  disk: 100 * GB,
  maxdisk: 200 * GB,
  netin: 0,
  netout: 0,
  diskread: 0,
  diskwrite: 0,
  uptime: null,
});

const ep = (id: string, sites: Site[]): EndpointRuntime => ({
  id,
  name: id,
  url: '',
  source: {} as EndpointRuntime['source'],
  sites,
});

/** Poller avec les endpoints donnés ; les champs AppContext non utilisés par computeGlobalPra sont vides. */
function makePoller(endpoints: EndpointRuntime[]): Poller {
  const ctx = {
    endpoints,
    config: { health: DEFAULT_HEALTH_CONFIG, audit: DEFAULT_AUDIT_CONFIG },
  } as unknown as AppContext;
  return new Poller(ctx, {} as AppContext['hub']);
}

/** Pose l'état « pollé » d'un endpoint (snapshot + données brutes). */
function setPolled(poller: Poller, id: string, nodes: PveNodeStatus[], vms: PveVmResource[]): void {
  const st = (poller as unknown as { states: Map<string, { snapshot: unknown; lastNodes: PveNodeStatus[]; lastVms: PveVmResource[] }> }).states.get(id)!;
  st.snapshot = {};
  st.lastNodes = nodes;
  st.lastVms = vms;
}

const globalPra = (poller: Poller) =>
  (poller as unknown as { computeGlobalPra(): import('@prox4u/shared').PraReport | null }).computeGlobalPra();

describe('Poller.computeGlobalPra (PRA cross-endpoints)', () => {
  it('combine les sites/nœuds/VMs de tous les endpoints (noms préfixés, noms de sites intacts)', () => {
    const poller = makePoller([
      ep('ep1', [{ id: 'siteA', name: 'Site A', nodes: ['n1'] }]),
      ep('ep2', [{ id: 'siteB', name: 'Site B', nodes: ['n2'] }]),
    ]);
    setPolled(poller, 'ep1', [node('n1', 8, 32)], [vm(1, 'n1', 6, 24)]);
    setPolled(poller, 'ep2', [node('n2', 8, 32)], []);

    const r = globalPra(poller);
    expect(r).not.toBeNull();
    // ids de sites préfixés (clés), noms d'affichage (bâtiments) intacts.
    expect(r!.sites.map((s) => s.siteId)).toEqual(['ep1/siteA', 'ep2/siteB']);
    expect(r!.sites.find((s) => s.siteId === 'ep1/siteA')!.siteName).toBe('Site A');
    // VM de ep1 absorbable par ep2 : 6/8 cœurs, 24/32 Go → 75 % (warn).
    expect(r!.globalSeverity).toBe('warn');
    expect(r!.sites.find((s) => s.siteId === 'ep1/siteA')!.absorptionPct).toBe(75);
    // L'origine (endpoint) est visible dans le nœud des VMs affectées.
    expect(r!.affectedVms).toHaveLength(1);
    expect(r!.affectedVms[0].node).toBe('ep1/n1');
  });

  it('exclut les endpoints jamais pollés (pas de snapshot) → mono-site effectif → na', () => {
    const poller = makePoller([
      ep('ep1', [{ id: 'siteA', name: 'Site A', nodes: ['n1'] }]),
      ep('ep2', [{ id: 'siteB', name: 'Site B', nodes: ['n2'] }]),
    ]);
    setPolled(poller, 'ep1', [node('n1', 8, 32)], [vm(1, 'n1', 6, 24)]);
    // ep2 jamais pollé → exclu.

    const r = globalPra(poller);
    expect(r!.globalSeverity).toBe('na');
    expect(r!.sites).toHaveLength(1);
    expect(r!.sites[0].siteId).toBe('ep1/siteA');
  });

  it('null si aucun site défini (sites.json absent/vide)', () => {
    const poller = makePoller([ep('ep1', [])]);
    setPolled(poller, 'ep1', [node('n1', 8, 32)], []);
    expect(globalPra(poller)).toBeNull();
  });
});

describe('Poller.computeInfluxStatus (santé InfluxDB globale)', () => {
  const influxStatus = (poller: Poller) =>
    (poller as unknown as { computeInfluxStatus(): import('@prox4u/shared').InfluxStatus | null }).computeInfluxStatus();

  function makePollerWithInflux(influx: unknown, mock = false): Poller {
    const ctx = {
      endpoints: [],
      config: { mock, health: DEFAULT_HEALTH_CONFIG, audit: DEFAULT_AUDIT_CONFIG },
      influx,
    } as unknown as AppContext;
    return new Poller(ctx, {} as AppContext['hub']);
  }

  const influxMock = {
    enabled: true,
    getStats: () => ({ enabled: true, queueDepth: 5, enqueued: 100, flushed: 95, dropped: 2, failedBatches: 0, lastDropAt: null, lastErrorAt: null }),
    fileEstimate: () => ({ chunkDays: 30, chunkFiles: 4320, yearFiles: 52560, fileLimit: 10000, headroom: 'ok' }),
    ping: async () => true,
  };

  it('désactivé → null', () => {
    const poller = makePollerWithInflux({ ...influxMock, enabled: false });
    expect(influxStatus(poller)).toBeNull();
  });

  it('mock → null', () => {
    const poller = makePollerWithInflux(influxMock, true);
    expect(influxStatus(poller)).toBeNull();
  });

  it('activé : compteurs + headroom + ping null (1ʳᵉ mesure en cours)', () => {
    const poller = makePollerWithInflux(influxMock);
    const s = influxStatus(poller);
    expect(s).not.toBeNull();
    expect(s!.enabled).toBe(true);
    expect(s!.queueDepth).toBe(5);
    expect(s!.enqueued).toBe(100);
    expect(s!.flushed).toBe(95);
    expect(s!.dropped).toBe(2);
    expect(s!.failedBatches).toBe(0);
    expect(s!.headroom).toBe('ok');
    expect(s!.chunkFiles).toBe(4320);
    expect(s!.fileLimit).toBe(10000);
    // 1ʳᵉ mesure : ping en cours (fire-and-forget) → null.
    expect(s!.ping).toBeNull();
  });

  it('2ᵉ mesure après résolution du ping : ping=true (cache 60 s)', async () => {
    const poller = makePollerWithInflux(influxMock);
    influxStatus(poller); // déclenche le ping (fire-and-forget)
    await new Promise((r) => setTimeout(r, 0)); // laisse le ping se résoudre
    const s = influxStatus(poller);
    expect(s!.ping).toBe(true);
  });
});

describe('influxAlerts (P4 — alertes InfluxDB, GitHub #17)', () => {
  /** Mock InfluxClient : seuls `enabled` / `getStats()` / `fileEstimate()` sont lus par influxAlerts. */
  const mockInflux = (opts: {
    enabled?: boolean;
    lastErrorAt?: number | null;
    lastDropAt?: number | null;
    dropped?: number;
    headroom?: 'ok' | 'warn' | 'crit';
    chunkFiles?: number;
    fileLimit?: number;
  } = {}): InfluxClient => {
    const {
      enabled = true,
      lastErrorAt = null,
      lastDropAt = null,
      dropped = 0,
      headroom = 'ok',
      chunkFiles = 4320,
      fileLimit = 10000,
    } = opts;
    return {
      enabled,
      getStats: () => ({
        enabled,
        queueDepth: 0,
        enqueued: 0,
        flushed: 0,
        dropped,
        failedBatches: 0,
        lastDropAt,
        lastErrorAt,
      }),
      fileEstimate: () => ({ chunkDays: 30, chunkFiles, yearFiles: 52560, fileLimit, headroom }),
    } as unknown as InfluxClient;
  };

  it('désactivé → aucune alerte', () => {
    expect(influxAlerts(mockInflux({ enabled: false }))).toEqual([]);
  });

  it('sain (pas d’erreur/drop récent, headroom ok) → aucune alerte', () => {
    expect(influxAlerts(mockInflux())).toEqual([]);
  });

  it('influxdb-down (crit) : erreur d’écriture récente (< 60 s)', () => {
    const alerts = influxAlerts(mockInflux({ lastErrorAt: Date.now() - 5_000 }));
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ id: 'influxdb-down', severity: 'crit', messageKey: 'alerts.influxdbDown' });
  });

  it('influxdb-down : erreur ancienne (> 60 s) → pas d’alerte', () => {
    expect(influxAlerts(mockInflux({ lastErrorAt: Date.now() - 120_000 }))).toEqual([]);
  });

  it('influxdb-write-drops (warn) : abandons récents (< 60 s), compteur dans params', () => {
    const alerts = influxAlerts(mockInflux({ dropped: 7, lastDropAt: Date.now() - 10_000 }));
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      id: 'influxdb-write-drops',
      severity: 'warn',
      messageKey: 'alerts.influxdbDrops',
      params: { dropped: 7 },
    });
  });

  it('influxdb-write-drops : drop ancien (> 60 s) → pas d’alerte', () => {
    expect(influxAlerts(mockInflux({ dropped: 7, lastDropAt: Date.now() - 120_000 }))).toEqual([]);
  });

  it('influxdb-write-drops : dropped=0 (lastDropAt posé) → pas d’alerte', () => {
    expect(influxAlerts(mockInflux({ dropped: 0, lastDropAt: Date.now() - 10_000 }))).toEqual([]);
  });

  it('influxdb-file-limit (warn) : headroom < 80 %', () => {
    const alerts = influxAlerts(mockInflux({ headroom: 'warn', chunkFiles: 8500, fileLimit: 10000 }));
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      id: 'influxdb-file-limit',
      severity: 'warn',
      messageKey: 'alerts.influxdbFileLimit',
      params: { files: 8500, limit: 10000 },
    });
  });

  it('influxdb-file-limit (crit) : headroom > 100 %', () => {
    const alerts = influxAlerts(mockInflux({ headroom: 'crit', chunkFiles: 12000, fileLimit: 10000 }));
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      id: 'influxdb-file-limit',
      severity: 'crit',
      params: { files: 12000, limit: 10000 },
    });
  });

  it('cumul : down + drops + file-limit → 3 alertes (ordre stable)', () => {
    const alerts = influxAlerts(
      mockInflux({ lastErrorAt: Date.now() - 5_000, dropped: 3, lastDropAt: Date.now() - 5_000, headroom: 'warn' }),
    );
    expect(alerts.map((a) => a.id)).toEqual(['influxdb-down', 'influxdb-write-drops', 'influxdb-file-limit']);
  });
});

describe('vmDiskUsage (V6 — occupation disque réelle QEMU, correctif « 0 o »)', () => {
  /** Source factice : cache agent fixe (undefined = pas de cache). */
  const srcWith = (fs?: AgentFsUsage[]): DataSource => ({ cachedFsUsage: () => fs } as unknown as DataSource);

  const qemu = (over: Partial<PveVmResource> = {}): PveVmResource => ({ ...vm(101, 'n1', 4, 8), ...over });

  it('QEMU en marche + cache agent présent → somme usedBytes/totalBytes, source agent', () => {
    const u = vmDiskUsage(
      qemu(),
      srcWith([
        { mountpoint: '/', dev: 'sda1', usedBytes: 20 * GB, totalBytes: 40 * GB },
        { mountpoint: '/data', dev: 'sdb1', usedBytes: 5 * GB, totalBytes: 100 * GB },
      ]),
    );
    expect(u.diskSource).toBe('agent');
    expect(u.used).toBe(25 * GB);
    expect(u.total).toBe(140 * GB);
    expect(u.alloc).toBe(140 * GB);
    expect(u.fs).toHaveLength(2);
  });

  it('QEMU sans agent (cache froid) → null, source none — jamais le 0 trompeur du RRD PVE', () => {
    const u = vmDiskUsage(qemu(), srcWith(undefined));
    expect(u).toMatchObject({ used: null, total: null, alloc: 200 * GB, diskSource: 'none', fs: null });
  });

  it('QEMU arrêtée → null même si un cache agent traîne', () => {
    const u = vmDiskUsage(
      qemu({ status: 'stopped' }),
      srcWith([{ mountpoint: '/', dev: 'sda1', usedBytes: 10 * GB, totalBytes: 40 * GB }]),
    );
    expect(u.diskSource).toBe('none');
    expect(u.used).toBeNull();
  });

  it('LXC → inchangé (disk/maxdisk de /cluster/resources), source pve', () => {
    const u = vmDiskUsage({ ...vm(102, 'n1', 2, 4), type: 'lxc', disk: 30 * GB, maxdisk: 50 * GB }, srcWith(undefined));
    expect(u).toMatchObject({ used: 30 * GB, total: null, alloc: 50 * GB, diskSource: 'pve' });
    expect(u.fs).toEqual([{ mountpoint: '/', dev: 'rootfs', usedBytes: 30 * GB, totalBytes: 50 * GB }]);
  });

  it('LXC usage 0 sans allocation connue → null (inconnu), pas 0', () => {
    const u = vmDiskUsage({ ...vm(103, 'n1', 2, 4), type: 'lxc', disk: 0, maxdisk: 0 }, srcWith(undefined));
    expect(u.used).toBeNull();
    expect(u.alloc).toBeNull();
    expect(u.fs).toBeNull();
  });

  it('LXC arrêtée → inconnu (« — »), pas le 0 de PVE (V6bis)', () => {
    const u = vmDiskUsage(
      { ...vm(104, 'n1', 2, 4), type: 'lxc', status: 'stopped', disk: 0, maxdisk: 50 * GB },
      srcWith(undefined),
    );
    expect(u.used).toBeNull();
    expect(u.diskSource).toBe('pve');
    expect(u.fs).toBeNull();
    expect(u.alloc).toBe(50 * GB);
  });
});

describe('Poller config-drift — takeDriftSnapshot + journal fusionné (D6-lite/D8-lite, plan 29)', () => {
  const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

  /** Source minimale : seule la catégorie `dc` (/cluster/options) répond. */
  function dcSource(getDc: () => Record<string, unknown>): DataSource {
    return {
      getPveJson: async (p: string) => (p === '/cluster/options' ? getDc() : null),
      getVmConfig: async () => null,
    } as unknown as DataSource;
  }

  function makeDriftCtx(source: DataSource, driftIntervalMs?: number) {
    const dir = mkdtempSync(path.join(tmpdir(), 'drift-poller-'));
    const store = new ConfigDriftStore(dir, logger);
    store.init();
    const rt: EndpointRuntime = { id: 'e1', name: 'e1', url: '', source, sites: [] };
    const ctx = {
      endpoints: [rt],
      config: { health: DEFAULT_HEALTH_CONFIG, audit: DEFAULT_AUDIT_CONFIG },
      configDrift: store,
      ...(driftIntervalMs != null ? { driftConfig: { getIntervalMs: () => driftIntervalMs } as unknown as DriftConfigStore } : {}),
      logger,
    } as unknown as AppContext;
    return { poller: new Poller(ctx, {} as AppContext['hub']), store, dir };
  }

  it('takeDriftSnapshot : baseline auto-posée (1er) → écart fusionné → firstSeenAt CONSERVÉ → résolu retiré ; référence intacte', async () => {
    vi.useFakeTimers();
    let dc: Record<string, unknown> = { keyboard: 'fr' };
    const { poller, store, dir } = makeDriftCtx(dcSource(() => dc));
    try {
      // 1. Premier instantané → baseline auto-posée (comme driftTick).
      vi.setSystemTime(new Date('2026-12-21T10:00:00Z'));
      const r1 = await poller.takeDriftSnapshot('e1');
      expect(r1.ok).toBe(true);
      expect(r1.message).toContain('baseline auto-posée');
      expect(r1.diffCount).toBe(0);
      let st = store.load('e1');
      const baselineAt = st.baselineAt;
      expect(baselineAt).not.toBeNull();

      // 2. Config modifiée → écart NOUVEAU (firstSeenAt = lastSeenAt = now).
      vi.setSystemTime(new Date('2026-12-21T12:00:00Z'));
      dc = { keyboard: 'en' };
      const r2 = await poller.takeDriftSnapshot('e1');
      expect(r2.diffCount).toBe(1);
      st = store.load('e1');
      expect(st.diffs[0]).toMatchObject({ path: 'dc.keyboard', op: 'changed', before: 'fr', after: 'en' });
      expect(st.diffs[0]!.firstSeenAt).toBe(new Date('2026-12-21T12:00:00Z').getTime());
      expect(st.diffs[0]!.lastSeenAt).toBe(new Date('2026-12-21T12:00:00Z').getTime());
      expect(st.baselineAt).toBe(baselineAt); // la référence n'est PAS touchée

      // 3. Même config → écart CONNU reconfirmé : firstSeenAt conservé.
      vi.setSystemTime(new Date('2026-12-21T14:00:00Z'));
      const r3 = await poller.takeDriftSnapshot('e1');
      expect(r3.diffCount).toBe(1);
      st = store.load('e1');
      expect(st.diffs[0]!.firstSeenAt).toBe(new Date('2026-12-21T12:00:00Z').getTime());
      expect(st.diffs[0]!.lastSeenAt).toBe(new Date('2026-12-21T14:00:00Z').getTime());

      // 4. Retour à la baseline → écart RÉSOLU (journal vidé, référence intacte).
      vi.setSystemTime(new Date('2026-12-21T16:00:00Z'));
      dc = { keyboard: 'fr' };
      const r4 = await poller.takeDriftSnapshot('e1');
      expect(r4.diffCount).toBe(0);
      st = store.load('e1');
      expect(st.diffs).toHaveLength(0);
      expect(st.baselineAt).toBe(baselineAt);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      vi.useRealTimers();
    }
  });

  it('takeDriftSnapshot : endpoint inconnu → ok:false', async () => {
    const { poller } = makeDriftCtx(dcSource(() => ({ keyboard: 'fr' })));
    const r = await poller.takeDriftSnapshot('inconnu');
    expect(r.ok).toBe(false);
    expect(r.message).toContain('inconnu');
  });

  it('driftTick : intervalle lu de ctx.driftConfig (D8-lite) — tick trop tôt ignoré, sinon snapshot + fusion', async () => {
    vi.useFakeTimers();
    let dc: Record<string, unknown> = { keyboard: 'fr' };
    const { poller, store, dir } = makeDriftCtx(dcSource(() => dc), 6 * 3_600_000);
    try {
      const internals = poller as unknown as {
        states: Map<string, { rt: EndpointRuntime; lastVms: unknown[] }>;
        driftTick(st: unknown, now: number): Promise<void>;
      };
      const st = internals.states.get('e1')!;
      const t0 = new Date('2026-12-21T10:00:00Z').getTime();

      vi.setSystemTime(new Date(t0));
      await internals.driftTick(st, t0); // 1er tick → baseline auto
      expect(store.load('e1').baselineAt).toBe(t0);

      vi.setSystemTime(new Date(t0 + 3_600_000));
      dc = { keyboard: 'en' };
      await internals.driftTick(st, t0 + 3_600_000); // < 6 h → IGNORÉ
      expect(store.load('e1').lastSnapshotAt).toBe(t0);

      vi.setSystemTime(new Date(t0 + 7 * 3_600_000));
      await internals.driftTick(st, t0 + 7 * 3_600_000); // ≥ 6 h → snapshot + écart fusionné
      const st2 = store.load('e1');
      expect(st2.lastSnapshotAt).toBe(t0 + 7 * 3_600_000);
      expect(st2.diffs).toHaveLength(1);
      expect(st2.diffs[0]!.firstSeenAt).toBe(t0 + 7 * 3_600_000);
      expect(st2.baselineAt).toBe(t0); // référence intacte
    } finally {
      rmSync(dir, { recursive: true, force: true });
      vi.useRealTimers();
    }
  });
});

describe('DriftConfigStore (D8-lite, plan 29) — data/drift.json hot-reload', () => {
  const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

  it('fichier absent → défaut 6 h ; valeur du fichier → convertie ; plancher 15 min', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'drift-config-'));
    // Granularité mtime du FS : un délai entre deux écritures garantit des
    // mtime distincts (le cache hot-reload se base sur mtimeMs).
    const touch = (): Promise<void> => new Promise((r) => setTimeout(r, 10));
    try {
      const file = path.join(dir, 'drift.json');
      const store = new DriftConfigStore(file, logger);
      expect(store.getIntervalMs()).toBe(DRIFT_SNAPSHOT_INTERVAL_MS); // absent → défaut
      writeFileSync(file, JSON.stringify({ intervalHours: 12 }));
      await touch();
      expect(store.getIntervalMs()).toBe(12 * 3_600_000); // hot-reload mtime
      writeFileSync(file, JSON.stringify({ intervalHours: 0.01 })); // 36 s < plancher
      await touch();
      expect(store.getIntervalMs()).toBe(DRIFT_MIN_INTERVAL_MS);
      writeFileSync(file, '{pas-du-json'); // illisible → dernière bonne valeur
      await touch();
      expect(store.getIntervalMs()).toBe(DRIFT_MIN_INTERVAL_MS);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
