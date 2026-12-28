import { describe, expect, it } from 'vitest';
import type { InvVm } from './proxmox-inventory';
import {
  DEFAULT_INV_FILTER,
  filterInvRows,
  fmtSize,
  fmtUptime,
  groupInvRows,
  invFilterSummary,
  INV_COLUMNS,
  invSummary,
  invToCsv,
  invToSpreadsheetML,
  invToJson,
  invToFormat,
  invToTxt,
  invTotalDiskMb,
  invSearchHay,
  archLabel,
  osDisplay,
  osFamilyFromId,
  osPrettyFromOstype,
  ostypeFamily,
  sortInvRows,
  invCompliance,
  invWorstSeverity,
  isVirtualIface,
} from './proxmox-inventory';

function inv(partial: Partial<InvVm> & Pick<InvVm, 'vmid' | 'name'>): InvVm {
  return {
    host: 'ep1',
    hostname: null,
    node: 'n1',
    type: 'qemu',
    status: 'running',
    template: false,
    osType: 'Linux/Unix',
    osPretty: 'Ubuntu 24.04 LTS',
    osKernel: '6.17.0-generic',
    osArch: 'x86_64',
    cpuCores: 4,
    cpuPct: 10,
    ramAllocMb: 8192,
    ramUsedMb: 4096,
    ramUsedPct: 50,
    uptimeS: 1000,
    tags: [],
    notes: null,
    disks: [],
    interfaces: [],
    ips: [],
    agentActive: null,
    ...partial,
  };
}

describe('groupInvRows (INV-F4.1)', () => {
  it('endpoint : groupes triés par libellé (endpointNames résolu), ordre interne conservé', () => {
    const a = inv({ vmid: 1, name: 'a', host: 'ep2' });
    const b = inv({ vmid: 2, name: 'b', host: 'ep1' });
    const c = inv({ vmid: 3, name: 'c', host: 'ep1' });
    const groups = groupInvRows([a, b, c], 'endpoint', { endpointNames: { ep1: 'Alpha', ep2: 'Beta' } });
    expect(groups.map((g) => g.key)).toEqual(['ep1', 'ep2']);
    expect(groups.map((g) => g.label)).toEqual(['Alpha', 'Beta']);
    expect(groups[0].rows).toEqual([b, c]); // ordre d'entrée conservé
  });

  it('sous-totaux : sommes + null-safe + running + templates', () => {
    const vms = [
      inv({ vmid: 1, name: 'a', ramAllocMb: 8192, cpuCores: 4, disks: [{ mountpoint: '/', dev: 'sda1', totalMb: 1024, usedMb: null, freeMb: null, usedPct: null }], status: 'running' }),
      inv({ vmid: 2, name: 'b', ramAllocMb: null, cpuCores: null, status: 'stopped', template: true }),
    ];
    const g = groupInvRows(vms, 'endpoint')[0];
    expect(g.totals).toEqual({ count: 2, running: 1, ramAllocMb: 8192, cpuCores: 4, diskMb: 1024, templates: 1 });
  });

  it('node : clé host|node (homonymes séparés), préfixe endpoint SEULEMENT si multi-endpoints', () => {
    const single = [inv({ vmid: 1, name: 'a', host: 'ep1', node: 'pve1' }), inv({ vmid: 2, name: 'b', host: 'ep1', node: 'pve2' })];
    expect(groupInvRows(single, 'node').map((g) => g.label)).toEqual(['pve1', 'pve2']);
    const multi = [...single, inv({ vmid: 3, name: 'c', host: 'ep2', node: 'pve1' })];
    const groups = groupInvRows(multi, 'node', { endpointNames: { ep1: 'Alpha', ep2: 'Beta' } });
    // clés distinctes pour les « pve1 » homonymes ; libellés préfixés (2 endpoints)
    expect(groups.map((g) => g.key)).toEqual(['ep1|pve1', 'ep1|pve2', 'ep2|pve1']);
    expect(groups.map((g) => g.label)).toEqual(['Alpha / pve1', 'Alpha / pve2', 'Beta / pve1']);
    expect(groups[0].totals.count).toBe(1);
    expect(groups[2].totals.count).toBe(1);
  });

  it('os : famille OS, osType null → « Autre », templates dans leur famille', () => {
    const vms = [
      inv({ vmid: 1, name: 'a', osType: 'Windows' }),
      inv({ vmid: 2, name: 'b', osType: null, template: true }),
      inv({ vmid: 3, name: 'c', osType: 'Windows' }),
    ];
    const groups = groupInvRows(vms, 'os');
    // tri par libellé (fr) : « Autre » avant « Windows »
    expect(groups.map((g) => [g.key, g.label])).toEqual([['autre', 'Autre'], ['Windows', 'Windows']]);
    expect(groups[1].totals).toMatchObject({ count: 2, templates: 0 });
    expect(groups[0].totals).toMatchObject({ count: 1, templates: 1 });
  });

  it('tag : multi-tags = présent dans chaque groupe (duplication), sans-tag en DERNIER', () => {
    const vms = [
      inv({ vmid: 1, name: 'a', tags: ['prod', 'critical'] }),
      inv({ vmid: 2, name: 'b', tags: [] }),
      inv({ vmid: 3, name: 'c', tags: ['prod'] }),
    ];
    const groups = groupInvRows(vms, 'tag');
    expect(groups.map((g) => [g.key, g.label])).toEqual([['critical', 'critical'], ['prod', 'prod'], ['', '']]);
    expect(groups[1].totals.count).toBe(2); // a + c
    expect(groups[0].totals.count).toBe(1); // a (dupliqué entre groupes — assumé)
    expect(groups[2].rows.map((v) => v.vmid)).toEqual([2]);
  });

  it('liste vide → [] ; aucune machine jamais perdue', () => {
    expect(groupInvRows([], 'endpoint')).toEqual([]);
    const vms = [inv({ vmid: 1, name: 'a', osType: null, tags: [] })];
    expect(groupInvRows(vms, 'os')[0].totals.count).toBe(1);
    expect(groupInvRows(vms, 'tag')[0].key).toBe('');
  });
});

