import { describe, expect, it } from 'vitest';
import {
  WHATIF_DEFAULT_CRITICALITY,
  SPOF_WEIGHTS,
  mergeWhatIfCriticality,
  migrateWhatIfVmsKeys,
  whatIfCriticality,
  whatIfElementId,
  parseWhatIfElementId,
  simulateWhatIf,
  rankWhatIfSpof,
  whatIfWhySteps,
  type WhatIfCriticalityConfig,
  type WhatIfInput,
  type WhatIfVm,
  type WhatIfBackupInput,
} from './whatif.js';
import type { BackupGuestState } from './backups.js';

const vm = (over: Partial<WhatIfVm> & { vmid: number }): WhatIfVm => ({
  name: `vm-${over.vmid}`,
  node: 'pve1',
  diskStorages: [],
  nets: [],
  ...over,
});

const baseInput = (over: Partial<WhatIfInput> = {}): WhatIfInput => ({
  scenario: 'storage_failure',
  element: { kind: 'storage', id: 'local-lvm' },
  vms: [],
  storages: [{ storage: 'local-lvm', type: 'lvmthin', shared: false }],
  haSids: [],
  replicatedVmids: [],
  criticality: WHATIF_DEFAULT_CRITICALITY,
  ...over,
});

describe('whatIfCriticality', () => {
  it('défaut ×1 sans tag ni surcharge', () => {
    expect(whatIfCriticality(101, undefined, WHATIF_DEFAULT_CRITICALITY)).toEqual({ factor: 1, source: 'default' });
    expect(whatIfCriticality(101, ['web'], WHATIF_DEFAULT_CRITICALITY)).toEqual({ factor: 1, source: 'default' });
  });

  it('tag critical ×3 / important ×2 (défauts intégrés)', () => {
    expect(whatIfCriticality(101, ['critical'], WHATIF_DEFAULT_CRITICALITY)).toEqual({ factor: 3, source: 'tag', tag: 'critical' });
    expect(whatIfCriticality(101, ['important'], WHATIF_DEFAULT_CRITICALITY)).toEqual({ factor: 2, source: 'tag', tag: 'important' });
  });

  it('plusieurs tags → poids le plus élevé', () => {
    const r = whatIfCriticality(101, ['web', 'important', 'critical'], WHATIF_DEFAULT_CRITICALITY);
    expect(r).toEqual({ factor: 3, source: 'tag', tag: 'critical' });
  });

  it('override JSON prioritaire sur les tags', () => {
    const cfg = mergeWhatIfCriticality({ vms: { '101': 5 } });
    expect(whatIfCriticality(101, ['critical'], cfg)).toEqual({ factor: 5, source: 'override' });
  });

  it('poids de tag réglables (override config)', () => {
    const cfg = mergeWhatIfCriticality({ tagWeights: { critical: 10 } });
    expect(whatIfCriticality(101, ['critical'], cfg).factor).toBe(10);
    // tag 'important' retiré de la config → défaut ×1 (fusion avec défauts : conservé)
    expect(whatIfCriticality(102, ['important'], cfg).factor).toBe(2);
  });

  it('merge conserve les défauts + complète les surcharges', () => {
    const cfg = mergeWhatIfCriticality({ vms: { '7': 4 } });
    expect(cfg.tagWeights).toEqual({ critical: 3, important: 2 });
    expect(cfg.vms).toEqual({ '7': 4 });
    expect(mergeWhatIfCriticality(null)).toEqual(WHATIF_DEFAULT_CRITICALITY);
  });
});

