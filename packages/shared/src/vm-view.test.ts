import { describe, expect, it } from 'vitest';
import type { VmSummary } from './types';
import {
  applyVmPreset,
  lastStopAtMs,
  buildVmTree,
  buildVmTreeByPool,
  buildVmTreeByTag,
  DEFAULT_VM_FILTER,
  filterVmRows,
  filterVmRowsWithEp,
  findVmMatches,
  groupVmRowsWithEp,
  isVmPresetId,
  parseVmSearch,
  poolTagBranchVms,
  psiWorstOf,
  sortVmRows,
  sortVmRowsByBackup,
  sortVmRowsWithEp,
  vmExportToCsv,
  vmExportToJson,
  vmTableDefaultColumns,
  vmTreeFingerprint,
  vmTreeMatches,
  VM_BACKUP_STALE_HOURS,
  VM_PRESET_VIEWS,
  VM_SNAPSHOT_STALE_DAYS,
  VM_TABLE_COLUMNS,
  VM_TABLE_COLUMN_IDS,
} from './vm-view';

function vm(partial: Partial<VmSummary> & Pick<VmSummary, 'vmid' | 'name'>): VmSummary {
  return {
    type: 'qemu',
    status: 'running',
    node: 'n1',
    cpuPct: 0,
    memBytes: 0,
    maxmemBytes: null,
    diskBytes: null,
    maxdiskBytes: null,
    cpuAllocCores: 0,
    os: null,
    uptimeSec: null,
    netInBps: null,
    netOutBps: null,
    diskReadBps: null,
    diskWriteBps: null,
    ipAddresses: [],
    agentActive: null,
    pressure: null,
    ...partial,
  };
}

describe('filterVmRows', () => {
  const vms = [
    vm({ vmid: 100, name: 'web-frontend', node: 'n1', status: 'running' }),
    vm({ vmid: 101, name: 'db-postgres', node: 'n2', status: 'stopped' }),
    vm({ vmid: 200, name: 'ct-mail', node: 'n1', status: 'running', type: 'lxc' }),
  ];

  it('recherche par nom (insensible à la casse)', () => {
    expect(filterVmRows(vms, 'WEB', DEFAULT_VM_FILTER).map((v) => v.vmid)).toEqual([100]);
  });

  it('recherche par vmid exact (pas de préfixe partiel)', () => {
    expect(filterVmRows(vms, '200', DEFAULT_VM_FILTER).map((v) => v.vmid)).toEqual([200]);
    // « 20 » ne correspond ni à un nom ni à un vmid exact → aucun résultat.
    expect(filterVmRows(vms, '20', DEFAULT_VM_FILTER)).toHaveLength(0);
  });

  it('filtre par nœud / statut / type', () => {
    expect(filterVmRows(vms, '', { ...DEFAULT_VM_FILTER, node: 'n2' }).map((v) => v.vmid)).toEqual([101]);
    expect(filterVmRows(vms, '', { ...DEFAULT_VM_FILTER, status: 'running' }).map((v) => v.vmid)).toEqual([100, 200]);
    expect(filterVmRows(vms, '', { ...DEFAULT_VM_FILTER, type: 'lxc' }).map((v) => v.vmid)).toEqual([200]);
  });

  it('combine recherche + filtres', () => {
    const rows = filterVmRows(vms, 'mail', { ...DEFAULT_VM_FILTER, node: 'n1', type: 'lxc' });
    expect(rows.map((v) => v.vmid)).toEqual([200]);
  });
});

// 19.1 (plan 19, V1+V2) — identité complète (endpoint + vmid) : les lignes du
// tableau portent leur endpoint ; filtre/tri sans jointure par vmid ; détection
// d'ambiguïté des liens legacy `?vm=<vmid>`.
describe('19.1 — filterVmRowsWithEp / sortVmRowsWithEp / findVmMatches', () => {
  // Deux clusters partageant le vmid 100 (cas réel du labo : ia-u24-01 @ep-a,
  // debian13 @ep-b) — l'ancienne jointure byVmid les écrasait en une seule ligne.
  const rows = [
    { endpointId: 'ep-a', vm: vm({ vmid: 100, name: 'ia-u24-01', node: 'n-a', status: 'running', cpuPct: 1 }) },
    { endpointId: 'ep-b', vm: vm({ vmid: 100, name: 'debian13', node: 'n-b', status: 'stopped', cpuPct: 0 }) },
    { endpointId: 'ep-b', vm: vm({ vmid: 101, name: 'ct-x', node: 'n-b', type: 'lxc' as const }) },
  ];

  it('deux clusters vmid 100 → DEUX lignes distinctes conservées (endpoint inclus)', () => {
    const out = filterVmRowsWithEp(rows, '', DEFAULT_VM_FILTER);
    expect(out).toHaveLength(3);
    expect(out.map((r) => `${r.endpointId}/${r.vm.vmid}`)).toEqual(['ep-a/100', 'ep-b/100', 'ep-b/101']);
  });

  it('filtre + tri portent les lignes (endpoint conservé, ordre par vmid)', () => {
    const out = sortVmRowsWithEp(filterVmRowsWithEp(rows, '100', DEFAULT_VM_FILTER), 'vmid', 'asc');
    expect(out.map((r) => `${r.endpointId}/${r.vm.name}`)).toEqual(['ep-a/ia-u24-01', 'ep-b/debian13']);
  });

  it('recherche par nom ne mélange pas les endpoints', () => {
    expect(filterVmRowsWithEp(rows, 'debian', DEFAULT_VM_FILTER).map((r) => r.endpointId)).toEqual(['ep-b']);
    expect(filterVmRowsWithEp(rows, 'ia-', DEFAULT_VM_FILTER).map((r) => r.endpointId)).toEqual(['ep-a']);
  });

  it('nulls last diskBytes conservé en variante endpoint-aware', () => {
    const mixed = [
      { endpointId: 'e1', vm: vm({ vmid: 1, name: 'a', diskBytes: 50 }) },
      { endpointId: 'e2', vm: vm({ vmid: 2, name: 'b', diskBytes: null }) },
    ];
    expect(sortVmRowsWithEp(mixed, 'diskBytes', 'desc').map((r) => r.vm.vmid)).toEqual([1, 2]);
    expect(sortVmRowsWithEp(mixed, 'diskBytes', 'asc').map((r) => r.vm.vmid)).toEqual([1, 2]);
  });

  it('findVmMatches : 1 correspondance (ouvert) vs 2 (ambigu → choix)', () => {
    expect(findVmMatches(rows, 101)).toHaveLength(1);
    expect(findVmMatches(rows, 100)).toHaveLength(2);
    expect(findVmMatches(rows, 999)).toHaveLength(0);
    expect(findVmMatches(rows, 100).map((r) => r.endpointId)).toEqual(['ep-a', 'ep-b']);
  });
});

