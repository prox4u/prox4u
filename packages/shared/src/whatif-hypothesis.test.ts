import { describe, expect, it } from 'vitest';
import type { WhatIfInput } from './whatif';
import { applyWhatIfPatch, whatIfOutcomeCounts, type WhatIfHypothesisPatch } from './whatif-hypothesis';

const input = (): WhatIfInput => ({
  scenario: 'node_failure',
  element: { kind: 'node', id: 'pve1' },
  endpointId: 'proxmox',
  vms: [],
  storages: [{ storage: 'local-lvm', type: 'lvm', shared: false }],
  haSids: ['vm:101'],
  haRules: [{ sid: 'vm:101', state: 'valid' }],
  replicatedVmids: [102],
  criticality: { tagWeights: {}, vms: {} },
});

describe('applyWhatIfPatch (61 WIF-F1)', () => {
  it('patch neutre → copie équivalente, entrée d’origine intacte', () => {
    const src = input();
    const out = applyWhatIfPatch(src, {});
    expect(out.haSids).toEqual(src.haSids);
    expect(out.replicatedVmids).toEqual(src.replicatedVmids);
    expect(src.haSids).toEqual(['vm:101']);
    expect(out).not.toBe(src);
  });

  it('ajout HA : sid + règle valid ; retrait HA : sid retiré + règle disabled', () => {
    const src = input();
    const added = applyWhatIfPatch(src, { addHaVmids: [103, 101] });
    expect(added.haSids).toContain('vm:103');
    expect(added.haRules?.find((r) => r.sid === 'vm:103')?.state).toBe('valid');
    // 101 déjà HA → pas de doublon
    expect(added.haSids.filter((s) => s === 'vm:101')).toHaveLength(1);
    const removed = applyWhatIfPatch(src, { removeHaVmids: [101] });
    expect(removed.haSids).not.toContain('vm:101');
    expect(removed.haRules?.find((r) => r.sid === 'vm:101')?.state).toBe('disabled');
    // entrée d'origine intacte
    expect(src.haSids).toEqual(['vm:101']);
  });

  it('réplication + partages : ajout sans doublon, shared=true ciblé', () => {
    const out = applyWhatIfPatch(input(), { addReplicatedVmids: [102, 105], sharedStorages: ['local-lvm', 'inconnu'] });
    expect(out.replicatedVmids).toEqual([102, 105]);
    expect(out.storages[0].shared).toBe(true);
  });

  it('haRules absent → créé à la demande (dégradation propre)', () => {
    const src = input();
    const out = applyWhatIfPatch({ ...src, haRules: undefined }, { addHaVmids: [104] });
    expect(out.haRules?.find((r) => r.sid === 'vm:104')?.state).toBe('valid');
  });
});

describe('whatIfOutcomeCounts (61 WIF-F1 gain)', () => {
  it('counts par catégorie + critiques exposés (criticité ≥ 3)', () => {
    const r = whatIfOutcomeCounts({
      outcomes: [
        { kind: 'down', criticality: 3 },
        { kind: 'down', criticality: 1 },
        { kind: 'protection-lost', criticality: 4 },
        { kind: 'moved', criticality: 2 },
        { kind: 'manual-recovery', criticality: 1 },
        { kind: 'unknown', criticality: 5 },
      ],
    });
    expect(r).toEqual({
      down: 2,
      protectionLost: 1,
      moved: 1,
      restarted: 0,
      degraded: 0,
      unknown: 1,
      criticalExposed: 2,
      manualRecovery: 1, // W4 (plan 63 lot 2)
    });
  });
});