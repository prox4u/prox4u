import { describe, expect, it } from 'vitest';
import {
  DRIFT_CATEGORIES,
  driftCountByCategory,
  driftDiffSnapshots,
  driftEmptyState,
  driftNormalize,
  driftNormalizeSnapshot,
  type DriftCategory,
  type DriftSnapshot,
} from './config-drift.js';

function snap(categories: Partial<Record<DriftCategory, unknown>>, at = 1_000): DriftSnapshot {
  return { categories, collectedAt: at };
}

describe('driftNormalize', () => {
  it('retire les clés volatiles récursivement (digest, state, pos, version)', () => {
    const raw = { digest: 'ab94', state: 'started', nested: { pos: 3, version: 2, keep: 1 } };
    const out = driftNormalize('ha', raw) as Record<string, unknown>;
    expect(out).toEqual({ nested: { keep: 1 } });
  });

  it('trie les listes HA par sid (stabilité du diff)', () => {
    const raw = [{ sid: 'vm:105' }, { sid: 'vm:101' }, { sid: 'vm:100' }];
    const out = driftNormalize('ha', raw) as Array<{ sid: string }>;
    expect(out.map((e) => e.sid)).toEqual(['vm:100', 'vm:101', 'vm:105']);
  });

  it('trie les listes ACL par path+ugid+roleid+type', () => {
    const raw = [
      { path: '/', ugid: 'b@pam', roleid: 'PVEAuditor', type: 'user' },
      { path: '/', ugid: 'a@pam', roleid: 'PVEAdmin', type: 'user' },
    ];
    const out = driftNormalize('acl', raw) as Array<{ ugid: string }>;
    expect(out.map((e) => e.ugid)).toEqual(['a@pam', 'b@pam']);
  });

  it('trie les listes sans clé de catégorie par JSON (firewall : pos retiré d’abord)', () => {
    const raw = [
      { pos: 2, type: 'in', action: 'DROP' },
      { pos: 1, type: 'in', action: 'ACCEPT' },
    ];
    const out = driftNormalize('firewall', raw) as Array<Record<string, unknown>>;
    expect(out[0]).toEqual({ type: 'in', action: 'ACCEPT' });
    expect(out.every((e) => !('pos' in e))).toBe(true);
  });

  it('trie les objets « map » par vmid numérique', () => {
    const raw = { '102': { cores: 2 }, '9': { cores: 4 }, '101': { cores: 1 } };
    const out = driftNormalize('vm', raw) as Record<string, unknown>;
    expect(Object.keys(out)).toEqual(['9', '101', '102']);
  });

  it('ne touche pas aux scalaires ni aux tableaux vides', () => {
    expect(driftNormalize('dc', 'fr')).toBe('fr');
    expect(driftNormalize('dc', [])).toEqual([]);
  });
});

describe('driftNormalizeSnapshot', () => {
  it('normalise catégorie par catégorie + collectedAt', () => {
    const s = driftNormalizeSnapshot({ ha: [{ sid: 'vm:2' }, { sid: 'vm:1' }] }, 42);
    expect((s.categories.ha as Array<{ sid: string }>)[0]!.sid).toBe('vm:1');
    expect(s.collectedAt).toBe(42);
  });
});

