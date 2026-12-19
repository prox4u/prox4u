import { describe, expect, it } from 'vitest';
import { checkTlsPosture, clustersSchema, endpointMetaOf, resolveEndpointTls } from './config.js';

const base = {
  id: 'VM-REC-46',
  name: 'Datacenter (VM-REC-46)',
  url: 'https://10.79.6.21:8006',
  user: 'prox4u@pve',
  tokenId: 'prox4u',
  tokenValue: 'e35980d0-2128-4c0f-8927-23132165050a',
};

describe('clustersSchema (topology clusters.json)', () => {
  it('endpoint sans topology → topology undefined (rétro-compat)', () => {
    const r = clustersSchema.parse({ endpoints: [base] });
    expect(r.endpoints[0].topology).toBeUndefined();
  });

  it('endpoint avec topology → nœuds { name, site, batiment, salle } conservés', () => {
    const r = clustersSchema.parse({
      endpoints: [
        {
          ...base,
          topology: {
            nodes: [
              { name: 'lprox46r04', site: 'Neuilly', batiment: 'R', salle: 'S46' },
              { name: 'lprox46qrmr1', site: 'Neuilly', batiment: 'Q', salle: 'S87' },
            ],
          },
        },
      ],
    });
    expect(r.endpoints[0].topology).toEqual({
      nodes: [
        { name: 'lprox46r04', site: 'Neuilly', batiment: 'R', salle: 'S46' },
        { name: 'lprox46qrmr1', site: 'Neuilly', batiment: 'Q', salle: 'S87' },
      ],
    });
  });

  it('topology.node avec url → conservée (failover cold-start)', () => {
    const r = clustersSchema.parse({
      endpoints: [
        {
          ...base,
          topology: {
            nodes: [{ name: 'n1', url: 'https://10.79.6.21:8006', site: 'S', batiment: 'B', salle: 'R' }],
          },
        },
      ],
    });
    expect(r.endpoints[0].topology!.nodes[0].url).toBe('https://10.79.6.21:8006');
  });

  it('topology.node sans url → undefined (découverte runtime uniquement)', () => {
    const r = clustersSchema.parse({
      endpoints: [{ ...base, topology: { nodes: [{ name: 'n1', site: 'S', batiment: 'B', salle: 'R' }] } }],
    });
    expect(r.endpoints[0].topology!.nodes[0].url).toBeUndefined();
  });

  it('topology.node avec url invalide → rejeté (fail-fast)', () => {
    expect(() =>
      clustersSchema.parse({
        endpoints: [
          { ...base, topology: { nodes: [{ name: 'n1', url: 'pas une url', site: 'S', batiment: 'B', salle: 'R' }] } },
        ],
      }),
    ).toThrow();
  });

  it('topology avec batiment/salle vides → accepté (même endroit → PRA « na »)', () => {
    const r = clustersSchema.parse({
      endpoints: [{ ...base, topology: { nodes: [{ name: 'n1', site: 'Site 1', batiment: '', salle: '' }] } }],
    });
    expect(r.endpoints[0].topology!.nodes[0].batiment).toBe('');
  });

  it('topology.nodes vide → rejeté (fail-fast)', () => {
    expect(() => clustersSchema.parse({ endpoints: [{ ...base, topology: { nodes: [] } }] })).toThrow();
  });

  it('topology.node sans name → rejeté', () => {
    expect(() =>
      clustersSchema.parse({
        endpoints: [{ ...base, topology: { nodes: [{ site: 'S', batiment: 'B', salle: 'R' }] } }],
      }),
    ).toThrow();
  });
});

// --- posture TLS (audit sécurité 2026-12-05, item 4, option c) --------------------

describe('clustersSchema — caFile', () => {
  it('endpoint sans caFile → caFile undefined (rétro-compat)', () => {
    const r = clustersSchema.parse({ endpoints: [base] });
    expect(r.endpoints[0].caFile).toBeUndefined();
  });

  it('endpoint avec caFile → conservé', () => {
    const r = clustersSchema.parse({ endpoints: [{ ...base, caFile: 'certs/pve-vm-rec-46.pem' }] });
    expect(r.endpoints[0].caFile).toBe('certs/pve-vm-rec-46.pem');
  });

  it('caFile vide → rejeté (min 1)', () => {
    expect(() => clustersSchema.parse({ endpoints: [{ ...base, caFile: '' }] })).toThrow();
  });
});

