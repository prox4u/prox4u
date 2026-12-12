/**
 * Personnalisation d'interface par utilisateur (layouts + bibliothèque de
 * widgets) — fonctions pures (testées).
 *
 * Contexte : les pages « Vue d'ensemble » (hypervision, `/`) et « Vue VM »
 * (vm-view, onglets Monitor VM / Monitor nœud) affichent des graphiques dans
 * des grilles react-grid-layout. Chaque utilisateur peut déplacer / redimensionner /
 * retirer des widgets ; un widget retiré va dans la BIBLIOTHÈQUE de sa page et
 * peut y être réinséré. La config est persistée par utilisateur côté serveur
 * (`data/user-configs/<user>.json` — GET/PUT/DELETE /api/user-config) ; ce
 * module fournit les types et les fonctions de merge / transformation pures.
 *
 * Règles de merge (« utilisateurs présents et futurs ») :
 *  - pas de config (nouvel utilisateur) → layout par défaut + bibliothèque vide ;
 *  - id présent dans la config mais plus dans le catalogue de la page (évolution
 *    du code, endpoint retiré, disque supprimé…) → déplacé dans la bibliothèque ;
 *  - id présent dans le catalogue mais absent de la config (nouveau widget,
 *    nouveau disque, nouvelle interface…) → ajouté en fin de layout à sa taille
 *    par défaut ;
 *  - doublon (même id dans layout ET bibliothèque) → le layout prime ;
 *  - schemaVersion obsolète → le serveur refuse la config (400), le client la
 *    jette (retour aux défauts).
 *
 * Scopes : `overview` = un seul layout ; `vmView` / `nodeView` = un layout par
 * scope (VM = « endpoint/vmid » — le vmid est stable au renommage ; nœud =
 * « endpoint/nomDuNœud » — le hostname est le seul identifiant nœud PVE) ;
 * `endpointView` / `nodePage` (hypervision v4) = un layout par scope
 * « endpointId » (dashboard cluster) / « endpointId/nomDuNœud » (page nœud —
 * grille unifiée KPIs + table VMs + graphiques, catalogue distinct de
 * `nodeView` → scope séparé pour ne pas polluer les bibliothèques) ;
 * `vmSummary` / `nodeSummary` (vm-view v4) = Résumé VM / Résumé nœud en grille
 * personnalisable, un layout par scope « endpointId/vmid » /
 * « endpointId/nomDuNœud » (⚠️ le renommage d'un nœud remet son Résumé à zéro,
 * même arbitrage que `nodeView`).
 */

import type { VmTreeNode } from './vm-view.js';

/** Version du schéma de config — à incrémenter à chaque changement incompatible. */
export const USER_CONFIG_SCHEMA_VERSION = 1;

/** Nombre de colonnes de la grille (breakpoint lg) — borne du clamp géométrie. */
export const USER_CONFIG_GRID_COLS = 12;

export type UserConfigPage =
  | 'overview'
  | 'vmView'
  | 'nodeView'
  | 'endpointView'
  | 'nodePage'
  | 'vmSummary'
  | 'nodeSummary'
  | 'storageView'
  | 'sensorHistory';

/** Clés de page à SCOPE (un layout par scope) — tout sauf `overview` (layout unique). */
type ScopedPage = Exclude<UserConfigPage, 'overview'>;

/** Position / taille d'un widget dans la grille (coordonnées react-grid-layout). */
export interface WidgetItem {
  widgetId: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** État d'une page (ou d'un scope vmView/nodeView). */
export interface PageConfig {
  /** Widgets affichés sur la grille (position + taille). */
  layout: WidgetItem[];
  /** Widgets retirés (bibliothèque, en attente de réajout). */
  library: string[];
}

