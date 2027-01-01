import { describe, expect, it } from 'vitest';
import {
  USER_CONFIG_SCHEMA_VERSION,
  MAX_SETTINGS_KEYS_PER_WIDGET,
  MAX_SETTING_VALUE_LEN,
  addWidget,
  applyMenuOrder,
  clearScopePage,
  clampWidgetItem,
  defaultStackLayout,
  getScopePage,
  mergePageConfig,
  parseOverviewScope,
  parseUserConfig,
  parseWidgetSettings,
  removeWidget,
  resolveFavorites,
  setMenuOrder,
  setScopePage,
  toggleFavorite,
  setVmTreeExpanded,
  parseVmColumnList,
  setVmTableColumns,
  setVmTableViews,
  favoriteKey,
  VM_TREE_MAX_EXPANDED,
  MAX_VM_TREE_ID_LEN,
  MAX_VM_VIEWS,
  type PageConfig,
  type UserConfig,
  type WidgetDef,
  type WidgetItem,
} from './user-config.js';
import type { VmTreeNode } from './vm-view.js';
import { VM_TABLE_COLUMN_IDS } from './vm-view.js';

/** Catalogue statique de test (Vue d'ensemble, sans endpoints). */
const CATALOG: WidgetDef[] = [
  { id: 'res-cpu', title: 'CPU', default: { w: 4, h: 3 } },
  { id: 'res-ram', title: 'RAM', default: { w: 4, h: 3 } },
  { id: 'alerts', title: 'Alertes', default: { w: 5, h: 3 } },
];

const DEFAULT_LAYOUT: WidgetItem[] = [
  { widgetId: 'res-cpu', x: 0, y: 0, w: 4, h: 3 },
  { widgetId: 'res-ram', x: 4, y: 0, w: 4, h: 3 },
  { widgetId: 'alerts', x: 8, y: 0, w: 4, h: 3 },
];

const item = (widgetId: string, x = 0, y = 0, w = 4, h = 3): WidgetItem => ({ widgetId, x, y, w, h });

describe('clampWidgetItem', () => {
  it('conserve une géométrie valide', () => {
    expect(clampWidgetItem({ widgetId: 'a', x: 2, y: 3, w: 4, h: 3 })).toEqual({ widgetId: 'a', x: 2, y: 3, w: 4, h: 3 });
  });

  it('ramène dans les bornes (12 colonnes, h max 50)', () => {
    const c = clampWidgetItem({ widgetId: 'a', x: 99, y: -5, w: 20, h: 0 });
    expect(c.w).toBe(12);
    expect(c.x).toBe(0); // x ≤ cols − w
    expect(c.y).toBe(0);
    expect(c.h).toBe(1);
  });

  it('valeurs absentes / non numériques → défauts', () => {
    const c = clampWidgetItem({ widgetId: 'a', x: 'nope', y: NaN });
    expect(c).toEqual({ widgetId: 'a', x: 0, y: 0, w: 4, h: 3 });
  });

  it('x borné par w (jamais hors grille)', () => {
    expect(clampWidgetItem({ widgetId: 'a', x: 11, y: 0, w: 4, h: 3 }).x).toBe(8);
  });
});

describe('defaultStackLayout', () => {
  it('empile verticalement les widgets du catalogue', () => {
    const layout = defaultStackLayout(CATALOG);
    expect(layout).toEqual([
      { widgetId: 'res-cpu', x: 0, y: 0, w: 4, h: 3 },
      { widgetId: 'res-ram', x: 0, y: 3, w: 4, h: 3 },
      { widgetId: 'alerts', x: 0, y: 6, w: 5, h: 3 },
    ]);
  });
});

describe('mergePageConfig', () => {
  it('nouvel utilisateur (stored = null) → layout par défaut + bibliothèque vide', () => {
    expect(mergePageConfig(null, CATALOG, DEFAULT_LAYOUT)).toEqual({ layout: DEFAULT_LAYOUT, library: [] });
  });

  it('config cohérente → inchangée', () => {
    const stored: PageConfig = { layout: DEFAULT_LAYOUT, library: [] };
    expect(mergePageConfig(stored, CATALOG, DEFAULT_LAYOUT)).toEqual(stored);
  });

  it('widget retiré du catalogue (code évolué) → bibliothèque', () => {
    const stored: PageConfig = {
      layout: [item('res-cpu'), item('legacy-gauge', 8, 0, 4, 3)],
      library: [],
    };
    const merged = mergePageConfig(stored, CATALOG, DEFAULT_LAYOUT);
    expect(merged.layout.map((i) => i.widgetId).sort()).toEqual(['alerts', 'res-cpu', 'res-ram']);
    expect(merged.library).toEqual(['legacy-gauge']);
  });

  it('nouveau widget du catalogue → ajouté en fin de layout à sa taille par défaut', () => {
    const stored: PageConfig = { layout: [item('res-cpu')], library: [] };
    const merged = mergePageConfig(stored, CATALOG, DEFAULT_LAYOUT);
    // res-ram (w4 h3) empilé à y=3, puis alerts (w5 h3) à y=6
    expect(merged.layout.map((i) => i.widgetId)).toEqual(['res-cpu', 'res-ram', 'alerts']);
    expect(merged.layout).toContainEqual({ widgetId: 'res-ram', x: 0, y: 3, w: 4, h: 3 });
    expect(merged.layout).toContainEqual({ widgetId: 'alerts', x: 0, y: 6, w: 5, h: 3 });
  });

  it('widget retiré par lutilisateur (bibliothèque) → reste dans la bibliothèque', () => {
    const stored: PageConfig = { layout: [item('res-cpu'), item('res-ram')], library: ['alerts'] };
    const merged = mergePageConfig(stored, CATALOG, DEFAULT_LAYOUT);
    expect(merged.library).toEqual(['alerts']);
    expect(merged.layout.map((i) => i.widgetId)).toEqual(['res-cpu', 'res-ram']);
  });

  it('doublon layout/bibliothèque → le layout prime', () => {
    const stored: PageConfig = { layout: [item('res-cpu')], library: ['res-cpu'] };
    const merged = mergePageConfig(stored, CATALOG, DEFAULT_LAYOUT);
    expect(merged.library).toEqual([]);
    expect(merged.layout.some((i) => i.widgetId === 'res-cpu')).toBe(true);
  });

  it('id inconnu dans la bibliothèque → écarté (plus dans le catalogue)', () => {
    const stored: PageConfig = { layout: [item('res-cpu'), item('res-ram')], library: ['gone-widget', 'alerts'] };
    const merged = mergePageConfig(stored, CATALOG, DEFAULT_LAYOUT);
    expect(merged.library).toEqual(['alerts']);
  });

  it('positions utilisateur préservées (drag/resize)', () => {
    const stored: PageConfig = { layout: [item('res-cpu', 7, 2, 5, 4), item('res-ram'), item('alerts')], library: [] };
    const merged = mergePageConfig(stored, CATALOG, DEFAULT_LAYOUT);
    expect(merged.layout.find((i) => i.widgetId === 'res-cpu')).toEqual({ widgetId: 'res-cpu', x: 7, y: 2, w: 5, h: 4 });
  });

  it('clame la géométrie des items stockés', () => {
    const stored: PageConfig = { layout: [item('res-cpu', 50, 0, 30, 3), item('res-ram'), item('alerts')], library: [] };
    const merged = mergePageConfig(stored, CATALOG, DEFAULT_LAYOUT);
    const cpu = merged.layout.find((i) => i.widgetId === 'res-cpu')!;
    expect(cpu.w).toBe(12);
    expect(cpu.x).toBe(0);
  });

  it('endpoint dynamique (catalogue élargi) → ajouté ; catalogue réduit → bibliothèque', () => {
    const withEp = [...CATALOG, { id: 'ep-prod', title: 'Prod', default: { w: 4, h: 3 } }];
    const stored: PageConfig = { layout: DEFAULT_LAYOUT, library: [] };
    const added = mergePageConfig(stored, withEp, DEFAULT_LAYOUT);
    expect(added.layout.some((i) => i.widgetId === 'ep-prod')).toBe(true);

    const removed = mergePageConfig(added, CATALOG, DEFAULT_LAYOUT);
    expect(removed.library).toEqual(['ep-prod']);
    expect(removed.layout.some((i) => i.widgetId === 'ep-prod')).toBe(false);
  });
});

describe('removeWidget / addWidget', () => {
  const page: PageConfig = {
    layout: [item('res-cpu'), item('res-ram')],
    library: [],
  };

  it('retirer → layout − widget, bibliothèque + widget', () => {
    const next = removeWidget(page, 'res-ram');
    expect(next.layout.map((i) => i.widgetId)).toEqual(['res-cpu']);
    expect(next.library).toEqual(['res-ram']);
  });

  it('réinsérer depuis la bibliothèque → fin de grille, taille par défaut, retiré de la bibliothèque', () => {
    const next = addWidget(removeWidget(page, 'res-ram'), CATALOG.find((d) => d.id === 'res-ram')!);
    expect(next.library).toEqual([]);
    const last = next.layout[next.layout.length - 1];
    expect(last).toEqual({ widgetId: 'res-ram', x: 0, y: 3, w: 4, h: 3 });
  });

  it('réinsérer un widget déjà affiché → idempotent', () => {
    const next = addWidget(page, CATALOG[0]);
    expect(next).toEqual(page);
  });
});