describe('simulateWhatIf — storage_failure', () => {
  it('VM sans HA ni réplication → down (assumed)', () => {
    const r = simulateWhatIf(baseInput({ vms: [vm({ vmid: 101, diskStorages: ['local-lvm'] })] }));
    expect(r.outcomes).toHaveLength(1);
    expect(r.outcomes[0]).toMatchObject({ vmid: 101, kind: 'down', reason: 'no-ha-down', assertion: 'assumed' });
    expect(r.spofScore).toBe(1); // W1 : down = 1,0
  });

  it('W5.3 (plan 29) : HA + panne du stockage partagé LUI-MÊME → down (ha-shared-down)', () => {
    const r = simulateWhatIf(
      baseInput({
        vms: [vm({ vmid: 105, diskStorages: ['local-lvm'] })],
        storages: [{ storage: 'local-lvm', type: 'rbd', shared: true }],
        haSids: ['vm:105'],
      }),
    );
    // La HA protège d'une panne de NŒUD, pas du stockage partagé lui-même :
    // les disques sont indisponibles pour tous les nœuds.
    expect(r.outcomes[0]).toMatchObject({ kind: 'down', reason: 'ha-shared-down', assertion: 'known' });
    expect(r.spofScore).toBe(1);
  });

  it('W5.2 (plan 29) : HA + stockage local en panne sans réplication → down (ha-no-storage)', () => {
    const r = simulateWhatIf(baseInput({ vms: [vm({ vmid: 105, diskStorages: ['local-lvm'] })], haSids: ['vm:105'] }));
    // La HA relancera la VM mais ses disques (sur le stockage local en panne) sont perdus.
    expect(r.outcomes[0]).toMatchObject({ kind: 'down', reason: 'ha-no-storage', assertion: 'known' });
    expect(r.spofScore).toBe(1);
  });

  it('W5.3 (cas valide) : élément LOCAL en panne + disques sur partagé → moved (ha-shared-moved)', () => {
    const r = simulateWhatIf(
      baseInput({
        element: { kind: 'storage', id: 'local-lvm', node: 'pve1' },
        vms: [vm({ vmid: 105, node: 'pve1', diskStorages: ['local-lvm', 'nfs-share'] })],
        storages: [
          { storage: 'local-lvm', type: 'zfs', shared: false },
          { storage: 'nfs-share', type: 'nfs', shared: true },
        ],
        haSids: ['vm:105'],
      }),
    );
    expect(r.outcomes[0]).toMatchObject({ kind: 'moved', reason: 'ha-shared-moved', assertion: 'known' });
  });

  it('W5.4 (plan 29) : groupe HA restreint au nœud en panne → down (ha-no-failover)', () => {
    const r = simulateWhatIf(
      baseInput({
        element: { kind: 'storage', id: 'local-lvm', node: 'pve1' },
        vms: [vm({ vmid: 105, node: 'pve1', diskStorages: ['local-lvm', 'nfs-share'] })],
        storages: [
          { storage: 'local-lvm', type: 'zfs', shared: false },
          { storage: 'nfs-share', type: 'nfs', shared: true },
        ],
        haRules: [{ sid: 'vm:105', state: 'started', group: 'g1', groupNodes: ['pve1'] }],
      }),
    );
    expect(r.outcomes[0]).toMatchObject({ kind: 'down', reason: 'ha-no-failover', assertion: 'known' });
  });

  it('W5.1 (plan 29) : HA disabled/ignored = PAS de HA → down (no-ha-down)', () => {
    for (const state of ['disabled', 'ignored']) {
      const r = simulateWhatIf(
        baseInput({
          vms: [vm({ vmid: 105, diskStorages: ['local-lvm'] })],
          haRules: [{ sid: 'vm:105', state }],
        }),
      );
      expect(r.outcomes[0]).toMatchObject({ kind: 'down', reason: 'no-ha-down', assertion: 'assumed' });
    }
  });

  it('réplication fraîche SANS règle HA → manual-recovery (W4 plan 63 lot 2)', () => {
    const r = simulateWhatIf(baseInput({ vms: [vm({ vmid: 200, diskStorages: ['local-lvm'] })], replicatedVmids: [200] }));
    expect(r.outcomes[0]).toMatchObject({ kind: 'manual-recovery', reason: 'replicated-no-ha', assertion: 'calculated' });
  });

  it('réplication prioritaire sur HA local', () => {
    const r = simulateWhatIf(baseInput({ vms: [vm({ vmid: 105, diskStorages: ['local-lvm'] })], haSids: ['vm:105'], replicatedVmids: [105] }));
    expect(r.outcomes[0].kind).toBe('moved');
    expect(r.outcomes[0].reason).toBe('ha-replicated');
  });

  it('sid LXC (ct:<id>) reconnu', () => {
    const r = simulateWhatIf(baseInput({ vms: [vm({ vmid: 300, diskStorages: ['local-lvm'] })], haSids: ['ct:300'] }));
    // W5.2 : HA + stockage local → down (ha-no-storage), plus de « restarted ».
    expect(r.outcomes[0].kind).toBe('down');
    expect(r.outcomes[0].reason).toBe('ha-no-storage');
  });

  it('VM sans disque sur le datastore → non affectée', () => {
    const r = simulateWhatIf(baseInput({ vms: [vm({ vmid: 101, diskStorages: ['vm-store'] })] }));
    expect(r.outcomes).toHaveLength(0);
    expect(r.spofScore).toBe(0);
    expect(r.affectedCount).toBe(0);
  });

  it('pbs_failure utilise la même logique de disques', () => {
    const r = simulateWhatIf(
      baseInput({
        scenario: 'pbs_failure',
        element: { kind: 'pbs', id: 'pbs-store' },
        vms: [vm({ vmid: 101, diskStorages: ['pbs-store'] })],
        storages: [{ storage: 'pbs-store', type: 'pbs', shared: true }],
      }),
    );
    expect(r.outcomes[0]).toMatchObject({ kind: 'down', assertion: 'assumed' });
  });

  it('score SPOF pondéré par la criticité', () => {
    const r = simulateWhatIf(
      baseInput({
        vms: [vm({ vmid: 101, tags: ['critical'], diskStorages: ['local-lvm'] }), vm({ vmid: 102, diskStorages: ['local-lvm'] })],
        criticality: mergeWhatIfCriticality({ vms: { '102': 2 } }),
      }),
    );
    // W1 : down = 1,0 — 101 : down ×3 (tag critical) = 3 ; 102 : down ×2 (override) = 2 → 5
    expect(r.spofScore).toBe(5);
  });
});