/**
 * #61 (G9) — Référence vers un élément épinglé en favori. Entrée STRUCTURÉE
 * (pas de clé string composite) :
 * - `vm` / `node` (section « Favoris » de l'arborescence /vms) : résolution
 *   contre l'arbre live par `endpoint` + `vmid` (VM) ou `endpoint` + `node`
 *   (nœud) → un favori suit sa VM après migration d'un nœud à l'autre ; une
 *   référence inconnue (machine supprimée) est masquée mais conservée dans la
 *   config (elle réapparaît si la machine revient) ;
 * - `page` (#64 — favoris du MENU général) : clé composée `pluginId:menuId`
 *   (même convention que l'ordre de menu #60 — les ids de menu ne sont pas
 *   uniques entre versions). La résolution (libellé traduit, href) se fait
 *   côté web depuis le registry ∩ versions visibles — `resolveFavorites` pur
 *   reste vm/node.
 */
export type FavoriteRef =
  | { kind: 'vm'; endpoint: string; vmid: number }
  | { kind: 'node'; endpoint: string; node: string }
  | { kind: 'page'; page: string };

/** Clé d'unicité d'un favori (dédoublonnage parsing, comparaison étoile, sections Favoris). */
export function favoriteKey(ref: FavoriteRef): string {
  if (ref.kind === 'page') return `page|${ref.page}`;
  if (ref.kind === 'vm') return `vm|${ref.endpoint}|${ref.vmid}`;
  return `node|${ref.endpoint}|${ref.node}`;
}

/** Favori résolu contre l'arbre courant (rendu : label / statut / ids de sélection). */
export interface FavoriteEntry {
  ref: FavoriteRef;
  /** Nœud d'arbre résolu (`id` = id de sélection courant — la VM peut avoir changé de nœud). */
  node: VmTreeNode;
}

export interface UserConfig {
  schemaVersion: number;
  /**
   * #60 — Ordre personnalisé du menu des modules (clés composées
   * `pluginId:menuId` — les ids de menu NE sont pas uniques entre versions,
   * cf. hypervision v1-v4 qui partagent `hypervision-overview`). Absent =
   * ordre par défaut (`order` des plugins). Les entrées inconnues (plugins
   * ajoutés / versions rendues visibles après coup) sont ajoutées EN FIN
   * (décision utilisateur 2026-12-12) — jamais écrasées.
   */
  menu?: string[];
  /**
   * #61 (G9) — VMs / nœuds épinglés en favori (section « Favoris » de l'arbre
   * /vms). Absent/vide = aucun favori. Ordre = insertion (pas de réordonnancement).
   */
  favorites?: FavoriteRef[];
  pages: {
    /** Vue d'ensemble (`/`) — layout unique. */
    overview?: PageConfig;
    /** Monitor VM — un layout par scope « endpoint/vmid ». */
    vmView?: Record<string, PageConfig>;
    /** Monitor nœud — un layout par scope « endpoint/nomDuNœud ». */
    nodeView?: Record<string, PageConfig>;
    /** Dashboard cluster (hypervision v4) — un layout par scope « endpointId ». */
    endpointView?: Record<string, PageConfig>;
    /** Page nœud (hypervision v4) — un layout par scope « endpointId/nomDuNœud ». */
    nodePage?: Record<string, PageConfig>;
    /** Résumé VM (vm-view v4) — un layout par scope « endpointId/vmid » (grille personnalisable). */
    vmSummary?: Record<string, PageConfig>;
    /** Résumé nœud (vm-view v4) — un layout par scope « endpointId/nomDuNœud » (grille personnalisable). */
    nodeSummary?: Record<string, PageConfig>;
    /** Drill-down datastore (storage) — un layout par scope « endpointId/datastore ». */
    storageView?: Record<string, PageConfig>;
    /** Historique capteur / disque SMART (node-sensors) — un layout par scope « node/cible ». */
    sensorHistory?: Record<string, PageConfig>;
  };
  /** Posé par le serveur à chaque sauvegarde (ISO 8601). */
  lastUpdated: string;
}

/** Description statique d'un widget (catalogue de page) — le web rend depuis. */
export interface WidgetDef {
  id: string;
  /** Titre affiché (déjà résolu i18n au moment de la construction du catalogue). */
  title: string;
  /** Sous-titre optionnel (nom de VM / de nœud) — affiché sous le titre de carte. */
  subtitle?: string;
  /** Taille appliquée à l'ajout du widget / à sa première apparition. */
  default: { w: number; h: number };
  minW?: number;
  minH?: number;
}

