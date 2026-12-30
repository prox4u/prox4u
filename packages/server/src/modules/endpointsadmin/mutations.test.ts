import { describe, expect, it } from 'vitest';
import {
  assertCaFileSafe,
  epRemove,
  epUpsert,
  mergeProbedTopology,
  obsoleteTopologyNames,
  pbsRemove,
  pbsUpsert,
  splitComment,
  stripSecrets,
  type ClustersDoc,
  type TopoNode,
} from './mutations.js';

function seed(): ClustersDoc {
  return {
    default: 'ep-a',
    endpoints: [
      { id: 'ep-a', name: 'A', url: 'https://a:8006', user: 'supervision@pam', tokenId: 'T1', tokenValue: 'secret-a' },
      {
        id: 'ep-b',
        name: 'B',
        url: 'https://b:8006',
        user: 'u',
        tokenId: 'T2',
        tokenValue: 'secret-b',
        topology: { nodes: [{ name: 'n1', site: 'S', batiment: 'B', salle: 'X' }] },
      },
    ],
    pbs: [
      {
        id: 'pbs1',
        name: 'P',
        url: 'https://pbs:8007',
        apiId: 'prox4u@pbs!prox4u',
        apiToken: 'secret-p',
        serves: ['ep-a'],
        shares: { 'ep-a': 100 },
      },
    ],
  };
}