describe('invCompliance (INV-F3.1)', () => {
  // now figé : 2026-12-17 (Ubuntu 20.04 = eol, 22.04 = soon, 24.04 = ok).
  const NOW = Date.parse('2026-12-17T12:00:00Z');
  const codes = (v: InvVm): string[] => (invCompliance([v], { now: NOW }).get(v) ?? []).map((f) => f.code).sort();

  it('OS EOL : crit (20.04) / soon (22.04) / ok (24.04) / unknown (hors table → rien)', () => {
    expect(codes(inv({ vmid: 1, name: 'a', osPretty: 'Ubuntu 20.04.6 LTS', tags: ['x'] }))).toEqual(['os-eol']);
    expect(codes(inv({ vmid: 2, name: 'b', osPretty: 'Ubuntu 22.04 LTS', tags: ['x'] }))).toEqual(['os-eol-soon']);
    expect(codes(inv({ vmid: 3, name: 'c', osPretty: 'Ubuntu 24.04 LTS', tags: ['x'] }))).toEqual([]);
    expect(codes(inv({ vmid: 4, name: 'd', osPretty: 'Arch Linux', tags: ['x'] }))).toEqual([]);
    expect(codes(inv({ vmid: 5, name: 'e', osPretty: null, tags: ['x'] }))).toEqual([]);
  });

  it('agent-down : QEMU running + agent KO (crit) ; jamais sur LXC ni VM arrêtée', () => {
    expect(codes(inv({ vmid: 1, name: 'a', agentActive: false, tags: ['x'] }))).toEqual(['agent-down']);
    expect(codes(inv({ vmid: 2, name: 'b', type: 'lxc', agentActive: false, tags: ['x'] }))).toEqual([]);
    expect(codes(inv({ vmid: 3, name: 'c', status: 'stopped', agentActive: false, tags: ['x'] }))).toEqual([]);
    expect(codes(inv({ vmid: 4, name: 'd', agentActive: null, tags: ['x'] }))).toEqual([]);
  });

  it('basis : known si agent actif, assumed sinon (OS)', () => {
    const withAgent = inv({ vmid: 1, name: 'a', osPretty: 'Ubuntu 20.04 LTS', agentActive: true, tags: ['x'] });
    const withoutAgent = inv({ vmid: 2, name: 'b', osPretty: 'Ubuntu 20.04 LTS', agentActive: false, tags: ['x'] });
    const res = invCompliance([withAgent, withoutAgent], { now: NOW });
    expect(res.get(withAgent)?.[0].basis).toBe('known');
    expect(res.get(withoutAgent)?.[0].basis).toBe('assumed');
  });

  it('unowned : sans tag NI note (warn) ; note seule suffit', () => {
    expect(codes(inv({ vmid: 1, name: 'a' }))).toEqual(['unowned']);
    expect(codes(inv({ vmid: 2, name: 'b', notes: 'responsable : M. X' }))).toEqual([]);
    expect(codes(inv({ vmid: 3, name: 'c', tags: ['prod'] }))).toEqual([]);
    expect(codes(inv({ vmid: 4, name: 'd', notes: '   ' }))).toEqual(['unowned']);
  });

  it('disk-full : filesystem > 90 % (warn), détail point de montage + %', () => {
    const full = inv({
      vmid: 1, name: 'a', tags: ['x'],
      disks: [{ mountpoint: '/', dev: 'sda1', totalMb: 100, usedMb: 95, freeMb: 5, usedPct: 95 }],
    });
    const ok = inv({
      vmid: 2, name: 'b', tags: ['x'],
      disks: [{ mountpoint: '/', dev: 'sda1', totalMb: 100, usedMb: 50, freeMb: 50, usedPct: 50 }],
    });
    const res = invCompliance([full, ok], { now: NOW });
    expect(res.get(full)).toEqual([expect.objectContaining({ code: 'disk-full', detail: '/ 95%' })]);
    expect(res.get(ok)).toBeUndefined();
  });

  it('ip-dup / mac-dup : doublures intra et inter-endpoints, détail = autres machines', () => {
    const a = inv({ vmid: 1, name: 'web1', host: 'ep1', tags: ['x'], ips: ['10.0.0.5'], interfaces: [{ name: 'eth0', mac: 'aa:bb:cc:dd:ee:01', ips: ['10.0.0.5'], ipv4: ['10.0.0.5'], ipv6: [] }] });
    const b = inv({ vmid: 2, name: 'web2', host: 'ep2', tags: ['x'], ips: ['10.0.0.5'], interfaces: [{ name: 'eth0', mac: 'AA:BB:CC:DD:EE:01', ips: ['10.0.0.5'], ipv4: ['10.0.0.5'], ipv6: [] }] });
    const res = invCompliance([a, b], { now: NOW });
    expect(res.get(a)?.filter((f) => f.code === 'ip-dup')).toHaveLength(1);
    expect(res.get(a)?.find((f) => f.code === 'ip-dup')?.detail).toBe('web2');
    expect(res.get(b)?.filter((f) => f.code === 'mac-dup')).toHaveLength(1); // MAC insensible à la casse
    // Une VM qui répète sa propre IP dans sa liste : PAS de doublure inter-machines.
    const dup = inv({ vmid: 3, name: 'c', tags: ['x'], ips: ['10.0.0.5', '10.0.0.5'] });
    expect((invCompliance([dup], { now: NOW }).get(dup) ?? []).filter((f) => f.code === 'ip-dup')).toHaveLength(0);
  });

  it('templates EXCLUS ; ordre d’entrée sans effet sur le résultat', () => {
    const tpl = inv({ vmid: 1, name: 'tpl', template: true });
    expect(invCompliance([tpl], { now: NOW }).size).toBe(0);
    const x = inv({ vmid: 2, name: 'x', osPretty: 'Ubuntu 20.04 LTS' });
    const y = inv({ vmid: 3, name: 'y', tags: ['z'] });
    const r1 = invCompliance([x, y], { now: NOW });
    const r2 = invCompliance([y, x], { now: NOW });
    expect(r1.get(x)?.map((f) => f.code)).toEqual(r2.get(x)?.map((f) => f.code));
  });

  // 18.2 (plan 18) — interfaces virtuelles exclues des doublures : docker0 partage
  // 172.17.0.1 sur toute machine avec Docker → faux positif « Duplicate IP » systématique.
  it('18.2 : IP partagée sur docker0 (172.17.0.1) → AUCUN ip-dup', () => {
    const a = inv({ vmid: 1, name: 'ia-u24-01', tags: ['x'], ips: ['192.168.1.50', '172.17.0.1'], interfaces: [
      { name: 'eth0', mac: 'aa:bb:cc:dd:ee:01', ips: ['192.168.1.50'], ipv4: ['192.168.1.50'], ipv6: [] },
      { name: 'docker0', mac: 'aa:bb:cc:dd:ee:02', ips: ['172.17.0.1'], ipv4: ['172.17.0.1'], ipv6: [] },
    ] });
    const b = inv({ vmid: 2, name: 'amd-ia', host: 'ep2', tags: ['x'], ips: ['192.168.1.51', '172.17.0.1'], interfaces: [
      { name: 'eth0', mac: 'aa:bb:cc:dd:ee:03', ips: ['192.168.1.51'], ipv4: ['192.168.1.51'], ipv6: [] },
      { name: 'docker0', mac: 'aa:bb:cc:dd:ee:04', ips: ['172.17.0.1'], ipv4: ['172.17.0.1'], ipv6: [] },
    ] });
    const res = invCompliance([a, b], { now: NOW });
    expect((res.get(a) ?? []).filter((f) => f.code === 'ip-dup')).toHaveLength(0);
    expect((res.get(b) ?? []).filter((f) => f.code === 'ip-dup')).toHaveLength(0);
  });

  it('18.2 : IP partagée sur eth0 → ip-dup conservé (pas de sur-exclusion)', () => {
    const a = inv({ vmid: 1, name: 'a', tags: ['x'], ips: ['192.168.1.50'], interfaces: [
      { name: 'eth0', mac: 'aa:bb:cc:dd:ee:01', ips: ['192.168.1.50'], ipv4: ['192.168.1.50'], ipv6: [] },
    ] });
    const b = inv({ vmid: 2, name: 'b', host: 'ep2', tags: ['x'], ips: ['192.168.1.50'], interfaces: [
      { name: 'eth0', mac: 'aa:bb:cc:dd:ee:02', ips: ['192.168.1.50'], ipv4: ['192.168.1.50'], ipv6: [] },
    ] });
    const res = invCompliance([a, b], { now: NOW });
    expect(res.get(a)?.find((f) => f.code === 'ip-dup')?.detail).toBe('b');
    expect(res.get(b)?.find((f) => f.code === 'ip-dup')?.detail).toBe('a');
  });

  it('18.2 : MAC docker0 identiques → pas de mac-dup ; MAC veth en double ignorées', () => {
    const a = inv({ vmid: 1, name: 'a', tags: ['x'], ips: ['10.0.0.1'], interfaces: [
      { name: 'eth0', mac: 'aa:bb:cc:dd:ee:01', ips: ['10.0.0.1'], ipv4: ['10.0.0.1'], ipv6: [] },
      { name: 'docker0', mac: '99:88:77:66:55:44', ips: [], ipv4: [], ipv6: [] },
    ] });
    const b = inv({ vmid: 2, name: 'b', host: 'ep2', tags: ['x'], ips: ['10.0.0.2'], interfaces: [
      { name: 'eth0', mac: 'aa:bb:cc:dd:ee:02', ips: ['10.0.0.2'], ipv4: ['10.0.0.2'], ipv6: [] },
      { name: 'docker0', mac: '99:88:77:66:55:44', ips: [], ipv4: [], ipv6: [] },
      { name: 'veth12ab', mac: '11:22:33:44:55:66', ips: [], ipv4: [], ipv6: [] },
    ] });
    const res = invCompliance([a, b], { now: NOW });
    expect((res.get(a) ?? []).filter((f) => f.code === 'mac-dup')).toHaveLength(0);
    expect((res.get(b) ?? []).filter((f) => f.code === 'mac-dup')).toHaveLength(0);
  });

  it('18.2 : repli v.ips quand interfaces vide (donnée agent partielle — non-régression)', () => {
    const a = inv({ vmid: 1, name: 'a', tags: ['x'], ips: ['10.0.0.5'], interfaces: [] });
    const b = inv({ vmid: 2, name: 'b', host: 'ep2', tags: ['x'], ips: ['10.0.0.5'], interfaces: [] });
    const res = invCompliance([a, b], { now: NOW });
    expect(res.get(a)?.find((f) => f.code === 'ip-dup')?.detail).toBe('b');
  });

  it('18.2 : isVirtualIface — préfixes docker/br-/veth/virbr/lxcbr/tun, insensible casse/espaces', () => {
    expect(isVirtualIface('docker0')).toBe(true);
    expect(isVirtualIface('br-a1b2c3')).toBe(true);
    expect(isVirtualIface('veth7f2a1b')).toBe(true);
    expect(isVirtualIface('virbr0')).toBe(true);
    expect(isVirtualIface('lxcbr0')).toBe(true);
    expect(isVirtualIface(' tun0 ')).toBe(true);
    expect(isVirtualIface('eth0')).toBe(false);
    expect(isVirtualIface('ens18')).toBe(false);
    expect(isVirtualIface('enp0s31f6')).toBe(false);
    expect(isVirtualIface('wlp2s0')).toBe(false);
  });

  it('invWorstSeverity : crit > warn > null', () => {
    expect(invWorstSeverity([])).toBeNull();
    expect(invWorstSeverity([{ code: 'unowned', severity: 'warn', detail: '', basis: 'known' }])).toBe('warn');
    expect(invWorstSeverity([
      { code: 'unowned', severity: 'warn', detail: '', basis: 'known' },
      { code: 'agent-down', severity: 'crit', detail: '', basis: 'known' },
    ])).toBe('crit');
  });
});