/** Bornes de taille / de complexité (validation serveur + clamp défensif). */
export const MAX_LAYOUT_ITEMS = 200;
export const MAX_LIBRARY_ITEMS = 200;
export const MAX_WIDGET_ID_LEN = 64;
export const MAX_SCOPE_LEN = 128;
export const MAX_Y = 500;
export const MAX_H = 50;
/** #60 — borne de l'ordre de menu personnalisé (ids composés `pluginId:menuId`). */
export const MAX_MENU_ITEMS = 100;
export const MAX_MENU_ID_LEN = 128;
/** #61 — borne du nombre de favoris (par user). */
export const MAX_FAVORITES_ITEMS = 200;

function clampInt(v: unknown, min: number, max: number, dflt: number): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : dflt;
  return Math.min(max, Math.max(min, n));
}

/**
 * Ramène un item de grille dans les bornes autorisées (entiers, 12 colonnes).
 * Tolère les champs absents / non numériques (valeurs par défaut).
 */
export function clampWidgetItem(
  item: { widgetId: string; x?: unknown; y?: unknown; w?: unknown; h?: unknown },
  cols = USER_CONFIG_GRID_COLS,
): WidgetItem {
  const w = clampInt(item.w, 1, cols, 4);
  return {
    widgetId: item.widgetId,
    x: clampInt(item.x, 0, cols - w, 0),
    y: clampInt(item.y, 0, MAX_Y, 0),
    w,
    h: clampInt(item.h, 1, MAX_H, 3),
  };
}

/**
 * Layout par défaut générique : empilement vertical (x=0, pleine largeur par
 * défaut) — utilisé quand la page n'a pas de layout « design validé » propre.
 */
export function defaultStackLayout(catalog: WidgetDef[]): WidgetItem[] {
  let y = 0;
  return catalog.map((def) => {
    const w = clampInt(def.default.w, 1, USER_CONFIG_GRID_COLS, 12);
    const h = clampInt(def.default.h, 1, MAX_H, 3);
    const item: WidgetItem = { widgetId: def.id, x: 0, y, w, h };
    y += h;
    return item;
  });
}

/**
 * Fusion d'une PageConfig stockée avec le catalogue courant de la page.
 * C'est LA fonction « utilisateurs présents et futurs » : elle absorbe les
 * évolutions du catalogue (widgets ajoutés / retirés par le code, endpoints,
 * disques, interfaces) sans casser le travail de l'utilisateur.
 *
 * @param stored        la PageConfig du fichier utilisateur (null = jamais personnalisé)
 * @param catalog       le catalogue courant de la page (widgets statiques + dynamiques)
 * @param defaultLayout le layout « design validé » de la page (utilisé si stored = null)
 */
