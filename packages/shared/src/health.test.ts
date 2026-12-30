import { describe, expect, it } from 'vitest';
import { computeHealthScore } from './health.js';
import { DEFAULT_HEALTH_CONFIG } from './types.js';
import type { BackupHealthCounts } from './backup-overview.js';
import type { HealthBackupConfig, HealthCephConfig, HealthConfig, KpiSummary, NodeHealth, PraReport } from './types.js';

const okNode = (node: string): NodeHealth => ({
  node,
  online: true,
  siteId: null,
  cpuPct: 20,
  ramPct: 30,
  diskPct: 40,
  uptimeSec: 1000,
  severity: 'ok',
  cpus: 32,
  memUsedBytes: 1,
  memTotalBytes: 2,
  rootfsUsedBytes: 1,
  rootfsTotalBytes: 2,
  loadavg: [1, 1, 1],
  cpuAllocCores: 0,
  ramAllocBytes: 0,
});

const okKpis = (over: Partial<KpiSummary> = {}): KpiSummary => ({
  nodes: { online: 2, total: 2 },
  cpuTotalCores: 64,
  cpuUsedCores: 13,
  cpuPct: 20,
  cpuAllocatedCores: 0,
  ramUsedBytes: 1,
  ramTotalBytes: 2,
  ramPct: 30,
  ramAllocatedBytes: 0,
  diskAllocatedBytes: 0,
  diskThinAllocatedBytes: 0,
  diskThinTotalBytes: 0,
  storageUsedBytes: 1,
  storageTotalBytes: 2,
  storagePct: 40,
  storageDaysToFull: null,
  vmsRunning: 3,
  vmsStopped: 1,
  vmsTotal: 4,
  vmsAgentDown: 0,
  ...over,
});

const okPra = (globalSeverity: PraReport['globalSeverity'] = 'ok'): PraReport => ({
  sites: [],
  globalSeverity,
  affectedVms: [],
});