describe('scopes (vmView / nodeView)', () => {
  it('setScopePage / getScopePage round-trip', () => {
    const cfg: UserConfig = setScopePage(null, 'vmView', 'ep1/102', { layout: [item('cpu')], library: ['net'] });
    expect(getScopePage(cfg, 'vmView', 'ep1/102')).toEqual({ layout: [item('cpu')], library: ['net'] });
    expect(getScopePage(cfg, 'vmView', 'ep1/999')).toBeNull();
    expect(getScopePage(cfg, 'overview')).toBeNull();
  });

  it('clearScopePage supprime le scope puis la map vidée', () => {
    let cfg: UserConfig = setScopePage(null, 'vmView', 'ep1/102', { layout: [], library: [] });
    cfg = clearScopePage(cfg, 'vmView', 'ep1/102');
    expect(cfg.pages.vmView).toBeUndefined();
    expect(cfg.schemaVersion).toBe(USER_CONFIG_SCHEMA_VERSION);
  });

  it('overview : set/clear sans scope', () => {
    const cfg = setScopePage(null, 'overview', undefined, { layout: [item('res-cpu')], library: [] });
    expect(getScopePage(cfg, 'overview')).toEqual({ layout: [item('res-cpu')], library: [] });
    expect(getScopePage(clearScopePage(cfg, 'overview', undefined), 'overview')).toBeNull();
  });

  it('endpointView / nodePage (hypervision v4) : round-trip + isolation des scopes', () => {
    let cfg: UserConfig = setScopePage(null, 'endpointView', 'ep1', { layout: [item('res-cpu')], library: ['pra'] });
    cfg = setScopePage(cfg, 'nodePage', 'ep1/pve1', { layout: [item('kpi-cpu')], library: ['vms'] });
    expect(getScopePage(cfg, 'endpointView', 'ep1')).toEqual({ layout: [item('res-cpu')], library: ['pra'] });
    expect(getScopePage(cfg, 'nodePage', 'ep1/pve1')).toEqual({ layout: [item('kpi-cpu')], library: ['vms'] });
    // Isolation : nodePage ne lit pas nodeView (catalogues distincts) et inversement.
    cfg = setScopePage(cfg, 'nodeView', 'ep1/pve1', { layout: [item('system')], library: [] });
    expect(getScopePage(cfg, 'nodeView', 'ep1/pve1')).toEqual({ layout: [item('system')], library: [] });
    expect(getScopePage(cfg, 'nodePage', 'ep1/pve1')).toEqual({ layout: [item('kpi-cpu')], library: ['vms'] });
    // clearScopePage supprime le scope puis la map vidée.
    cfg = clearScopePage(cfg, 'endpointView', 'ep1');
    expect(cfg.pages.endpointView).toBeUndefined();
    expect(getScopePage(cfg, 'nodePage', 'ep1/pve1')).toEqual({ layout: [item('kpi-cpu')], library: ['vms'] });
  });

  it('vmSummary / storageView / sensorHistory : round-trip + isolation des scopes', () => {
    let cfg: UserConfig = setScopePage(null, 'vmSummary', 'ep1/103', { layout: [item('vm-os')], library: ['capacity'] });
    cfg = setScopePage(cfg, 'storageView', 'ep1/local-lvm', { layout: [item('storage-occupancy')], library: [] });
    cfg = setScopePage(cfg, 'sensorHistory', 'pve1/cpu-core-0', { layout: [], library: ['history'] });
    expect(getScopePage(cfg, 'vmSummary', 'ep1/103')).toEqual({ layout: [item('vm-os')], library: ['capacity'] });
    expect(getScopePage(cfg, 'storageView', 'ep1/local-lvm')).toEqual({ layout: [item('storage-occupancy')], library: [] });
    expect(getScopePage(cfg, 'sensorHistory', 'pve1/cpu-core-0')).toEqual({ layout: [], library: ['history'] });
    // Isolation : vmSummary ne lit pas vmView (Monitor) et inversement.
    cfg = setScopePage(cfg, 'vmView', 'ep1/103', { layout: [item('cpu')], library: [] });
    expect(getScopePage(cfg, 'vmView', 'ep1/103')).toEqual({ layout: [item('cpu')], library: [] });
    expect(getScopePage(cfg, 'vmSummary', 'ep1/103')).toEqual({ layout: [item('vm-os')], library: ['capacity'] });
    // clearScopePage supprime le scope puis la map vidée.
    cfg = clearScopePage(cfg, 'storageView', 'ep1/local-lvm');
    expect(cfg.pages.storageView).toBeUndefined();
    expect(getScopePage(cfg, 'vmSummary', 'ep1/103')).toEqual({ layout: [item('vm-os')], library: ['capacity'] });
  });

  it('nodeSummary : round-trip + isolation vis-à-vis de nodeView (Monitor nœud)', () => {
    let cfg: UserConfig = setScopePage(null, 'nodeSummary', 'ep1/pve1', { layout: [item('kpi-cpu')], library: ['capacity-disk'] });
    expect(getScopePage(cfg, 'nodeSummary', 'ep1/pve1')).toEqual({ layout: [item('kpi-cpu')], library: ['capacity-disk'] });
    // Isolation : nodeSummary (Résumé) ne lit pas nodeView (Monitor) et inversement.
    cfg = setScopePage(cfg, 'nodeView', 'ep1/pve1', { layout: [item('cpu')], library: [] });
    expect(getScopePage(cfg, 'nodeView', 'ep1/pve1')).toEqual({ layout: [item('cpu')], library: [] });
    expect(getScopePage(cfg, 'nodeSummary', 'ep1/pve1')).toEqual({ layout: [item('kpi-cpu')], library: ['capacity-disk'] });
    // clearScopePage supprime le scope puis la map vidée.
    cfg = clearScopePage(cfg, 'nodeSummary', 'ep1/pve1');
    expect(cfg.pages.nodeSummary).toBeUndefined();
    expect(getScopePage(cfg, 'nodeView', 'ep1/pve1')).toEqual({ layout: [item('cpu')], library: [] });
  });

  it('clés PROPREMENT v5 (overviewV5 / endpointViewV5 / nodePageV5) : round-trip + indépendance des clés legacy (plan 02 G.4 option b)', () => {
    // overviewV5 : layout unique comme overview, mais clé distincte.
    let cfg: UserConfig = setScopePage(null, 'overviewV5', undefined, { layout: [item('res-cpu')], library: ['res-ram'] });
    expect(getScopePage(cfg, 'overviewV5')).toEqual({ layout: [item('res-cpu')], library: ['res-ram'] });
    // Écriture v5 → la clé legacy v2/v3/v4 n'est PAS touchée.
    cfg = setScopePage(cfg, 'overview', undefined, { layout: [item('kpi-row')], library: [] });
    expect(getScopePage(cfg, 'overviewV5')).toEqual({ layout: [item('res-cpu')], library: ['res-ram'] });
    expect(getScopePage(cfg, 'overview')).toEqual({ layout: [item('kpi-row')], library: [] });
    // Pages scopées v5 : round-trip + isolation scope par scope.
    cfg = setScopePage(cfg, 'endpointViewV5', 'ep1', { layout: [item('res-cpu')], library: [] });
    cfg = setScopePage(cfg, 'nodePageV5', 'ep1/pve1', { layout: [item('kpi-cpu')], library: ['vms'] });
    expect(getScopePage(cfg, 'endpointViewV5', 'ep1')).toEqual({ layout: [item('res-cpu')], library: [] });
    expect(getScopePage(cfg, 'nodePageV5', 'ep1/pve1')).toEqual({ layout: [item('kpi-cpu')], library: ['vms'] });
    // Les clés legacy (endpointView / nodePage) restent intactes.
    cfg = setScopePage(cfg, 'endpointView', 'ep1', { layout: [item('kpi-row')], library: [] });
    cfg = setScopePage(cfg, 'nodePage', 'ep1/pve1', { layout: [item('kpi-row')], library: [] });
    expect(getScopePage(cfg, 'endpointViewV5', 'ep1')).toEqual({ layout: [item('res-cpu')], library: [] });
    expect(getScopePage(cfg, 'nodePageV5', 'ep1/pve1')).toEqual({ layout: [item('kpi-cpu')], library: ['vms'] });
    // clearScopePage sur les clés v5 → seulement la clé v5 disparaît.
    cfg = clearScopePage(cfg, 'overviewV5', undefined);
    expect(getScopePage(cfg, 'overviewV5')).toBeNull();
    expect(getScopePage(cfg, 'overview')).toEqual({ layout: [item('kpi-row')], library: [] });
  });

  it('clés PROPREMENT v6 : round-trip, parsing et indépendance avec v5', () => {
    let cfg: UserConfig = setScopePage(null, 'overviewV5', undefined, { layout: [item('res-cpu')], library: [] });
    cfg = setScopePage(cfg, 'overviewV6', undefined, { layout: [item('res-ram')], library: ['alerts'] });
    cfg = setScopePage(cfg, 'endpointViewV5', 'ep1', { layout: [item('res-cpu')], library: [] });
    cfg = setScopePage(cfg, 'endpointViewV6', 'ep1', { layout: [item('res-ram')], library: [] });
    cfg = setScopePage(cfg, 'nodePageV5', 'ep1/pve1', { layout: [item('kpi-cpu')], library: [] });
    cfg = setScopePage(cfg, 'nodePageV6', 'ep1/pve1', { layout: [item('kpi-ram')], library: [] });
    expect(getScopePage(cfg, 'overviewV6')).toEqual({ layout: [item('res-ram')], library: ['alerts'] });
    expect(getScopePage(cfg, 'endpointViewV6', 'ep1')).toEqual({ layout: [item('res-ram')], library: [] });
    expect(getScopePage(cfg, 'nodePageV6', 'ep1/pve1')).toEqual({ layout: [item('kpi-ram')], library: [] });
    expect(getScopePage(cfg, 'overviewV5')).toEqual({ layout: [item('res-cpu')], library: [] });
    expect(getScopePage(cfg, 'endpointViewV5', 'ep1')).toEqual({ layout: [item('res-cpu')], library: [] });
    expect(getScopePage(cfg, 'nodePageV5', 'ep1/pve1')).toEqual({ layout: [item('kpi-cpu')], library: [] });
    cfg = clearScopePage(cfg, 'overviewV6', undefined);
    expect(getScopePage(cfg, 'overviewV6')).toBeNull();
    expect(getScopePage(cfg, 'overviewV5')).not.toBeNull();

    const raw = JSON.parse(JSON.stringify(cfg));
    raw.pages.overviewV6 = { layout: [item('res-ram')], library: [] };
    raw.pages.endpointViewV6 = { ep1: { layout: [item('res-ram')], library: [] } };
    raw.pages.nodePageV6 = { 'ep1/pve1': { layout: [item('kpi-ram')], library: [] } };
    const parsed = parseUserConfig(raw)!;
    expect(parsed.pages.overviewV6?.layout).toEqual([item('res-ram')]);
    expect(parsed.pages.endpointViewV6?.ep1?.layout).toEqual([item('res-ram')]);
    expect(parsed.pages.nodePageV6?.['ep1/pve1']?.layout).toEqual([item('kpi-ram')]);
    expect(parseUserConfig({ schemaVersion: USER_CONFIG_SCHEMA_VERSION, pages: { overviewV6: 'nope' } })).toBeNull();
    expect(parseUserConfig({ schemaVersion: USER_CONFIG_SCHEMA_VERSION, pages: { endpointViewV6: { ep1: 'nope' } } })).toBeNull();
    expect(parseUserConfig({ schemaVersion: USER_CONFIG_SCHEMA_VERSION, pages: { nodePageV6: 'nope' } })).toBeNull();
  });
});

