import { describe, expect, it } from 'vitest';
import { driftDiffSnapshots, type DriftSnapshot } from '@prox4u/shared';
import type { DataSource } from '../../core/data-source.js';
import { AGENT_CONCURRENCY } from '../../core/prox4u-client.js';
import { collectDriftSnapshot, driftDiffWithNodeAttribution, type DriftGuest } from './collect.js';

/**
 * DRF-A (plan 29, lot 5a) — collecte de la dérive : D1 échec ≠ vide
 * (partial + reprise du snapshot précédent), D7 parallélisme borné, parsers
 * partagés storage/backup, sécrets jamais re-hachés à la reprise.
 */

const NOW = 1_700_000_000_000;
const HOUR = 3_600_000;

const GUESTS: DriftGuest[] = [
  { vmid: 101, node: 'pve1', type: 'qemu' },
  { vmid: 102, node: 'pve1', type: 'qemu' },
];

/** Réponses PVE « tout répond » (shapes réelles des endpoints vérifiés labo). */
function fullPaths(): Record<string, unknown> {
  return {
    '/storage': [{ storage: 'local', type: 'dir', content: 'iso,images', nodes: 'pve1' }],
    '/cluster/sdn/zones': [{ zone: 'prod', tier: 1 }],
    '/cluster/sdn/controllers': [{ controller: 'c1', type: 'vncregistry' }],
    '/cluster/options': { keyboard: 'fr' },
    '/cluster/firewall/rules': [{ pos: 0, action: 'ACCEPT', type: 'in' }],
    '/cluster/firewall/options': { enable: 1 },
    '/cluster/ha/resources': [{ sid: 'vm:101', state: 'started', max_relocate: 1 }],
    '/cluster/backup': [{ id: 'nightly', schedule: '02:00', storage: 'local' }],
    '/access/acl': [{ path: '/', ugid: 'a@pam', roleid: 'PVEAdmin', type: 'user' }],
    // 61 DRF-F1 (plan 61) — sources légères.
    '/cluster/sdn/vnets': [{ vnet: 'vbr1', zone: 'prod', type: 'vlan', tag: 10 }],
    '/cluster/sdn/vnets/vbr1/subnets': [{ subnet: '10.0.0.0/24', type: 'ip' }],
    '/pools': [{ poolid: 'labo', comment: 'par def' }],
    '/access/users': [{ userid: 'a@pam', enable: 1 }],
    '/access/groups': [{ groupid: 'admins' }],
    '/access/roles': [{ roleid: 'PVEAdmin', privileges: { '/': 'Sys.Audit' } }],
    '/cluster/replication': [{ id: 'job1', type: 'local', enabled: 1 }],
    '/cluster/notifications/targets': [{ name: 'mail-root', server: '/nodes/local' }],
    '/cluster/notifications/matchers': [{ name: 'm1', matches: '*' }],
    '/cluster/metrics/server': [{ digest: 1, type: 'inbox', verify_fingerprint: 'x' }],
    '/nodes/pve1/dns': [{ searchdomain: 'labo' }],
    '/nodes/pve1/time': [{ voms: 1, pool: 'pool.ntp.org' }],
    '/nodes/pve1/apt/repositories': [{ index: 0, Type: 'deb', URI: 'http://pve' }],
    // 61 DRF-F2 (plan 61) — firewalls (ordre = config, D4).
    '/nodes/pve1/firewall/rules': [{ pos: 0, action: 'ACCEPT' }],
    '/nodes/pve1/firewall/options': { enable: 1, policy_in: 'DROP' },
    '/nodes/pve1/qemu/101/firewall/rules': [{ pos: 0, action: 'ACCEPT' }],
    '/nodes/pve1/qemu/101/firewall/options': { enable: 1 },
    '/nodes/pve1/qemu/102/firewall/rules': [{ pos: 0, action: 'DROP' }],
    '/nodes/pve1/qemu/102/firewall/options': { enable: 0 },
  };
}