describe('simulateWhatIf — network_failure', () => {
  const netInput = (over: Partial<WhatIfInput> = {}): WhatIfInput =>
    baseInput({ scenario: 'network_failure', element: { kind: 'bridge', id: 'vmbr0' }, storages: [], ...over });

  it('carte unique sur le bridge → down (assumed)', () => {
    const r = simulateWhatIf(netInput({ vms: [vm({ vmid: 101, nets: [{ bridge: 'vmbr0', tag: null }] })] }));
    expect(r.outcomes[0]).toMatchObject({ kind: 'down', reason: 'net-down', assertion: 'assumed' });
  });

  it('2ᵉ carte sur un autre bridge → degraded (calculated)', () => {
    const r = simulateWhatIf(
      netInput({
        vms: [vm({ vmid: 101, nets: [{ bridge: 'vmbr0', tag: null }, { bridge: 'vmbr1', tag: null }] })],
      }),
    );
    expect(r.outcomes[0]).toMatchObject({ kind: 'degraded', reason: 'net-degraded', assertion: 'calculated' });
  });

  it('filtre VLAN tagué', () => {
    const r = simulateWhatIf(
      netInput({
        vlanTag: 10,
        vms: [
          vm({ vmid: 101, nets: [{ bridge: 'vmbr0', tag: 10 }] }),
          vm({ vmid: 102, nets: [{ bridge: 'vmbr0', tag: 20 }] }),
        ],
      }),
    );
    expect(r.outcomes.map((o) => o.vmid)).toEqual([101]);
  });

  it('W7 (plan 29) : VLAN ciblé — 2ᵉ carte sur le MÊME bridge, autre VLAN → degraded (hors périmètre)', () => {
    const r = simulateWhatIf(
      netInput({
        vlanTag: 10,
        vms: [vm({ vmid: 101, nets: [{ bridge: 'vmbr0', tag: 10 }, { bridge: 'vmbr0', tag: 20 }] })],
      }),
    );
    // L'ancien test « bridge différent » comptait la carte VLAN 20 perdue à tort.
    expect(r.outcomes[0]).toMatchObject({ kind: 'degraded', reason: 'net-degraded', assertion: 'calculated' });
  });

  it('VM sur un autre bridge → non affectée', () => {
    const r = simulateWhatIf(netInput({ vms: [vm({ vmid: 101, nets: [{ bridge: 'vmbr1', tag: null }] })] }));
    expect(r.outcomes).toHaveLength(0);
  });

  it('W3 (plan 29) : bridge PAR NŒUD — seules les VMs du nœud de l\'élément', () => {
    const r = simulateWhatIf(
      netInput({
        element: { kind: 'bridge', id: 'vmbr0', node: 'pve1' },
        vms: [
          vm({ vmid: 101, node: 'pve1', nets: [{ bridge: 'vmbr0', tag: null }] }),
          vm({ vmid: 102, node: 'pve2', nets: [{ bridge: 'vmbr0', tag: null }] }),
        ],
      }),
    );
    expect(r.outcomes.map((o) => o.vmid)).toEqual([101]);
  });

  it('W6 (plan 29) : réseau + config illisible → unknown si le nœud correspond', () => {
    const r = simulateWhatIf(
      netInput({
        element: { kind: 'bridge', id: 'vmbr0', node: 'pve1' },
        vms: [
          vm({ vmid: 101, node: 'pve1', nets: [], mappingUnknown: true }),
          vm({ vmid: 102, node: 'pve2', nets: [], mappingUnknown: true }),
        ],
      }),
    );
    expect(r.outcomes.map((o) => o.vmid)).toEqual([101]);
    expect(r.outcomes[0]).toMatchObject({ kind: 'unknown', reason: 'config-unreadable' });
  });
});

describe('rankWhatIfSpof', () => {
  it('classe par score décroissant, éléments sans impact en fin', () => {
    const input: Omit<WhatIfInput, 'element'> = {
      scenario: 'storage_failure',
      vms: [
        vm({ vmid: 101, diskStorages: ['ds-a'], tags: ['critical'] }),
        vm({ vmid: 102, diskStorages: ['ds-a', 'ds-b'] }),
      ],
      storages: [
        { storage: 'ds-a', type: 'zfs' },
        { storage: 'ds-b', type: 'zfs' },
        { storage: 'ds-c', type: 'zfs' },
      ],
      haSids: [],
      replicatedVmids: [],
      criticality: WHATIF_DEFAULT_CRITICALITY,
    };
    const ranked = rankWhatIfSpof(input, [
      { kind: 'storage', id: 'ds-c' },
      { kind: 'storage', id: 'ds-a' },
      { kind: 'storage', id: 'ds-b' },
    ]);
    // W1 (down = 1,0) : ds-a : 101 down×3 (tag critical) = 3 + 102 down×1 = 4 ; ds-b : 102 down×1 = 1 ; ds-c : 0
    expect(ranked.map((r) => r.element.id)).toEqual(['ds-a', 'ds-b', 'ds-c']);
    expect(ranked[0].spofScore).toBe(4);
    expect(ranked[1].spofScore).toBe(1);
    expect(ranked[2].spofScore).toBe(0);
  });

  it('W1 (plan 29) : datastore 100 % protégé (moved ×0,05) classé SOUS un datastore sans protection (down ×1)', () => {
    // Ancienne échelle (moved=2) : 2 VMs protégées = 4 > 1 VM non protégée = 3
    // → le datastore PROTÉGÉ passait devant. Nouvelle échelle : 0,1 < 1.
    const input: Omit<WhatIfInput, 'element'> = {
      scenario: 'storage_failure',
      vms: [
        vm({ vmid: 101, diskStorages: ['ds-protege'] }),
        vm({ vmid: 102, diskStorages: ['ds-protege'] }),
        vm({ vmid: 103, diskStorages: ['ds-nu'] }),
      ],
      storages: [
        { storage: 'ds-protege', type: 'zfs', shared: false },
        { storage: 'ds-nu', type: 'zfs', shared: false },
      ],
      haSids: [],
      haRules: [
        { sid: 'vm:101', state: 'started' },
        { sid: 'vm:102', state: 'started' },
      ],
      replicatedVmids: [101, 102],
      criticality: WHATIF_DEFAULT_CRITICALITY,
    };
    const ranked = rankWhatIfSpof(input, [
      { kind: 'storage', id: 'ds-protege' },
      { kind: 'storage', id: 'ds-nu' },
    ]);
    expect(ranked.map((r) => r.element.id)).toEqual(['ds-nu', 'ds-protege']);
    expect(ranked[0].spofScore).toBe(1); // down ×1
    expect(ranked[1].spofScore).toBe(0.1); // 2 × moved ×0,05
  });

  it('W1 (plan 29) : poids d\'outcome RÉGLABLES (outcomeWeights, fusion partielle)', () => {
    const cfg = mergeWhatIfCriticality({ outcomeWeights: { down: 10 } });
    expect(cfg.outcomeWeights?.down).toBe(10);
    expect(cfg.outcomeWeights?.moved).toBe(0.05); // clé absente → défaut conservé
    const r = simulateWhatIf(baseInput({ vms: [vm({ vmid: 101, diskStorages: ['local-lvm'] })], criticality: cfg }));
    expect(r.spofScore).toBe(10);
  });

  it('W3 (plan 29) : élément local PAR NŒUD — seules les VMs du nœud sont touchées', () => {
    const r = simulateWhatIf(
      baseInput({
        element: { kind: 'storage', id: 'local-lvm', node: 'pve1' },
        vms: [
          vm({ vmid: 101, node: 'pve1', diskStorages: ['local-lvm'] }),
          vm({ vmid: 102, node: 'pve2', diskStorages: ['local-lvm'] }),
        ],
      }),
    );
    expect(r.outcomes.map((o) => o.vmid)).toEqual([101]);
  });

  it('W3 (plan 29) : stockage partagé limité aux nœuds qui le portent (PveStorage.nodes)', () => {
    const r = simulateWhatIf(
      baseInput({
        element: { kind: 'storage', id: 'nfs-share' },
        vms: [
          vm({ vmid: 101, node: 'pve1', diskStorages: ['nfs-share'] }),
          vm({ vmid: 102, node: 'pve2', diskStorages: ['nfs-share'] }),
        ],
        storages: [{ storage: 'nfs-share', type: 'nfs', shared: true, nodes: ['pve1'] }],
      }),
    );
    expect(r.outcomes.map((o) => o.vmid)).toEqual([101]);
  });

  it('W6 (plan 29) : config illisible + élément local du MÊME nœud → unknown (config-unreadable)', () => {
    const r = simulateWhatIf(
      baseInput({
        element: { kind: 'storage', id: 'local-lvm', node: 'pve1' },
        vms: [
          vm({ vmid: 101, node: 'pve1', diskStorages: [], mappingUnknown: true }),
          vm({ vmid: 102, node: 'pve2', diskStorages: [], mappingUnknown: true }),
        ],
      }),
    );
    expect(r.outcomes.map((o) => o.vmid)).toEqual([101]);
    expect(r.outcomes[0]).toMatchObject({ kind: 'unknown', reason: 'config-unreadable', assertion: 'assumed' });
  });

  it('W6 (plan 29) : config illisible + élément partagé → unknown pour TOUTES les VMs', () => {
    const r = simulateWhatIf(
      baseInput({
        element: { kind: 'storage', id: 'nfs-share' },
        vms: [
          vm({ vmid: 101, node: 'pve1', diskStorages: [], mappingUnknown: true }),
          vm({ vmid: 102, node: 'pve2', diskStorages: [], mappingUnknown: true }),
        ],
        storages: [{ storage: 'nfs-share', type: 'nfs', shared: true }],
      }),
    );
    expect(r.outcomes.map((o) => o.vmid).sort()).toEqual([101, 102]);
    expect(r.outcomes.every((o) => o.kind === 'unknown' && o.reason === 'config-unreadable')).toBe(true);
  });
});

