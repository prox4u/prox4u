import { describe, expect, it } from 'vitest';
import { vmProtectionSummary, type VmProtectionData } from './vm-protection';

const d = (over: Partial<VmProtectionData> = {}): VmProtectionData => ({
  lastBackupAtSec: null,
  lastBackupOk: null,
  replicationAgeHours: null,
  haState: null,
  haGroup: null,
  ...over,
});

describe('vmProtectionSummary (58a VMS-E E1, plan 58)', () => {
  it('jamais backupé → âge null, pas d\'échec, non répliquée, HA active (état absent)', () => {
    expect(vmProtectionSummary(d(), 1_000_000)).toEqual({
      backupAgeHours: null,
      backupFailed: false,
      replicated: false,
      haActive: true,
    });
  });

  it('backup 6 h + tâche ko → âge 6, échec vrai', () => {
    const now = 10 * 3_600_000;
    const s = vmProtectionSummary(d({ lastBackupAtSec: Math.floor(now / 1000) - 6 * 3600, lastBackupOk: false }), now);
    expect(s.backupAgeHours).toBeCloseTo(6, 1);
    expect(s.backupFailed).toBe(true);
  });

  it('répliquée + HA disabled/ignored → replicada vraie, haActive faux', () => {
    const s1 = vmProtectionSummary(d({ replicationAgeHours: 2 }), 0);
    expect(s1.replicated).toBe(true);
    expect(vmProtectionSummary(d({ haState: 'disabled' }), 0).haActive).toBe(false);
    expect(vmProtectionSummary(d({ haState: 'ignored' }), 0).haActive).toBe(false);
    expect(vmProtectionSummary(d({ haState: 'valid' }), 0).haActive).toBe(true);
  });

  it('âge négatif (horloge) → borné à 0', () => {
    const now = 1_000_000;
    const s = vmProtectionSummary(d({ lastBackupAtSec: Math.floor(now / 1000) + 3600 }), now);
    expect(s.backupAgeHours).toBe(0);
  });
});