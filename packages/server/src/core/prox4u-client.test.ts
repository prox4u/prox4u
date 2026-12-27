import { describe, expect, it } from 'vitest';
import type { EndpointTopology } from '@prox4u/shared';
import type { EndpointConfig } from './config.js';
import {
  clusterAltUrls,
  diskStorageOf,
  disksOf,
  iscsiHostVg,
  mapLimit,
  parseNodeNetwork,
  promoteUrl,
  Prox4uClient,
  topologyNodeUrls,
  type RawNetIf,
} from './prox4u-client.js';

/**
 * PVE 9 ne renvoie plus le champ `storage` dans /cluster/resources :
 * le datastore du disque principal est dérivé de la config VM. Ce test couvre
 * les formats de volume (storage:vol, pool/vol, iso ignorés, qemu vs lxc).
 */
describe('diskStorageOf', () => {
  it('qemu lvmthin : scsi0 local-lvm:vm-100-disk-0', () => {
    expect(diskStorageOf({ scsi0: 'local-lvm:vm-100-disk-0,size=32G' }, 'qemu')).toBe('local-lvm');
  });

  it('qemu dir : virtio0 local:base-100.qcow2', () => {
    expect(diskStorageOf({ virtio0: 'local:base-100.qcow2' }, 'qemu')).toBe('local');
  });

  it('qemu zfs : scsi0 zfspool/vm-101-disk-0 (format pool/vol)', () => {
    expect(diskStorageOf({ scsi0: 'zfspool/vm-101-disk-0' }, 'qemu')).toBe('zfspool');
  });

  it('qemu rbd : scsi0 rbd/vm-102-disk-0', () => {
    expect(diskStorageOf({ scsi0: 'rbd/vm-102-disk-0,size=16G' }, 'qemu')).toBe('rbd');
  });

  it('qemu nfs : sata0 nfs:vm-103.qcow2', () => {
    expect(diskStorageOf({ sata0: 'nfs:vm-103.qcow2' }, 'qemu')).toBe('nfs');
  });

  it('qemu : priorité au disque de boot (scsi0 avant scsi1)', () => {
    expect(diskStorageOf({ scsi1: 'other:vm-104-disk-1', scsi0: 'local-lvm:vm-104-disk-0' }, 'qemu')).toBe('local-lvm');
  });

  it('qemu : ISO ignoré (ide0 local:iso/x.iso) → retombe sur le vrai disque', () => {
    expect(diskStorageOf({ ide0: 'local:iso/debian.iso', scsi0: 'local-lvm:vm-105-disk-0' }, 'qemu')).toBe('local-lvm');
  });

  it('lxc : rootfs local-lvm:vm-106-disk-0', () => {
    expect(diskStorageOf({ rootfs: 'local-lvm:vm-106-disk-0,size=32G' }, 'lxc')).toBe('local-lvm');
  });

  it('lxc : rootfs zfspool/vm-107-disk-0 (format pool/vol)', () => {
    expect(diskStorageOf({ rootfs: 'zfspool/vm-107-disk-0' }, 'lxc')).toBe('zfspool');
  });

  it('config sans disque → undefined', () => {
    expect(diskStorageOf({ memory: '4096' }, 'qemu')).toBeUndefined();
    expect(diskStorageOf({}, 'lxc')).toBeUndefined();
  });
});

describe('mapLimit', () => {
  it('borne la concurrence à `limit` et traite tous les éléments', async () => {
    let running = 0;
    let peak = 0;
    let done = 0;
    const items = Array.from({ length: 50 }, (_, i) => i);
    await mapLimit(items, 5, async () => {
      running += 1;
      peak = Math.max(peak, running);
      // laisse le temps aux autres workers de démarrer avant de se libérer
      await new Promise((r) => setTimeout(r, 5));
      running -= 1;
      done += 1;
    });
    expect(peak).toBeLessThanOrEqual(5); // jamais plus de `limit` en vol
    expect(peak).toBeGreaterThan(1); // bien en parallèle (pas séquentiel)
    expect(done).toBe(50); // tout le monde est traité
  });

  it('ne fait rien si le tableau est vide', async () => {
    let n = 0;
    await mapLimit([], 5, async () => {
      n += 1;
    });
    expect(n).toBe(0);
  });
});