const FULL_VMS: Record<number, unknown> = { 101: { cores: 2 }, 102: { cores: 4 }, 103: { cores: 8 } };

/** Source factice : `paths`/`vmConfigs` absents ou `null` = ÉCHEC de lecture. */
function fakeSource(overrides: { paths?: Record<string, unknown>; vmConfigs?: Record<number, unknown> } = {}): DataSource {
  const paths = overrides.paths ?? {};
  const vmConfigs = overrides.vmConfigs ?? {};
  return {
    getPveJson: async (p: string) => (p in paths ? paths[p]! : null),
    getVmConfig: async (_n: string, vmid: number) => (vmid in vmConfigs ? vmConfigs[vmid]! : null),
  } as unknown as DataSource;
}

const fullSource = (): DataSource => fakeSource({ paths: fullPaths(), vmConfigs: FULL_VMS });

async function baseline(): Promise<DriftSnapshot> {
  const s = await collectDriftSnapshot({ source: fullSource(), guests: GUESTS }, NOW - HOUR);
  if (s == null) throw new Error('baseline inattendue null');
  return s;
}

describe('collectDriftSnapshot — snapshot complet', () => {
  it('tout répond → 17 catégories, partial ABSENT, shapes parsées (storage/backup)', async () => {
    const snap = await collectDriftSnapshot({ source: fullSource(), guests: GUESTS }, NOW);
    expect(snap).not.toBeNull();
    expect(snap!.partial).toBeUndefined();
    // 61 DRF-F1 (plan 61) : les 7 nouvelles sources sont collectées.
    expect(Object.keys(snap!.categories).sort()).toEqual([
      'acl',
      'backup',
      'dc',
      'firewall',
      'ha',
      'metrics-server',
      'network',
      'nodeconfig',
      'nodefirewall',
      'notify',
      'pool',
      'replication',
      'storage',
      'user',
      'vm',
      'vmfirewall',
      'vnet',
    ]);
    expect(snap!.categories.vnet).toMatchObject({ vnets: [{ vnet: 'vbr1' }], subnets: { vbr1: [{ subnet: '10.0.0.0/24' }] } });
    expect(snap!.categories.nodeconfig).toMatchObject({ pve1: { dns: [{ searchdomain: 'labo' }] } });
    // storage/backup passent par les parsers PARTAGÉS (shapes = getStorageDefs/getBackupJobs).
    expect(snap!.categories.storage).toEqual([
      expect.objectContaining({ storage: 'local', content: ['iso', 'images'], nodes: ['pve1'], type: 'dir' }),
    ]);
    expect(snap!.categories.backup).toEqual([expect.objectContaining({ id: 'nightly', schedule: '02:00', enabled: false })]);
  });

  it('D1 : `[]` réussi (backup vide) ≠ échec — vide réel conservé, écart détecté vs baseline', async () => {
    const base = await baseline();
    const next = await collectDriftSnapshot(
      { source: fakeSource({ paths: { ...fullPaths(), '/cluster/backup': [] }, vmConfigs: FULL_VMS }), guests: GUESTS },
      NOW,
      base,
    );
    expect(next!.partial).toBeUndefined(); // succès (vide), pas un échec
    expect(next!.categories.backup).toEqual([]);
    const diffs = driftDiffSnapshots(base, next!);
    expect(diffs).toHaveLength(1);
    expect(diffs[0]).toMatchObject({ path: 'backup[nightly]', op: 'removed' });
  });
});

