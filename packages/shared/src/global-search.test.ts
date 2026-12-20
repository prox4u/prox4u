import { describe, expect, it } from 'vitest';
import type { DashboardSnapshot, EndpointSnapshot } from './types.js';
import type { NetworkTopology } from './network.js';
import {
  SEARCH_MAX_PER_CATEGORY,
  SEARCH_MAX_TOTAL,
  buildSearchIndex,
  clusterLink,
  isSubsequence,
  networkLink,
  nodeLink,
  normalizeSearch,
  searchGlobal,
  storageLink,
  searchVmLink,
  type SearchItem,
} from './global-search.js';

// --- Fixtures (minimal — cast accepté, cf. pattern engine.test.ts) ----------------

function ep(partial: Partial<EndpointSnapshot> & { id: string }): EndpointSnapshot {
  return { name: partial.id, ok: true, snapshot: null, ...partial } as EndpointSnapshot;
}

function snap(partial: Partial<DashboardSnapshot>): DashboardSnapshot {
  return {
    cluster: { name: 'c', nodesOnline: 2, nodesTotal: 2, quorum: 2, quorumState: null, qdevice: 'up', quorumDetail: null },
    nodes: [
      { node: 'pve1', online: true, siteId: null, cpuPct: 10, ramPct: 20, diskPct: 30, uptimeSec: 1, severity: 'ok', cpus: 8, loadavg: null, cpuAllocCores: 0, ramAllocBytes: 0 },
      { node: 'pve2', online: false, siteId: null, cpuPct: 0, ramPct: 0, diskPct: 0, uptimeSec: null, severity: 'crit', cpus: 8, loadavg: null, cpuAllocCores: 0, ramAllocBytes: 0 },
    ],
    vms: [
      { vmid: 100, name: 'Débian-Test', type: 'qemu', status: 'running', node: 'pve1', cpuPct: 1, memBytes: 0, maxmemBytes: null, diskBytes: null, maxdiskBytes: null, cpuAllocCores: 0, os: null, uptimeSec: 1, netInBps: null, netOutBps: null, diskReadBps: null, diskWriteBps: null, ipAddresses: ['192.168.1.50'], agentActive: null },
      { vmid: 101, name: 'web-prod', type: 'lxc', status: 'stopped', node: 'pve2', cpuPct: 0, memBytes: 0, maxmemBytes: null, diskBytes: null, maxdiskBytes: null, cpuAllocCores: 0, os: null, uptimeSec: null, netInBps: null, netOutBps: null, diskReadBps: null, diskWriteBps: null, ipAddresses: [], agentActive: null, pressure: null },
    ],
    storages: [{ storage: 'local-lvm', type: 'lvmthin', usedBytes: 1, totalBytes: 2, pct: 50 }],
    ...partial,
  } as DashboardSnapshot;
}

const ENDPOINTS: EndpointSnapshot[] = [
  ep({ id: 'lab', name: 'Cluster Labo', snapshot: snap({}) }),
  ep({ id: 'solo', name: 'Serveur Solo', url: 'https://solo:8006', ok: false, snapshot: null }),
];

const TOPOS: NetworkTopology[] = [
  {
    endpointId: 'lab',
    switches: [],
    nodes: [
      { node: 'pve1', online: true, ip: null, nics: [], bridges: [
        { name: 'vmbr0', ip: null, subnet: '192.168.1.0/24', gateway: null, ports: ['ens19'], comment: null },
        { name: 'vmbr0', ip: null, subnet: '192.168.1.0/24', gateway: null, ports: [], comment: null },
      ] },
    ],
    vms: [],
    vlans: [],
  },
] as unknown as NetworkTopology[];

// --- normalizeSearch ---------------------------------------------------------------

describe('normalizeSearch', () => {
  it('minuscules + suppression des diacritiques + trim', () => {
    expect(normalizeSearch(' DéGrAdé ')).toBe('degrade');
    expect(normalizeSearch('ÇàÜ VA')).toBe('cau va');
  });
});