describe('invTotalDiskMb', () => {
  it('somme des disques, null si aucun', () => {
    expect(invTotalDiskMb(inv({ vmid: 1, name: 'a' }))).toBeNull();
    expect(invTotalDiskMb(inv({
      vmid: 2, name: 'b',
      disks: [
        { mountpoint: '/', dev: 'sda1', totalMb: 100, usedMb: 50, freeMb: 50, usedPct: 50 },
        { mountpoint: '/data', dev: 'sda2', totalMb: 200, usedMb: 100, freeMb: 100, usedPct: 50 },
      ],
    }))).toBe(300);
  });
});

describe('décodage famille OS', () => {
  it('osFamilyFromId : id QGA → famille', () => {
    expect(osFamilyFromId('ubuntu')).toBe('Linux/Unix');
    expect(osFamilyFromId('debian')).toBe('Linux/Unix');
    expect(osFamilyFromId('windows')).toBe('Windows');
    expect(osFamilyFromId(null)).toBe('Autre');
  });
  it('ostypeFamily : code config PVE → famille', () => {
    // codes courts QEMU
    expect(ostypeFamily('l26')).toBe('Linux/Unix');
    expect(ostypeFamily('w2k22')).toBe('Windows');
    expect(ostypeFamily('w11')).toBe('Windows');
    // noms de distro complets LXC
    expect(ostypeFamily('debian')).toBe('Linux/Unix');
    expect(ostypeFamily('ubuntu')).toBe('Linux/Unix');
    expect(ostypeFamily('windows')).toBe('Windows');
    expect(ostypeFamily('none')).toBe('Autre');
    expect(ostypeFamily(undefined)).toBe('Autre');
  });
  it('osDisplay : OS réel sinon distro (ostype) sinon famille', () => {
    expect(osDisplay({ osType: 'Linux/Unix', osPretty: 'Ubuntu 24.04 LTS' })).toBe('Ubuntu 24.04 LTS');
    expect(osDisplay({ osType: 'Linux/Unix', osPretty: 'Debian' })).toBe('Debian');
    expect(osDisplay({ osType: 'Linux/Unix', osPretty: null })).toBe('Linux/Unix');
  });
  it('osPrettyFromOstype : distro amicale (LXC) / null (code QEMU)', () => {
    expect(osPrettyFromOstype('debian')).toBe('Debian');
    expect(osPrettyFromOstype('ubuntu')).toBe('Ubuntu');
    expect(osPrettyFromOstype('linux')).toBe('Linux');
    expect(osPrettyFromOstype('w2k22')).toBe('Windows');
    expect(osPrettyFromOstype('l26')).toBeNull(); // code court → pas de distro connue
    expect(osPrettyFromOstype(undefined)).toBeNull();
  });
  it('archLabel : normalise amd64/x86_64/arm64', () => {
    expect(archLabel('amd64')).toBe('x86_64');
    expect(archLabel('x86_64')).toBe('x86_64');
    expect(archLabel('i386')).toBe('x86');
    expect(archLabel('aarch64')).toBe('arm64');
    expect(archLabel(null)).toBeNull();
  });
  it('fmtSize : unités Mo / Go / To', () => {
    expect(fmtSize(6)).toBe('6 Mo');
    expect(fmtSize(1073)).toBe('1.0 Go');
    expect(fmtSize(7606)).toBe('7.4 Go');
    expect(fmtSize(1466031)).toBe('1.40 To');
    expect(fmtSize(815781)).toBe('796.7 Go'); // sous le To → reste en Go
    expect(fmtSize(1048576)).toBe('1.00 To');
  });
  it('18.3 : fmtSize locale — en → MB/GB/TB, défaut/fr inchangés, préfixe en-* toléré', () => {
    expect(fmtSize(6, 'en')).toBe('6 MB');
    expect(fmtSize(1073, 'en')).toBe('1.0 GB');
    expect(fmtSize(1466031, 'en')).toBe('1.40 TB');
    expect(fmtSize(6, 'en-US')).toBe('6 MB'); // préfixe « en » → libellés SI
    expect(fmtSize(6, 'en-GB')).toBe('6 MB');
    expect(fmtSize(6, 'fr')).toBe('6 Mo');
    expect(fmtSize(6, 'fr-FR')).toBe('6 Mo');
    expect(fmtSize(6)).toBe('6 Mo'); // défaut = historique (add-only)
    expect(fmtSize(6, undefined)).toBe('6 Mo');
  });
});

