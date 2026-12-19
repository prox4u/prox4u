import { describe, it, expect } from 'vitest';
import type { EndpointMeta, EndpointSnapshot } from './types.js';
import { topologySituation } from './topology-situation.js';

type RawNode = { node: string; online: boolean; severity?: 'ok' | 'warn' | 'crit' };

function snap(id: string, nodes: RawNode[]): EndpointSnapshot {
  const snapshot = {
    nodes: nodes.map((n) => ({ siteId: null, cpuPct: 0, ramPct: 0, diskPct: 0, uptimeSec: null, cpus: null, memUsedBytes: null, memTotalBytes: null, rootfsUsedBytes: null, rootfsTotalBytes: null, loadavg: null, cpuAllocCores: null, severity: 'ok', ...n })),
  };
  return { id, name: `Nom ${id}`, ok: true, snapshot: snapshot as unknown as EndpointSnapshot['snapshot'] };
}

const META: Record<string, EndpointMeta> = {
  cl1: {
    topology: {
      nodes: [
        { name: 'n1', site: 'siteA', batiment: 'b1', salle: 'r1' },
        { name: 'n2', site: 'siteA', batiment: 'b1', salle: 'r2' },
        { name: 'n3', site: 'siteA', batiment: 'b2', salle: 'r1' },
      ],
    },
  },
};

describe('topologySituation (plan 21 21.1.4)', () => {
  it('groupe site → bâtiment → salle avec agrégats de santé', () => {
    const m = topologySituation([snap('cl1', [{ node: 'n1', online: true }, { node: 'n2', online: true }, { node: 'n3', online: true }])], META);
    expect(m.endpoints).toHaveLength(1);
    const site = m.endpoints[0].sites[0];
    expect(site.site).toBe('siteA');
    expect(site.buildings.map((b) => b.batiment)).toEqual(['b1', 'b2']);
    const b1 = site.buildings[0];
    expect(b1.rooms.map((r) => r.salle)).toEqual(['r1', 'r2']);
    expect(b1.onlineCount).toBe(2);
    expect(b1.knownCount).toBe(2);
    expect(b1.health).toBe('ok');
    expect(site.health).toBe('ok');
  });

  it('nœud hors ligne → crit ; état inconnu (absent du snapshot) → warn', () => {
    const down = topologySituation([snap('cl1', [{ node: 'n1', online: false }, { node: 'n2', online: true }, { node: 'n3', online: true }])], META);
    expect(down.endpoints[0].sites[0].health).toBe('crit');
    const unknown = topologySituation([snap('cl1', [{ node: 'n1', online: true }])], META);
    // n2 et n3 déclarés mais absents du snapshot → état inconnu
    const b1 = unknown.endpoints[0].sites[0].buildings[0];
    expect(b1.knownCount).toBe(1);
    expect(b1.health).toBe('warn');
    const n2 = b1.rooms.flatMap((r) => r.nodes).find((n) => n.name === 'n2');
    expect(n2?.online).toBeNull();
    expect(n2?.severity).toBeNull();
  });

  it('sévérité warn du snapshot → warn', () => {
    const m = topologySituation([snap('cl1', [{ node: 'n1', online: true, severity: 'warn' }, { node: 'n2', online: true }, { node: 'n3', online: true }])], META);
    expect(m.endpoints[0].sites[0].buildings[0].health).toBe('warn');
  });

  it('nœuds du snapshot non déclarés → bucket unmappedNodes (filet de sécurité)', () => {
    const m = topologySituation([snap('cl1', [{ node: 'n1', online: true }, { node: 'fantome', online: true }])], META);
    expect(m.endpoints[0].unmappedNodes.map((n) => n.name)).toEqual(['fantome']);
  });

  it('endpoint sans topologie → aucun site, tous les nœuds unmapped', () => {
    const m = topologySituation([snap('cl2', [{ node: 'x', online: true }])], META);
    expect(m.endpoints[0].sites).toEqual([]);
    expect(m.endpoints[0].unmappedNodes).toHaveLength(1);
  });

  it('ordre déterministe : sites/bâtiments/salles/nœuds triés alphabétiquement', () => {
    const meta: Record<string, EndpointMeta> = {
      cl1: { topology: { nodes: [{ name: 'b', site: 'z', batiment: 'y', salle: 'q' }, { name: 'a', site: 'z', batiment: 'y', salle: 'q' }, { name: 'c', site: 'a', batiment: 'z', salle: 'a' }] } },
    };
    const m = topologySituation([snap('cl1', [{ node: 'a', online: true }, { node: 'b', online: true }, { node: 'c', online: true }])], meta);
    expect(m.endpoints[0].sites.map((s) => s.site)).toEqual(['a', 'z']);
    expect(m.endpoints[0].sites[1].buildings[0].rooms[0].nodes.map((n) => n.name)).toEqual(['a', 'b']);
  });
});