describe('collectDriftSnapshot — D1 échec ≠ vide', () => {
  it('catégorie en échec + prev → REPRISE de prev + partial ; aucun écart produit', async () => {
    const base = await baseline();
    const next = await collectDriftSnapshot(
      { source: fakeSource({ paths: { ...fullPaths(), '/cluster/options': null }, vmConfigs: FULL_VMS }), guests: GUESTS },
      NOW,
      base,
    );
    expect(next!.partial).toEqual({ categories: ['dc'], vmids: [] });
    expect(next!.categories.dc).toEqual(base.categories.dc); // repris tel quel
    expect(driftDiffSnapshots(base, next!)).toEqual([]); // dc excusé → 0 écart
  });

  it('catégorie en échec SANS prev → omise + partial ; la baseline ne produit pas de « tout supprimé »', async () => {
    const base = await baseline();
    const next = await collectDriftSnapshot(
      { source: fakeSource({ paths: { ...fullPaths(), '/access/acl': null }, vmConfigs: FULL_VMS }), guests: GUESTS },
      NOW,
      null,
    );
    expect(next!.partial!.categories).toContain('acl');
    expect(next!.categories.acl).toBeUndefined();
    expect(driftDiffSnapshots(base, next!)).toEqual([]);
  });

  it('catégorie composite : un sous-lecture en échec → catégorie ENTIÈRE partial (reprise entière)', async () => {
    const base = await baseline();
    const next = await collectDriftSnapshot(
      { source: fakeSource({ paths: { ...fullPaths(), '/cluster/sdn/controllers': null }, vmConfigs: FULL_VMS }), guests: GUESTS },
      NOW,
      base,
    );
    expect(next!.partial!.categories).toContain('network');
    expect(next!.categories.network).toEqual(base.categories.network);
  });

  it('VM illisible → partial.vmids + reprise ; VM supprimée (hors guests) → absente = vraie détection', async () => {
    const guests3: DriftGuest[] = [...GUESTS, { vmid: 103, node: 'pve1', type: 'qemu' }];
    const base = await collectDriftSnapshot({ source: fullSource(), guests: guests3 }, NOW - HOUR);
    // Passage suivant : 101 illisible, 103 réellement supprimée (plus dans st.lastVms).
    const next = await collectDriftSnapshot(
      {
        source: fakeSource({ paths: fullPaths(), vmConfigs: { 101: null, 102: { cores: 4 } } }),
        guests: [GUESTS[0]!, GUESTS[1]!],
      },
      NOW,
      base,
    );
    expect(next!.partial).toEqual({ categories: [], vmids: [101] });
    const vmNext = next!.categories.vm as Record<string, unknown>;
    expect(vmNext['101']).toEqual((base!.categories.vm as Record<string, unknown>)['101']); // repris
    expect(vmNext['103']).toBeUndefined(); // supprimée : non demandée → absente
    const diffs = driftDiffWithNodeAttribution(base!, next!, [GUESTS[0]!, GUESTS[1]!]);
    expect(diffs.filter((d) => d.path.startsWith('vm.103'))).toHaveLength(1); // removed détecté
    // NB : l'attribution nœud ne couvre que les vmids des guests COURANTS — une
    // VM supprimée n'y figure plus → écart au niveau cluster (sans nœud).
    expect(diffs.filter((d) => d.path.startsWith('vm.103'))[0]).toMatchObject({ op: 'removed' });
    expect(diffs.some((d) => d.path.startsWith('vm.101'))).toBe(false); // excusée (partial)
    expect(diffs.some((d) => d.path.startsWith('vm.102'))).toBe(false); // inchangée
  });

  it('panne totale (rien ne répond) : sans prev → null (pas d’écrasement) ; avec prev → reprise + partial complet', async () => {
    const down = fakeSource();
    expect(await collectDriftSnapshot({ source: down, guests: GUESTS }, NOW, null)).toBeNull();
    const base = await baseline();
    const carried = await collectDriftSnapshot({ source: down, guests: GUESTS }, NOW, base);
    expect(carried).not.toBeNull();
    expect(carried!.partial!.categories).toHaveLength(16); // toutes sauf vm (géré par vmid)
    expect(carried!.partial!.vmids).toEqual([101, 102]);
    expect(driftDiffSnapshots(base, carried!)).toEqual([]); // 0 écart sur panne passagère
  });

  it('Sécrets : valeurs fraîches hachées ; valeurs REPRISES jamais re-hachées (double hash interdit)', async () => {
    const secretPaths = { ...fullPaths(), '/cluster/options': { keyboard: 'fr', mailpassword: 's3cret' } };
    const base = await collectDriftSnapshot({ source: fakeSource({ paths: secretPaths, vmConfigs: FULL_VMS }), guests: GUESTS }, NOW - HOUR);
    const dcBase = base!.categories.dc as Record<string, unknown>;
    expect(dcBase.mailpassword).toMatch(/^sha256:[0-9a-f]{64}$/); // haché
    // Passage suivant : dc en échec → reprise SANS re-hachage.
    const next = await collectDriftSnapshot(
      { source: fakeSource({ paths: { ...fullPaths(), '/cluster/options': null }, vmConfigs: FULL_VMS }), guests: GUESTS },
      NOW,
      base,
    );
    const dcNext = next!.categories.dc as Record<string, unknown>;
    expect(dcNext.mailpassword).toBe(dcBase.mailpassword);
  });
});

