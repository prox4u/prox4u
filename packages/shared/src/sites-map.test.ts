import { describe, expect, it } from 'vitest';
import { buildSitesMap, buildSitesMapAligned, type SitesMapModel } from './sites-map.js';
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

// --- Plan 22 — modèle ALIGNED (buildSitesMapAligned) ---------------------------

function metaFor(nodes: Array<{ name: string; site: string; batiment: string; salle: string }>, id = 'ep1'): Record<string, import('./types.js').EndpointMeta> {
  return { [id]: { topology: { nodes } } };
}

/** Endpoint complet avec pra local (pour clusterPraSeverity). */
function epFull(id: string, ok: boolean, nodes: Record<string, boolean>, globalSeverity?: import('./types.js').SeverityOrNa): EndpointSnapshot {
  return {
    id,
    name: id,
    ok,
    snapshot: {
      nodes: Object.entries(nodes).map(([node, online]) => ({ node, online })),
      pra: { sites: [], globalSeverity: globalSeverity ?? 'na', affectedVms: [] },
    },
  } as unknown as EndpointSnapshot;
}

describe('buildSitesMapAligned (plan 22 — hiérarchie cluster → site → bâtiment → salle → nœud)', () => {
  const TOPO = [{ name: 'n1', site: 'SITE_A', batiment: 'BAT_A', salle: 'SALLE_A' }];

  it('topologie déclarée → hiérarchie site → bâtiment → salle → nœuds', () => {
    const m = buildSitesMapAligned([epWith('ep1', true, { n1: true })], metaFor(TOPO));
    expect(m.sites).toHaveLength(1);
    const s = m.sites[0];
    expect(s.siteId).toBe('ep1/SITE_A');
    expect(s.siteName).toBe('SITE_A');
    expect(s.buildings).toHaveLength(1);
    expect(s.buildings[0].batiment).toBe('BAT_A');
    expect(s.buildings[0].rooms[0].salle).toBe('SALLE_A');
    expect(s.buildings[0].rooms[0].nodes[0].name).toBe('n1');
    expect(s.buildings[0].rooms[0].nodes[0].online).toBe(true);
    expect(m.multiSite).toBe(false);
  });

  it('nœud hors ligne → crit à tous les niveaux ; état inconnu → warn', () => {
    const down = buildSitesMapAligned([epWith('ep1', true, { n1: false })], metaFor(TOPO));
    expect(down.sites[0].health).toBe('crit');
    expect(down.sites[0].buildings[0].health).toBe('crit');
    expect(down.sites[0].buildings[0].rooms[0].health).toBe('crit');
    // n1 déclaré mais absent du snapshot → état inconnu → warn (posture honnête)
    const unknown = buildSitesMapAligned([epWith('ep1', true, {})], metaFor(TOPO));
    expect(unknown.sites[0].health).toBe('warn');
    expect(unknown.sites[0].buildings[0].rooms[0].nodes[0].online).toBeNull();
  });

  it('endpoint DOWN (ok=false) → site crit (état figé au dernier poll)', () => {
    const m = buildSitesMapAligned([epWith('ep1', false, { n1: true })], metaFor(TOPO));
    expect(m.sites[0].health).toBe('crit');
  });

  it('clusterPraSeverity propagé depuis snapshot.pra.globalSeverity', () => {
    const m = buildSitesMapAligned([epFull('ep1', true, { n1: true }, 'ok')], metaFor(TOPO));
    expect(m.sites[0].clusterPraSeverity).toBe('ok');
    const na = buildSitesMapAligned([epFull('ep1', true, { n1: true })], metaFor(TOPO));
    expect(na.sites[0].clusterPraSeverity).toBe('na');
  });

  it('absorption PRA croisée par ensemble de nœuds ; agrégat site = pire bâtiment', () => {
    const meta = metaFor([
      { name: 'n1', site: 'SITE_A', batiment: 'BAT_A', salle: 'S1' },
      { name: 'n2', site: 'SITE_A', batiment: 'BAT_B', salle: 'S2' },
    ]);
    const gPra = pra([
      site({ siteId: 'ep1/site_a-bat_a', nodes: ['ep1/n1'], absorptionPct: 30, severity: 'ok' }),
      site({ siteId: 'ep1/site_a-bat_b', nodes: ['ep1/n2'], absorptionPct: 80, severity: 'crit' }),
    ]);
    const m = buildSitesMapAligned([epWith('ep1', true, { n1: true, n2: true })], meta, gPra);
    const s = m.sites[0];
    const batA = s.buildings.find((b) => b.batiment === 'BAT_A')!;
    const batB = s.buildings.find((b) => b.batiment === 'BAT_B')!;
    expect(batA.absorptionPct).toBe(30);
    expect(batA.praSeverity).toBe('ok');
    expect(batB.absorptionPct).toBe(80);
    expect(batB.praSeverity).toBe('crit');
    expect(s.absorptionPct).toBe(80); // pire bâtiment
    expect(s.praSeverity).toBe('crit');
  });

  it('risque corrélé : bâtiment partagé par 2 endpoints → sharedWith + sharedSites', () => {
    const meta = {
      ep1: { topology: { nodes: [{ name: 'n1', site: 'S', batiment: 'B', salle: 'R' }] } },
      ep2: { topology: { nodes: [{ name: 'm1', site: 'S', batiment: 'B', salle: 'R' }] } },
    };
    const m = buildSitesMapAligned([epWith('ep1', true, { n1: true }), epWith('ep2', true, { m1: true })], meta);
    expect(m.sharedSites).toEqual([{ site: 'S', batiment: 'B', endpointIds: ['ep1', 'ep2'] }]);
    const ep1Site = m.sites.find((s) => s.siteId === 'ep1/S')!;
    expect(ep1Site.buildings[0].sharedWith).toEqual(['ep2']);
    expect(ep1Site.sharedWith).toEqual(['ep2']);
    const ep2Site = m.sites.find((s) => s.siteId === 'ep2/S')!;
    expect(ep2Site.sharedWith).toEqual(['ep1']);
  });

  it('sans topologie → blocs plats depuis les sites PRA (repli sites.json), buildings vides', () => {
    const gPra = pra([site({ siteId: 'ep1/Site principal', siteName: 'Site principal', nodes: ['ep1/n1'], absorptionPct: null, severity: 'na' })]);
    const m = buildSitesMapAligned([epWith('ep1', true, { n1: true })], {}, gPra);
    expect(m.sites).toHaveLength(1);
    expect(m.sites[0].buildings).toEqual([]);
    expect(m.sites[0].siteName).toBe('Site principal');
    expect(m.sites[0].sharedWith).toEqual([]);
  });

  it('sans pra → absorption null/na mais structure intacte', () => {
    const m = buildSitesMapAligned([epWith('ep1', true, { n1: true })], metaFor(TOPO));
    expect(m.sites[0].buildings[0].absorptionPct).toBeNull();
    expect(m.sites[0].buildings[0].praSeverity).toBe('na');
    expect(m.sites[0].praSeverity).toBe('na');
  });

  it('nœuds du snapshot hors topologie → unmappedNodes préfixés (filet de sécurité)', () => {
    const m = buildSitesMapAligned([epWith('ep1', true, { n1: true, fantome: true })], metaFor(TOPO));
    expect(m.unmappedNodes).toEqual(['ep1/fantome']);
  });

  it('déterminisme : deux appels → modèle identique', () => {
    const meta = metaFor([
      { name: 'b', site: 'Z', batiment: 'Y', salle: 'Q' },
      { name: 'a', site: 'Z', batiment: 'Y', salle: 'Q' },
    ]);
    const eps = [epWith('ep1', true, { a: true, b: true })];
    expect(JSON.stringify(buildSitesMapAligned(eps, meta))).toBe(JSON.stringify(buildSitesMapAligned(eps, meta)));
    // ordre déterministe : nœuds triés dans la salle
    const m = buildSitesMapAligned(eps, meta);
    expect(m.sites[0].buildings[0].rooms[0].nodes.map((n) => n.name)).toEqual(['a', 'b']);
  });

  it('endpoints null/undefined → modèle vide, pas de crash', () => {
    const m = buildSitesMapAligned(null, null, null);
    expect(m.sites).toEqual([]);
    expect(m.multiSite).toBe(false);
  });
});