describe('iscsiHostVg (dédoublonnage iSCSI / VG LVM)', () => {
  // Scénario réel clusterproxmox : la cible iSCSI « baie-iscsi » porte un VG LVM
  // « Lun-iscsi » (base = « baie-iscsi:0.0.0.scsi-… ») → même volume, deux datastores.
  const withVg = [
    { storage: 'baie-iscsi', type: 'iscsi' },
    { storage: 'Lun-iscsi', type: 'lvm', base: 'baie-iscsi:0.0.0.scsi-xyz' },
  ];

  it('cible iSCSI avec un VG dessus → renvoie le VG hôte', () => {
    expect(iscsiHostVg(withVg, 'baie-iscsi')).toMatchObject({ storage: 'Lun-iscsi' });
  });

  it('cible iSCSI sans VG (LUN brut) → undefined (pas de doublon)', () => {
    expect(iscsiHostVg([{ storage: 'san-brute', type: 'iscsi' }], 'san-brute')).toBeUndefined();
  });

  it('le VG pointe vers une AUTRE cible → undefined pour celle-ci', () => {
    const other = [
      { storage: 'iscsi-A', type: 'iscsi' },
      { storage: 'iscsi-B', type: 'iscsi' },
      { storage: 'vg', type: 'lvm', base: 'iscsi-A:lun-0' },
    ];
    expect(iscsiHostVg(other, 'iscsi-A')).toMatchObject({ storage: 'vg' });
    expect(iscsiHostVg(other, 'iscsi-B')).toBeUndefined();
  });

  it('préfixe exact : « baie » ne doit pas matcher « baie-iscsi »', () => {
    const tricky = [
      { storage: 'baie', type: 'iscsi' },
      { storage: 'baie-iscsi', type: 'iscsi' },
      { storage: 'vg', type: 'lvm', base: 'baie-iscsi:lun-0' },
    ];
    expect(iscsiHostVg(tricky, 'baie-iscsi')).toMatchObject({ storage: 'vg' });
    expect(iscsiHostVg(tricky, 'baie')).toBeUndefined(); // « baie-iscsi:… » ne commence pas par « baie: »
  });
});

describe('clusterAltUrls (failover — alternatives = APIs des autres nœuds)', () => {
  it('cluster 2 nœuds, primaire .202 → alternative .201', () => {
    expect(clusterAltUrls('https://192.168.1.202:8006', ['192.168.1.201', '192.168.1.202'])).toEqual([
      'https://192.168.1.201:8006',
    ]);
  });

  it('exclut l’URL primaire (même IP, même port)', () => {
    expect(clusterAltUrls('https://192.168.1.201:8006', ['192.168.1.201'])).toEqual([]);
  });

  it('dédoublonne les IPs en double', () => {
    expect(clusterAltUrls('https://pve1:8006', ['10.0.0.1', '10.0.0.1', '10.0.0.2'])).toEqual([
      'https://10.0.0.1:8006',
      'https://10.0.0.2:8006',
    ]);
  });

  it('ignore les IPs null/undefined', () => {
    expect(clusterAltUrls('https://pve1:8006', [null, undefined, '10.0.0.1'])).toEqual(['https://10.0.0.1:8006']);
  });

  it('hérite le port de l’URL primaire (port custom)', () => {
    expect(clusterAltUrls('https://pve1:9443', ['10.0.0.1'])).toEqual(['https://10.0.0.1:9443']);
  });

  it('port par défaut 443 si l’URL primaire n’en a pas', () => {
    expect(clusterAltUrls('https://pve1', ['10.0.0.1'])).toEqual(['https://10.0.0.1:443']);
  });

  it('URL primaire invalide → liste vide (pas de failover)', () => {
    expect(clusterAltUrls('pas une url', ['10.0.0.1'])).toEqual([]);
  });

  it('pas d’IP connue → liste vide (standalone)', () => {
    expect(clusterAltUrls('https://pve1:8006', [undefined, null])).toEqual([]);
  });
});