describe('filterInvRows', () => {
  const vms = [
    inv({ vmid: 100, name: 'web', node: 'n1', status: 'running', ips: ['10.0.0.10'], tags: ['prod'] }),
    inv({ vmid: 101, name: 'db', node: 'n2', status: 'stopped', type: 'lxc' }),
    inv({ vmid: 200, name: 'mail', node: 'n1', status: 'running', cpuPct: 90, ramUsedMb: 8000 }),
  ];
  it('filtre par statut', () => {
    expect(filterInvRows(vms, { ...DEFAULT_INV_FILTER, status: 'running' }).map((v) => v.vmid)).toEqual([100, 200]);
  });
  it('filtre par type', () => {
    expect(filterInvRows(vms, { ...DEFAULT_INV_FILTER, type: 'lxc' }).map((v) => v.vmid)).toEqual([101]);
  });
  it('recherche globale sur nom/ip/tag', () => {
    expect(filterInvRows(vms, { ...DEFAULT_INV_FILTER, search: '10.0.0.10' }).map((v) => v.vmid)).toEqual([100]);
    expect(filterInvRows(vms, { ...DEFAULT_INV_FILTER, search: 'prod' }).map((v) => v.vmid)).toEqual([100]);
  });
  it('plage CPU', () => {
    expect(filterInvRows(vms, { ...DEFAULT_INV_FILTER, cpuMin: 50 }).map((v) => v.vmid)).toEqual([200]);
  });
  it('INV-C C2 : invSearchHay couvre tous les champs de la recherche globale', () => {
    const hay = invSearchHay(vms[0]);
    for (const field of [vms[0].name, String(vms[0].vmid), vms[0].node, vms[0].type, vms[0].status, ...vms[0].ips, ...vms[0].tags]) {
      expect(hay).toContain(String(field).toLowerCase());
    }
    expect(hay).toBe(hay.toLowerCase()); // normalisée minuscules
  });
  it('INV-C C2 : index fourni = résultat IDENTIQUE sans index (même filtrage)', () => {
    const index = new Map(vms.map((v) => [v, invSearchHay(v)]));
    for (const f of [
      { ...DEFAULT_INV_FILTER, search: 'prod' },
      { ...DEFAULT_INV_FILTER, search: '10.0.0.10' },
      { ...DEFAULT_INV_FILTER, search: 'n2', node: 'n2' },
      { ...DEFAULT_INV_FILTER, search: 'zzz-introuvable' },
    ]) {
      expect(filterInvRows(vms, f, index)).toEqual(filterInvRows(vms, f));
    }
  });
  it('INV-B F6 : borne posée + valeur null → exclue (inconnu ne satisfait pas la borne)', () => {
    // 1 = data inconnue (null) ; 2 = data présente. Avant INV-B (?? 0) : 1 passait
    // un « max » à tort (0 ≤ max) et échouait un « min » sans raison explicite.
    const rows = [
      inv({ vmid: 1, name: 'a', cpuPct: null, ramUsedMb: null, disks: [] }),
      inv({ vmid: 2, name: 'b', cpuPct: 20, ramUsedMb: 1024, disks: [] }),
    ];
    expect(filterInvRows(rows, { ...DEFAULT_INV_FILTER, cpuMax: 50 }).map((v) => v.vmid)).toEqual([2]);
    expect(filterInvRows(rows, { ...DEFAULT_INV_FILTER, cpuMin: 1 }).map((v) => v.vmid)).toEqual([2]);
    expect(filterInvRows(rows, { ...DEFAULT_INV_FILTER, ramMin: 512 }).map((v) => v.vmid)).toEqual([2]);
    // disque : aucune data (null) → exclue dès qu'une borne disque est posée
    expect(filterInvRows(rows, { ...DEFAULT_INV_FILTER, diskMax: 100_000 }).map((v) => v.vmid)).toEqual([]);
    // Sans borne : null neutre → les deux VMs passent.
    expect(filterInvRows(rows, DEFAULT_INV_FILTER).map((v) => v.vmid)).toEqual([1, 2]);
  });
  it('filtre par état de l’agent (actif / inactif / n-a)', () => {
    const rows = [
      inv({ vmid: 1, name: 'ok', agentActive: true }),
      inv({ vmid: 2, name: 'down', agentActive: false }),
      inv({ vmid: 3, name: 'na', type: 'lxc', agentActive: null }),
    ];
    expect(filterInvRows(rows, { ...DEFAULT_INV_FILTER, agent: 'active' }).map((v) => v.vmid)).toEqual([1]);
    expect(filterInvRows(rows, { ...DEFAULT_INV_FILTER, agent: 'down' }).map((v) => v.vmid)).toEqual([2]);
    expect(filterInvRows(rows, { ...DEFAULT_INV_FILTER, agent: 'na' }).map((v) => v.vmid)).toEqual([3]);
  });
});