describe('collectDriftSnapshot — D7 parallélisme borné', () => {
  it('tous les guests sont lus, concurrence bornée à AGENT_CONCURRENCY', async () => {
    const many: DriftGuest[] = Array.from({ length: AGENT_CONCURRENCY + 5 }, (_, i) => ({
      vmid: 200 + i,
      node: 'pve1',
      type: 'qemu' as const,
    }));
    const queried: number[] = [];
    let inflight = 0;
    let maxInflight = 0;
    const source = {
      getPveJson: async () => null,
      getVmConfig: async (_n: string, vmid: number) => {
        queried.push(vmid);
        inflight++;
        maxInflight = Math.max(maxInflight, inflight);
        await Promise.resolve();
        inflight--;
        return { cores: 1 };
      },
    } as unknown as DataSource;
    const snap = await collectDriftSnapshot({ source, guests: many }, NOW);
    expect(queried).toHaveLength(many.length); // aucun guest oublié
    expect(Object.keys(snap!.categories.vm as Record<string, unknown>)).toHaveLength(many.length);
    expect(maxInflight).toBeGreaterThan(1); // parallèle (pas de boucle séquentielle)
    expect(maxInflight).toBeLessThanOrEqual(AGENT_CONCURRENCY); // borné
  });
});
describe('61 DRF-F1 (plan 61) — nouvelles sources + toggle drift.json', () => {
  it('disabledCategories : catégories désactivées ni lues, ni partial, ni reprises', async () => {
    const base = await baseline();
    const next = await collectDriftSnapshot(
      { source: fakeSource({ paths: fullPaths(), vmConfigs: FULL_VMS }), guests: GUESTS, disabledCategories: ['user', 'vnet', 'nodeconfig'] },
      NOW,
      base,
    );
    expect(next!.partial).toBeUndefined();
    expect(next!.categories.user).toBeUndefined();
    expect(next!.categories.vnet).toBeUndefined();
    expect(next!.categories.nodeconfig).toBeUndefined();
    // les autres sont toujours collectées
    expect(next!.categories.pool).toBeDefined();
  });

  it('user : composite (users/groups/roles) — un sous-lecture en échec → partial', async () => {
    const next = await collectDriftSnapshot(
      { source: fakeSource({ paths: { ...fullPaths(), '/access/groups': null }, vmConfigs: FULL_VMS }), guests: GUESTS },
      NOW,
      null,
    );
    expect(next!.partial!.categories).toContain('user');
    expect(next!.categories.user).toBeUndefined();
  });

  it('nodeconfig : échec dns sur UN nœud → catégorie ENTIÈRE partial (reprise), pas de carte partielle', async () => {
    const paths: Record<string, unknown> = { ...fullPaths(), '/nodes/pve1/dns': null };
    const next = await collectDriftSnapshot({ source: fakeSource({ paths, vmConfigs: FULL_VMS }), guests: GUESTS }, NOW, null);
    expect(next!.categories.nodeconfig).toBeUndefined();
    expect(next!.partial!.categories).toContain('nodeconfig');
  });
});