describe('mutations endpointsadmin (plan 73)', () => {
  it('epUpsert création : tokenValue requis (write-only)', () => {
    const doc = seed();
    expect(() =>
      epUpsert(doc, { id: 'ep-c', name: 'C', url: 'https://c:8006', user: 'u', tokenId: 'T3' }),
    ).toThrow(/requis à la création/);
    const { doc: next, created } = epUpsert(doc, {
      id: 'ep-c',
      name: 'C',
      url: 'https://c:8006/',
      user: 'u',
      tokenId: 'T3',
      tokenValue: 'secret-c',
    });
    expect(created).toBe(true);
    expect(next.endpoints).toHaveLength(3);
    // url normalisée (slash final retiré)
    expect(next.endpoints[2]!.url).toBe('https://c:8006');
    // le doc d'origine n'est PAS muté (copie défensive)
    expect(doc.endpoints).toHaveLength(2);
  });

  it('epUpsert édition : tokenValue vide → CONSERVÉ ; id invalide → erreur', () => {
    const doc = seed();
    const { doc: next } = epUpsert(doc, { id: 'ep-a', name: 'A2', url: 'https://a2:8006', user: 'u', tokenId: 'T1' });
    expect(next.endpoints.find((e) => e.id === 'ep-a')).toMatchObject({ name: 'A2', tokenValue: 'secret-a' });
    const { doc: next2 } = epUpsert(doc, {
      id: 'ep-a',
      name: 'A',
      url: 'https://a:8006',
      user: 'u',
      tokenId: 'T1',
      tokenValue: 'rotated',
    });
    expect(next2.endpoints.find((e) => e.id === 'ep-a')!.tokenValue).toBe('rotated');
    expect(() =>
      epUpsert(doc, { id: 'Bad Id!', name: 'X', url: 'https://x:8006', user: 'u', tokenId: 'T', tokenValue: 'v' }),
    ).toThrow(/invalide/);
  });

  it('epRemove : dernière suppression refusée ; default reclé ; refs PBS nettoyées', () => {
    const doc = seed();
    expect(() => epRemove(epRemove(doc, 'ep-b'), 'ep-a')).toThrow(/au moins un endpoint/);
    const next = epRemove(doc, 'ep-a');
    expect(next.default).toBe('ep-b'); // reclé
    expect(next.pbs![0]!.serves).toEqual([]); // ref nettoyée
    expect(next.pbs![0]!.shares).toEqual({});
    expect(() => epRemove(doc, 'inconnu')).toThrow(/introuvable/);
  });

  it('pbsUpsert : write-only + serves/shares validés contre les endpoints', () => {
    const doc = seed();
    expect(() => pbsUpsert(doc, { id: 'pbs2', name: 'P2', url: 'https://p2:8007', apiId: 'a!b' })).toThrow(/requis/);
    expect(() =>
      pbsUpsert(doc, { id: 'pbs2', name: 'P2', url: 'https://p2:8007', apiId: 'a!b', apiToken: 't', serves: ['ep-inconnu'] }),
    ).toThrow(/inconnu/);
    const { doc: next } = pbsUpsert(doc, {
      id: 'pbs1',
      name: 'P1b',
      url: 'https://pbs:8007',
      apiId: 'prox4u@pbs!prox4u',
      serves: ['ep-a', 'ep-b'],
      shares: { 'ep-b': 50 },
    });
    const p = next.pbs!.find((x) => x.id === 'pbs1')!;
    expect(p).toMatchObject({ name: 'P1b', apiToken: 'secret-p' }); // token conservé
    expect(p.serves).toEqual(['ep-a', 'ep-b']);
  });

  it('pbsRemove : introuvable → erreur', () => {
    expect(() => pbsRemove(seed(), 'nope')).toThrow(/introuvable/);
    expect(pbsRemove(seed(), 'pbs1').pbs).toEqual([]);
  });

  it('stripSecrets : jamais de tokenValue/apiToken ; hasToken exact', () => {
    const s = stripSecrets(seed());
    const json = JSON.stringify(s);
    expect(json).not.toContain('secret-a');
    expect(json).not.toContain('secret-p');
    expect(s.endpoints.map((e) => e.hasToken)).toEqual([true, true]);
    expect(s.pbs[0]!.hasToken).toBe(true);
  });

  it('splitComment : règles DEPLOY.md §6 (« / », « - » espacé, « , » ; simple → site)', () => {
    expect(splitComment('Site X / Bât Y / Salle Z')).toEqual({ site: 'Site X', batiment: 'Bât Y', salle: 'Salle Z' });
    expect(splitComment('Site A')).toEqual({ site: 'Site A', batiment: 'BATIMENT_A_CHANGER', salle: 'SALLE_A_CHANGER' });
    expect(splitComment('S1, B2 - S3')).toEqual({ site: 'S1', batiment: 'B2', salle: 'S3' });
    expect(splitComment('')).toEqual({ site: 'SITE_A_CHANGER', batiment: 'BATIMENT_A_CHANGER', salle: 'SALLE_A_CHANGER' });
    expect(splitComment(null)).toEqual({ site: 'SITE_A_CHANGER', batiment: 'BATIMENT_A_CHANGER', salle: 'SALLE_A_CHANGER' });
  });

  it('assertCaFileSafe : absolu / traversée refusés ; relatif OK', () => {
    expect(() => assertCaFileSafe('/etc/passwd')).toThrow(/absolu/);
    expect(() => assertCaFileSafe('certs/../../etc/passwd')).toThrow(/traversée/);
    expect(() => assertCaFileSafe('')).toThrow();
    expect(() => assertCaFileSafe('certs/pbs-ca.pem')).not.toThrow();
  });

  describe('mergeProbedTopology (fusion sonde/sync auto — même règle que 11-proxmox-topology.sh)', () => {
    const existing: TopoNode[] = [
      { name: 'n1', url: 'https://10.0.0.1:8006', site: 'SITE_A', batiment: 'BAT_A', salle: 'SALLE_1' },
      { name: 'n2', site: 'SITE_A_CHANGER', batiment: 'BATIMENT_A_CHANGER', salle: 'SALLE_A_CHANGER' },
    ];

    it('nœud existant : localisation conservée (≠ A_CHANGER), url sondée mise à jour', () => {
      const { nodes, added } = mergeProbedTopology(existing, [
        { name: 'n1', url: 'https://10.0.0.9:8006', site: 'AUTRE', batiment: 'AUTRE', salle: 'AUTRE' },
      ]);
      expect(added).toEqual([]);
      expect(nodes.find((n) => n.name === 'n1')).toEqual({
        name: 'n1',
        url: 'https://10.0.0.9:8006',
        site: 'SITE_A',
        batiment: 'BAT_A',
        salle: 'SALLE_1',
      });
    });

    it('nœud existant en A_CHANGER : valeurs sondées APPLIQUÉES', () => {
      const { nodes } = mergeProbedTopology(existing, [
        { name: 'n2', site: 'SITE_B', batiment: 'BAT_B', salle: 'SALLE_2' },
      ]);
      expect(nodes.find((n) => n.name === 'n2')).toMatchObject({ site: 'SITE_B', batiment: 'BAT_B', salle: 'SALLE_2' });
    });

    it('nœud nouveau : AJOUTÉ (url + localisation), tri alphabétique, added renseigné', () => {
      const { nodes, added } = mergeProbedTopology(existing, [
        { name: 'n0', url: 'https://10.0.0.0:8006', site: 'S', batiment: 'B', salle: 'X' },
        { name: 'n3', site: 'SITE_A_CHANGER', batiment: 'BATIMENT_A_CHANGER', salle: 'SALLE_A_CHANGER' },
      ]);
      expect(added).toEqual(['n0', 'n3']);
      expect(nodes.map((n) => n.name)).toEqual(['n0', 'n1', 'n2', 'n3']);
      expect(nodes.find((n) => n.name === 'n0')!.url).toBe('https://10.0.0.0:8006');
    });

    it('sans url sondée : celle existante est CONSERVÉE', () => {
      const { nodes } = mergeProbedTopology(existing, [{ name: 'n1', site: 'S', batiment: 'B', salle: 'X' }]);
      expect(nodes.find((n) => n.name === 'n1')!.url).toBe('https://10.0.0.1:8006');
    });

    it('topologie vide : tous les nœuds sondés sont ajoutés', () => {
      const { nodes, added } = mergeProbedTopology([], [{ name: 'x1', site: 'S', batiment: 'B', salle: 'X' }]);
      expect(added).toEqual(['x1']);
      expect(nodes).toHaveLength(1);
    });
  });

  it('obsoleteTopologyNames : déclarés absents du cluster réel (signalés, jamais supprimés)', () => {
    const existing: TopoNode[] = [
      { name: 'n1', site: 'S', batiment: 'B', salle: 'X' },
      { name: 'n2', site: 'S', batiment: 'B', salle: 'X' },
      { name: 'n3', site: 'S', batiment: 'B', salle: 'X' },
    ];
    expect(obsoleteTopologyNames(existing, ['n1', 'n3'])).toEqual(['n2']);
    expect(obsoleteTopologyNames(existing, ['n1', 'n2', 'n3'])).toEqual([]);
    expect(obsoleteTopologyNames(existing, [])).toEqual(['n1', 'n2', 'n3']);
  });
});