describe('sortVmRows', () => {
  const vms = [
    vm({ vmid: 3, name: 'c', cpuPct: 50, memBytes: 3, diskBytes: null }),
    vm({ vmid: 1, name: 'a', cpuPct: 10, memBytes: 1, diskBytes: 100 }),
    vm({ vmid: 2, name: 'b', cpuPct: 90, memBytes: 2, diskBytes: 50 }),
  ];

  it('trie par nom asc/desc', () => {
    expect(sortVmRows(vms, 'name', 'asc').map((v) => v.vmid)).toEqual([1, 2, 3]);
    expect(sortVmRows(vms, 'name', 'desc').map((v) => v.vmid)).toEqual([3, 2, 1]);
  });

  it('trie par mémo desc', () => {
    expect(sortVmRows(vms, 'memBytes', 'desc').map((v) => v.vmid)).toEqual([3, 2, 1]);
  });

  it('diskBytes : null toujours en fin de liste', () => {
    expect(sortVmRows(vms, 'diskBytes', 'asc').map((v) => v.vmid)).toEqual([2, 1, 3]);
    expect(sortVmRows(vms, 'diskBytes', 'desc').map((v) => v.vmid)).toEqual([1, 2, 3]);
  });

  it('agentActive : inactif (critique) d’abord en asc, nulls last dans les deux sens', () => {
    const rows = [
      vm({ vmid: 1, name: 'ok', agentActive: true }),
      vm({ vmid: 2, name: 'down', agentActive: false }),
      vm({ vmid: 3, name: 'na', agentActive: null }),
    ];
    // asc : down (2) avant ok (1), null (3) en fin
    expect(sortVmRows(rows, 'agentActive', 'asc').map((v) => v.vmid)).toEqual([2, 1, 3]);
    // desc : ok (1) avant down (2), null (3) toujours en fin
    expect(sortVmRows(rows, 'agentActive', 'desc').map((v) => v.vmid)).toEqual([1, 2, 3]);
  });

  it('statut : running avant stopped (ordre vivant)', () => {
    const rows = [
      vm({ vmid: 1, name: 'x', status: 'stopped' }),
      vm({ vmid: 2, name: 'y', status: 'running' }),
    ];
    expect(sortVmRows(rows, 'status', 'asc').map((v) => v.vmid)).toEqual([2, 1]);
  });

  it('ne mute pas le tableau d’entrée', () => {
    const before = vms.map((v) => v.vmid);
    sortVmRows(vms, 'name', 'desc');
    expect(vms.map((v) => v.vmid)).toEqual(before);
  });
});

