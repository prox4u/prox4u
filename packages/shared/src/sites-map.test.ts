import { describe, expect, it } from 'vitest';
import { buildSitesMap, type SitesMapModel } from './sites-map.js';
import type { EndpointSnapshot, PraReport, SitePra } from './types.js';

/** EndpointSnapshot minimal (seuls id/ok/snapshot.nodes importent à la carte). */
function ep(id: string, ok: boolean, nodeNames: Array<string | null> = []): EndpointSnapshot {
  return {
    id,
    name: id,
    ok,
    snapshot: {
      nodes: nodeNames.map((n, i) => ({ node: n ?? `n${i}`, online: true })),
    },
  } as unknown as EndpointSnapshot;
}

/** Endpoint avec états online explicites par nœud. */
function epWith(id: string, ok: boolean, nodes: Record<string, boolean>): EndpointSnapshot {
  return {
    id,
    name: id,
    ok,
    snapshot: { nodes: Object.entries(nodes).map(([node, online]) => ({ node, online })) },
  } as unknown as EndpointSnapshot;
}

function site(over: Partial<SitePra> & { siteId: string }): SitePra {
  return {
    siteName: over.siteId,
    nodes: [],
    demandCpu: 0,
    demandRamBytes: 0,
    capacityElsewhereCpu: 0,
    capacityElsewhereRamBytes: 0,
    absorptionPct: null,
    severity: 'na',
    ...over,
  };
}

function pra(sites: SitePra[], unmappedNodes?: string[]): PraReport {
  return { sites, globalSeverity: 'na', affectedVms: [], unmappedNodes } as PraReport;
}