describe('SPOF_WEIGHTS', () => {
  it('W1 (plan 29) : échelle gravité down=1 moved=0.05 degraded=0.4 restarted=0.3 unknown=0.8 (+ WIF-D protection-lost=0.6)', () => {
    expect(SPOF_WEIGHTS).toEqual({
      down: 1,
      moved: 0.05,
      degraded: 0.4,
      restarted: 0.3,
      unknown: 0.8,
      'protection-lost': 0.6, // WIF-D (plan 46) — add-only à l'échelle W1.
      'manual-recovery': 0.7, // W4 (plan 63 lot 2) — add-only.
    });
    // Les défauts intégrés de la config portent la MÊME échelle (source réglable).
    expect(WHATIF_DEFAULT_CRITICALITY.outcomeWeights).toEqual(SPOF_WEIGHTS);
  });
});

describe('whatIfElementId / parseWhatIfElementId (W3.3, plan 29)', () => {
  it('identifiant API : kind:id@node (local) / kind:id (global)', () => {
    expect(whatIfElementId({ kind: 'storage', id: 'local-zfs', node: 'pve1' })).toBe('storage:local-zfs@pve1');
    expect(whatIfElementId({ kind: 'storage', id: 'shared-nfs' })).toBe('storage:shared-nfs');
    expect(parseWhatIfElementId('bridge:vmbr0@pve2')).toEqual({ kind: 'bridge', id: 'vmbr0', node: 'pve2' });
    expect(parseWhatIfElementId('storage:shared-nfs')).toEqual({ kind: 'storage', id: 'shared-nfs' });
    // Formes inconnues / incomplètes → null (l'appelant replie sur le legacy).
    expect(parseWhatIfElementId('local-lvm')).toBeNull();
    expect(parseWhatIfElementId('storage:')).toBeNull();
    expect(parseWhatIfElementId('storage:x@')).toBeNull();
    expect(parseWhatIfElementId('nope:x')).toBeNull();
  });
});
describe('whatIfCriticality — W8.1 (plan 10) : endpoint / wildcard / legacy / pool', () => {
  const cfg = (over: Partial<WhatIfCriticalityConfig> = {}): WhatIfCriticalityConfig => ({
    tagWeights: { critical: 3, important: 2 },
    vms: {},
    ...over,
  });

  it('surcharge EXACTE endpoint/vmid > wildcard */vmid > legacy vmid', () => {
    const c = cfg({ vms: { 'e1/101': 10, '*/101': 5, '101': 4 } });
    expect(whatIfCriticality(101, undefined, c, { endpointId: 'e1' })).toEqual({ factor: 10, source: 'override' });
    // Autre cluster : pas de clé exacte e2/101 → wildcard.
    expect(whatIfCriticality(101, undefined, c, { endpointId: 'e2' })).toEqual({ factor: 5, source: 'override' });
    // Sans endpointId : wildcard d'abord, puis legacy.
    expect(whatIfCriticality(101, undefined, c)).toEqual({ factor: 5, source: 'override' });
  });

  it('legacy vmid nu = toutes clusters (ACCEPTÉ en lecture)', () => {
    const c = cfg({ vms: { '101': 4 } });
    expect(whatIfCriticality(101, undefined, c, { endpointId: 'e1' })).toEqual({ factor: 4, source: 'override' });
  });

  it('tags : la surcharge par cluster prime, puis les poids globaux', () => {
    const c = cfg({ tagWeights: { critical: 3 }, clusterTagWeights: { e1: { critical: 7 } } });
    expect(whatIfCriticality(101, ['critical'], c, { endpointId: 'e1' })).toEqual({ factor: 7, source: 'tag', tag: 'critical' });
    expect(whatIfCriticality(101, ['critical'], c, { endpointId: 'e2' })).toEqual({ factor: 3, source: 'tag', tag: 'critical' });
  });

  it('pool APRÈS les tags ; pool absent/vide → défaut', () => {
    const c = cfg({ poolWeights: { prod: 5 } });
    expect(whatIfCriticality(101, undefined, c, { pool: 'prod' })).toEqual({ factor: 5, source: 'pool' });
    // Le tag gagne sur le pool (ordre de résolution documenté).
    const c2 = cfg({ tagWeights: { critical: 3 }, poolWeights: { prod: 5 } });
    expect(whatIfCriticality(101, ['critical'], c2, { pool: 'prod' })).toEqual({ factor: 3, source: 'tag', tag: 'critical' });
    expect(whatIfCriticality(101, undefined, c, { pool: null })).toEqual({ factor: 1, source: 'default' });
    expect(whatIfCriticality(101, undefined, c)).toEqual({ factor: 1, source: 'default' });
  });

  it('moteur : surcharge endpoint + pool via WhatIfInput.endpointId', () => {
    const c = cfg({ vms: { 'e1/101': 2 }, poolWeights: { prod: 4 } });
    const r = simulateWhatIf(
      baseInput({
        vms: [vm({ vmid: 101, diskStorages: ['local-lvm'], pool: 'prod' })],
        criticality: c,
        endpointId: 'e1',
      }),
    );
    // Surcharge exacte e1/101 = 2 (gagne sur le pool ×4) → down ×1 ×2.
    expect(r.outcomes[0]?.criticality).toBe(2);
    expect(r.outcomes[0]?.criticalitySource).toBe('override');
    expect(r.spofScore).toBe(2);
  });
});

