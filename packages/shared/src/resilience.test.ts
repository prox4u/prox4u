import { describe, expect, it } from 'vitest';
import { buildResilienceRows, nodeLossCapacityCheck, resilienceSiteSummary } from './resilience.js';
import type { BackupGuestState } from './backups.js';
import type { AuditReplication } from './audit.js';
import type { Site } from './types.js';
import type { WhatIfHaRule, WhatIfVm } from './whatif.js';

/**
 * WIF-C (plan 45) — RTO/RPO par VM : RPO = min(âge réplication, âge backup)
 * avec sentinelle ∞ (null), RTO = catégorie de mécanisme (relocate/restart/
 * restore/unknown), drapeaux, exclusion des templates, agrégat par site.
 */

const HOUR = 3600;
const NOW = 1_800_000_000;

function guest(over: Partial<BackupGuestState> = {}): BackupGuestState {
  return {
    vmid: 100,
    name: 'vm100',
    node: 'pve1',
    type: 'qemu',
    isTemplate: false,
    lastBackupAtSec: null,
    lastBackupSize: null,
    lastBackupVolid: null,
    lastAttempt: null,
    jobIds: [],
    pbsRuns30d: null,
    ...over,
  };
}

function whatVm(over: Partial<WhatIfVm> = {}): WhatIfVm {
  return {
    vmid: 100,
    name: 'vm100',
    node: 'pve1',
    diskStorages: [],
    nets: [{ bridge: 'vmbr0', tag: null }, { bridge: 'vmbr1', tag: null }],
    ...over,
  };
}

function repl(over: Partial<AuditReplication> = {}): AuditReplication {
  return { vmid: 100, node: 'pve1', name: 'vm100', lastResult: 'ok', lastEndAgeHours: 2, ...over };
}

function ha(over: Partial<WhatIfHaRule> = {}): WhatIfHaRule {
  return { sid: 'vm:100', ...over };
}

const SITES: Site[] = [{ id: 'site-a', name: 'Site A', nodes: ['pve1', 'pve2'] }];

function rows(input: Partial<Parameters<typeof buildResilienceRows>[0]> = {}) {
  return buildResilienceRows({
    states: [guest()],
    whatIfVms: [whatVm()],
    haRules: [],
    replications: [],
    sites: SITES,
    nowSec: NOW,
    ...input,
  });
}

describe('buildResilienceRows — RPO', () => {
  it('backup seul : âge du dernier fichier, source « backup »', () => {
    const r = rows({ states: [guest({ lastBackupAtSec: NOW - 5 * HOUR })] })[0];
    expect(r.rpoHours).toBeCloseTo(5, 6);
    expect(r.rpoSource).toBe('backup');
  });

  it('réplication seule (ok) : âge de la dernière fin, source « replication »', () => {
    const r = rows({ replications: [repl({ lastEndAgeHours: 2 })] })[0];
    expect(r.rpoHours).toBe(2);
    expect(r.rpoSource).toBe('replication');
  });

  it('les deux : MINIMUM retenu (la protection la plus fraîche fait foi)', () => {
    const r = rows({
      states: [guest({ lastBackupAtSec: NOW - 3 * HOUR })],
      replications: [repl({ lastEndAgeHours: 8 })],
    })[0];
    expect(r.rpoHours).toBe(3);
    expect(r.rpoSource).toBe('backup');
  });

  it('réplication plus fraîche que le backup → source « replication »', () => {
    const r = rows({
      states: [guest({ lastBackupAtSec: NOW - 30 * HOUR })],
      replications: [repl({ lastEndAgeHours: 1 })],
    })[0];
    expect(r.rpoHours).toBe(1);
    expect(r.rpoSource).toBe('replication');
  });

  it('jamais backupé sans réplication → null (sentinelle ∞) + drapeau no-backup', () => {
    const r = rows()[0];
    expect(r.rpoHours).toBeNull();
    expect(r.rpoSource).toBe('none');
    expect(r.flags).toContain('no-backup');
  });

  it('réplication PAS ok (dernier résultat échec) → ignorée pour le RPO', () => {
    const r = rows({
      states: [guest({ lastBackupAtSec: NOW - 4 * HOUR })],
      replications: [repl({ lastResult: 'failed', lastEndAgeHours: 0.1 })],
    })[0];
    expect(r.rpoHours).toBeCloseTo(4, 6);
    expect(r.rpoSource).toBe('backup');
    expect(r.flags).toContain('no-replication');
  });
});