describe('promoteUrl (failover sticky — promotion de l’URL qui a répondu)', () => {
  it('activeIndex 0 → inchangé (déjà en tête)', () => {
    expect(promoteUrl(['a', 'b', 'c'], 0)).toEqual(['a', 'b', 'c']);
  });

  it('activeIndex 1 → rotation : l’URL vivante passe en tête', () => {
    expect(promoteUrl(['mort', 'vivant', 'c'], 1)).toEqual(['vivant', 'mort', 'c']);
  });

  it('activeIndex 2 → rotation complète', () => {
    expect(promoteUrl(['a', 'b', 'c'], 2)).toEqual(['c', 'a', 'b']);
  });

  it('index hors bornes (négatif / ≥ longueur) → inchangé', () => {
    expect(promoteUrl(['a', 'b'], -1)).toEqual(['a', 'b']);
    expect(promoteUrl(['a', 'b'], 5)).toEqual(['a', 'b']);
  });

  it('liste à une URL → inchangé', () => {
    expect(promoteUrl(['a'], 0)).toEqual(['a']);
  });
});

describe('topologyNodeUrls (failover cold-start — URL de la topologie clusters.json)', () => {
  it('sans topologie → liste vide', () => {
    expect(topologyNodeUrls(undefined)).toEqual([]);
  });

  it('filtre les nœuds sans url, conserve l’ordre', () => {
    const topology: EndpointTopology = {
      nodes: [
        { name: 'n1', url: 'https://10.0.0.1:8006', site: 'S', batiment: 'B', salle: 'R' },
        { name: 'n2', site: 'S', batiment: 'B', salle: 'R' },
        { name: 'n3', url: 'https://10.0.0.2:8006', site: 'S', batiment: 'B', salle: 'R' },
      ],
    };
    expect(topologyNodeUrls(topology)).toEqual(['https://10.0.0.1:8006', 'https://10.0.0.2:8006']);
  });
});

describe('Prox4uClient (failover cold-start — init de la liste depuis la topologie)', () => {
  const ep = (topology?: EndpointTopology): EndpointConfig => ({
    id: 'ep1',
    name: 'EP1',
    url: 'https://10.0.0.1:8006',
    tokenHeader: 'u@pve!t=v',
    topology,
  });
  const urlsOf = (c: Prox4uClient) => (c as unknown as { urls: string[] }).urls;

  it('sans topologie → URL primaire seule (comportement actuel)', () => {
    expect(urlsOf(new Prox4uClient(ep(), false))).toEqual(['https://10.0.0.1:8006']);
  });

  it('topologie → primaire en tête + URL des nœuds (dédoublonné, sans-url ignorés)', () => {
    const c = new Prox4uClient(
      ep({
        nodes: [
          { name: 'n1', url: 'https://10.0.0.1:8006', site: 'S', batiment: 'B', salle: 'R' }, // = primaire
          { name: 'n2', url: 'https://10.0.0.2:8006', site: 'S', batiment: 'B', salle: 'R' },
          { name: 'n3', site: 'S', batiment: 'B', salle: 'R' },
        ],
      }),
      false,
    );
    expect(urlsOf(c)).toEqual(['https://10.0.0.1:8006', 'https://10.0.0.2:8006']);
  });
});

/**
 * Parsing réseau d'un nœud — types Open vSwitch (handoff topologie 2026-12).
 * Avant le correctif, `getNetwork()` ne reconnaissait que `bridge`/`bond` : sur un
 * nœud OVS tout tombait en NIC → `vmbr0` absent de `bridges[]` → topologie,
 * inventaire, inférence de switch et détail « Pont » cassés.
 */