describe('buildVmTree', () => {
  it('construit Datacenter → endpoints → nœuds avec compteurs', () => {
    const tree = buildVmTree(
      'Datacenter',
      [
        { id: 'ep1', name: 'Cluster A' },
        { id: 'ep2', name: 'Cluster B' },
      ],
      {
        ep1: [
          vm({ vmid: 1, name: 'a', node: 'n2' }),
          vm({ vmid: 2, name: 'b', node: 'n1' }),
          vm({ vmid: 3, name: 'c', node: 'n1', status: 'stopped' }),
        ],
        ep2: [],
      },
    );
    expect(tree.kind).toBe('datacenter');
    expect(tree.vmCount).toBe(3);
    expect(tree.runningCount).toBe(2);
    expect(tree.children?.map((e) => e.id)).toEqual(['ep1', 'ep2']);
    const ep1 = tree.children![0];
    expect(ep1.vmCount).toBe(3);
    expect(ep1.runningCount).toBe(2);
    // nœuds triés par nom
    expect(ep1.children?.map((n) => [n.id, n.vmCount])).toEqual([
      ['ep1/n1', 2],
      ['ep1/n2', 1],
    ]);
    expect(ep1.children![0].runningCount).toBe(1);
  });

  it('endpoint absent de la map → 0 VMs, pas de crash', () => {
    const tree = buildVmTree('DC', [{ id: 'epX', name: 'X' }], {});
    expect(tree.vmCount).toBe(0);
    expect(tree.children![0].children).toEqual([]);
  });

  it('includeVms : feuilles VM sous chaque nœud (ids, tri par nom, vmid/type)', () => {
    const tree = buildVmTree(
      'Datacenter',
      [{ id: 'ep1', name: 'Cluster A' }],
      {
        ep1: [
          vm({ vmid: 2, name: 'b-web', node: 'n1', type: 'qemu' }),
          vm({ vmid: 10, name: 'a-db', node: 'n1', type: 'lxc', status: 'stopped' }),
          vm({ vmid: 3, name: 'c-mail', node: 'n2' }),
        ],
      },
      { includeVms: true },
    );
    const ep1 = tree.children![0];
    const n1 = ep1.children!.find((n) => n.id === 'ep1/n1')!;
    // tri par nom (pas par vmid) : a-db < b-web
    expect(n1.children?.map((c) => c.id)).toEqual(['ep1/n1/10', 'ep1/n1/2']);
    expect(n1.children![0]).toMatchObject({ kind: 'vm', label: 'a-db', vmid: 10, type: 'lxc', runningCount: 0 });
    expect(n1.children![1]).toMatchObject({ kind: 'vm', label: 'b-web', vmid: 2, type: 'qemu', runningCount: 1 });
    // compteurs du nœud inchangés par l'ajout des feuilles
    expect(n1.vmCount).toBe(2);
    expect(n1.runningCount).toBe(1);
    expect(ep1.children!.find((n) => n.id === 'ep1/n2')?.children?.map((c) => c.vmid)).toEqual([3]);
  });

  it('sans includeVms (défaut) : aucune feuille VM — comportement v1 conservé', () => {
    const tree = buildVmTree('DC', [{ id: 'ep1', name: 'A' }], {
      ep1: [vm({ vmid: 1, name: 'a', node: 'n1' })],
    });
    expect(tree.children![0].children![0].children).toBeUndefined();
    expect(tree.children![0].children![0].kind).toBe('node');
  });
});

// --- VMS-B (plan 32, vague 2) — recherche étendue, filtre cluster, regroupement, ----------------
// empreinte structurelle, arbres pool/tag, filtre d'arbre.

describe('VMS-B — parseVmSearch', () => {
  it('préfixes extraits (insensibles à la casse) + texte libre restant', () => {
    const p = parseVmSearch('WEB tag:prod NODE:pve2 ip:10.0. status:running extra');
    expect(p.text).toBe('web extra');
    expect(p.tag).toBe('prod');
    expect(p.node).toBe('pve2');
    expect(p.ip).toBe('10.0.');
    expect(p.status).toBe('running');
  });

  it('préfixe sans valeur ignoré, requête vide → texte vide', () => {
    expect(parseVmSearch('tag: web')).toEqual({ text: 'web' });
    expect(parseVmSearch('')).toEqual({ text: '' });
    expect(parseVmSearch('   ')).toEqual({ text: '' });
  });

  it('mot sans préfixe connu → texte libre (y compris contient des deux-points)', () => {
    const p = parseVmSearch('foo:bar');
    expect(p.text).toBe('foo:bar');
    expect(p.tag).toBeUndefined();
  });
});

describe('VMS-B — recherche étendue (matchVm)', () => {
  const vms = [
    vm({ vmid: 100, name: 'web-frontend', node: 'pve1', status: 'running', ipAddresses: ['10.0.0.5'], tags: ['prod', 'web'], pool: 'clients', hostname: 'www-01' }),
    vm({ vmid: 101, name: 'db-postgres', node: 'pve2', status: 'stopped', ipAddresses: ['10.0.0.9'], pool: 'infra' }),
    vm({ vmid: 200, name: 'ct-mail', node: 'pve1', status: 'running', type: 'lxc', tags: ['mail'] }),
  ];

  it('recherche par IP (texte libre + préfixe ip: en préfixe de subnet)', () => {
    expect(filterVmRows(vms, '10.0.0.5', DEFAULT_VM_FILTER).map((v) => v.vmid)).toEqual([100]);
    expect(filterVmRows(vms, 'ip:10.0.0', DEFAULT_VM_FILTER).map((v) => v.vmid)).toEqual([100, 101]);
  });

  it('recherche par tag (préfixe exact, texte libre en sous-chaîne)', () => {
    expect(filterVmRows(vms, 'tag:prod', DEFAULT_VM_FILTER).map((v) => v.vmid)).toEqual([100]);
    expect(filterVmRows(vms, 'tag:PROD', DEFAULT_VM_FILTER).map((v) => v.vmid)).toEqual([100]);
    expect(filterVmRows(vms, 'mail', DEFAULT_VM_FILTER).map((v) => v.vmid)).toEqual([200]);
  });

  it('recherche par hostname / pool / nœud / statut', () => {
    expect(filterVmRows(vms, 'www', DEFAULT_VM_FILTER).map((v) => v.vmid)).toEqual([100]);
    expect(filterVmRows(vms, 'clients', DEFAULT_VM_FILTER).map((v) => v.vmid)).toEqual([100]);
    expect(filterVmRows(vms, 'pve2', DEFAULT_VM_FILTER).map((v) => v.vmid)).toEqual([101]);
    expect(filterVmRows(vms, 'stopped', DEFAULT_VM_FILTER).map((v) => v.vmid)).toEqual([101]);
  });

  it('préfixes combinés (AND) + texte libre', () => {
    expect(filterVmRows(vms, 'tag:prod node:pve1', DEFAULT_VM_FILTER).map((v) => v.vmid)).toEqual([100]);
    expect(filterVmRows(vms, 'node:pve1 status:stopped', DEFAULT_VM_FILTER)).toHaveLength(0);
    expect(filterVmRows(vms, 'db ip:10.0.0.9', DEFAULT_VM_FILTER).map((v) => v.vmid)).toEqual([101]);
  });

  it('vmid : correspondance EXACTE conservée (V1 — pas de préfixe partiel)', () => {
    expect(filterVmRows(vms, '200', DEFAULT_VM_FILTER).map((v) => v.vmid)).toEqual([200]);
    expect(filterVmRows(vms, '20', DEFAULT_VM_FILTER)).toHaveLength(0);
  });

  it('filterVmRowsWithEp : filtre cluster (id endpoint) + ignorance hors WithEp', () => {
    const rows = [
      { vm: vms[0], endpointId: 'epA' },
      { vm: vms[1], endpointId: 'epB' },
      { vm: vms[2], endpointId: 'epA' },
    ];
    expect(filterVmRowsWithEp(rows, '', { ...DEFAULT_VM_FILTER, cluster: 'epA' }).map((r) => r.vm.vmid)).toEqual([100, 200]);
    expect(filterVmRowsWithEp(rows, '', { ...DEFAULT_VM_FILTER, cluster: 'all' }).map((r) => r.vm.vmid)).toEqual([100, 101, 200]);
    // cluster absent du filtre → tous les endpoints (rétro-compat).
    expect(filterVmRowsWithEp(rows, '', DEFAULT_VM_FILTER)).toHaveLength(3);
  });
});