describe('migrateWhatIfVmsKeys (W8.1, plan 10)', () => {
  it('vmid nu → */vmid ; endpoint/vmid et */vmid inchangés', () => {
    expect(migrateWhatIfVmsKeys({ '101': 5, 'e1/102': 3, '*/103': 2 })).toEqual({ '*/101': 5, 'e1/102': 3, '*/103': 2 });
  });
  it('pur — entrée non mutée', () => {
    const src = { '101': 5 };
    migrateWhatIfVmsKeys(src);
    expect(src).toEqual({ '101': 5 });
  });
});

describe('mergeWhatIfCriticality — champs W8.1', () => {
  it('clusterTagWeights / poolWeights copiés (fusion partielle)', () => {
    const m = mergeWhatIfCriticality({ clusterTagWeights: { e1: { critical: 9 } }, poolWeights: { prod: 4 } });
    expect(m.clusterTagWeights).toEqual({ e1: { critical: 9 } });
    expect(m.poolWeights).toEqual({ prod: 4 });
    expect(m.tagWeights).toEqual(WHATIF_DEFAULT_CRITICALITY.tagWeights);
  });
  it('absents → undefined (aucun défaut intégré)', () => {
    const m = mergeWhatIfCriticality({});
    expect(m.clusterTagWeights).toBeUndefined();
    expect(m.poolWeights).toBeUndefined();
  });
});

describe('whatIfWhySteps (W9.4, plan 10)', () => {
  it('chaque raison du moteur → étapes ordonnées (clés i18n whatif.why.*)', () => {
    expect(whatIfWhySteps('ha-replicated')).toEqual(['whatif.why.disks-on-element', 'whatif.why.replication-fresh']);
    expect(whatIfWhySteps('no-ha-down')).toEqual([
      'whatif.why.disks-on-element',
      'whatif.why.replication-fresh',
      'whatif.why.ha-disabled',
    ]);
    expect(whatIfWhySteps('ha-shared-down')).toHaveLength(4);
    expect(whatIfWhySteps('net-degraded')).toEqual(['whatif.why.nics-on-element', 'whatif.why.other-nic-survives']);
    expect(whatIfWhySteps('net-down')).toEqual(['whatif.why.nics-on-element', 'whatif.why.no-other-nic']);
  });
  it('raison inconnue → [] (défensif)', () => {
    expect(whatIfWhySteps('inconnu' as never)).toEqual([]);
  });
});

