import { describe, expect, it } from 'vitest';
import {
  DRIFT_CATEGORIES,
  DRIFT_MIN_INTERVAL_MS,
  DRIFT_SNAPSHOT_INTERVAL_MS,
  driftCountByCategory,
  driftDiffSnapshots,
  driftEmptyState,
  driftMergeDiffs,
  driftNormalize,
  driftNormalizeSnapshot,
  driftObjectOf,
  driftResolveIntervalMs,
  driftSeverity,
  type DriftCategory,
  type DriftDiff,
  type DriftSnapshot,
} from './config-drift.js';

function snap(categories: Partial<Record<DriftCategory, unknown>>, at = 1_000): DriftSnapshot {
  return { categories, collectedAt: at };
}

describe('driftNormalize', () => {
  it('D3 : digest/version retirés partout ; state/pos selon la catégorie', () => {
    // ha : `state` CONSERVÉ (état voulu started/stopped/disabled/ignored).
    const ha = driftNormalize('ha', { digest: 'ab94', state: 'started', pos: 3, version: 2, keep: 1 }) as Record<string, unknown>;
    expect(ha).toEqual({ state: 'started', keep: 1 });
    // dc : state + pos retirés (volatiles hors ha/firewall).
    const dc = driftNormalize('dc', { digest: 'x', state: 'y', pos: 1, version: 2, keyboard: 'fr' }) as Record<string, unknown>;
    expect(dc).toEqual({ keyboard: 'fr' });
  });

  it('D3/D5 : firewall CONSERVE pos (position réelle) ; vm retire les clés passagères', () => {
    const rule = { pos: 2, type: 'in', action: 'DROP' };
    expect(driftNormalize('firewall', rule)).toEqual(rule);
    const vmOut = driftNormalize('vm', { cores: 2, lock: 'backup', pending: 1, runningmachine: 1, runningcpu: 0.5, keep: 1 }) as Record<string, unknown>;
    expect(vmOut).toEqual({ cores: 2, keep: 1 });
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

  it('D4 : firewall CONSERVE SON ORDRE RÉEL + pos (pas de tri JSON, plus de retrait de pos)', () => {
    const raw = [
      { pos: 2, type: 'in', action: 'DROP' },
      { pos: 1, type: 'in', action: 'ACCEPT' },
    ];
    const out = driftNormalize('firewall', raw) as Array<Record<string, unknown>>;
    expect(out[0]).toEqual({ pos: 2, type: 'in', action: 'DROP' }); // ordre réel conservé
    expect(out[1]).toEqual({ pos: 1, type: 'in', action: 'ACCEPT' });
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

  it('D2 : listes appariées par identifiant — queue = removed + added (plus de « changed » positionnel)', () => {
    const d = driftDiffSnapshots(snap({ ha: [{ sid: 'vm:1' }, { sid: 'vm:2' }] }), snap({ ha: [{ sid: 'vm:1' }, { sid: 'vm:3' }] }));
    const byPath = new Map(d.map((x) => [x.path, x]));
    expect(byPath.get('ha[vm:2]')).toMatchObject({ op: 'removed' });
    expect(byPath.get('ha[vm:3]')).toMatchObject({ op: 'added' });
    const d2 = driftDiffSnapshots(snap({ ha: [{ sid: 'vm:1' }, { sid: 'vm:2' }] }), snap({ ha: [{ sid: 'vm:1' }] }));
    expect(d2).toHaveLength(1);
    expect(d2[0]).toMatchObject({ path: 'ha[vm:2]', op: 'removed' });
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

  it('catégorie apparue / disparue entière → added / removed (chemins par identifiant)', () => {
    // storage apparaît : éléments ajoutés avec chemins D2 (pas positionnels).
    const added = driftDiffSnapshots(snap({}), snap({ storage: [{ storage: 'nfs1', content: 'images' }] }));
    expect(added[0]).toMatchObject({ path: 'storage[nfs1]', op: 'added' });
    // acl disparaît : retiré avec chemin D2.
    const removed = driftDiffSnapshots(snap({ acl: [{ path: '/', ugid: 'a@pam', roleid: 'PVEAdmin', type: 'user' }] }), snap({}));
    expect(removed[0]).toMatchObject({ path: 'acl[/|a@pam|PVEAdmin|user]', op: 'removed' });
  });

  it('attribution nœud pour les diffs vm.* via vmNode', () => {
    const d = driftDiffSnapshots(
      snap({ vm: { '101': { cores: 4 } } }),
      snap({ vm: { '101': { cores: 8 } } }),
      { '101': 'pve1' },
    );
    expect(d[0]).toMatchObject({ path: 'vm.101.cores', node: 'pve1' });
  });

  it('deep path imbriqué (storage) — chemin par identifiant (D2)', () => {
    const d = driftDiffSnapshots(
      snap({ storage: [{ storage: 'local', content: 'images' }] }),
      snap({ storage: [{ storage: 'local', content: 'images,rootdir' }] }),
    );
    expect(d[0]).toMatchObject({ path: 'storage[local].content', op: 'changed' });
  });
});

describe('D1 (plan 29) — instantané partiel : éléments non lus excusés de la comparaison', () => {
  it('catégorie non lue → AUCUN écart (même si la baseline diffère)', () => {
    const baseline = snap({ dc: { keyboard: 'fr' } }, 1);
    // Reprise du snapshot précédent + marqueur partial :
    const carried: DriftSnapshot = {
      categories: { dc: { keyboard: 'fr' } },
      collectedAt: 2,
      partial: { categories: ['dc'], vmids: [] },
    };
    // Catégorie omise (rien à reprendre) :
    const omitted: DriftSnapshot = { categories: {}, collectedAt: 2, partial: { categories: ['dc'], vmids: [] } };
    expect(driftDiffSnapshots(baseline, carried)).toEqual([]);
    expect(driftDiffSnapshots(baseline, omitted)).toEqual([]);
  });

  it('VM non lue → aucun écart sur ses clés ; VM réellement supprimée → removed', () => {
    const baseline = snap({ vm: { '101': { cores: 4 }, '102': { cores: 2 } } }, 1);
    // 101 : config illisible (repris du précédent, cores 4→8 masqués par partial).
    const unreadable: DriftSnapshot = {
      categories: { vm: { '101': { cores: 8 }, '102': { cores: 2 } } },
      collectedAt: 2,
      partial: { categories: [], vmids: [101] },
    };
    expect(driftDiffSnapshots(baseline, unreadable)).toEqual([]);
    // 101 illisible + 102 SUPPRIMÉE (absente et non partial) → seul 102 en removed.
    const deleted: DriftSnapshot = {
      categories: { vm: { '101': { cores: 4 } } },
      collectedAt: 2,
      partial: { categories: [], vmids: [101] },
    };
    const d = driftDiffSnapshots(baseline, deleted);
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ path: 'vm.102', op: 'removed' });
  });
});

describe('D2 (plan 29) — comparaison par identifiant', () => {
  it('stockage ajouté en TÊTE de liste → 1 écart added (pas de cascade positionnelle)', () => {
    const d = driftDiffSnapshots(
      snap({ storage: [{ storage: 'local', content: 'iso' }, { storage: 'nfs1', content: 'images' }] }, 1),
      snap({ storage: [{ storage: 'nfs0', content: 'iso' }, { storage: 'local', content: 'iso' }, { storage: 'nfs1', content: 'images' }] }, 2),
    );
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ path: 'storage[nfs0]', op: 'added', category: 'storage' });
  });

  it('élément modifié en milieu de liste → chemin par identifiant (ha[vm:101].max_relocate)', () => {
    const d = driftDiffSnapshots(
      snap({ ha: [{ sid: 'vm:100', max_relocate: 1 }, { sid: 'vm:101', max_relocate: 1 }] }, 1),
      snap({ ha: [{ sid: 'vm:100', max_relocate: 1 }, { sid: 'vm:101', max_relocate: 2 }] }, 2),
    );
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ path: 'ha[vm:101].max_relocate', op: 'changed', before: '1', after: '2' });
  });

  it('network.zones appariées par zone (sous-liste) ; listes sans identifiant = multiset JSON', () => {
    const zones = (list: unknown[]): DriftSnapshot => snap({ network: { zones: list, controllers: [] } }, 1);
    const d = driftDiffSnapshots(
      zones([{ zone: 'prod', tier: 1 }, { zone: 'dev', tier: 0 }]),
      zones([{ zone: 'prod', tier: 1 }, { zone: 'dev', tier: 0 }, { zone: 'test', tier: 0 }]),
    );
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ path: 'network.zones[test]', op: 'added' });
    // vm.101.disks : pas d'identifiant connu → multiset (ajout au milieu = added seul).
    const disks = (list: unknown[]): DriftSnapshot => snap({ vm: { '101': { disks: list } } }, 1);
    const d2 = driftDiffSnapshots(disks([{ volume: 'a' }, { volume: 'b' }]), disks([{ volume: 'a' }, { volume: 'c' }, { volume: 'b' }]));
    expect(d2).toHaveLength(1);
    expect(d2[0]).toMatchObject({ path: 'vm.101.disks', op: 'added', after: '{"volume":"c"}' });
  });

  it('identifiants dupliqués → suffixe #2/#3 (appariement par occurrence)', () => {
    const d = driftDiffSnapshots(
      snap({ storage: [{ storage: 'dup', content: 'a' }, { storage: 'dup', content: 'b' }] }, 1),
      snap({ storage: [{ storage: 'dup', content: 'a' }, { storage: 'dup', content: 'b' }, { storage: 'dup', content: 'c' }] }, 2),
    );
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ path: 'storage[dup#3]', op: 'added' });
  });
});