describe('VMS-B — groupVmRowsWithEp', () => {
  const rows = [
    { vm: vm({ vmid: 1, name: 'a', node: 'n1', status: 'running' as const }), endpointId: 'epB' },
    { vm: vm({ vmid: 2, name: 'b', node: 'n1', status: 'stopped' as const }), endpointId: 'epA' },
    { vm: vm({ vmid: 3, name: 'c', node: 'n2', status: 'running' as const }), endpointId: 'epA' },
    { vm: vm({ vmid: 4, name: 'd', node: 'n1', status: 'running' as const }), endpointId: 'epA' },
  ];

  it('none → un seul groupe (clé vide), comptage running', () => {
    const groups = groupVmRowsWithEp(rows, 'none');
    expect(groups).toHaveLength(1);
    expect(groups[0].key).toBe('');
    expect(groups[0].rows).toHaveLength(4);
    expect(groups[0].runningCount).toBe(3);
  });

  it('cluster → groupes triés par clé, sous-totaux par groupe', () => {
    const groups = groupVmRowsWithEp(rows, 'cluster');
    expect(groups.map((g) => g.key)).toEqual(['epA', 'epB']);
    expect(groups[0].runningCount).toBe(2);
    expect(groups[1].runningCount).toBe(1);
  });

  it('node → clé composite endpoint/nœud (noms de nœuds non uniques entre clusters)', () => {
    const groups = groupVmRowsWithEp(rows, 'node');
    expect(groups.map((g) => g.key)).toEqual(['epA/n1', 'epA/n2', 'epB/n1']);
    expect(groups[0].rows.map((r) => r.vm.vmid)).toEqual([2, 4]);
  });
});

describe('VMS-B — vmTreeFingerprint', () => {
  const eps = [{ id: 'ep1', name: 'Cluster A' }];

  it('deux appels identiques → même empreinte', () => {
    const vms = { ep1: [vm({ vmid: 1, name: 'a', node: 'n1' })] };
    expect(vmTreeFingerprint(eps, vms)).toBe(vmTreeFingerprint(eps, vms));
  });

  it('changement NON structurel (cpu/mem/IP) → même empreinte (pushs WS 5 s)', () => {
    const before = { ep1: [vm({ vmid: 1, name: 'a', node: 'n1', cpuPct: 10, memBytes: 100, ipAddresses: ['10.0.0.1'] })] };
    const after = { ep1: [vm({ vmid: 1, name: 'a', node: 'n1', cpuPct: 87, memBytes: 999, ipAddresses: ['10.0.0.2'] })] };
    expect(vmTreeFingerprint(eps, before)).toBe(vmTreeFingerprint(eps, after));
  });

  it('changement structurel (nom / statut / nœud / vmid / pool / tags) → empreinte différente', () => {
    const base = vm({ vmid: 1, name: 'a', node: 'n1' });
    expect(vmTreeFingerprint(eps, { ep1: [base] })).not.toBe(vmTreeFingerprint(eps, { ep1: [{ ...base, name: 'b' }] }));
    expect(vmTreeFingerprint(eps, { ep1: [base] })).not.toBe(vmTreeFingerprint(eps, { ep1: [{ ...base, status: 'stopped' }] }));
    expect(vmTreeFingerprint(eps, { ep1: [base] })).not.toBe(vmTreeFingerprint(eps, { ep1: [{ ...base, node: 'n2' }] }));
    expect(vmTreeFingerprint(eps, { ep1: [base] })).not.toBe(vmTreeFingerprint(eps, { ep1: [{ ...base, vmid: 2 }] }));
    expect(vmTreeFingerprint(eps, { ep1: [base] })).not.toBe(vmTreeFingerprint(eps, { ep1: [{ ...base, pool: 'p1' }] }));
    expect(vmTreeFingerprint(eps, { ep1: [base] })).not.toBe(vmTreeFingerprint(eps, { ep1: [{ ...base, tags: ['x'] }] }));
  });

  it('renommage endpoint → empreinte différente ; ordre des VMs indifférent', () => {
    const a = vm({ vmid: 1, name: 'a', node: 'n1' });
    const b = vm({ vmid: 2, name: 'b', node: 'n1' });
    expect(vmTreeFingerprint(eps, { ep1: [a, b] })).toBe(vmTreeFingerprint(eps, { ep1: [b, a] }));
    expect(vmTreeFingerprint([{ id: 'ep1', name: 'Cluster B' }], { ep1: [a] })).not.toBe(vmTreeFingerprint(eps, { ep1: [a] }));
  });
});