describe('parseNodeNetwork — Open vSwitch', () => {
  /** Nœud OVS type prod : vmbr0 (OVSBridge) ← bond0 (OVSBond) + mgmt (OVSIntPort porteur de l'IP). */
  const ovsNode: RawNetIf[] = [
    { iface: 'vmbr0', type: 'OVSBridge', ovs_ports: 'bond0 mgmt', active: 1 },
    { iface: 'bond0', type: 'OVSBond', ovs_bonds: 'nic0 nic1', active: 1 },
    { iface: 'mgmt', type: 'OVSIntPort', cidr: '10.79.6.21/24', gateway: '10.79.6.254', ovs_bridge: 'vmbr0', active: 1 },
    { iface: 'nic0', type: 'eth', active: 1 },
    { iface: 'nic1', type: 'eth', active: 1 },
  ];

  it('OVSBridge → bridges (jamais nics), ports via ovs_ports ; OVSBond → bonds via ovs_bonds', () => {
    const { nics, bridges, bonds } = parseNodeNetwork(ovsNode);
    expect(bridges.map((b) => b.name)).toEqual(['vmbr0']);
    expect(bridges[0]?.ports).toEqual(['bond0', 'mgmt']);
    expect(bonds.map((b) => b.name)).toEqual(['bond0']);
    expect(bonds[0]?.slaves).toEqual(['nic0', 'nic1']);
    expect(nics.map((n) => n.name)).toEqual(['nic0', 'nic1']);
  });

  it('2ᵉ passe : le pont OVS (sans IP propre) hérite de l\'IP/sous-réseau de son OVSIntPort', () => {
    const { bridges } = parseNodeNetwork(ovsNode);
    expect(bridges[0]?.ip).toBe('10.79.6.21/24');
    expect(bridges[0]?.subnet).toBe('10.79.6.0/24');
  });

  it('OVSIntPort rattaché à un pont → pas une NIC (son IP est portée par le pont)', () => {
    const { nics } = parseNodeNetwork(ovsNode);
    expect(nics.some((n) => n.name === 'mgmt')).toBe(false);
  });

  it('repli Linux : ovs_ports absent → bridge_ports ; ovs_bonds absent → bond_slaves', () => {
    const { bridges, bonds } = parseNodeNetwork([
      { iface: 'vmbr0', type: 'OVSBridge', bridge_ports: 'nic0' },
      { iface: 'bond0', type: 'OVSBond', bond_slaves: 'nic0 nic1' },
    ]);
    expect(bridges[0]?.ports).toEqual(['nic0']);
    expect(bonds[0]?.slaves).toEqual(['nic0', 'nic1']);
  });

  it('rattachement via ovs_bridge seul (port absent des ovs_ports listés)', () => {
    const { bridges, nics } = parseNodeNetwork([
      { iface: 'vmbr0', type: 'OVSBridge', active: 1 },
      { iface: 'mgmt', type: 'OVSIntPort', cidr: '10.79.6.21/24', ovs_bridge: 'vmbr0' },
    ]);
    expect(bridges[0]?.ip).toBe('10.79.6.21/24');
    expect(bridges[0]?.subnet).toBe('10.79.6.0/24');
    expect(nics).toHaveLength(0);
  });

  it('OVSBridge avec IP propre → conservée (la 2ᵉ passe n\'écrase pas)', () => {
    const { bridges } = parseNodeNetwork([
      { iface: 'vmbr0', type: 'OVSBridge', cidr: '172.18.248.87/22', ovs_ports: 'mgmt' },
      { iface: 'mgmt', type: 'OVSIntPort', cidr: '10.79.6.21/24', ovs_bridge: 'vmbr0' },
    ]);
    expect(bridges[0]?.ip).toBe('172.18.248.87/22');
    expect(bridges[0]?.subnet).toBe('172.18.248.0/22');
  });

  it('filet : OVSIntPort avec IP orphelin (aucun pont) → NIC (pas de perte d\'IP)', () => {
    const { nics, bridges } = parseNodeNetwork([
      { iface: 'vmbr0', type: 'OVSBridge', ovs_ports: 'bond0' },
      { iface: 'lovm', type: 'OVSIntPort', cidr: '192.168.50.5/24' },
    ]);
    expect(bridges).toHaveLength(1);
    expect(bridges[0]?.ip).toBeNull();
    expect(nics.map((n) => n.name)).toEqual(['lovm']);
    expect(nics[0]?.subnet).toBe('192.168.50.0/24');
  });

  it('port OVS sans IP ni rattachement → ignoré ( artefact de structure, pas une NIC)', () => {
    const { nics, bridges } = parseNodeNetwork([
      { iface: 'vmbr0', type: 'OVSBridge', ovs_ports: 'nic0' },
      { iface: 'nic0', type: 'OVSPort' },
    ]);
    expect(nics).toHaveLength(0);
    expect(bridges[0]?.ports).toEqual(['nic0']);
  });
});