describe('parseUserConfig (validation serveur)', () => {
  const valid = {
    schemaVersion: USER_CONFIG_SCHEMA_VERSION,
    pages: {
      overview: { layout: [item('res-cpu')], library: ['alerts'] },
      vmView: { 'ep1/102': { layout: [item('cpu')], library: [] } },
      nodeView: { 'ep1/pve1': { layout: [], library: ['net'] } },
      endpointView: { ep1: { layout: [item('res-cpu')], library: [] } },
      nodePage: { 'ep1/pve1': { layout: [item('kpi-cpu')], library: ['vms'] } },
      vmSummary: { 'ep1/103': { layout: [item('vm-os')], library: ['capacity'] } },
      nodeSummary: { 'ep1/pve1': { layout: [item('kpi-cpu')], library: ['capacity-disk'] } },
      storageView: { 'ep1/local-lvm': { layout: [item('storage-occupancy')], library: [] } },
      sensorHistory: { 'pve1/cpu-core-0': { layout: [], library: ['history'] } },
    },
  };

  it('parse les scopes endpointView / nodePage (hypervision v4)', () => {
    const parsed = parseUserConfig(JSON.parse(JSON.stringify(valid)))!;
    expect(parsed.pages.endpointView?.['ep1']).toEqual({ layout: [item('res-cpu')], library: [] });
    expect(parsed.pages.nodePage?.['ep1/pve1']).toEqual({ layout: [item('kpi-cpu')], library: ['vms'] });
    // Une forme invalide dans un nouveau scope → rejet (400).
    expect(
      parseUserConfig({ schemaVersion: USER_CONFIG_SCHEMA_VERSION, pages: { endpointView: 'nope' } }),
    ).toBeNull();
    expect(parseUserConfig({ schemaVersion: USER_CONFIG_SCHEMA_VERSION, pages: { nodePage: { 'a/b': 'nope' } } })).toBeNull();
  });

  it('parse les scopes vmSummary / storageView / sensorHistory', () => {
    const parsed = parseUserConfig(JSON.parse(JSON.stringify(valid)))!;
    expect(parsed.pages.vmSummary?.['ep1/103']).toEqual({ layout: [item('vm-os')], library: ['capacity'] });
    expect(parsed.pages.storageView?.['ep1/local-lvm']).toEqual({ layout: [item('storage-occupancy')], library: [] });
    expect(parsed.pages.sensorHistory?.['pve1/cpu-core-0']).toEqual({ layout: [], library: ['history'] });
    // Une forme invalide dans un nouveau scope → rejet (400).
    expect(
      parseUserConfig({ schemaVersion: USER_CONFIG_SCHEMA_VERSION, pages: { vmSummary: 'nope' } }),
    ).toBeNull();
    expect(parseUserConfig({ schemaVersion: USER_CONFIG_SCHEMA_VERSION, pages: { sensorHistory: { 'a/b': 'nope' } } })).toBeNull();
  });

  it('parse le scope nodeSummary (Résumé nœud) et rejette une forme invalide', () => {
    const parsed = parseUserConfig(JSON.parse(JSON.stringify(valid)))!;
    expect(parsed.pages.nodeSummary?.['ep1/pve1']).toEqual({ layout: [item('kpi-cpu')], library: ['capacity-disk'] });
    expect(parseUserConfig({ schemaVersion: USER_CONFIG_SCHEMA_VERSION, pages: { nodeSummary: 'nope' } })).toBeNull();
    expect(parseUserConfig({ schemaVersion: USER_CONFIG_SCHEMA_VERSION, pages: { nodeSummary: { 'a/b': 'nope' } } })).toBeNull();
  });

  it('parse les clés PROPREMENT v5 (overviewV5 / endpointViewV5 / nodePageV5) et rejette une forme invalide', () => {
    const raw = JSON.parse(JSON.stringify(valid));
    raw.pages.overviewV5 = { layout: [item('res-cpu')], library: ['res-ram'] };
    raw.pages.endpointViewV5 = { ep1: { layout: [item('res-cpu')], library: [] } };
    raw.pages.nodePageV5 = { 'ep1/pve1': { layout: [item('kpi-cpu')], library: ['vms'] } };
    const parsed = parseUserConfig(raw)!;
    expect(parsed.pages.overviewV5).toEqual({ layout: [item('res-cpu')], library: ['res-ram'] });
    expect(parsed.pages.endpointViewV5?.['ep1']).toEqual({ layout: [item('res-cpu')], library: [] });
    expect(parsed.pages.nodePageV5?.['ep1/pve1']).toEqual({ layout: [item('kpi-cpu')], library: ['vms'] });
    // Les clés legacy restent parsées indépendamment (coexistence).
    expect(parsed.pages.overview).toEqual({ layout: [item('res-cpu')], library: ['alerts'] });
    // Formes invalides → rejet (400).
    expect(parseUserConfig({ schemaVersion: USER_CONFIG_SCHEMA_VERSION, pages: { overviewV5: 'nope' } })).toBeNull();
    expect(parseUserConfig({ schemaVersion: USER_CONFIG_SCHEMA_VERSION, pages: { endpointViewV5: { ep1: 'nope' } } })).toBeNull();
    expect(parseUserConfig({ schemaVersion: USER_CONFIG_SCHEMA_VERSION, pages: { nodePageV5: 'nope' } })).toBeNull();
  });

  it('accepte une config valide et clame la géométrie', () => {
    const raw = JSON.parse(JSON.stringify(valid));
    raw.pages.overview!.layout[0] = { widgetId: 'res-cpu', x: 99, y: -1, w: 99, h: 200 };
    const parsed = parseUserConfig(raw)!;
    expect(parsed).not.toBeNull();
    const i = parsed.pages.overview!.layout[0];
    expect(i.w).toBe(12);
    expect(i.x).toBe(0);
    expect(i.y).toBe(0);
    expect(i.h).toBe(50);
  });

  it('dédoublonne layout et bibliothèque', () => {
    const parsed = parseUserConfig({
      schemaVersion: USER_CONFIG_SCHEMA_VERSION,
      pages: { overview: { layout: [item('a'), item('a')], library: ['a', 'b', 'b'] } },
    })!;
    expect(parsed.pages.overview!.layout).toHaveLength(1);
    expect(parsed.pages.overview!.library).toEqual(['b']);
  });

  it('rejette : schemaVersion, forme, ids, limites', () => {
    expect(parseUserConfig(null)).toBeNull();
    expect(parseUserConfig('x')).toBeNull();
    expect(parseUserConfig({ schemaVersion: 99, pages: {} })).toBeNull();
    expect(parseUserConfig({ schemaVersion: USER_CONFIG_SCHEMA_VERSION, pages: 'nope' })).toBeNull();
    expect(parseUserConfig({ schemaVersion: USER_CONFIG_SCHEMA_VERSION, pages: { overview: { layout: 'nope' } } })).toBeNull();
    expect(parseUserConfig({ schemaVersion: USER_CONFIG_SCHEMA_VERSION, pages: { overview: { layout: [{}] } } })).toBeNull();
    expect(parseUserConfig({ schemaVersion: USER_CONFIG_SCHEMA_VERSION, pages: { overview: { layout: [item('a')], library: [42] } } })).toBeNull();
    const big = {
      schemaVersion: USER_CONFIG_SCHEMA_VERSION,
      pages: { overview: { layout: Array.from({ length: 201 }, (_, n) => item(`w${n}`)), library: [] } },
    };
    expect(parseUserConfig(big)).toBeNull();
    expect(parseUserConfig({ schemaVersion: USER_CONFIG_SCHEMA_VERSION, pages: { vmView: 'nope' } })).toBeNull();
  });

  it('les pages absentes restent absentes (pas de fabrication)', () => {
    const parsed = parseUserConfig({ schemaVersion: USER_CONFIG_SCHEMA_VERSION, pages: {} })!;
    expect(Object.keys(parsed.pages)).toEqual([]);
  });
});