describe('VMS-B — buildVmTreeByPool', () => {
  const eps = [
    { id: 'ep1', name: 'Cluster A' },
    { id: 'ep2', name: 'Cluster B' },
  ];
  const vmsByEndpoint = {
    ep1: [
      vm({ vmid: 1, name: 'a-web', node: 'n1', pool: 'prod' }),
      vm({ vmid: 2, name: 'b-db', node: 'n1', pool: 'prod', status: 'stopped' as const }),
      vm({ vmid: 3, name: 'c-mail', node: 'n2' }),
    ],
    ep2: [vm({ vmid: 10, name: 'd-tool', node: 'n9', pool: 'outils' })],
  };

  it('structure dc → cluster → pool → VM (feuille VM : id existant conservé)', () => {
    const tree = buildVmTreeByPool('Datacenter', eps, vmsByEndpoint, 'Sans pool');
    expect(tree.children!.map((c) => c.id)).toEqual(['ep1', 'ep2']);
    const ep1 = tree.children![0];
    // pools triés par nom, « Sans pool » en dernier.
    expect(ep1.children!.map((c) => c.id)).toEqual(['pool:ep1/prod', 'pool:ep1/']);
    expect(ep1.children![0].label).toBe('prod');
    expect(ep1.children![1].label).toBe('Sans pool');
    expect(ep1.children![0].children!.map((c) => c.id)).toEqual(['ep1/n1/1', 'ep1/n1/2']);
    expect(ep1.children![0].children![0]).toMatchObject({ kind: 'vm', label: 'a-web', vmid: 1, runningCount: 1 });
    expect(ep1.children![1].children!.map((c) => c.id)).toEqual(['ep1/n2/3']);
  });

  it('comptages : pool = VMs du pool, endpoint = total, racine = total (pas de double-comptage)', () => {
    const tree = buildVmTreeByPool('DC', eps, vmsByEndpoint, 'Sans pool');
    expect(tree.vmCount).toBe(4);
    expect(tree.runningCount).toBe(3);
    expect(tree.children![0].vmCount).toBe(3);
    expect(tree.children![0].children![0].vmCount).toBe(2);
    expect(tree.children![0].children![0].runningCount).toBe(1);
    expect(tree.children![0].children![1].vmCount).toBe(1);
  });
});

describe('VMS-B — buildVmTreeByTag', () => {
  const eps = [{ id: 'ep1', name: 'Cluster A' }];
  const vmsByEndpoint = {
    ep1: [
      vm({ vmid: 1, name: 'a-web', node: 'n1', tags: ['prod', 'web'] }),
      vm({ vmid: 2, name: 'b-db', node: 'n1', tags: ['prod'], status: 'stopped' as const }),
      vm({ vmid: 3, name: 'c-mail', node: 'n2' }),
    ],
  };

  it('dc → tag → VM ; multi-tags sous chaque tag ; « Sans tag » en dernier', () => {
    const tree = buildVmTreeByTag('Datacenter', eps, vmsByEndpoint, 'Sans tag');
    expect(tree.children!.map((c) => c.id)).toEqual(['tag:prod', 'tag:web', 'tag:']);
    expect(tree.children![0].children!.map((c) => c.id)).toEqual(['ep1/n1/1', 'ep1/n1/2']);
    expect(tree.children![1].children!.map((c) => c.id)).toEqual(['ep1/n1/1']);
    expect(tree.children![2].label).toBe('Sans tag');
    // même VM sous deux tags → même id de feuille (c est la même VM).
    expect(tree.children![0].children![0].id).toBe(tree.children![1].children![0].id);
  });

  it('racine = VMs UNIQUES (pas la somme des branches — multi-tags), tag insensible à la casse', () => {
    const tree = buildVmTreeByTag('DC', eps, vmsByEndpoint, 'Sans tag');
    expect(tree.vmCount).toBe(3);
    expect(tree.runningCount).toBe(2);
    const upper = buildVmTreeByTag('DC', eps, { ep1: [vm({ vmid: 5, name: 'x', node: 'n1', tags: ['PROD'] })] }, 'Sans tag');
    expect(upper.children!.map((c) => c.id)).toEqual(['tag:prod']);
  });
});

describe('VMS-B — poolTagBranchVms', () => {
  const vmsByEndpoint = {
    ep1: [
      vm({ vmid: 1, name: 'a', node: 'n1', pool: 'prod', tags: ['Web'] }),
      vm({ vmid: 2, name: 'b', node: 'n1', tags: ['web', 'mail'] }),
      vm({ vmid: 3, name: 'c', node: 'n2' }),
    ],
    ep2: [vm({ vmid: 4, name: 'd', node: 'n9', pool: 'prod' })],
  };

  it('pool:<ep>/<id> → VMs du pool (un endpoint) ; pool vide → VMs sans pool', () => {
    expect(poolTagBranchVms('pool:ep1/prod', vmsByEndpoint)!.map((r) => r.vm.vmid)).toEqual([1]);
    expect(poolTagBranchVms('pool:ep1/prod', vmsByEndpoint)![0].endpointId).toBe('ep1');
    expect(poolTagBranchVms('pool:ep1/', vmsByEndpoint)!.map((r) => r.vm.vmid)).toEqual([2, 3]);
  });

  it('tag:<tag> → VMs de TOUS les endpoints avec leur endpoint (insensible à la casse) ; tag vide → sans tag', () => {
    expect(poolTagBranchVms('tag:web', vmsByEndpoint)!.map((r) => r.vm.vmid)).toEqual([1, 2]);
    // vmid 3 (ep1) ET 4 (ep2) sont sans tag → tous deux « sans tag », endpoint porté.
    expect(poolTagBranchVms('tag:', vmsByEndpoint)!.map((r) => `${r.endpointId}/${r.vm.vmid}`)).toEqual(['ep1/3', 'ep2/4']);
  });

  it('tout autre id → null (logique existante de la page)', () => {
    expect(poolTagBranchVms('dc', vmsByEndpoint)).toBeNull();
    expect(poolTagBranchVms('ep1/n1', vmsByEndpoint)).toBeNull();
    expect(poolTagBranchVms('ep1/n1/1', vmsByEndpoint)).toBeNull();
    expect(poolTagBranchVms('pool:inconnu/x', vmsByEndpoint)).toEqual([]);
  });
});