describe('sortInvRows', () => {
  const vms = [
    inv({ vmid: 1, name: 'c', cpuPct: 50 }),
    inv({ vmid: 2, name: 'a', cpuPct: 10 }),
    inv({ vmid: 3, name: 'b', cpuPct: 90 }),
  ];
  it('tri cpuPct décroissant', () => {
    expect(sortInvRows(vms, 'cpuPct', 'desc').map((v) => v.vmid)).toEqual([3, 1, 2]);
  });
  it('tri nom croissant', () => {
    expect(sortInvRows(vms, 'name', 'asc').map((v) => v.name)).toEqual(['a', 'b', 'c']);
  });
  it('nulls last sur cpuPct', () => {
    const withNull = [...vms, inv({ vmid: 9, name: 'null', cpuPct: null })];
    expect(sortInvRows(withNull, 'cpuPct', 'asc').map((v) => v.vmid)).toEqual([2, 1, 3, 9]);
  });
  it('agentActive : inactif (critique) d’abord en asc, nulls last dans les deux sens', () => {
    const rows = [
      inv({ vmid: 1, name: 'ok', agentActive: true }),
      inv({ vmid: 2, name: 'down', agentActive: false }),
      inv({ vmid: 3, name: 'na', agentActive: null }),
    ];
    expect(sortInvRows(rows, 'agentActive', 'asc').map((v) => v.vmid)).toEqual([2, 1, 3]);
    expect(sortInvRows(rows, 'agentActive', 'desc').map((v) => v.vmid)).toEqual([1, 2, 3]);
  });
});

describe('invSummary', () => {
  it('agrège RAM/CPU/états', () => {
    const s = invSummary([
      inv({ vmid: 1, name: 'a', status: 'running', ramUsedMb: 1000, cpuPct: 10 }),
      inv({ vmid: 2, name: 'b', status: 'stopped', ramUsedMb: 2000, cpuPct: null }),
    ]);
    expect(s.total).toBe(2);
    expect(s.running).toBe(1);
    expect(s.stopped).toBe(1);
    expect(s.ramUsedMb).toBe(3000);
    expect(s.cpuPctAvg).toBe(10); // moyenne sur les VMs avec cpu défini
  });
  it('agentOk = nombre de VMs dont l’agent invité est actif (null exclu)', () => {
    const s = invSummary([
      inv({ vmid: 1, name: 'a', agentActive: true }),
      inv({ vmid: 2, name: 'b', agentActive: false }),
      inv({ vmid: 3, name: 'c', type: 'lxc', agentActive: null }),
    ]);
    expect(s.agentOk).toBe(1);
  });
});