export function mergePageConfig(
  stored: PageConfig | null | undefined,
  catalog: WidgetDef[],
  defaultLayout: WidgetItem[],
): PageConfig {
  if (!stored) {
    // (flèche : `Array.map` passe l'index en 2ᵉ arg — ne pas l'interpréter comme `cols`)
    return { layout: defaultLayout.map((it) => clampWidgetItem(it)), library: [] };
  }
  const catalogIds = new Set(catalog.map((d) => d.id));

  // 1) Items du layout conservés (ids du catalogue uniquement) + dédoublonnage.
  const seen = new Set<string>();
  const kept: WidgetItem[] = [];
  for (const item of stored.layout) {
    if (!item || typeof item.widgetId !== 'string') continue;
    if (!catalogIds.has(item.widgetId) || seen.has(item.widgetId)) continue;
    seen.add(item.widgetId);
    kept.push(clampWidgetItem(item));
  }

  // 2) Bibliothèque : le layout prime sur la bibliothèque. Deux sources
  //    d'ids à considérer :
  //    - orphelins DU LAYOUT (ids absents du catalogue courant — endpoint
  //      retiré, widget supprimé par le code) → conservés dans la bibliothèque
  //      (ils peuvent revenir : le widget réapparaît alors dans le catalogue) ;
  //    - ids DE LA BIBLIOTHÈQUE → conservés seulement s'ils sont encore dans
  //      le catalogue (sinon écartés : pas d'accumulation de bruit).
  const library: string[] = [];
  const libSeen = new Set<string>();
  for (const item of stored.layout) {
    if (item && typeof item.widgetId === 'string' && item.widgetId.length > 0 && !catalogIds.has(item.widgetId) && !libSeen.has(item.widgetId)) {
      libSeen.add(item.widgetId);
      library.push(item.widgetId);
    }
  }
  for (const id of stored.library ?? []) {
    if (typeof id === 'string' && id.length > 0 && catalogIds.has(id) && !seen.has(id) && !libSeen.has(id)) {
      libSeen.add(id);
      library.push(id);
    }
  }

  // 3) Widgets du catalogue absents de layout ∪ bibliothèque → ajoutés en fin
  //    de grille à leur taille par défaut (nouveau widget du code, nouveau
  //    disque / interface / endpoint).
  const missing = catalog.filter((d) => !seen.has(d.id) && !libSeen.has(d.id));
  if (missing.length > 0) {
    let bottom = kept.reduce((m, i) => Math.max(m, i.y + i.h), 0);
    for (const def of missing) {
      const w = clampInt(def.default.w, 1, USER_CONFIG_GRID_COLS, 4);
      const h = clampInt(def.default.h, 1, MAX_H, 3);
      kept.push({ widgetId: def.id, x: 0, y: bottom, w, h });
      bottom += h;
    }
  }

  return { layout: kept, library };
}

/** Retire un widget de la grille → bibliothèque (retour aux défauts de la page). */
export function removeWidget(page: PageConfig, widgetId: string): PageConfig {
  return {
    layout: page.layout.filter((i) => i.widgetId !== widgetId),
    library: page.library.includes(widgetId) ? page.library : [...page.library, widgetId],
  };
}

/** Réinsère un widget depuis la bibliothèque → fin de grille, taille par défaut. */
export function addWidget(page: PageConfig, def: WidgetDef): PageConfig {
  if (page.layout.some((i) => i.widgetId === def.id)) {
    return { layout: page.layout, library: page.library.filter((id) => id !== def.id) };
  }
  const bottom = page.layout.reduce((m, i) => Math.max(m, i.y + i.h), 0);
  const w = clampInt(def.default.w, 1, USER_CONFIG_GRID_COLS, 4);
  const h = clampInt(def.default.h, 1, MAX_H, 3);
  return {
    layout: [...page.layout, { widgetId: def.id, x: 0, y: bottom, w, h }],
    library: page.library.filter((id) => id !== def.id),
  };
}

/** PageConfig d'une page / d'un scope dans la config (null = absent du fichier). */
export function getScopePage(
  config: UserConfig | null | undefined,
  page: UserConfigPage,
  scope?: string,
): PageConfig | null {
  if (!config) return null;
  if (page === 'overview') return config.pages.overview ?? null;
  const map = config.pages[page as ScopedPage];
  if (!map || !scope) return null;
  return map[scope] ?? null;
}

/**
 * Nouvelle config avec la page / le scope positionné (base vide si config absente).
 * Base construite par SPREAD `...config` → TOUTES les clés racine sont préservées
 * (menu #60, favorites #61, futures) — seul `pages` est recopié pour ne pas
 * muter l'objet appelant.
 */
export function setScopePage(
  config: UserConfig | null | undefined,
  page: UserConfigPage,
  scope: string | undefined,
  pageCfg: PageConfig,
): UserConfig {
  const base: UserConfig = config
    ? { ...config, pages: { ...config.pages } }
    : { schemaVersion: USER_CONFIG_SCHEMA_VERSION, pages: {}, lastUpdated: '' };
  if (page === 'overview') {
    base.pages.overview = pageCfg;
  } else {
    if (!scope) return base;
    const key = page; // ScopedPage — toutes les clés scopées sont Record<string, PageConfig>
    const map = { ...(base.pages[key] ?? {}) };
    map[scope] = pageCfg;
    base.pages[key] = map;
  }
  return base;
}