describe('VMS-B — vmTreeMatches', () => {
  const tree = buildVmTree(
    'Datacenter',
    [{ id: 'ep1', name: 'Cluster Prod' }],
    {
      ep1: [
        vm({ vmid: 1, name: 'a-web', node: 'n1', status: 'running' }),
        vm({ vmid: 2, name: 'b-db', node: 'n1', status: 'stopped' }),
        vm({ vmid: 3, name: 'c-mail', node: 'n2' }),
      ],
    },
    { includeVms: true },
  );

  it('requête vide → tout conserver, RIEN déplier (état mémorisé de la page)', () => {
    const { keep, expand } = vmTreeMatches(tree, '  ');
    expect(keep.has('dc')).toBe(true);
    expect(keep.has('ep1/n1/2')).toBe(true);
    expect(expand.size).toBe(0);
  });

  it('nom de VM → chemin complet conservé et déplié, autres branches élaguées', () => {
    const { keep, expand } = vmTreeMatches(tree, 'db');
    expect(keep.has('dc') && keep.has('ep1') && keep.has('ep1/n1') && keep.has('ep1/n1/2')).toBe(true);
    expect(keep.has('ep1/n1/1')).toBe(false);
    expect(keep.has('ep1/n2')).toBe(false);
    expect(expand.has('dc') && expand.has('ep1') && expand.has('ep1/n1')).toBe(true);
  });

  it('libellé de branche → sous-arborescence entière conservée et dépliée', () => {
    const { keep, expand } = vmTreeMatches(tree, 'prod');
    expect(keep.has('ep1/n1/1') && keep.has('ep1/n1/2') && keep.has('ep1/n2/3')).toBe(true);
    expect(expand.has('ep1/n1') && expand.has('ep1/n2')).toBe(true);
  });

  it('vmid exact + statut (≥ 3 caractères) sur les feuilles', () => {
    expect(vmTreeMatches(tree, '2').keep.has('ep1/n1/2')).toBe(true);
    expect(vmTreeMatches(tree, '2').keep.has('ep1/n1/1')).toBe(false);
    expect(vmTreeMatches(tree, 'stop').keep.has('ep1/n1/2')).toBe(true);
    // statut avec moins de 3 caractères → aucune correspondance (bruit évité).
    expect(vmTreeMatches(tree, 'ru').keep.size).toBe(0);
  });
});

// --- VMS-D (plan 51) — tableau enrichi : tri, colonnes, presets, export ------------------------

describe('VMS-D1 — psiWorstOf', () => {
  it('null sans PSI', () => {
    expect(psiWorstOf(null)).toBeNull();
    expect(psiWorstOf(undefined)).toBeNull();
  });

  it('max des `some` — les `full` ne sont PAS mélangés', () => {
    expect(psiWorstOf({ cpuSome: 1.5, cpuFull: 99, memSome: 4.2, memFull: 0, ioSome: 0.3, ioFull: 77 })).toBe(4.2);
  });

  it('tous les `some` null → null', () => {
    expect(psiWorstOf({ cpuSome: null, cpuFull: null, memSome: null, memFull: null, ioSome: null, ioFull: null })).toBeNull();
  });
});