// --- #60 : ordre personnalisé du menu des modules --------------------------------

describe('parseUserConfig — menu (GitHub #60)', () => {
  it('menu absent → undefined (ordre par défaut)', () => {
    const parsed = parseUserConfig({ schemaVersion: USER_CONFIG_SCHEMA_VERSION, pages: {} })!;
    expect(parsed.menu).toBeUndefined();
  });

  it('menu valide conservé + dédoublonné (premier gagne)', () => {
    const parsed = parseUserConfig({
      schemaVersion: USER_CONFIG_SCHEMA_VERSION,
      pages: {},
      menu: ['b:x', 'a:y', 'b:x'],
    })!;
    expect(parsed.menu).toEqual(['b:x', 'a:y']);
  });

  it('menu vide → conservé tel quel (équivalent défaut au rendu)', () => {
    const parsed = parseUserConfig({ schemaVersion: USER_CONFIG_SCHEMA_VERSION, pages: {}, menu: [] })!;
    expect(parsed.menu).toEqual([]);
  });

  it('rejette : non-tableau, éléments invalides, id vide/trop long, plafond', () => {
    const base = { schemaVersion: USER_CONFIG_SCHEMA_VERSION, pages: {} };
    expect(parseUserConfig({ ...base, menu: 'nope' })).toBeNull();
    expect(parseUserConfig({ ...base, menu: [42] })).toBeNull();
    expect(parseUserConfig({ ...base, menu: [''] })).toBeNull();
    expect(parseUserConfig({ ...base, menu: ['x'.repeat(129)] })).toBeNull();
    expect(parseUserConfig({ ...base, menu: Array.from({ length: 101 }, (_, i) => `k${i}`) })).toBeNull();
  });

  it('les pages et le menu coexistent', () => {
    const parsed = parseUserConfig({
      schemaVersion: USER_CONFIG_SCHEMA_VERSION,
      pages: { overview: { layout: [], library: [] } },
      menu: ['a:1'],
    })!;
    expect(parsed.pages.overview).toEqual({ layout: [], library: [] });
    expect(parsed.menu).toEqual(['a:1']);
  });
});

describe('applyMenuOrder (GitHub #60)', () => {
  const keyOf = (i: { id: string; order?: number }) => i.id;
  const orderOf = (i: { id: string; order?: number }) => i.order ?? 100;
  const m = (id: string, order?: number) => ({ id, order });

  it('menu absent/vide → liste laissée telle quelle', () => {
    const items = [m('a', 1), m('b', 2)];
    expect(applyMenuOrder(items, undefined, keyOf, orderOf)).toBe(items);
    expect(applyMenuOrder(items, [], keyOf, orderOf)).toBe(items);
    expect(applyMenuOrder(items, null, keyOf, orderOf)).toBe(items);
  });

  it('clés connues → position du menu (pas l’ordre par défaut)', () => {
    const items = [m('a', 1), m('b', 2), m('c', 3)];
    const out = applyMenuOrder(items, ['c', 'a', 'b'], keyOf, orderOf);
    expect(out.map((i) => i.id)).toEqual(['c', 'a', 'b']);
  });

  it('clés inconnues (plugins/versions futurs) → EN FIN, triées par order défaut', () => {
    const items = [m('known1', 5), m('known2', 10), m('newest', 30), m('newer', 20)];
    const out = applyMenuOrder(items, ['known2'], keyOf, orderOf);
    expect(out.map((i) => i.id)).toEqual(['known2', 'known1', 'newer', 'newest']);
  });

  it('doublon dans le menu → premier gagne', () => {
    const items = [m('a'), m('b')];
    const out = applyMenuOrder(items, ['b', 'b', 'a'], keyOf, orderOf);
    expect(out.map((i) => i.id)).toEqual(['b', 'a']);
  });

  it('menu partiel (sous-ensemble visible) → les absents finissent', () => {
    const items = [m('a', 10), m('b', 20), m('c', 30)];
    const out = applyMenuOrder(items, ['c'], keyOf, orderOf);
    expect(out.map((i) => i.id)).toEqual(['c', 'a', 'b']);
  });

  it('n’a pas d’effet de bord sur la liste d’origine', () => {
    const items = [m('a'), m('b')];
    applyMenuOrder(items, ['b', 'a'], keyOf, orderOf);
    expect(items.map((i) => i.id)).toEqual(['a', 'b']);
  });
});

describe('setMenuOrder (GitHub #60)', () => {
  const cfgWithPages: UserConfig = {
    schemaVersion: USER_CONFIG_SCHEMA_VERSION,
    pages: { overview: { layout: [], library: [] } },
    lastUpdated: 'x',
  };

  it('pose le menu et PRÉSERVE les pages', () => {
    const out = setMenuOrder(cfgWithPages, ['a:1', 'b:2']);
    expect(out.menu).toEqual(['a:1', 'b:2']);
    expect(out.pages.overview).toEqual({ layout: [], library: [] });
  });

  it('null → supprime la clé (reset ordre)', () => {
    const cfg = setMenuOrder(cfgWithPages, ['a:1']);
    const out = setMenuOrder(cfg, null);
    expect(out.menu).toBeUndefined();
    expect(out.pages.overview).toBeDefined();
  });

  it('config absente → base neuve + menu', () => {
    const out = setMenuOrder(null, ['a:1']);
    expect(out).toEqual({ schemaVersion: USER_CONFIG_SCHEMA_VERSION, pages: {}, lastUpdated: '', menu: ['a:1'] });
  });

  it('setScopePage / clearScopePage préservent un menu existant', () => {
    const cfg = setMenuOrder(cfgWithPages, ['a:1']);
    const afterSet = setScopePage(cfg, 'overview', undefined, { layout: [], library: [] });
    expect(afterSet.menu).toEqual(['a:1']);
    const afterClear = clearScopePage(afterSet, 'overview', undefined);
    expect(afterClear.menu).toEqual(['a:1']);
  });
});

// --- #61 (G9) : favoris par user -------------------------------------------------------

