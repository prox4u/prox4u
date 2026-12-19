import { describe, it, expect } from 'vitest';
import type { EndpointMeta, EndpointSnapshot, SharedBackupResource } from './types.js';
import { sharedBackupRisk, sharedSitesByTopology } from './backup-shares.js';

function ep(id: string): EndpointSnapshot {
  return { id, name: id, ok: true, snapshot: null };
}

describe('sharedBackupRisk (plan 21 D1 — ressource backup multi-clusters)', () => {
  const res: SharedBackupResource[] = [
    { id: 'pbs1', name: 'PBS 1', serves: ['cl1', 'cl2'], shares: { cl1: 60, cl2: 40 } },
    { id: 'pbs2', name: 'PBS 2' },
    { id: 'pbs3', name: 'PBS 3', serves: ['cl1', 'cl1', 'cl2'] },
  ];

  it('2 clusters ou plus → partagé ; parts déclarées respectées', () => {
    const flags = sharedBackupRisk(res);
    expect(flags[0]).toMatchObject({ id: 'pbs1', shared: true, sharePct: { cl1: 60, cl2: 40 } });
  });

  it('serves absent → non partagé, aucune part', () => {
    const flags = sharedBackupRisk(res);
    expect(flags[1]).toMatchObject({ id: 'pbs2', shared: false, serves: [], sharePct: {} });
  });

  it('serves dédupliqué ; part non déclarée → répartition égale ; bornes [0,100]', () => {
    const flags = sharedBackupRisk(res);
    expect(flags[2].serves).toEqual(['cl1', 'cl2']);
    expect(flags[2].sharePct).toEqual({ cl1: 50, cl2: 50 });
    const weird = sharedBackupRisk([{ id: 'p', name: 'P', serves: ['a', 'b'], shares: { a: 500, b: -3 } }]);
    expect(weird[0].sharePct).toEqual({ a: 100, b: 0 });
  });
});

describe('sharedSitesByTopology (risque corrélé site/bâtiment)', () => {
  const META: Record<string, EndpointMeta> = {
    cl1: { topology: { nodes: [{ name: 'n1', site: 'S', batiment: 'B', salle: 'r' }, { name: 'n2', site: 'S', batiment: 'C', salle: 'r' }] } },
    cl2: { topology: { nodes: [{ name: 'm1', site: 'S', batiment: 'B', salle: 'r' }] } },
  };

  it('bâtiment utilisé par 2 endpoints → flag avec endpointIds ; sinon aucun flag', () => {
    const flags = sharedSitesByTopology([ep('cl1'), ep('cl2')], META);
    expect(flags).toEqual([{ site: 'S', batiment: 'B', endpointIds: ['cl1', 'cl2'] }]);
    const solo = sharedSitesByTopology([ep('cl1')], META);
    expect(solo).toEqual([]);
  });

  it('ordre déterministe (site puis bâtiment)', () => {
    const meta: Record<string, EndpointMeta> = {
      a: { topology: { nodes: [{ name: 'n', site: 'z', batiment: 'b2', salle: 'r' }, { name: 'n2', site: 'z', batiment: 'b1', salle: 'r' }] } },
      b: { topology: { nodes: [{ name: 'm', site: 'z', batiment: 'b2', salle: 'r' }, { name: 'm2', site: 'z', batiment: 'b1', salle: 'r' }] } },
    };
    expect(sharedSitesByTopology([ep('a'), ep('b')], meta).map((f) => f.batiment)).toEqual(['b1', 'b2']);
  });

  it('endpoint sans topologie ignoré (ne crée pas de flag à lui seul)', () => {
    // cl1+cl2 partagent S/B ; S/C reste mono-endpoint ; 'x' sans topologie n'apporte rien.
    const flags = sharedSitesByTopology([ep('cl1'), ep('cl2'), ep('x')], META);
    expect(flags).toHaveLength(1);
    expect(flags[0]).toMatchObject({ site: 'S', batiment: 'B', endpointIds: ['cl1', 'cl2'] });
  });
});