describe('computeHealthScore', () => {
  it('100 / nominal quand tout est vert', () => {
    const h = computeHealthScore([okNode('a'), okNode('b')], okKpis(), okPra());
    expect(h.score).toBe(100);
    expect(h.label).toBe('nominal');
    expect(h.penalties).toHaveLength(0);
  });

  it('−25 par nœud hors ligne', () => {
    const h = computeHealthScore([{ ...okNode('a'), online: false }], okKpis(), okPra());
    expect(h.score).toBe(75);
    expect(h.penalties[0].reasonKey).toBe('health.penalty.nodeDown');
  });

  it('CPU > 90 % → −20, ≥ 70 % → −10', () => {
    expect(computeHealthScore([], okKpis({ cpuPct: 95 }), okPra()).score).toBe(80);
    expect(computeHealthScore([], okKpis({ cpuPct: 75 }), okPra()).score).toBe(90);
    expect(computeHealthScore([], okKpis({ cpuPct: 69 }), okPra()).score).toBe(100);
  });

  it('RAM et stockage pénalisés de la même façon', () => {
    expect(computeHealthScore([], okKpis({ ramPct: 91 }), okPra()).score).toBe(80);
    expect(computeHealthScore([], okKpis({ storagePct: 92 }), okPra()).score).toBe(85);
  });

  it('PRA critique −20, vigilance −10, na → 0', () => {
    expect(computeHealthScore([], okKpis(), okPra('crit')).score).toBe(80);
    expect(computeHealthScore([], okKpis(), okPra('warn')).score).toBe(90);
    expect(computeHealthScore([], okKpis(), okPra('na')).score).toBe(100);
  });

  it('quorum perdu → −25 (guests actifs mais cluster en lecture seule)', () => {
    const h = computeHealthScore([okNode('a'), okNode('b')], okKpis(), okPra(), { quorum: 2, quorumState: 'lost' });
    expect(h.score).toBe(75);
    expect(h.penalties[0].reasonKey).toBe('health.penalty.quorumLost');
    expect(h.penalties[0].params).toEqual({ online: 2, total: 2 });
  });

  it('quorum ok / inconnu / absent → aucune pénalité', () => {
    expect(computeHealthScore([okNode('a')], okKpis(), okPra(), { quorum: 1, quorumState: 'ok' }).score).toBe(100);
    expect(computeHealthScore([okNode('a')], okKpis(), okPra(), { quorum: null, quorumState: null }).score).toBe(100);
    expect(computeHealthScore([okNode('a')], okKpis(), okPra()).score).toBe(100);
  });

  it('Qdevice down → −10 (quorum non protégé — risque, pas incident)', () => {
    const h = computeHealthScore([okNode('a'), okNode('b')], okKpis(), okPra(), {
      quorum: 2,
      quorumState: 'ok',
      qdevice: 'down',
    });
    expect(h.score).toBe(90);
    expect(h.penalties[0].reasonKey).toBe('health.penalty.qdeviceDown');
  });

  it('Qdevice up / absent / inconnu → aucune pénalité', () => {
    expect(computeHealthScore([okNode('a')], okKpis(), okPra(), { quorum: 1, quorumState: 'ok', qdevice: 'up' }).score).toBe(100);
    expect(computeHealthScore([okNode('a')], okKpis(), okPra(), { quorum: 1, quorumState: 'ok', qdevice: 'absent' }).score).toBe(100);
    expect(computeHealthScore([okNode('a')], okKpis(), okPra(), { quorum: 1, quorumState: 'ok', qdevice: 'unknown' }).score).toBe(100);
  });

  it('quorum perdu + Qdevice down → pénalités cumulées (−25 −10)', () => {
    const h = computeHealthScore([okNode('a'), okNode('b')], okKpis(), okPra(), {
      quorum: 2,
      quorumState: 'lost',
      qdevice: 'down',
    });
    expect(h.score).toBe(65);
    expect(h.penalties.map((p) => p.reasonKey)).toEqual(['health.penalty.quorumLost', 'health.penalty.qdeviceDown']);
  });

  it('borné à 0 et libellés corrects', () => {
    const h = computeHealthScore(
      [{ ...okNode('a'), online: false }, { ...okNode('b'), online: false }],
      okKpis({ cpuPct: 95, ramPct: 95, storagePct: 95 }),
      okPra('crit'),
    );
    expect(h.score).toBe(0);
    expect(h.label).toBe('critical');

    const mid = computeHealthScore([], okKpis({ cpuPct: 95, ramPct: 75 }), okPra());
    expect(mid.score).toBe(70);
    expect(mid.label).toBe('degraded');
  });
});

describe('computeHealthScore — pénalité « Backup » (plan 28)', () => {
  const cfgOn = (over: Partial<HealthBackupConfig> = {}): HealthConfig => ({
    ...DEFAULT_HEALTH_CONFIG,
    backup: { enabled: true, staleHours: 48, runningNoBackup: 20, stale: 10, ...over },
  });
  const counts = (running: number, stale: number): BackupHealthCounts => ({
    runningWithoutBackup: running,
    staleRunning: stale,
  });

  it('DÉSACTIVÉE par défaut : aucune pénalité même avec des compteurs ; défauts documentés', () => {
    expect(DEFAULT_HEALTH_CONFIG.backup).toEqual({ enabled: false, staleHours: 48, runningNoBackup: 20, stale: 10 });
    const h = computeHealthScore([], okKpis(), okPra(), undefined, undefined, counts(5, 2));
    expect(h.score).toBe(100);
    expect(h.penalties).toHaveLength(0);
  });

  it('activée + les deux conditions → 2 pénalités (−20 / −10), score 70, params exacts', () => {
    const h = computeHealthScore([], okKpis(), okPra(), undefined, cfgOn(), counts(5, 2));
    expect(h.score).toBe(70);
    expect(h.penalties).toEqual([
      { reasonKey: 'health.penalty.backupRunningNoBackup', params: { count: 5 }, points: 20 },
      { reasonKey: 'health.penalty.backupStale', params: { count: 2, hours: 48 }, points: 10 },
    ]);
  });

  it('une seule condition : running → −20 (80) ; stale → −10 (90)', () => {
    expect(computeHealthScore([], okKpis(), okPra(), undefined, cfgOn(), counts(3, 0)).score).toBe(80);
    expect(computeHealthScore([], okKpis(), okPra(), undefined, cfgOn(), counts(0, 4)).score).toBe(90);
    expect(computeHealthScore([], okKpis(), okPra(), undefined, cfgOn(), counts(0, 0)).score).toBe(100);
  });

  it('D2 : compteurs null (collecte impossible) → AUCUNE pénalité même activée', () => {
    for (const c of [null, undefined]) {
      const h = computeHealthScore([], okKpis(), okPra(), undefined, cfgOn(), c);
      expect(h.score).toBe(100);
      expect(h.penalties).toHaveLength(0);
    }
  });

  it('réglages perso respectés : seuil 24 h dans les params, points 15/5', () => {
    const h = computeHealthScore([], okKpis(), okPra(), undefined, cfgOn({ staleHours: 24, runningNoBackup: 15, stale: 5 }), counts(1, 1));
    expect(h.score).toBe(80);
    expect(h.penalties[1].params).toEqual({ count: 1, hours: 24 });
    expect(h.penalties.map((p) => p.points)).toEqual([15, 5]);
  });

  it('plancher 0 : pénalités empilées bornées (runningNoBackup 150)', () => {
    const h = computeHealthScore([], okKpis(), okPra(), undefined, cfgOn({ runningNoBackup: 150 }), counts(1, 0));
    expect(h.score).toBe(0);
    expect(h.label).toBe('critical');
  });
});