describe('driftDiffSnapshots', () => {
  it('snapshots égaux → aucun diff', () => {
    const s = snap({ dc: { keyboard: 'fr' }, ha: [{ sid: 'vm:1' }] });
    expect(driftDiffSnapshots(s, snap({ dc: { keyboard: 'fr' }, ha: [{ sid: 'vm:1' }] }, 2))).toEqual([]);
  });

  it('scalaire modifié → changed avec path point-notation', () => {
    const d = driftDiffSnapshots(snap({ dc: { keyboard: 'fr' } }), snap({ dc: { keyboard: 'en' } }));
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ path: 'dc.keyboard', op: 'changed', before: 'fr', after: 'en', category: 'dc' });
  });

  it('clé ajoutée / supprimée dans un objet → added / removed (config VM)', () => {
    const d = driftDiffSnapshots(
      snap({ vm: { '101': { cores: 4, memory: 4096 } } }),
      snap({ vm: { '101': { cores: 8, memory: 4096, onboot: 1 } } }),
    );
    const byPath = new Map(d.map((x) => [x.path, x]));
    expect(byPath.get('vm.101.cores')).toMatchObject({ op: 'changed', before: '4', after: '8' });
    expect(byPath.get('vm.101.onboot')).toMatchObject({ op: 'added', after: '1' });
  });

  it('VM entière ajoutée → chaque clé top-level en added', () => {
    const d = driftDiffSnapshots(snap({ vm: {} }), snap({ vm: { '102': { cores: 2 } } }));
    expect(d.some((x) => x.path === 'vm.102' && x.op === 'added')).toBe(true);
  });

  it('listes : queue ajoutée / retirée + élément modifié par position', () => {
    const d = driftDiffSnapshots(snap({ ha: [{ sid: 'vm:1' }, { sid: 'vm:2' }] }), snap({ ha: [{ sid: 'vm:1' }, { sid: 'vm:3' }] }));
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ path: 'ha[1].sid', op: 'changed', before: 'vm:2', after: 'vm:3' });
    const d2 = driftDiffSnapshots(snap({ ha: [{ sid: 'vm:1' }, { sid: 'vm:2' }] }), snap({ ha: [{ sid: 'vm:1' }] }));
    expect(d2[0]).toMatchObject({ path: 'ha[1]', op: 'removed' });
  });

  it('réordonnancement déjà trié par normalisation → PAS de diff (stabilité)', () => {
    const a = driftNormalizeSnapshot({ ha: [{ sid: 'vm:2' }, { sid: 'vm:1' }] }, 1);
    const b = driftNormalizeSnapshot({ ha: [{ sid: 'vm:1' }, { sid: 'vm:2' }] }, 2);
    expect(driftDiffSnapshots(a, b)).toEqual([]);
  });

  it('changement de type (objet → scalaire) → changed', () => {
    const d = driftDiffSnapshots(snap({ dc: { keyboard: { x: 1 } } }), snap({ dc: { keyboard: 'fr' } }));
    expect(d[0]).toMatchObject({ op: 'changed' });
  });

  it('catégorie apparue / disparue entière → added / removed top-level', () => {
    const added = driftDiffSnapshots(snap({}), snap({ firewall: [{ type: 'in' }] }));
    expect(added[0]).toMatchObject({ path: 'firewall[0]', op: 'added' });
    const removed = driftDiffSnapshots(snap({ acl: [{ path: '/' }] }), snap({}));
    expect(removed[0]).toMatchObject({ path: 'acl[0]', op: 'removed' });
  });

  it('attribution nœud pour les diffs vm.* via vmNode', () => {
    const d = driftDiffSnapshots(
      snap({ vm: { '101': { cores: 4 } } }),
      snap({ vm: { '101': { cores: 8 } } }),
      { '101': 'pve1' },
    );
    expect(d[0]).toMatchObject({ path: 'vm.101.cores', node: 'pve1' });
  });

  it('deep path imbriqué (storage)', () => {
    const d = driftDiffSnapshots(
      snap({ storage: [{ storage: 'local', content: 'images' }] }),
      snap({ storage: [{ storage: 'local', content: 'images,rootdir' }] }),
    );
    expect(d[0]).toMatchObject({ path: 'storage[0].content', op: 'changed' });
  });
});

describe('driftCountByCategory + driftEmptyState', () => {
  it('compte par catégorie', () => {
    const diffs = driftDiffSnapshots(snap({ dc: { keyboard: 'fr' }, ha: [{ sid: 'a' }] }), snap({ dc: { keyboard: 'en', description: '' }, ha: [] }));
    const counts = driftCountByCategory(diffs);
    expect(counts.dc).toBe(2);
    expect(counts.ha).toBe(1);
    expect(DRIFT_CATEGORIES).toHaveLength(8);
  });

  it('état vide', () => {
    const s = driftEmptyState();
    expect(s).toEqual({ baselineAt: null, baseline: null, lastSnapshotAt: null, lastSnapshot: null, diffs: [] });
  });
});