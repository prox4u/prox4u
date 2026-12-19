import { describe, expect, it } from 'vitest';
import { buildNodeMatrixModel, type NodeMatrixModel } from './node-matrix.js';
import type { EndpointSnapshot, NodeHealth, VmSummary } from './types.js';

/** Nœud minimal (seuls les champs lus par la matrice importent). */
function node(name: string, over: Partial<NodeHealth> = {}): NodeHealth {
  return {
    node: name,
    online: true,
    siteId: null,
    cpuPct: 10,
    ramPct: 20,
    diskPct: 30,
    uptimeSec: 1000,
    severity: 'ok',
    cpus: 4,
    memUsedBytes: null,
    memTotalBytes: null,
    rootfsUsedBytes: null,
    rootfsTotalBytes: null,
    loadavg: null,
    cpuAllocCores: 0,
    ramAllocBytes: 0,
    ...over,
  };
}

function vm(nodeName: string, status: VmSummary['status'] = 'running'): VmSummary {
  return { vmid: 100, name: `vm-${nodeName}`, type: 'qemu', status, node: nodeName, cpuPct: 0, memBytes: 0 } as VmSummary;
}

function ep(id: string, name: string, nodes: NodeHealth[], vms: VmSummary[] = []): EndpointSnapshot {
  return {
    id,
    name,
    ok: true,
    snapshot: { nodes, vms },
  } as unknown as EndpointSnapshot;
}

