import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AlarmsLivePayload, AlarmTarget, CephClusterPayload, CephPayload, MaintenanceWindow, MetricId, MultiDashboardSnapshot, VmSummary } from '@prox4u/shared';
import { emptyCephClusterPayload, emptyCephPayload } from '@prox4u/shared';
import type { Poller } from '../../core/poller.js';
import type { MaintenanceWindowStore } from '../maintenance/store.js';
import { AlarmEngine } from './engine.js';
import { NscaStore } from './store.js';

// Mock de l'envoi NSCA (pas de vrai daemon en test) — les trames sont capturées.
// R2 (ALM-A.2) : l'engine appelle sendNscaFrames (lot multi-trames) ; sendNsca
// reste mocké (routes « Tester »).
vi.mock('./nsca.js', () => ({
  sendNsca: vi.fn(async () => ({ ok: true, code: null, message: 'trame acceptée (mock)' })),
  sendNscaFrames: vi.fn(async () => ({ ok: true, code: null, message: 'trame acceptée (mock)' })),
  nscaTimeoutMs: vi.fn(() => 10_000),
}));
import { sendNscaFrames } from './nsca.js';
// Mock de la suppression Centreon (GitHub #20/#21) — contrôlée par test.
vi.mock('./provision.js', () => ({
  deleteCenteronService: vi.fn(async () => ({ status: 'deleted', message: 'service supprimé (mock)' })),
  countHostServices: vi.fn(async () => 0),
  deleteCenteronHost: vi.fn(async () => ({ status: 'deleted', message: 'hôte supprimé (mock)' })),
}));
import { countHostServices, deleteCenteronHost, deleteCenteronService } from './provision.js';

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

const sendNscaFramesMock = sendNscaFrames as unknown as { mock: { calls: unknown[][] } };
/**
 * Trames envoyées — R2 : le 2ᵉ argument de sendNscaFrames est un TABLEAU de
 * trames (lot multi-trames par destination) → on aplatit.
 */
function framesSent(): string[] {
  return sendNscaFramesMock.mock.calls.flatMap((c) => (c[1] as string[]) ?? []);
}

/**
 * Engine v2 (GitHub #5) : hystérésis de sortie, durée minimale de firing
 * (suppression), auto-résolution (clear de l'ack). Les trames coulent TOUJOURS
 * aux transitions réelles — l'anti-flapping est au niveau de la machine à états.
 */
describe('AlarmEngine v2 (hystérésis / suppression / ack)', () => {
  let dir: string;
  let store: NscaStore;
  let engine: AlarmEngine;
  /** Poller mock partagé — réutilisé par les engines secondaires (tests R7b). */
  let poller: Poller;
  let vm: VmSummary;
  let vms: VmSummary[];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-27T12:00:00Z'));
    dir = mkdtempSync(path.join(tmpdir(), 'nsca-engine-'));
    store = new NscaStore(path.join(dir, 'centreon-nsca.json'), logger);
    store.init();
    // Module actif, heartbeat/check hôte OFF (pas de trame périodique en test).
    store.setConfig({ enabled: true, okHeartbeatSeconds: 0, hostCheckSeconds: 0 });
    vm = { vmid: 100, name: 'vm-100', status: 'running', cpuPct: 10 } as unknown as VmSummary;
    vms = [vm];
    const multi = {
      endpoints: [{ id: 'e1', snapshot: { vms, nodes: [], cluster: { quorumState: null, qdevice: 'unknown' } } }],
    } as unknown as MultiDashboardSnapshot;
    poller = { getMulti: () => multi } as unknown as Poller;
    engine = new AlarmEngine(store, poller, dir, logger, 3_600_000);
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  function createRule(over: Record<string, unknown> = {}) {
    return store.createRule({
      name: 'CPU test',
      target: { kind: 'vm', endpointId: 'e1', vmid: 100, label: 'vm-100' },
      metric: 'cpu_pct',
      operator: '>',
      threshold: 90,
      confirmSeconds: 0,
      severity: 'crit',
      pollerId: 'linux',
      centreonHost: 'vm-100',
      centreonService: 'Prox4u-Alarm-CPU',
      messageTemplate: '{{vm}} CPU {{value}}%',
      active: true,
      recoveryThreshold: 80,
      suppressSeconds: 0,
      acknowledgedAt: null,
      acknowledgedBy: null,
      provisionStatus: 'ok',
      provisionMessage: '',
      lastSendState: null,
      lastSendMessage: '',
      lastAlarmAt: null,
      lastOkSendAt: null,
      lastOutput: '',
      currentState: 'ok',
      ...over,
    });
  }

  async function tickWithCpu(v: number, advanceMs = 15_000) {
    vm.cpuPct = v;
    vi.advanceTimersByTime(advanceMs);
    await engine.tick();
  }

  it('anti-flapping : oscillation autour du seuil → 1 seule alarme (critère d\'acceptation)', async () => {
    const rule = createRule(); // seuil 90, récupération 80
    for (const v of [95, 88, 93, 87, 96, 85]) await tickWithCpu(v);
    expect(framesSent()).toHaveLength(1); // une seule trame (l'alarme initiale)
    expect(framesSent()[0]).toContain('vm-100\tProx4u-Alarm-CPU\t2\t'); // code CRITICAL
    expect(store.ruleById(rule.id)!.currentState).toBe('crit'); // toujours en alarme
  });

  it('récupération hystérésis : valeur ≤ seuil de récupération → trame code 0', async () => {
    const rule = createRule();
    await tickWithCpu(95);
    expect(framesSent()).toHaveLength(1);
    await tickWithCpu(85); // zone morte (80 < 85 < 90) → pas de récup
    expect(framesSent()).toHaveLength(1);
    await tickWithCpu(75); // ≤ 80 → récupération
    expect(framesSent()).toHaveLength(2);
    expect(framesSent()[1]).toContain('\t0\t'); // code OK
    expect(store.ruleById(rule.id)!.currentState).toBe('ok');
  });

  it('sans hystérésis (recoveryThreshold null) : la même oscillation fait boucler', async () => {
    const rule = createRule({ recoveryThreshold: null });
    for (const v of [95, 88, 93]) await tickWithCpu(v);
    // 95 → ALARME · 88 → RÉCUP (88 < 90) · 93 → ALARME → boucle
    expect(framesSent()).toHaveLength(3);
    expect(store.ruleById(rule.id)!.currentState).toBe('crit');
  });

  it('durée minimale de firing (suppressSeconds) : pas de récupération avant la durée', async () => {
    const rule = createRule({ suppressSeconds: 300 });
    await tickWithCpu(95); // ALARME à T0
    expect(framesSent()).toHaveLength(1);
    await tickWithCpu(75, 60_000); // T0+60 s < 300 s → pas de récup
    expect(framesSent()).toHaveLength(1);
    expect(store.ruleById(rule.id)!.currentState).toBe('crit');
    await tickWithCpu(75, 300_000); // T0+360 s ≥ 300 s → récupération
    expect(framesSent()).toHaveLength(2);
    expect(store.ruleById(rule.id)!.currentState).toBe('ok');
  });

  it('auto-résolution : la récupération réinitialise l\'ack', async () => {
    const rule = createRule();
    await tickWithCpu(95); // ALARME
    store.updateRule(rule.id, { acknowledgedAt: Date.now(), acknowledgedBy: 'alice' });
    await tickWithCpu(75); // RÉCUP
    const r = store.ruleById(rule.id)!;
    expect(r.currentState).toBe('ok');
    expect(r.acknowledgedAt).toBeNull();
    expect(r.acknowledgedBy).toBeNull();
  });

  // --- R7b (ALM-C, plan 29) : fenêtres de maintenance S7 → sourdine NSCA ----

  it('R7b : fenêtre scope=vm active → AUCUNE trame (état gelé) ; fin de fenêtre → alarme réelle', async () => {
    const rule = createRule();
    const now = Date.now();
    const windows: MaintenanceWindow[] = [
      { id: 'w1', scope: 'vm', endpointId: 'e1', vmid: 100, start: now - 3_600_000, end: now + 3_600_000, motif: 'migration du stockage', author: 'alice', effects: { alarms: 'muted', drift: 'planned', statusPage: 'banner' } },
    ];
    const eng = new AlarmEngine(
      store, poller, dir, logger, 3_600_000,
      undefined, undefined, undefined, undefined,
      { list: () => windows } as unknown as MaintenanceWindowStore,
    );
    vm.cpuPct = 95;
    await eng.tick();
    expect(framesSent()).toHaveLength(0); // sourdine : aucune trame
    expect(store.ruleById(rule.id)!.currentState).toBe('ok'); // état gelé
    windows.length = 0; // fin de fenêtre
    await eng.tick();
    expect(framesSent()).toHaveLength(1);
    expect(framesSent()[0]).toContain('\t2\t'); // alarme CRITIQUE dès la sortie de fenêtre
    expect(store.ruleById(rule.id)!.currentState).toBe('crit');
  });

  it('R7b : fenêtre scope=rule → seule la règle visée est en sourdine', async () => {
    const r1 = createRule();
    const r2 = createRule({ name: 'CPU test 2', centreonService: 'Prox4u-Alarm-CPU-2' });
    const now = Date.now();
    const windows: MaintenanceWindow[] = [
      { id: 'w1', scope: 'rule', endpointId: 'e1', ruleId: r1.id, start: now - 3_600_000, end: now + 3_600_000, motif: 'test', author: 'alice', effects: { alarms: 'muted', drift: 'planned', statusPage: 'banner' } },
    ];
    const eng = new AlarmEngine(
      store, poller, dir, logger, 3_600_000,
      undefined, undefined, undefined, undefined,
      { list: () => windows } as unknown as MaintenanceWindowStore,
    );
    vm.cpuPct = 95;
    await eng.tick();
    expect(framesSent()).toHaveLength(1); // r2 (non couverte) alarme ; r1 en sourdine
    expect(framesSent()[0]).toContain('Prox4u-Alarm-CPU-2');
    expect(store.ruleById(r1.id)!.currentState).toBe('ok');
    expect(store.ruleById(r2.id)!.currentState).toBe('crit');
  });

  it('R7b : fenêtre scope=tag → couvre la VM si elle porte le tag (résolu depuis le snapshot)', async () => {
    vm.tags = ['prod'];
    const rule = createRule();
    const now = Date.now();
    const windows: MaintenanceWindow[] = [
      { id: 'w1', scope: 'tag', endpointId: 'e1', tag: 'prod', start: now - 3_600_000, end: now + 3_600_000, motif: 'test', author: 'alice', effects: { alarms: 'muted', drift: 'planned', statusPage: 'banner' } },
    ];
    const eng = new AlarmEngine(
      store, poller, dir, logger, 3_600_000,
      undefined, undefined, undefined, undefined,
      { list: () => windows } as unknown as MaintenanceWindowStore,
    );
    vm.cpuPct = 95;
    await eng.tick();
    expect(framesSent()).toHaveLength(0); // la VM porte « prod » → en sourdine
    expect(store.ruleById(rule.id)!.currentState).toBe('ok');
  });

  it('valeur null (VM absente du snapshot) → pas de transition', async () => {
    const rule = createRule();
    vms.length = 0; // VM disparue du snapshot
    await engine.tick();
    expect(framesSent()).toHaveLength(0);
    expect(store.ruleById(rule.id)!.currentState).toBe('ok');
  });
});

// ---------------------------------------------------------------------------
// Métriques capteurs (GitHub #4) — source InfluxDB raw (node-sensors),
// seuil effectif perso ≤ firmware, cycle alarme → récupération.
// ---------------------------------------------------------------------------