describe('computeHealthScore — pénalité Ceph (point A)', () => {
  const cfg = (over: Partial<HealthCephConfig> = {}): HealthConfig => ({
    ...DEFAULT_HEALTH_CONFIG,
    ceph: { enabled: true, err: 25, warn: 10, osdOut: 5, ...over },
  });

  it('défauts documentés : activée, err 25 / warn 10 / osdOut 5', () => {
    expect(DEFAULT_HEALTH_CONFIG.ceph).toEqual({ enabled: true, err: 25, warn: 10, osdOut: 5 });
  });

  it('HEALTH_OK + 0 OSD out → aucune pénalité', () => {
    const h = computeHealthScore([], okKpis(), okPra(), undefined, cfg(), undefined, { status: 'HEALTH_OK', osdOut: 0 });
    expect(h.score).toBe(100);
    expect(h.penalties).toHaveLength(0);
  });

  it('HEALTH_WARN → −10 ; HEALTH_ERR → −25', () => {
    expect(computeHealthScore([], okKpis(), okPra(), undefined, cfg(), undefined, { status: 'HEALTH_WARN', osdOut: 0 }).score).toBe(90);
    expect(computeHealthScore([], okKpis(), okPra(), undefined, cfg(), undefined, { status: 'HEALTH_ERR', osdOut: 0 }).score).toBe(75);
  });

  it('OSD out → −5 par OSD (params exacts)', () => {
    const h = computeHealthScore([], okKpis(), okPra(), undefined, cfg(), undefined, { status: 'HEALTH_WARN', osdOut: 2 });
    expect(h.score).toBe(80); // 100 − 10 (warn) − 10 (2×5 osdOut)
    expect(h.penalties).toEqual([
      { reasonKey: 'health.penalty.cephWarn', points: 10 },
      { reasonKey: 'health.penalty.cephOsdOut', params: { count: 2 }, points: 10 },
    ]);
  });

  it('cephInfo null/undefined (aucune donnée collectée) → AUCUNE pénalité même activée', () => {
    for (const c of [null, undefined]) {
      const h = computeHealthScore([], okKpis(), okPra(), undefined, cfg(), c);
      expect(h.score).toBe(100);
      expect(h.penalties).toHaveLength(0);
    }
  });

  it('désactivée (enabled false) → aucune pénalité même avec HEALTH_ERR', () => {
    const h = computeHealthScore([], okKpis(), okPra(), undefined, cfg({ enabled: false }), undefined, { status: 'HEALTH_ERR', osdOut: 1 });
    expect(h.score).toBe(100);
  });
});
