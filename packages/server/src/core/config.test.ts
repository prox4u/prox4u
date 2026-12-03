import { describe, expect, it } from 'vitest';
import { clustersSchema } from './config.js';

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