describe('buildResilienceRows — RTO (catégories)', () => {
  it('relocate : HA valide + réplication fraîche', () => {
    const r = rows({ haRules: [ha()], replications: [repl()] })[0];
    expect(r.rto).toBe('relocate');
  });

  it('restart : HA valide, sans réplication', () => {
    const r = rows({ haRules: [ha()] })[0];
    expect(r.rto).toBe('restart');
  });

  it('restore : sans HA (même avec réplication fraîche — reprise MANUELLE)', () => {
    const r = rows({ replications: [repl()] })[0];
    expect(r.rto).toBe('restore');
  });

  it('unknown : config PVE illisible (mapping inconnu)', () => {
    const r = rows({
      whatIfVms: [whatVm({ mappingUnknown: true })],
      haRules: [ha()],
      replications: [repl()],
    })[0];
    expect(r.rto).toBe('unknown');
  });

  it('HA LXC : sid « ct:<vmid> » ; disabled/ignored = PAS de HA', () => {
    const lxc = rows({ states: [guest({ type: 'lxc' })], haRules: [ha({ sid: 'ct:100' })] })[0];
    expect(lxc.rto).toBe('restart');
    const disabled = rows({ states: [guest({ type: 'lxc' })], haRules: [ha({ sid: 'ct:100', state: 'disabled' })] })[0];
    expect(disabled.rto).toBe('restore');
    const ignored = rows({ states: [guest({ type: 'lxc' })], haRules: [ha({ sid: 'ct:100', state: 'ignored' })] })[0];
    expect(ignored.rto).toBe('restore');
    // préfixe croisé : règle « vm: » sur une LXC ne compte PAS.
    const wrongPrefix = rows({ states: [guest({ type: 'lxc' })], haRules: [ha({ sid: 'vm:100' })] })[0];
    expect(wrongPrefix.rto).toBe('restore');
  });
});

describe('buildResilienceRows — drapeaux + exclusions', () => {
  it('single-nic : ≤ 1 interface ET VM présente dans la collecte whatif', () => {
    const one = rows({ whatIfVms: [whatVm({ nets: [{ bridge: 'vmbr0', tag: null }] })] })[0];
    expect(one.flags).toContain('single-nic');
    const two = rows()[0]; // fixture par défaut : 2 interfaces
    expect(two.flags).not.toContain('single-nic');
    // VM ABSENTE de la collecte whatif → interfaces inconnues → PAS de drapeau.
    const absent = rows({ whatIfVms: [] })[0];
    expect(absent.flags).not.toContain('single-nic');
  });

  it('stale-backup : âge > BACKUP_STALE_HOURS (48) ; sinon absent', () => {
    const stale = rows({ states: [guest({ lastBackupAtSec: NOW - 49 * HOUR })] })[0];
    expect(stale.flags).toContain('stale-backup');
    const fresh = rows({ states: [guest({ lastBackupAtSec: NOW - 10 * HOUR })] })[0];
    expect(fresh.flags).not.toContain('stale-backup');
  });

  it('no-ha / no-replication absents quand HA + réplication valides', () => {
    const r = rows({
      states: [guest({ lastBackupAtSec: NOW - 5 * HOUR })],
      haRules: [ha()],
      replications: [repl()],
    })[0];
    expect(r.flags).not.toContain('no-ha');
    expect(r.flags).not.toContain('no-replication');
    expect(r.flags).toHaveLength(0); // tout est là : aucun drapeau
  });

  it('templates EXCLUS du calcul', () => {
    const r = rows({ states: [guest({ isTemplate: true }), guest({ vmid: 101, name: 'vm101' })] });
    expect(r).toHaveLength(1);
    expect(r[0].vmid).toBe(101);
  });

  it('site : nom du site couvrant le nœud, null sinon', () => {
    const r = rows({ states: [guest({ node: 'pve-inconnu' })] })[0];
    expect(r.site).toBeNull();
    const ok = rows()[0];
    expect(ok.site).toBe('Site A');
  });
});