describe('parseNodeNetwork — Linux (non-régression)', () => {
  it('bridge/bond/eth classés comme avant le correctif OVS', () => {
    const { nics, bridges, bonds } = parseNodeNetwork([
      {
        iface: 'vmbr0',
        type: 'bridge',
        bridge_ports: 'nic0 nic2',
        cidr: '172.18.248.87/22',
        gateway: '172.18.248.1',
        comment: 'Gestion\n',
        altnames: ['enx9c'],
        active: 1,
      },
      { iface: 'nfs', type: 'bridge', bridge_ports: '' },
      { iface: 'bond0', type: 'bond', bond_slaves: 'nic0 nic1', active: 1 },
      { iface: 'nic0', type: 'eth', address: '10.0.0.5', netmask: '255.255.255.0' },
    ]);
    expect(bridges.map((b) => b.name)).toEqual(['vmbr0', 'nfs']);
    expect(bridges[0]?.ports).toEqual(['nic0', 'nic2']);
    expect(bridges[0]?.ip).toBe('172.18.248.87/22');
    expect(bridges[0]?.subnet).toBe('172.18.248.0/22');
    expect(bridges[0]?.gateway).toBe('172.18.248.1');
    expect(bridges[0]?.comment).toBe('Gestion');
    expect(bridges[0]?.altnames).toEqual(['enx9c']);
    expect(bridges[1]?.ports).toEqual([]);
    expect(bonds.map((b) => b.name)).toEqual(['bond0']);
    expect(bonds[0]?.slaves).toEqual(['nic0', 'nic1']);
    expect(nics.map((n) => n.name)).toEqual(['nic0']);
    // repli address+netmask : netmask brut concaténé (comportement historique préservé,
    // subnetOf ne reconnaît que la forme CIDR → subnet null)
    expect(nics[0]?.ip).toBe('10.0.0.5/255.255.255.0');
    expect(nics[0]?.subnet).toBeNull();
  });

  it('type inconnu (y compris OVS* non géré) → NIC, comportement historique', () => {
    const { nics } = parseNodeNetwork([{ iface: 'bond0.10', type: 'OVSVlan', cidr: '10.79.9.1/24' }]);
    expect(nics.map((n) => n.name)).toEqual(['bond0.10']);
  });
});

// --- VMS-C2 (plan 51) — disksOf : volume + options connues (champs add-only) ------------

describe('disksOf (VMS-C2, plan 51)', () => {
  it('qemu : volume (partie après « storage: ») + options hors size=', () => {
    const disks = disksOf({ scsi0: 'local-lvm:vm-100-disk-0,size=32G,cache=writeback,discard=on' }, 'qemu');
    expect(disks).toHaveLength(1);
    expect(disks[0]).toEqual({
      storage: 'local-lvm',
      sizeBytes: 32 * 1024 ** 3,
      volume: 'vm-100-disk-0',
      options: ['cache=writeback', 'discard=on'],
    });
  });

  it('sans options : champ options ABSENT (add-only, jamais de tableau vide)', () => {
    const disks = disksOf({ virtio0: 'local:base-100.qcow2' }, 'qemu');
    expect(disks[0]).toEqual({ storage: 'local', sizeBytes: 0, volume: 'base-100.qcow2' });
    expect('options' in (disks[0] ?? {})).toBe(false);
  });

  it('format pool/vol (zfs) : volume extrait malgré le séparateur « / »', () => {
    const disks = disksOf({ scsi0: 'zfspool/vm-101-disk-0' }, 'qemu');
    expect(disks[0]).toEqual({ storage: 'zfspool', sizeBytes: 0, volume: 'vm-101-disk-0' });
  });

  it('lxc : rootfs seul, volume = suffixe du datastore', () => {
    const disks = disksOf({ rootfs: 'local:100/vm-100-disk-0.raw,size=8G' }, 'lxc');
    expect(disks).toEqual([{ storage: 'local', sizeBytes: 8 * 1024 ** 3, volume: '100/vm-100-disk-0.raw' }]);
  });

  it('plusieurs disques sur datastores différents + ISO exclus (non-régression)', () => {
    const disks = disksOf(
      { scsi0: 'rapide:vm-101-disk-0,size=16G', scsi1: 'local:vm-101-disk-1,size=8G', scsi2: 'local:iso/debian-13.iso' },
      'qemu',
    );
    expect(disks.map((d) => d.storage)).toEqual(['rapide', 'local']);
  });
});