describe('buildSitesMap (G10, GitHub #67)', () => {
  it('pra null → modèle vide, multiSite false', () => {
    const m = buildSitesMap(null, [ep('e1', true)]);
    expect(m.sites).toEqual([]);
    expect(m.multiSite).toBe(false);
    expect(m.unmappedNodes).toEqual([]);
  });

  it('pra.sites vide → modèle vide (ou unmappedNodes conservés)', () => {
    const m = buildSitesMap(pra([], ['n9']), []);
    expect(m.sites).toEqual([]);
    expect(m.unmappedNodes).toEqual(['n9']);
  });

  it('préfixes parsés : siteId `ep/site` → endpointId ; nœud `ep/n1` → nom court', () => {
    const endpoints = [epWith('ep1', true, { n1: true, n2: true })];
    const m = buildSitesMap(pra([site({ siteId: 'ep1/siteA', siteName: 'Bâtiment A', nodes: ['ep1/n1', 'ep1/n2'] })]), endpoints);
    expect(m.sites).toHaveLength(1);
    const s = m.sites[0];
    expect(s.endpointId).toBe('ep1');
    expect(s.siteName).toBe('Bâtiment A');
    expect(s.nodes).toEqual([
      { name: 'n1', endpointId: 'ep1', online: true },
      { name: 'n2', endpointId: 'ep1', online: true },
    ]);
  });

  it('santé ok : tous les nœuds connus en ligne', () => {
    const endpoints = [epWith('ep1', true, { n1: true, n2: true })];
    const m = buildSitesMap(pra([site({ siteId: 'ep1/a', nodes: ['ep1/n1', 'ep1/n2'] })]), endpoints);
    expect(m.sites[0].health).toBe('ok');
    expect(m.sites[0].onlineCount).toBe(2);
    expect(m.sites[0].knownCount).toBe(2);
  });

  it('santé warn : panne partielle (1 nœud sur 2 hors ligne)', () => {
    const endpoints = [epWith('ep1', true, { n1: true, n2: false })];
    const m = buildSitesMap(pra([site({ siteId: 'ep1/a', nodes: ['ep1/n1', 'ep1/n2'] })]), endpoints);
    expect(m.sites[0].health).toBe('warn');
    expect(m.sites[0].onlineCount).toBe(1);
  });

  it('santé crit : tous les nœuds hors ligne', () => {
    const endpoints = [epWith('ep1', true, { n1: false, n2: false })];
    const m = buildSitesMap(pra([site({ siteId: 'ep1/a', nodes: ['ep1/n1', 'ep1/n2'] })]), endpoints);
    expect(m.sites[0].health).toBe('crit');
    expect(m.sites[0].onlineCount).toBe(0);
  });

  it('santé crit : endpoint DOWN (même si les nœuds étaient en ligne au dernier poll)', () => {
    const endpoints = [epWith('ep1', false, { n1: true, n2: true })];
    const m = buildSitesMap(pra([site({ siteId: 'ep1/a', nodes: ['ep1/n1', 'ep1/n2'] })]), endpoints);
    expect(m.sites[0].health).toBe('crit');
  });

  it('état inconnu → warn (jamais un faux ok) : nœud absent du snapshot', () => {
    const endpoints = [epWith('ep1', true, { n1: true })]; // n2 absent
    const m = buildSitesMap(pra([site({ siteId: 'ep1/a', nodes: ['ep1/n1', 'ep1/n2'] })]), endpoints);
    expect(m.sites[0].health).toBe('warn');
    expect(m.sites[0].nodes[1].online).toBeNull();
    expect(m.sites[0].knownCount).toBe(1);
  });

  it('endpoint absent de la liste → nœuds inconnus → warn', () => {
    const m = buildSitesMap(pra([site({ siteId: 'epX/a', nodes: ['epX/n1'] })]), [ep('ep1', true)]);
    expect(m.sites[0].health).toBe('warn');
    expect(m.sites[0].nodes[0].online).toBeNull();
  });

  it('endpoint jamais sondé (snapshot null) → état inconnu → warn', () => {
    const endpoints = [{ id: 'ep1', name: 'ep1', ok: true, snapshot: null }] as unknown as EndpointSnapshot[];
    const m = buildSitesMap(pra([site({ siteId: 'ep1/a', nodes: ['ep1/n1'] })]), endpoints);
    expect(m.sites[0].health).toBe('warn');
    expect(m.sites[0].nodes[0].online).toBeNull();
  });

  it('siteId/nœud NON préfixés (PRA par endpoint) → endpointId null, état inconnu', () => {
    const m = buildSitesMap(pra([site({ siteId: 'a', nodes: ['n1'] })]), [epWith('e1', true, { n1: true })]);
    const s = m.sites[0];
    expect(s.endpointId).toBeNull();
    expect(s.nodes[0]).toEqual({ name: 'n1', endpointId: null, online: null });
    expect(s.health).toBe('warn');
  });

  it('tri déterministe par siteId (indépendant de l’ordre du PRA)', () => {
    const endpoints = [epWith('ep1', true, { n1: true })];
    const p = pra([
      site({ siteId: 'ep1/z', nodes: ['ep1/n1'] }),
      site({ siteId: 'ep1/a', nodes: ['ep1/n1'] }),
      site({ siteId: 'ep0/m', nodes: ['ep1/n1'] }),
    ]);
    const m = buildSitesMap(p, endpoints);
    expect(m.sites.map((s) => s.siteId)).toEqual(['ep0/m', 'ep1/a', 'ep1/z']);
  });

  it('absorption PRA + sévérité transmises ; multiSite = ≥ 2 sites', () => {
    const endpoints = [epWith('ep1', true, { n1: true }), epWith('ep2', true, { n2: true })];
    const p = pra([
      site({ siteId: 'ep1/a', nodes: ['ep1/n1'], absorptionPct: 42.5, severity: 'ok' }),
      site({ siteId: 'ep2/b', nodes: ['ep2/n2'], absorptionPct: 999, severity: 'crit' }),
    ]);
    const m = buildSitesMap(p, endpoints);
    expect(m.multiSite).toBe(true);
    expect(m.sites[0].absorptionPct).toBe(42.5);
    expect(m.sites[1].praSeverity).toBe('crit');
  });

  it('mono-site → multiSite false', () => {
    const m = buildSitesMap(pra([site({ siteId: 'ep1/a', nodes: ['ep1/n1'] })]), [epWith('ep1', true, { n1: true })]);
    expect(m.multiSite).toBe(false);
  });

  it('unmappedNodes transmises (filet de sécurité)', () => {
    const m: SitesMapModel = buildSitesMap(pra([site({ siteId: 'ep1/a', nodes: ['ep1/n1'] })], ['ep1/nX']), [epWith('ep1', true, { n1: true })]);
    expect(m.unmappedNodes).toEqual(['ep1/nX']);
  });

  it('endpoints null/undefined → tout inconnu, pas de crash', () => {
    const m = buildSitesMap(pra([site({ siteId: 'ep1/a', nodes: ['ep1/n1'] })]), null);
    expect(m.sites[0].health).toBe('warn');
    expect(m.sites[0].nodes[0].online).toBeNull();
  });

  it('site sans nœuds → warn (posture honnête, site vide)', () => {
    const m = buildSitesMap(pra([site({ siteId: 'ep1/a', nodes: [] })]), [ep('ep1', true)]);
    expect(m.sites[0].health).toBe('warn');
    expect(m.sites[0].onlineCount).toBe(0);
  });
});