describe('resilienceSiteSummary', () => {
  const row = (over: Partial<import('./resilience.js').VmResilienceRow> = {}): import('./resilience.js').VmResilienceRow => ({
    vmid: 1,
    name: 'v',
    node: 'pve1',
    type: 'qemu',
    site: 'Site A',
    rpoHours: 5,
    rpoSource: 'backup',
    rto: 'restart',
    flags: [],
    ...over,
  });

  it('agrégat : comptages RTO, RPO fini max, jamais backupées, à risque', () => {
    const s = resilienceSiteSummary([
      row({ vmid: 1, rpoHours: 5, rto: 'relocate' }),
      row({ vmid: 2, rpoHours: null, rto: 'restore', flags: ['no-backup', 'no-ha'] }),
      row({ vmid: 3, rpoHours: 9, rto: 'restart' }),
    ])[0];
    expect(s.site).toBe('Site A');
    expect(s.vmCount).toBe(3);
    expect(s.maxRpoHours).toBe(9);
    expect(s.noRpoCount).toBe(1);
    expect(s.rtoCounts).toEqual({ relocate: 1, restart: 1, restore: 1, unknown: 0 });
    expect(s.atRiskCount).toBe(1);
  });

  it('maxRpoHours null si aucune RPO finie ; groupe « sans site » (null) en dernier', () => {
    const s = resilienceSiteSummary([
      row({ site: null, rpoHours: null }),
      row({ site: 'Site B', rpoHours: null }),
    ]);
    expect(s).toHaveLength(2);
    expect(s[0].site).toBe('Site B'); // tri alphabétique
    expect(s[1].site).toBeNull(); // « sans site » en dernier
    expect(s[0].maxRpoHours).toBeNull();
  });
});
// --- OVW-D (plan 49) — verdict capacitaire N+1 `nodeLossCapacityCheck` ----------------

const GB = 1024 * 1024 * 1024;

function nodeH(over: Partial<import('./types.js').NodeHealth> = {}): import('./types.js').NodeHealth {
  return {
    node: 'pve1',
    online: true,
    siteId: null,
    cpuPct: 10,
    ramPct: 10,
    diskPct: 10,
    uptimeSec: 1000,
    severity: 'ok',
    cpus: 16,
    memUsedBytes: 8 * GB,
    memTotalBytes: 64 * GB,
    rootfsUsedBytes: 10 * GB,
    rootfsTotalBytes: 100 * GB,
    loadavg: [1, 1, 1],
    cpuAllocCores: 4,
    ramAllocBytes: 16 * GB,
    ...over,
  };
}