describe('buildNodeMatrixModel', () => {
  it('regroupe par IDENTIFIANT (deux clusters même nom ≠ fusion — OVW-A3)', () => {
    const m = buildNodeMatrixModel([
      ep('ep-a', 'Lab', [node('n1')]),
      ep('ep-b', 'Lab', [node('n2')]),
    ]);
    expect(m.groups).toHaveLength(2);
    expect(m.groups.map((g) => g.endpointId)).toEqual(['ep-a', 'ep-b']);
  });

  it('ordre des groupes déterministe (nom de cluster)', () => {
    const m = buildNodeMatrixModel([
      ep('ep-z', 'Zeta', [node('n1')]),
      ep('ep-a', 'Alpha', [node('n2')]),
    ]);
    expect(m.groups.map((g) => g.endpointName)).toEqual(['Alpha', 'Zeta']);
  });

  it('nœuds triés par nom au sein du groupe (défaut)', () => {
    const m = buildNodeMatrixModel([ep('ep', 'C', [node('zebra'), node('alpha'), node('mid')])]);
    expect(m.groups[0].rows.map((r) => r.node.node)).toEqual(['alpha', 'mid', 'zebra']);
  });

  it('ignore les endpoints sans snapshot et les clusters sans nœud', () => {
    const noSnap = { id: 'x', name: 'X', ok: false, snapshot: null } as unknown as EndpointSnapshot;
    const empty = ep('e', 'Empty', []);
    const ok = ep('o', 'Ok', [node('n1')]);
    const m = buildNodeMatrixModel([noSnap, empty, ok]);
    expect(m.groups).toHaveLength(1);
    expect(m.groups[0].endpointId).toBe('o');
  });

  it('agrégats : en ligne/total, CPU/RAM moyens (nœuds EN LIGNE), alertes, santé pire', () => {
    const m = buildNodeMatrixModel([
      ep('ep', 'C', [
        node('a', { online: true, cpuPct: 20, ramPct: 40, severity: 'ok' }),
        node('b', { online: true, cpuPct: 60, ramPct: 80, severity: 'warn' }),
        node('c', { online: false, cpuPct: 0, ramPct: 0, severity: 'crit' }),
      ]),
    ]);
    const g = m.groups[0];
    expect(g.onlineCount).toBe(2);
    expect(g.totalCount).toBe(3);
    expect(g.avgCpuPct).toBe(40); // (20+60)/2 — le hors ligne est exclu
    expect(g.avgRamPct).toBe(60); // (40+80)/2
    expect(g.alertCount).toBe(2); // b (warn) + c (hors ligne/crit)
    expect(g.health).toBe('crit'); // un hors ligne → crit
  });

  it('moyennes null si aucun nœud en ligne ; santé ok/warn sinon', () => {
    const down = buildNodeMatrixModel([ep('ep', 'C', [node('a', { online: false, severity: 'crit' })])]);
    expect(down.groups[0].avgCpuPct).toBeNull();
    expect(down.groups[0].avgRamPct).toBeNull();
    expect(down.groups[0].health).toBe('crit');

    const warn = buildNodeMatrixModel([ep('ep', 'C', [node('a', { severity: 'warn' }), node('b')])]);
    expect(warn.groups[0].health).toBe('warn');
    expect(warn.groups[0].alertCount).toBe(1);

    const healthy = buildNodeMatrixModel([ep('ep', 'C', [node('a'), node('b')])]);
    expect(healthy.groups[0].health).toBe('ok');
    expect(healthy.groups[0].alertCount).toBe(0);
  });

  it('VMs : running/total par nœud', () => {
    const m = buildNodeMatrixModel([
      ep('ep', 'C', [node('a'), node('b')], [vm('a'), vm('a', 'stopped'), vm('b')]),
    ]);
    const byNode = Object.fromEntries(m.groups[0].rows.map((r) => [r.node.node, r]));
    expect(byNode.a.vmsRunning).toBe(1);
    expect(byNode.a.vmsTotal).toBe(2);
    expect(byNode.b.vmsRunning).toBe(1);
    expect(byNode.b.vmsTotal).toBe(1);
  });

  it('filtre search : sous-chaîne insensible à la casse ; groupe vidé omis', () => {
    const eps = [ep('ep', 'C', [node('ProxSite1'), node('proxmox'), node('other')])];
    const m = buildNodeMatrixModel(eps, { search: 'PRO' });
    expect(m.groups[0].rows.map((r) => r.node.node).sort()).toEqual(['ProxSite1', 'proxmox']);
    // Les agrégats de l'en-tête décrivent TOUJOURS le cluster (avant filtres).
    expect(m.groups[0].totalCount).toBe(3);

    const none = buildNodeMatrixModel(eps, { search: 'zzz' });
    expect(none.groups).toHaveLength(0);
  });

  it('filtre alertsOnly : garde sévérité != ok OU hors ligne', () => {
    const m = buildNodeMatrixModel([
      ep('ep', 'C', [
        node('ok1'),
        node('warn1', { severity: 'warn' }),
        node('down', { online: false, severity: 'ok' }), // hors ligne même sévérité ok → alerte
      ]),
    ], { alertsOnly: true });
    expect(m.groups[0].rows.map((r) => r.node.node).sort()).toEqual(['down', 'warn1']);
    expect(m.groups[0].alertCount).toBe(2); // en-tête : tous les nœuds du cluster
  });

  it('tri par colonne DANS les groupes (D1) — les clusters restent séparés', () => {
    const eps = [
      ep('ep1', 'Un', [node('u1', { cpuPct: 10 }), node('u2', { cpuPct: 90 })]),
      ep('ep2', 'Deux', [node('d1', { cpuPct: 50 }), node('d2', { cpuPct: 30 })]),
    ];
    const m = buildNodeMatrixModel(eps, { sort: { key: 'cpu', dir: 'desc' } });
    // Groupes intacts, ordre = nom de cluster ('Deux' < 'Un') — le tri ne les touche pas.
    expect(m.groups.map((g) => g.endpointName)).toEqual(['Deux', 'Un']);
    expect(m.groups[0].rows.map((r) => r.node.node)).toEqual(['d1', 'd2']); // trié dans le groupe
    expect(m.groups[1].rows.map((r) => r.node.node)).toEqual(['u2', 'u1']);
  });

  it('tri state : desc = problèmes d’abord (hors ligne en tête), asc = sains d’abord', () => {
    const eps = [
      ep('ep', 'C', [
        node('healthy'),
        node('warned', { severity: 'warn' }),
        node('critical', { severity: 'crit' }),
        node('offline', { online: false }),
      ]),
    ];
    const desc = buildNodeMatrixModel(eps, { sort: { key: 'state', dir: 'desc' } });
    expect(desc.groups[0].rows.map((r) => r.node.node)).toEqual(['offline', 'critical', 'warned', 'healthy']);
    const asc = buildNodeMatrixModel(eps, { sort: { key: 'state', dir: 'asc' } });
    expect(asc.groups[0].rows.map((r) => r.node.node)).toEqual(['healthy', 'warned', 'critical', 'offline']);
  });

  it('tri cpu/ram/disk : valeurs null (hors ligne) TOUJOURS en dernier, sans inversion', () => {
    const eps = [
      ep('ep', 'C', [
        node('hi', { cpuPct: 90 }),
        node('lo', { cpuPct: 5 }),
        node('down', { online: false, cpuPct: 0 }),
      ]),
    ];
    const desc = buildNodeMatrixModel(eps, { sort: { key: 'cpu', dir: 'desc' } });
    expect(desc.groups[0].rows.map((r) => r.node.node)).toEqual(['hi', 'lo', 'down']);
    const asc = buildNodeMatrixModel(eps, { sort: { key: 'cpu', dir: 'asc' } });
    expect(asc.groups[0].rows.map((r) => r.node.node)).toEqual(['lo', 'hi', 'down']); // null toujours en dernier
  });

  it('tri vms par total ; départage déterministe par nom de nœud', () => {
    const eps = [
      ep('ep', 'C', [node('b'), node('a'), node('c')], [vm('a'), vm('b'), vm('b'), vm('c'), vm('c'), vm('c')]),
    ];
    const m = buildNodeMatrixModel(eps, { sort: { key: 'vms', dir: 'desc' } });
    // c=3, b=2, a=1
    expect(m.groups[0].rows.map((r) => r.node.node)).toEqual(['c', 'b', 'a']);

    // Ex aequo : mêmes totaux → ordre par nom (déterminisme).
    const tie = buildNodeMatrixModel([ep('ep', 'C', [node('z', { cpuPct: 5 }), node('a', { cpuPct: 5 })])], {
      sort: { key: 'cpu', dir: 'asc' },
    });
    expect(tie.groups[0].rows.map((r) => r.node.node)).toEqual(['a', 'z']);
  });

  it('sans opts : rendu complet (tous les nœuds, tri par nom) — comportement actuel', () => {
    const m: NodeMatrixModel = buildNodeMatrixModel([
      ep('ep1', 'Un', [node('n2'), node('n1')]),
      ep('ep2', 'Deux', [node('n3')]),
    ]);
    expect(m.groups).toHaveLength(2);
    // Ordre des groupes = nom de cluster ('Deux' < 'Un') ; nœuds triés par nom.
    expect(m.groups.map((g) => g.endpointName)).toEqual(['Deux', 'Un']);
    expect(m.groups[1].rows.map((r) => r.node.node)).toEqual(['n1', 'n2']);
    expect(m.groups.reduce((s, g) => s + g.rows.length, 0)).toBe(3);
  });

  it('ne mute pas les entrées (copie défensive des tableaux)', () => {
    const nodes = [node('b'), node('a')];
    const eps = [ep('ep', 'C', nodes)];
    buildNodeMatrixModel(eps, { sort: { key: 'node', dir: 'desc' } });
    expect(nodes.map((n) => n.node)).toEqual(['b', 'a']); // ordre d'origine intact
  });
});