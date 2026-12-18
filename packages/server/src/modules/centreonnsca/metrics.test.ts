import { describe, expect, it } from 'vitest';
import type { VmSummary } from '@prox4u/shared';
import { vmMetricValue } from './metrics.js';

/**
 * R4b (ALM-B.2, plan 17) — « % disque VM » : dénominateur `fsTotalBytes`
 * (agent invité, QEMU V6) quand présent, sinon `maxdiskBytes` (LXC).
 * Constat d'origine (chantier 05) : le calcul était `diskBytes/maxdiskBytes`
 * → jamais fiable sur QEMU (diskBytes agent vs maxdisk alloué).
 */
function vm(over: Partial<VmSummary> = {}): VmSummary {
  return {
    vmid: 101,
    name: 'vm-101',
    status: 'running',
    cpuPct: 5,
    diskBytes: null,
    maxdiskBytes: null,
    ...over,
  } as unknown as VmSummary;
}

describe('vmMetricValue disk_pct (R4b — ALM-B.2)', () => {
  it('QEMU avec agent : 45 Go utilisés / 50 Go vus par l\'agent → 90 % (fsTotalBytes prime)', () => {
    const v = vm({ diskBytes: 45e9, fsTotalBytes: 50e9, maxdiskBytes: 100e9, diskSource: 'agent' });
    expect(vmMetricValue('disk_pct', v)).toBe(90);
  });

  it('QEMU sans agent (diskBytes null) → pas d\'échantillon (null → R4 « pas de donnée »)', () => {
    const v = vm({ diskBytes: null, maxdiskBytes: 100e9, diskSource: 'none' });
    expect(vmMetricValue('disk_pct', v)).toBeNull();
  });

  it('LXC (diskSource pve, pas de fsTotalBytes) : diskBytes / maxdiskBytes — inchangé', () => {
    const v = vm({ diskBytes: 8e9, maxdiskBytes: 20e9, diskSource: 'pve' });
    expect(vmMetricValue('disk_pct', v)).toBe(40);
  });

  it('fsTotalBytes absent ou 0 → repli sur maxdiskBytes (défensif)', () => {
    const v1 = vm({ diskBytes: 25e9, maxdiskBytes: 50e9 });
    expect(vmMetricValue('disk_pct', v1)).toBe(50);
    const v2 = vm({ diskBytes: 25e9, fsTotalBytes: 0, maxdiskBytes: 50e9 });
    expect(vmMetricValue('disk_pct', v2)).toBe(50);
  });

  it('ni fsTotalBytes ni maxdiskBytes (0/null) → null (pas de division par zéro)', () => {
    const v = vm({ diskBytes: 25e9, maxdiskBytes: 0 });
    expect(vmMetricValue('disk_pct', v)).toBeNull();
  });

  it('VM arrêtée sans données disque → null (pas d\'échantillon trompeur)', () => {
    const v = vm({ status: 'stopped', diskBytes: null, maxdiskBytes: 100e9 });
    expect(vmMetricValue('disk_pct', v)).toBeNull();
  });
});