describe('parseUserConfig — favorites (GitHub #61)', () => {
  const base = { schemaVersion: USER_CONFIG_SCHEMA_VERSION, pages: {} };

  it('favorites absentes → undefined (aucun favori)', () => {
    const parsed = parseUserConfig(base)!;
    expect(parsed.favorites).toBeUndefined();
  });

  it('favoris valides conservés dans l’ordre + dédoublonnés (kind+endpoint+porteur)', () => {
    const parsed = parseUserConfig({
      ...base,
      favorites: [
        { kind: 'vm', endpoint: 'ep1', vmid: 101 },
        { kind: 'node', endpoint: 'ep1', node: 'pve1' },
        { kind: 'vm', endpoint: 'ep1', vmid: 101 }, // doublon exact → ignoré
        { kind: 'vm', endpoint: 'ep2', vmid: 101 }, // même vmid, autre endpoint → distinct
      ],
    })!;
    expect(parsed.favorites).toEqual([
      { kind: 'vm', endpoint: 'ep1', vmid: 101 },
      { kind: 'node', endpoint: 'ep1', node: 'pve1' },
      { kind: 'vm', endpoint: 'ep2', vmid: 101 },
    ]);
  });

  it('champs superflus ignorés (forme canonique repart)', () => {
    const parsed = parseUserConfig({
      ...base,
      favorites: [{ kind: 'vm', endpoint: 'ep1', vmid: 101, node: 'ignore-moi', x: 42 }],
    })!;
    expect(parsed.favorites).toEqual([{ kind: 'vm', endpoint: 'ep1', vmid: 101 }]);
  });

  it('rejette : non-tableau, plafond 201, entrées invalides', () => {
    expect(parseUserConfig({ ...base, favorites: 'nope' })).toBeNull();
    expect(
      parseUserConfig({ ...base, favorites: Array.from({ length: 201 }, (_, i) => ({ kind: 'node', endpoint: 'ep', node: `n${i}` })) }),
    ).toBeNull();
    // Entrées invalides → null (strict comme le reste).
    expect(parseUserConfig({ ...base, favorites: [null] })).toBeNull();
    expect(parseUserConfig({ ...base, favorites: ['vm'] })).toBeNull();
    expect(parseUserConfig({ ...base, favorites: [{ kind: 'host', endpoint: 'ep' }] })).toBeNull(); // kind inconnu
    expect(parseUserConfig({ ...base, favorites: [{ kind: 'vm' }] })).toBeNull(); // endpoint manquant
    expect(parseUserConfig({ ...base, favorites: [{ kind: 'vm', endpoint: '' }] })).toBeNull(); // endpoint vide
    expect(parseUserConfig({ ...base, favorites: [{ kind: 'vm', endpoint: 'e', vmid: 0 }] })).toBeNull(); // vmid < 1
    expect(parseUserConfig({ ...base, favorites: [{ kind: 'vm', endpoint: 'e', vmid: 1.5 }] })).toBeNull(); // non entier
    expect(parseUserConfig({ ...base, favorites: [{ kind: 'vm', endpoint: 'e' }] })).toBeNull(); // vmid manquant
    expect(parseUserConfig({ ...base, favorites: [{ kind: 'node', endpoint: 'e' }] })).toBeNull(); // node manquant
    expect(parseUserConfig({ ...base, favorites: [{ kind: 'node', endpoint: 'e', node: '' }] })).toBeNull(); // node vide
  });

  it('favorites coexistent avec menu et pages', () => {
    const parsed = parseUserConfig({
      ...base,
      menu: ['a:1'],
      favorites: [{ kind: 'node', endpoint: 'ep', node: 'pve1' }],
      pages: { overview: { layout: [], library: [] } },
    })!;
    expect(parsed.menu).toEqual(['a:1']);
    expect(parsed.favorites).toHaveLength(1);
    expect(parsed.pages.overview).toEqual({ layout: [], library: [] });
  });
});

describe('toggleFavorite (GitHub #61)', () => {
  const vm = { kind: 'vm' as const, endpoint: 'ep1', vmid: 101 };
  const node = { kind: 'node' as const, endpoint: 'ep1', node: 'pve1' };

  it('config absente → base neuve + favori ajouté', () => {
    const out = toggleFavorite(null, vm);
    expect(out.favorites).toEqual([vm]);
    expect(out.schemaVersion).toBe(USER_CONFIG_SCHEMA_VERSION);
  });

  it('épingle puis désépingle (retour à la clé supprimée si liste vide)', () => {
    const added = toggleFavorite(null, vm);
    const removed = toggleFavorite(added, vm);
    expect(removed.favorites).toBeUndefined();
  });

  it('dédoublonne : épinger deux fois la même référence → une seule entrée', () => {
    const once = toggleFavorite(null, vm);
    const twice = toggleFavorite(once, vm); // même ref → retrait (toggle)
    expect(twice.favorites).toBeUndefined();
    // Variante : référence équivalente mais objet distinct → dédup par valeur.
    const other = toggleFavorite(null, { ...vm });
    expect(other.favorites).toHaveLength(1);
  });

  it('VM et nœud du même endpoint sont deux favoris distincts', () => {
    let cfg = toggleFavorite(null, vm);
    cfg = toggleFavorite(cfg, node);
    expect(cfg.favorites).toEqual([vm, node]);
    // Retrait du nœud → la VM survit.
    const after = toggleFavorite(cfg, node);
    expect(after.favorites).toEqual([vm]);
  });

  it('PRÉSERVE menu et pages (spread ...config)', () => {
    const withAll: UserConfig = {
      schemaVersion: USER_CONFIG_SCHEMA_VERSION,
      menu: ['a:1'],
      pages: { overview: { layout: [], library: [] } },
      lastUpdated: 'x',
    };
    const out = toggleFavorite(withAll, vm);
    expect(out.menu).toEqual(['a:1']);
    expect(out.pages.overview).toEqual({ layout: [], library: [] });
    expect(out.favorites).toEqual([vm]);
  });

  it('plafond MAX_FAVORITES_ITEMS : ajout ignoré au-delà, retrait toujours possible', () => {
    let cfg: UserConfig | null = null;
    for (let i = 1; i <= 200; i++) cfg = toggleFavorite(cfg, { kind: 'node', endpoint: 'ep', node: `n${i}` });
    expect(cfg!.favorites).toHaveLength(200);
    const overflow = toggleFavorite(cfg!, { kind: 'node', endpoint: 'ep', node: 'n201' });
    expect(overflow.favorites).toHaveLength(200);
    // Retre un existant passe même au plafond.
    const removed = toggleFavorite(cfg!, { kind: 'node', endpoint: 'ep', node: 'n1' });
    expect(removed.favorites).toHaveLength(199);
  });

  it('n’a pas d’effet de bord sur la config d’origine', () => {
    const cfg: UserConfig = { schemaVersion: USER_CONFIG_SCHEMA_VERSION, pages: {}, lastUpdated: '' };
    toggleFavorite(cfg, vm);
    expect(cfg.favorites).toBeUndefined();
  });
});

describe('resolveFavorites (GitHub #61)', () => {
  const leaf = (ep: string, nodeName: string, vmid: number, name: string): VmTreeNode => ({
    id: `${ep}/${nodeName}/${vmid}`,
    label: name,
    kind: 'vm',
    vmCount: 1,
    runningCount: 1,
    vmid,
    type: 'qemu',
    status: 'running',
  });
  const branch = (ep: string, nodeName: string, children: VmTreeNode[]): VmTreeNode => ({
    id: `${ep}/${nodeName}`,
    label: nodeName,
    kind: 'node',
    vmCount: children.length,
    runningCount: children.length,
    children,
  });
  const endpointNode = (ep: string, children: VmTreeNode[]): VmTreeNode => ({
    id: ep,
    label: ep,
    kind: 'endpoint',
    vmCount: children.reduce((s, c) => s + c.vmCount, 0),
    runningCount: children.reduce((s, c) => s + c.runningCount, 0),
    children,
  });
  const dc = (...endpoints: VmTreeNode[]): VmTreeNode => ({
    id: 'dc',
    label: 'Datacenter',
    kind: 'datacenter',
    vmCount: endpoints.reduce((s, c) => s + c.vmCount, 0),
    runningCount: endpoints.reduce((s, c) => s + c.runningCount, 0),
    children: endpoints,
  });

  const tree = dc(
    endpointNode('ep1', [branch('ep1', 'pve1', [leaf('ep1', 'pve1', 101, 'web-01')]), branch('ep1', 'pve2', [leaf('ep1', 'pve2', 202, 'db-01')])]),
    endpointNode('ep2', [branch('ep2', 'pveA', [leaf('ep2', 'pveA', 101, 'autre-101')])]),
  );

  it('favoris absents/vide → []', () => {
    expect(resolveFavorites(undefined, tree)).toEqual([]);
    expect(resolveFavorites([], tree)).toEqual([]);
    expect(resolveFavorites(null, tree)).toEqual([]);
  });

  it('VM résolue par (endpoint, vmid) avec label/statut du nœud courant', () => {
    const out = resolveFavorites([{ kind: 'vm', endpoint: 'ep1', vmid: 101 }], tree);
    expect(out).toHaveLength(1);
    expect(out[0].node.id).toBe('ep1/pve1/101');
    expect(out[0].node.label).toBe('web-01');
  });

  it('le favori suit la VM après MIGRATION (nœud de la référence ignoré)', () => {
    // La référence pointe sur l'ancien nœud ; l'arbre live l'a déplacée sur pve2.
    const out = resolveFavorites([{ kind: 'vm', endpoint: 'ep1', vmid: 101 }], tree);
    expect(out[0].node.id).toBe('ep1/pve1/101'); // résolution par valeur, pas par chemin stocké
    // Arbre « après migration » : la même VM sous pve2.
    const migrated = dc(endpointNode('ep1', [branch('ep1', 'pve2', [leaf('ep1', 'pve2', 101, 'web-01')])]));
    const out2 = resolveFavorites([{ kind: 'vm', endpoint: 'ep1', vmid: 101 }], migrated);
    expect(out2[0].node.id).toBe('ep1/pve2/101');
  });

  it('même vmid sur deux endpoints → désambiguïsation par endpoint', () => {
    const out = resolveFavorites([{ kind: 'vm', endpoint: 'ep2', vmid: 101 }], tree);
    expect(out[0].node.label).toBe('autre-101');
  });

  it('nœud résolue par (endpoint, node)', () => {
    const out = resolveFavorites([{ kind: 'node', endpoint: 'ep1', node: 'pve2' }], tree);
    expect(out).toHaveLength(1);
    expect(out[0].node.id).toBe('ep1/pve2');
  });

  it('références inconnues (machine supprimée, endpoint retiré) → ignorées', () => {
    const out = resolveFavorites(
      [
        { kind: 'vm', endpoint: 'ep1', vmid: 999 },
        { kind: 'node', endpoint: 'ep1', node: 'pve9' },
        { kind: 'vm', endpoint: 'epX', vmid: 101 },
        { kind: 'node', endpoint: 'epX', node: 'x' },
      ],
      tree,
    );
    expect(out).toEqual([]);
  });

  it('ordre de sortie = ordre de la liste de favoris (insertion)', () => {
    const out = resolveFavorites(
      [
        { kind: 'node', endpoint: 'ep1', node: 'pve2' },
        { kind: 'vm', endpoint: 'ep1', vmid: 101 },
      ],
      tree,
    );
    expect(out.map((e) => e.node.id)).toEqual(['ep1/pve2', 'ep1/pve1/101']);
  });
});