describe('exports', () => {
  const vms = [inv({ vmid: 100, name: 'web', hostname: 'web-01', tags: ['prod'], notes: 'Serveur web' })];
  it('CSV a un BOM + séparateur ; + multi | + nom d\'hôte', () => {
    const csv = invToCsv(vms);
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    expect(csv).toContain('Nom;Nom d\'hôte;VMID;Host');
    // S5.4 : cellules via csvCell — quoting UNIQUEMENT si nécessaire (fin de
    // l'encadlement systématique) ; contenu identique, + neutralisation formules.
    expect(csv).toContain('web;web-01;100;');
    expect(csv).toContain(';prod;');
  });
  it('CSV S5.4 : neutralisation des formules (INV-A E3)', () => {
    const csv = invToCsv([inv({ vmid: 101, name: '=cmd|A', notes: '+danger', tags: ['@x'] })]);
    expect(csv).toContain("'=cmd|A");
    expect(csv).toContain("'+danger");
    expect(csv).toContain("'@x");
  });
  it('CSV E2 : décimales FR (virgule) + cellules numériques vides si null', () => {
    const csv = invToCsv([inv({ vmid: 1, name: 'a', cpuPct: 94.6, ramUsedMb: 7749.5, uptimeS: 1063236 })]);
    expect(csv).toContain(';94,6;');
    expect(csv).toContain(';7749,5;');
    expect(csv).toContain(';1063236;');
    // colonnes numériques null → VIDE (plus de N/A) ; texte → N/A préservé
    const nullCsv = invToCsv([inv({ vmid: 2, name: 'b', cpuPct: null, ramAllocMb: null, ramUsedMb: null, ramUsedPct: null, uptimeS: null })]);
    const header = nullCsv.split('\r\n')[0].split(';');
    const row = nullCsv.split('\r\n')[1].split(';');
    const col = (name: string): string => row[header.indexOf(name)];
    expect(col('CPU (%)')).toBe('');
    expect(col('RAM all. (Mo)')).toBe('');
    expect(col('RAM used (Mo)')).toBe('');
    expect(col('RAM (%)')).toBe('');
    expect(col('Uptime (s)')).toBe('');
    expect(col('Disques')).toBe('N/A');
  });
  it('CSV E4 : colonne Agent (actif/inactif/N/A) + nom d\'endpoint', () => {
    const csv = invToCsv(
      [inv({ vmid: 1, name: 'a', agentActive: true }), inv({ vmid: 2, name: 'b', agentActive: false }), inv({ vmid: 3, name: 'c', agentActive: null })],
      { endpointNames: { ep1: 'Mon Parc' } },
    );
    const lines = csv.split('\r\n');
    expect(lines[0]).toContain('État;Agent PVE;OS');
    expect(lines[1]).toContain(';Mon Parc;');
    expect(lines[1]).toContain('running;actif;');
    expect(lines[2]).toContain('running;inactif;');
    expect(lines[3]).toContain('running;N/A;');
  });
  it('fmtUptime : j/h/m/s + N/A (INV-A E10)', () => {
    expect(fmtUptime(1063236)).toBe('12 j 07 h 20 m'); // 12 j 07 h 20 m 36 s
    expect(fmtUptime(5 * 3600 + 33 * 60 + 12)).toBe('05 h 33 m');
    expect(fmtUptime(125)).toBe('2 m 05 s');
    expect(fmtUptime(42)).toBe('42 s');
    expect(fmtUptime(null)).toBe('N/A');
    expect(fmtUptime(-5)).toBe('N/A');
  });
  it('CSV/TXT E10 : uptime lisible (colonne texte / ligne détail)', () => {
    const csv = invToCsv([inv({ vmid: 1, name: 'a', uptimeS: 1063236 })]);
    expect(csv.split('\r\n')[0]).toContain('Uptime (s);Uptime;Disques');
    expect(csv).toContain(';1063236;12 j 07 h 20 m;');
    const txt = invToTxt([inv({ vmid: 1, name: 'a', uptimeS: 1063236 })]);
    expect(txt).toContain('Uptime   : 12 j 07 h 20 m');
  });
  it('INV_COLUMNS (E4 lot 2 + INV-F3.3) : 25 colonnes, ordre figé, conformité en FIN', () => {
    const keys = INV_COLUMNS.map((c) => c.key);
    expect(keys).toHaveLength(25);
    // INV-F3.3 : conformité AJOUTÉE EN FIN (rétro-compat — aucune colonne déplacée).
    expect(keys[keys.length - 1]).toBe('compliance');
    expect(keys.slice(0, 9)).toEqual(['name', 'hostname', 'vmid', 'host', 'node', 'type', 'status', 'agentActive', 'osType']);
    expect(keys).toContain('osKernel');
    expect(keys).toContain('osArch');
    expect(keys).toContain('uptimeText');
    // la colonne Host utilise le NOM d'endpoint via le ctx
    const host = INV_COLUMNS.find((c) => c.key === 'host')!;
    expect(host.get(inv({ vmid: 1, name: 'a', host: 'ep1' }), { endpointNames: { ep1: 'Mon Parc' } })).toBe('Mon Parc');
    expect(host.get(inv({ vmid: 1, name: 'a', host: 'epX' }), {})).toBe('epX'); // repli id
    // colonne uptime texte = fmtUptime
    const upText = INV_COLUMNS.find((c) => c.key === 'uptimeText')!;
    expect(upText.get(inv({ vmid: 1, name: 'a', uptimeS: 1063236 }), {})).toBe('12 j 07 h 20 m');
    // chaque colonne a un labelKey pxinv.col.* et des libellés fr/en
    for (const c of INV_COLUMNS) {
      expect(c.labelKey).toMatch(/^pxinv\.col\./);
      expect(c.label.fr).toBeTruthy();
      expect(c.label.en).toBeTruthy();
    }
  });
  it('CSV E4 lot 2 : en-tête = libellés fr de INV_COLUMNS (Agent PVE)', () => {
    const csv = invToCsv([inv({ vmid: 1, name: 'a' })]);
    expect(csv.split('\r\n')[0]).toBe('\ufeff' + INV_COLUMNS.map((c) => c.label.fr).join(';'));
  });
  it('CSV E7 lot 2 : locale EN — « , » séparateur, point décimal, yes/active, en-têtes EN', () => {
    const csv = invToCsv(
      [inv({ vmid: 1, name: 'a', cpuPct: 94.6, ramUsedMb: 7749.5, agentActive: true, template: true, uptimeS: 100 })],
      { locale: 'en', endpointNames: { ep1: 'Mon Parc' } },
    );
    const [header, row] = csv.split('\r\n');
    expect(header.startsWith('\ufeffName,Hostname,VMID,Host,Node,Type,Status,PVE agent,')).toBe(true);
    expect(header).toContain('CPU (cores)');
    expect(row).toContain(',94.6,'); // décimale à POINT
    expect(row).toContain(',active,'); // agent localisé
    // template localisé, suivi de la colonne conformité (FIN) — vide sans ctx.compliance
    expect(row.endsWith(',yes,')).toBe(true);
    expect(row).not.toContain(';'); // séparateur exclusif « , »
  });
  it('CSV E7 lot 2 : locale par défaut FR + labels i18n prioritaires', () => {
    const csv = invToCsv([inv({ vmid: 1, name: 'a', cpuPct: 94.6 })], { labels: { 'pxinv.col.name': 'Machine' } });
    expect(csv.split('\r\n')[0]).toContain('\ufeffMachine;');
    expect(csv).toContain(';94,6;'); // décimale à VIRGULE (défaut FR)
  });
  it('JSON est une enveloppe + lignes hiérarchiques (+ hostname)', () => {
    const parsed = JSON.parse(invToJson(vms));
    expect(Array.isArray(parsed.rows)).toBe(true);
    expect(parsed.rows[0].cpu.cores).toBe(4);
    expect(parsed.rows[0].tags).toEqual(['prod']);
    expect(parsed.rows[0].hostname).toBe('web-01');
    expect(parsed.rows[0].os.name).toBe('Ubuntu 24.04 LTS');
  });
  it('INV-F1.1 : le CSV suit le choix des colonnes (conformité toujours en FIN)', () => {
    const csv = invToCsv([inv({ vmid: 1, name: 'a' })], { columns: ['name', 'vmid', 'node'] });
    const [header] = csv.split('\r\n');
    // sous-ensemble choisi (ordre INV_COLUMNS) + conformité en FIN — rien d'autre.
    expect(header).toBe('\ufeffNom;VMID;Nœud;Problèmes');
    // sans `columns` : toutes les colonnes (comportement historique).
    const full = invToCsv([inv({ vmid: 1, name: 'a' })]).split('\r\n')[0];
    expect(full.startsWith('\ufeffNom;Nom d\'hôte;VMID;')).toBe(true);
    expect(full.endsWith(';Template;Problèmes')).toBe(true);
    // clé inconnue ignorée ; TXT/JSON non concernés (structure figée).
    const csv2 = invToCsv([inv({ vmid: 1, name: 'a' })], { columns: ['name', 'inexistant'] });
    expect(csv2.split('\r\n')[0]).toBe('\ufeffNom;Problèmes');
    expect(invToTxt([inv({ vmid: 1, name: 'a' })], { columns: ['name'] })).toContain('VMID');
    expect(JSON.parse(invToJson([inv({ vmid: 1, name: 'a' })], { columns: ['name'] })).rows[0].vmid).toBe(1);
  });
  it('INV-F4.3 : exports groupés — TXT blocs + Sous-total, CSV colonne Groupement en PREMIÈRE (non filtrable), JSON écho', () => {
    const vms = [
      inv({ vmid: 1, name: 'a', tags: ['prod'] }),
      inv({ vmid: 2, name: 'b', tags: [] }),
    ];
    // TXT : « Groupé par » + blocs `== … ==` + lignes Sous-total (sans-tag en dernier).
    const txt = invToTxt(vms, { group: 'tag' });
    expect(txt).toContain('Groupé par : tag');
    expect(txt.indexOf('== prod (1) ==')).toBeLessThan(txt.indexOf('== Sans tag (1) =='));
    expect(txt).toContain('Sous-total : 1 VM(s)');
    expect(txt).toContain('[1] a');
    // récap plat conservé (VMID/Nom présents dans le tableau)
    expect(txt).toContain('VMID');
    // TXT sans groupement : inchangé (pas de blocs ni Sous-total).
    const flatTxt = invToTxt(vms);
    expect(flatTxt).not.toContain('Sous-total');
    expect(flatTxt).not.toMatch(/^== /m); // pas d'en-têtes de groupe (le `===` du récap est une ligne pleine)
    // CSV : colonne « Groupement » en PREMIÈRE, valeur par ligne, TOUJOURS présente
    // même avec opts.columns (principe d'audit) ; conformité en FIN.
    const csv = invToCsv(vms, { group: 'tag', columns: ['name'] });
    const [header, line1, line2] = csv.split('\r\n');
    expect(header).toBe('\ufeffGroupement;Nom;Problèmes');
    expect(line1).toBe('prod;a;');
    expect(line2).toBe('Sans tag;b;');
    // multi-tags : groupes joints par « | »
    const multi = invToCsv([inv({ vmid: 3, name: 'c', tags: ['prod', 'critical'] })], { group: 'tag' }).split('\r\n')[1];
    expect(multi.startsWith('critical | prod;')).toBe(true);
    // CSV sans groupement : en-tête historique (pas de colonne Groupement).
    expect(invToCsv(vms).split('\r\n')[0].startsWith('\ufeffNom;')).toBe(true);
    // JSON : écho groupBy (null sans option), rows plates.
    expect(JSON.parse(invToJson(vms, { group: 'endpoint' })).groupBy).toBe('endpoint');
    expect(JSON.parse(invToJson(vms)).groupBy).toBeNull();
  });
  it('INV-F3.3 : exports portent les findings (CSV colonne FIN, JSON findings, TXT ligne)', () => {
    const a = inv({ vmid: 1, name: 'a', osPretty: 'Ubuntu 20.04 LTS', tags: ['x'] });
    const b = inv({ vmid: 2, name: 'b', osPretty: 'Ubuntu 24.04 LTS', tags: ['x'] });
    const NOW = Date.parse('2026-12-17T12:00:00Z');
    const compliance = invCompliance([a, b], { now: NOW });
    // CSV : en-tête « Problèmes » en FIN + cellule codes (détail entre parenthèses).
    const csv = invToCsv([a, b], { compliance });
    const [header, rowA, rowB] = csv.split('\r\n');
    expect(header.endsWith('Problèmes')).toBe(true);
    expect(rowA).toContain('os-eol (2025-04-30)'); // Ubuntu 20.04 → EOL 2025-04-30
    expect(rowB.endsWith(';')).toBe(true); // machine propre → cellule FIN vide
    // JSON : findings par ligne (code/severity/basis), [] si propre.
    const rows = JSON.parse(invToJson([a, b], { compliance })).rows;
    expect(rows[0].findings).toEqual([expect.objectContaining({ code: 'os-eol', severity: 'crit' })]);
    expect(rows[1].findings).toEqual([]);
    // TXT : ligne « Conformité : ⚠ … » uniquement pour la machine concernée.
    const txt = invToTxt([a, b], { compliance });
    expect(txt).toContain('Conformité : ⚠ os-eol (2025-04-30)');
    // Sans compliance (appel hérité) : CSV colonne FIN vide / JSON findings [] — inchangé.
    const csvLegacy = invToCsv([a]);
    expect(csvLegacy.split('\r\n')[1].endsWith(';')).toBe(true);
    expect(JSON.parse(invToJson([a])).rows[0].findings).toEqual([]);
  });
  it('JSON E8 lot 2 : enveloppe auditable (generatedAt, locale, filters, sort, count, endpoints)', () => {
    const env = JSON.parse(invToJson(vms, {
      generatedAt: Date.UTC(2026, 11, 17, 12, 30),
      locale: 'en',
      filters: { ...DEFAULT_INV_FILTER, node: 'n1' },
      sort: { key: 'vmid', dir: 'asc' },
      endpointNames: { ep1: 'Mon Parc' },
    }));
    expect(env.generatedAt).toBe(new Date(Date.UTC(2026, 11, 17, 12, 30)).toISOString());
    expect(env.locale).toBe('en');
    expect(env.filters.node).toBe('n1');
    expect(env.sort).toEqual({ key: 'vmid', dir: 'asc' });
    expect(env.count).toBe(env.rows.length);
    expect(env.endpoints).toEqual([{ id: 'ep1', name: 'Mon Parc' }]);
  });
  it('invToFormat propage opts aux 3 formats (E8 : json sinon enveloppe vidée)', () => {
    const v = [inv({ vmid: 1, name: 'a', host: 'ep1' })];
    const opts = { generatedAt: Date.UTC(2026, 11, 17, 12, 0), sort: { key: 'vmid' as const, dir: 'asc' as const }, endpointNames: { ep1: 'Mon Parc' } };
    const env = JSON.parse(invToFormat('json', v, opts));
    expect(env.generatedAt).toBe(new Date(Date.UTC(2026, 11, 17, 12, 0)).toISOString());
    expect(env.sort).toEqual({ key: 'vmid', dir: 'asc' });
    expect(env.rows[0].endpointName).toBe('Mon Parc');
    const txt = invToFormat('txt', v, { ...opts, filters: { ...DEFAULT_INV_FILTER, node: 'n1' } });
    expect(txt).toContain('nœud=n1');
  });
  it('JSON E8 lot 2 : lignes += agentActive + endpointName ; clés existantes conservées (compat)', () => {
    const env = JSON.parse(invToJson([inv({ vmid: 1, name: 'a', host: 'ep1', agentActive: true })], { endpointNames: { ep1: 'Mon Parc' } }));
    const r = env.rows[0];
    expect(r.agentActive).toBe(true);
    expect(r.endpointName).toBe('Mon Parc');
    expect(r.os.name).toBe('Ubuntu 24.04 LTS');
    expect(r.cpu.cores).toBe(4);
    expect(r.ram.used_pct).toBe(50);
    expect(r.uptime_s).toBe(1000);
    expect(r.hostname).toBeNull();
    expect(r.disks).toEqual([]);
    expect(r.interfaces).toEqual([]);
  });
  it('TXT E5 lot 2 : ordre reçu respecté (pas de retri) + alignement + troncature', () => {
    const long = 'x'.repeat(60);
    const txt = invToTxt([
      inv({ vmid: 200, name: long, node: 'zz', type: 'lxc', status: 'stopped' }),
      inv({ vmid: 100, name: 'aa', node: 'aa', type: 'qemu', status: 'running' }),
    ]);
    const lines = txt.split('\n');
    // ordre reçu : vmid 200 AVANT vmid 100 (le tri écran est amont)
    const i200 = lines.findIndex((l) => l.includes('200'));
    const i100 = lines.findIndex((l) => l.includes('100'));
    expect(i200).toBeGreaterThan(-1);
    expect(i200).toBeLessThan(i100);
    // toutes les lignes du tableau récap font la même longueur (padEnd, pas de trim)
    const rule = lines.find((l) => l.startsWith('===='))!;
    const dash = lines.find((l) => l.startsWith('----'))!;
    const di = lines.indexOf(dash);
    const tableRows = [lines[di - 1], lines[di + 1], lines[di + 2]]; // en-tête + 2 lignes de données
    expect(new Set(tableRows.map((l) => l.length)).size).toBe(1);
    expect(tableRows[0].length).toBe(rule.length);
    // troncature au-delà de 48 dans la TABLE récap (le bloc détail garde le nom entier)
    const row200 = lines[di + 1];
    expect(row200).toContain('…');
    expect(row200).not.toContain(long);
    expect(txt).toContain(long); // détail complet conservé
  });
  it('TXT E5 lot 2 : tête = date + portée + filtres ; invFilterSummary', () => {
    const txt = invToTxt([inv({ vmid: 1, name: 'a' })], {
      generatedAt: Date.UTC(2026, 11, 17, 12, 30),
      scope: { shown: 3, total: 11 },
      filters: { ...DEFAULT_INV_FILTER, node: 'n1', type: 'qemu', search: 'foo' },
    });
    expect(txt.split('\n')[1]).toContain('Généré le');
    expect(txt.split('\n')[1]).toContain('3/11 VM(s)');
    expect(txt.split('\n')[1]).toContain('recherche=« foo »');
    expect(txt.split('\n')[1]).toContain('nœud=n1');
    expect(txt.split('\n')[1]).toContain('type=qemu');
    expect(invFilterSummary(DEFAULT_INV_FILTER)).toBe('');
    expect(invFilterSummary({ ...DEFAULT_INV_FILTER, cpuMin: 5, cpuMax: 50 })).toBe('cpu%=[5…50]');
  });
  it('TXT/CSV E6 lot 2 : disque à taille inconnue → N/A (jamais 0/0Mo)', () => {
    const v = inv({ vmid: 1, name: 'a', disks: [{ mountpoint: '/', dev: null, totalMb: null, usedMb: null, freeMb: null, usedPct: null }] });
    const csv = invToCsv([v]);
    expect(csv).toContain('/ N/A'); // colonne Disques = « / N/A » au lieu de « / 0/0Mo (0%) »
    expect(csv).not.toContain('0/0Mo');
    const txt = invToTxt([v]);
    expect(txt).toMatch(/^ {7}\/ {12}N\/A/m); // bloc détail : « / » paddé 12 + « N/A »
    expect(txt).not.toContain('0 Mo / 0 Mo');
  });
  it('TXT a un en-tête + bloc par VM (+ hôte)', () => {
    const txt = invToTxt(vms);
    expect(txt).toContain('INVENTAIRE PROXMOX — 1 VM(s)');
    expect(txt).toContain('[100] web');
    expect(txt).toContain('Hôte     : web-01');
  });
});