describe('D3 (plan 29) — clés volatiles par catégorie', () => {
  it('HA started → disabled → 1 écart (état voulu visible, plus masqué)', () => {
    const d = driftDiffSnapshots(
      snap({ ha: [{ sid: 'vm:101', state: 'started', max_relocate: 1 }] }, 1),
      snap({ ha: [{ sid: 'vm:101', state: 'disabled', max_relocate: 1 }] }, 2),
    );
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ path: 'ha[vm:101].state', op: 'changed', before: 'started', after: 'disabled' });
  });
});

describe('D4 (plan 29) — règles firewall réordonnées → moved', () => {
  const fw = (rules: unknown[], at = 1): DriftSnapshot =>
    driftNormalizeSnapshot({ firewall: { rules, options: { enable: 1 } } }, at);

  it('inversion de 2 règles → 2 moved (avant/après = positions pos)', () => {
    const r1 = { pos: 0, action: 'ACCEPT', type: 'in', proto: 'tcp', dport: '22' };
    const r2 = { pos: 1, action: 'DROP', type: 'in' };
    const d = driftDiffSnapshots(fw([r1, r2]), fw([{ ...r2, pos: 0 }, { ...r1, pos: 1 }], 2));
    expect(d).toHaveLength(2);
    expect(d.every((x) => x.op === 'moved')).toBe(true);
    const byBefore = new Map(d.map((x) => [x.before, x]));
    expect(byBefore.get('0')).toMatchObject({ op: 'moved', after: '1' });
    expect(byBefore.get('1')).toMatchObject({ op: 'moved', after: '0' });
    expect(d.every((x) => x.path.startsWith('firewall.rules['))).toBe(true);
  });

  it('règle ajoutée / supprimée → added / removed (sans moved parasite)', () => {
    const r1 = { pos: 0, action: 'ACCEPT', type: 'in' };
    const r2 = { pos: 1, action: 'DROP', type: 'in' };
    const added = driftDiffSnapshots(fw([r1, r2]), fw([r1, r2, { pos: 2, action: 'REJECT', type: 'in' }], 2));
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({ op: 'added' });
    expect(added[0]!.path).toContain('action=REJECT');
    const removed = driftDiffSnapshots(fw([r1, r2]), fw([r2], 2));
    expect(removed).toHaveLength(1);
    expect(removed[0]).toMatchObject({ op: 'removed' });
    expect(removed[0]!.path).toContain('action=ACCEPT');
  });

  it('commentaire modifié à position identique → changed (pas de moved)', () => {
    const r1 = { pos: 0, action: 'ACCEPT', type: 'in', comment: 'ssh' };
    const d = driftDiffSnapshots(fw([r1]), fw([{ ...r1, comment: 'ssh admin' }], 2));
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ op: 'changed' });
    expect(d[0]!.path).toContain('comment');
  });

  it('déplacée + commentaire modifié → moved + changed (contenu comparé hors pos)', () => {
    const r1 = { pos: 0, action: 'ACCEPT', type: 'in', comment: 'ssh' };
    const r2 = { pos: 1, action: 'DROP', type: 'in' };
    const d = driftDiffSnapshots(
      fw([r1, r2]),
      fw([{ ...r2, pos: 0 }, { ...r1, pos: 1, comment: 'ssh admin' }], 2),
    );
    expect(d.filter((x) => x.op === 'moved')).toHaveLength(2);
    expect(d.some((x) => x.op === 'changed' && x.path.includes('comment'))).toBe(true);
  });

  it('migration : baseline ancien format (règles SANS pos) → pas de moved (positions incomparables)', () => {
    const legacy = driftNormalizeSnapshot(
      { firewall: { rules: [{ action: 'DROP', type: 'in' }, { action: 'ACCEPT', type: 'in' }], options: { enable: 1 } } },
      1,
    );
    const current = fw([{ pos: 0, action: 'ACCEPT', type: 'in' }, { pos: 1, action: 'DROP', type: 'in' }], 2);
    expect(driftDiffSnapshots(legacy, current)).toEqual([]);
  });
});