// --- #64 (polish G4 bis) : favoris de PAGE (menu général) ------------------------

describe('favoriteKey (GitHub #64)', () => {
  it('clé distincte par kind et par porteur', () => {
    expect(favoriteKey({ kind: 'vm', endpoint: 'ep1', vmid: 101 })).toBe('vm|ep1|101');
    expect(favoriteKey({ kind: 'node', endpoint: 'ep1', node: 'pve1' })).toBe('node|ep1|pve1');
    expect(favoriteKey({ kind: 'page', page: 'timeline:timeline' })).toBe('page|timeline:timeline');
  });
});

describe('parseUserConfig — favorites page (GitHub #64)', () => {
  const base = { schemaVersion: USER_CONFIG_SCHEMA_VERSION, pages: {} };

  it('favori page valide conservé (clé composée pluginId:menuId) + dédoublonné', () => {
    const parsed = parseUserConfig({
      ...base,
      favorites: [
        { kind: 'page', page: 'timeline:timeline' },
        { kind: 'page', page: 'timeline:timeline' }, // doublon → ignoré
        { kind: 'vm', endpoint: 'ep1', vmid: 101 }, // coexistence vm/node/page
        { kind: 'page', page: 'audit:audit' },
      ],
    })!;
    expect(parsed.favorites).toEqual([
      { kind: 'page', page: 'timeline:timeline' },
      { kind: 'vm', endpoint: 'ep1', vmid: 101 },
      { kind: 'page', page: 'audit:audit' },
    ]);
  });

  it('page : champs superflus ignorés (endpoint/vmid non requis)', () => {
    const parsed = parseUserConfig({
      ...base,
      favorites: [{ kind: 'page', page: 'a:b', endpoint: 'ep', vmid: 5 }],
    })!;
    expect(parsed.favorites).toEqual([{ kind: 'page', page: 'a:b' }]);
  });

  it('rejette : page vide / non string / trop longue / manquante', () => {
    expect(parseUserConfig({ ...base, favorites: [{ kind: 'page' }] })).toBeNull();
    expect(parseUserConfig({ ...base, favorites: [{ kind: 'page', page: '' }] })).toBeNull();
    expect(parseUserConfig({ ...base, favorites: [{ kind: 'page', page: 42 }] })).toBeNull();
    expect(parseUserConfig({ ...base, favorites: [{ kind: 'page', page: 'x'.repeat(129) }] })).toBeNull(); // > MAX_MENU_ID_LEN
  });
});

describe('toggleFavorite — page (GitHub #64)', () => {
  const page = { kind: 'page' as const, page: 'timeline:timeline' };

  it('épingle puis désépingle une page (retour à la clé supprimée si liste vide)', () => {
    const on = toggleFavorite(null, page);
    expect(on.favorites).toEqual([page]);
    const off = toggleFavorite(on, page);
    expect(off.favorites).toBeUndefined();
  });

  it('coexistence vm + page dans la même liste (toggle indépendant)', () => {
    const vm = { kind: 'vm' as const, endpoint: 'ep1', vmid: 101 };
    const both = toggleFavorite(toggleFavorite(null, vm), page);
    expect(both.favorites).toEqual([vm, page]);
    const withoutPage = toggleFavorite(both, page);
    expect(withoutPage.favorites).toEqual([vm]);
  });
});

describe('resolveFavorites — page ignorée (GitHub #64)', () => {
  it('les références page ne sont pas des nœuds d’arbre → ignorées par resolveFavorites', () => {
    //resolveFavorites est testé plus haut avec un arbre factice ; ici on vérifie
    //seulement que la narrowed ne plante pas et ignore page.
    const tree = { id: 'dc', kind: 'datacenter', children: [] } as unknown as VmTreeNode;
    const out = resolveFavorites([{ kind: 'page', page: 'timeline:timeline' }], tree);
    expect(out).toEqual([]);
  });
});

// ———————————————————————————————————————————————————————————————————————————
// S6.2 (plan 15) — réglages par carte (settings), defaultInLibrary, schéma 2.
// ———————————————————————————————————————————————————————————————————————————

describe('parseWidgetSettings (S6.2)', () => {
  it('round-trip : scalaires conservés tels quels', () => {
    const raw = { 'res-cpu': { timeframe: 'week', dense: true, factor: 1.5 } };
    expect(parseWidgetSettings(raw)).toEqual(raw);
  });

  it('borne 32 clés/widget : le surplus est ignoré (pas les valeurs valides)', () => {
    const raw: Record<string, unknown> = {};
    for (let i = 0; i < MAX_SETTINGS_KEYS_PER_WIDGET + 10; i += 1) raw[`k${i}`] = i;
    const out = parseWidgetSettings({ w: raw })!['w'];
    expect(Object.keys(out)).toHaveLength(MAX_SETTINGS_KEYS_PER_WIDGET);
    expect(out['k0']).toBe(0);
    expect(out[`k${MAX_SETTINGS_KEYS_PER_WIDGET + 9}`]).toBeUndefined();
  });

  it('string > 128 car. → CLAMPÉE ; nombre non fini / autre type → clé ignorée', () => {
    const out = parseWidgetSettings({
      w: {
        big: 'x'.repeat(MAX_SETTING_VALUE_LEN + 50),
        nan: Number.NaN,
        inf: Number.POSITIVE_INFINITY,
        nul: null,
        obj: { a: 1 },
        ok: 'court',
      },
    })!['w'];
    expect(out.big).toHaveLength(MAX_SETTING_VALUE_LEN);
    expect(out.ok).toBe('court');
    expect('nan' in out).toBe(false);
    expect('inf' in out).toBe(false);
    expect('nul' in out).toBe(false);
    expect('obj' in out).toBe(false);
  });

  it('tolérant par clé : widget invalide ignoré, les autres conservés — jamais undefined global', () => {
    const out = parseWidgetSettings({ '': { a: 1 }, bad: ['x'], good: { a: 1 } });
    expect(out).toEqual({ good: { a: 1 } });
    expect(parseWidgetSettings('nope')).toBeUndefined();
    expect(parseWidgetSettings({})).toBeUndefined();
    expect(parseWidgetSettings(undefined)).toBeUndefined();
  });
});

describe('parseUserConfig — settings + migration schéma 2 (S6.2)', () => {
  it('round-trip settings à travers parseUserConfig (clamp inclus)', () => {
    const cfg = parseUserConfig({
      schemaVersion: USER_CONFIG_SCHEMA_VERSION,
      pages: {
        overview: {
          layout: [item('res-cpu')],
          library: ['alerts'],
          settings: { 'res-cpu': { timeframe: 'day', long: 'y'.repeat(200) } },
        },
      },
    })!;
    const pc = cfg.pages.overview!;
    expect(pc.settings!['res-cpu'].timeframe).toBe('day');
    expect(pc.settings!['res-cpu'].long).toHaveLength(MAX_SETTING_VALUE_LEN);
  });

  it('migration tolérante 1→2 : config schéma 1 ACCEPTÉE, sortie en 2, settings absents = défauts', () => {
    const cfg = parseUserConfig({
      schemaVersion: 1,
      menu: ['a:b'],
      pages: { overview: { layout: [item('res-cpu')], library: [] } },
    });
    expect(cfg).not.toBeNull();
    expect(cfg!.schemaVersion).toBe(2);
    expect(cfg!.pages.overview!.layout).toHaveLength(1);
    expect(cfg!.pages.overview!.settings).toBeUndefined();
  });

  it('schéma 3 (futur) → toujours refusé (null)', () => {
    expect(parseUserConfig({ schemaVersion: 3, pages: {} })).toBeNull();
  });

  it('settings invalide (forme) → page conservée sans settings (jamais null)', () => {
    const cfg = parseUserConfig({
      schemaVersion: USER_CONFIG_SCHEMA_VERSION,
      pages: { overview: { layout: [item('res-cpu')], library: [], settings: 'nope' } },
    });
    expect(cfg).not.toBeNull();
    expect(cfg!.pages.overview!.settings).toBeUndefined();
    expect(cfg!.pages.overview!.layout).toHaveLength(1);
  });
});