describe('resolveEndpointTls', () => {
  it('caFile posé → vérification activée pour CE endpoint (même si le global est false)', () => {
    expect(resolveEndpointTls({ caFile: '/abs/ca.pem' }, false)).toEqual({
      rejectUnauthorized: true,
      caFile: '/abs/ca.pem',
    });
  });

  it('caFile absent → posture globale false (comportement historique)', () => {
    expect(resolveEndpointTls({ caFile: undefined }, false)).toEqual({ rejectUnauthorized: false });
  });

  it('caFile absent → posture globale true (imposition option b)', () => {
    expect(resolveEndpointTls({}, true)).toEqual({ rejectUnauthorized: true });
  });
});

describe('checkTlsPosture (verrou de la bascule globale — option b sans dev)', () => {
  it('global false → jamais bloquant (endpoint sans caFile toléré)', () => {
    expect(() => checkTlsPosture([{ id: 'ep1' }, { id: 'ep2', caFile: '/x.pem' }], false)).not.toThrow();
  });

  it('global true + tous les endpoints ont un caFile → OK', () => {
    expect(() => checkTlsPosture([{ id: 'ep1', caFile: '/a.pem' }, { id: 'ep2', caFile: '/b.pem' }], true)).not.toThrow();
  });

  it('global true + endpoint sans caFile → échec avec la liste explicite', () => {
    expect(() => checkTlsPosture([{ id: 'ep1', caFile: '/a.pem' }, { id: 'ep-missing' }], true)).toThrow(
      /TLS_REJECT_UNAUTHORIZED=true : caFile manquant pour ep-missing/,
    );
  });

  it('global true + plusieurs manquants → tous listés', () => {
    expect(() => checkTlsPosture([{ id: 'a' }, { id: 'b', caFile: '/b.pem' }, { id: 'c' }], true)).toThrow(
      /caFile manquant pour a, c/,
    );
  });
});

describe('clusters.json plan 21 — env + parts backup (add-only)', () => {
  const pbsBase = {
    id: 'pbs1',
    name: 'PBS 1',
    url: 'https://10.0.0.9:8007',
    apiId: 'prox4u@pbs!pbs1',
    apiToken: 'x',
  };

  it('endpoint avec env → conservé ; sans → undefined (rétro-compat)', () => {
    expect(clustersSchema.parse({ endpoints: [{ ...base, env: 'lab' }] }).endpoints[0].env).toBe('lab');
    expect(clustersSchema.parse({ endpoints: [base] }).endpoints[0].env).toBeUndefined();
  });

  it('pbs avec serves/shares → conservés ; absents → undefined', () => {
    const r = clustersSchema.parse({ endpoints: [base], pbs: [{ ...pbsBase, serves: ['VM-REC-46'], shares: { 'VM-REC-46': 100 } }] });
    expect(r.pbs?.[0]).toMatchObject({ serves: ['VM-REC-46'], shares: { 'VM-REC-46': 100 } });
    const legacy = clustersSchema.parse({ endpoints: [base], pbs: [pbsBase] });
    expect(legacy.pbs?.[0].serves).toBeUndefined();
    expect(legacy.pbs?.[0].shares).toBeUndefined();
  });

  it('endpointMetaOf : env + topologie ; endpoint sans métadonnées omis', () => {
    const meta = endpointMetaOf([
      { id: 'a', name: 'A', url: 'u', tokenHeader: 't', env: 'prod', topology: { nodes: [{ name: 'n', site: 'S', batiment: 'B', salle: 'R' }] } },
      { id: 'b', name: 'B', url: 'u', tokenHeader: 't' },
      { id: 'c', name: 'C', url: 'u', tokenHeader: 't', env: 'lab' },
    ]);
    expect(meta).toEqual({
      a: { env: 'prod', topology: { nodes: [{ name: 'n', site: 'S', batiment: 'B', salle: 'R' }] } },
      c: { env: 'lab' },
    });
  });
});
