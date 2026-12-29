import { describe, expect, it } from 'vitest';
import { MAX_GRID_CLUSTERS, OVERVIEW_WIDGET_SPECS, dashboardDynamicSpecs, overviewDynamicSpecs, overviewSpecs } from './catalog';

/**
 * S6.4 — garde de non-régression du CATALOGUE UNIQUE : les specs doivent
 * correspondre EXACTEMENT au catalogue en ligne historique de hypervision
 * v4/v5 (ids, ordre, tailles, familles) extrait en S6.3. Toute évolution de
 * spec passe par cette liste (décision explicite).
 */

const EPS_2 = [
  { id: 'e1', name: 'Cluster A' },
  { id: 'e2', name: 'Cluster B' },
];

describe('OVERVIEW_WIDGET_SPECS (S6.4 — catalogue unique)', () => {
  it('37 specs statiques, ids uniques, ordre = catalogue historique v4/v5 + plans 21/22/24/27/33/49/52/66', () => {
    expect(OVERVIEW_WIDGET_SPECS).toHaveLength(37);
    const ids = OVERVIEW_WIDGET_SPECS.map((s) => s.id);
    expect(new Set(ids).size).toBe(37);
    expect(ids).toEqual([
      'res-cpu',
      'res-ram',
      'res-storage',
      'kpi-nodes',
      'kpi-cpu',
      'kpi-storage',
      'kpi-vms',
      'nodes-matrix',
      // plan 24 — carte de chaleur des nœuds (widget NOUVEAU add-only, C3)
      'nodes-heatmap',
      'sys-nodes',
      'temp-nodes',
      // plan 21 21.4 — carte de situation physique (évolution explicite de spec)
      'physical-map',
      // plan 22 22.4 — arborescence topologique (magasin par défaut, option 2)
      'topology-tree',
      'pra-global',
      'sites-map',
      'influxdb',
      'recent-tasks',
      'last-migrations',
      'cve-nodes',
      'alerts',
      'table',
      // plan 21 21.5 — VMs par tag (famille 'vms', décision D2)
      'vms-by-tag',
      // plan 27 — OVW-B volet Backup (famille 'backup', décision D2)
      'kpi-backup',
      'backup-clusters',
      'pbs-datastores',
      'backup-night',
      // INF-B/B4 (plan 33) — fraîcheur des sources par nœud (add-only, magasin).
      'influx-freshness',
      // OVW-D (plan 49) — carte « Résilience » (add-only, magasin, famille 'pra').
      'resilience',
      // DRF-D2 (plan 52) — carte « Dérive de configuration » (add-only, magasin, NOUVELLE famille 'drift').
      'drift-summary',
    'top-consumers',
    'audit-summary',
    'costs-month',
    'timeline-recent',
    'pve-versions',
    // 66 W1 — famille « dashboard » (mur) en FIN de tableau (invariant ep-<id>).
    'dash-fleet-cpu',
    'dash-fleet-ram',
    'dash-fleet-disk',
    ]);
  });

  it('tailles / familles = catalogue extrait avant l\'extraction (garde S6.3→S6.4)', () => {
    const byId = Object.fromEntries(OVERVIEW_WIDGET_SPECS.map((s) => [s.id, s]));
    expect(byId['res-cpu']).toMatchObject({ titleKey: 'metrics.cpu', family: 'ressources', default: { w: 4, h: 3 }, minW: 3, minH: 2 });
    expect(byId['res-storage']).toMatchObject({ titleKey: 'metrics.disk', family: 'ressources' });
    expect(byId['kpi-nodes']).toMatchObject({ family: 'kpis', default: { w: 3, h: 2 }, minW: 2, minH: 2 });
    expect(byId['nodes-matrix']).toMatchObject({ family: 'noeuds', default: { w: 12, h: 4 }, minW: 6, minH: 3, subtitleKey: 'overview.nodesMatrix.hint' });
    expect(byId['nodes-heatmap']).toMatchObject({ family: 'noeuds', default: { w: 12, h: 4 }, minW: 6, minH: 3, subtitleKey: 'overview.nodesHeatmap.hint' });
    expect(byId['sys-nodes']).toMatchObject({ default: { w: 12, h: 5 } });
    expect(byId['temp-nodes']).toMatchObject({ default: { w: 12, h: 4 } });
    expect(byId['physical-map']).toMatchObject({ family: 'noeuds', default: { w: 12, h: 4 }, minW: 6, minH: 3 });
    expect(byId['topology-tree']).toMatchObject({ family: 'noeuds', defaultInLibrary: true, default: { w: 6, h: 4 }, minW: 4, minH: 3 });
    expect(byId['pra-global']).toMatchObject({ family: 'pra', default: { w: 12, h: 4 } });
    expect(byId['sites-map']).toMatchObject({ family: 'pra' });
    expect(byId['influxdb']).toMatchObject({ family: 'modules', default: { w: 6, h: 4 }, minW: 4, minH: 3 });
    expect(byId['recent-tasks']).toMatchObject({ family: 'modules', default: { w: 6, h: 3 } });
    expect(byId['cve-nodes']).toMatchObject({ family: 'securite', default: { w: 12, h: 3 } });
    expect(byId['alerts']).toMatchObject({ family: 'securite', default: { w: 5, h: 3 } });
    expect(byId['table']).toMatchObject({ family: 'endpoints', default: { w: 7, h: 3 }, minW: 6 });
    // Plan 27 — OVW-B : famille « backup » + placement D2 (2 en grille, 2 en bibliothèque).
    expect(byId['kpi-backup']).toMatchObject({ family: 'backup', default: { w: 3, h: 2 }, minW: 2, minH: 2 });
    expect(byId['kpi-backup'].defaultInLibrary).toBeUndefined();
    expect(byId['backup-clusters']).toMatchObject({ family: 'backup', default: { w: 12, h: 4 }, minW: 6, minH: 3 });
    expect(byId['backup-clusters'].defaultInLibrary).toBeUndefined();
    expect(byId['pbs-datastores']).toMatchObject({ family: 'backup', defaultInLibrary: true, default: { w: 12, h: 4 } });
    expect(byId['backup-night']).toMatchObject({ family: 'backup', defaultInLibrary: true, default: { w: 6, h: 3 } });
  });

  it('66 W1 — specs dashboard : famille, chart, magasin par défaut ; dash-cluster cap MAX_GRID_CLUSTERS', () => {
    const byId = Object.fromEntries(OVERVIEW_WIDGET_SPECS.map((s) => [s.id, s]));
    for (const id of ['dash-fleet-cpu', 'dash-fleet-ram', 'dash-fleet-disk']) {
      expect(byId[id], id).toMatchObject({ family: 'dashboard', chart: true, defaultInLibrary: true, default: { w: 4, h: 3 }, minW: 3, minH: 2 });
    }
    const eps = Array.from({ length: 7 }, (_, i) => ({ id: `ep${i}`, name: `Ep${i}` }));
    const dash = dashboardDynamicSpecs(eps);
    expect(dash.map((s) => s.id)).toEqual(eps.map((e) => `dash-cluster-${e.id}`));
    expect(dash.every((s) => s.family === 'dashboard' && s.chart === true)).toBe(true);
    // 7 clusters > cap 6 → magasin par défaut ; 6 clusters → grille.
    expect(dash.every((s) => s.defaultInLibrary === true)).toBe(true);
    expect(dashboardDynamicSpecs(eps.slice(0, MAX_GRID_CLUSTERS)).every((s) => s.defaultInLibrary === undefined)).toBe(true);
    // ordre du catalogue COMPLET : dash-cluster en toute fin (invariant ep-<id>).
    const full = overviewSpecs(eps).map((s) => s.id);
    expect(full.slice(-7)).toEqual(eps.map((e) => `dash-cluster-${e.id}`));
  });

  it('toutes les specs statiques portent une famille connue du regroupement bibliothèque', () => {
    const known = new Set(['ressources', 'kpis', 'noeuds', 'pra', 'securite', 'modules', 'endpoints', 'vms', 'backup', 'drift', 'dashboard']);
    for (const s of OVERVIEW_WIDGET_SPECS) {
      expect(s.family, `spec ${s.id}`).toBeTruthy();
      expect(known.has(s.family!), `famille inconnue ${s.family} (spec ${s.id})`).toBe(true);
    }
  });
});

