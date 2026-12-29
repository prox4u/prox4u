import { describe, expect, it } from 'vitest';
import {
  DRIFT_CATEGORIES,
  DRIFT_COMPARE_CATEGORIES,
  DRIFT_COMPARE_DEFAULT_IGNORE,
  DRIFT_MIN_INTERVAL_MS,
  DRIFT_SNAPSHOT_INTERVAL_MS,
  TASK_TYPES_BY_CATEGORY,
  attributeDriftTask,
  driftApplyToBaseline,
  driftCompareClusters,
  driftCountByCategory,
  driftDiffSnapshots,
  driftEmptyState,
  driftFilterExcluded,
  driftMergeDiffs,
  driftNormalize,
  driftNormalizeSnapshot,
  driftObjectOf,
  driftPathExcluded,
  driftResolveIntervalMs,
  driftSeverity,
  driftUpidUser,
  markPlannedDiffs,
  type DriftCategory,
  type DriftDiff,
  type DriftSnapshot,
} from './config-drift.js';
import type { MaintenanceWindow } from './maintenance.js';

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

  it('DRF-C : clé à valeur undefined → IGNORÉE (sémantique JSON — plus de diffs fantômes)', () => {
    // parseVmConfig/parseStorageDefs peuvent produire { description: undefined }
    // (clé absente côté PVE) : la persistance JSON perd la clé de toute façon,
    // la conserver en mémoire faisait générer des diffs FANTÔMES régénérés à
    // chaque tick (`added vm.102.description` avec after: "undefined").
    const out = driftNormalize('vm', { cores: 4, description: undefined, tags: undefined, hostname: undefined }) as Record<string, unknown>;
    expect(out).toEqual({ cores: 4 });
    expect('description' in out).toBe(false);
    // Round-trip : une config avec clés undefined vs sans → AUCUN écart.
    const a = driftNormalizeSnapshot({ vm: { '101': { cores: 4 } } }, 1);
    const b = driftNormalizeSnapshot({ vm: { '101': { cores: 4, description: undefined } } }, 2);
    expect(driftDiffSnapshots(a, b)).toEqual([]);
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
    expect(DRIFT_CATEGORIES).toHaveLength(15);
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

// --- DRF-C (plan 33 vague 3 — spec 11 §C) : exclusions + acceptation à l'unité ---------

describe('DRF-C/C2 — driftPathExcluded (motifs `*` par segment)', () => {
  it('liste vide → jamais exclu', () => {
    expect(driftPathExcluded('vm.101.lock', [])).toBe(false);
  });

  it('vm.*.lock / vm.*.description / vm.*.tags (exemples spec) → exclus, autres champs non', () => {
    expect(driftPathExcluded('vm.101.lock', ['vm.*.lock'])).toBe(true);
    expect(driftPathExcluded('vm.102.lock', ['vm.*.lock'])).toBe(true);
    expect(driftPathExcluded('vm.101.cores', ['vm.*.lock'])).toBe(false);
    expect(driftPathExcluded('vm.101.description', ['vm.*.description', 'vm.*.tags'])).toBe(true);
  });

  it('SEGMENTS STRICTS : un `*` = UN segment (vm.* ne couvre pas vm.101.cores)', () => {
    expect(driftPathExcluded('vm.101.cores', ['vm.*'])).toBe(false);
    expect(driftPathExcluded('vm.101', ['vm.*'])).toBe(true); // écart « VM entière ajoutée »
  });

  it('motif sans `*` = égalité stricte', () => {
    expect(driftPathExcluded('dc.keyboard', ['dc.keyboard'])).toBe(true);
    expect(driftPathExcluded('dc.other', ['dc.keyboard'])).toBe(false);
  });

  it('identifiants entre crochets = UN segment (points internes préservés)', () => {
    expect(driftPathExcluded('storage[nfs1].content', ['storage[nfs1].content'])).toBe(true);
    expect(driftPathExcluded('storage[nfs1].content', ['storage[*].content'])).toBe(true);
    expect(driftPathExcluded('storage[other].content', ['storage[nfs1].content'])).toBe(false);
    // Id de règle firewall avec CIDR (points dans l'identifiant) :
    const fwPath = 'firewall.rules[action=ACCEPT;source=192.168.1.0/24].comment';
    expect(driftPathExcluded(fwPath, ['firewall.rules.*.comment'])).toBe(true);
    expect(driftPathExcluded(fwPath, ['firewall.rules[action=ACCEPT;source=192.168.1.0/24]'])).toBe(false); // nb de segments
  });

  it('motifs malformés / vides / espaces → ignorés (jamais bloquants)', () => {
    expect(driftPathExcluded('vm.101.lock', ['vm.[101.lock'])).toBe(false); // crochet non refermé
    expect(driftPathExcluded('vm.101.lock', ['', '   ', 'vm.*.lock'])).toBe(true);
    expect(driftPathExcluded('vm.101.lock', [' vm.*.lock '])).toBe(true); // trim
  });

  it('driftFilterExcluded filtre la liste (même référence si aucune exclusion)', () => {
    const diffs = [
      { path: 'vm.101.lock', op: 'changed' as const, before: 'a', after: 'b', category: 'vm' as const },
      { path: 'vm.101.cores', op: 'changed' as const, before: '4', after: '8', category: 'vm' as const },
      { path: 'vm.102.lock', op: 'changed' as const, before: 'a', after: 'b', category: 'vm' as const },
    ];
    expect(driftFilterExcluded(diffs, [])).toBe(diffs); // même référence (no-op)
    const kept = driftFilterExcluded(diffs, ['vm.*.lock']);
    expect(kept.map((d) => d.path)).toEqual(['vm.101.cores']);
  });
});

describe('DRF-C/C1 — driftApplyToBaseline', () => {
  const GB = 1024 ** 3;
  function fixtures() {
    const baseline = snap({
      dc: { keyboard: 'fr' },
      vm: { '101': { cores: 4, memory: 8 * GB, description: 'vieux' }, '102': { cores: 2 } },
      storage: [
        { storage: 'nfs1', content: { images: true }, shared: true },
        { storage: 'local', content: { images: true, rootdir: true }, shared: false },
      ],
      firewall: {
        rules: [
          { pos: 1, action: 'ACCEPT', type: 'in', source: '192.168.1.0/24' },
          { pos: 2, action: 'DROP', type: 'in' },
        ],
        options: { enable: 1 },
      },
      ha: [{ sid: 'vm:101', state: 'started' }],
    }, 1_000);
    const current = snap({
      dc: { keyboard: 'en' },
      vm: { '101': { cores: 8, memory: 8 * GB, description: 'vieux' }, '103': { cores: 1 } },
      storage: [
        { storage: 'nfs1', content: { images: true, backup: true }, shared: true },
        { storage: 'local', content: { images: true, rootdir: true }, shared: false },
        { storage: 'neuf', content: { images: true }, shared: true },
      ],
      firewall: {
        rules: [
          { pos: 2, action: 'ACCEPT', type: 'in', source: '192.168.1.0/24', comment: 'prod' },
          { pos: 1, action: 'DROP', type: 'in' },
        ],
        options: { enable: 1 },
      },
      ha: [{ sid: 'vm:101', state: 'stopped' }],
    }, 2_000);
    return { baseline, current };
  }

  it('leaf « changed » (dc.keyboard) → valeur actuelle posée, écart résolu au recours', () => {
    const { baseline, current } = fixtures();
    const r = driftApplyToBaseline(baseline, current, ['dc.keyboard']);
    expect(r.outcome.applied).toEqual(['dc.keyboard']);
    expect((r.baseline.categories.dc as { keyboard: string }).keyboard).toBe('en');
    // Recours : plus d'écart sur ce chemin.
    expect(driftDiffSnapshots(r.baseline, current).map((d) => d.path)).not.toContain('dc.keyboard');
  });

  it('vm : changed (cores) + added (VM 103 entière) + removed (VM 102)', () => {
    const { baseline, current } = fixtures();
    const r = driftApplyToBaseline(baseline, current, ['vm.101.cores', 'vm.103', 'vm.102']);
    expect(r.outcome.applied).toEqual(['vm.101.cores', 'vm.103', 'vm.102']);
    const vm = r.baseline.categories.vm as Record<string, { cores: number }>;
    expect(vm['101']!.cores).toBe(8);
    expect(vm['103']).toEqual({ cores: 1 }); // type TYPÉ (pas la chaîne du diff)
    expect(vm['102']).toBeUndefined();
    expect(driftDiffSnapshots(r.baseline, current).some((d) => d.path.startsWith('vm.'))).toBe(false);
  });

  it('liste à id : champ (storage[nfs1].content.backup) + élément entier ajouté (storage[neuf])', () => {
    const { baseline, current } = fixtures();
    const r = driftApplyToBaseline(baseline, current, ['storage[nfs1].content.backup', 'storage[neuf]']);
    expect(r.outcome.applied).toHaveLength(2);
    const storage = r.baseline.categories.storage as Array<{ storage: string; content: Record<string, boolean> }>;
    expect(storage.find((s) => s.storage === 'nfs1')!.content.backup).toBe(true);
    expect(storage.some((s) => s.storage === 'neuf')).toBe(true); // ajouté en fin (diff par id : ordre insignifiant)
    expect(driftDiffSnapshots(r.baseline, current).some((d) => d.path.startsWith('storage['))).toBe(false);
  });

  it('ha[vm:101].state (identifiant avec `:`) → applied + résolu', () => {
    const { baseline, current } = fixtures();
    const r = driftApplyToBaseline(baseline, current, ['ha[vm:101].state']);
    expect(r.outcome.applied).toEqual(['ha[vm:101].state']);
    expect((r.baseline.categories.ha as Array<{ sid: string; state: string }>)[0]!.state).toBe('stopped');
  });

  it('firewall : id de règle avec CIDR (points) + moved (pos) acceptés → plus de moved', () => {
    const { baseline, current } = fixtures();
    // Le diff produit : moved ×2 (positions inversées) + changed du commentaire.
    const diffs = driftDiffSnapshots(baseline, current);
    const fwPaths = diffs.filter((d) => d.path.startsWith('firewall.rules[')).map((d) => d.path);
    expect(fwPaths.length).toBeGreaterThan(0);
    const r = driftApplyToBaseline(baseline, current, [...new Set(fwPaths)]);
    expect(r.outcome.applied.length).toBe(fwPaths.length);
    expect(r.outcome.skipped).toEqual([]);
    // Après acceptation : plus d'écart firewall (positions + contenu alignés).
    expect(driftDiffSnapshots(r.baseline, current).some((d) => d.path.startsWith('firewall'))).toBe(false);
  });

  it('removed (élément présent dans la référence, absent de l\'actuel) → supprimé', () => {
    const { baseline } = fixtures();
    const current = snap({ dc: { keyboard: 'fr' }, vm: {} }, 2_000);
    const r = driftApplyToBaseline(baseline, current, ['vm.101', 'vm.102']);
    expect(r.outcome.applied).toEqual(['vm.101', 'vm.102']);
    expect(r.baseline.categories.vm).toEqual({});
  });

  it('chemins non résolubles → skipped avec raison (jamais de crash)', () => {
    const { baseline, current } = fixtures();
    const r = driftApplyToBaseline(baseline, current, [
      'vm.999.cores', // VM absente de la référence ET de l'actuel
      'dc', // catégorie seule (hors périmètre)
      'xyz.a', // catégorie inconnue
      'vm.101.', // grammaire malformée (segment vide)
    ]);
    expect(r.outcome.applied).toEqual([]);
    expect(r.outcome.skipped).toHaveLength(4);
    for (const s of r.outcome.skipped) expect(s.reason).toBeTruthy();
  });

  it('chaîne absente de la référence (élément actuel inconnu de la baseline) → skipped', () => {
    const baseline = snap({ storage: [] }, 1_000);
    const current = snap({ storage: [{ storage: 'neuf', content: { images: true }, shared: true }] }, 2_000);
    // Le chemin existe dans l'actuel (content.images) mais PAS dans la référence
    // (élément `neuf` absent de la baseline vide) → chaîne non reconstituable.
    const r = driftApplyToBaseline(baseline, current, ['storage[neuf].content.images']);
    expect(r.outcome.applied).toEqual([]);
    expect(r.outcome.skipped[0]!.reason).toContain('chaîne absente');
  });

  it('pur : baseline et current non mutées ; déterministe', () => {
    const { baseline, current } = fixtures();
    const bCopy = JSON.parse(JSON.stringify(baseline));
    const cCopy = JSON.parse(JSON.stringify(current));
    const paths = ['dc.keyboard', 'vm.101.cores', 'storage[nfs1].content.backup', 'ha[vm:101].state'];
    const r1 = driftApplyToBaseline(baseline, current, paths);
    const r2 = driftApplyToBaseline(baseline, current, paths);
    expect(baseline).toEqual(bCopy);
    expect(current).toEqual(cCopy);
    expect(r1).toEqual(r2);
    expect(r1.baseline).not.toBe(baseline); // clone, pas la même référence
  });

  it('liste vide de chemins → no-op (baseline clonée, aucun applied/skipped)', () => {
    const { baseline, current } = fixtures();
    const r = driftApplyToBaseline(baseline, current, []);
    expect(r.outcome).toEqual({ applied: [], skipped: [] });
    expect(r.baseline.categories).toEqual(baseline.categories);
  });

  it('ROUND-TRIP : accepter TOUS les chemins d\'un diff → diff vide', () => {
    const { baseline, current } = fixtures();
    const diffs = driftDiffSnapshots(baseline, current);
    expect(diffs.length).toBeGreaterThan(3); // le fixture produit bien des écarts
    const r = driftApplyToBaseline(baseline, current, diffs.map((d) => d.path));
    expect(r.outcome.skipped).toEqual([]);
    expect(r.outcome.applied.length).toBe(new Set(diffs.map((d) => d.path)).size);
    expect(driftDiffSnapshots(r.baseline, current)).toEqual([]);
  });
});

// --- DRF-D3 (plan 52 — spec 11 §D-3) : cohérence inter-clusters

describe('driftCompareClusters (DRF-D3, plan 52)', () => {
  const T = 1_700_000_000_000;

  /** Snapshot « modèle » : dc + firewall (règle avec IP) + backup (nœuds) + vm. */
  const modelSnap = (): DriftSnapshot => ({
    categories: {
      dc: { keyboard: 'fr', console: 'fr' },
      firewall: { rules: [{ pos: 1, type: 'in', action: 'ACCEPT', source: '192.168.1.0/24' }], options: { enable: 1 } },
      backup: [{ id: '101', nodes: 'pve1,pve2', schedule: '02:00' }],
      vm: { '101': { cores: 4, name: 'srv1' } },
    },
    collectedAt: T,
  });

  it('snapshots identiques → conforme (aucun écart)', () => {
    const a = modelSnap();
    expect(driftCompareClusters(a, modelSnap())).toEqual([]);
  });

  it('dc modifié → 1 écart changed (avant/après corrects)', () => {
    const other = modelSnap();
    (other.categories.dc as Record<string, unknown>).keyboard = 'en';
    const diffs = driftCompareClusters(modelSnap(), other);
    expect(diffs).toHaveLength(1);
    expect(diffs[0]).toMatchObject({ path: 'dc.keyboard', op: 'changed', before: 'fr', after: 'en', category: 'dc' });
  });

  it('D4 — vm/network/ha JAMAIS comparés (même demandés en categories)', () => {
    const other = modelSnap();
    (other.categories.vm as Record<string, unknown>)['101'] = { cores: 8, name: 'srv1' };
    (other.categories.vm as Record<string, unknown>)['202'] = { cores: 2 };
    (other.categories.dc as Record<string, unknown>).keyboard = 'en';
    // vm explicitement demandé → jeté (liste blanche) ; seul dc.keyboard survit.
    const diffs = driftCompareClusters(modelSnap(), other, ['vm', 'dc']);
    expect(diffs).toHaveLength(1);
    expect(diffs[0]).toMatchObject({ path: 'dc.keyboard', category: 'dc' });
    expect(diffs.some((d) => d.category === 'vm')).toBe(false);
    // Sans category explicite : idem (défaut = liste blanche).
    expect(driftCompareClusters(modelSnap(), other)).toHaveLength(1);
  });

  it('N écarts par catégorie (driftCountByCategory sur le résultat)', () => {
    const other: DriftSnapshot = {
      categories: {
        dc: { keyboard: 'en', console: 'fr' },
        backup: [],
        storage: [{ storage: 'local', content: 'iso' }],
        firewall: { rules: [], options: { enable: 1 } },
      },
      collectedAt: T,
    };
    const counts = driftCountByCategory(driftCompareClusters(modelSnap(), other));
    expect(counts.dc).toBe(1); // keyboard fr→en
    expect(counts.backup).toBe(1); // job 101 removed (liste vide côté other)
    expect(counts.storage).toBe(1); // storage[local] added (absent du modèle)
    // firewall présent DES DEUX côtés : la règle ne diffère que par son IP
    // (chemin de diff) → filtrée par l'ignore PAR DÉFAUT (D5).
    expect(counts.firewall).toBeUndefined();
  });

  it('D5 — ignore PAR DÉFAUT : règle firewall ne differsant que par son IP → filtrée', () => {
    const other = modelSnap();
    (other.categories.firewall as { rules: Array<Record<string, unknown>> }).rules = [
      { pos: 1, type: 'in', action: 'ACCEPT', source: '10.0.0.0/24' },
    ];
    // Sans le filtre défaut, driftDiffSnapshots produirait removed+added (les
    // ids de règles diffèrent — l'IP fait partie de l'identifiant).
    const raw = driftCompareClusters(modelSnap(), other, DRIFT_COMPARE_CATEGORIES, []);
    expect(raw.some((d) => d.path.includes('192.168.1.0/24') || d.path.includes('10.0.0.0/24'))).toBe(true);
    // Avec le défaut → l'identifiant réseau est exclu (infrastructure ≠ politique).
    expect(driftCompareClusters(modelSnap(), other)).toEqual([]);
    expect(DRIFT_COMPARE_DEFAULT_IGNORE.length).toBeGreaterThan(0);
  });

  it('D5 — champ ignore : noms de nœuds (backup.nodes pve1,pve2→pve3,pve4) filtrés', () => {
    const other = modelSnap();
    (other.categories.backup as Array<Record<string, unknown>>)[0] = { id: '101', nodes: 'pve3,pve4', schedule: '02:00' };
    // Sans ignore → écart changed sur backup[101].nodes.
    const raw = driftCompareClusters(modelSnap(), other, DRIFT_COMPARE_CATEGORIES, []);
    expect(raw).toHaveLength(1);
    expect(raw[0]).toMatchObject({ path: 'backup[101].nodes', before: 'pve1,pve2', after: 'pve3,pve4' });
    // ignore « pve\d+ » → filtré (identifiants propres à chaque cluster).
    expect(driftCompareClusters(modelSnap(), other, DRIFT_COMPARE_CATEGORIES, ['pve\\d+'])).toEqual([]);
  });

  it('D5 — regex invalide dans ignore → IGNORÉE (best-effort, jamais bloquant)', () => {
    const other = modelSnap();
    (other.categories.dc as Record<string, unknown>).keyboard = 'en';
    // Regex invalide : ignoré silencieusement (pas de throw) — le regex valide
    // suivant filtre toujours dc.keyboard.
    const diffs = driftCompareClusters(modelSnap(), other, DRIFT_COMPARE_CATEGORIES, ['[invalide(', 'dc\\.keyboard']);
    expect(diffs).toEqual([]);
    // Sans regex valide : l'écart dc survit (l'invalide ne l'a pas filtré).
    expect(driftCompareClusters(modelSnap(), other, DRIFT_COMPARE_CATEGORIES, ['[invalide('])).toHaveLength(1);
  });

  it('catégorie partial côté other → sautée (aucun faux écart sur données non lues)', () => {
    const other = modelSnap();
    (other.categories.dc as Record<string, unknown>).keyboard = 'en'; // changement réel…
    other.partial = { categories: ['dc'], vmids: [] }; // …mais dc NON LU → sauté
    expect(driftCompareClusters(modelSnap(), other)).toEqual([]);
  });

  it('catégorie présente dans le modèle, absente d\'other → écarts removed (politique manquante)', () => {
    const other: DriftSnapshot = { categories: { dc: { keyboard: 'fr', console: 'fr' } }, collectedAt: T };
    const diffs = driftCompareClusters(modelSnap(), other, DRIFT_COMPARE_CATEGORIES, []);
    // dc identique → rien ; backup + firewall absents d'other → removed ; vm jamais comparé.
    expect(diffs.every((d) => d.op === 'removed')).toBe(true);
    expect(diffs.some((d) => d.category === 'backup' && d.path === 'backup[101]')).toBe(true);
    expect(diffs.some((d) => d.category === 'firewall' && d.path === 'firewall.rules')).toBe(true);
    expect(diffs.some((d) => d.category === 'vm')).toBe(false);
  });

  it('liste blanche D4 = les 5 catégories « de politique » (vm/network/ha exclues)', () => {
    expect(DRIFT_COMPARE_CATEGORIES).toEqual(['dc', 'firewall', 'backup', 'acl', 'storage']);
    for (const excl of ['vm', 'network', 'ha'] as DriftCategory[]) {
      expect(DRIFT_COMPARE_CATEGORIES).not.toContain(excl);
    }
  });
});

// --- DRF-E1 (plan 52 — spec 11 §E-1) : attribution « Probablement » (D7)

describe('attributeDriftTask (DRF-E1/D7, plan 52)', () => {
  const T = 1_700_000_000_000; // instant d'observation de l'écart (epoch ms)
  const Tsec = Math.floor(T / 1000);
  const upid = (type: string, id: string, user = 'root@pam') => `UPID:pve1:0123ABCD:658A1B2C:${type}:${id}:${user}:`;

  const vmDiff = { path: 'vm.101.cores', category: 'vm' as DriftCategory, firstSeenAt: T, lastSeenAt: T };
  // Tache TERMINÉE instantanément (endtime = starttime = offset) — la fenêtre
  // teste exactement les bornes ±5 min sans décalage parasite.
  const qmconfig = (id: string, offsetSec: number, user = 'root@pam') => ({
    upid: upid('qmconfig', id, user),
    type: 'qmconfig',
    id,
    starttime: Tsec + offsetSec,
    endtime: Tsec + offsetSec,
  });

  it('vm : tâche qmconfig du vmid, dans la fenêtre → attribution (user parsé de l\'upid)', () => {
    const r = attributeDriftTask(vmDiff, [qmconfig('101', 30, 'admin@pve')]);
    expect(r).toEqual({ user: 'admin@pve', type: 'qmconfig', endtimeSec: Tsec + 30 });
  });

  it('vm : id de tâche ≠ vmid du chemin → null (qmconfig:102 ≠ vm.101)', () => {
    expect(attributeDriftTask(vmDiff, [qmconfig('102', 0)])).toBeNull();
  });

  it('fenêtre tolérante : ±5 min par défaut — hors fenêtre → null, à la bordure → oui', () => {
    // −4 min 59 s → dans la fenêtre.
    expect(attributeDriftTask(vmDiff, [qmconfig('101', -299)])).not.toBeNull();
    // −5 min 1 s → HORS fenêtre.
    expect(attributeDriftTask(vmDiff, [qmconfig('101', -301)])).toBeNull();
    // +5 min 1 s → HORS fenêtre ; +4 min → dans (lastSeen = firstSeen ici).
    expect(attributeDriftTask(vmDiff, [qmconfig('101', 301)])).toBeNull();
    expect(attributeDriftTask(vmDiff, [qmconfig('101', 240)])).not.toBeNull();
  });

  it('catégorie sans table de correspondance (firewall/backup/…) → null (honnête)', () => {
    const fw = { path: 'firewall.rules[x]', category: 'firewall' as DriftCategory, firstSeenAt: T, lastSeenAt: T };
    expect(attributeDriftTask(fw, [{ upid: upid('pvesh', ''), type: 'pvesh', id: '', starttime: Tsec, endtime: Tsec }])).toBeNull();
    expect(TASK_TYPES_BY_CATEGORY.firewall).toBeUndefined();
    expect(TASK_TYPES_BY_CATEGORY.vm).toContain('qmconfig');
    expect(TASK_TYPES_BY_CATEGORY.storage).toContain('pvesm_scan');
    expect(TASK_TYPES_BY_CATEGORY.dc).toContain('pvesh');
  });

  it('pas de firstSeenAt (état legacy) → null', () => {
    expect(attributeDriftTask({ path: 'vm.101.cores', category: 'vm', firstSeenAt: undefined }, [qmconfig('101', 0)])).toBeNull();
  });

  it('plusieurs candidats → le PLUS PROCHE de firstSeenAt gagne', () => {
    const tasks = [qmconfig('101', -200, 'ancien@pam'), qmconfig('101', 10, 'proche@pam'), qmconfig('101', 250, 'lointain@pam')];
    const r = attributeDriftTask(vmDiff, tasks);
    expect(r?.user).toBe('proche@pam');
  });

  it('tâche en cours (endtime null) → repli sur starttime', () => {
    const r = attributeDriftTask(vmDiff, [{ upid: upid('qmconfig', '101'), type: 'qmconfig', id: '101', starttime: Tsec + 5, endtime: null }]);
    expect(r).toEqual({ user: 'root@pam', type: 'qmconfig', endtimeSec: Tsec + 5 });
  });

  it('storage (pvesm_scan) et dc (pvesh) : attribution par TYPE seul (pas d\'id)', () => {
    const st = { path: 'storage[nfs1].content', category: 'storage' as DriftCategory, firstSeenAt: T, lastSeenAt: T };
    expect(
      attributeDriftTask(st, [{ upid: upid('pvesm_scan', ''), type: 'pvesm_scan', id: '', starttime: Tsec, endtime: Tsec + 3 }]),
    ).toMatchObject({ user: 'root@pam', type: 'pvesm_scan' });
    const dc = { path: 'dc.keyboard', category: 'dc' as DriftCategory, firstSeenAt: T, lastSeenAt: T };
    expect(attributeDriftTask(dc, [{ upid: upid('pvesh', '', 'ops@pve'), type: 'pvesh', id: '', starttime: Tsec, endtime: Tsec }])).toMatchObject({
      user: 'ops@pve',
      type: 'pvesh',
    });
  });

  it('driftUpidUser : UPID standard, sans : terminal, malformé', () => {
    expect(driftUpidUser('UPID:pve1:0123:658A:qmconfig:101:root@pam:')).toBe('root@pam');
    expect(driftUpidUser('UPID:pve1:0123:658A:qmconfig:101:root@pam')).toBe('root@pam');
    expect(driftUpidUser('')).toBe('');
    expect(driftUpidUser('garbage')).toBe('garbage');
  });
});

// --- DRF-E2 (plan 52 — spec 11 §E-2) : fenêtres de maintenance « planifié »

describe('markPlannedDiffs (DRF-E2/D10, plan 52)', () => {
  const NOW = 1_700_000_000_000;
  const H = 3_600_000;

  /** Fenêtre « cluster » (périmètre endpoint) active à NOW. */
  const win = (over: Partial<MaintenanceWindow> = {}): MaintenanceWindow => ({
    id: 'w1',
    scope: 'cluster',
    endpointId: 'e1',
    start: NOW - H,
    end: NOW + H,
    motif: 'changement approuvé',
    author: 'admin',
    effects: { alarms: 'muted', drift: 'planned', statusPage: 'banner' },
    ...over,
  });

  const diff = (over: Partial<DriftDiff> = {}): DriftDiff => ({
    path: 'dc.mailentry',
    op: 'changed',
    before: 'a',
    after: 'b',
    category: 'dc',
    firstSeenAt: NOW - 30 * 60_000, // dans la fenêtre ci-dessus
    lastSeenAt: NOW,
    ...over,
  });

  it('firstSeenAt dans une fenêtre active (cluster, même endpoint, effet planned) → planned=true', () => {
    const out = markPlannedDiffs([diff()], [win()], NOW, 'e1');
    expect(out[0]!.planned).toBe(true);
    expect(out[0]!.path).toBe('dc.mailentry'); // reste intact paraille
  });

  it('firstSeenAt AVANT début → non marqué ; bornes début INCLUS / fin EXCLUE', () => {
    // Avant début (l'écart est antérieur à la maintenance).
    expect(markPlannedDiffs([diff({ firstSeenAt: NOW - 2 * H })], [win()], NOW, 'e1')[0]!.planned).toBeFalsy();
    // Début INCLUS / fin EXCLUE (sémantique [start, end) — activeWindows).
    expect(markPlannedDiffs([diff({ firstSeenAt: NOW - H })], [win()], NOW, 'e1')[0]!.planned).toBe(true);
    expect(markPlannedDiffs([diff({ firstSeenAt: NOW + H })], [win()], NOW, 'e1')[0]!.planned).toBeFalsy();
  });

  it('effet STRICT : fenêtre sans drift:"planned" (écriture manuelle) → ne marque PAS', () => {
    const w = win();
    (w.effects as { drift?: string }).drift = 'unspecified';
    expect(markPlannedDiffs([diff()], [w], NOW, 'e1')[0]!.planned).toBeFalsy();
  });

  it('périmètre endpoint uniquement : scopes vm/rule/node/tag → ne marquent PAS', () => {
    for (const scope of ['vm', 'rule', 'node', 'tag'] as const) {
      const w = win({ scope, ...(scope === 'vm' ? { vmid: 101 } : scope === 'node' ? { node: 'pve1' } : {}) });
      expect(markPlannedDiffs([diff()], [w], NOW, 'e1')[0]!.planned, `scope ${scope}`).toBeFalsy();
    }
  });

  it('endpoint différent → non marqué ; fenêtre inactive (expirée/future) → non marqué', () => {
    expect(markPlannedDiffs([diff()], [win({ endpointId: 'e2' })], NOW, 'e1')[0]!.planned).toBeFalsy();
    // Expirée (end < now) et future (start > now).
    expect(markPlannedDiffs([diff()], [win({ start: NOW - 3 * H, end: NOW - 2 * H })], NOW, 'e1')[0]!.planned).toBeFalsy();
    expect(markPlannedDiffs([diff()], [win({ start: NOW + H, end: NOW + 2 * H })], NOW, 'e1')[0]!.planned).toBeFalsy();
  });

  it('fenêtre expirée → marque EXISTANTE retirée (l\'écart redevient compté)', () => {
    const marked: DriftDiff[] = [{ ...diff(), planned: true }];
    const out = markPlannedDiffs(marked, [], NOW, 'e1'); // plus aucune fenêtre
    expect(out[0]!.planned).toBe(false);
    // Idem fenêtre expirée.
    expect(markPlannedDiffs(marked, [win({ start: NOW - 3 * H, end: NOW - 2 * H })], NOW, 'e1')[0]!.planned).toBe(false);
  });

  it('diff legacy sans firstSeenAt → jamais marqué ; aucune mutation inutile (référence conservée)', () => {
    expect(markPlannedDiffs([diff({ firstSeenAt: undefined })], [win()], NOW, 'e1')[0]!.planned).toBeFalsy();
    const d = diff();
    const same = markPlannedDiffs([d], [], NOW, 'e1');
    expect(same[0]).toBe(d); // aucune marque à poser/retirer → même référence
  });
});