// --- buildSearchIndex --------------------------------------------------------------

describe('buildSearchIndex', () => {
  const index = buildSearchIndex(ENDPOINTS, TOPOS);

  it('produit une entrée cluster par endpoint (avec/sans snapshot)', () => {
    const clusters = index.filter((i) => i.category === 'cluster');
    expect(clusters).toHaveLength(2);
    expect(clusters.map((c) => c.id).sort()).toEqual(['cluster:lab', 'cluster:solo']);
    expect(clusters.find((c) => c.id === 'cluster:solo')?.state).toBe('offline');
    expect(clusters.find((c) => c.id === 'cluster:lab')?.state).toBe('online');
  });

  it('indexe nœuds, VMs (avec IP dans le haystack), stockages et ponts', () => {
    expect(index.filter((i) => i.category === 'node')).toHaveLength(2);
    expect(index.filter((i) => i.category === 'vm')).toHaveLength(2);
    expect(index.filter((i) => i.category === 'storage')).toHaveLength(1);
    expect(index.filter((i) => i.category === 'network')).toHaveLength(1); // vmbr0 dédupliqué
    // IP live matchable (haystack normalisé)
    const vm = index.find((i) => i.title === 'Débian-Test')!;
    expect(vm.haystack).toContain('192.168.1.50');
    expect(vm.haystack).toContain('debian-test'); // diacritiques supprimés
  });

  it('deep-links « item exact » conformes aux ancres des pages', () => {
    const vm = index.find((i) => i.title === 'Débian-Test')!;
    expect(vm.href).toBe('/vms?tree=lab%2Fpve1&vm=100');
    const node = index.find((i) => i.title === 'pve2')!;
    expect(node.href).toBe('/e/lab/n/pve2');
    expect(index.find((i) => i.category === 'storage')!.href).toBe('/storage?sel=lab%2Flocal-lvm');
    expect(index.find((i) => i.category === 'network')!.href).toBe('/topology?view=lab&net=vmbr0%3An');
    expect(index.find((i) => i.category === 'cluster')!.href).toBe('/e/lab');
  });

  it('fonctionne sans topologies (catégorie réseau vide)', () => {
    expect(buildSearchIndex(ENDPOINTS, null).filter((i) => i.category === 'network')).toHaveLength(0);
  });
});

// --- Builders de liens « item exact » ------------------------------------------------

describe('link builders', () => {
  it('produisent les ancres exactes des pages cibles', () => {
    expect(searchVmLink('lab', 'pve 1', 100)).toBe('/vms?tree=lab%2Fpve%201&vm=100');
    expect(nodeLink('lab', 'pve1')).toBe('/e/lab/n/pve1');
    expect(clusterLink('lab')).toBe('/e/lab');
    expect(storageLink('lab', 'local-lvm')).toBe('/storage?sel=lab%2Flocal-lvm');
    // pont → segment natif (encodeNetSel « pont:n »), vue endpoint requise par net=
    expect(networkLink('lab', 'vmbr0')).toBe('/topology?view=lab&net=vmbr0%3An');
  });
});

// --- searchGlobal --------------------------------------------------------------------