describe('mergePageConfig — settings bibliothèque + defaultInLibrary (S6.2)', () => {
  it('G.1 : un widget retiré (en bibliothèque) CONSERVE ses settings', () => {
    const stored: PageConfig = {
      layout: [item('res-cpu')],
      library: ['alerts'],
      settings: { 'res-cpu': { tf: 'week' }, alerts: { filter: 'crit' } },
    };
    const out = mergePageConfig(stored, CATALOG, DEFAULT_LAYOUT);
    // res-ram (manquant de la config) est ajouté en bas de grille (historique) ;
    // res-cpu (layout) + alerts (bibliothèque) gardent leurs settings.
    expect(out.layout.map((i) => i.widgetId)).toEqual(['res-cpu', 'res-ram']);
    expect(out.library).toEqual(['alerts']);
    expect(out.settings).toEqual({ 'res-cpu': { tf: 'week' }, alerts: { filter: 'crit' } });
  });

  it('settings orphelins (ni layout, ni bibliothèque, ni catalogue) → écartés', () => {
    const stored: PageConfig = {
      layout: [item('res-cpu')],
      library: [],
      settings: { 'res-cpu': { tf: 'week' }, 'disque-supprime': { tf: 'day' } },
    };
    const out = mergePageConfig(stored, CATALOG, DEFAULT_LAYOUT);
    expect(out.settings).toEqual({ 'res-cpu': { tf: 'week' } });
  });

  it('defaultInLibrary : def absent de la config → BIBLIOTHÈQUE (pas en bas de grille)', () => {
    const catalog: WidgetDef[] = [...CATALOG, { id: 'advanced', title: 'Avancé', default: { w: 4, h: 3 }, defaultInLibrary: true }];
    const stored: PageConfig = { layout: [item('res-cpu')], library: [] };
    const out = mergePageConfig(stored, catalog, DEFAULT_LAYOUT);
    expect(out.layout.map((i) => i.widgetId)).not.toContain('advanced');
    expect(out.library).toContain('advanced');
    // les autres manquants restent en bas de grille (comportement historique)
    expect(out.layout.map((i) => i.widgetId)).toEqual(['res-cpu', 'res-ram', 'alerts']);
  });

  it('defaultInLibrary + config absente → layout par défaut filtré, avancés en bibliothèque', () => {
    const catalog: WidgetDef[] = [
      { id: 'res-cpu', title: 'CPU', default: { w: 4, h: 3 } },
      { id: 'alerts', title: 'Alertes', default: { w: 5, h: 3 }, defaultInLibrary: true },
    ];
    const out = mergePageConfig(null, catalog, DEFAULT_LAYOUT);
    expect(out.layout.map((i) => i.widgetId)).toEqual(['res-cpu', 'res-ram']);
    expect(out.library).toEqual(['alerts']);
  });

  it('S6.3 — config « settings-seule » (layout+bibliothèque vides) : layout par défaut, settings conservés', () => {
    // useWidgetSetting écrit ses réglages AVANT toute personnalisation de grille :
    // la grille ne doit PAS devenir une pile verticale (étape 3).
    const stored: PageConfig = { layout: [], library: [], settings: { 'res-cpu': { timeframe: 'day' } } };
    const out = mergePageConfig(stored, CATALOG, DEFAULT_LAYOUT);
    expect(out.layout.map((i) => i.widgetId)).toEqual(['res-cpu', 'res-ram', 'alerts']);
    expect(out.library).toEqual([]);
    expect(out.settings).toEqual({ 'res-cpu': { timeframe: 'day' } });
  });

  it('S6.3 — grille volontairement vidée (bibliothèque non vide) : INCHANGÉE (pas de défauts réinjected)', () => {
    const stored: PageConfig = { layout: [], library: ['res-cpu', 'res-ram', 'alerts'], settings: { alerts: { f: 1 } } };
    const out = mergePageConfig(stored, CATALOG, DEFAULT_LAYOUT);
    expect(out.layout).toEqual([]); // l'utilisateur a tout retiré → grille vide respectée
    expect(out.library).toEqual(['res-cpu', 'res-ram', 'alerts']);
    expect(out.settings).toEqual({ alerts: { f: 1 } });
  });

  it('sans defaultInLibrary : comportement strictement inchangé (D6)', () => {
    const out = mergePageConfig(null, CATALOG, DEFAULT_LAYOUT);
    expect(out).toEqual({ layout: DEFAULT_LAYOUT, library: [] });
    const stored: PageConfig = { layout: [item('res-cpu')], library: [] };
    const out2 = mergePageConfig(stored, CATALOG, DEFAULT_LAYOUT);
    expect(out2.layout.map((i) => i.widgetId)).toEqual(['res-cpu', 'res-ram', 'alerts']);
    expect(out2.library).toEqual([]);
    expect(out2.settings).toBeUndefined();
  });
});

describe('removeWidget / addWidget — settings conservés (S6.2, G.1)', () => {
  const page: PageConfig = {
    layout: [item('res-cpu')],
    library: [],
    settings: { 'res-cpu': { tf: 'week' } },
  };

  it('removeWidget : le widget retiré garde ses settings (il revient tel qu’il était)', () => {
    const out = removeWidget(page, 'res-cpu');
    expect(out.layout).toEqual([]);
    expect(out.library).toEqual(['res-cpu']);
    expect(out.settings).toEqual({ 'res-cpu': { tf: 'week' } });
  });

  it('addWidget : les settings existants survivent au ré-ajout', () => {
    const inLib: PageConfig = { layout: [], library: ['res-cpu'], settings: { 'res-cpu': { tf: 'day' } } };
    const out = addWidget(inLib, { id: 'res-cpu', title: 'CPU', default: { w: 4, h: 3 } });
    expect(out.layout.map((i) => i.widgetId)).toEqual(['res-cpu']);
    expect(out.library).toEqual([]);
    expect(out.settings).toEqual({ 'res-cpu': { tf: 'day' } });
  });

  it('sans settings : sorties identiques à l’historique (D6)', () => {
    const plain: PageConfig = { layout: [item('res-cpu')], library: [] };
    expect(removeWidget(plain, 'res-cpu')).toEqual({ layout: [], library: ['res-cpu'] });
    expect(addWidget(plain, { id: 'res-ram', title: 'RAM', default: { w: 4, h: 3 } }).settings).toBeUndefined();
  });
});

describe('plan 21 — périmètre global (scope) add-only', () => {
  it('parseOverviewScope : facettes valides, doublons dédupliqués, invalides ignorées', () => {
    expect(parseOverviewScope({ clusters: ['a', 'a', 'b'], sites: ['x'], env: 'prod' })).toEqual({ clusters: ['a', 'b'], sites: ['x'], env: 'prod' });
    expect(parseOverviewScope({ clusters: 'nope', sites: [42], env: 7 })).toBeUndefined();
    expect(parseOverviewScope({ env: '' })).toBeUndefined();
    expect(parseOverviewScope(null)).toBeUndefined();
  });

  it('parseUserConfig : scope conservé, facettes corrompues ignorées (jamais de 400)', () => {
    const good = parseUserConfig({ schemaVersion: USER_CONFIG_SCHEMA_VERSION, pages: { overviewV5: { layout: [item('res-cpu')], library: [], scope: { clusters: ['proxmox'], env: 'lab' } } } });
    expect(good?.pages.overviewV5?.scope).toEqual({ clusters: ['proxmox'], env: 'lab' });
    const bad = parseUserConfig({ schemaVersion: USER_CONFIG_SCHEMA_VERSION, pages: { overviewV5: { layout: [item('res-cpu')], library: [], scope: { clusters: [1], env: true } } } });
    expect(bad?.pages.overviewV5?.scope).toBeUndefined();
    expect(bad?.pages.overviewV5?.layout).toHaveLength(1);
  });

  it('mergePageConfig : le scope survit (layout + settings-seule)', () => {
    const stored: PageConfig = { layout: [item('res-cpu')], library: [], scope: { sites: ['siteA'] } };
    const merged = mergePageConfig(stored, CATALOG, [item('res-cpu')]);
    expect(merged.scope).toEqual({ sites: ['siteA'] });
    const settingsOnly: PageConfig = { layout: [], library: [], settings: { 'res-cpu': { tf: 'day' } }, scope: { env: 'prod' } };
    const merged2 = mergePageConfig(settingsOnly, CATALOG, [item('res-cpu')]);
    expect(merged2.scope).toEqual({ env: 'prod' });
  });

  it('removeWidget / addWidget : le scope est préservé', () => {
    const page: PageConfig = { layout: [item('res-cpu')], library: [], scope: { clusters: ['a'] } };
    expect(removeWidget(page, 'res-cpu').scope).toEqual({ clusters: ['a'] });
    expect(addWidget(removeWidget(page, 'res-cpu'), { id: 'res-ram', title: 'RAM', default: { w: 4, h: 3 } }).scope).toEqual({ clusters: ['a'] });
  });
});

// --- VMS-B (B4) : branches ouvertes de l'arbre VMs (clé racine `vmTree`) ----------------------