describe('overviewDynamicSpecs / overviewSpecs (S6.4)', () => {
  it('ep-<id> : titre = nom de l\'endpoint, famille endpoints, tailles 4×3 min 3×2', () => {
    const specs = overviewDynamicSpecs(EPS_2);
    expect(specs).toHaveLength(2);
    expect(specs[0]).toMatchObject({ id: 'ep-e1', title: 'Cluster A', family: 'endpoints', default: { w: 4, h: 3 }, minW: 3, minH: 2 });
  });

  it(`defaultInLibrary : uniquement au-delà de ${MAX_GRID_CLUSTERS} clusters (G.3)`, () => {
    const six = Array.from({ length: MAX_GRID_CLUSTERS }, (_, i) => ({ id: `e${i}`, name: `E${i}` }));
    expect(overviewDynamicSpecs(six).every((s) => s.defaultInLibrary === undefined)).toBe(true);
    const seven = Array.from({ length: MAX_GRID_CLUSTERS + 1 }, (_, i) => ({ id: `e${i}`, name: `E${i}` }));
    expect(overviewDynamicSpecs(seven).every((s) => s.defaultInLibrary === true)).toBe(true);
  });

  it('overviewSpecs : ep-<id> insérés après influxdb (ordre du catalogue historique)', () => {
    const ids = overviewSpecs(EPS_2).map((s) => s.id);
    expect(ids).toHaveLength(41); // 37 statiques + 2 ep-<id> + 2 dash-cluster-<id> (66 W1)
    expect(ids.indexOf('ep-e1')).toBe(ids.indexOf('influxdb') + 1);
    expect(ids.indexOf('recent-tasks')).toBe(ids.indexOf('ep-e2') + 1);
  });

  it('overviewSpecs sans endpoints : 37 specs statiques', () => {
    expect(overviewSpecs([])).toHaveLength(37);
  });
});