describe('searchGlobal', () => {
  const index = buildSearchIndex(ENDPOINTS, TOPOS);

  it('query vide → aucun résultat', () => {
    expect(searchGlobal(index, '')).toEqual([]);
    expect(searchGlobal(index, '   ')).toEqual([]);
  });

  it('rien de sélectionné = recherche sur TOUTES les catégories', () => {
    // « pve » matche nœuds (pve1/pve2), VM (nœud pve1/pve2) et ponts ? non → nœuds+VMs
    const all = searchGlobal(index, 'pve');
    expect(new Set(all.map((i) => i.category))).toEqual(new Set(['vm', 'node']));
    // filtres explicites vides → même comportement
    expect(searchGlobal(index, 'pve', [])).toHaveLength(all.length);
    expect(searchGlobal(index, 'pve', null)).toHaveLength(all.length);
  });

  it('préfiltre multi-sélection restreint aux catégories choisies', () => {
    const vms = searchGlobal(index, 'pve', ['vm']);
    expect(vms.length).toBeGreaterThan(0);
    expect(vms.every((i) => i.category === 'vm')).toBe(true);
    const vmAndNode = searchGlobal(index, 'pve', ['vm', 'node']);
    expect(new Set(vmAndNode.map((i) => i.category))).toEqual(new Set(['vm', 'node']));
  });

  it('matching insensible aux accents et à la casse', () => {
    expect(searchGlobal(index, 'DEBIAN').map((i) => i.title)).toEqual(['Débian-Test']);
    expect(searchGlobal(index, 'debian').map((i) => i.title)).toEqual(['Débian-Test']);
  });

  it('match par vmid et par IP live', () => {
    expect(searchGlobal(index, '101').map((i) => i.title)).toContain('web-prod');
    expect(searchGlobal(index, '192.168.1.50').map((i) => i.title)).toEqual(['Débian-Test']);
  });

  it('tri par pertinence : titre préfixé avant titre contenant avant contexte', () => {
    const idx = buildSearchIndex(
      [ep({ id: 'x', name: 'X', snapshot: snap({ vms: [
        { vmid: 1, name: 'alpha-server', type: 'qemu', status: 'running', node: 'my-node', cpuPct: 0, memBytes: 0, maxmemBytes: null, diskBytes: null, maxdiskBytes: null, cpuAllocCores: 0, os: null, uptimeSec: 1, netInBps: null, netOutBps: null, diskReadBps: null, diskWriteBps: null, ipAddresses: [], agentActive: null, pressure: null },
        { vmid: 2, name: 'my-vm', type: 'qemu', status: 'running', node: 'n2', cpuPct: 0, memBytes: 0, maxmemBytes: null, diskBytes: null, maxdiskBytes: null, cpuAllocCores: 0, os: null, uptimeSec: 1, netInBps: null, netOutBps: null, diskReadBps: null, diskWriteBps: null, ipAddresses: [], agentActive: null, pressure: null },
        { vmid: 3, name: 'beta', type: 'qemu', status: 'running', node: 'n1', cpuPct: 0, memBytes: 0, maxmemBytes: null, diskBytes: null, maxdiskBytes: null, cpuAllocCores: 0, os: null, uptimeSec: 1, netInBps: null, netOutBps: null, diskReadBps: null, diskWriteBps: null, ipAddresses: [], agentActive: null, pressure: null },
      ], nodes: [] }) })],
      null,
    );
    const res = searchGlobal(idx, 'my');
    // my-vm : titre préfixé (0) · alpha-server : contexte « my-node » (2) — beta exclue
    expect(res.map((i) => i.title)).toEqual(['my-vm', 'alpha-server']);
  });

  it('garde-fou par catégorie : le cap porte sur la catégorie entière (tous endpoints confondus)', () => {
    const vms = Array.from({ length: 30 }, (_, i) => ({
      vmid: i, name: `srv-${i}`, type: 'qemu' as const, status: 'running' as const, node: 'n',
      cpuPct: 0, memBytes: 0, maxmemBytes: null, diskBytes: null, maxdiskBytes: null, cpuAllocCores: 0, os: null,
      uptimeSec: 1, netInBps: null, netOutBps: null, diskReadBps: null, diskWriteBps: null, ipAddresses: [], agentActive: null, pressure: null,
    }));
    const many = buildSearchIndex(
      Array.from({ length: 3 }, (_, e) => ep({ id: `e${e}`, name: `E${e}`, snapshot: snap({ nodes: [], storages: [], vms }) })),
      null,
    );
    // 3 endpoints × 30 VMs « srv-* » → 6 max pour la catégorie vm (pas 90, pas 18)
    expect(searchGlobal(many, 'srv').filter((i) => i.category === 'vm')).toHaveLength(SEARCH_MAX_PER_CATEGORY);
  });

  it('garde-fou total : le dropdown est borné à SEARCH_MAX_TOTAL (5 catégories × 6 = 30 > 25)', () => {
    const vms = Array.from({ length: 30 }, (_, i) => ({
      vmid: i, name: `alpha-${i}`, type: 'qemu' as const, status: 'running' as const, node: 'n',
      cpuPct: 0, memBytes: 0, maxmemBytes: null, diskBytes: null, maxdiskBytes: null, cpuAllocCores: 0, os: null,
      uptimeSec: 1, netInBps: null, netOutBps: null, diskReadBps: null, diskWriteBps: null, ipAddresses: [], agentActive: null, pressure: null,
    }));
    const nodes = Array.from({ length: 30 }, (_, i) => ({
      node: `alpha-node-${i}`, online: true, siteId: null, cpuPct: 0, ramPct: 0, diskPct: 0, uptimeSec: 1,
      severity: 'ok' as const, cpus: 1, loadavg: null, cpuAllocCores: 0, ramAllocBytes: 0,
      rootfsUsedBytes: null, rootfsTotalBytes: null, memUsedBytes: null, memTotalBytes: null,
    }));
    const storages = Array.from({ length: 30 }, (_, i) => ({ storage: `alpha-st-${i}`, type: 'lvmthin' as const, usedBytes: 1, totalBytes: 2, pct: 50 }));
    const eps = Array.from({ length: 30 }, (_, e) =>
      ep({ id: `alpha-ep-${e}`, name: `alpha-ep-${e}`, snapshot: snap({ nodes, storages, vms }) }),
    );
    // 6 ponts « alpha-br* » sur un endpoint pour remplir la 5ᵉ catégorie
    const topos = [{
      endpointId: 'alpha-ep-0', switches: [], vlans: [], vms: [],
      nodes: [{ node: 'n', online: true, ip: null, nics: [], bridges: Array.from({ length: 6 }, (_, i) => ({ name: `alpha-br${i}`, ip: null, subnet: null, gateway: null, ports: [], comment: null })) }],
    }] as unknown as NetworkTopology[];
    const res = searchGlobal(buildSearchIndex(eps, topos), 'alpha');
    expect(res.length).toBe(SEARCH_MAX_TOTAL);
    // la limite par catégorie reste respectée dans la troncature
    const perCat = new Map<string, number>();
    for (const i of res) perCat.set(i.category, (perCat.get(i.category) ?? 0) + 1);
    for (const c of perCat.values()) expect(c).toBeLessThanOrEqual(SEARCH_MAX_PER_CATEGORY);
  });
});