describe('nodeLossCapacityCheck (OVW-D, plan 49 D2)', () => {
  it('perte du plus gros nœud absorbée (CPU+RAM) → ok + ratios', () => {
    const r = nodeLossCapacityCheck([
      nodeH({ node: 'pve1', cpus: 16, cpuAllocCores: 8, memTotalBytes: 64 * GB, ramAllocBytes: 32 * GB }),
      nodeH({ node: 'pve2', cpus: 16, cpuAllocCores: 0, memTotalBytes: 64 * GB, ramAllocBytes: 0 }),
    ]);
    expect(r.verdict).toBe('ok');
    expect(r.lostNode).toBe('pve1'); // plus de cœurs alloués (8 vs 0)
    expect(r.lostCores).toBe(8);
    expect(r.freeCoresOther).toBe(16);
    expect(r.cpuRatio).toBeCloseTo(0.5);
    expect(r.memRatio).toBeCloseTo(0.5);
  });

  it('CPU seul insuffisant (cœurs perdus > libres ailleurs) → crit', () => {
    const r = nodeLossCapacityCheck([
      nodeH({ node: 'pve1', cpus: 32, cpuAllocCores: 30, memTotalBytes: 64 * GB, ramAllocBytes: 1 * GB }),
      nodeH({ node: 'pve2', cpus: 16, cpuAllocCores: 12, memTotalBytes: 64 * GB, ramAllocBytes: 0 }),
    ]);
    expect(r.verdict).toBe('crit'); // 30 perdus > 4 libres
    expect(r.cpuRatio).toBeCloseTo(7.5);
  });

  it('RAM seule insuffisante → crit', () => {
    const r = nodeLossCapacityCheck([
      nodeH({ node: 'pve1', cpus: 16, cpuAllocCores: 1, memTotalBytes: 64 * GB, ramAllocBytes: 60 * GB }),
      nodeH({ node: 'pve2', cpus: 16, cpuAllocCores: 1, memTotalBytes: 64 * GB, ramAllocBytes: 60 * GB }),
    ]);
    expect(r.verdict).toBe('crit'); // 60 Go perdus > 4 Go libres
  });

  it('moins de 2 nœuds EN LIGNE → na (nœud hors ligne ignoré)', () => {
    const r = nodeLossCapacityCheck([
      nodeH({ node: 'pve1' }),
      nodeH({ node: 'pve2', online: false }),
    ]);
    expect(r.verdict).toBe('na');
    expect(r.lostNode).toBeNull();
  });

  it('capacité inconnue (cpus null) sur un nœud concerné → na (jamais inventer)', () => {
    const r = nodeLossCapacityCheck([
      nodeH({ node: 'pve1' }),
      nodeH({ node: 'pve2', cpus: null }),
    ]);
    expect(r.verdict).toBe('na');
  });

  it('nœud HORS LIGNE plus gros : ni candidat perdu, ni capacité libre comptée', () => {
    const r = nodeLossCapacityCheck([
      nodeH({ node: 'pve1', cpus: 16, cpuAllocCores: 2, memTotalBytes: 64 * GB, ramAllocBytes: 4 * GB }),
      nodeH({ node: 'pve2', cpus: 16, cpuAllocCores: 2, memTotalBytes: 64 * GB, ramAllocBytes: 4 * GB }),
      nodeH({ node: 'pve3', online: false, cpus: 64, cpuAllocCores: 60, memTotalBytes: 256 * GB, ramAllocBytes: 200 * GB }),
    ]);
    expect(r.verdict).toBe('ok');
    expect(r.lostNode).toBe('pve1'); // départage nom (cœurs/RAM égales) — pve3 hors ligne
    expect(r.freeCoresOther).toBe(14); // pve2 seulement (pve3 ignoré)
  });

  it('départage : cœurs égaux → RAM allouée la plus grande ; puis nom', () => {
    const r = nodeLossCapacityCheck([
      nodeH({ node: 'a', cpus: 16, cpuAllocCores: 8, memTotalBytes: 64 * GB, ramAllocBytes: 8 * GB }),
      nodeH({ node: 'b', cpus: 16, cpuAllocCores: 8, memTotalBytes: 64 * GB, ramAllocBytes: 32 * GB }),
      nodeH({ node: 'c', cpus: 16, cpuAllocCores: 0, memTotalBytes: 64 * GB, ramAllocBytes: 0 }),
    ]);
    expect(r.lostNode).toBe('b'); // cœurs égales (8) à 'a' mais RAM 32 > 8 Go
  });

  it('autre nœud sur-alloué : capacité libre PLANCHER 0 (jamais négative) + ratio null', () => {
    const r = nodeLossCapacityCheck([
      nodeH({ node: 'pve1', cpus: 16, cpuAllocCores: 14, memTotalBytes: 64 * GB, ramAllocBytes: 4 * GB }),
      nodeH({ node: 'pve2', cpus: 8, cpuAllocCores: 12, memTotalBytes: 16 * GB, ramAllocBytes: 20 * GB }),
    ]);
    expect(r.lostNode).toBe('pve1'); // 14 cœurs alloués > 12
    expect(r.freeCoresOther).toBe(0); // pve2 : max(0, 8−12) = 0 — PAS −4
    expect(r.freeMemOther).toBe(0);
    expect(r.verdict).toBe('crit'); // 14 perdus > 0 libre
    expect(r.cpuRatio).toBeNull(); // libre nul → ratio non calculable
    expect(r.memRatio).toBeNull();
  });
});
