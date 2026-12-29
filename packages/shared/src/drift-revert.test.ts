import { describe, expect, it } from 'vitest';
import type { DriftDiff } from './config-drift';
import { driftRevertHint, shQuote } from './drift-revert';

const d = (over: Partial<DriftDiff> = {}): DriftDiff => ({
  path: 'vm.101.cores',
  op: 'changed',
  before: '2',
  after: '4',
  category: 'vm',
  ...over,
});

describe('driftRevertHint (61 DRF-G)', () => {
  it('changed sur clé réversible → commande qm/pct ; échappement', () => {
    expect(driftRevertHint(d())).toEqual({ kind: 'command', command: "qm set 101 --cores '2'" });
    expect(driftRevertHint(d({ path: 'vm.105.memory' }), 'lxc')).toEqual({ kind: 'command', command: "pct set 105 --memory '2'" });
    expect(driftRevertHint(d({ path: 'vm.101.description', before: "it's" })).command).toBe("qm set 101 --description 'it'\\''s'");
  });

  it('dc.keyboard → pvesh set ; storage.content → pvesm set', () => {
    expect(driftRevertHint(d({ path: 'dc.keyboard', category: 'dc', before: 'fr' })).command).toBe("pvesh set /cluster/options --keyboard 'fr'");
    expect(driftRevertHint(d({ path: 'storage[nfs1].content', category: 'storage', before: 'iso,images' })).command).toBe("pvesm set 'nfs1' --content 'iso,images'");
  });

  it('valeurs hachées / op ≠ changed / clés hors whitelist / chemins complexes → manual', () => {
    expect(driftRevertHint(d({ before: 'sha256:abc' }))).toEqual({ kind: 'manual', reason: 'hashed' });
    expect(driftRevertHint(d({ op: 'added' }))).toEqual({ kind: 'manual', reason: 'op-complex' });
    expect(driftRevertHint(d({ op: 'removed' }))).toEqual({ kind: 'manual', reason: 'op-complex' });
    expect(driftRevertHint(d({ path: 'vm.101.disks' }))).toEqual({ kind: 'manual', reason: 'key-not-reversible' });
    expect(driftRevertHint(d({ path: 'dc.console', category: 'dc' }))).toEqual({ kind: 'manual', reason: 'key-not-reversible' });
    expect(driftRevertHint(d({ path: 'firewall.rules[0].action', category: 'firewall' }))).toEqual({ kind: 'manual', reason: 'path-not-reversible' });
    expect(driftRevertHint(d({ path: 'vm.101.disks[0].size', before: 'x\ny' }))).toEqual({ kind: 'manual', reason: 'multi-line' });
  });
});

describe('shQuote (61 DRF-G)', () => {
  it('apostrophes échappées, valeur intacte', () => {
    expect(shQuote("a'b")).toBe(`'a'\\''b'`);
    expect(shQuote('plain')).toBe("'plain'");
  });
});