// --- #62 (G7 tronqué) : fuzzy + catégorie « page » ------------------------------------

describe('isSubsequence (GitHub #62)', () => {
  it('tous les caractères dans l’ordre (pas nécessairement consécutifs) → true', () => {
    expect(isSubsequence('centrn', 'centreon')).toBe(true);
    expect(isSubsequence('tmeln', 'timeline')).toBe(true);
    expect(isSubsequence('abc', 'a b c')).toBe(true);
  });

  it('caractère manquant ou ordre inversé → false', () => {
    expect(isSubsequence('centrno', 'centreon')).toBe(false); // 'o' absent après n
    expect(isSubsequence('nec', 'centreon')).toBe(false); // ordre inversé
  });

  it('needle vide → true ; needle plus long que le haystack → false', () => {
    expect(isSubsequence('', 'anything')).toBe(true);
    expect(isSubsequence('abcd', 'abc')).toBe(false);
  });
});

describe('searchGlobal — fuzzy (#62)', () => {
  const item = (title: string, extra: string, category: SearchItem['category'] = 'page'): SearchItem => ({
    id: `${category}:${title}`,
    category,
    title,
    subtitle: '',
    href: '/',
    state: null,
    haystack: normalizeSearch(`${title} ${extra}`),
  });

  it('sous-séquence matchée avec le MOINDRE bon score (« centrn » → Centreon)', () => {
    const idx = [item('Centreon', 'alarm rules', 'vm')];
    const res = searchGlobal(idx, 'centrn');
    expect(res.map((i) => i.title)).toEqual(['Centreon']);
  });

  it('l’exact sous-chaîne passe AVANT le fuzzy (mix dans le même index)', () => {
    const idx = [
      item('Centrnix', 'tools', 'vm'), // « centrn » = sous-chaîne exacte → score ≤ 2
      item('Centreon', 'alarm rules', 'page'), // « centrn » = sous-séquence → score 3
    ];
    const res = searchGlobal(idx, 'centrn');
    expect(res.map((i) => i.title)).toEqual(['Centrnix', 'Centreon']);
  });

  it('garde anti-bruit : query < 3 caractères → pas de fuzzy', () => {
    const idx = [item('Centreon', 'alarm rules', 'vm')];
    expect(searchGlobal(idx, 'ct')).toEqual([]); // sous-séquence de « centreon » mais 2 car.
    expect(searchGlobal(idx, 'ctr')).toHaveLength(1); // 3 car. → fuzzy autorisé
  });

  it('fuzzy insensible aux accents et à la casse', () => {
    const idx = [item('Dégradé', 'graphique', 'page')];
    expect(searchGlobal(idx, 'DGRDE')).toHaveLength(1);
    expect(searchGlobal(idx, 'degde')).toHaveLength(1);
  });

  it('le fuzzy respecte le filtre de catégorie', () => {
    const idx = [
      item('Zebra', 'x', 'vm'),
      item('Alpha', 'x', 'page'),
      item('Bravo', 'x', 'storage'),
    ];
    // « zbra » = sous-séquence de « zebra » → Zebra matche en fuzzy ; filtre vm → Zebra, page → rien.
    expect(searchGlobal(idx, 'zbra', ['vm']).map((i) => i.title)).toEqual(['Zebra']);
    expect(searchGlobal(idx, 'zbra', ['page'])).toEqual([]);
    // Aucune sous-séquence pour « abx » (Alpha n'a pas de b, Bravo pas de z…) → [].
    expect(searchGlobal(idx, 'abx')).toEqual([]);
  });
});