describe('parseUserConfig — vmTree (VMS-B B4)', () => {
  const base = { schemaVersion: USER_CONFIG_SCHEMA_VERSION, pages: {} };

  it('vmTree absent → undefined (état par défaut de la page)', () => {
    expect(parseUserConfig(base)?.vmTree).toBeUndefined();
  });

  it('vmTree valide conservé + dédoublonné (premier gagne), ids invalides ignorés', () => {
    const parsed = parseUserConfig({
      ...base,
      vmTree: { expanded: ['ep1/n2', 'dc', 'ep1/n2', '', 42, 'x'.repeat(MAX_VM_TREE_ID_LEN + 1), 'ep1/n1/7'] },
    });
    expect(parsed?.vmTree).toEqual({ expanded: ['ep1/n2', 'dc', 'ep1/n1/7'] });
  });

  it('plafond VM_TREE_MAX_EXPANDED : au-delà, les ids en sus sont coupés', () => {
    const many = Array.from({ length: VM_TREE_MAX_EXPANDED + 100 }, (_, i) => `ep1/n${i}`);
    const parsed = parseUserConfig({ ...base, vmTree: { expanded: many } });
    expect(parsed?.vmTree?.expanded).toHaveLength(VM_TREE_MAX_EXPANDED);
    expect(parsed?.vmTree?.expanded?.[0]).toBe('ep1/n0');
  });

  it('forme invalide → clé ignorée, JAMAIS de 400 (préférence UI tolérante)', () => {
    expect(parseUserConfig({ ...base, vmTree: 'x' })?.vmTree).toBeUndefined();
    expect(parseUserConfig({ ...base, vmTree: [] })?.vmTree).toBeUndefined();
    expect(parseUserConfig({ ...base, vmTree: { expanded: 'dc' } })?.vmTree).toBeUndefined();
    expect(parseUserConfig({ ...base, vmTree: { expanded: [1, null, ''] } })?.vmTree).toBeUndefined();
    // le reste de la config survit.
    expect(parseUserConfig({ ...base, vmTree: 'x', menu: ['a:b'] })?.menu).toEqual(['a:b']);
  });
});

describe('setVmTreeExpanded (VMS-B B4)', () => {
  it('remplace l ensemble : le repli d une branche ouverte par defaut est persiste', () => {
    // seed par défaut (racine + clusters) moins la branche repliée par l'user.
    const cfg = setVmTreeExpanded(null, ['dc', 'ep1']);
    expect(cfg.vmTree).toEqual({ expanded: ['dc', 'ep1'] });
    const closed = setVmTreeExpanded(cfg, ['dc']);
    expect(closed.vmTree).toEqual({ expanded: ['dc'] });
  });

  it('liste vide → clé supprimée (config propre) ; dédoublonné + ids invalides ignorés', () => {
    const cfg = setVmTreeExpanded(null, ['dc', 'dc', '', 'x'.repeat(MAX_VM_TREE_ID_LEN + 1), 'ep1/n1']);
    expect(cfg.vmTree).toEqual({ expanded: ['dc', 'ep1/n1'] });
    expect(setVmTreeExpanded(cfg, []).vmTree).toBeUndefined();
  });

  it('plafond VM_TREE_MAX_EXPANDED : au-delà, les ids en sus sont coupés', () => {
    const many = Array.from({ length: VM_TREE_MAX_EXPANDED + 100 }, (_, i) => `id-${i}`);
    expect(setVmTreeExpanded(null, many).vmTree?.expanded).toHaveLength(VM_TREE_MAX_EXPANDED);
  });

  it('fonctionne avec une config existante (pages/favoris préservés en contenu)', () => {
    const existing: UserConfig = {
      schemaVersion: USER_CONFIG_SCHEMA_VERSION,
      pages: { overview: { layout: [item('res-cpu')], library: [] } },
      favorites: [{ kind: 'vm', endpoint: 'ep1', vmid: 7 }],
      lastUpdated: '2026-12-23T00:00:00.000Z',
    };
    const next = setVmTreeExpanded(existing, ['pool:ep1/prod']);
    expect(next.vmTree).toEqual({ expanded: ['pool:ep1/prod'] });
    expect(next.pages).toEqual(existing.pages);
    expect(next.favorites).toEqual(existing.favorites);
    expect(existing.vmTree).toBeUndefined(); // entrée non mutée
  });
});

// --- VMS-D (plan 51) — tableau VMs : colonnes + vues sauvegardées (clé `vmTable`) --------------

describe('VMS-D1 — parseVmColumnList', () => {
  it('ids du catalogue conservés (ordre), inconnus / doublons / non-strings ignorés', () => {
    expect(parseVmColumnList(['name', 'vmid', 'name', 'nope', 42, '', 'x'.repeat(33)])).toEqual(['name', 'vmid']);
  });

  it('liste vide → [] (valide) · non-tableau → null (forme invalide)', () => {
    expect(parseVmColumnList([])).toEqual([]);
    expect(parseVmColumnList('name')).toBeNull();
    expect(parseVmColumnList(undefined)).toBeNull();
  });

  it('les 19 ids du catalogue passent (sous la borne MAX_VM_COLUMNS)', () => {
    expect(parseVmColumnList([...VM_TABLE_COLUMN_IDS])).toHaveLength(VM_TABLE_COLUMN_IDS.length);
  });
});

describe('VMS-D — parseUserConfig vmTable (tolérant, jamais de 400)', () => {
  const base = { schemaVersion: USER_CONFIG_SCHEMA_VERSION, pages: {} };

  it('vmTable absent → undefined (défauts)', () => {
    expect(parseUserConfig(base)?.vmTable).toBeUndefined();
  });

  it('config valide parsée : colonnes + vues (filtres, tri, preset)', () => {
    const parsed = parseUserConfig({
      ...base,
      vmTable: {
        columns: ['name', 'vmid', 'nope'],
        views: [{ name: 'Ma vue', q: 'web', status: 'running', sortKey: 'cpuPct', sortDir: 'desc', columns: ['name'], preset: 'agent-down' }],
      },
    });
    expect(parsed?.vmTable?.columns).toEqual(['name', 'vmid']);
    expect(parsed?.vmTable?.views).toHaveLength(1);
    expect(parsed?.vmTable?.views?.[0]).toMatchObject({
      name: 'Ma vue', q: 'web', status: 'running', sortKey: 'cpuPct', sortDir: 'desc', preset: 'agent-down',
    });
  });

  it('preset invalide → champ absent · sortDir invalide → absent', () => {
    const parsed = parseUserConfig({
      ...base,
      vmTable: { views: [{ name: 'v', preset: 'nope', sortDir: 'sideways' }] },
    });
    expect(parsed?.vmTable?.views?.[0]?.preset).toBeUndefined();
    expect(parsed?.vmTable?.views?.[0]?.sortDir).toBeUndefined();
  });

  it('vues bornées à MAX_VM_VIEWS, noms dédoublonnés insensibles à la casse (premier gagne)', () => {
    const views = Array.from({ length: MAX_VM_VIEWS + 5 }, (_, i) => ({ name: `vue-${i}` }));
    views.push({ name: 'VUE-0' }); // doublon (casse) → ignoré
    const parsed = parseUserConfig({ ...base, vmTable: { views } });
    expect(parsed?.vmTable?.views).toHaveLength(MAX_VM_VIEWS);
    expect(parsed?.vmTable?.views?.[0]?.name).toBe('vue-0');
  });

  it('forme invalide → clé ignorée, le reste de la config survit', () => {
    expect(parseUserConfig({ ...base, vmTable: 'x' })?.vmTable).toBeUndefined();
    expect(parseUserConfig({ ...base, vmTable: [] })?.vmTable).toBeUndefined();
    expect(parseUserConfig({ ...base, vmTable: { columns: 'nope', views: 'nope' } })?.vmTable).toBeUndefined();
    expect(parseUserConfig({ ...base, vmTable: 'x', menu: ['a:b'] })?.menu).toEqual(['a:b']);
  });
});

describe('VMS-D — setVmTableColumns / setVmTableViews', () => {
  it('remplacement complet ; liste vide → clé retirée ; l’autre moitié est CONSERVÉE', () => {
    let cfg = setVmTableColumns(null, ['name', 'vmid']);
    expect(cfg.vmTable?.columns).toEqual(['name', 'vmid']);
    cfg = setVmTableViews(cfg, [{ name: 'v' }]);
    expect(cfg.vmTable?.views).toHaveLength(1);
    cfg = setVmTableColumns(cfg, []);
    expect(cfg.vmTable?.columns).toBeUndefined();
    expect(cfg.vmTable?.views).toHaveLength(1); // vues conservées
    cfg = setVmTableViews(cfg, []);
    expect(cfg.vmTable).toBeUndefined(); // les deux vides → clé supprimée
  });

  it('colonnes invalides ignorées (ids du catalogue uniquement)', () => {
    const cfg = setVmTableColumns(null, ['name', 'nope', 'name']);
    expect(cfg.vmTable?.columns).toEqual(['name']);
  });

  it('pages / favorites existants intouchés (clone additif)', () => {
    const cfg0: UserConfig = { schemaVersion: USER_CONFIG_SCHEMA_VERSION, pages: {}, lastUpdated: '', menu: ['a:b'] };
    const cfg = setVmTableColumns(cfg0, ['name']);
    expect(cfg.menu).toEqual(['a:b']);
    expect(cfg.vmTable?.columns).toEqual(['name']);
    expect(cfg0.vmTable).toBeUndefined(); // immuable
  });
});
