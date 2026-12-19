import { describe, it, expect } from 'vitest';
import type { EndpointMeta, EndpointSnapshot, OverviewScope } from './types.js';
import { resolveScopeEndpoints, parseScopeParam, serializeScopeParam } from './overview-scope.js';

function ep(id: string): EndpointSnapshot {
  return { id, name: id, ok: true, snapshot: null };
}

const META: Record<string, EndpointMeta> = {
  clusterproxmox: {
    env: 'prod',
    topology: { nodes: [{ name: 'ProxSite1', url: undefined, site: 'siteA', batiment: 'b1', salle: 'r1' }, { name: 'ProxSite2', url: undefined, site: 'siteA', batiment: 'b2', salle: 'r1' }] },
  },
  proxmox: {
    env: 'lab',
    topology: { nodes: [{ name: 'proxmox', url: undefined, site: 'siteB', batiment: 'b1', salle: 'r1' }] },
  },
};

describe('resolveScopeEndpoints (plan 21 C1)', () => {
  const eps = [ep('clusterproxmox'), ep('proxmox')];

  it('périmètre absent/vide → tous les endpoints, aucun non résolu', () => {
    expect(resolveScopeEndpoints(eps, null, META)).toEqual({ endpoints: eps, unresolved: [] });
    expect(resolveScopeEndpoints(eps, {}, META).endpoints).toHaveLength(2);
    expect(resolveScopeEndpoints(eps, { clusters: [], sites: [] }, META).endpoints).toHaveLength(2);
  });

  it('facet clusters : filtre par ids, ordre préservé', () => {
    const r = resolveScopeEndpoints(eps, { clusters: ['proxmox'] }, META);
    expect(r.endpoints.map((e) => e.id)).toEqual(['proxmox']);
    expect(r.unresolved).toEqual([]);
  });

  it('facet clusters : id inconnu → unresolved, jamais inventé', () => {
    const r = resolveScopeEndpoints(eps, { clusters: ['inconnu', 'proxmox'] }, META);
    expect(r.endpoints.map((e) => e.id)).toEqual(['proxmox']);
    expect(r.unresolved).toEqual(['inconnu']);
  });

  it('facet sites : endpoint retenu si sa topologie déclare le site', () => {
    const r = resolveScopeEndpoints(eps, { sites: ['siteB'] }, META);
    expect(r.endpoints.map((e) => e.id)).toEqual(['proxmox']);
    const r2 = resolveScopeEndpoints(eps, { sites: ['siteA', 'siteB'] }, META);
    expect(r2.endpoints).toHaveLength(2);
  });

  it('facet sites : endpoint sans topologie → exclu (impossible de confirmer)', () => {
    const r = resolveScopeEndpoints(eps, { sites: ['siteA'] }, {});
    expect(r.endpoints).toEqual([]);
  });

  it('facet env : égalité stricte sur les métadonnées', () => {
    expect(resolveScopeEndpoints(eps, { env: 'prod' }, META).endpoints.map((e) => e.id)).toEqual(['clusterproxmox']);
    expect(resolveScopeEndpoints(eps, { env: 'inconnu' }, META).endpoints).toEqual([]);
  });

  it('facettes combinées (ET logique)', () => {
    const r = resolveScopeEndpoints(eps, { clusters: ['clusterproxmox', 'proxmox'], sites: ['siteA'], env: 'prod' }, META);
    expect(r.endpoints.map((e) => e.id)).toEqual(['clusterproxmox']);
  });
});

describe('parseScopeParam / serializeScopeParam (plan 21 21.1.3)', () => {
  it('parse les segments ep/site/env et ignore le reste', () => {
    expect(parseScopeParam('ep:a,b|site:x|env:prod')).toEqual({ clusters: ['a', 'b'], sites: ['x'], env: 'prod' });
    expect(parseScopeParam('zzz:1|ep:a')).toEqual({ clusters: ['a'] });
    expect(parseScopeParam('ep:|site:')).toBeNull();
    expect(parseScopeParam('')).toBeNull();
    expect(parseScopeParam(null)).toBeNull();
  });

  it('décode les valeurs URL-encodées (noms avec espaces/virgules)', () => {
    const scope: OverviewScope = { sites: ['site A', 'site,B'] };
    const raw = serializeScopeParam(scope);
    expect(raw).toBe('site:site%20A,site%2CB');
    expect(parseScopeParam(raw)).toEqual(scope);
  });

  it('round-trip serialize → parse', () => {
    const scope: OverviewScope = { clusters: ['a', 'b'], env: 'lab' };
    expect(parseScopeParam(serializeScopeParam(scope))).toEqual(scope);
    expect(serializeScopeParam({})).toBeNull();
    expect(serializeScopeParam(null)).toBeNull();
  });
});