describe('D5 (plan 29) — valeurs passagères des configs VM', () => {
  it('lock: backup / pending / running* → aucun écart (clés retirées à la normalisation)', () => {
    const a = driftNormalizeSnapshot({ vm: { '101': { cores: 2 } } }, 1);
    const b = driftNormalizeSnapshot({ vm: { '101': { cores: 2, lock: 'backup', pending: 1, runningmachine: 1, runningcpu: 0.4 } } }, 2);
    expect(driftDiffSnapshots(a, b)).toEqual([]);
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

describe('D6-lite (plan 29) — driftMergeDiffs : journal fusionné', () => {
  const d = (path: string, after: string, extra: Partial<DriftDiff> = {}): DriftDiff => ({
    path,
    op: 'changed',
    before: 'a',
    after,
    category: 'dc',
    ...extra,
  });

  it('écart connu → firstSeenAt CONSERVÉ + lastSeenAt = now ; nouveau → now/now ; résolu → retiré', () => {
    const previous = [
      d('dc.keyboard', 'en', { firstSeenAt: 100, lastSeenAt: 900 }), // connu (encore dans current)
      d('dc.old', 'x', { firstSeenAt: 50, lastSeenAt: 800 }), // résolu (absent de current)
    ];
    const current = [d('dc.keyboard', 'en'), d('dc.new', 'y')];
    const merged = driftMergeDiffs(previous, current, 1_000);
    expect(merged).toHaveLength(2);
    // Connu : première observation conservée, reconfirmé maintenant.
    expect(merged[0]).toMatchObject({ path: 'dc.keyboard', firstSeenAt: 100, lastSeenAt: 1_000 });
    // Nouveau : les deux horodatages = now.
    expect(merged[1]).toMatchObject({ path: 'dc.new', firstSeenAt: 1_000, lastSeenAt: 1_000 });
  });

  it('même path mais `after` différent → écart NOUVEAU (firstSeenAt réinitialisé)', () => {
    const previous = [d('vm.101.cores', '8', { firstSeenAt: 100, lastSeenAt: 900 })];
    const current = [d('vm.101.cores', '16')];
    const merged = driftMergeDiffs(previous, current, 1_000);
    expect(merged[0]).toMatchObject({ firstSeenAt: 1_000, lastSeenAt: 1_000, after: '16' });
  });

  it('doublons (même path + after — repli multiset) : appariement en file d’ordre', () => {
    const previous = [
      d('dc.dup', 'x', { firstSeenAt: 100, lastSeenAt: 900 }),
      d('dc.dup', 'x', { firstSeenAt: 200, lastSeenAt: 900 }),
    ];
    const current = [d('dc.dup', 'x'), d('dc.dup', 'x')];
    const merged = driftMergeDiffs(previous, current, 1_000);
    expect(merged.map((m) => m.firstSeenAt)).toEqual([100, 200]);
    expect(merged.every((m) => m.lastSeenAt === 1_000)).toBe(true);
  });

  it('previous legacy SANS horodatage → firstSeenAt = now (pas d’invention)', () => {
    const previous = [d('dc.legacy', 'z', { firstSeenAt: undefined, lastSeenAt: undefined })];
    const merged = driftMergeDiffs(previous, [d('dc.legacy', 'z')], 1_000);
    expect(merged[0]).toMatchObject({ firstSeenAt: 1_000, lastSeenAt: 1_000 });
  });

  it('previous vide → tout à now ; pureté (entrées non mutées, contenu frais de current)', () => {
    const previous: DriftDiff[] = [];
    const current = [d('dc.a', '1', { node: 'pve1' })];
    const merged = driftMergeDiffs(previous, current, 1_000);
    expect(merged[0]).toEqual({ path: 'dc.a', op: 'changed', before: 'a', after: '1', category: 'dc', node: 'pve1', firstSeenAt: 1_000, lastSeenAt: 1_000 });
    expect(previous).toHaveLength(0);
    expect(current[0]).not.toHaveProperty('firstSeenAt'); // entrée non mutée
  });
});

describe('D8-lite (plan 29) — driftResolveIntervalMs', () => {
  it('absent / invalide / ≤ 0 → défaut 6 h', () => {
    expect(driftResolveIntervalMs(undefined)).toBe(DRIFT_SNAPSHOT_INTERVAL_MS);
    expect(driftResolveIntervalMs(null)).toBe(DRIFT_SNAPSHOT_INTERVAL_MS);
    expect(driftResolveIntervalMs(0)).toBe(DRIFT_SNAPSHOT_INTERVAL_MS);
    expect(driftResolveIntervalMs(-2)).toBe(DRIFT_SNAPSHOT_INTERVAL_MS);
    expect(driftResolveIntervalMs(Number.NaN)).toBe(DRIFT_SNAPSHOT_INTERVAL_MS);
    expect(driftResolveIntervalMs(Number.POSITIVE_INFINITY)).toBe(DRIFT_SNAPSHOT_INTERVAL_MS);
    expect(driftResolveIntervalMs('6' as unknown as number)).toBe(DRIFT_SNAPSHOT_INTERVAL_MS);
  });

  it('valeur positive → convertie en ms', () => {
    expect(driftResolveIntervalMs(12)).toBe(12 * 3_600_000);
    expect(driftResolveIntervalMs(0.5)).toBe(30 * 60_000);
  });

  it('plancher 15 min : 0,1 h (6 min) est RELEVÉ à DRIFT_MIN_INTERVAL_MS', () => {
    expect(DRIFT_MIN_INTERVAL_MS).toBe(15 * 60_000);
    expect(driftResolveIntervalMs(0.1)).toBe(DRIFT_MIN_INTERVAL_MS);
    expect(driftResolveIntervalMs(0.25)).toBe(DRIFT_MIN_INTERVAL_MS); // 15 min pile
  });
});
describe('DRF-B/C3 (plan 11) — driftSeverity (règles par défaut)', () => {
  it('catégories sécurité + options datacenter → critique', () => {
    expect(driftSeverity('firewall.rules[0].action', 'firewall')).toBe('crit');
    expect(driftSeverity('firewall.enabled', 'firewall')).toBe('crit');
    expect(driftSeverity('acl./etc/pve/user.cfg', 'acl')).toBe('crit');
    expect(driftSeverity('ha[vm:101].state', 'ha')).toBe('crit');
    expect(driftSeverity('storage[nfs1].content', 'storage')).toBe('crit');
    expect(driftSeverity('dc.migration', 'dc')).toBe('crit');
    expect(driftSeverity('dc.fencing', 'dc')).toBe('crit');
  });

  it('dc.keyboard → faible (explicitement non sensible)', () => {
    expect(driftSeverity('dc.keyboard', 'dc')).toBe('low');
  });

  it('champs descriptifs de VM → faible', () => {
    expect(driftSeverity('vm.101.description', 'vm')).toBe('low');
    expect(driftSeverity('vm.101.tags', 'vm')).toBe('low');
    expect(driftSeverity('vm.101.name', 'vm')).toBe('low');
  });

  it('ressources VM / réseau / backup → moyenne', () => {
    expect(driftSeverity('vm.101.cores', 'vm')).toBe('medium');
    expect(driftSeverity('vm.101.memory', 'vm')).toBe('medium');
    expect(driftSeverity('vm.101.net0.model', 'vm')).toBe('medium');
    expect(driftSeverity('vm.101.scaling.maxcpu', 'vm')).toBe('medium');
    expect(driftSeverity('network.zones[vmbr0].type', 'network')).toBe('medium');
    expect(driftSeverity('backup[local].calendar', 'backup')).toBe('medium');
  });

  it("le préfixe « vm.101.description » d'une autre clé ne déclenche pas le faible par erreur", () => {
    expect(driftSeverity('vm.101.descriptionx', 'vm')).toBe('medium');
    expect(driftSeverity('vm.10x.description', 'vm')).toBe('medium'); // « 10x » ne matche pas \d+ → pas un vmid
  });
});

describe('DRF-B (plan 11) — driftObjectOf', () => {
  it('vm.<id>.… → VM <id> avec vmid', () => {
    expect(driftObjectOf('vm.101.cores')).toEqual({ key: 'vm:101', label: 'VM 101', vmid: 101 });
    expect(driftObjectOf('vm.7')).toEqual({ key: 'vm:7', label: 'VM 7', vmid: 7 });
  });

  it('storage[<name>]… → datastore (lien Stockage)', () => {
    expect(driftObjectOf('storage[nfs1].content')).toEqual({ key: 'storage:nfs1', label: 'nfs1', datastore: 'nfs1' });
  });

  it('ha[vm:<id>]… → identifiant + vmid (lien VM)', () => {
    expect(driftObjectOf('ha[vm:101].state')).toEqual({ key: 'ha:vm:101', label: 'vm:101', vmid: 101 });
  });

  it('autres identifiants entre crochets → clé catégorie:identifiant', () => {
    expect(driftObjectOf('network.zones[vmbr0].type')).toEqual({ key: 'network.zones:vmbr0', label: 'vmbr0' });
    expect(driftObjectOf('backup[local].calendar')).toEqual({ key: 'backup:local', label: 'local' });
    expect(driftObjectOf('acl./etc/pve/user.cfg[roleid=500]')).toEqual({
      key: 'acl./etc/pve/user.cfg:roleid=500',
      label: 'roleid=500',
    });
  });

  it('sans identifiant → préfixe à 2 segments', () => {
    expect(driftObjectOf('firewall.enabled')).toEqual({ key: 'firewall.enabled', label: 'firewall.enabled' });
    expect(driftObjectOf('dc.migration')).toEqual({ key: 'dc.migration', label: 'dc.migration' });
  });

  it('regroupement : deux champs de la même VM → même clé', () => {
    const a = driftObjectOf('vm.101.cores');
    const b = driftObjectOf('vm.101.memory');
    expect(a.key).toBe(b.key);
  });
});