describe('simulateWhatIf — node_failure (WIF-E1, plan 45)', () => {
  const SHARED = [{ storage: 'local-lvm', type: 'lvmthin', shared: false }, { storage: 'nfs-data', type: 'nfs', shared: true }];
  const nodeInput = (over: Partial<WhatIfInput> = {}): WhatIfInput =>
    baseInput({ scenario: 'node_failure', element: { kind: 'node', id: 'pve1' }, storages: SHARED, ...over });

  it('réplication fraîche → moved (ha-replicated)', () => {
    const r = simulateWhatIf(nodeInput({ vms: [vm({ vmid: 101, diskStorages: ['local-lvm'] })], haRules: [{ sid: 'vm:101', state: 'started' }], replicatedVmids: [101] }));
    expect(r.outcomes).toHaveLength(1);
    expect(r.outcomes[0]).toMatchObject({ vmid: 101, kind: 'moved', reason: 'ha-replicated' });
  });

  it('HA + disques partagés → moved (ha-shared-moved)', () => {
    const r = simulateWhatIf(nodeInput({ vms: [vm({ vmid: 101, diskStorages: ['nfs-data'] })], haSids: ['vm:101'] }));
    expect(r.outcomes[0]).toMatchObject({ vmid: 101, kind: 'moved', reason: 'ha-shared-moved', assertion: 'known' });
  });

  it('HA + disques locaux seuls → down (ha-no-storage — disques perdus)', () => {
    const r = simulateWhatIf(nodeInput({ vms: [vm({ vmid: 101, diskStorages: ['local-lvm'] })], haSids: ['vm:101'] }));
    expect(r.outcomes[0]).toMatchObject({ vmid: 101, kind: 'down', reason: 'ha-no-storage' });
  });

  it('groupe HA restreint au nœud en panne → down (ha-no-failover)', () => {
    const r = simulateWhatIf(
      nodeInput({
        vms: [vm({ vmid: 101, diskStorages: ['nfs-data'] })],
        haRules: [{ sid: 'vm:101', groupNodes: ['pve1'] }],
      }),
    );
    expect(r.outcomes[0]).toMatchObject({ vmid: 101, kind: 'down', reason: 'ha-no-failover' });
  });

  it('sans HA → down (no-ha-down) ; HA disabled → idem', () => {
    const noHa = simulateWhatIf(nodeInput({ vms: [vm({ vmid: 101, diskStorages: ['nfs-data'] })] }));
    expect(noHa.outcomes[0]).toMatchObject({ kind: 'down', reason: 'no-ha-down' });
    const disabled = simulateWhatIf(nodeInput({ vms: [vm({ vmid: 101, diskStorages: ['nfs-data'] })], haRules: [{ sid: 'vm:101', state: 'disabled' }] }));
    expect(disabled.outcomes[0]).toMatchObject({ kind: 'down', reason: 'no-ha-down' });
  });

  it('config illisible → unknown (config-unreadable)', () => {
    const r = simulateWhatIf(nodeInput({ vms: [vm({ vmid: 101, mappingUnknown: true })] }));
    expect(r.outcomes[0]).toMatchObject({ vmid: 101, kind: 'unknown', reason: 'config-unreadable' });
  });

  it("seules les VMs du nœud en panne sont touchées", () => {
    const r = simulateWhatIf(
      nodeInput({ vms: [vm({ vmid: 101, node: 'pve1', diskStorages: ['local-lvm'] }), vm({ vmid: 102, node: 'pve2', diskStorages: ['local-lvm'] })] }),
    );
    expect(r.outcomes).toHaveLength(1);
    expect(r.outcomes[0].vmid).toBe(101);
  });
});

describe('simulateWhatIf — physical_network (WIF-E3, plan 45)', () => {
  // Topologie physique minimale : 1 switch inféré (vmbr0/192.168.1.0/24), 1 nœud
  // avec bond LACP 2 esclaves ; vm101 mono-carte sur vmbr0, vm102 double carte
  // (vmbr0 + vmbr9 interne).
  const PHYS = {
    endpointId: 'e1',
    switches: [{ id: 'sw-core', name: 'Core', inferred: true, subnet: '192.168.1.0/24', bridgeName: 'vmbr0' }],
    nodes: [
      {
        node: 'pve1',
        online: true,
        ip: null,
        nics: [
          { name: 'eno1', ip: null, subnet: null, comment: null },
          { name: 'eno2', ip: null, subnet: null, comment: null },
        ],
        bonds: [{ name: 'bond0', slaves: ['eno1', 'eno2'] }],
        bridges: [{ name: 'vmbr0', ip: null, subnet: '192.168.1.0/24', gateway: null, ports: ['bond0'], comment: null }],
      },
    ],
    vms: [
      { vmid: 101, name: 'vm101', type: 'qemu', status: 'running', node: 'pve1', nets: [{ iface: 'net0', bridge: 'vmbr0', ip: null, mac: null, tag: null }], netInBps: null, netOutBps: null },
      { vmid: 102, name: 'vm102', type: 'qemu', status: 'running', node: 'pve1', nets: [{ iface: 'net0', bridge: 'vmbr0', ip: null, mac: null, tag: null }, { iface: 'net1', bridge: 'vmbr9', ip: null, mac: null, tag: null }], netInBps: null, netOutBps: null },
    ],
    vlans: [],
  } as never;

  const physInput = (over: Partial<WhatIfInput> = {}): WhatIfInput =>
    baseInput({
      scenario: 'physical_network',
      element: { kind: 'network', id: 'bond:pve1:bond0', failure: { kind: 'bond', node: 'pve1', bond: 'bond0' } },
      physical: PHYS,
      // join criticité : vm101 taguée critical.
      vms: [vm({ vmid: 101, tags: ['critical'] })],
      ...over,
    });

  it('bond coupé (port unique du pont) : vm101 down, vm102 dégradée (autre carte)', () => {
    const r = simulateWhatIf(physInput());
    const d101 = r.outcomes.find((o) => o.vmid === 101);
    const d102 = r.outcomes.find((o) => o.vmid === 102);
    expect(d101).toMatchObject({ kind: 'down', reason: 'net-down', assertion: 'calculated', criticality: 3 });
    expect(d102).toMatchObject({ kind: 'degraded', reason: 'net-degraded' });
  });

  it('esclave de bond perdu (LACP tient) : pont DÉGRADÉ → vm101 dégradée, pas down', () => {
    const r = simulateWhatIf(
      physInput({ element: { kind: 'network', id: 'nic:pve1:eno1', failure: { kind: 'nic', node: 'pve1', nic: 'eno1' } } }),
    );
    expect(r.outcomes.find((o) => o.vmid === 101)).toMatchObject({ kind: 'degraded', reason: 'net-degraded' });
    expect(r.outcomes.find((o) => o.vmid === 102)).toMatchObject({ kind: 'degraded', reason: 'net-degraded' });
  });

  it('switch inféré tombé : vm101 down (pont porteur), vm102 dégradée', () => {
    const r = simulateWhatIf(
      physInput({ element: { kind: 'network', id: 'sw:sw-core', failure: { kind: 'switch', id: 'sw-core' } } }),
    );
    expect(r.outcomes.find((o) => o.vmid === 101)).toMatchObject({ kind: 'down', reason: 'net-down' });
    expect(r.outcomes.find((o) => o.vmid === 102)).toMatchObject({ kind: 'degraded', reason: 'net-degraded' });
  });

  it('pont interne (vmbr9, sans switch) : seule vm102 dégradée', () => {
    const r = simulateWhatIf(
      physInput({ element: { kind: 'network', id: 'br:pve1:vmbr9', failure: { kind: 'bridge', node: 'pve1', bridge: 'vmbr9' } } }),
    );
    expect(r.outcomes).toHaveLength(1);
    expect(r.outcomes[0]).toMatchObject({ vmid: 102, kind: 'degraded', reason: 'net-degraded' });
  });

  it('topologie physique absente ou défaillance non résolue → outcomes vides', () => {
    expect(simulateWhatIf(physInput({ physical: null })).outcomes).toHaveLength(0);
    expect(simulateWhatIf(physInput({ element: { kind: 'network', id: 'sw:x' } })).outcomes).toHaveLength(0);
  });
});