describe('VMS-D1 — nouvelles clés de tri (nulls / vides en dernier)', () => {
  const P = (cpuSome: number | null = null, memSome: number | null = null, ioSome: number | null = null) => ({
    cpuSome, cpuFull: null, memSome, memFull: null, ioSome, ioFull: null,
  });
  const rows = [
    { vm: vm({ name: 'a', vmid: 1, uptimeSec: null, pressure: P(), ipAddresses: [], pool: null, os: null, tags: [], cpuAllocCores: 2 }), endpointId: 'e' },
    { vm: vm({ name: 'b', vmid: 2, uptimeSec: 500, pressure: P(3), ipAddresses: ['10.0.0.2'], pool: 'p1', os: 'Linux', tags: ['x'], cpuAllocCores: 4 }), endpointId: 'e' },
    { vm: vm({ name: 'c', vmid: 3, uptimeSec: 100, pressure: P(9, 1), ipAddresses: ['10.0.0.1'], pool: 'p0', os: 'Windows', tags: ['a', 'b'], cpuAllocCores: 4 }), endpointId: 'e' },
  ];
  const ids = (r: { vm: VmSummary }) => r.vm.vmid;

  it('uptimeSec asc : 100, 500, null en dernier', () => {
    expect(sortVmRowsWithEp(rows, 'uptimeSec', 'asc').map(ids)).toEqual([3, 2, 1]);
  });

  it('uptimeSec desc : 500, 100 — le sens ne déplace PAS les nulls', () => {
    expect(sortVmRowsWithEp(rows, 'uptimeSec', 'desc').map(ids)).toEqual([2, 3, 1]);
  });

  it('psiWorst : asc = plus petite contention d’abord, null en dernier ; desc = pire d’abord', () => {
    expect(sortVmRowsWithEp(rows, 'psiWorst', 'asc').map(ids)).toEqual([2, 3, 1]); // 3 < 9
    expect(sortVmRowsWithEp(rows, 'psiWorst', 'desc').map(ids)).toEqual([3, 2, 1]);
  });

  it('ip : vide en dernier, ordre lexicographique sinon', () => {
    expect(sortVmRowsWithEp(rows, 'ip', 'asc').map(ids)).toEqual([3, 2, 1]);
  });

  it('pool / os / tags : vides en dernier', () => {
    expect(sortVmRowsWithEp(rows, 'pool', 'asc').map(ids)).toEqual([3, 2, 1]); // p0 < p1
    expect(sortVmRowsWithEp(rows, 'os', 'asc').map(ids)).toEqual([2, 3, 1]); // Linux < Windows
    expect(sortVmRowsWithEp(rows, 'tags', 'asc').map(ids)).toEqual([3, 2, 1]); // 'a,b' < 'x'
  });

  it('cpuAllocCores : numérique + égalité → vmid', () => {
    expect(sortVmRowsWithEp(rows, 'cpuAllocCores', 'asc').map(ids)).toEqual([1, 2, 3]);
  });
});

describe('VMS-D1 — sortVmRowsByBackup', () => {
  const rows = [
    { vm: vm({ name: 'a', vmid: 1 }), endpointId: 'e' },
    { vm: vm({ name: 'b', vmid: 2 }), endpointId: 'e' },
    { vm: vm({ name: 'c', vmid: 3 }), endpointId: 'e' },
  ];
  // vmid 1 = backup ancien (100) · vmid 2 = JAMAIS connu (null) · vmid 3 = absent (undefined).
  const at = (r: { vm: VmSummary }) => (r.vm.vmid === 1 ? 100 : r.vm.vmid === 2 ? null : undefined);

  it('asc : plus ancien d’abord, null/undefined en dernier (égalité → vmid)', () => {
    expect(sortVmRowsByBackup(rows, 'asc', at).map((r) => r.vm.vmid)).toEqual([1, 2, 3]);
  });

  it('desc : plus récent d’abord, null/undefined TOUJOURS en dernier', () => {
    const at2 = (r: { vm: VmSummary }) => (r.vm.vmid === 1 ? 100 : r.vm.vmid === 2 ? 300 : undefined);
    expect(sortVmRowsByBackup(rows, 'desc', at2).map((r) => r.vm.vmid)).toEqual([2, 1, 3]);
    expect(sortVmRowsByBackup(rows, 'asc', at2).map((r) => r.vm.vmid)).toEqual([1, 2, 3]);
  });
});

describe('VMS-D1 — catalogue de colonnes', () => {
  it('ids uniques, `name` fixe en tête, VM_TABLE_COLUMN_IDS aligné', () => {
    expect(new Set(VM_TABLE_COLUMNS.map((c) => c.id)).size).toBe(VM_TABLE_COLUMNS.length);
    expect(VM_TABLE_COLUMNS[0]?.id).toBe('name');
    expect(VM_TABLE_COLUMNS[0]?.fixed).toBe(true);
    expect(VM_TABLE_COLUMN_IDS).toEqual(VM_TABLE_COLUMNS.map((c) => c.id));
  });

  it('défaut : name en tête, cluster conditionnel, 9 nouvelles colonnes incluses', () => {
    const withC = vmTableDefaultColumns(true);
    expect(withC[0]).toBe('name');
    expect(withC).toContain('cluster');
    expect(withC).toHaveLength(VM_TABLE_COLUMN_IDS.length);
    for (const id of ['ip', 'tags', 'pool', 'os', 'cores', 'uptime', 'lastBackup', 'oldestSnapshot', 'psiWorst']) {
      expect(withC).toContain(id);
    }
    const without = vmTableDefaultColumns(false);
    expect(without).not.toContain('cluster');
    expect(without).toHaveLength(VM_TABLE_COLUMN_IDS.length - 1);
  });
});