describe('AlarmEngine — règles capteurs (GitHub #4)', () => {
  let dir: string;
  let store: NscaStore;
  let engine: AlarmEngine;
  let sensorData: import('@prox4u/shared').SensorAlarmData;
  let thresholds: Record<string, number>;
  let sensorFetchCount = 0;

  beforeEach(() => {
    sensorFetchCount = 0;
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-27T12:00:00Z'));
    dir = mkdtempSync(path.join(tmpdir(), 'nsca-engine-sensor-'));
    store = new NscaStore(path.join(dir, 'centreon-nsca.json'), logger);
    store.init();
    store.setConfig({ enabled: true, okHeartbeatSeconds: 0, hostCheckSeconds: 0 });
    // Données capteurs : disque /dev/sda (SMART) + capteur amdgpu mem + unités.
    sensorData = {
      smart: [{ node: 'proxmox1', device: '/dev/sda', model: 'WDC', serialNo: null, healthOk: true, tempC: 35, powerOnHours: null, powerCycleCount: null, reallocatedSectors: null, pendingSectors: null, uncorrectableSectors: null, udmaCrcErrors: null, percentageUsed: null, availableSpare: null, criticalWarning: null, lastSeen: 1 }],
      sensors: [{ node: 'proxmox1', chip: 'amdgpu-pci-2300', feature: 'mem', tempInput: 70, tempCrit: 110, fanInput: null, inInput: null, lastSeen: 1 }],
      zfs: [],
      zfsPools: [{ node: 'proxmox1', arcHits: null, arcMisses: null, arcSize: null, arcCacheSize: null, poolName: 'rpool', poolState: 'ONLINE', poolSize: null, poolAllocated: null, poolFree: null, lastSeen: 1 }],
      failedUnits: [],
      units: [{ node: 'proxmox1', name: 'pve-firewall.service', active: 'active', sub: 'running', load: 'loaded', lastSeen: 1 }],
    };
    thresholds = {};
    const multi = {
      endpoints: [{ id: 'e1', snapshot: { vms: [], nodes: [{ node: 'proxmox1', online: true }], cluster: { quorumState: null, qdevice: 'unknown' } } }],
    } as unknown as MultiDashboardSnapshot;
    const poller = { getMulti: () => multi } as unknown as Poller;
    engine = new AlarmEngine(
      store,
      poller,
      dir,
      logger,
      3_600_000,
      async () => { sensorFetchCount += 1; return sensorData; },
      () => thresholds,
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  function createSensorRule(over: Record<string, unknown> = {}) {
    return store.createRule({
      name: 'SMART test',
      target: { kind: 'node', endpointId: 'e1', node: 'proxmox1', device: '/dev/sda', label: 'proxmox1 / /dev/sda' },
      metric: 'smart_temp_c',
      operator: '>',
      threshold: 80,
      confirmSeconds: 0,
      severity: 'crit',
      pollerId: 'linux',
      centreonHost: 'proxmox1',
      centreonService: 'Prox4u-Alarm-SMART-TEMP',
      messageTemplate: '{{vm}} SMART {{value}}°C (seuil {{threshold}})',
      active: true,
      recoveryThreshold: null,
      suppressSeconds: 0,
      acknowledgedAt: null,
      acknowledgedBy: null,
      provisionStatus: 'ok',
      provisionMessage: '',
      lastSendState: null,
      lastSendMessage: '',
      lastAlarmAt: null,
      lastOkSendAt: null,
      lastOutput: '',
      currentState: 'ok',
      ...over,
    });
  }

  it('cycle complet : température SMART > seuil → ALARME, puis < seuil → RÉCUP (critère d\'acceptation)', async () => {
    const rule = createSensorRule();
    sensorData.smart[0].tempC = 85; // > 80
    vi.advanceTimersByTime(15_000);
    await engine.tick();
    expect(framesSent()).toHaveLength(1);
    expect(framesSent()[0]).toContain('proxmox1\tProx4u-Alarm-SMART-TEMP\t2\t'); // CRITICAL
    expect(store.ruleById(rule.id)!.currentState).toBe('crit');
    sensorData.smart[0].tempC = 70; // < 80
    vi.advanceTimersByTime(15_000);
    await engine.tick();
    expect(framesSent()).toHaveLength(2);
    expect(framesSent()[1]).toContain('\t0\t'); // OK
    expect(store.ruleById(rule.id)!.currentState).toBe('ok');
  });

  it('smart_health : FAILED (0) avec op « = » seuil 0 → ALARME, PASSED (1) → RÉCUP', async () => {
    const rule = createSensorRule({
      name: 'SMART health',
      metric: 'smart_health',
      operator: '=',
      threshold: 0,
      centreonService: 'Prox4u-Alarm-SMART-HEALTH',
      messageTemplate: '{{vm}} SMART health = {{value}}',
    });
    sensorData.smart[0].healthOk = false;
    vi.advanceTimersByTime(15_000);
    await engine.tick();
    expect(framesSent()).toHaveLength(1);
    expect(framesSent()[0]).toContain('\t2\t');
    sensorData.smart[0].healthOk = true;
    vi.advanceTimersByTime(15_000);
    await engine.tick();
    expect(framesSent()).toHaveLength(2);
    expect(framesSent()[1]).toContain('\t0\t');
    expect(store.ruleById(rule.id)!.currentState).toBe('ok');
  });

  it('sensor_temp_c : le seuil EFFECTIF (perso ≤ firmware) prime sur le seuil de la règle', async () => {
    // Règle seuil 100, mais seuil perso = 85 → l'alarme suit le perso.
    const rule = createSensorRule({
      name: 'Sensor temp',
      metric: 'sensor_temp_c',
      threshold: 100,
      target: { kind: 'node', endpointId: 'e1', node: 'proxmox1', chip: 'amdgpu-pci-2300', feature: 'mem', label: 'proxmox1 / amdgpu-pci-2300/mem' },
      centreonService: 'Prox4u-Alarm-SENSOR-TEMP',
      messageTemplate: '{{vm}} {{metric}} {{value}} (seuil {{threshold}})',
    });
    thresholds['proxmox1/amdgpu-pci-2300/mem'] = 85;
    sensorData.sensors[0].tempInput = 90; // 85 < 90 < 100 → ALARME (seuil effectif 85)
    vi.advanceTimersByTime(15_000);
    await engine.tick();
    expect(framesSent()).toHaveLength(1);
    expect(framesSent()[0]).toContain('\t2\t');
    expect(framesSent()[0]).toContain('seuil 85'); // le message affiche le seuil EFFECTIF
    // sans seuil perso → seuil firmware (110) : 90 < 110 → pas d'alarme
    expect(store.ruleById(rule.id)!.currentState).toBe('crit');
    thresholds = {};
    sensorData.sensors[0].tempInput = 90;
    vi.advanceTimersByTime(15_000);
    await engine.tick(); // 90 < 110 → RÉCUP
    expect(framesSent()).toHaveLength(2);
    expect(framesSent()[1]).toContain('\t0\t');
  });

  it('systemd_unit_failed : unité échouée → ALARME, saine → RÉCUP ; unité inconnue → pas de transition (pas de faux OK)', async () => {
    const rule = createSensorRule({
      name: 'Unit systemd',
      metric: 'systemd_unit_failed',
      operator: '=',
      threshold: 0,
      target: { kind: 'node', endpointId: 'e1', node: 'proxmox1', unit: 'pve-firewall.service', label: 'proxmox1 / pve-firewall.service' },
      centreonService: 'Prox4u-Alarm-SYSTEMD-UNIT',
      messageTemplate: '{{vm}} unité {{metric}} = {{value}}',
    });
    // unité saine (connue, non échouée) → valeur 1 → pas d'alarme (op = 0)
    vi.advanceTimersByTime(15_000);
    await engine.tick();
    expect(framesSent()).toHaveLength(0);
    // unité échouée → valeur 0 → ALARME
    sensorData.failedUnits.push({ node: 'proxmox1', name: 'pve-firewall.service', active: 'failed', sub: 'failed', load: 'loaded', lastSeen: 1 });
    vi.advanceTimersByTime(15_000);
    await engine.tick();
    expect(framesSent()).toHaveLength(1);
    expect(framesSent()[0]).toContain('\t2\t');
    // unité saine de nouveau → RÉCUP
    sensorData.failedUnits.length = 0;
    vi.advanceTimersByTime(15_000);
    await engine.tick();
    expect(framesSent()).toHaveLength(2);
    expect(store.ruleById(rule.id)!.currentState).toBe('ok');
    // unité inconnue (agent down) → valeur null → pas de transition (reste ok)
    sensorData.units.length = 0;
    vi.advanceTimersByTime(15_000);
    await engine.tick();
    expect(framesSent()).toHaveLength(2);
    expect(store.ruleById(rule.id)!.currentState).toBe('ok');
  });

  it('zfs_pool_state : pool DEGRADED (0) → ALARME, ONLINE (1) → RÉCUP', async () => {
    const rule = createSensorRule({
      name: 'ZFS pool',
      metric: 'zfs_pool_state',
      operator: '=',
      threshold: 0,
      target: { kind: 'node', endpointId: 'e1', node: 'proxmox1', pool: 'rpool', label: 'proxmox1 / rpool' },
      centreonService: 'Prox4u-Alarm-ZFS-POOL',
      messageTemplate: '{{vm}} pool {{metric}} = {{value}}',
    });
    sensorData.zfsPools[0].poolState = 'DEGRADED';
    vi.advanceTimersByTime(15_000);
    await engine.tick();
    expect(framesSent()).toHaveLength(1);
    expect(framesSent()[0]).toContain('\t2\t');
    sensorData.zfsPools[0].poolState = 'ONLINE';
    vi.advanceTimersByTime(15_000);
    await engine.tick();
    expect(framesSent()).toHaveLength(2);
    expect(framesSent()[1]).toContain('\t0\t');
    expect(store.ruleById(rule.id)!.currentState).toBe('ok');
  });

  it('une seule lecture capteur par tick (partagée entre toutes les règles)', async () => {
    createSensorRule();
    createSensorRule({ name: 'SMART health', metric: 'smart_health', operator: '=', threshold: 0 });
    vi.advanceTimersByTime(15_000);
    await engine.tick();
    expect(sensorFetchCount).toBe(1); // 2 règles capteurs → 1 fetch
  });

  it('pas de règle capteur active → aucune lecture capteur', async () => {
    createSensorRule({ active: false });
    vi.advanceTimersByTime(15_000);
    await engine.tick();
    expect(sensorFetchCount).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Suppressions en attente (GitHub #20) — réessai automatique de la suppression
// du service Centreon (cohérence Prox4u ↔ Centreon).
// ---------------------------------------------------------------------------

describe('AlarmEngine — suppressions en attente (GitHub #20)', () => {
  let dir: string;
  let store: NscaStore;
  let engine: AlarmEngine;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-27T12:00:00Z'));
    dir = mkdtempSync(path.join(tmpdir(), 'nsca-engine-del-'));
    store = new NscaStore(path.join(dir, 'centreon-nsca.json'), logger);
    store.init();
    store.setConfig({ enabled: true, okHeartbeatSeconds: 0, hostCheckSeconds: 0 });
    const poller = { getMulti: () => null } as unknown as Poller;
    engine = new AlarmEngine(store, poller, dir, logger, 3_600_000);
    // État de base connu (clearAllMocks ne réinitialise PAS les implémentations
    // posées par un mockResolvedValue d'un test précédent).
    vi.mocked(countHostServices).mockResolvedValue(0);
    vi.mocked(deleteCenteronHost).mockResolvedValue({ status: 'deleted', message: 'hôte supprimé (mock)' });
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  function createPendingRule(pendingDeletionAt: number | null) {
    const r = store.createRule({
      name: 'À supprimer',
      target: { kind: 'vm', endpointId: 'e1', vmid: 100, label: 'vm-100' },
      metric: 'cpu_pct',
      operator: '>',
      threshold: 90,
      confirmSeconds: 0,
      severity: 'crit',
      pollerId: 'linux',
      centreonHost: 'vm-100',
      centreonService: 'Prox4u-Alarm-CPU',
      messageTemplate: '{{vm}} CPU {{value}}%',
      active: true,
      recoveryThreshold: null,
      suppressSeconds: 0,
      acknowledgedAt: null,
      acknowledgedBy: null,
      provisionStatus: 'ok',
      provisionMessage: '',
      lastSendState: null,
      lastSendMessage: '',
      lastAlarmAt: null,
      lastOkSendAt: null,
      lastOutput: '',
      currentState: 'ok',
    });
    if (pendingDeletionAt !== null) store.markPendingDeletion(r.id, 'ECONNREFUSED (init)');
    if (pendingDeletionAt !== null) store.updateRule(r.id, { pendingDeletionAt });
    return r;
  }

  it('Centreon « revient » (deleted) → la règle est retirée de Prox4u', async () => {
    vi.mocked(deleteCenteronService).mockResolvedValue({ status: 'deleted', message: 'ok' });
    createPendingRule(Date.now() - 120_000); // dernière tentative il y a 2 min
    await engine.tick();
    expect(deleteCenteronService).toHaveBeenCalledTimes(1);
    expect(store.listRules()).toHaveLength(0); // règle supprimée
  });

  it('service absent (not-found) → la règle est retirée (idempotent)', async () => {
    vi.mocked(deleteCenteronService).mockResolvedValue({ status: 'not-found', message: 'absent' });
    createPendingRule(Date.now() - 120_000);
    await engine.tick();
    expect(store.listRules()).toHaveLength(0);
  });

  it('throttle : dernière tentative < 60 s → pas de réessai', async () => {
    vi.mocked(deleteCenteronService).mockResolvedValue({ status: 'error', message: 'down' });
    createPendingRule(Date.now() - 10_000); // il y a 10 s
    await engine.tick();
    expect(deleteCenteronService).not.toHaveBeenCalled(); // throttle
    expect(store.listRules()).toHaveLength(1); // la règle reste
  });

  it('Centreon toujours down (error) → la règle reste, erreur + timestamp mis à jour', async () => {
    vi.mocked(deleteCenteronService).mockResolvedValue({ status: 'error', message: 'ECONNREFUSED' });
    const r = createPendingRule(Date.now() - 120_000);
    const before = Date.now();
    await engine.tick();
    expect(deleteCenteronService).toHaveBeenCalledTimes(1);
    expect(store.listRules()).toHaveLength(1); // la règle reste
    const updated = store.ruleById(r.id)!;
    expect(updated.pendingDeletion).toBe(true);
    expect(updated.pendingDeletionError).toBe('ECONNREFUSED');
    expect(updated.pendingDeletionAt).toBeGreaterThanOrEqual(before);
  });

  it('pas de règle en attente → aucun appel deleteCenteronService', async () => {
    store.createRule({
      name: 'saine',
      target: { kind: 'vm', endpointId: 'e1', vmid: 100, label: 'vm-100' },
      metric: 'cpu_pct',
      operator: '>',
      threshold: 90,
      confirmSeconds: 0,
      severity: 'crit',
      pollerId: 'linux',
      centreonHost: 'vm-100',
      centreonService: 'Prox4u-Alarm-CPU',
      messageTemplate: '',
      active: true,
      recoveryThreshold: null,
      suppressSeconds: 0,
      acknowledgedAt: null,
      acknowledgedBy: null,
      provisionStatus: 'ok',
      provisionMessage: '',
      lastSendState: null,
      lastSendMessage: '',
      lastAlarmAt: null,
      lastOkSendAt: null,
      lastOutput: '',
      currentState: 'ok',
    });
    await engine.tick();
    expect(deleteCenteronService).not.toHaveBeenCalled();
  });

  // --- Réessai combiné service + hôte orphelin (GitHub #21) ---

  it('réessai : service supprimé + hôte orphelin → hôte supprimé + règle retirée', async () => {
    vi.mocked(deleteCenteronService).mockResolvedValue({ status: 'deleted', message: 'ok' });
    vi.mocked(countHostServices).mockResolvedValue(0);
    createPendingRule(Date.now() - 120_000);
    store.addManagedHost('vm-100', 'linux');
    await engine.tick();
    expect(deleteCenteronService).toHaveBeenCalledTimes(1);
    expect(deleteCenteronHost).toHaveBeenCalledTimes(1);
    expect(deleteCenteronHost).toHaveBeenCalledWith(expect.anything(), 'vm-100', expect.anything());
    expect(store.listRules()).toHaveLength(0); // règle supprimée
    expect(store.isManagedHost('vm-100')).toBe(false); // hôte retiré du tracking
  });

  it('réessai : hôte orphelin mais suppression hôte en échec → règle reste en attente', async () => {
    vi.mocked(deleteCenteronService).mockResolvedValue({ status: 'deleted', message: 'ok' });
    vi.mocked(countHostServices).mockResolvedValue(0);
    vi.mocked(deleteCenteronHost).mockResolvedValue({ status: 'error', message: 'ECONNREFUSED' });
    const r = createPendingRule(Date.now() - 120_000);
    store.addManagedHost('vm-100', 'linux');
    await engine.tick();
    expect(deleteCenteronService).toHaveBeenCalledTimes(1);
    expect(deleteCenteronHost).toHaveBeenCalledTimes(1);
    expect(store.listRules()).toHaveLength(1); // la règle reste (réessai)
    const updated = store.ruleById(r.id)!;
    expect(updated.pendingDeletion).toBe(true);
    expect(updated.pendingDeletionError).toBe('ECONNREFUSED');
    expect(store.isManagedHost('vm-100')).toBe(true); // toujours tracké
  });
});

// ---------------------------------------------------------------------------
// Balayage des hôtes orphelins (GitHub #21) — suppression périodique des hôtes
// auto-créés par Prox4u, plus ciblés par aucune règle et sans service.
// ---------------------------------------------------------------------------

describe('AlarmEngine — balayage orphelin (GitHub #21)', () => {
  let dir: string;
  let store: NscaStore;
  let engine: AlarmEngine;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-27T12:00:00Z'));
    dir = mkdtempSync(path.join(tmpdir(), 'nsca-engine-sweep-'));
    store = new NscaStore(path.join(dir, 'centreon-nsca.json'), logger);
    store.init();
    store.setConfig({ enabled: true, okHeartbeatSeconds: 0, hostCheckSeconds: 0 });
    const poller = { getMulti: () => null } as unknown as Poller;
    engine = new AlarmEngine(store, poller, dir, logger, 3_600_000);
    // État de base connu (clearAllMocks ne réinitialise PAS les implémentations
    // posées par un mockResolvedValue d'un test précédent).
    vi.mocked(countHostServices).mockResolvedValue(0);
    vi.mocked(deleteCenteronHost).mockResolvedValue({ status: 'deleted', message: 'hôte supprimé (mock)' });
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  it('hôte orphelin (managed + aucune règle + 0 service) → supprimé au balayage', async () => {
    store.addManagedHost('vm-100', 'linux');
    await engine.tick();
    expect(deleteCenteronHost).toHaveBeenCalledTimes(1);
    expect(deleteCenteronHost).toHaveBeenCalledWith(expect.anything(), 'vm-100', expect.anything());
    expect(store.isManagedHost('vm-100')).toBe(false); // retiré du tracking
  });

  it('hôte encore ciblé par une règle → conservé (pas d\'appel API)', async () => {
    store.addManagedHost('vm-100', 'linux');
    store.createRule({
      name: 'CPU', target: { kind: 'vm', endpointId: 'e1', vmid: 100, label: 'vm-100' },
      metric: 'cpu_pct', operator: '>', threshold: 90, confirmSeconds: 0, severity: 'crit',
      pollerId: 'linux', centreonHost: 'vm-100', centreonService: 'Prox4u-Alarm-CPU',
      messageTemplate: '', active: true, recoveryThreshold: null, suppressSeconds: 0,
      acknowledgedAt: null, acknowledgedBy: null, provisionStatus: 'ok', provisionMessage: '',
      lastSendState: null, lastSendMessage: '', lastAlarmAt: null, lastOkSendAt: null,
      lastOutput: '', currentState: 'ok',
    });
    await engine.tick();
    expect(deleteCenteronHost).not.toHaveBeenCalled();
    expect(store.isManagedHost('vm-100')).toBe(true);
  });

  it('hôte avec service restant (sonde admin) → conservé', async () => {
    store.addManagedHost('vm-100', 'linux');
    vi.mocked(countHostServices).mockResolvedValue(1);
    await engine.tick();
    expect(deleteCenteronHost).not.toHaveBeenCalled();
    expect(store.isManagedHost('vm-100')).toBe(true);
  });

  it('module désactivé → le balayage tourne quand même (nettoyage)', async () => {
    store.setConfig({ enabled: false });
    store.addManagedHost('vm-100', 'linux');
    vi.mocked(countHostServices).mockResolvedValue(0);
    await engine.tick();
    expect(deleteCenteronHost).toHaveBeenCalledTimes(1);
    expect(store.isManagedHost('vm-100')).toBe(false);
  });

  it('orphanSweepMinutes = 0 → balayage désactivé', async () => {
    store.setConfig({ orphanSweepMinutes: 0 });
    store.addManagedHost('vm-100', 'linux');
    vi.mocked(countHostServices).mockResolvedValue(0);
    await engine.tick();
    expect(deleteCenteronHost).not.toHaveBeenCalled();
    expect(countHostServices).not.toHaveBeenCalled();
  });

  it('throttle : un balayage par intervalle (pas à chaque tick)', async () => {
    store.addManagedHost('vm-100', 'linux');
    vi.mocked(countHostServices).mockResolvedValue(1); // hôte conservé (reste tracké)
    await engine.tick(); // 1ʳᵉ balayage
    expect(countHostServices).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(15_000); // 15 s < 30 min
    await engine.tick(); // 2ᵉ tick → throttle
    expect(countHostServices).toHaveBeenCalledTimes(1); // pas d'appel supplémentaire
    vi.advanceTimersByTime(30 * 60_000); // intervalle écoulé
    await engine.tick(); // re-balayage
    expect(countHostServices).toHaveBeenCalledTimes(2);
  });

  it('central down (countHostServices null) → hôte conservé, pas d\'erreur', async () => {
    store.addManagedHost('vm-100', 'linux');
    vi.mocked(countHostServices).mockResolvedValue(null); // inconnu → conservatif
    await engine.tick();
    expect(deleteCenteronHost).not.toHaveBeenCalled();
    expect(store.isManagedHost('vm-100')).toBe(true);
  });
});

/**
 * Fan-out webhook (piste A1, GitHub #46) : le moteur appelle le Notifier aux
 * SEULES transitions alarme/récupération — jamais au heartbeat OK.
 */
describe('AlarmEngine — fan-out webhook (A1)', () => {
  let dir: string;
  let store: NscaStore;
  let engine: AlarmEngine;
  let vm: VmSummary;
  let notifier: { fanoutForRule: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-27T12:00:00Z'));
    dir = mkdtempSync(path.join(tmpdir(), 'nsca-engine-notify-'));
    store = new NscaStore(path.join(dir, 'centreon-nsca.json'), logger);
    store.init();
    store.setConfig({ enabled: true, okHeartbeatSeconds: 0, hostCheckSeconds: 0 });
    vm = { vmid: 100, name: 'vm-100', status: 'running', cpuPct: 10 } as unknown as VmSummary;
    const multi = {
      endpoints: [{ id: 'e1', snapshot: { vms: [vm], nodes: [], cluster: { quorumState: null, qdevice: 'unknown' } } }],
    } as unknown as MultiDashboardSnapshot;
    const poller = { getMulti: () => multi } as unknown as Poller;
    notifier = { fanoutForRule: vi.fn(async () => undefined) };
    engine = new AlarmEngine(store, poller, dir, logger, 3_600_000, undefined, undefined, notifier as unknown as import('../notify/index.js').Notifier);
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  function createRule(over: Record<string, unknown> = {}) {
    return store.createRule({
      name: 'CPU test',
      target: { kind: 'vm', endpointId: 'e1', vmid: 100, label: 'vm-100' },
      metric: 'cpu_pct',
      operator: '>',
      threshold: 90,
      confirmSeconds: 0,
      severity: 'crit',
      pollerId: 'linux',
      centreonHost: 'vm-100',
      centreonService: 'Prox4u-Alarm-CPU',
      messageTemplate: '{{vm}} CPU {{value}}%',
      active: true,
      recoveryThreshold: 80,
      suppressSeconds: 0,
      acknowledgedAt: null,
      acknowledgedBy: null,
      provisionStatus: 'ok',
      provisionMessage: '',
      lastSendState: null,
      lastSendMessage: '',
      lastAlarmAt: null,
      lastOkSendAt: null,
      lastOutput: '',
      currentState: 'ok',
      notifyChannels: ['c1'],
      ...over,
    });
  }

  async function tickWithCpu(v: number) {
    vm.cpuPct = v;
    vi.advanceTimersByTime(15_000); // fenêtre [now−confirm, now] : sans advancement, les échantillons cohabitent
    await engine.tick();
  }

  it('transition alarme → fanoutForRule(kind=alarm) avec le snapshot', async () => {
    const rule = createRule();
    await tickWithCpu(95);
    expect(notifier.fanoutForRule).toHaveBeenCalledTimes(1);
    const [r, ev] = notifier.fanoutForRule.mock.calls[0];
    expect(r.id).toBe(rule.id);
    expect(ev.kind).toBe('alarm');
    expect(ev.severity).toBe('crit');
    expect(ev.value).toBe(95);
    expect(ev.threshold).toBe(90);
    expect(ev.targetLabel).toBe('vm-100');
    expect(ev.message).toContain('vm-100 CPU 95%');
  });

  it('transition récupération → fanoutForRule(kind=recovery)', async () => {
    createRule();
    await tickWithCpu(95);
    await tickWithCpu(70); // ≤ seuil de récupération 80
    expect(notifier.fanoutForRule).toHaveBeenCalledTimes(2);
    expect(notifier.fanoutForRule.mock.calls[1][1].kind).toBe('recovery');
  });

  it('heartbeat OK → PAS de fan-out', async () => {
    store.setConfig({ enabled: true, okHeartbeatSeconds: 60, hostCheckSeconds: 0 });
    createRule();
    await tickWithCpu(10); // état ok → heartbeat
    vi.advanceTimersByTime(120_000);
    await engine.tick();
    expect(notifier.fanoutForRule).not.toHaveBeenCalled();
  });

  it('règle sans notifyChannels → le moteur appelle quand même (le Notifier filtre)', async () => {
    createRule({ notifyChannels: [] });
    await tickWithCpu(95);
    expect(notifier.fanoutForRule).toHaveBeenCalledTimes(1);
  });
});

/**
 * Métriques ÉVÉNEMENTIELLES (piste A3, GitHub #47 ; piste B1, GitHub #48
 * pour backup_age/backup_coverage) : fire-once/clear-once (la machine à
 * états existante fait le reste : pas de re-déclenchement tant que la
 * condition tient, une seule récupération).
 */
describe('AlarmEngine — métriques événementielles (A3)', () => {
  let dir: string;
  let store: NscaStore;
  let engine: AlarmEngine;
  let multi: MultiDashboardSnapshot | null;
  let auditFindings: Array<Record<string, unknown>>;
  let tasks: Array<Record<string, unknown>>;
  let replications: Array<Record<string, unknown>>;
  let backups: { jobs: unknown[]; states: Array<Record<string, unknown>>; storagesScanned: string[]; fetchedAt: number } | null;
  let getEndpointTasks: ReturnType<typeof vi.fn>;
  let getEndpointReplications: ReturnType<typeof vi.fn>;
  let getEndpointBackups: ReturnType<typeof vi.fn>;
  /** INF-E (plan 54 — D9) — valeur de la métrique globale influx_backup_age_hours. */
  let influxBackupAge: number | null;
  let getInfluxBackupAgeHours: ReturnType<typeof vi.fn>;
  /** INF-G (plan 56) — valeurs des métriques globales lag consolidation / silence source. */
  let influxLagMin: number | null;
  let influxSilentMin: number | null;
  let getInfluxConsolidationLagMin: ReturnType<typeof vi.fn>;
  let getInfluxSourceSilentMin: ReturnType<typeof vi.fn>;
  /** 6.5 WIF (plan 57) — valeur de whatif_critical_exposed. */
  let whatIfExposed: number | null;
  let getWhatIfCriticalExposed: ReturnType<typeof vi.fn>;
  /** 6.2 BKP-A (plan 57) — serveurs PBS mockés. */
  let pbsServers: unknown[];
  let getPbsServers: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-11T12:00:00Z'));
    dir = mkdtempSync(path.join(tmpdir(), 'nsca-engine-a3-'));
    store = new NscaStore(path.join(dir, 'centreon-nsca.json'), logger);
    store.init();
    store.setConfig({ enabled: true, okHeartbeatSeconds: 0, hostCheckSeconds: 0 });
    auditFindings = [];
    tasks = [];
    replications = [];
    backups = null;
    getEndpointTasks = vi.fn(async () => tasks);
    getEndpointReplications = vi.fn(async () => replications);
    getEndpointBackups = vi.fn(async () => backups);
    influxBackupAge = null;
    getInfluxBackupAgeHours = vi.fn(() => influxBackupAge);
    influxLagMin = null;
    influxSilentMin = null;
    getInfluxConsolidationLagMin = vi.fn(() => influxLagMin);
    getInfluxSourceSilentMin = vi.fn(async () => influxSilentMin);
    whatIfExposed = null;
    getWhatIfCriticalExposed = vi.fn(async () => whatIfExposed);
    pbsServers = [];
    getPbsServers = vi.fn(async () => pbsServers);
    multi = {
      endpoints: [
        {
          id: 'e1',
          snapshot: {
            vms: [],
            nodes: [{ node: 'pve1', online: true }],
            cluster: { quorumState: null, qdevice: 'unknown' },
            audit: { findings: auditFindings },
          },
        },
      ],
    } as unknown as MultiDashboardSnapshot;
    const poller = {
      getMulti: () => multi,
      getEndpointTasks,
      getEndpointReplications,
      getEndpointBackups,
      getInfluxBackupAgeHours,
      getInfluxConsolidationLagMin,
      getInfluxSourceSilentMin,
      getWhatIfCriticalExposed,
      getPbsServers,
    } as unknown as Poller;
    engine = new AlarmEngine(store, poller, dir, logger, 3_600_000);
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  function createEventRule(metric: MetricId, target: AlarmTarget, threshold: number) {
    return store.createRule({
      name: `Event ${metric}`,
      target,
      metric,
      operator: '>',
      threshold,
      confirmSeconds: 0,
      severity: 'warn',
      pollerId: 'linux',
      centreonHost: 'pve1',
      centreonService: `Prox4u-Alarm-${metric}`,
      messageTemplate: '{{vm}} {{metric}} = {{value}} (seuil {{threshold}})',
      active: true,
      recoveryThreshold: null,
      suppressSeconds: 0,
      acknowledgedAt: null,
      acknowledgedBy: null,
      provisionStatus: 'ok',
      provisionMessage: '',
      lastSendState: null,
      lastSendMessage: '',
      lastAlarmAt: null,
      lastOkSendAt: null,
      lastOutput: '',
      currentState: 'ok',
    });
  }

  const nodeTarget: AlarmTarget = { kind: 'node', endpointId: 'e1', node: 'pve1', label: 'pve1' };
  const vmTarget: AlarmTarget = { kind: 'vm', endpointId: 'e1', vmid: 101, label: 'vm-101' };

  async function tick() {
    vi.advanceTimersByTime(15_000);
    await engine.tick();
  }

  it('task_failed (VM) : tâche en échec (status ≠ OK) < 1 h → alarme ; toujours là → PAS de re-déclenchement ; sortie de fenêtre → récupération', async () => {
    const rule = createEventRule('task_failed', vmTarget, 0);
    const nowSec = Date.now() / 1000;
    tasks = [{ upid: 'UPID:pve1:1:a::qmclone:101:', node: 'pve1', type: 'qmclone', id: '101', status: "qmclone failed: exit code 1", starttime: nowSec - 120, endtime: nowSec - 60 }];
    await tick();
    expect(framesSent()).toHaveLength(1);
    expect(framesSent()[0]).toContain('\t1\t'); // warn
    expect(store.ruleById(rule.id)!.currentState).toBe('warn');
    await tick(); // condition toujours tenue → fire-once (pas de 2ᵉ trame)
    expect(framesSent()).toHaveLength(1);
    tasks = []; // la tâche est sortie de la fenêtre 1 h
    await tick();
    expect(framesSent()).toHaveLength(2);
    expect(framesSent()[1]).toContain('\t0\t'); // code OK
    expect(store.ruleById(rule.id)!.currentState).toBe('ok');
  });

  it('task_failed (nœud) : seules les tâches en échec exécutées sur le nœud dans la fenêtre comptent', async () => {
    createEventRule('task_failed', nodeTarget, 0);
    const nowSec = Date.now() / 1000;
    tasks = [
      { upid: 'a', node: 'pve1', type: 'vzdump', id: '', status: 'OK', starttime: nowSec - 60, endtime: nowSec - 30 }, // succès → ignoré
      { upid: 'b', node: 'pve2', type: 'vzdump', id: '', status: 'FAILED', starttime: nowSec - 60, endtime: nowSec - 30 }, // autre nœud → ignoré
      { upid: 'c', node: 'pve1', type: 'vzdump', id: '', status: 'FAILED', starttime: nowSec - 7200, endtime: nowSec - 7100 }, // hors fenêtre 1 h → ignoré
      { upid: 'd', node: 'pve1', type: 'vzdump', id: '', status: 'running', starttime: nowSec - 60, endtime: null }, // en cours → ignoré
    ];
    await tick();
    expect(framesSent()).toHaveLength(0);
  });

  it('task_failed_window (nœud) : échecs sur la fenêtre figée 24 h — un échec à 2 h déclenche (hors fenêtre 1 h de task_failed)', async () => {
    createEventRule('task_failed_window', nodeTarget, 0);
    const nowSec = Date.now() / 1000;
    tasks = [
      { upid: 'a', node: 'pve1', type: 'vzdump', id: '', status: 'apt failed', starttime: nowSec - 7200, endtime: nowSec - 7100 }, // il y a ~2 h → DANS 24 h
      { upid: 'b', node: 'pve2', type: 'vzdump', id: '', status: 'FAILED', starttime: nowSec - 60, endtime: nowSec - 30 }, // autre nœud → ignoré
      { upid: 'c', node: 'pve1', type: 'vzdump', id: '', status: 'FAILED', starttime: nowSec - 25 * 3600, endtime: nowSec - 25 * 3600 + 60 }, // il y a 25 h → hors fenêtre 24 h
    ];
    await tick();
    expect(framesSent()).toHaveLength(1);
    expect(framesSent()[0]).toContain('\t1\t'); // warn, valeur 1
    tasks = []; // sortie de la fenêtre 24 h
    await tick();
    expect(framesSent()).toHaveLength(2);
    expect(framesSent()[1]).toContain('\t0\t'); // récupération
  });

  it('task_failed_window (cluster) : toutes les tâches du endpoint comptent (tous nœuds)', async () => {
    const clusterTarget: AlarmTarget = { kind: 'cluster', endpointId: 'e1', label: 'cluster' };
    createEventRule('task_failed_window', clusterTarget, 1); // seuil 1 → 2 échecs déclenchent
    const nowSec = Date.now() / 1000;
    tasks = [
      { upid: 'a', node: 'pve1', type: 'vzdump', id: '', status: 'fail a', starttime: nowSec - 60, endtime: nowSec - 30 },
      { upid: 'b', node: 'pve2', type: 'vzdump', id: '', status: 'fail b', starttime: nowSec - 60, endtime: nowSec - 30 },
      { upid: 'c', node: 'pve1', type: 'vzdump', id: '', status: 'OK', starttime: nowSec - 60, endtime: nowSec - 30 },
    ];
    await tick();
    expect(framesSent()).toHaveLength(1);
    // Code retour 1 (warn) + valeur 2 dans le message (« = 2 (seuil 1) »).
    expect(framesSent()[0]).toContain('task_failed_window = 2');
  });

  it('replication_stale : job en erreur → sentinelle → alarme ; jobs sains récents → pas d\'alarme ; plus de job → récupération', async () => {
    const rule = createEventRule('replication_stale', nodeTarget, 24);
    replications = [{ vmid: 1, node: 'pve1', name: 'vm-1', lastResult: 'ok', lastEndAgeHours: 2 }];
    await tick();
    expect(framesSent()).toHaveLength(0); // âge 2 h < seuil 24 h
    replications = [{ vmid: 1, node: 'pve1', name: 'vm-1', lastResult: 'error', lastEndAgeHours: 3 }];
    await tick();
    expect(framesSent()).toHaveLength(1); // sentinelle ≫ 24 h
    replications = [];
    await tick();
    expect(framesSent()).toHaveLength(2); // rien à surveiller → récupération
    expect(store.ruleById(rule.id)!.currentState).toBe('ok');
    expect(getEndpointReplications).toHaveBeenCalled();
  });

  it('clock_drift : constat d\'audit du nœud → alarme ; constat disparu → récupération ; autre nœud → pas d\'alarme', async () => {
    const rule = createEventRule('clock_drift', nodeTarget, 0.5);
    auditFindings.push({
      check: 'system.time_synchronisation',
      severity: 'warn',
      messageKey: 'audit.finding.ntp_drift',
      params: { node: 'pve2', driftSec: 9, threshold: 1 },
      target: { kind: 'node', endpointId: 'e1', node: 'pve2', label: 'pve2' },
    });
    await tick();
    expect(framesSent()).toHaveLength(0); // constat d'un AUTRE nœud
    auditFindings.length = 0; // mutation en place : le snapshot capture la RÉFÉRENCE du tableau
    auditFindings.push({
      check: 'system.time_synchronisation',
      severity: 'warn',
      messageKey: 'audit.finding.ntp_drift',
      params: { node: 'pve1', driftSec: 2.5, threshold: 1 },
      target: { kind: 'node', endpointId: 'e1', node: 'pve1', label: 'pve1' },
    });
    await tick();
    expect(framesSent()).toHaveLength(1); // 2,5 s > 0,5
    auditFindings.length = 0;
    await tick();
    expect(framesSent()).toHaveLength(2);
    expect(store.ruleById(rule.id)!.currentState).toBe('ok');
  });

  it('endpoint indisponible (snapshot null) → pas d\'échantillon, aucun fetch tâches', async () => {
    createEventRule('task_failed', vmTarget, 0);
    multi = null;
    await tick();
    expect(framesSent()).toHaveLength(0);
    expect(getEndpointTasks).not.toHaveBeenCalled();
  });

  // --- A3 lot 2 (GitHub #66) : snapshot_age / restart_loop ---

  it('snapshot_age (cluster) : collecte fraîche → pas d\'alarme ; snapshot qui vieillit > seuil → alarme ; refresh → récupération', async () => {
    const clusterTarget: AlarmTarget = { kind: 'cluster', endpointId: 'e1', label: 'cluster' };
    const rule = createEventRule('snapshot_age', clusterTarget, 600); // 10 min
    const snap = multi!.endpoints[0].snapshot as unknown as Record<string, unknown>;
    snap.generatedAt = Date.now(); // collecte à l'instant → âge 0
    await tick();
    expect(framesSent()).toHaveLength(0);
    snap.generatedAt = Date.now() - 20 * 60 * 1000; // il y a 20 min → âge 1200 s > 600
    await tick();
    expect(framesSent()).toHaveLength(1);
    expect(framesSent()[0]).toContain('\t1\t');
    expect(store.ruleById(rule.id)!.currentState).toBe('warn');
    snap.generatedAt = Date.now(); // poller republie → âge 0 → récupération
    await tick();
    expect(framesSent()).toHaveLength(2);
    expect(framesSent()[1]).toContain('\t0\t');
    expect(store.ruleById(rule.id)!.currentState).toBe('ok');
  });

  it('snapshot_age : endpoint JAMAIS sondé avec succès (snapshot null) → pas d\'échantillon (jamais mesuré ≠ trop vieux)', async () => {
    const clusterTarget: AlarmTarget = { kind: 'cluster', endpointId: 'e1', label: 'cluster' };
    createEventRule('snapshot_age', clusterTarget, 600);
    (multi!.endpoints[0] as { snapshot: unknown }).snapshot = null;
    await tick();
    expect(framesSent()).toHaveLength(0);
  });

  it('restart_loop (vm) : uptime qui baisse 2× en 1 h → alarme ; uptime stable → jamais ; fenêtre dépassée → récupération', async () => {
    const rule = createEventRule('restart_loop', vmTarget, 0);
    const snap = multi!.endpoints[0].snapshot as unknown as { vms: Array<Record<string, unknown>> };
    snap.vms = [{ vmid: 101, uptimeSec: 5_000 }];
    await tick(); // référence (5 000 s) → 0 reset
    expect(framesSent()).toHaveLength(0);
    snap.vms[0].uptimeSec = 10; // reset 1 (reboot)
    await tick();
    expect(framesSent()).toHaveLength(0); // 1 reset < 2 → pas une boucle
    snap.vms[0].uptimeSec = 4_000;
    await tick();
    snap.vms[0].uptimeSec = 5; // reset 2 → valeur 1 → alarme
    await tick();
    expect(framesSent()).toHaveLength(1);
    expect(framesSent()[0]).toContain('\t1\t');
    expect(store.ruleById(rule.id)!.currentState).toBe('warn');
    await tick(); // fire-once : toujours 2 resets → pas de 2ᵉ trame
    expect(framesSent()).toHaveLength(1);
    vi.advanceTimersByTime(3_600_000 + 15_000); // fenêtre 1 h dépassée
    await engine.tick();
    expect(framesSent()).toHaveLength(2);
    expect(framesSent()[1]).toContain('\t0\t'); // récupération
    expect(store.ruleById(rule.id)!.currentState).toBe('ok');
    expect(rule.id).toBeTruthy();
  });

  it('restart_loop : uptime stable qui CroÎT → jamais d\'alarme ; cible vm absente du snapshot → pas d\'échantillon', async () => {
    createEventRule('restart_loop', vmTarget, 0);
    const snap = multi!.endpoints[0].snapshot as unknown as { vms: Array<Record<string, unknown>> };
    snap.vms = [{ vmid: 101, uptimeSec: 100 }];
    await tick();
    snap.vms[0].uptimeSec = 200;
    await tick();
    snap.vms[0].uptimeSec = 300;
    await tick();
    expect(framesSent()).toHaveLength(0);
    snap.vms = []; // VM disparue du snapshot
    await tick();
    expect(framesSent()).toHaveLength(0);
  });

  // --- piste B1 (GitHub #48) : backup_age / backup_coverage ---

  function backupState(over: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      vmid: 101,
      name: 'vm-101',
      node: 'pve1',
      type: 'qemu',
      isTemplate: false,
      lastBackupAtSec: null,
      lastBackupSize: null,
      lastBackupVolid: null,
      lastAttempt: null,
      jobIds: [],
      ...over,
    };
  }

  it('backup_age (VM) : jamais backupé (sentinelle) → alarme ; backup récent → récupération', async () => {
    const rule = createEventRule('backup_age', vmTarget, 24);
    backups = { jobs: [], states: [backupState()], storagesScanned: ['local'], fetchedAt: Date.now() };
    await tick();
    expect(framesSent()).toHaveLength(1); // sentinelle ≫ 24 h
    backups = { jobs: [], states: [backupState({ lastBackupAtSec: Date.now() / 1000 - 3600 })], storagesScanned: ['local'], fetchedAt: Date.now() };
    await tick();
    expect(framesSent()).toHaveLength(2); // 1 h < 24 h → récupération
    expect(framesSent()[1]).toContain('\t0\t');
    expect(store.ruleById(rule.id)!.currentState).toBe('ok');
  });

  it('backup_age (VM) : collecte impossible (null) → pas d\'échantillon, pas d\'alarme', async () => {
    const rule = createEventRule('backup_age', vmTarget, 24);
    backups = null;
    await tick();
    expect(framesSent()).toHaveLength(0);
    expect(store.ruleById(rule.id)!.currentState).toBe('ok');
    expect(getEndpointBackups).toHaveBeenCalled();
  });

  it('backup_coverage (nœud) : guests sans fichier → alarme ; fichiers → récupération ; template et autre nœud exclus', async () => {
    const rule = createEventRule('backup_coverage', nodeTarget, 0);
    backups = {
      jobs: [],
      states: [
        backupState(), // pve1 sans backup → compté
        backupState({ vmid: 200, isTemplate: true }), // template → exclu
        backupState({ vmid: 300, node: 'pve2' }), // autre nœud → exclu
      ],
      storagesScanned: ['local'],
      fetchedAt: Date.now(),
    };
    await tick();
    expect(framesSent()).toHaveLength(1); // 1 > 0
    backups = {
      jobs: [],
      states: [
        backupState({ lastBackupAtSec: Date.now() / 1000 }),
        backupState({ vmid: 200, isTemplate: true }),
        backupState({ vmid: 300, node: 'pve2' }),
      ],
      storagesScanned: ['local'],
      fetchedAt: Date.now(),
    };
    await tick();
    expect(framesSent()).toHaveLength(2); // 0 → récupération
    expect(store.ruleById(rule.id)!.currentState).toBe('ok');
  });

  it('backup_coverage (cluster) : compte tous les nœuds de l\'endpoint', async () => {
    const clusterTarget: AlarmTarget = { kind: 'cluster', endpointId: 'e1', label: 'cluster' };
    createEventRule('backup_coverage', clusterTarget, 2);
    backups = { jobs: [], states: [backupState(), backupState({ vmid: 102, node: 'pve2' })], storagesScanned: ['local'], fetchedAt: Date.now() };
    await tick();
    expect(framesSent()).toHaveLength(0); // 2 > 2 faux
    backups = { jobs: [], states: [backupState(), backupState({ vmid: 102, node: 'pve2' }), backupState({ vmid: 103, node: 'pve2' })], storagesScanned: ['local'], fetchedAt: Date.now() };
    await tick();
    expect(framesSent()).toHaveLength(1); // 3 > 2
  });

  // --- INF-E (plan 54 — D9) : influx_backup_age_hours (métrique GLOBALE) ---

  it('influx_backup_age_hours (cluster) : âge > seuil → alarme puis récupération ; null → noData (pas d\'échantillon)', async () => {
    const clusterTarget: AlarmTarget = { kind: 'cluster', endpointId: 'e1', label: 'cluster' };
    const rule = createEventRule('influx_backup_age_hours', clusterTarget, 48);
    influxBackupAge = null; // désactivé / jamais de réussite → noData
    await tick();
    expect(framesSent()).toHaveLength(0);
    expect(store.ruleById(rule.id)!.currentState).toBe('ok');
    influxBackupAge = 72; // 72 h > 48 h → warn
    await tick();
    expect(framesSent()).toHaveLength(1);
    expect(framesSent()[0]).toContain('\t1\t');
    expect(store.ruleById(rule.id)!.currentState).toBe('warn');
    influxBackupAge = 12; // 12 h < 48 h → récupération
    await tick();
    expect(framesSent()).toHaveLength(2);
    expect(framesSent()[1]).toContain('\t0\t');
    expect(store.ruleById(rule.id)!.currentState).toBe('ok');
  });

  it('influx_backup_age_hours : cible non-cluster → hors périmètre ; endpoint DOWN → quand même échantillonné (métrique serveur-globale)', async () => {
    const clusterTarget: AlarmTarget = { kind: 'cluster', endpointId: 'e1', label: 'cluster' };
    createEventRule('influx_backup_age_hours', nodeTarget, 48);
    influxBackupAge = 72;
    await tick();
    expect(framesSent()).toHaveLength(0); // node → null (D9 — cible cluster uniquement)
    expect(getInfluxBackupAgeHours).not.toHaveBeenCalled();
    // Cluster + endpoint absent du multi (DOWN) → la métrique GLOBALE est quand
    // même échantillonnée (pas de snapshot requis — D9).
    createEventRule('influx_backup_age_hours', clusterTarget, 48);
    const savedMulti = multi;
    multi = { endpoints: [] } as unknown as MultiDashboardSnapshot;
    await tick();
    expect(framesSent()).toHaveLength(1); // 72 > 48 malgré ep absent
    multi = savedMulti;
  });

  // --- INF-G (plan 56, MASTER 6.4) : lag consolidation + silence source ---

  it('influx_consolidation_lag_min (kind influx) : lag > seuil → warn puis récup ; null → noData ; autre kind → hors périmètre', async () => {
    const influxTarget: AlarmTarget = { kind: 'influx', endpointId: '', label: 'InfluxDB' };
    const rule = createEventRule('influx_consolidation_lag_min', influxTarget, 30);
    influxLagMin = null; // jamais consolidé → noData (pas de faux « à jour »)
    await tick();
    expect(framesSent()).toHaveLength(0);
    influxLagMin = 45; // 45 min > 30 → warn
    await tick();
    expect(framesSent()).toHaveLength(1);
    expect(framesSent()[0]).toContain('\t1\t');
    expect(store.ruleById(rule.id)!.currentState).toBe('warn');
    influxLagMin = 5; // récupération
    await tick();
    expect(framesSent()).toHaveLength(2);
    expect(framesSent()[1]).toContain('\t0\t');
    expect(store.ruleById(rule.id)!.currentState).toBe('ok');
    // Cible node → hors périmètre (métrique serveur-globale, kind influx seul).
    createEventRule('influx_consolidation_lag_min', nodeTarget, 30);
    await tick();
    // 4 ticks : la règle influx est échantillonnée à CHAQUE tick (null, 45, 5, 5) ;
    // la règle « node » n'ajoute AUCUN appel (garde kind avant échantillonnage
    // → sinon 5 appels).
    expect(getInfluxConsolidationLagMin).toHaveBeenCalledTimes(4);
  });

  it('influx_source_silent (kind influx) : silence > seuil → warn ; null → noData', async () => {
    const influxTarget: AlarmTarget = { kind: 'influx', endpointId: '', label: 'InfluxDB' };
    const rule = createEventRule('influx_source_silent', influxTarget, 15);
    influxSilentMin = null; // requête en échec / base vide → noData
    await tick();
    expect(framesSent()).toHaveLength(0);
    influxSilentMin = 20; // 20 min sans point > 15 → warn
    await tick();
    expect(framesSent()).toHaveLength(1);
    expect(store.ruleById(rule.id)!.currentState).toBe('warn');
  });

  it('influx_backup_age_hours : kind influx accepté (Q1 rétro-compat D9)', async () => {
    const influxTarget: AlarmTarget = { kind: 'influx', endpointId: '', label: 'InfluxDB' };
    createEventRule('influx_backup_age_hours', influxTarget, 48);
    influxBackupAge = 72;
    await tick();
    expect(framesSent()).toHaveLength(1);
  });

  it('whatif_critical_exposed (cluster) : exposées > seuil → warn ; null → noData ; node → hors périmètre', async () => {
    const clusterTarget: AlarmTarget = { kind: 'cluster', endpointId: 'e1', label: 'cluster' };
    const rule = createEventRule('whatif_critical_exposed', clusterTarget, 0);
    whatIfExposed = null; // topologie indisponible → noData
    await tick();
    expect(framesSent()).toHaveLength(0);
    whatIfExposed = 2; // 2 VMs critiques exposées > 0 → warn
    await tick();
    expect(framesSent()).toHaveLength(1);
    expect(store.ruleById(rule.id)!.currentState).toBe('warn');
    // Cible node → hors périmètre (garde kind avant échantillonnage) : seul
    // l'appel de la règle cluster (+1) survient au tick suivant.
    createEventRule('whatif_critical_exposed', nodeTarget, 0);
    const before = getWhatIfCriticalExposed.mock.calls.length;
    await tick();
    expect(getWhatIfCriticalExposed.mock.calls.length).toBe(before + 1);
  });

  it('pbs_* (kind pbs) : âge/jobs/maintenance au-dessus du seuil → warn ; error → noData ; récup ; autre kind → hors périmètre', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const pbsTarget: AlarmTarget = { kind: 'pbs', endpointId: '', label: 'PBS labo', serverId: 'pbs1' };
    const ruleAge = createEventRule('pbs_backup_age_hours', pbsTarget, 48);
    const ruleJobs = createEventRule('pbs_job_failures', pbsTarget, 0);
    const ruleMaint = createEventRule('pbs_datastore_maintenance', pbsTarget, 0);
    pbsServers = [{
      id: 'pbs1', name: 'PBS labo', url: 'https://pbs:8007', fetchedAtSec: nowSec, error: null,
      datastores: [{ name: 's', path: null, comment: null, gcSchedule: null, maintenanceMode: 'offline', totalBytes: null, usedBytes: null, availBytes: null, guests: [{ backupType: 'snapshot', backupId: '1', lastBackupAtSec: nowSec - 72 * 3600, backupCount: 1, comment: null }] }],
      jobs: [{ kind: 'backup', id: 'j1', store: 's', schedule: null, disabled: false, lastRunState: 'FAILED', lastRunEndtimeSec: null, nextRunSec: null }],
      tasks: [], forecasts: [],
    }];
    await tick();
    expect(framesSent()).toHaveLength(3); // 72>48 + 1>0 + 1>0
    // Collecte en erreur → null (noData) : plus de transition (état gelé).
    pbsServers = [{ ...(pbsServers[0] as object), error: 'down' }];
    await tick();
    expect(framesSent()).toHaveLength(3);
    // Tout sain → récupérations (0 ≤ seuils ; guest FRAIS pour un âge mesuré,
    // datastore vide = oldest null = noData).
    pbsServers = [{ id: 'pbs1', name: 'PBS labo', url: 'https://pbs:8007', fetchedAtSec: nowSec, error: null, datastores: [{ name: 's', path: null, comment: null, gcSchedule: null, maintenanceMode: null, totalBytes: null, usedBytes: null, availBytes: null, guests: [{ backupType: 'snapshot', backupId: '1', lastBackupAtSec: nowSec, backupCount: 1, comment: null }] }], jobs: [], tasks: [], forecasts: [] }];
    await tick();
    expect(framesSent()).toHaveLength(6);
    expect(store.ruleById(ruleAge.id)!.currentState).toBe('ok');
    expect(store.ruleById(ruleJobs.id)!.currentState).toBe('ok');
    expect(store.ruleById(ruleMaint.id)!.currentState).toBe('ok');
    // Cible cluster → hors périmètre (garde kind avant échantillonnage) :
    // delta d'appels identique AVANT et APRÈS l'ajout de la règle cluster
    // (seules les 3 règles pbs échantillonnent). — voir bloc pbs ci-dessus.
    const d1 = getPbsServers.mock.calls.length;
    await tick();
    const d2 = getPbsServers.mock.calls.length;
    const clusterTarget: AlarmTarget = { kind: 'cluster', endpointId: 'e1', label: 'cluster' };
    createEventRule('pbs_job_failures', clusterTarget, 0);
    await tick();
    const d4 = getPbsServers.mock.calls.length;
    expect(d2 - d1).toBe(3);
    expect(d4 - d2).toBe(3);
  });

  it('6.6 ALM-G : les transitions des ticks alimentent le compteur flaps 24 h', async () => {
    const clusterTarget: AlarmTarget = { kind: 'cluster', endpointId: 'e1', label: 'cluster' };
    createEventRule('whatif_critical_exposed', clusterTarget, 0);
    whatIfExposed = 2; // ok → warn (flap 1)
    await tick();
    whatIfExposed = null; // noData → aucune transition
    await tick();
    whatIfExposed = 0; // warn → ok (flap 2)
    await tick();
    expect(engine.getEngineHealth24h().flaps).toBeGreaterThanOrEqual(2);
    expect(engine.getEngineHealth24h().sendFailures).toBe(0); // envois mockés OK
  });

  it('group_alarm_count : membres en warn/crit comptés ; ok ignoré ; groupe absent → noData ; autre kind → hors périmètre', async () => {
    const clusterTarget: AlarmTarget = { kind: 'cluster', endpointId: 'e1', label: 'cluster' };
    const m1 = createEventRule('cpu_pct', clusterTarget, 90);
    const m2 = createEventRule('ram_pct', clusterTarget, 90);
    const m3 = createEventRule('disk_pct', clusterTarget, 90);
    // Membres INACTIFS (sinon réévalués à chaque tick → état écrasé + trames
    // parasites) ; l'état runtime est posé à la main.
    store.updateRule(m1.id, { active: false, currentState: 'warn' });
    store.updateRule(m2.id, { active: false, currentState: 'crit' });
    store.updateRule(m3.id, { active: false, currentState: 'ok' });
    // m3 ok → ignoré.
    const group = store.createGroup('g-lab', 'e1', [m1.id, m2.id, m3.id]);
    const groupTarget: AlarmTarget = { kind: 'group', endpointId: '', label: 'g-lab', groupId: group.id };
    createEventRule('group_alarm_count', groupTarget, 1); // 2 > 1 → warn
    await tick();
    expect(framesSent()).toHaveLength(1);
    expect(framesSent()[0]).toContain('group_alarm_count = 2');
    store.updateRule(m1.id, { currentState: 'ok' });
    await tick();
    expect(framesSent()).toHaveLength(2); // 1 ≤ 1 → récupération
    // Groupe absent → null (noData).
    store.deleteGroup(group.id);
    const rule2 = createEventRule('group_alarm_count', { kind: 'group', endpointId: '', label: 'gone', groupId: 'grp_inexistant' }, 0);
    void rule2;
    const before = getWhatIfCriticalExposed.mock.calls.length;
    await tick();
    expect(framesSent()).toHaveLength(2); // pas de trame (noData)
    expect(getWhatIfCriticalExposed.mock.calls.length).toBe(before); // ni appel whatif
  });
});

/**
 * Timeline unifiée (piste C1, GitHub #49) : chaque transition d'état RÉELLE
 * (alarme / récupération) est archivée dans le TimelineEventStore ; les
 * HEARTBEATS OK ne sont PAS des transitions → rien archivé.
 */
describe('AlarmEngine — archivage timeline (C1 #49)', () => {
  let dir: string;
  let store: NscaStore;
  let engine: AlarmEngine;
  let timelineEvents: Array<Record<string, unknown>>;
  let timelineAppend: ReturnType<typeof vi.fn>;
  let tasks: Array<Record<string, unknown>>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-11T12:00:00Z'));
    dir = mkdtempSync(path.join(tmpdir(), 'nsca-engine-timeline-'));
    store = new NscaStore(path.join(dir, 'centreon-nsca.json'), logger);
    store.init();
    store.setConfig({ enabled: true, okHeartbeatSeconds: 300, hostCheckSeconds: 0 });
    tasks = [];
    timelineEvents = [];
    timelineAppend = vi.fn((e: Record<string, unknown>) => timelineEvents.push(e));
    const poller = {
      getMulti: () =>
        ({
          endpoints: [
            { id: 'e1', snapshot: { vms: [], nodes: [{ node: 'pve1', online: true }], cluster: { quorumState: null, qdevice: 'unknown' }, audit: { findings: [] } } },
          ],
        }) as unknown as MultiDashboardSnapshot,
      getEndpointTasks: async () => tasks,
    } as unknown as Poller;
    // 9ᵉ argument : TimelineEventStore (mock {append}) — sensorData/sensorThresholds/notifier absents.
    engine = new AlarmEngine(store, poller, dir, logger, 3_600_000, undefined, undefined, undefined, { append: timelineAppend } as never);
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  async function tick() {
    vi.advanceTimersByTime(15_000);
    await engine.tick();
  }

  it('alarme puis récupération → 2 événements timeline (from/to + valeur effective)', async () => {
    store.createRule({
      name: 'CPU pve1',
      target: { kind: 'node', endpointId: 'e1', node: 'pve1', label: 'pve1' },
      metric: 'task_failed',
      operator: '>',
      threshold: 0,
      confirmSeconds: 0,
      severity: 'warn',
      pollerId: 'linux',
      centreonHost: 'pve1',
      centreonService: 'Prox4u-Alarm-task_failed',
      messageTemplate: '{{vm}} {{metric}} = {{value}} (seuil {{threshold}})',
      active: true,
      recoveryThreshold: null,
      suppressSeconds: 0,
      acknowledgedAt: null,
      acknowledgedBy: null,
      provisionStatus: 'ok',
      provisionMessage: '',
      lastSendState: null,
      lastSendMessage: '',
      lastAlarmAt: null,
      lastOkSendAt: null,
      lastOutput: '',
      currentState: 'ok',
    });
    const nowSec = Date.now() / 1000;
    tasks = [{ upid: 'a', node: 'pve1', type: 'vzdump', id: '', status: 'FAILED', starttime: nowSec - 60, endtime: nowSec - 30 }];
    await tick();
    expect(timelineEvents).toHaveLength(1);
    expect(timelineEvents[0]).toMatchObject({ kind: 'alarm', ruleName: 'CPU pve1', metric: 'task_failed', from: 'ok', to: 'warn', value: 1, threshold: 0, endpointId: 'e1', node: 'pve1' });
    tasks = [];
    await tick();
    expect(timelineEvents).toHaveLength(2);
    expect(timelineEvents[1]).toMatchObject({ from: 'warn', to: 'ok', value: 0 });
  });

  it('heartbeat OK (règle saine) → AUCUN événement timeline', async () => {
    store.createRule({
      name: 'CPU pve1',
      target: { kind: 'node', endpointId: 'e1', node: 'pve1', label: 'pve1' },
      metric: 'task_failed',
      operator: '>',
      threshold: 0,
      confirmSeconds: 0,
      severity: 'warn',
      pollerId: 'linux',
      centreonHost: 'pve1',
      centreonService: 'Prox4u-Alarm-task_failed',
      messageTemplate: '{{vm}} {{metric}} = {{value}} (seuil {{threshold}})',
      active: true,
      recoveryThreshold: null,
      suppressSeconds: 0,
      acknowledgedAt: null,
      acknowledgedBy: null,
      provisionStatus: 'ok',
      provisionMessage: '',
      lastSendState: null,
      lastSendMessage: '',
      lastAlarmAt: null,
      lastOkSendAt: null,
      lastOutput: '',
      currentState: 'ok',
    });
    await tick(); // état ok + heartbeat 300 s → trame OK envoyée
    expect(timelineAppend).not.toHaveBeenCalled();
    vi.advanceTimersByTime(300_000);
    await engine.tick(); // 2ᵉ heartbeat
    expect(timelineAppend).not.toHaveBeenCalled();
  });
});

/**
 * Dérive de configuration (piste D1, GitHub #50) : la métrique
 * `config_drift` vaut le nb d'écarts vs baseline retourné par
 * `poller.getEndpointDrift` — fire-once/clear-once par la machine à états.
 */
describe('AlarmEngine — métrique config_drift (D1 #50)', () => {
  let dir: string;
  let store: NscaStore;
  let engine: AlarmEngine;
  // DRF-E2 (plan 52) : `planned` optionnel — les écarts marqués « planifié »
  // (fenêtre de maintenance active) ne comptent PAS dans la métrique.
  let driftDiffs: Array<{ path: string; op: 'changed'; before: string; after: string; category: 'dc'; node?: string; planned?: boolean }>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-11T12:00:00Z'));
    dir = mkdtempSync(path.join(tmpdir(), 'nsca-engine-drift-'));
    store = new NscaStore(path.join(dir, 'centreon-nsca.json'), logger);
    store.init();
    store.setConfig({ enabled: true, okHeartbeatSeconds: 0, hostCheckSeconds: 0 });
    driftDiffs = [];
    vi.mocked(sendNscaFrames).mockClear();
    const poller = {
      getMulti: () =>
        ({
          endpoints: [
            { id: 'e1', snapshot: { vms: [], nodes: [{ node: 'pve1', online: true }], cluster: { quorumState: null, qdevice: 'unknown' }, audit: { findings: [] } } },
          ],
        }) as unknown as MultiDashboardSnapshot,
      getEndpointDrift: () => ({
        baselineAt: Date.now() - 3600_000,
        baseline: { categories: {}, collectedAt: Date.now() - 3600_000 },
        lastSnapshotAt: Date.now(),
        lastSnapshot: { categories: {}, collectedAt: Date.now() },
        diffs: driftDiffs,
      }),
    } as unknown as Poller;
    engine = new AlarmEngine(store, poller, dir, logger, 3_600_000, undefined, undefined, undefined, undefined);
    store.createRule({
      name: 'drift e1',
      target: { kind: 'cluster', endpointId: 'e1', label: 'cluster' },
      metric: 'config_drift',
      operator: '>',
      threshold: 0,
      confirmSeconds: 0,
      severity: 'warn',
      pollerId: 'linux',
      centreonHost: 'e1',
      centreonService: 'Prox4u-Alarm-CONFIG-DRIFT',
      messageTemplate: '{{metric}} = {{value}} (seuil {{threshold}})',
      active: true,
      recoveryThreshold: null,
      suppressSeconds: 0,
      acknowledgedAt: null,
      acknowledgedBy: null,
      provisionStatus: 'ok',
      provisionMessage: '',
      lastSendState: null,
      lastSendMessage: '',
      lastAlarmAt: null,
      lastOkSendAt: null,
      lastOutput: '',
      currentState: 'ok',
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  async function tick() {
    vi.advanceTimersByTime(15_000);
    await engine.tick();
  }

  it('2 écarts vs baseline (seuil 0) → alarme ; retour à 0 → récupération', async () => {
    driftDiffs = [
      { path: 'dc.keyboard', op: 'changed', before: 'fr', after: 'en', category: 'dc' },
      { path: 'vm.101.cores', op: 'changed', before: '4', after: '8', category: 'dc' },
    ];
    await tick();
    expect(framesSent()).toHaveLength(1); // fire (2 > 0)
    driftDiffs = [];
    await tick();
    expect(framesSent()).toHaveLength(2); // recovery (0 ≤ 0)
  });

  it('0 écart → heartbeat seulement, pas de fire', async () => {
    await tick();
    expect(framesSent()).toHaveLength(0);
  });

  // DRF-E2 (plan 52 — D10) : les écarts marqués « planifié » (fenêtre de
  // maintenance active au moment où l'écart est apparu) ne comptent PAS —
  // changement planifié = pas d'alarme.
  it('DRF-E2 : écart planned:true exclu du décompte ; planned:false/absent compté', async () => {
    driftDiffs = [
      { path: 'dc.mailentry', op: 'changed', before: 'a', after: 'b', category: 'dc', planned: true }, // planifié → exclu
      { path: 'dc.keyboard', op: 'changed', before: 'fr', after: 'en', category: 'dc' }, // non planifié → compté
    ];
    await tick();
    expect(framesSent()).toHaveLength(1); // fire (1 > 0 — pas 2)
    // Tout planifié → 0 → pas de fire (récupération immédiate, état déjà ok).
    driftDiffs = [{ path: 'dc.mailentry', op: 'changed', before: 'a', after: 'b', category: 'dc', planned: true }];
    await tick();
    expect(framesSent()).toHaveLength(2); // recovery (0 ≤ 0)
  });

  it('DRF-E2 non-régression : SANS marque planned (fenêtre absente) → décompte identique', async () => {
    // Aucun écart ne porte `planned` (state legacy / pas de fenêtre) : la
    // métrique compte TOUS les écarts — comportement pré-DRF-E2 inchangé.
    driftDiffs = [
      { path: 'dc.keyboard', op: 'changed', before: 'fr', after: 'en', category: 'dc' },
      { path: 'dc.mailentry', op: 'changed', before: 'a', after: 'b', category: 'dc' },
    ];
    await tick();
    expect(framesSent()).toHaveLength(1); // fire (2 > 0)
    // La trame NSCA porte la valeur COMPLÈTE (2) — décompte pré-DRF-E2.
    expect(framesSent()[0]).toContain('config_drift = 2');
  });
});

/**
 * 6.3 DRF (plan 57) — `config_drift_critical` : dont les écarts CRITIQUES
 * uniquement (driftSeverity 'crit' : sécurité + options dc), planned exclus ;
 * les acceptés sont appliqués à la baseline → déjà hors diffs.
 */
describe('AlarmEngine — métrique config_drift_critical (plan 57)', () => {
  let dir: string;
  let store: NscaStore;
  let engine: AlarmEngine;
  let driftDiffs: Array<{ path: string; op: 'changed'; before: string; after: string; category: 'dc' | 'firewall' | 'vm'; node?: string; planned?: boolean }>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-11T12:00:00Z'));
    dir = mkdtempSync(path.join(tmpdir(), 'nsca-engine-driftcrit-'));
    store = new NscaStore(path.join(dir, 'centreon-nsca.json'), logger);
    store.init();
    store.setConfig({ enabled: true, okHeartbeatSeconds: 0, hostCheckSeconds: 0 });
    driftDiffs = [];
    vi.mocked(sendNscaFrames).mockClear();
    const poller = {
      getMulti: () =>
        ({
          endpoints: [
            { id: 'e1', snapshot: { vms: [], nodes: [{ node: 'pve1', online: true }], cluster: { quorumState: null, qdevice: 'unknown' }, audit: { findings: [] } } },
          ],
        }) as unknown as MultiDashboardSnapshot,
      getEndpointDrift: () => ({
        baselineAt: Date.now() - 3600_000,
        baseline: { categories: {}, collectedAt: Date.now() - 3600_000 },
        lastSnapshotAt: Date.now(),
        lastSnapshot: { categories: {}, collectedAt: Date.now() },
        diffs: driftDiffs,
      }),
    } as unknown as Poller;
    engine = new AlarmEngine(store, poller, dir, logger, 3_600_000, undefined, undefined, undefined, undefined);
    store.createRule({
      name: 'drift crit e1',
      target: { kind: 'cluster', endpointId: 'e1', label: 'cluster' },
      metric: 'config_drift_critical',
      operator: '>',
      threshold: 0,
      confirmSeconds: 0,
      severity: 'warn',
      pollerId: 'linux',
      centreonHost: 'e1',
      centreonService: 'Prox4u-Alarm-CONFIG-DRIFT-CRIT',
      messageTemplate: '{{metric}} = {{value}} (seuil {{threshold}})',
      active: true,
      recoveryThreshold: null,
      suppressSeconds: 0,
      acknowledgedAt: null,
      acknowledgedBy: null,
      provisionStatus: 'ok',
      provisionMessage: '',
      lastSendState: null,
      lastSendMessage: '',
      lastAlarmAt: null,
      lastOkSendAt: null,
      lastOutput: '',
      currentState: 'ok',
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  async function tick() {
    vi.advanceTimersByTime(15_000);
    await engine.tick();
  }

  it('seuls les écarts CRITIQUES comptent ; mediums/low ignorés ; planned exclu ; récupération', async () => {
    driftDiffs = [
      { path: 'firewall.rules', op: 'changed', before: 'a', after: 'b', category: 'firewall' }, // crit → compté
      { path: 'vm.101.cores', op: 'changed', before: '4', after: '8', category: 'vm' }, // medium → ignoré
      { path: 'dc.keyboard', op: 'changed', before: 'fr', after: 'en', category: 'dc' }, // low → ignoré
      { path: 'ha.vm:101', op: 'changed', before: 'x', after: 'y', category: 'dc', planned: true }, // crit planifié → exclu
    ];
    await tick();
    expect(framesSent()).toHaveLength(1); // fire (1 crit > 0)
    expect(framesSent()[0]).toContain('config_drift_critical = 1');
    driftDiffs = [{ path: 'ha.vm:101', op: 'changed', before: 'x', after: 'y', category: 'dc', planned: true }];
    await tick();
    expect(framesSent()).toHaveLength(2); // recovery (0 ≤ 0)
  });

  it('aucun écart critique → heartbeat seulement (pas de fire)', async () => {
    driftDiffs = [{ path: 'vm.101.cores', op: 'changed', before: '4', after: '8', category: 'vm' }];
    await tick();
    expect(framesSent()).toHaveLength(0);
  });
});

// --- piste G5 (GitHub #55) : métrique api_latency_ms (échantillonnée) ----------------------

describe('AlarmEngine — api_latency_ms (G5 #55)', () => {
  let dir: string;
  let store: NscaStore;
  let engine: AlarmEngine;
  let multi: MultiDashboardSnapshot | null;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-11T12:00:00Z'));
    dir = mkdtempSync(path.join(tmpdir(), 'nsca-engine-g5-'));
    store = new NscaStore(path.join(dir, 'centreon-nsca.json'), logger);
    store.init();
    store.setConfig({ enabled: true, okHeartbeatSeconds: 0, hostCheckSeconds: 0 });
    multi = {
      endpoints: [
        {
          id: 'e1',
          apiLatencyMs: 900,
          snapshot: {
            vms: [],
            nodes: [
              { node: 'pve1', online: true, apiLatencyMs: 750 },
              { node: 'pve2', online: false, apiLatencyMs: null },
            ],
            cluster: { quorumState: null, qdevice: 'unknown' },
          },
        },
      ],
    } as unknown as MultiDashboardSnapshot;
    const poller = { getMulti: () => multi } as unknown as Poller;
    engine = new AlarmEngine(store, poller, dir, logger, 3_600_000);
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  function createLatencyRule(target: AlarmTarget, threshold: number) {
    return store.createRule({
      name: `Latence ${target.kind}`,
      target,
      metric: 'api_latency_ms',
      operator: '>',
      threshold,
      confirmSeconds: 0,
      severity: 'warn',
      pollerId: 'linux',
      centreonHost: 'pve1',
      centreonService: 'Prox4u-Alarm-API-LATENCY',
      messageTemplate: '{{metric}} = {{value}} ms (seuil {{threshold}} ms)',
      active: true,
      recoveryThreshold: null,
      suppressSeconds: 0,
      acknowledgedAt: null,
      acknowledgedBy: null,
      provisionStatus: 'ok',
      provisionMessage: '',
      lastSendState: null,
      lastSendMessage: '',
      lastAlarmAt: null,
      lastOkSendAt: null,
      lastOutput: '',
      currentState: 'ok',
    });
  }

  async function tick() {
    vi.advanceTimersByTime(15_000);
    await engine.tick();
  }

  const nodeTarget: AlarmTarget = { kind: 'node', endpointId: 'e1', node: 'pve1', label: 'pve1' };
  const offlineNodeTarget: AlarmTarget = { kind: 'node', endpointId: 'e1', node: 'pve2', label: 'pve2' };
  const clusterTarget: AlarmTarget = { kind: 'cluster', endpointId: 'e1', label: 'cluster' };

  it('cible nœud : apiLatencyMs 750 > 500 → alarme (échantillon, valeur dans la trame)', async () => {
    createLatencyRule(nodeTarget, 500);
    await tick();
    expect(framesSent()).toHaveLength(1);
    expect(framesSent()[0]).toContain('\t1\t'); // warn
    expect(framesSent()[0]).toContain('= 750');
  });

  it('cible nœud hors ligne (apiLatencyMs null) → pas d\'échantillon, aucune transition', async () => {
    createLatencyRule(offlineNodeTarget, 500);
    await tick();
    expect(framesSent()).toHaveLength(0);
  });

  it('cible cluster : latence endpoint (ep.apiLatencyMs) échantillonnée', async () => {
    createLatencyRule(clusterTarget, 500);
    await tick();
    expect(framesSent()).toHaveLength(1);
    expect(framesSent()[0]).toContain('= 900');
  });

  it('métrique ÉCHANTILLONNÉE : re-déclenchement NON à chaque tick (contraire à task_failed)', async () => {
    createLatencyRule(nodeTarget, 500);
    await tick();
    await tick(); // toujours > seuil → fire-once, pas de 2ᵉ trame
    expect(framesSent()).toHaveLength(1);
    // sous le seuil → récupération
    multi = {
      endpoints: [
        {
          id: 'e1',
          apiLatencyMs: 100,
          snapshot: {
            vms: [],
            nodes: [{ node: 'pve1', online: true, apiLatencyMs: 100 }],
            cluster: { quorumState: null, qdevice: 'unknown' },
          },
        },
      ],
    } as unknown as MultiDashboardSnapshot;
    await tick();
    expect(framesSent()).toHaveLength(2);
    expect(framesSent()[1]).toContain('\t0\t'); // code OK
  });

  it('endpoint indisponible (snapshot null) → pas d\'échantillon', async () => {
    createLatencyRule(nodeTarget, 500);
    multi = null;
    await tick();
    expect(framesSent()).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// R1 (ALM-A.1, plan 16) — renvoi différé des trames en échec + heartbeat
// d'état des règles firing + garde target.kind (S10.1, D2).
// ---------------------------------------------------------------------------

describe('AlarmEngine — R1 renvoi différé + heartbeat d\'état (ALM-A.1)', () => {
  let dir: string;
  let store: NscaStore;
  let engine: AlarmEngine;
  let vm: VmSummary;
  let vms: VmSummary[];

  const nscaMock = vi.mocked(sendNscaFrames);
  const okSend = { ok: true, code: null, message: 'trame acceptée (mock)' };
  const koSend = { ok: false, code: null, message: 'central injoignable (mock)' };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-17T12:00:00Z'));
    dir = mkdtempSync(path.join(tmpdir(), 'nsca-r1-'));
    store = new NscaStore(path.join(dir, 'centreon-nsca.json'), logger);
    store.init();
    // Heartbeats OFF par défaut dans ce describe (activés test par test).
    store.setConfig({ enabled: true, okHeartbeatSeconds: 0, stateHeartbeatSeconds: 0, hostCheckSeconds: 0 });
    nscaMock.mockImplementation(async () => okSend);
    vm = { vmid: 100, name: 'vm-100', status: 'running', cpuPct: 10 } as unknown as VmSummary;
    vms = [vm];
    const multi = {
      endpoints: [{ id: 'e1', snapshot: { vms, nodes: [], cluster: { quorumState: null, qdevice: 'unknown' } } }],
    } as unknown as MultiDashboardSnapshot;
    const poller = { getMulti: () => multi } as unknown as Poller;
    engine = new AlarmEngine(store, poller, dir, logger, 3_600_000);
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  function createRule(over: Record<string, unknown> = {}) {
    return store.createRule({
      name: 'CPU R1',
      target: { kind: 'vm', endpointId: 'e1', vmid: 100, label: 'vm-100' },
      metric: 'cpu_pct',
      operator: '>',
      threshold: 90,
      confirmSeconds: 0,
      severity: 'crit',
      pollerId: 'linux',
      centreonHost: 'vm-100',
      centreonService: 'Prox4u-Alarm-CPU',
      messageTemplate: '{{vm}} CPU {{value}}%',
      active: true,
      recoveryThreshold: 80,
      suppressSeconds: 0,
      acknowledgedAt: null,
      acknowledgedBy: null,
      provisionStatus: 'ok',
      provisionMessage: '',
      lastSendState: null,
      lastSendMessage: '',
      lastAlarmAt: null,
      lastOkSendAt: null,
      lastOutput: '',
      currentState: 'ok',
      ...over,
    });
  }

  async function tickAt(cpu: number, advanceMs: number) {
    vm.cpuPct = cpu;
    vi.advanceTimersByTime(advanceMs);
    await engine.tick();
  }

  it('échec d\'envoi → pendingResend posé, la MÊME trame est renvoyée au tick échu', async () => {
    createRule();
    // T0 : la trame d'alarme ÉCHOUE (central down).
    nscaMock.mockResolvedValueOnce(koSend);
    await tickAt(95, 0);
    expect(framesSent()).toHaveLength(1);
    const failedFrame = framesSent()[0];
    const r0 = store.ruleById(store.listRules()[0].id)!;
    expect(r0.currentState).toBe('crit'); // transition consommée (pas de boucle)
    expect(r0.pendingResend?.frame).toBe(failedFrame);
    expect(r0.pendingResend?.attempts).toBe(1);
    expect(r0.pendingResend?.nextAt).toBe(Date.now() + 15_000);
    // T0+14 s : pas encore échu → aucun renvoi.
    await tickAt(95, 14_000);
    expect(framesSent()).toHaveLength(1);
    // T0+15 s : renvoi (mock de nouveau OK) → trame IDENTIQUE, champ consommé.
    await tickAt(95, 1_000);
    expect(framesSent()).toHaveLength(2);
    expect(framesSent()[1]).toBe(failedFrame);
    expect(store.listRules()[0].pendingResend ?? null).toBeNull();
    expect(store.listRules()[0].lastSendState).toBe('ok');
    // Toujours en alarme — le renvoi ne crée PAS de récupération ni de doublon.
    expect(store.listRules()[0].currentState).toBe('crit');
    expect(framesSent().filter((f) => f === failedFrame)).toHaveLength(2);
  });

  it('backoff du renvoi : 15 s → 30 s → 1 min → 5 min (plafonné)', async () => {
    createRule();
    nscaMock.mockResolvedValue(koSend); // échec persistant
    await tickAt(95, 0); // T0 : alarme en échec → nextAt +15 s
    let r = store.listRules()[0];
    expect(r.pendingResend?.nextAt).toBe(Date.now() + 15_000);
    await tickAt(95, 15_000); // T0+15 : renvoi #1 échoue → +30 s
    r = store.listRules()[0];
    expect(r.pendingResend?.attempts).toBe(2);
    expect(r.pendingResend?.nextAt).toBe(Date.now() + 30_000);
    await tickAt(95, 30_000); // T0+45 : renvoi #2 échoue → +60 s
    expect(store.listRules()[0].pendingResend?.attempts).toBe(3);
    expect(store.listRules()[0].pendingResend?.nextAt).toBe(Date.now() + 60_000);
    await tickAt(95, 60_000); // T0+105 : renvoi #3 échoue → +5 min
    expect(store.listRules()[0].pendingResend?.attempts).toBe(4);
    expect(store.listRules()[0].pendingResend?.nextAt).toBe(Date.now() + 300_000);
    await tickAt(95, 300_000); // renvoi #4 échoue → plafond 5 min conservé
    expect(store.listRules()[0].pendingResend?.attempts).toBe(5);
    expect(store.listRules()[0].pendingResend?.nextAt).toBe(Date.now() + 300_000);
    // Une seule trame d'alarme (T0) + 4 renvois — pas de nouvelle transition.
    expect(framesSent()).toHaveLength(5);
  });

  it('succès au renvoi après échecs → pendingResend consommé, plus aucun envoi', async () => {
    createRule();
    nscaMock.mockResolvedValueOnce(koSend); // T0 échoue
    await tickAt(95, 0);
    expect(store.listRules()[0].pendingResend).not.toBeNull();
    await tickAt(95, 15_000); // renvoi réussit (implémentation par défaut OK)
    expect(store.listRules()[0].pendingResend ?? null).toBeNull();
    const count = framesSent().length;
    await tickAt(95, 600_000); // plus rien d'échu → stable
    expect(framesSent()).toHaveLength(count);
  });

  it('heartbeat d\'état : règle firing → trame code 2 périodique, pas de doublon juste après la transition', async () => {
    store.setConfig({ enabled: true, okHeartbeatSeconds: 0, stateHeartbeatSeconds: 60, hostCheckSeconds: 0 });
    createRule();
    await tickAt(95, 0); // T0 : ALARME (1 trame)
    expect(framesSent()).toHaveLength(1);
    await tickAt(95, 45_000); // T0+45 < 60 → rien
    expect(framesSent()).toHaveLength(1);
    await tickAt(95, 15_000); // T0+60 → heartbeat d'état (code 2)
    expect(framesSent()).toHaveLength(2);
    expect(framesSent()[1]).toContain('\t2\t');
    expect(framesSent()[1]).toContain('vm-100\tProx4u-Alarm-CPU');
    await tickAt(95, 45_000); // T0+105 : 45 s après le heartbeat → rien
    expect(framesSent()).toHaveLength(2);
    await tickAt(95, 15_000); // T0+120 → nouveau heartbeat
    expect(framesSent()).toHaveLength(3);
    expect(store.listRules()[0].currentState).toBe('crit'); // jamais basculé
  });

  it('heartbeat d\'état = 0 → désactivé ; absent → défaut = okHeartbeatSeconds', async () => {
    // store.setConfig({ stateHeartbeatSeconds: 0 }) (beforeEach) → aucune trame
    // périodique en alarme (déjà vérifié implicitement : les tests de renvoi
    // ci-dessus n'émettent QUE les trames de transition + renvois).
    createRule();
    await tickAt(95, 0);
    await tickAt(95, 600_000);
    expect(framesSent()).toHaveLength(1); // uniquement la transition
    // Normalisation du store : EXPLICITE prime (0 conservé même si
    // okHeartbeatSeconds change) ; ABSENT (fichier neuf) → défaut = okHeartbeat.
    store.setConfig({ okHeartbeatSeconds: 120 });
    expect(store.getConfig().stateHeartbeatSeconds).toBe(0); // explicite 0 > défaut
    const store2 = new NscaStore(path.join(dir, 'autre.json'), logger);
    store2.init();
    store2.setConfig({ okHeartbeatSeconds: 120 });
    expect(store2.getConfig().stateHeartbeatSeconds).toBe(120); // absent → okHeartbeat
    store2.setConfig({ stateHeartbeatSeconds: 45 });
    expect(store2.getConfig().stateHeartbeatSeconds).toBe(45);
  });

  it('heartbeat d\'état SUSPENDU tant qu\'un renvoi différé est en attente (pas de doublon)', async () => {
    store.setConfig({ enabled: true, okHeartbeatSeconds: 0, stateHeartbeatSeconds: 60, hostCheckSeconds: 0 });
    createRule();
    nscaMock.mockResolvedValueOnce(koSend); // la transition échoue
    await tickAt(95, 0);
    expect(framesSent()).toHaveLength(1); // trame d'alarme en échec → pendingResend
    // T0+60 : le heartbeat d'état serait échu, MAIS pendingResend (15 s) porte
    // la même trame → pas de doublon : seul le renvoi différé part.
    await tickAt(95, 60_000);
    expect(framesSent()).toHaveLength(2);
    expect(framesSent()[1]).toBe(framesSent()[0]); // le RENVOI, pas un 2nd heartbeat
  });

  it('échec d\'un heartbeat OK → renvoi différé de la même trame (R1 généralisé)', async () => {
    store.setConfig({ enabled: true, okHeartbeatSeconds: 60, stateHeartbeatSeconds: 0, hostCheckSeconds: 0 });
    createRule();
    nscaMock.mockResolvedValueOnce(koSend); // T0 : heartbeat OK échoue
    await tickAt(10, 0);
    expect(framesSent()).toHaveLength(1);
    expect(framesSent()[0]).toContain('\t0\t'); // code OK
    expect(store.listRules()[0].pendingResend?.frame).toBe(framesSent()[0]);
    await tickAt(10, 15_000); // renvoi réussi
    expect(framesSent()).toHaveLength(2);
    expect(framesSent()[1]).toBe(framesSent()[0]);
    expect(store.listRules()[0].pendingResend ?? null).toBeNull();
  });

  it('récupération en échec → la trame code 0 est renvoyée (dernière trame gagnante)', async () => {
    createRule();
    await tickAt(95, 0); // alarme OK
    nscaMock.mockResolvedValueOnce(koSend); // la récupération échoue
    await tickAt(75, 15_000);
    const r = store.listRules()[0];
    expect(r.currentState).toBe('ok'); // transition consommée
    expect(r.pendingResend?.frame).toContain('\t0\t'); // c'est la trame de RÉCUP qui est en attente
    await tickAt(75, 15_000); // renvoi réussi
    expect(store.listRules()[0].pendingResend ?? null).toBeNull();
    expect(framesSent()[framesSent().length - 1]).toContain('\t0\t');
  });

  it('garde S10.1 (D2) : target.kind planned → aucune évaluation ; check hôte → UNKNOWN explicite', async () => {
    store.setConfig({ enabled: true, okHeartbeatSeconds: 0, stateHeartbeatSeconds: 0, hostCheckSeconds: 60 });
    // Règle « planned » (contractuelle S10 — pas encore implémentée).
    // 6.2 BKP-A + 6.1 ALM-F (plan 57) : pbs et group sont passés LIVE —
    // toutes les 6 sortes le sont ; l'exemple planned restant est une sorte
    // INCONNUE (garde ALM-A : UNKNOWN explicite, jamais quorum).
    createRule({
      name: 'Bogus future',
      target: { kind: 'bogus' as never, endpointId: 'e1', label: 'bog1' },
      centreonHost: 'grp-host',
      centreonService: 'Prox4u-Alarm-BOGUS',
    });
    await tickAt(95, 0);
    // Aucune trame de SERVICE (jamais la branche cluster/quorum par défaut) ;
    // le check hôte (échu dès T0 : hostLastSend vide) part en UNKNOWN.
    expect(framesSent()).toHaveLength(1);
    expect(framesSent()[0]).toContain('grp-host\t3\t');
    expect(framesSent()[0]).toContain('pas encore géré');
    expect(store.listRules()[0].currentState).toBe('ok');
    // Tick suivant : toujours aucune trame de service, check hôte périodique.
    await tickAt(95, 60_000);
    expect(framesSent()).toHaveLength(2);
    expect(framesSent()[1]).toContain('grp-host\t3\t');
  });
});

// ---------------------------------------------------------------------------
// R2 (ALM-A.2, plan 16) — tick deux phases, envoi NSCA par trame (correctif
// E2E 2026-12-17 : nsca-ng-client 1.6 refuse le multi-trames stdin → lot de 1,
// parallélisme borné) + disjoncteur par destination (3 envois en échec →
// suspension 60 s → renvoi différé R1).
// ---------------------------------------------------------------------------

describe('AlarmEngine — R2 envoi groupé + disjoncteur (ALM-A.2)', () => {
  let dir: string;
  let store: NscaStore;
  let engine: AlarmEngine;
  let vm: VmSummary;

  const framesMock = vi.mocked(sendNscaFrames);
  const okSend = { ok: true, code: null, message: 'trame acceptée (mock)' };
  const koSend = { ok: false, code: null, message: 'central injoignable (mock)' };
  /** Nombre d'invocations send_nsca (1 par lot de destination). */
  const callCount = () => framesMock.mock.calls.length;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-17T12:00:00Z'));
    dir = mkdtempSync(path.join(tmpdir(), 'nsca-r2-'));
    store = new NscaStore(path.join(dir, 'centreon-nsca.json'), logger);
    store.init();
    store.setConfig({ enabled: true, okHeartbeatSeconds: 0, stateHeartbeatSeconds: 0, hostCheckSeconds: 0 });
    framesMock.mockImplementation(async () => okSend);
    vm = { vmid: 100, name: 'vm-100', status: 'running', cpuPct: 10 } as unknown as VmSummary;
    const multi = {
      endpoints: [{ id: 'e1', snapshot: { vms: [vm], nodes: [], cluster: { quorumState: null, qdevice: 'unknown' } } }],
    } as unknown as MultiDashboardSnapshot;
    const poller = { getMulti: () => multi } as unknown as Poller;
    engine = new AlarmEngine(store, poller, dir, logger, 3_600_000);
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  function createRule(n: number, over: Record<string, unknown> = {}) {
    return store.createRule({
      name: `R2-${n}`,
      target: { kind: 'vm', endpointId: 'e1', vmid: 100, label: 'vm-100' },
      metric: 'cpu_pct',
      operator: '>',
      threshold: 90,
      confirmSeconds: 0,
      severity: 'crit',
      pollerId: 'linux',
      centreonHost: 'vm-100',
      centreonService: `Prox4u-Alarm-R2-${n}`,
      messageTemplate: '{{vm}} CPU {{value}}%',
      active: true,
      recoveryThreshold: 80,
      suppressSeconds: 0,
      acknowledgedAt: null,
      acknowledgedBy: null,
      provisionStatus: 'ok',
      provisionMessage: '',
      lastSendState: null,
      lastSendMessage: '',
      lastAlarmAt: null,
      lastOkSendAt: null,
      lastOutput: '',
      currentState: 'ok',
      ...over,
    });
  }

  async function tickAt(cpu: number, advanceMs: number) {
    vm.cpuPct = cpu;
    vi.advanceTimersByTime(advanceMs);
    await engine.tick();
  }

  it('250 règles → 250 appels send_nsca (1 trame par invocation), tout envoyé sans perte', async () => {
    for (let i = 0; i < 250; i++) createRule(i);
    await tickAt(95, 0);
    // Correctif E2E 2026-12-17 : le multi-trames stdin est refusé par
    // nsca-ng-client 1.6 → UNE trame par invocation (parallélisme borné).
    expect(callCount()).toBe(250);
    for (const c of framesMock.mock.calls) expect(c[1]).toHaveLength(1);
    expect(framesSent()).toHaveLength(250);
    // Aucune trame perdue : toutes les règles en alarme, rien en renvoi différé.
    for (const r of store.listRules()) {
      expect(r.currentState).toBe('crit');
      expect(r.pendingResend ?? null).toBeNull();
    }
  }, 30_000);

  it('multi-destination : trames dirigées vers l\'IP du poller (serveur par appel)', async () => {
    store.setConfig({ nsca: { server: 'central.local', port: 5668, encrypt: true, password: 'x' } });
    store.setPollers([
      { id: 'linux', name: 'Linux', ip: '10.9.8.7' },
      { id: 'windows', name: 'Windows' }, // pas d'IP → serveur central
    ]);
    createRule(1, { pollerId: 'linux' });
    createRule(2, { pollerId: 'windows' });
    createRule(3, { pollerId: 'linux' });
    await tickAt(95, 0);
    expect(callCount()).toBe(3);
    const servers = framesMock.mock.calls.map((c) => (c[0] as { server: string }).server).sort();
    expect(servers).toEqual(['10.9.8.7', '10.9.8.7', 'central.local']);
    expect(framesSent()).toHaveLength(3);
  });

  it('disjoncteur : 3 envois en échec → destination suspendue 60 s, trames en renvoi différé puis retransmises', async () => {
    for (let i = 0; i < 30; i++) createRule(i);
    framesMock.mockResolvedValue(koSend); // échec persistant
    await tickAt(95, 0); // T0 : les 3 premiers envois échouent → disjoncteur OUVERT (T0+60 s)
    expect(callCount()).toBeGreaterThanOrEqual(3);
    for (const r of store.listRules()) {
      expect(r.pendingResend?.attempts).toBe(1);
      expect(r.pendingResend?.nextAt).toBe(Date.now() + 15_000);
    }
    // T0+15 : renvois éouis MAIS destination suspendue → AUCUN appel send_nsca.
    await tickAt(95, 15_000);
    expect(callCount()).toBeGreaterThanOrEqual(3); // aucun appel supplémentaire
    const countAfterSuspend = callCount();
    expect(store.listRules()[0].pendingResend?.attempts).toBe(2);
    // T0+45 : toujours suspendu (jusqu'à T0+60) → backoff 1 min.
    await tickAt(95, 30_000);
    expect(callCount()).toBe(countAfterSuspend);
    expect(store.listRules()[0].pendingResend?.attempts).toBe(3);
    expect(store.listRules()[0].pendingResend?.nextAt).toBe(Date.now() + 60_000);
    // T0+105 : suspension levée → renvois réels (succès) → tout est consommé.
    framesMock.mockImplementation(async () => okSend);
    await tickAt(95, 60_000);
    expect(callCount()).toBeGreaterThan(countAfterSuspend);
    for (const r of store.listRules()) {
      expect(r.pendingResend ?? null).toBeNull();
      expect(r.lastSendState).toBe('ok');
    }
  }, 30_000);

  it('disjoncteur : le compteur est RÉINITIALISÉ par un succès (échecs non consécutifs ne suspendent pas)', async () => {
    // Check hôte toutes les 15 s = 1 trame/tick, réessayé à chaque tick en échec.
    store.setConfig({ enabled: true, okHeartbeatSeconds: 0, stateHeartbeatSeconds: 0, hostCheckSeconds: 15 });
    createRule(1);
    // Séquence : É, É, OK, É, É, É → le succès réinitialise : la suspension ne
    // vient qu'au 3ᵉ échec CONSÉCUTIF (le 6ᵉ appel). Sans réinitialisation,
    // le disjoncteur aurait ouvert au 4ᵉ appel (2+1) et suspendu les suivants.
    framesMock
      .mockResolvedValueOnce(koSend) // T0
      .mockResolvedValueOnce(koSend) // T1
      .mockResolvedValueOnce(okSend) // T2 — réinitialisation
      .mockResolvedValueOnce(koSend) // T3
      .mockResolvedValueOnce(koSend) // T4
      .mockResolvedValueOnce(koSend); // T5 — 3ᵉ consécutif → OUVERT (jusqu'à T5+60)
    for (let i = 0; i < 6; i++) await tickAt(10, 15_000);
    expect(callCount()).toBe(6);
    // T6 : destination suspendue → aucun appel send_nsca (trame hôte réessayée au tick suivant).
    await tickAt(10, 15_000);
    expect(callCount()).toBe(6);
  });
});

/**
 * R4 (ALM-B.1, plan 17) — « pas de donnée » JUSTIFIÉ : au-delà de
 * `noDataSeconds` sans échantillon, la règle bascule en état Inconnu (trame
 * code 3 — ou code 2 si `noDataState='crit'`) avec sa RAISON ; `keep` = état
 * figé (historique) ; 0 = désactivé. Retour de donnée = réévaluation normale.
 */
describe('ALM-B.1 — R4 état Inconnu « pas de donnée »', () => {
  const T0 = Date.parse('2026-11-27T12:00:00Z');
  let dir: string;
  let store: NscaStore;
  let engine: AlarmEngine;
  let vm: VmSummary;
  let vms: VmSummary[];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(T0));
    dir = mkdtempSync(path.join(tmpdir(), 'nsca-r4-'));
    store = new NscaStore(path.join(dir, 'centreon-nsca.json'), logger);
    store.init();
    store.setConfig({ enabled: true, okHeartbeatSeconds: 0, hostCheckSeconds: 0 });
    vm = { vmid: 100, name: 'vm-100', status: 'running', cpuPct: 10 } as unknown as VmSummary;
    vms = [vm];
    const multi = {
      endpoints: [{ id: 'e1', snapshot: { vms, nodes: [], cluster: { quorumState: null, qdevice: 'unknown' } } }],
    } as unknown as MultiDashboardSnapshot;
    const poller = { getMulti: () => multi } as unknown as Poller;
    engine = new AlarmEngine(store, poller, dir, logger, 3_600_000);
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  function createRule(over: Record<string, unknown> = {}) {
    return store.createRule({
      name: 'CPU R4',
      target: { kind: 'vm', endpointId: 'e1', vmid: 100, label: 'vm-100' },
      metric: 'cpu_pct',
      operator: '>',
      threshold: 90,
      confirmSeconds: 0,
      severity: 'crit',
      pollerId: 'linux',
      centreonHost: 'vm-100',
      centreonService: 'Prox4u-Alarm-CPU-R4',
      messageTemplate: '{{vm}} CPU {{value}}%',
      active: true,
      recoveryThreshold: 80,
      suppressSeconds: 0,
      acknowledgedAt: null,
      acknowledgedBy: null,
      provisionStatus: 'ok',
      provisionMessage: '',
      lastSendState: null,
      lastSendMessage: '',
      lastAlarmAt: null,
      lastOkSendAt: null,
      lastOutput: '',
      currentState: 'ok',
      ...over,
    });
  }

  /** Un tick ; `v` null = pas d'échantillon (métrique indisponible). */
  async function tickCpu(v: number | null, advanceMs = 15_000) {
    vm.cpuPct = v as number;
    vi.advanceTimersByTime(advanceMs);
    await engine.tick();
  }

  /** Bascule en Inconnu (noDataSeconds=60) — échantillon puis 5 ticks sans donnée. */
  async function gotoUnknown(over: Record<string, unknown> = {}) {
    const rule = createRule({ noDataSeconds: 60, ...over });
    await tickCpu(10); // T15 : échantillon (lastSampleSeen = T15)
    for (let i = 0; i < 5; i++) await tickCpu(null); // T30…T90 — bascule à T90
    expect(store.ruleById(rule.id)!.lastUnknownReason).not.toBeNull();
    return rule;
  }

  it('bascule en Inconnu après noDataSeconds : trame code 3 + raison metric-unavailable', async () => {
    const rule = createRule({ noDataSeconds: 60 });
    await tickCpu(10); // T15 — échantillon
    expect(framesSent()).toHaveLength(0);
    for (let i = 0; i < 4; i++) await tickCpu(null); // T30…T75 — pas encore
    expect(framesSent()).toHaveLength(0);
    await tickCpu(null); // T90 — 60 s sans échantillon → bascule
    expect(framesSent()).toHaveLength(1);
    expect(framesSent()[0]).toContain('vm-100\tProx4u-Alarm-CPU-R4\t3\t');
    expect(framesSent()[0]).toContain('PAS DE DONNÉE');
    expect(framesSent()[0]).toContain('métrique indisponible');
    const r = store.ruleById(rule.id)!;
    expect(r.currentState).toBe('unknown');
    expect(r.lastUnknownReason).toBe('metric-unavailable');
    expect(r.lastSampleAt).toBe(T0 + 15_000); // dernier échantillon vu (T15)
  });

  it('noDataSeconds = 0 → désactivé : jamais de bascule (comportement historique)', async () => {
    const rule = createRule({ noDataSeconds: 0 });
    await tickCpu(10);
    for (let i = 0; i < 10; i++) await tickCpu(null); // 150 s sans donnée
    expect(framesSent()).toHaveLength(0);
    expect(store.ruleById(rule.id)!.currentState).toBe('ok');
    expect(store.ruleById(rule.id)!.lastUnknownReason).toBeNull();
  });

  it("noDataState = 'keep' → état figé (aucune trame, comportement historique)", async () => {
    const rule = createRule({ noDataSeconds: 60, noDataState: 'keep' });
    await tickCpu(10);
    for (let i = 0; i < 10; i++) await tickCpu(null);
    expect(framesSent()).toHaveLength(0);
    expect(store.ruleById(rule.id)!.currentState).toBe('ok');
  });

  it("noDataState = 'crit' → trame code 2 (état CRITIQUE) + raison", async () => {
    const rule = createRule({ noDataSeconds: 60, noDataState: 'crit' });
    await tickCpu(10);
    for (let i = 0; i < 5; i++) await tickCpu(null);
    expect(framesSent()).toHaveLength(1);
    expect(framesSent()[0]).toContain('\t2\t');
    const r = store.ruleById(rule.id)!;
    expect(r.currentState).toBe('crit');
    expect(r.lastUnknownReason).toBe('metric-unavailable');
  });

  it('raison target-missing : VM absente du snapshot (endpoint joignable)', async () => {
    const rule = createRule({ noDataSeconds: 60, target: { kind: 'vm', endpointId: 'e1', vmid: 999, label: 'vm-999' } });
    for (let i = 0; i < 5; i++) await tickCpu(null);
    expect(framesSent()).toHaveLength(1);
    expect(framesSent()[0]).toContain('PAS DE DONNÉE');
    expect(store.ruleById(rule.id)!.lastUnknownReason).toBe('target-missing');
  });

  it('raison endpoint-down : endpoint absent du snapshot multi', async () => {
    const multiEmpty = { endpoints: [] } as unknown as MultiDashboardSnapshot;
    const pollerEmpty = { getMulti: () => multiEmpty } as unknown as Poller;
    const eng = new AlarmEngine(store, pollerEmpty, dir, logger, 3_600_000);
    createRule({ noDataSeconds: 60 });
    for (let i = 0; i < 5; i++) {
      vi.advanceTimersByTime(15_000);
      await eng.tick();
    }
    expect(framesSent()).toHaveLength(1);
    expect(framesSent()[0]).toContain('\t3\t');
    expect(store.listRules()[0]!.lastUnknownReason).toBe('endpoint-down');
  });

  it('retour de donnée sain → RÉCUPÉRATION code 0 + état « pas de donnée » levé', async () => {
    const rule = await gotoUnknown();
    expect(framesSent()).toHaveLength(1);
    await tickCpu(10); // données revenues (10 < 90)
    expect(framesSent()).toHaveLength(2);
    expect(framesSent()[1]).toContain('\t0\t');
    expect(framesSent()[1]).toContain('pas de donnée');
    const r = store.ruleById(rule.id)!;
    expect(r.currentState).toBe('ok');
    expect(r.lastUnknownReason).toBeNull();
  });

  it('retour de donnée ENCORE EN VIOLATION → ALARME immédiate (pas de fenêtre d\'attente)', async () => {
    const rule = await gotoUnknown();
    expect(framesSent()).toHaveLength(1);
    await tickCpu(95); // 95 > 90 → alarme dès le retour
    expect(framesSent()).toHaveLength(2);
    expect(framesSent()[1]).toContain('\t2\t');
    const r = store.ruleById(rule.id)!;
    expect(r.currentState).toBe('crit');
    expect(r.lastUnknownReason).toBeNull();
  });

  it('état Inconnu persistant → re-annoncé par le heartbeat d\'état (R1)', async () => {
    store.setConfig({ enabled: true, okHeartbeatSeconds: 0, stateHeartbeatSeconds: 60, hostCheckSeconds: 0 });
    await gotoUnknown(); // bascule à T90 (stateLastSend = T90)
    expect(framesSent()).toHaveLength(1);
    for (let i = 0; i < 3; i++) await tickCpu(null); // T105, T120, T135
    expect(framesSent()).toHaveLength(1); // pas encore (60 s non écoulées)
    await tickCpu(null); // T150 — 60 s après la bascule → re-annonce
    expect(framesSent()).toHaveLength(2);
    expect(framesSent()[1]).toContain('\t3\t');
    expect(framesSent()[1]).toContain('PAS DE DONNÉE');
  });

  it('règle désactivée → la période sans échantillon est PURGÉE (pas de bascule au réveil)', async () => {
    const rule = createRule({ noDataSeconds: 60 });
    await tickCpu(null); // T15 — noDataSince armé
    store.updateRule(rule.id, { active: false });
    for (let i = 0; i < 10; i++) await tickCpu(null); // désactivée : rien
    store.updateRule(rule.id, { active: true });
    await tickCpu(null); // T180 — réveil : la période repart de ZÉRO (pas de bascule)
    expect(framesSent()).toHaveLength(0);
    expect(store.ruleById(rule.id)!.currentState).toBe('ok');
  });
});

/**
 * R5 (ALM-B.3, plan 17) — VM REMPLACÉE : empreinte d'identité (nom de la VM
 * mémorisé à la création) ≠ nom courant → état Inconnu IMMÉDIAT
 * (`target-replaced`), sans attendre noDataSeconds. Règle héritée (empreinte
 * absente) → mémorisation silencieuse au premier tick. « Rattacher »
 * (updateRule de l'empreinte) → réévaluation normale.
 */
describe('ALM-B.3 — R5 identité des cibles (empreinte VM)', () => {
  let dir: string;
  let store: NscaStore;
  let engine: AlarmEngine;
  let vm: VmSummary;
  let vms: VmSummary[];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-18T12:00:00Z'));
    dir = mkdtempSync(path.join(tmpdir(), 'nsca-r5-'));
    store = new NscaStore(path.join(dir, 'centreon-nsca.json'), logger);
    store.init();
    store.setConfig({ enabled: true, okHeartbeatSeconds: 0, hostCheckSeconds: 0 });
    vm = { vmid: 100, name: 'vm-100', status: 'running', cpuPct: 10 } as unknown as VmSummary;
    vms = [vm];
    const multi = {
      endpoints: [{ id: 'e1', snapshot: { vms, nodes: [], cluster: { quorumState: null, qdevice: 'unknown' } } }],
    } as unknown as MultiDashboardSnapshot;
    const poller = { getMulti: () => multi } as unknown as Poller;
    engine = new AlarmEngine(store, poller, dir, logger, 3_600_000);
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  function createRule(over: Record<string, unknown> = {}) {
    return store.createRule({
      name: 'CPU R5',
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
      recoveryThreshold: 80,
      suppressSeconds: 0,
      acknowledgedAt: null,
      acknowledgedBy: null,
      provisionStatus: 'ok',
      provisionMessage: '',
      lastSendState: null,
      lastSendMessage: '',
      lastAlarmAt: null,
      lastOkSendAt: null,
      lastOutput: '',
      currentState: 'ok',
      ...over,
    });
  }

  async function tickCpu(v: number, advanceMs = 15_000) {
    vm.cpuPct = v;
    vi.advanceTimersByTime(advanceMs);
    await engine.tick();
  }

  it('règle héritée (empreinte absente) → mémorisée au 1er tick SANS alerte, évaluation normale', async () => {
    const rule = createRule(); // pas de targetFingerprint (null après migration)
    await tickCpu(10);
    expect(framesSent()).toHaveLength(0);
    expect(store.ruleById(rule.id)!.targetFingerprint).toBe('vm-100');
    await tickCpu(95); // l'évaluation continue normalement
    expect(framesSent()).toHaveLength(1);
    expect(framesSent()[0]).toContain('\t2\t');
  });

  it('VM remplacée (nom ≠ empreinte) → Inconnu IMMÉDIAT target-replaced (pas de noDataSeconds)', async () => {
    createRule({ targetFingerprint: 'vm-100' });
    vm.name = 'db03'; // le vmid 100 a été réattribué à une autre VM
    await tickCpu(10); // 1er tick après le remplacement — IMMÉDIAT
    expect(framesSent()).toHaveLength(1);
    expect(framesSent()[0]).toContain('\t3\t');
    expect(framesSent()[0]).toContain('CIBLE REMPLACÉE');
    expect(framesSent()[0]).toContain('vm-100');
    expect(framesSent()[0]).toContain('db03');
    const r = store.listRules()[0]!;
    expect(r.currentState).toBe('unknown');
    expect(r.lastUnknownReason).toBe('target-replaced');
  });

  it('rattachement (empreinte recalculée) → réévaluation normale (récupération code 0)', async () => {
    const rule = createRule({ targetFingerprint: 'vm-100' });
    vm.name = 'db03';
    await tickCpu(10); // Inconnu target-replaced
    expect(framesSent()).toHaveLength(1);
    // « Rattacher » : l'API recalcule l'empreinte depuis le snapshot.
    store.updateRule(rule.id, { targetFingerprint: 'db03', target: { ...rule.target, label: 'db03' } });
    await tickCpu(10); // données conformes → normalisation
    expect(framesSent()).toHaveLength(2);
    expect(framesSent()[1]).toContain('\t0\t');
    expect(store.ruleById(rule.id)!.currentState).toBe('ok');
    expect(store.ruleById(rule.id)!.lastUnknownReason).toBeNull();
  });

  it('empreinte conforme → aucune détection (pas de faux positif)', async () => {
    createRule({ targetFingerprint: 'vm-100' });
    for (let i = 0; i < 5; i++) await tickCpu(10);
    expect(framesSent()).toHaveLength(0);
    expect(store.listRules()[0]!.lastUnknownReason).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// ALM-D (plan 32 vague 2) — état vivant runtime (lastValue / stateChangedAt /
// lastSendAt, add-only D6) + overlay « alarms » publié sur le bus (K5).
// ---------------------------------------------------------------------------

describe('ALM-D — état vivant runtime + canal bus « alarms » (K5)', () => {
  let dir: string;
  let store: NscaStore;
  let engine: AlarmEngine;
  let poller: Poller;
  let vm: VmSummary;
  let vms: VmSummary[];
  /** Bus mock — capture les publications (canal + payload). */
  let busPublishes: { channel: string; payload: unknown }[];
  const bus = {
    publish: (channel: string, payload: unknown) => { busPublishes.push({ channel, payload }); },
    subscribe: () => () => undefined,
  };
  const koSend = { ok: false, code: null, message: 'central injoignable (mock)' };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-27T12:00:00Z'));
    dir = mkdtempSync(path.join(tmpdir(), 'nsca-almd-'));
    store = new NscaStore(path.join(dir, 'centreon-nsca.json'), logger);
    store.init();
    store.setConfig({ enabled: true, okHeartbeatSeconds: 0, hostCheckSeconds: 0 });
    vm = { vmid: 100, name: 'vm-100', status: 'running', cpuPct: 10 } as unknown as VmSummary;
    vms = [vm];
    const multi = {
      endpoints: [{ id: 'e1', snapshot: { vms, nodes: [], cluster: { quorumState: null, qdevice: 'unknown' } } }],
    } as unknown as MultiDashboardSnapshot;
    poller = { getMulti: () => multi } as unknown as Poller;
    busPublishes = [];
    engine = new AlarmEngine(store, poller, dir, logger, 3_600_000, undefined, undefined, undefined, undefined, undefined, bus as never);
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  function createRule(over: Record<string, unknown> = {}) {
    return store.createRule({
      name: 'CPU test',
      target: { kind: 'vm', endpointId: 'e1', vmid: 100, label: 'vm-100' },
      metric: 'cpu_pct',
      operator: '>',
      threshold: 90,
      confirmSeconds: 0,
      severity: 'crit',
      pollerId: 'linux',
      centreonHost: 'vm-100',
      centreonService: 'Prox4u-Alarm-CPU',
      messageTemplate: '{{vm}} CPU {{value}}%',
      active: true,
      recoveryThreshold: 80,
      suppressSeconds: 0,
      acknowledgedAt: null,
      acknowledgedBy: null,
      provisionStatus: 'ok',
      provisionMessage: '',
      lastSendState: null,
      lastSendMessage: '',
      lastAlarmAt: null,
      lastOkSendAt: null,
      lastOutput: '',
      currentState: 'ok',
      ...over,
    });
  }

  async function tickWithCpu(v: number, advanceMs = 15_000) {
    vm.cpuPct = v;
    vi.advanceTimersByTime(advanceMs);
    await engine.tick();
  }

  function lastLivePayload(): AlarmsLivePayload {
    const alarms = busPublishes.filter((p) => p.channel === 'alarms');
    expect(alarms.length).toBeGreaterThan(0);
    return alarms[alarms.length - 1].payload as AlarmsLivePayload;
  }

  it('lastValue : écrite à l\'échantillonnage, uniquement si la valeur change', async () => {
    const rule = createRule();
    const spy = vi.spyOn(store, 'updateRule');
    await tickWithCpu(10);
    expect(spy.mock.calls.some((c) => (c[1] as Record<string, unknown>).lastValue === 10)).toBe(true);
    spy.mockClear();
    await tickWithCpu(10); // même valeur → AUCUNE écriture lastValue
    expect(spy.mock.calls.some((c) => 'lastValue' in (c[1] as Record<string, unknown>))).toBe(false);
    await tickWithCpu(42);
    expect(store.ruleById(rule.id)!.lastValue).toBe(42);
  });

  it('stateChangedAt : posé à la transition ALARME', async () => {
    const rule = createRule();
    await tickWithCpu(95);
    const r = store.ruleById(rule.id)!;
    expect(r.currentState).toBe('crit');
    expect(r.stateChangedAt).toBe(Date.now());
  });

  it('stateChangedAt : re-posté à la RÉCUPÉRATION', async () => {
    const rule = createRule();
    await tickWithCpu(95);
    const first = store.ruleById(rule.id)!.stateChangedAt;
    await tickWithCpu(75, 60_000); // ≤ 80 → récupération
    const r = store.ruleById(rule.id)!;
    expect(r.currentState).toBe('ok');
    expect(r.stateChangedAt).not.toBe(first);
    expect(r.stateChangedAt).toBe(Date.now());
  });

  it('stateChangedAt : posé à la bascule « pas de donnée » (R4)', async () => {
    const rule = createRule({ noDataSeconds: 60 });
    await tickWithCpu(10); // échantillon OK
    vms.length = 0; // VM disparue du snapshot
    await tickWithCpu(10, 60_000); // T+60 s : le silence court
    await tickWithCpu(10, 60_000); // T+120 s : ≥ 60 s → bascule
    const r = store.ruleById(rule.id)!;
    expect(r.currentState).toBe('unknown');
    expect(r.lastUnknownReason).not.toBeNull();
    expect(r.stateChangedAt).toBe(Date.now());
  });

  it('lastSendAt : posé à l\'envoi RÉUSSI (transition)', async () => {
    const rule = createRule();
    await tickWithCpu(95);
    const r = store.ruleById(rule.id)!;
    expect(r.lastSendState).toBe('ok');
    expect(r.lastSendAt).toBe(Date.now());
  });

  it('lastSendAt : posé aussi à l\'envoi en ÉCHEC (renvoi différé armé)', async () => {
    vi.mocked(sendNscaFrames).mockResolvedValueOnce(koSend);
    const rule = createRule();
    await tickWithCpu(95);
    const r = store.ruleById(rule.id)!;
    expect(r.lastSendState).toBe('error');
    expect(r.lastSendAt).toBe(Date.now());
    expect(r.pendingResend).not.toBeNull();
  });

  it('bus « alarms » : overlay vivant publié en fin de tick (état, valeur, envoi)', async () => {
    const rule = createRule();
    await tickWithCpu(95);
    const payload = lastLivePayload();
    expect(payload.rules).toHaveLength(1);
    const live = payload.rules[0];
    expect(live.id).toBe(rule.id);
    expect(live.currentState).toBe('crit');
    expect(live.lastValue).toBe(95);
    expect(live.lastSendState).toBe('ok');
    expect(typeof live.lastSendAt).toBe('number');
    expect(typeof live.stateChangedAt).toBe('number');
    expect(live.acknowledged).toBe(false);
    expect(live.muted).toBe(false);
    expect(typeof payload.generatedAt).toBe('number');
  });

  it('bus « alarms » : acknowledged reflète l\'acquittement', async () => {
    const rule = createRule();
    await tickWithCpu(95);
    store.updateRule(rule.id, { acknowledgedAt: Date.now(), acknowledgedBy: 'alice' });
    await tickWithCpu(95); // pas de nouvelle transition — seul l'overlay change
    expect(lastLivePayload().rules[0].acknowledged).toBe(true);
  });

  it('bus « alarms » : muted reflète la fenêtre de maintenance ACTIVE (R7b)', async () => {
    const rule = createRule();
    const now = Date.now();
    const windows: MaintenanceWindow[] = [
      { id: 'w1', scope: 'rule', endpointId: 'e1', ruleId: rule.id, start: now - 3_600_000, end: now + 3_600_000, motif: 'test', author: 'alice', effects: { alarms: 'muted', drift: 'planned', statusPage: 'banner' } },
    ];
    const eng = new AlarmEngine(
      store, poller, dir, logger, 3_600_000,
      undefined, undefined, undefined, undefined,
      { list: () => windows } as unknown as MaintenanceWindowStore,
      bus as never,
    );
    vm.cpuPct = 95;
    await eng.tick();
    const live = lastLivePayload().rules[0];
    expect(live.muted).toBe(true);
    expect(live.currentState).toBe('ok'); // état gelé en sourdine
    expect(framesSent()).toHaveLength(0); // aucune trame (rappel R7b)
  });

  it('sans bus (mocks) → aucune publication, aucun retour en arrière', async () => {
    const eng = new AlarmEngine(store, poller, dir, logger, 3_600_000);
    createRule();
    vm.cpuPct = 95;
    await eng.tick();
    expect(framesSent()).toHaveLength(1);
    expect(busPublishes).toHaveLength(0);
  });
});

// --- ALM-E (plan 47) — règles DEUX NIVEAUX (`warnThreshold`) ----------------------

describe('AlarmEngine deux niveaux (ALM-E, plan 47)', () => {
  let dir: string;
  let store: NscaStore;
  let engine: AlarmEngine;
  let vm: VmSummary;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-27T12:00:00Z'));
    dir = mkdtempSync(path.join(tmpdir(), 'nsca-engine-2tier-'));
    store = new NscaStore(path.join(dir, 'centreon-nsca.json'), logger);
    store.init();
    store.setConfig({ enabled: true, okHeartbeatSeconds: 0, hostCheckSeconds: 0 });
    vm = { vmid: 100, name: 'vm-100', status: 'running', cpuPct: 10 } as unknown as VmSummary;
    const multi = {
      endpoints: [{ id: 'e1', snapshot: { vms: [vm], nodes: [], cluster: { quorumState: null, qdevice: 'unknown' } } }],
    } as unknown as MultiDashboardSnapshot;
    const poller = { getMulti: () => multi } as unknown as Poller;
    engine = new AlarmEngine(store, poller, dir, logger, 3_600_000);
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  function createRule(over: Record<string, unknown> = {}) {
    return store.createRule({
      name: 'CPU deux niveaux',
      target: { kind: 'vm', endpointId: 'e1', vmid: 100, label: 'vm-100' },
      metric: 'cpu_pct',
      operator: '>',
      threshold: 90, // palier CRIT
      warnThreshold: 70, // palier WARN (D1)
      confirmSeconds: 0,
      severity: 'crit',
      pollerId: 'linux',
      centreonHost: 'vm-100',
      centreonService: 'Prox4u-Alarm-CPU',
      messageTemplate: '{{vm}} CPU {{value}}%',
      active: true,
      // D2 : recoveryThreshold entre les deux paliers → dé-escalade possible.
      recoveryThreshold: 80,
      suppressSeconds: 0,
      acknowledgedAt: null,
      acknowledgedBy: null,
      provisionStatus: 'ok',
      provisionMessage: '',
      lastSendState: null,
      lastSendMessage: '',
      lastAlarmAt: null,
      lastOkSendAt: null,
      lastOutput: '',
      currentState: 'ok',
      ...over,
    });
  }

  async function tickWithCpu(v: number, advanceMs = 15_000) {
    vm.cpuPct = v;
    vi.advanceTimersByTime(advanceMs);
    await engine.tick();
  }

  it('entrée WARN : valeur entre warn et crit → trame code 1 + état warn + perfdata', async () => {
    const rule = createRule();
    await tickWithCpu(75);
    expect(framesSent()).toHaveLength(1);
    expect(framesSent()[0]).toContain('vm-100\tProx4u-Alarm-CPU\t1\t');
    // D3 — perfdata brute sur la trame de service.
    expect(framesSent()[0]).toContain(`|'cpu_pct'=75;70;90;;`);
    expect(store.ruleById(rule.id)!.currentState).toBe('warn');
  });

  it('escalade warn→crit IMMÉDIATE (confirmSeconds non appliquée à l’escalade — D2)', async () => {
    const rule = createRule({ confirmSeconds: 120 });
    await tickWithCpu(75); // entrée warn (seul échantillon dans la fenêtre)
    expect(framesSent()).toHaveLength(1);
    await tickWithCpu(95); // condition crit tenue depuis 15 s < 120 s → escalade QUÔME IMÉDIATE
    expect(framesSent()).toHaveLength(2);
    expect(framesSent()[1]).toContain('\t2\t');
    expect(store.ruleById(rule.id)!.currentState).toBe('crit');
  });

  it('dé-escalade crit→warn puis warn→ok : recoveryThreshold = sortie du palier CRIT (D2)', async () => {
    const rule = createRule();
    await tickWithCpu(95); // crit
    expect(framesSent()).toHaveLength(1);
    await tickWithCpu(85); // 85 > 80 → pas de sortie crit → inchangé
    expect(framesSent()).toHaveLength(1);
    await tickWithCpu(75); // ≤ 80 → sortie crit ; 75 > 70 → DÉ-ESCALADE warn
    expect(framesSent()).toHaveLength(2);
    expect(framesSent()[1]).toContain('\t1\t');
    expect(store.ruleById(rule.id)!.currentState).toBe('warn');
    await tickWithCpu(65); // ≤ 70 → warn→ok
    expect(framesSent()).toHaveLength(3);
    expect(framesSent()[2]).toContain('\t0\t');
    expect(store.ruleById(rule.id)!.currentState).toBe('ok');
  });

  it('entrée WARN soumise à confirmSeconds (persistance dans la fenêtre)', async () => {
    const rule = createRule({ confirmSeconds: 120 });
    await tickWithCpu(50, 0); // échantillon sous warn à T0
    await tickWithCpu(75, 60_000); // fenêtre 120 s contient 50 → pas d'entrée
    expect(framesSent()).toHaveLength(0);
    await tickWithCpu(75, 60_000); // fenêtre [T0+60, …] = [75] → toujours 50 hors fenêtre ? non : T0+120-120 = T0 → 50 DEDANS
    expect(framesSent()).toHaveLength(0);
    await tickWithCpu(75, 60_000); // T0+180 : fenêtre [T0+60, …] → 50 sorti → entrée WARN
    expect(framesSent()).toHaveLength(1);
    expect(framesSent()[0]).toContain('\t1\t');
    expect(store.ruleById(rule.id)!.currentState).toBe('warn');
  });

  it('règle MONO-NIVEAU (legacy) : chemin historique INTACT + sévérité figée + perfdata', async () => {
    const rule = createRule({ warnThreshold: null, severity: 'warn' });
    await tickWithCpu(95); // condition franchie → sévérité FIGÉE warn (code 1)
    expect(framesSent()).toHaveLength(1);
    expect(framesSent()[0]).toContain('\t1\t');
    expect(framesSent()[0]).toContain(`|'cpu_pct'=95;;90;;`); // mono-palier : warn vide
    expect(store.ruleById(rule.id)!.currentState).toBe('warn');
    await tickWithCpu(75); // ≤ 80 → récupération code 0
    expect(framesSent()).toHaveLength(2);
    expect(framesSent()[1]).toContain('\t0\t');
    expect(store.ruleById(rule.id)!.currentState).toBe('ok');
  });

  it('OK heartbeat deux niveaux : perfdata sur la trame OK périodique', async () => {
    store.setConfig({ enabled: true, okHeartbeatSeconds: 60, hostCheckSeconds: 0 });
    createRule();
    await tickWithCpu(65, 0); // saine (sous warn) → heartbeat OK immédiat (lastOkSendAt 0)
    expect(framesSent()).toHaveLength(1);
    expect(framesSent()[0]).toContain('\t0\t');
    expect(framesSent()[0]).toContain(`|'cpu_pct'=65;70;90;;`);
  });

  it('heartbeat d’état : renvoi périodique de la trame d’alarme AVEC perfdata', async () => {
    store.setConfig({ enabled: true, okHeartbeatSeconds: 0, hostCheckSeconds: 0, stateHeartbeatSeconds: 60 });
    createRule();
    await tickWithCpu(95, 0); // entrée crit
    expect(framesSent()).toHaveLength(1);
    await tickWithCpu(95, 60_000); // pas de transition → heartbeat d'état (code 2 + perfdata)
    expect(framesSent()).toHaveLength(2);
    expect(framesSent()[1]).toContain('\t2\t');
    expect(framesSent()[1]).toContain(`|'cpu_pct'=95;70;90;;`);
  });
});

// --- Point B (issue GitHub #8) — règles Ceph (cible cluster, tables ceph_*) ----

describe('AlarmEngine — règles Ceph (point B — issue #8)', () => {
  let dir: string;
  let store: NscaStore;
  let engine: AlarmEngine;
  let cephPayload: (CephPayload & { clusters?: CephClusterPayload[]; ambiguous?: boolean }) | null;
  let cephFetchCount = 0;

  beforeEach(() => {
    cephFetchCount = 0;
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-27T12:00:00Z'));
    dir = mkdtempSync(path.join(tmpdir(), 'nsca-engine-ceph-'));
    store = new NscaStore(path.join(dir, 'centreon-nsca.json'), logger);
    store.init();
    store.setConfig({ enabled: true, okHeartbeatSeconds: 0, hostCheckSeconds: 0 });
    cephPayload = {
      ...emptyCephPayload(),
      health: { status: 'HEALTH_OK', checks: [], flags: [], osdTotal: 2, osdIn: 2, osdOut: 0, pgTotal: 33, usagePct: 1.8, time: 0 },
      osds: [
        { osd: 0, host: 'pve1', usagePct: 2, weight: 1, state: 'in', up: true, commitMs: 5, applyMs: 6 },
        { osd: 1, host: 'pve2', usagePct: 2, weight: 1, state: 'in', up: true, commitMs: 5, applyMs: 6 },
      ],
      pgs: [{ state: 'active+clean', count: 33 }],
      pools: [{ pool: 'lab-rbd', usedPct: 2.8, usedBytes: 1, totalBytes: 10, objects: 401, quotaMaxObjects: null, quotaMaxBytes: null }],
    };
    const multi = {
      endpoints: [{ id: 'e1', snapshot: { vms: [], nodes: [], cluster: { quorumState: null, qdevice: 'unknown' } } }],
    } as unknown as MultiDashboardSnapshot;
    const poller = { getMulti: () => multi } as unknown as Poller;
    engine = new AlarmEngine(
      store,
      poller,
      dir,
      logger,
      3_600_000,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      async () => {
        cephFetchCount += 1;
        return cephPayload;
      },
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  function createCephRule(over: Record<string, unknown> = {}) {
    return store.createRule({
      name: 'Ceph health',
      target: { kind: 'cluster', endpointId: 'e1', label: 'e1' },
      metric: 'ceph_health',
      operator: '=',
      threshold: 0,
      confirmSeconds: 0,
      severity: 'crit',
      pollerId: 'linux',
      centreonHost: 'e1',
      centreonService: 'Prox4u-Alarm-CEPH-HEALTH',
      messageTemplate: 'Ceph {{value}} (seuil {{threshold}})',
      active: true,
      recoveryThreshold: null,
      suppressSeconds: 0,
      noDataSeconds: 0,
      acknowledgedAt: null,
      acknowledgedBy: null,
      provisionStatus: 'ok',
      provisionMessage: '',
      lastSendState: null,
      lastSendMessage: '',
      lastAlarmAt: null,
      lastOkSendAt: null,
      lastOutput: '',
      currentState: 'ok',
      ...over,
    });
  }

  function multiClusterCephPayload(): NonNullable<typeof cephPayload> {
    const base = cephPayload!;
    const cluster = (clusterId: string, status: string): CephClusterPayload => ({
      ...emptyCephClusterPayload(clusterId),
      stale: false,
      health: { ...base.health!, status },
      osds: base.osds,
      pgs: base.pgs,
      pools: base.pools,
    });
    return {
      ...base,
      clusters: [cluster('fsid-a', 'HEALTH_OK'), cluster('fsid-b', 'HEALTH_ERR')],
      ambiguous: true,
    };
  }

  it('ceph_health : WARN (0) op « = » seuil 0 → ALARME, HEALTH_OK (1) → RÉCUP', async () => {
    const rule = createCephRule();
    cephPayload!.health!.status = 'HEALTH_WARN';
    await engine.tick();
    expect(framesSent()).toHaveLength(1);
    expect(framesSent()[0]).toContain('\t2\t'); // CRITICAL
    expect(store.ruleById(rule.id)!.currentState).toBe('crit');
    cephPayload!.health!.status = 'HEALTH_OK';
    vi.advanceTimersByTime(15_000);
    await engine.tick();
    expect(framesSent()).toHaveLength(2);
    expect(framesSent()[1]).toContain('\t0\t'); // OK
    expect(store.ruleById(rule.id)!.currentState).toBe('ok');
  });

  it('ceph_osd_out : OSD out/down → ALARME, de retour in/up → RÉCUP', async () => {
    const rule = createCephRule({
      name: 'Ceph OSD',
      metric: 'ceph_osd_out',
      centreonService: 'Prox4u-Alarm-CEPH-OSD-OUT',
    });
    cephPayload!.osds[1].state = 'out';
    cephPayload!.osds[1].up = false;
    await engine.tick();
    expect(framesSent()).toHaveLength(1);
    expect(framesSent()[0]).toContain('\t2\t');
    expect(store.ruleById(rule.id)!.currentState).toBe('crit');
    cephPayload!.osds[1].state = 'in';
    cephPayload!.osds[1].up = true;
    vi.advanceTimersByTime(15_000);
    await engine.tick();
    expect(framesSent()).toHaveLength(2);
    expect(framesSent()[1]).toContain('\t0\t');
  });

  it('ceph_pool_usage : 95 % > 80 → ALARME, 50 % → RÉCUP (pool ciblé)', async () => {
    const rule = createCephRule({
      name: 'Ceph pool',
      target: { kind: 'cluster', endpointId: 'e1', pool: 'lab-rbd', label: 'e1 / lab-rbd' },
      metric: 'ceph_pool_usage',
      operator: '>',
      threshold: 80,
      centreonService: 'Prox4u-Alarm-CEPH-POOL-USE',
    });
    cephPayload!.pools[0].usedPct = 95;
    await engine.tick();
    expect(framesSent()).toHaveLength(1);
    expect(framesSent()[0]).toContain('\t2\t');
    expect(store.ruleById(rule.id)!.currentState).toBe('crit');
    cephPayload!.pools[0].usedPct = 50;
    vi.advanceTimersByTime(15_000);
    await engine.tick();
    expect(framesSent()).toHaveLength(2);
    expect(framesSent()[1]).toContain('\t0\t');
    expect(store.ruleById(rule.id)!.currentState).toBe('ok');
  });

  it('pool inconnu (target.pool absent des données) → pas d\'échantillon → aucune trame', async () => {
    createCephRule({
      name: 'Ceph pool fantôme',
      target: { kind: 'cluster', endpointId: 'e1', pool: 'fantome', label: 'e1 / fantome' },
      metric: 'ceph_pool_usage',
      operator: '>',
      threshold: 80,
    });
    await engine.tick();
    expect(framesSent()).toHaveLength(0);
  });

  it('aucune donnée Ceph (cephData → null) → pas d\'échantillon, aucune trame', async () => {
    createCephRule();
    cephPayload = null;
    await engine.tick();
    expect(framesSent()).toHaveLength(0);
    expect(cephFetchCount).toBe(1); // UNE lecture par tick (pas par règle)
  });

  it('multi-clusters ambigu sans clusterId → pas d\'échantillon ni de fausse récupération', async () => {
    createCephRule();
    cephPayload = multiClusterCephPayload();
    await engine.tick();
    expect(framesSent()).toHaveLength(0);
  });

  it('clusterId explicite → le moteur évalue uniquement le FSID ciblé', async () => {
    createCephRule({
      target: { kind: 'cluster', endpointId: 'e1', clusterId: 'fsid-b', label: 'e1 / fsid-b' },
    });
    cephPayload = multiClusterCephPayload();
    await engine.tick();
    expect(framesSent()).toHaveLength(1);
    expect(framesSent()[0]).toContain('\t2\t');
  });

  it('deux règles Ceph sur le même endpoint → UNE seule lecture de données par tick', async () => {
    createCephRule();
    createCephRule({ name: 'Ceph OSD 2', metric: 'ceph_osd_out', centreonService: 'Prox4u-Alarm-CEPH-OSD-OUT-2' });
    await engine.tick();
    expect(cephFetchCount).toBe(1);
  });

  it('noData suivi d’une valeur encore en violation ne produit pas de récupération OK', async () => {
    const rule = createCephRule({ noDataSeconds: 60, confirmSeconds: 300 });
    await engine.tick(); // échantillon OK initial, conservé dans la fenêtre
    cephPayload = null;
    vi.advanceTimersByTime(15_000);
    await engine.tick();
    vi.advanceTimersByTime(60_000);
    await engine.tick(); // transition noData
    expect(store.ruleById(rule.id)!.currentState).toBe('unknown');
    expect(framesSent()).toHaveLength(1);

    cephPayload = {
      ...emptyCephPayload(),
      health: { status: 'HEALTH_WARN', checks: [], flags: [], osdTotal: 2, osdIn: 2, osdOut: 0, pgTotal: 33, usagePct: 1.8, time: 0 },
    };
    vi.advanceTimersByTime(15_000);
    await engine.tick();
    expect(framesSent()).toHaveLength(1);
    expect(store.ruleById(rule.id)!.currentState).toBe('unknown');
  });

  it('noData suivi d’une fenêtre entièrement saine permet la récupération', async () => {
    const rule = createCephRule({ noDataSeconds: 60, confirmSeconds: 300 });
    await engine.tick();
    cephPayload = null;
    vi.advanceTimersByTime(15_000);
    await engine.tick();
    vi.advanceTimersByTime(60_000);
    await engine.tick();
    expect(store.ruleById(rule.id)!.currentState).toBe('unknown');

    cephPayload = {
      ...emptyCephPayload(),
      health: { status: 'HEALTH_OK', checks: [], flags: [], osdTotal: 2, osdIn: 2, osdOut: 0, pgTotal: 33, usagePct: 1.8, time: 0 },
    };
    vi.advanceTimersByTime(15_000);
    await engine.tick();
    expect(framesSent()).toHaveLength(2);
    expect(framesSent()[1]).toContain('\t0\t');
    expect(store.ruleById(rule.id)!.currentState).toBe('ok');
  });
});