/**
 * #60 — Positionne (ou supprime, `menu = null`) l'ordre personnalisé du menu
 * des modules. Les autres champs de la config sont PRÉSERVÉS (pages, favorites…).
 */
export function setMenuOrder(config: UserConfig | null | undefined, menu: string[] | null): UserConfig {
  const base: UserConfig = config
    ? { ...config, pages: { ...config.pages } }
    : { schemaVersion: USER_CONFIG_SCHEMA_VERSION, pages: {}, lastUpdated: '' };
  if (menu == null) delete base.menu;
  else base.menu = menu;
  return base;
}

/**
 * #60 — Applique l'ordre personnalisé du menu à la liste des entrées rendues.
 *
 * Règles (décisions utilisateur 2026-12-12) :
 *  - `menu` absent/vide → liste laissée telle quelle (le tri par défaut `order`
 *    est fait par l'appelant AVANT appel) ;
 *  - clés PRÉSENTES dans `menu` → placées à leur position sauvegardée (le
 *    premier occurrence gagne en cas de doublon) ;
 *  - clés INCONNUES (plugin/versions ajoutés ou rendus visibles après la
 *    sauvegarde) → ajoutées EN FIN, triées entre elles par `order` par défaut
 *    — jamais écrasées ni perdues.
 *
 * @param keyOf    clé stable d'une entrée (composite `pluginId:menuId` — les
 *                 ids de menu ne sont pas uniques entre versions)
 * @param orderOf  `order` par défaut de l'entrée (tri des inconnues)
 */
export function applyMenuOrder<T>(items: T[], menu: string[] | null | undefined, keyOf: (item: T) => string, orderOf: (item: T) => number): T[] {
  if (!menu || menu.length === 0) return items;
  const pos = new Map<string, number>();
  for (let i = 0; i < menu.length; i++) {
    const id = menu[i];
    if (typeof id === 'string' && !pos.has(id)) pos.set(id, i);
  }
  return [...items].sort((a, b) => {
    const ia = pos.get(keyOf(a));
    const ib = pos.get(keyOf(b));
    if (ia !== undefined && ib !== undefined) return ia - ib;
    if (ia !== undefined) return -1; // connues avant inconnues
    if (ib !== undefined) return 1;
    return orderOf(a) - orderOf(b); // inconnues entre elles : ordre par défaut
  });
}

/** Égalité structurelle de deux références de favori (dédoublonnage / retrait). */
function sameFavorite(a: FavoriteRef, b: FavoriteRef): boolean {
  switch (a.kind) {
    case 'page':
      return b.kind === 'page' && a.page === b.page;
    case 'vm':
      return b.kind === 'vm' && a.endpoint === b.endpoint && a.vmid === b.vmid;
    case 'node':
      return b.kind === 'node' && a.endpoint === b.endpoint && a.node === b.node;
  }
}

/**
 * #61 (G9) — Épingle / désépingle un favori. Base construite par SPREAD
 * `...config` → toutes les clés racine préservées (menu, pages…). Liste vide
 * → clé `favorites` supprimée (config propre). Plafond MAX_FAVORITES_ITEMS :
 * au-delà, l'ajout est ignoré (la suppression reste possible).
 */
export function toggleFavorite(config: UserConfig | null | undefined, ref: FavoriteRef): UserConfig {
  const base: UserConfig = config
    ? { ...config, pages: { ...config.pages } }
    : { schemaVersion: USER_CONFIG_SCHEMA_VERSION, pages: {}, lastUpdated: '' };
  const list = base.favorites ? [...base.favorites] : [];
  const idx = list.findIndex((f) => sameFavorite(f, ref));
  if (idx >= 0) list.splice(idx, 1);
  else if (list.length < MAX_FAVORITES_ITEMS) list.push(ref);
  if (list.length > 0) base.favorites = list;
  else delete base.favorites;
  return base;
}

/**
 * #61 (G9) — Résout les favoris contre l'arbre VM courant.
 *
 * VM : recherche par (endpoint, vmid) SUR TOUT L'ARBRE (le nœud de la référence
 * est ignoré) → un favori suit sa VM après migration. Nœud : id d'arbre
 * `endpoint/node`. Ordre de sortie = ordre de la liste de favoris ; les
 * références non résolues (machine supprimée, endpoint retiré) sont ignorées.
 */