describe('VMS-D2 — presets (vues prédéfinies)', () => {
  const NOW = 1_000_000;
  const rows = [
    { vm: vm({ name: 'a', vmid: 1, agentActive: false }), endpointId: 'e' },
    { vm: vm({ name: 'b', vmid: 2, agentActive: true }), endpointId: 'e' },
    { vm: vm({ name: 'c', vmid: 3, agentActive: null }), endpointId: 'e' },
    { vm: vm({ name: 'v4', vmid: 4, type: 'lxc', unprivileged: false }), endpointId: 'e' },
    { vm: vm({ name: 'v5', vmid: 5, type: 'lxc', unprivileged: true }), endpointId: 'e' },
    { vm: vm({ name: 'v6', vmid: 6, oldestSnapshotAgeDays: 12 }), endpointId: 'e' },
    { vm: vm({ name: 'v7', vmid: 7, oldestSnapshotAgeDays: 2 }), endpointId: 'e' },
  ];
  // vmid 1 : backup récent · vmid 2 : JAMAIS (null) · vmid 4 : > 48 h · vmid 5 : < 48 h
  // vmid 3/6/7 : ABSENTS de /api/backups (undefined → exclues des presets backup).
  const backups: Record<number, number | null | undefined> = {
    1: NOW - 100, 2: null, 4: NOW - 49 * 3600, 5: NOW - 47 * 3600,
  };
  const backupAt = (r: { vm: VmSummary }) => backups[r.vm.vmid];
  const ids = (list: { vm: VmSummary }[]) => list.map((r) => r.vm.vmid);

  it('agent-down : agentActive === false uniquement (null/true exclus)', () => {
    expect(ids(applyVmPreset(rows, 'agent-down', backupAt, NOW))).toEqual([1]);
  });

  it('no-backup : JAMAIS CONNU (null) uniquement — absent (undefined) EXCLU (pas de faux positif PBS down)', () => {
    expect(ids(applyVmPreset(rows, 'no-backup', backupAt, NOW))).toEqual([2]);
  });

  it('backup-old : > 48 h uniquement', () => {
    expect(ids(applyVmPreset(rows, 'backup-old', backupAt, NOW))).toEqual([4]);
  });

  it('old-snapshots : > 7 jours uniquement (seuil défaut audit)', () => {
    expect(ids(applyVmPreset(rows, 'old-snapshots', backupAt, NOW))).toEqual([6]);
  });

  it('privileged-lxc : LXC && unprivileged === false', () => {
    expect(ids(applyVmPreset(rows, 'privileged-lxc', backupAt, NOW))).toEqual([4]);
  });

  it('6 presets (5 + stopped-long 63), isVmPresetId strict, seuils figés', () => {
    expect(VM_PRESET_VIEWS).toHaveLength(6);
    expect(isVmPresetId('agent-down')).toBe(true);
    expect(isVmPresetId('nope')).toBe(false);
    expect(isVmPresetId(null)).toBe(false);
    expect(isVmPresetId(undefined)).toBe(false);
    expect(VM_SNAPSHOT_STALE_DAYS).toBe(7);
    expect(VM_BACKUP_STALE_HOURS).toBe(48);
  });
});

describe('VMS-D3 — export CSV / JSON', () => {
  it('CSV fr : BOM Excel + séparateur `;` + neutralisation formules + quoting + null → vide', () => {
    const csv = vmExportToCsv(['Nom', 'Valeur'], [['=SUM(A1)', 42], [null, 'a;b']]);
    expect(csv).toBe('\uFEFFNom;Valeur\n\'=SUM(A1);42\n;"a;b"\n');
  });

  it('CSV en : séparateur `,` (BOM conservé)', () => {
    expect(vmExportToCsv(['A', 'B'], [[1, 2]], 'en')).toBe('\uFEFFA,B\n1,2\n');
  });

  it('JSON : métadonnées (date, périmètre, filtres) + colonnes + lignes', () => {
    const json = vmExportToJson(
      { exportedAt: '2026-12-27T10:00:00.000Z', scope: 'dc', filters: { q: 'web', sort: 'cpuPct' } },
      ['name', 'vmid'],
      [{ name: 'a', vmid: 1 }],
    );
    const parsed = JSON.parse(json);
    expect(parsed.exportedAt).toBe('2026-12-27T10:00:00.000Z');
    expect(parsed.scope).toBe('dc');
    expect(parsed.filters).toEqual({ q: 'web', sort: 'cpuPct' });
    expect(parsed.columns).toEqual(['name', 'vmid']);
    expect(parsed.rows).toEqual([{ name: 'a', vmid: 1 }]);
  });
});

describe('63 lot 1c — preset « arrêtées depuis longtemps »', () => {
  const NOW_SEC = 1_800_000_000;
  const NOW_MS = NOW_SEC * 1000;
  const rows: Array<{ endpointId: string; vm: VmSummary }> = [
    { endpointId: 'ep', vm: vm({ vmid: 1, name: 'v1', status: 'stopped' }) },
    { endpointId: 'ep', vm: vm({ vmid: 2, name: 'v2', status: 'stopped' }) },
    { endpointId: 'ep', vm: vm({ vmid: 3, name: 'v3', status: 'running' }) },
  ];
  const backupAt = () => undefined;

  it('lastStopAtMs : dernier arrêt (qmstop/pctstop/qmshutdown) ; autres kinds/types ignorés', () => {
    const events = [
      { t: NOW_MS - 100_000, kind: 'task', taskType: 'qmstart' },
      { t: NOW_MS - 500_000, kind: 'task', taskType: 'qmstop' },
      { t: NOW_MS - 200_000, kind: 'task', taskType: 'pctstop' },
      { t: NOW_MS - 100_000, kind: 'node' },
      { t: NOW_MS - 50, kind: 'task', taskType: 'vzdump' },
    ] as never[];
    expect(lastStopAtMs(events)).toBe(NOW_MS - 200_000);
    expect(lastStopAtMs([])).toBeNull();
  });

  it('stopped-long : arrêtées + arrêt connu > 30 j ; arrêt récent ou inconnu exclus ; running exclue', () => {
    const stopAt = (r: { vm: { vmid: number } }) =>
      r.vm.vmid === 1 ? NOW_MS - 40 * 86_400_000 : r.vm.vmid === 2 ? NOW_MS - 5 * 86_400_000 : null;
    const out = applyVmPreset(rows, 'stopped-long', backupAt, NOW_SEC, stopAt);
    expect(out.map((r) => r.vm.vmid)).toEqual([1]);
  });

  it('stopped-long sans callback stopAtMs → [] (jamais supposer « longtemps »)', () => {
    expect(applyVmPreset(rows, 'stopped-long', backupAt, NOW_SEC)).toEqual([]);
  });
});
