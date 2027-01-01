import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_AUDIT_CONFIG, DEFAULT_HEALTH_CONFIG, DRIFT_MIN_INTERVAL_MS, DRIFT_SNAPSHOT_INTERVAL_MS, emptyCephClusterPayload, emptyCephPayload, type AgentFsUsage, type CephClusterPayload, type CephPayload, type MaintenanceWindow, type PveNodeStatus, type PveVmResource, type Site } from '@prox4u/shared';
import { Poller, aggregateCephInfo, influxAlerts, vmDiskUsage, type AppContext, type EndpointRuntime } from './poller.js';
import { ConfigDriftStore } from './config-drift-store.js';
import { DriftConfigStore } from './drift-config.js';
import { DriftAcceptJournal } from './drift-accept-journal.js';
import { DriftEventJournal } from './drift-event-journal.js';
import { JsonDocStore } from './doc-store.js';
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

describe('aggregateCephInfo — multi-clusters et absence de données', () => {
  type Payload = CephPayload & { clusters?: CephClusterPayload[]; ambiguous?: boolean };

  const health = (status: string, osdOut: number) => ({
    status,
    checks: [],
    flags: [],
    osdTotal: 2,
    osdIn: 2 - osdOut,
    osdOut,
    pgTotal: 32,
    usagePct: null,
    time: null,
  });

  function cluster(id: string, status: string | null, osdOut: number | null): CephClusterPayload {
    return {
      ...emptyCephClusterPayload(id),
      stale: false,
      health: status === null && osdOut === null
        ? null
        : { ...health(status ?? 'HEALTH_OK', osdOut ?? 0), status, osdOut },
    };
  }

  function payload(clusters?: CephClusterPayload[]): Payload {
    return {
      ...emptyCephPayload(),
      ...(clusters === undefined ? {} : { clusters, ambiguous: clusters.length > 1 }),
    };
  }

  it('conserve le repli legacy quand clusters est absent', () => {
    const cp: Payload = { ...emptyCephPayload(), health: health('HEALTH_WARN', 2) };
    expect(aggregateCephInfo(cp)).toEqual({ status: 'HEALTH_WARN', osdOut: 2 });
  });

  it('choisit le pire statut de tous les FSID et additionne les OSD out connus', () => {
    const clusters = [
      cluster('fsid-a', 'HEALTH_OK', 1),
      cluster('fsid-b', 'HEALTH_WARN', 2),
      cluster('fsid-c', 'HEALTH_ERR', 0),
    ];
    expect(aggregateCephInfo(payload(clusters))).toEqual({ status: 'HEALTH_ERR', osdOut: 3 });
    expect(aggregateCephInfo(payload([...clusters].reverse()))).toEqual({ status: 'HEALTH_ERR', osdOut: 3 });
  });

  it('ne transforme pas un statut inconnu en OK et retourne null sans donnée fiable', () => {
    const unknown = cluster('fsid-a', null, null);
    expect(aggregateCephInfo(null)).toBeNull();
    expect(aggregateCephInfo(payload([unknown]))).toBeNull();
    expect(aggregateCephInfo(payload([]))).toBeNull();
    expect(aggregateCephInfo({ ...payload([unknown]), health: health('HEALTH_ERR', 9) })).toBeNull();
    expect(aggregateCephInfo(payload([cluster('fsid-ok', 'HEALTH_OK', 0), unknown]))).toEqual({ status: 'unknown', osdOut: 0 });
  });

  it('ne prend pas un FSID obsolète pour une preuve de santé', () => {
    const stale = cluster('fsid-stale', 'HEALTH_ERR', 4);
    stale.stale = true;
    expect(aggregateCephInfo(payload([stale]))).toBeNull();
    expect(aggregateCephInfo(payload([cluster('fsid-ok', 'HEALTH_OK', 0), stale]))).toEqual({ status: 'unknown', osdOut: 0 });
  });

  it('une section incomplète retire un OK global sans masquer un ERR', () => {
    const ok = cluster('fsid-ok', 'HEALTH_OK', 0);
    ok.incompleteSections = ['osds'];
    expect(aggregateCephInfo(payload([ok]))).toEqual({ status: 'unknown', osdOut: 0 });
    const err = cluster('fsid-err', 'HEALTH_ERR', 0);
    err.incompleteSections = ['health'];
    expect(aggregateCephInfo(payload([err]))).toEqual({ status: 'HEALTH_ERR', osdOut: 0 });
  });

  it('compte un OSD out explicite même si le compteur health est absent', () => {
    const c = cluster('fsid-a', null, null);
    c.osds = [{ osd: 0, host: 'n1', usagePct: null, weight: null, state: 'out', up: false, commitMs: null, applyMs: null }];
    expect(aggregateCephInfo(payload([c]))).toEqual({ status: 'unknown', osdOut: 1 });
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
      ...(driftIntervalMs != null
        ? { driftConfig: { getIntervalMs: () => driftIntervalMs, getExclusions: () => [] } as unknown as DriftConfigStore }
        : {}),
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

// --- DRF-C (plan 33 vague 3 — spec 11 §C) : exclusions + acceptation à l'unité ---------

describe('Poller config-drift DRF-C — exclusions (C2) + acceptDriftPaths (C1)', () => {
  const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

  /** Source minimale : `dc` (/cluster/options) + `acl` (/access/acl) répondent. */
  function src(getDc: () => Record<string, unknown>, getAcl: () => unknown[]): DataSource {
    return {
      getPveJson: async (p: string) => (p === '/cluster/options' ? getDc() : p === '/access/acl' ? getAcl() : null),
      getVmConfig: async () => null,
    } as unknown as DataSource;
  }

  function makeCtx(source: DataSource, over: { exclusions?: string[]; accepts?: DriftAcceptJournal } = {}) {
    const dir = mkdtempSync(path.join(tmpdir(), 'drift-drfc-'));
    const store = new ConfigDriftStore(dir, logger);
    store.init();
    const rt: EndpointRuntime = { id: 'e1', name: 'e1', url: '', source, sites: [] };
    const ctx = {
      endpoints: [rt],
      config: { health: DEFAULT_HEALTH_CONFIG, audit: DEFAULT_AUDIT_CONFIG },
      configDrift: store,
      driftConfig: {
        getIntervalMs: () => 6 * 3_600_000,
        getExclusions: () => over.exclusions ?? [],
      } as unknown as DriftConfigStore,
      ...(over.accepts ? { driftAccepts: over.accepts } : {}),
      logger,
    } as unknown as AppContext;
    return { poller: new Poller(ctx, {} as AppContext['hub']), store, dir };
  }

  it('getEndpointDrift : exclusions appliquées EN LECTURE (hot-reload, diffTotal honnête)', () => {
    const { poller, store, dir } = makeCtx(src(() => ({ keyboard: 'fr' }), () => []), { exclusions: ['dc.keyboard'] });
    try {
      store.save('e1', {
        baselineAt: 1,
        baseline: { categories: { dc: { keyboard: 'fr' } }, collectedAt: 1 },
        lastSnapshotAt: 2,
        lastSnapshot: { categories: { dc: { keyboard: 'en' } }, collectedAt: 2 },
        diffs: [
          { path: 'dc.keyboard', op: 'changed', before: 'fr', after: 'en', category: 'dc' },
          { path: 'acl[/|b@pam|PVEAdmin|user]', op: 'changed', before: 'a', after: 'b', category: 'acl' },
        ],
        diffTotal: 2,
      });
      const st = poller.getEndpointDrift('e1');
      expect(st.diffs.map((d) => d.path)).toEqual(['acl[/|b@pam|PVEAdmin|user]']);
      expect(st.diffTotal).toBe(1); // total post-exclusion (borne honnête documentée)
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('getEndpointDrift : SANS exclusion → journal tel quel (comportement pré-DRF-C)', () => {
    const { poller, store, dir } = makeCtx(src(() => ({ keyboard: 'fr' }), () => []));
    try {
      store.save('e1', {
        baselineAt: 1,
        baseline: { categories: { dc: { keyboard: 'fr' } }, collectedAt: 1 },
        lastSnapshotAt: 2,
        lastSnapshot: { categories: { dc: { keyboard: 'en' } }, collectedAt: 2 },
        diffs: [{ path: 'dc.keyboard', op: 'changed', before: 'fr', after: 'en', category: 'dc' }],
      });
      expect(poller.getEndpointDrift('e1').diffs).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('driftTick : les écarts exclus ne sont PAS journalisés (disparaissent au tick)', async () => {
    vi.useFakeTimers();
    let dc: Record<string, unknown> = { keyboard: 'fr', console: 'fr' };
    const { poller, store, dir } = makeCtx(src(() => dc, () => []), { exclusions: ['dc.keyboard'] });
    try {
      const internals = poller as unknown as {
        states: Map<string, { rt: EndpointRuntime; lastVms: unknown[] }>;
        driftTick(st: unknown, now: number): Promise<void>;
      };
      const st = internals.states.get('e1')!;
      const t0 = new Date('2026-12-21T10:00:00Z').getTime();
      vi.setSystemTime(new Date(t0));
      await internals.driftTick(st, t0); // baseline auto
      vi.setSystemTime(new Date(t0 + 7 * 3_600_000)); // > 6 h → tick
      dc = { keyboard: 'en', console: 'en' };
      await internals.driftTick(st, t0 + 7 * 3_600_000);
      const paths = store.load('e1').diffs.map((d) => d.path).sort();
      expect(paths).toEqual(['dc.console']); // dc.keyboard exclu — jamais journalisé
    } finally {
      rmSync(dir, { recursive: true, force: true });
      vi.useRealTimers();
    }
  });

  it('acceptDriftPaths : valeur actuelle posée dans la référence + écart retiré du journal + journal « accepté »', async () => {
    vi.useFakeTimers();
    let dc: Record<string, unknown> = { keyboard: 'fr' };
    const dir = mkdtempSync(path.join(tmpdir(), 'drift-drfc-'));
    const accepts = new DriftAcceptJournal(new JsonDocStore(dir, logger), logger);
    const { poller, store } = makeCtx(src(() => dc, () => []), { accepts });
    try {
      vi.setSystemTime(new Date('2026-12-21T10:00:00Z'));
      const r1 = await poller.takeDriftSnapshot('e1'); // baseline auto (keyboard fr)
      expect(r1.ok).toBe(true);
      vi.setSystemTime(new Date('2026-12-21T12:00:00Z'));
      dc = { keyboard: 'en' };
      const r2 = await poller.takeDriftSnapshot('e1'); // écart dc.keyboard
      expect(r2.diffCount).toBe(1);

      vi.setSystemTime(new Date('2026-12-21T13:00:00Z'));
      const r3 = await poller.acceptDriftPaths('e1', ['dc.keyboard'], { id: 'u1', username: 'alice' }, 'clavier EN voulu');
      expect(r3.ok).toBe(true);
      expect(r3.applied).toEqual(['dc.keyboard']);
      expect(r3.message).toContain('1 écart(s) accepté(s)');

      const st = store.load('e1');
      expect(st.diffs).toHaveLength(0); // retiré du journal immédiatement
      expect((st.baseline?.categories.dc as { keyboard: string }).keyboard).toBe('en'); // référence évolutive
      expect(st.baselineAt).toBe(new Date('2026-12-21T13:00:00Z').getTime());

      // Journal « accepté » (auteur + commentaire + paths).
      const events = accepts.list();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ endpointId: 'e1', actorId: 'u1', username: 'alice', comment: 'clavier EN voulu', paths: ['dc.keyboard'], applied: ['dc.keyboard'] });

      // Le même snapshot → plus d'écart (la référence a la valeur actuelle).
      const r4 = await poller.takeDriftSnapshot('e1');
      expect(r4.diffCount).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      vi.useRealTimers();
    }
  });

  it('acceptDriftPaths : chemin non résolvable → skipped tracé (référence intacte)', async () => {
    const { poller, store, dir } = makeCtx(src(() => ({ keyboard: 'fr' }), () => []));
    try {
      store.save('e1', {
        baselineAt: 1,
        baseline: { categories: { dc: { keyboard: 'fr' } }, collectedAt: 1 },
        lastSnapshotAt: 2,
        lastSnapshot: { categories: { dc: { keyboard: 'fr' } }, collectedAt: 2 },
        diffs: [],
      });
      const r = await poller.acceptDriftPaths('e1', ['vm.999.cores'], { id: 'u1', username: 'alice' }, null);
      expect(r.ok).toBe(true);
      expect(r.applied).toEqual([]);
      expect(r.skipped).toHaveLength(1);
      expect(store.load('e1').baseline).toMatchObject({ categories: { dc: { keyboard: 'fr' } } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('acceptDriftPaths : endpoint inconnu / sans référence → ok:false', async () => {
    const { poller, dir } = makeCtx(src(() => ({ keyboard: 'fr' }), () => []));
    try {
      const inconnu = await poller.acceptDriftPaths('inconnu', ['dc.keyboard'], { id: 'u1', username: 'a' }, null);
      expect(inconnu.ok).toBe(false);
      expect(inconnu.message).toContain('inconnu');
      const sansRef = await poller.acceptDriftPaths('e1', ['dc.keyboard'], { id: 'u1', username: 'a' }, null);
      expect(sansRef.ok).toBe(false);
      expect(sansRef.message).toContain('baseline');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Poller config-drift DRF-E1 — journal d\'événements (D6) + timeline critiques (D8) + double écriture accepted (plan 52)', () => {
  const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

  /** Source minimale : seule la catégorie `dc` (/cluster/options) répond. */
  function dcSource(getDc: () => Record<string, unknown>): DataSource {
    return {
      getPveJson: async (p: string) => (p === '/cluster/options' ? getDc() : null),
      getVmConfig: async () => null,
    } as unknown as DataSource;
  }

  function makeCtx(source: DataSource) {
    const dir = mkdtempSync(path.join(tmpdir(), 'drift-dre1-'));
    const store = new ConfigDriftStore(dir, logger);
    store.init();
    // Journal d'événements RÉEL (même dossier que le store — layout production
    // data/config-drift/) ; timeline + journal d'acceptations MOCKÉS (vi.fn).
    const events = new DriftEventJournal(dir, logger);
    const timelineAppend = vi.fn();
    const acceptsAppend = vi.fn();
    const rt: EndpointRuntime = { id: 'e1', name: 'e1', url: '', source, sites: [] };
    const ctx = {
      endpoints: [rt],
      config: { health: DEFAULT_HEALTH_CONFIG, audit: DEFAULT_AUDIT_CONFIG },
      configDrift: store,
      driftEvents: events,
      timeline: { append: timelineAppend },
      driftAccepts: { append: acceptsAppend },
      driftConfig: { getIntervalMs: () => 6 * 3_600_000, getExclusions: () => [] } as unknown as DriftConfigStore,
      logger,
    } as unknown as AppContext;
    return { poller: new Poller(ctx, {} as AppContext['hub']), store, events, timelineAppend, acceptsAppend, dir };
  }

  it('appeared/resolved : écart apparu → événement appeared ; retour baseline → resolved (t = instantané)', async () => {
    vi.useFakeTimers();
    let dc: Record<string, unknown> = { keyboard: 'fr' };
    const c = makeCtx(dcSource(() => dc));
    try {
      vi.setSystemTime(new Date('2026-12-27T10:00:00Z'));
      await c.poller.takeDriftSnapshot('e1'); // baseline auto — AUCUN événement
      expect(c.events.list('e1')).toEqual([]);

      vi.setSystemTime(new Date('2026-12-27T12:00:00Z'));
      dc = { keyboard: 'en' };
      await c.poller.takeDriftSnapshot('e1');
      const appeared = c.events.list('e1');
      expect(appeared).toHaveLength(1);
      expect(appeared[0]).toMatchObject({
        type: 'appeared',
        path: 'dc.keyboard',
        category: 'dc',
        op: 'changed',
        before: 'fr',
        after: 'en',
        t: new Date('2026-12-27T12:00:00Z').getTime(),
      });

      vi.setSystemTime(new Date('2026-12-27T14:00:00Z'));
      dc = { keyboard: 'fr' };
      await c.poller.takeDriftSnapshot('e1');
      const all = c.events.list('e1'); // tri DESC
      expect(all).toHaveLength(2);
      expect(all[0]).toMatchObject({ type: 'resolved', path: 'dc.keyboard', before: 'fr', after: 'en' });
      expect(all[1]).toMatchObject({ type: 'appeared' });
    } finally {
      rmSync(c.dir, { recursive: true, force: true });
      vi.useRealTimers();
    }
  });

  it('D8 — timeline : CRITIQUES SEULS (dc ≠ keyboard) appeared + resolved ; low → journal sans timeline', async () => {
    vi.useFakeTimers();
    let dc: Record<string, unknown> = { mailentry: 'a' };
    const c = makeCtx(dcSource(() => dc));
    try {
      vi.setSystemTime(new Date('2026-12-27T10:00:00Z'));
      await c.poller.takeDriftSnapshot('e1'); // baseline
      expect(c.timelineAppend).not.toHaveBeenCalled();

      vi.setSystemTime(new Date('2026-12-27T11:00:00Z'));
      dc = { mailentry: 'b' }; // dc hors keyboard → CRIT (driftSeverity)
      await c.poller.takeDriftSnapshot('e1');
      expect(c.timelineAppend).toHaveBeenCalledTimes(1);
      expect(c.timelineAppend).toHaveBeenCalledWith({
        t: new Date('2026-12-27T11:00:00Z').getTime(),
        kind: 'drift',
        endpointId: 'e1',
        driftPath: 'dc.mailentry',
        driftEvent: 'appeared',
      });

      vi.setSystemTime(new Date('2026-12-27T12:00:00Z'));
      dc = { mailentry: 'a' };
      await c.poller.takeDriftSnapshot('e1');
      expect(c.timelineAppend).toHaveBeenCalledTimes(2);
      expect(c.timelineAppend).toHaveBeenLastCalledWith({
        t: new Date('2026-12-27T12:00:00Z').getTime(),
        kind: 'drift',
        endpointId: 'e1',
        driftPath: 'dc.mailentry',
        driftEvent: 'resolved',
      });

      // LOW (dc.keyboard ajouté) → événement au JOURNAL, PAS de timeline.
      vi.setSystemTime(new Date('2026-12-27T13:00:00Z'));
      dc = { mailentry: 'a', keyboard: 'fr' };
      await c.poller.takeDriftSnapshot('e1');
      expect(c.timelineAppend).toHaveBeenCalledTimes(2);
      expect(c.events.list('e1', { type: 'appeared' }).some((e) => e.path === 'dc.keyboard')).toBe(true);
    } finally {
      rmSync(c.dir, { recursive: true, force: true });
      vi.useRealTimers();
    }
  });

  it('accepted : DOUBLE écriture — DriftAcceptJournal (inchangé) + journal événements (auteur + commentaire)', async () => {
    vi.useFakeTimers();
    let dc: Record<string, unknown> = { keyboard: 'fr' };
    const c = makeCtx(dcSource(() => dc));
    try {
      vi.setSystemTime(new Date('2026-12-27T10:00:00Z'));
      await c.poller.takeDriftSnapshot('e1'); // baseline
      vi.setSystemTime(new Date('2026-12-27T11:00:00Z'));
      dc = { keyboard: 'en' };
      await c.poller.takeDriftSnapshot('e1'); // écart apparu

      vi.setSystemTime(new Date('2026-12-27T12:00:00Z'));
      const r = await c.poller.acceptDriftPaths('e1', ['dc.keyboard'], { id: 'u1', username: 'admin' }, 'changement voulu');
      expect(r.ok).toBe(true);
      // Journal legacy (INCHANGÉ — compat rollback) :
      expect(c.acceptsAppend).toHaveBeenCalledTimes(1);
      expect(c.acceptsAppend).toHaveBeenCalledWith(
        expect.objectContaining({ endpointId: 'e1', username: 'admin', comment: 'changement voulu' }),
      );
      // Journal d'événements : événement `accepted` avec métadonnées de l'écart.
      const accepted = c.events.list('e1', { type: 'accepted' });
      expect(accepted).toHaveLength(1);
      expect(accepted[0]).toMatchObject({
        type: 'accepted',
        path: 'dc.keyboard',
        category: 'dc',
        op: 'changed',
        before: 'fr',
        after: 'en',
        author: 'admin',
        comment: 'changement voulu',
        t: new Date('2026-12-27T12:00:00Z').getTime(),
      });
    } finally {
      rmSync(c.dir, { recursive: true, force: true });
      vi.useRealTimers();
    }
  });

  it('ctx SANS journal/timeline (mocks) → takeDriftSnapshot + acceptDriftPaths fonctionnent (optionnels)', async () => {
    vi.useFakeTimers();
    const dir = mkdtempSync(path.join(tmpdir(), 'drift-dre1-nomock-'));
    const store = new ConfigDriftStore(dir, logger);
    store.init();
    let dc: Record<string, unknown> = { keyboard: 'fr' };
    const rt: EndpointRuntime = { id: 'e1', name: 'e1', url: '', source: dcSource(() => dc), sites: [] };
    const ctx = {
      endpoints: [rt],
      config: { health: DEFAULT_HEALTH_CONFIG, audit: DEFAULT_AUDIT_CONFIG },
      configDrift: store,
      driftConfig: { getIntervalMs: () => 6 * 3_600_000, getExclusions: () => [] } as unknown as DriftConfigStore,
      logger,
    } as unknown as AppContext;
    const poller = new Poller(ctx, {} as AppContext['hub']);
    try {
      vi.setSystemTime(new Date('2026-12-27T10:00:00Z'));
      await poller.takeDriftSnapshot('e1');
      vi.setSystemTime(new Date('2026-12-27T11:00:00Z'));
      dc = { keyboard: 'en' };
      await poller.takeDriftSnapshot('e1');
      const r = await poller.acceptDriftPaths('e1', ['dc.keyboard'], { id: 'u1', username: 'a' }, null);
      expect(r.ok).toBe(true);
      expect(store.load('e1').diffs).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      vi.useRealTimers();
    }
  });
});

describe('Poller config-drift DRF-E2 — marquage « planifié » (fenêtres de maintenance, plan 52)', () => {
  const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

  /** Source minimale : seule la catégorie `dc` (/cluster/options) répond. */
  function dcSource(getDc: () => Record<string, unknown>): DataSource {
    return {
      getPveJson: async (p: string) => (p === '/cluster/options' ? getDc() : null),
      getVmConfig: async () => null,
    } as unknown as DataSource;
  }

  /** Fenêtre « cluster » par défaut : [09:00, 11:30) du 27/12/2026 (epoch ms). */
  const win = (over: Partial<MaintenanceWindow> = {}): MaintenanceWindow => ({
    id: 'w1',
    scope: 'cluster',
    endpointId: 'e1',
    start: new Date('2026-12-27T09:00:00Z').getTime(),
    end: new Date('2026-12-27T11:30:00Z').getTime(),
    motif: 'changement approuvé',
    author: 'admin',
    effects: { alarms: 'muted', drift: 'planned', statusPage: 'banner' },
    ...over,
  });

  function makeCtx(
    source: DataSource,
    getWindows?: () => MaintenanceWindow[],
    auditAppend?: (actor: { id: string; username: string }, action: string, target: string, details?: Record<string, unknown>) => void,
    storeOverride?: ConfigDriftStore,
  ) {
    const dir = mkdtempSync(path.join(tmpdir(), 'drift-dre2-'));
    const store = storeOverride ?? new ConfigDriftStore(dir, logger);
    if (!storeOverride) store.init();
    const rt: EndpointRuntime = { id: 'e1', name: 'e1', url: '', source, sites: [] };
    const ctx = {
      endpoints: [rt],
      config: { health: DEFAULT_HEALTH_CONFIG, audit: DEFAULT_AUDIT_CONFIG },
      configDrift: store,
      // Fenêtres de maintenance (mock — le poller ne fait que `list()`).
      ...(getWindows != null ? { maintenance: { list: getWindows } } : {}),
      // Plan 71 — audit (acceptation auto `config-drift.auto-accept`).
      ...(auditAppend != null ? { auth: { audit: { append: auditAppend } } } : {}),
      driftConfig: { getIntervalMs: () => 6 * 3_600_000, getExclusions: () => [] } as unknown as DriftConfigStore,
      logger,
    } as unknown as AppContext;
    return { poller: new Poller(ctx, {} as AppContext['hub']), store, dir };
  }

  it('écart observé DANS une fenêtre active (cluster, même endpoint) → planned:true persisté', async () => {
    vi.useFakeTimers();
    let dc: Record<string, unknown> = { keyboard: 'fr' };
    const c = makeCtx(dcSource(() => dc), () => [win()]);
    try {
      vi.setSystemTime(new Date('2026-12-27T10:00:00Z'));
      await c.poller.takeDriftSnapshot('e1'); // baseline (fenêtre active, aucun écart)
      vi.setSystemTime(new Date('2026-12-27T11:00:00Z'));
      dc = { keyboard: 'en' };
      await c.poller.takeDriftSnapshot('e1'); // écart firstSeenAt = 11:00 ∈ [09:00, 11:30)
      const diffs = c.store.load('e1').diffs;
      expect(diffs).toHaveLength(1);
      expect(diffs[0]!.planned).toBe(true);
    } finally {
      rmSync(c.dir, { recursive: true, force: true });
      vi.useRealTimers();
    }
  });

  it('endpoint différent (fenêtre e2) → JAMAIS marqué (périmètre endpoint)', async () => {
    vi.useFakeTimers();
    let dc: Record<string, unknown> = { keyboard: 'fr' };
    const c = makeCtx(dcSource(() => dc), () => [win({ endpointId: 'e2' })]);
    try {
      vi.setSystemTime(new Date('2026-12-27T10:00:00Z'));
      await c.poller.takeDriftSnapshot('e1');
      vi.setSystemTime(new Date('2026-12-27T11:00:00Z'));
      dc = { keyboard: 'en' };
      await c.poller.takeDriftSnapshot('e1');
      expect(c.store.load('e1').diffs[0]!.planned).toBeFalsy();
    } finally {
      rmSync(c.dir, { recursive: true, force: true });
      vi.useRealTimers();
    }
  });

  it('SANS maintenance (ctx sans store) → aucune marque (non-régression : décompte identique)', async () => {
    vi.useFakeTimers();
    let dc: Record<string, unknown> = { keyboard: 'fr' };
    const c = makeCtx(dcSource(() => dc)); // pas de ctx.maintenance
    try {
      vi.setSystemTime(new Date('2026-12-27T10:00:00Z'));
      await c.poller.takeDriftSnapshot('e1');
      vi.setSystemTime(new Date('2026-12-27T11:00:00Z'));
      dc = { keyboard: 'en' };
      await c.poller.takeDriftSnapshot('e1');
      const diffs = c.store.load('e1').diffs;
      expect(diffs).toHaveLength(1);
      expect(diffs[0]!.planned).toBeFalsy(); // métrique config_drift compte cet écart
    } finally {
      rmSync(c.dir, { recursive: true, force: true });
      vi.useRealTimers();
    }
  });

  it('fenêtre EXPIRÉE entre deux ticks → marque EXISTANTE retirée (écart redevient compté)', async () => {
    vi.useFakeTimers();
    let dc: Record<string, unknown> = { keyboard: 'fr' };
    let windows: MaintenanceWindow[] = [win()]; // [09:00, 11:30)
    const c = makeCtx(dcSource(() => dc), () => windows);
    try {
      vi.setSystemTime(new Date('2026-12-27T10:00:00Z'));
      await c.poller.takeDriftSnapshot('e1'); // baseline
      vi.setSystemTime(new Date('2026-12-27T11:00:00Z'));
      dc = { keyboard: 'en' };
      await c.poller.takeDriftSnapshot('e1'); // écart dans la fenêtre → planned
      expect(c.store.load('e1').diffs[0]!.planned).toBe(true);
      // Fenêtre expirée (fin < now) au tick suivant → marque retirée.
      windows = [win({ start: new Date('2026-12-27T08:00:00Z').getTime(), end: new Date('2026-12-27T10:30:00Z').getTime() })];
      vi.setSystemTime(new Date('2026-12-27T12:00:00Z'));
      await c.poller.takeDriftSnapshot('e1'); // écart toujours présent (dc inchangé)
      const diffs = c.store.load('e1').diffs;
      expect(diffs).toHaveLength(1); // l'écart persiste (toujours un écart vs baseline)
      // …mais redevient COMPTÉ par la métrique (filtre `planned !== true` —
      // undefined/false/ne compte pas). La marque est recalculée à chaque
      // tick par markPlannedDiffs (driftMergeDiffs ne la propage pas — pas
      // de marque périmée si la fenêtre expire).
      expect(diffs[0]!.planned).toBeFalsy();
    } finally {
      rmSync(c.dir, { recursive: true, force: true });
      vi.useRealTimers();
    }
  });

  // --- Plan 71 (DRF-V2/E2(b)) — acceptation STRICTE auto en fin de fenêtre ---

  it('fenêtre planned TERMINÉE → écarts firstSeenAt ∈ fenêtre acceptés (baseline réécrite, journal vidé) + audit dédié + historique PRÉSERVÉ', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T09:30:00Z')); // processStartedAt = 09:30 (fenêtre active)
    let dc: Record<string, unknown> = { keyboard: 'fr' };
    const audits: Array<{ action: string; details?: Record<string, unknown> }> = [];
    const c = makeCtx(dcSource(() => dc), () => [win()], (_actor, action, _target, details) => audits.push({ action, details }));
    try {
      await c.poller.takeDriftSnapshot('e1'); // baseline 09:30 (snapshot #1)
      vi.setSystemTime(new Date('2026-12-27T11:00:00Z'));
      dc = { keyboard: 'en' };
      await c.poller.takeDriftSnapshot('e1'); // écart firstSeenAt 11:00 ∈ [09:00, 11:30) (snapshot #2)
      expect(c.store.load('e1').diffs[0]!.planned).toBe(true);
      // Fenêtre terminée à 11:30 — driftTick à 11:31 (collecte gated par l'intervalle
      // 6 h : le hook d'acceptation tourne AVANT le gate).
      const internals = c.poller as unknown as { states: Map<string, unknown>; driftTick(st: unknown, now: number): Promise<void> };
      await internals.driftTick(internals.states.get('e1'), new Date('2026-12-27T11:31:00Z').getTime());
      const st = c.store.load('e1');
      expect(st.diffs).toHaveLength(0); // accepté → retiré du journal
      expect(st.baseline?.categories.dc).toMatchObject({ keyboard: 'en' }); // baseline réécrite
      expect(st.snapshots).toHaveLength(2); // historique PRÉSERVÉ (régression E1)
      const auto = audits.find((a) => a.action === 'config-drift.auto-accept');
      expect(auto).toBeDefined();
      expect(auto!.details).toMatchObject({ applied: 1 });
    } finally {
      rmSync(c.dir, { recursive: true, force: true });
      vi.useRealTimers();
    }
  });

  it('idempotence : deux driftTicks après la fenêtre → UNE seule acceptation (Set windowId)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T09:30:00Z'));
    let dc: Record<string, unknown> = { keyboard: 'fr' };
    const audits: string[] = [];
    const c = makeCtx(dcSource(() => dc), () => [win()], (_a, action) => audits.push(action));
    try {
      await c.poller.takeDriftSnapshot('e1');
      vi.setSystemTime(new Date('2026-12-27T11:00:00Z'));
      dc = { keyboard: 'en' };
      await c.poller.takeDriftSnapshot('e1');
      const internals = c.poller as unknown as { states: Map<string, unknown>; driftTick(st: unknown, now: number): Promise<void> };
      const st = internals.states.get('e1');
      await internals.driftTick(st, new Date('2026-12-27T11:31:00Z').getTime());
      await internals.driftTick(st, new Date('2026-12-27T11:32:00Z').getTime());
      expect(audits.filter((a) => a === 'config-drift.auto-accept')).toHaveLength(1);
    } finally {
      rmSync(c.dir, { recursive: true, force: true });
      vi.useRealTimers();
    }
  });

  it('fenêtre SANS effet drift:planned → JAMAIS d’acceptation (strict — garde défensive : le serveur pose toujours le triple, l’engine filtre quand même)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T09:30:00Z'));
    let dc: Record<string, unknown> = { keyboard: 'fr' };
    const audits: string[] = [];
    const c = makeCtx(
      dcSource(() => dc),
      // Le modèle actuel pose TOUJOURS le triple (MaintenanceInput sans effects) —
      // cast pour exercer la garde défensive `effects?.drift === 'planned'`.
      () => [win({ effects: { alarms: 'muted' } as unknown as MaintenanceWindow['effects'] })],
      (_a, action) => audits.push(action),
    );
    try {
      await c.poller.takeDriftSnapshot('e1');
      vi.setSystemTime(new Date('2026-12-27T11:00:00Z'));
      dc = { keyboard: 'en' };
      await c.poller.takeDriftSnapshot('e1');
      const internals = c.poller as unknown as { states: Map<string, unknown>; driftTick(st: unknown, now: number): Promise<void> };
      await internals.driftTick(internals.states.get('e1'), new Date('2026-12-27T11:31:00Z').getTime());
      expect(c.store.load('e1').diffs).toHaveLength(1); // l'écart RESTE (humain)
      expect(audits).not.toContain('config-drift.auto-accept');
    } finally {
      rmSync(c.dir, { recursive: true, force: true });
      vi.useRealTimers();
    }
  });

  it('écart HORS fenêtre (firstSeenAt après la fin) → reste humain (pas d’acceptation)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T09:30:00Z'));
    let dc: Record<string, unknown> = { keyboard: 'fr' };
    const audits: string[] = [];
    const c = makeCtx(dcSource(() => dc), () => [win()], (_a, action) => audits.push(action));
    try {
      await c.poller.takeDriftSnapshot('e1'); // baseline 09:30
      vi.setSystemTime(new Date('2026-12-27T11:45:00Z')); // fenêtre terminée (11:30)
      dc = { keyboard: 'en' };
      await c.poller.takeDriftSnapshot('e1'); // écart firstSeenAt 11:45 — HORS fenêtre, planned=false
      const internals = c.poller as unknown as { states: Map<string, unknown>; driftTick(st: unknown, now: number): Promise<void> };
      await internals.driftTick(internals.states.get('e1'), new Date('2026-12-27T11:46:00Z').getTime());
      const st = c.store.load('e1');
      expect(st.diffs).toHaveLength(1); // reste pour un humain
      expect(st.diffs[0]!.planned).toBeFalsy();
      expect(audits).not.toContain('config-drift.auto-accept');
    } finally {
      rmSync(c.dir, { recursive: true, force: true });
      vi.useRealTimers();
    }
  });

  it('fenêtre terminée AVANT le démarrage du process → PAS d’acceptation rétroactive (borne = instantation)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T10:00:00Z'));
    let dc: Record<string, unknown> = { keyboard: 'fr' };
    const audits1: string[] = [];
    const c = makeCtx(dcSource(() => dc), () => [win()], (_a, action) => audits1.push(action));
    try {
      await c.poller.takeDriftSnapshot('e1'); // baseline 10:00
      vi.setSystemTime(new Date('2026-12-27T11:00:00Z'));
      dc = { keyboard: 'en' };
      await c.poller.takeDriftSnapshot('e1'); // écart planned 11:00
      expect(c.store.load('e1').diffs[0]!.planned).toBe(true);
      // NOUVEAU process à 12:00 (fenêtre terminée à 11:30), MÊME store.
      vi.setSystemTime(new Date('2026-12-27T12:00:00Z'));
      const audits2: string[] = [];
      const c2 = makeCtx(dcSource(() => dc), () => [win()], (_a, action) => audits2.push(action), c.store);
      const internals = c2.poller as unknown as { states: Map<string, unknown>; driftTick(st: unknown, now: number): Promise<void> };
      await internals.driftTick(internals.states.get('e1'), new Date('2026-12-27T12:01:00Z').getTime());
      expect(c2.store.load('e1').diffs).toHaveLength(1); // PAS accepté rétroactivement
      expect(audits2).not.toContain('config-drift.auto-accept');
      rmSync(c2.dir, { recursive: true, force: true });
    } finally {
      rmSync(c.dir, { recursive: true, force: true });
      vi.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------------------
// INF-E (plan 54 — D9) : getInfluxBackupAgeHours — âge max (h) des groupes
// actifs (maillon faible), null = noData (désactivé / jamais de réussite)
// ---------------------------------------------------------------------------

describe('Poller.getInfluxBackupAgeHours (INF-E plan 54 — D9)', () => {
  const NOW = Date.parse('2026-12-28T12:00:00Z');
  const hoursAgo = (h: number): string => new Date(NOW - h * 3_600_000).toISOString();

  function makePollerWith(
    backups: Array<Record<string, unknown>>,
    over: { cfgEnabled?: boolean; policies?: Array<Record<string, unknown>>; noArchiver?: boolean } = {},
  ): Poller {
    const ctx = {
      endpoints: [],
      influxBackupStore: { get: () => ({ enabled: over.cfgEnabled ?? true, intervalHours: 24, keepPerDb: 7 }) },
      influxBackupPolicy: { get: () => over.policies ?? [] },
      archiver: over.noArchiver ? undefined : { listBackups: () => backups },
    } as unknown as AppContext;
    return new Poller(ctx, {} as AppContext['hub']);
  }

  const auto = (db: string, ageH: number, endpointId?: string): Record<string, unknown> => ({
    file: `backup-${db}-${ageH}h.zip`,
    db,
    createdAt: hoursAgo(ageH),
    size: 1,
    tables: 1,
    rows: 1,
    tableList: [],
    auto: true,
    ...(endpointId ? { endpointId } : {}),
  });

  it('maillon faible : max des dernières réussites PAR GROUPE (manuelles exclues, doublons → plus récente)', () => {
    const p = makePollerWith([
      auto('raw', 2),
      auto('raw', 50), // plus ancienne du MÊME groupe → écrasée par la récente (2 h)
      auto('consolidated', 30),
      { ...auto('rrd', 1), auto: undefined }, // manuelle → hors métrique
    ]);
    expect(p.getInfluxBackupAgeHours(NOW)).toBe(30);
  });

  it('shards : groupes par (endpointId, db) — la dernière réussite la plus vieille gagne', () => {
    const p = makePollerWith([auto('raw', 3), auto('raw', 40, 'ep-a')]);
    expect(p.getInfluxBackupAgeHours(NOW)).toBe(40);
  });

  it('désactivé (enabled:false — interrupteur maître) → null (noData)', () => {
    const p = makePollerWith([auto('raw', 50)], { cfgEnabled: false });
    expect(p.getInfluxBackupAgeHours(NOW)).toBeNull();
  });

  it('jamais de réussite auto / archiver absent → null (noData)', () => {
    expect(makePollerWith([]).getInfluxBackupAgeHours(NOW)).toBeNull();
    expect(makePollerWith([auto('raw', 5)], { noArchiver: true }).getInfluxBackupAgeHours(NOW)).toBeNull();
  });

  it('politique enabled:false → groupe EXCLU du maillon faible', () => {
    const p = makePollerWith([auto('raw', 2), auto('consolidated', 50)], {
      policies: [{ db: 'consolidated', schedule: 'daily', time: '02:00', enabled: false }],
    });
    expect(p.getInfluxBackupAgeHours(NOW)).toBe(2);
  });
});

describe('getInfluxSourceSilentMin (INF-G plan 56)', () => {
  function mk(rows: (sql: string) => unknown, fail = false): Poller {
    const ctx = {
      endpoints: [],
      config: {
        mock: false,
        health: DEFAULT_HEALTH_CONFIG,
        audit: DEFAULT_AUDIT_CONFIG,
        influx: { rawDb: 'raw' },
      },
      influx: {
        enabled: true,
        querySql: async (_db: string, sql: string) => {
          if (fail) throw new Error('down');
          return rows(sql);
        },
      },
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    } as unknown as AppContext;
    return new Poller(ctx, {} as AppContext['hub']);
  }

  it('max PAR TABLE de raw : le plus récent gagne ; cache 5 min ; erreur → null', async () => {
    const now = Date.now();
    const recent = new Date(now - 3 * 60_000).toISOString();
    const old = new Date(now - 90 * 60_000).toISOString();
    const calls: string[] = [];
    const poller = mk((sql) => {
      calls.push(sql);
      // Format IOx réel de SHOW TABLES : 4 colonnes (la 1re = CATALOGUE, pas le
      // nom — piège corrigé en recette : Object.values(row)[0] donnait 'public').
      if (sql === 'SHOW TABLES') {
        return [
          { table_catalog: 'public', table_schema: 'iox', table_name: 'sensors', table_type: 'BASE TABLE' },
          { table_catalog: 'public', table_schema: 'iox', table_name: 'zfs', table_type: 'BASE TABLE' },
        ];
      }
      return [{ max: sql.includes('"sensors"') ? recent : old }];
    });
    expect(await poller.getInfluxSourceSilentMin(now)).toBeCloseTo(3, 1);
    expect(await poller.getInfluxSourceSilentMin(now + 1000)).toBeCloseTo(3, 1); // cache → aucune requête de plus
    expect(calls).toHaveLength(3); // SHOW TABLES + 2 tables
    // Table système IOx non interrogeable → échec individuel ignoré (l'autre
    // table donne la valeur) — piège recette : distinct_caches/views plantent.
    const partial = mk((sql) => {
      if (sql === 'SHOW TABLES') return [{ table_name: 'sensors' }, { table_name: 'distinct_caches' }];
      if (sql.includes('"distinct_caches"')) throw new Error('table not queryable');
      return [{ max: recent }];
    });
    expect(await partial.getInfluxSourceSilentMin(now)).toBeCloseTo(3, 1);
    // Horodatage IOx SANS suffixe de fuseau (stockage UTC) → forcé UTC — sans
    // ça Date.parse prend l'heure locale (+1 h en CET → faux « silence »).
    const noTz = mk((sql) => (sql === 'SHOW TABLES' ? [{ table_name: 'cpu' }] : [{ max: new Date(now - 10 * 60_000).toISOString().slice(0, -1) }]));
    expect(await noTz.getInfluxSourceSilentMin(now)).toBeCloseTo(10, 1);
    const failing = mk(() => [], true);
    expect(await failing.getInfluxSourceSilentMin(now + 10_000)).toBeNull();
    const empty = mk((sql) => (sql === 'SHOW TABLES' ? [{ name: 'sensors' }] : [{ max: null }]));
    expect(await empty.getInfluxSourceSilentMin(now + 20_000)).toBeNull();
  });
});