export function resolveFavorites(favorites: FavoriteRef[] | null | undefined, tree: VmTreeNode): FavoriteEntry[] {
  if (!favorites || favorites.length === 0) return [];
  // Index des feuilles VM par « endpoint/vmid » (le nœud courant est porté par node.id).
  const vmIndex = new Map<string, VmTreeNode>();
  const nodeIndex = new Map<string, VmTreeNode>();
  const walk = (n: VmTreeNode): void => {
    if (n.kind === 'vm' && n.vmid !== undefined) {
      // id de feuille = `<endpointId>/<node>/<vmid>` — même convention que buildVmTree.
      const sep1 = n.id.indexOf('/');
      const sep2 = sep1 >= 0 ? n.id.indexOf('/', sep1 + 1) : -1;
      if (sep1 > 0 && sep2 > sep1 + 1) vmIndex.set(`${n.id.slice(0, sep1)}/${n.vmid}`, n);
    } else if (n.kind === 'node') {
      nodeIndex.set(n.id, n);
    }
    for (const c of n.children ?? []) walk(c);
  };
  walk(tree);

  const out: FavoriteEntry[] = [];
  for (const ref of favorites) {
    // #64 — les références `page` ne sont PAS des nœuds d'arbre (résolvées
    // côté web depuis le registry) → ignorées ici.
    const node =
      ref.kind === 'vm'
        ? vmIndex.get(`${ref.endpoint}/${ref.vmid}`)
        : ref.kind === 'node'
          ? nodeIndex.get(`${ref.endpoint}/${ref.node}`)
          : undefined;
    if (node) out.push({ ref, node });
  }
  return out;
}

/** Nouvelle config avec la page / le scope supprimé (map vidée → supprimée). */
export function clearScopePage(
  config: UserConfig | null | undefined,
  page: UserConfigPage,
  scope: string | undefined,
): UserConfig {
  if (!config) return { schemaVersion: USER_CONFIG_SCHEMA_VERSION, pages: {}, lastUpdated: '' };
  const base: UserConfig = { ...config, pages: { ...config.pages } };
  if (page === 'overview') {
    delete base.pages.overview;
  } else if (scope) {
    const key = page; // ScopedPage — toutes les clés scopées sont Record<string, PageConfig>
    const map = { ...(base.pages[key] ?? {}) };
    delete map[scope];
    if (Object.keys(map).length > 0) base.pages[key] = map;
    else delete base.pages[key];
  }
  return base;
}

/**
 * #61 / #64 — Validation stricte d'une référence de favori : `kind` ∈
 * {vm, node, page}, `endpoint` borné (vm/node), champ porteur du kind
 * (`vmid` entier positif pour vm, `node` borné pour node, `page` bornée pour
 * page — clé composée `pluginId:menuId`). Champs superflus ignorés.
 */
function parseFavoriteRef(raw: unknown): FavoriteRef | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.kind === 'page') {
    if (typeof r.page !== 'string' || r.page.length === 0 || r.page.length > MAX_MENU_ID_LEN) return null;
    return { kind: 'page', page: r.page };
  }
  if (r.kind !== 'vm' && r.kind !== 'node') return null;
  if (typeof r.endpoint !== 'string' || r.endpoint.length === 0 || r.endpoint.length > MAX_SCOPE_LEN) return null;
  if (r.kind === 'vm') {
    if (typeof r.vmid !== 'number' || !Number.isInteger(r.vmid) || r.vmid < 1 || r.vmid > 2147483647) return null;
    return { kind: 'vm', endpoint: r.endpoint, vmid: r.vmid };
  }
  if (typeof r.node !== 'string' || r.node.length === 0 || r.node.length > MAX_SCOPE_LEN) return null;
  return { kind: 'node', endpoint: r.endpoint, node: r.node };
}