describe('invToSpreadsheetML (58b INV-F2, plan 58 — .xls SpreadsheetML 2003)', () => {
  it('structure : déclaration XML + mso-application + Workbook/Worksheet/Table + en-têtes', () => {
    const xml = invToSpreadsheetML([inv({ vmid: 101, name: 'web' })]);
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    expect(xml).toContain('<?mso-application progid="Excel.Sheet"?>');
    expect(xml).toContain('<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"');
    expect(xml).toContain('<Worksheet ss:Name="Inventaire"><Table>');
    const firstRow = xml.match(/<Row>(.*?)<\/Row>/)![1];
    expect(firstRow).toContain('>Nom<');
    expect(firstRow).toContain('>VMID<');
  });

  it('cellules ss:Type="String" (formules neutralisées structurellement) + échappement XML', () => {
    const xml = invToSpreadsheetML([inv({ vmid: 1, name: '=cmd|A', notes: '<&">' })]);
    expect(xml).toContain('ss:Type="String"');
    expect(xml).not.toContain('<Formula');
    expect(xml).toContain('=cmd|A'); // texte littéral, SANS préfixe d'apostrophe
    expect(xml).toContain('&lt;&amp;&quot;&gt;');
  });

  it('WYSIWYG : opts.columns suivi + colonne Groupement en première (conformité en FIN)', () => {
    const cols = ['name'];
    const xml = invToSpreadsheetML([inv({ vmid: 1, name: 'a', tags: ['t1'] })], { columns: cols, group: 'tag' });
    const expected = INV_COLUMNS.filter((c) => c.key === 'compliance' || cols.includes(c.key)).length + 1;
    const firstRow = xml.match(/<Row>(.*?)<\/Row>/)![1];
    const cells = firstRow.match(/<Cell ss:Type="String">/g) ?? [];
    expect(cells).toHaveLength(expected);
    expect(firstRow.indexOf('Groupement')).toBeLessThan(firstRow.indexOf('>Nom<'));
  });

  it('invToFormat dispatche xls → SpreadsheetML', () => {
    const xml = invToFormat('xls', [inv({ vmid: 1, name: 'a' })]);
    expect(xml).toContain('<Workbook');
  });
});