describe('searchGlobal — catégorie « page » (#62)', () => {
  const pages: SearchItem[] = [
    {
      id: 'page:timeline:timeline',
      category: 'page',
      title: 'Timeline',
      subtitle: 'timeline',
      href: '/timeline',
      state: null,
      haystack: normalizeSearch('Timeline timeline timeline timeline pluginId timeline'),
    },
    {
      id: 'page:audit:audit',
      category: 'page',
      title: 'Audit / best-practices',
      subtitle: 'audit',
      href: '/audit',
      state: null,
      haystack: normalizeSearch('Audit / best-practices audit audit pluginId audit'),
    },
    {
      id: 'vm:ep/pve1/101',
      category: 'vm',
      title: 'Centreon',
      subtitle: '#101',
      href: '/vms?vm=101',
      state: 'running',
      haystack: normalizeSearch('Centreon 101 pve1'),
    },
  ];

  it('trouver une page par son libellé → catégorie page', () => {
    const res = searchGlobal(pages, 'timel');
    expect(res.map((i) => i.title)).toContain('Timeline');
    expect(res.find((i) => i.title === 'Timeline')?.category).toBe('page');
  });

  it('filtre explicite ["page"] → uniquement des pages', () => {
    const res = searchGlobal(pages, 'a', ['page']);
    expect(res.length).toBeGreaterThan(0);
    expect(res.every((i) => i.category === 'page')).toBe(true);
  });

  it('fuzzy sur les pages (« tmeln » → Timeline)', () => {
    expect(searchGlobal(pages, 'tmeln').map((i) => i.title)).toContain('Timeline');
  });

  it('les pages coexistent avec les entités (une query mixte)', () => {
    const res = searchGlobal(pages, 'audit');
    expect(res.some((i) => i.category === 'page')).toBe(true);
  });
});