function parsePageConfig(raw: unknown): PageConfig | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (!Array.isArray(r.layout) || r.layout.length > MAX_LAYOUT_ITEMS) return null;
  const layout: WidgetItem[] = [];
  const seen = new Set<string>();
  for (const it of r.layout) {
    if (typeof it !== 'object' || it === null) return null;
    const o = it as Record<string, unknown>;
    if (typeof o.widgetId !== 'string' || o.widgetId.length === 0 || o.widgetId.length > MAX_WIDGET_ID_LEN) return null;
    if (seen.has(o.widgetId)) continue; // doublon → le premier gagne
    seen.add(o.widgetId);
    layout.push(clampWidgetItem({ widgetId: o.widgetId, x: o.x, y: o.y, w: o.w, h: o.h }));
  }
  let library: string[] = [];
  if (r.library !== undefined) {
    if (!Array.isArray(r.library) || r.library.length > MAX_LIBRARY_ITEMS) return null;
    const libSeen = new Set<string>();
    for (const id of r.library) {
      if (typeof id !== 'string' || id.length === 0 || id.length > MAX_WIDGET_ID_LEN) return null;
      if (libSeen.has(id) || seen.has(id)) continue; // doublon / déjà au layout → ignoré
      libSeen.add(id);
      library.push(id);
    }
  }
  return { layout, library };
}

/**
 * Validation structurelle stricte d'une config (utilisée par le serveur au PUT).
 * Renvoie `null` si la forme est invalide (→ 400) ; sinon la config clampée /
 * dédoublonnée. `lastUpdated` est ignoré ici (le serveur le pose).
 */
export function parseUserConfig(raw: unknown): UserConfig | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.schemaVersion !== USER_CONFIG_SCHEMA_VERSION) return null;
  if (typeof r.pages !== 'object' || r.pages === null || Array.isArray(r.pages)) return null;
  const p = r.pages as Record<string, unknown>;
  const out: UserConfig = { schemaVersion: USER_CONFIG_SCHEMA_VERSION, pages: {}, lastUpdated: '' };

  // #60 — ordre du menu : tableau d'ids composés bornés, dédoublonné.
  // Strict comme le reste (forme invalide → null → 400 au PUT).
  if (r.menu !== undefined) {
    if (!Array.isArray(r.menu) || r.menu.length > MAX_MENU_ITEMS) return null;
    const seenMenu = new Set<string>();
    const menu: string[] = [];
    for (const id of r.menu) {
      if (typeof id !== 'string' || id.length === 0 || id.length > MAX_MENU_ID_LEN) return null;
      if (seenMenu.has(id)) continue; // doublon → le premier gagne
      seenMenu.add(id);
      menu.push(id);
    }
    out.menu = menu;
  }

  // #61 — favoris : entrées structurées bornées, dédoublonnées (kind+endpoint+vmid|node).
  if (r.favorites !== undefined) {
    if (!Array.isArray(r.favorites) || r.favorites.length > MAX_FAVORITES_ITEMS) return null;
    const seenFav = new Set<string>();
    const favorites: FavoriteRef[] = [];
    for (const raw of r.favorites) {
      const ref = parseFavoriteRef(raw);
      if (!ref) return null;
      const key = favoriteKey(ref);
      if (seenFav.has(key)) continue; // doublon → le premier gagne
      seenFav.add(key);
      favorites.push(ref);
    }
    out.favorites = favorites;
  }

  if (p.overview !== undefined) {
    const pc = parsePageConfig(p.overview);
    if (!pc) return null;
    out.pages.overview = pc;
  }
  for (const key of ['vmView', 'nodeView', 'endpointView', 'nodePage', 'vmSummary', 'nodeSummary', 'storageView', 'sensorHistory'] as const) {
    const v = p[key];
    if (v === undefined) continue;
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
    const map: Record<string, PageConfig> = {};
    for (const [scope, scopeRaw] of Object.entries(v as Record<string, unknown>)) {
      if (scope.length === 0 || scope.length > MAX_SCOPE_LEN) return null;
      const pc = parsePageConfig(scopeRaw);
      if (!pc) return null;
      map[scope] = pc;
    }
    out.pages[key] = map;
  }
  return out;
}