// --- WIF-D (plan 46) — panne PBS = perte de protection -------------------------

describe('simulateWhatIf — backup_failure (WIF-D, plan 46)', () => {
  // Horodatage RÉEL (le moteur compare à Date.now() — un NOW figé dans le futur
  // ferait clampé les âges à 0 via Math.max).
  const NOW_SEC = Math.floor(Date.now() / 1000);
  const H = 3600;

  function guest(over: Partial<BackupGuestState> & { vmid: number }): BackupGuestState {
    return {
      name: `vm${over.vmid}`,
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

  function backupInput(over: Partial<WhatIfBackupInput> = {}): WhatIfBackupInput {
    return {
      datastores: [{ server: 'srv1', store: 'ds1', guests: [{ vmid: 101, lastBackupAtSec: NOW_SEC - 5 * H }] }],
      states: [guest({ vmid: 101, lastBackupAtSec: NOW_SEC - 5 * H, lastBackupVolid: 'pve-pbs:backup/vm/101/last' })],
      replications: [],
      ...over,
    };
  }

  const backupCase = (over: Partial<WhatIfInput> = {}): WhatIfInput =>
    baseInput({ scenario: 'backup_failure', element: { kind: 'backup', id: 'ds1', server: 'srv1' }, ...over });

  it('aucune source → protection-lost, RPO ∞, RTO none, verdict noSource', () => {
    const r = simulateWhatIf(backupCase({ backup: backupInput() }));
    expect(r.outcomes).toHaveLength(1);
    expect(r.outcomes[0]).toMatchObject({
      vmid: 101,
      kind: 'protection-lost',
      reason: 'backup-lost-no-source',
      assertion: 'calculated',
    });
    expect(r.outcomes[0].backup).toEqual({ rpoAfterHours: null, rtoAfter: 'none' });
    expect(r.protection).toEqual({ affectedCount: 1, noSourceCount: 1, replicationCount: 0, olderCount: 0, maxRpoAfterHours: null });
  });

  it('réplication fraîche → reason replication, RPO = âge réplication ; HA → relocate/restart', () => {
    const r = simulateWhatIf(backupCase({ backup: backupInput({ replications: [{ vmid: 101, lastEndAgeHours: 2 }] }) }));
    expect(r.outcomes[0]).toMatchObject({ reason: 'backup-lost-replication' });
    expect(r.outcomes[0].backup).toEqual({ rpoAfterHours: 2, rtoAfter: 'restore' }); // sans HA → restore
    const ha = simulateWhatIf(
      backupCase({ backup: backupInput({ replications: [{ vmid: 101, lastEndAgeHours: 2 }] }), haRules: [{ sid: 'vm:101' }] }),
    );
    expect(ha.outcomes[0].backup).toEqual({ rpoAfterHours: 2, rtoAfter: 'relocate' });
    const haOnly = simulateWhatIf(backupCase({ backup: backupInput(), haRules: [{ sid: 'vm:101' }] }));
    expect(haOnly.outcomes[0].backup).toEqual({ rpoAfterHours: null, rtoAfter: 'restart' }); // HA seule → restart, RPO ∞
  });

  it('autre backup PLUS VIEUX sur un autre datastore → reason older, RPO = son âge', () => {
    const input = backupInput({
      datastores: [
        { server: 'srv1', store: 'ds1', guests: [{ vmid: 101, lastBackupAtSec: NOW_SEC - 5 * H }] },
        { server: 'srv1', store: 'ds2', guests: [{ vmid: 101, lastBackupAtSec: NOW_SEC - 20 * H }] },
      ],
    });
    const r = simulateWhatIf(backupCase({ backup: input }));
    expect(r.outcomes[0]).toMatchObject({ reason: 'backup-lost-older' });
    expect(r.outcomes[0].backup!.rpoAfterHours).toBeCloseTo(20, 1);
    expect(r.outcomes[0].backup!.rtoAfter).toBe('restore');
    expect(r.protection).toMatchObject({ olderCount: 1, noSourceCount: 0 });
    expect(r.protection!.maxRpoAfterHours).toBeCloseTo(20, 1);
  });

  it('dernier backup PVE ailleurs (nettement plus récent que D) → exclue (protection fraîche reste)', () => {
    const input = backupInput({ states: [guest({ vmid: 101, lastBackupAtSec: NOW_SEC - 1 * H, lastBackupVolid: 'local:backup/vm/101/last' })] });
    // âge sur D = 5 h ; dernier fichier = 1 h (plus frais → la protection la plus fraîche est ailleurs).
    const r = simulateWhatIf(backupCase({ backup: input }));
    expect(r.outcomes).toHaveLength(0);
    expect(r.protection?.affectedCount).toBe(0);
  });

  it('autre datastore PBS AUSSI FRAÎS (âge ≥ D) → exclue (pas de perte réelle)', () => {
    const input = backupInput({
      datastores: [
        { server: 'srv1', store: 'ds1', guests: [{ vmid: 101, lastBackupAtSec: NOW_SEC - 5 * H }] },
        { server: 'srv2', store: 'dsX', guests: [{ vmid: 101, lastBackupAtSec: NOW_SEC - 5 * H }] },
      ],
    });
    expect(simulateWhatIf(backupCase({ backup: input })).outcomes).toHaveLength(0);
  });

  it('VM hors de D / template → exclues', () => {
    const input = backupInput({
      states: [guest({ vmid: 102 }), guest({ vmid: 101, isTemplate: true, lastBackupAtSec: NOW_SEC - 5 * H })],
    });
    expect(simulateWhatIf(backupCase({ backup: input })).outcomes).toHaveLength(0);
  });

  it('input backup absent ou serveur non résolu → outcomes vides (dégradation propre)', () => {
    expect(simulateWhatIf(backupCase()).outcomes).toHaveLength(0);
    // Champ add-only absent (pas de clé) quand le scénario ne peut pas tourner.
    expect(simulateWhatIf(backupCase()).protection).toBeUndefined();
    const mismatch = simulateWhatIf(
      backupCase({ element: { kind: 'backup', id: 'ds1', server: 'other' }, backup: backupInput() }),
    );
    expect(mismatch.outcomes).toHaveLength(0);
  });

  it('verdict agrégé : maxRpoAfterHours = max des RPO finies ; comptages par raison', () => {
    const input = backupInput({
      datastores: [
        {
          server: 'srv1',
          store: 'ds1',
          guests: [
            { vmid: 101, lastBackupAtSec: NOW_SEC - 5 * H },
            { vmid: 102, lastBackupAtSec: NOW_SEC - 8 * H },
            { vmid: 103, lastBackupAtSec: NOW_SEC - 3 * H },
          ],
        },
        { server: 'srv1', store: 'ds2', guests: [{ vmid: 102, lastBackupAtSec: NOW_SEC - 30 * H }] },
      ],
      states: [
        guest({ vmid: 101, lastBackupAtSec: NOW_SEC - 5 * H }),
        guest({ vmid: 102, lastBackupAtSec: NOW_SEC - 8 * H }),
        guest({ vmid: 103, lastBackupAtSec: NOW_SEC - 3 * H }),
      ],
      replications: [{ vmid: 103, lastEndAgeHours: 1 }],
    });
    const r = simulateWhatIf(backupCase({ backup: input }));
    // 101 : sans source ; 102 : autre backup plus vieux (30 h) ; 103 : réplication (1 h).
    expect(r.outcomes).toHaveLength(3);
    expect(r.protection).toMatchObject({
      affectedCount: 3,
      noSourceCount: 1,
      replicationCount: 1,
      olderCount: 1,
    });
    expect(r.protection!.maxRpoAfterHours).toBeCloseTo(30, 1);
  });

  it('join criticité : tag critical ×3 ; score SPOF = poids 0,6 × criticité', () => {
    const r = simulateWhatIf(backupCase({ backup: backupInput(), vms: [vm({ vmid: 101, tags: ['critical'] })] }));
    expect(r.outcomes[0].criticality).toBe(3);
    expect(r.spofScore).toBeCloseTo(1.8, 2);
  });
});

describe('whatIfElementId / parseWhatIfElementId — backup (WIF-D, plan 46)', () => {
  it('round-trip backup:<serveur>/<datastore>', () => {
    const id = whatIfElementId({ kind: 'backup', id: 'Backup-FS-300go', server: 'ServeurBackup' });
    expect(id).toBe('backup:ServeurBackup/Backup-FS-300go');
    expect(parseWhatIfElementId(id)).toMatchObject({ kind: 'backup', id: 'ServeurBackup/Backup-FS-300go' });
  });
});

describe('W4 (plan 63 lot 2) — réplication sans HA = bascule manuelle', () => {
  const vmRep = { vmid: 101, node: 'n1', diskStorages: ['local-lvm'] } as never;

  it('node_failure : répliquée SANS règle HA → manual-recovery (jamais moved)', () => {
    const r = simulateWhatIf(
      baseInput({ scenario: 'node_failure', element: { kind: 'node', id: 'n1' }, vms: [vmRep], replicatedVmids: [101] }),
    );
    expect(r.outcomes).toHaveLength(1);
    expect(r.outcomes[0]).toMatchObject({ vmid: 101, kind: 'manual-recovery', reason: 'replicated-no-ha', assertion: 'calculated' });
    expect(r.spofScore).toBeCloseTo(0.7);
  });

  it('node_failure : répliquée AVEC règle HA active → moved (inchangé)', () => {
    const r = simulateWhatIf(
      baseInput({
        scenario: 'node_failure',
        element: { kind: 'node', id: 'n1' },
        vms: [vmRep],
        replicatedVmids: [101],
        haRules: [{ sid: 'vm:101', state: 'started' }],
      }),
    );
    expect(r.outcomes[0]).toMatchObject({ vmid: 101, kind: 'moved', reason: 'ha-replicated' });
  });

  it('storage_failure : répliquée SANS règle HA → manual-recovery', () => {
    const r = simulateWhatIf(baseInput({ vms: [vmRep], replicatedVmids: [101] }));
    expect(r.outcomes[0]).toMatchObject({ vmid: 101, kind: 'manual-recovery' });
  });
});
