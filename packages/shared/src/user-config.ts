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
 *  - schemaVersion 1 → ACCEPTÉE (migration tolérante S6.2, `settings` absent =
 *    défauts — les dispositions existantes ne sont jamais perdues) ; toute autre
 *    version → le serveur refuse la config (400), le client la jette (retour aux
 *    défauts).
 *
 * Scopes : `overview` = un seul layout ; `vmView` / `nodeView` = un layout par
 * scope (VM = « endpoint/vmid » — le vmid est stable au renommage ; nœud =
 * « endpoint/nomDuNœud » — le hostname est le seul identifiant nœud PVE) ;
 * `endpointView` / `nodePage` (hypervision v4) = un layout par scope
 * « endpointId » (dashboard cluster) / « endpointId/nomDuNœud » (page nœud —
 * grille unifiée KPIs + table VMs + graphiques, catalogue distinct de
 * `nodeView` → scope séparé pour ne pas polluer les bibliothèques) ;
 * `overviewV5` / `endpointViewV5` / `nodePageV5` (hypervision **v5**) = clones
 * des trois clés v4 avec la même sémantique — **indépendance des dispositions
 * v5 ↔ versions gelées** (plan 02 G.4 « option b » : clé dédiée initialisée
 * depuis la clé legacy au premier accès v5 — une fois seedée, les réglages v5
 * ne modifient plus `overview`/`endpointView`/`nodePage` lus par v2/v3/v4) ;
 * `overviewV6` / `endpointViewV6` / `nodePageV6` (hypervision **v6**) = clés
 * propres supplémentaires, initialisées une fois depuis v5 puis indépendantes ;
 * `vmSummary` / `nodeSummary` (vm-view v4) = Résumé VM / Résumé nœud en grille
 * personnalisable, un layout par scope « endpointId/vmid » /
 * « endpointId/nomDuNœud » (⚠️ le renommage d'un nœud remet son Résumé à zéro,
 * même arbitrage que `nodeView`).
 */

import type { VmTreeNode } from './vm-view.js';
// VMS-D (plan 51) — validation de la sélection de colonnes (ids du catalogue)
// + presets embarqués dans les vues sauvegardées. PAS de cycle : vm-view.ts
// n'importe pas user-config.ts.
import { isVmPresetId, VM_TABLE_COLUMN_IDS } from './vm-view.js';
import type { OverviewScope } from './types.js';

/**
 * Version du schéma de config — à incrémenter à chaque changement incompatible.
 *
 * **Schéma 2 (socle S6.2, plan 15)** : ajoute `PageConfig.settings` (réglages
 * par carte — OVW-G) et `WidgetDef.defaultInLibrary`/`family`. Migration
 * TOLÉRANTE 1→2 : `parseUserConfig` accepte 1 ET 2 (les configs existantes ne
 * sont JAMAIS perdues — `settings` absent = défauts) et écrit TOUJOURS en 2 :
 * le prochain PUT migre le fichier sur disque. D6 : ajout-only côté serveur.
 */
export const USER_CONFIG_SCHEMA_VERSION = 2;

/** Nombre de colonnes de la grille (breakpoint lg) — borne du clamp géométrie. */
export const USER_CONFIG_GRID_COLS = 12;

export type UserConfigPage =
  | 'overview'
  | 'overviewV5'
  | 'overviewV6'
  | 'vmView'
  | 'nodeView'
  | 'endpointView'
  | 'endpointViewV5'
  | 'endpointViewV6'
  | 'nodePage'
  | 'nodePageV5'
  | 'nodePageV6'
  | 'vmSummary'
  | 'nodeSummary'
  | 'storageView'
  | 'sensorHistory';

/** Clés de page à SCOPE (un layout par scope) — tout sauf les pages à layout unique. */
type ScopedPage = Exclude<UserConfigPage, 'overview' | 'overviewV5' | 'overviewV6'>;

/** Position / taille d'un widget dans la grille (coordonnées react-grid-layout). */
export interface WidgetItem {
  widgetId: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Valeur scalaire d'un réglage de carte (S6.2) — bornée (voir parseWidgetSettings). */
export type WidgetSettingValue = string | number | boolean;

/** État d'une page (ou d'un scope vmView/nodeView). */
export interface PageConfig {
  /** Widgets affichés sur la grille (position + taille). */
  layout: WidgetItem[];
  /** Widgets retirés (bibliothèque, en attente de réajout). */
  library: string[];
  /**
   * S6.2 (OVW-G) — Réglages par carte : clé = widgetId, valeurs scalaires
   * bornées (32 clés/widget, chaînes ≤ 128 car.). Absent = tous aux défauts.
   * Les settings des widgets de la BIBLIOTHÈQUE sont conservés par
   * mergePageConfig (G.1 : un widget retiré revient tel qu'il était).
   */
  settings?: Record<string, Record<string, WidgetSettingValue>>;
  /**
   * Plan 21 (C1) — périmètre GLOBAL mémorisé de la page (vue d'ensemble v5) :
   * facettes physiques (clusters / sites / env). Add-only (schéma 2 inchangé) ;
   * absent = périmètre « tous ». L'URL `?scope=` prime quand présente.
   */
  scope?: OverviewScope;
}

/**
 * Plan 21 — validation tolérante du périmètre global d'une page : une facette
 * invalide est IGNORÉE (jamais de 400 sur une seule faclette mauvaise) ; borne
 * 64 ids par liste, longueurs bornées. Renvoie `undefined` si rien de valide.
 */
export function parseOverviewScope(raw: unknown): OverviewScope | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const scope: OverviewScope = {};
  const parseList = (v: unknown): string[] | undefined => {
    if (!Array.isArray(v)) return undefined;
    const out: string[] = [];
    for (const item of v) {
      if (out.length >= 64) break;
      if (typeof item === 'string' && item.length > 0 && item.length <= MAX_MENU_ID_LEN && !out.includes(item)) out.push(item);
    }
    return out.length > 0 ? out : undefined;
  };
  const clusters = parseList(r.clusters);
  if (clusters) scope.clusters = clusters;
  const sites = parseList(r.sites);
  if (sites) scope.sites = sites;
  if (typeof r.env === 'string' && r.env.length > 0 && r.env.length <= MAX_MENU_ID_LEN) scope.env = r.env;
  return Object.keys(scope).length > 0 ? scope : undefined;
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

/**
 * VMS-D2 (plan 51) — vue sauvegardée du tableau des VMs : filtres + colonnes +
 * tri sous un nom (max `MAX_VM_VIEWS` par user). `preset` = preset éventuel
 * capturé au moment de l'enregistrement (sinon absent). Une vue = une URL
 * partageable (`?view=<nom>`, résolu au montage par la page /vms).
 */
export interface VmTableView {
  /** nom (1..MAX_VM_VIEW_NAME_LEN caractères — dédoublonné insensible à la casse). */
  name: string;
  /** recherche (paramètre `q` de l'URL). */
  q?: string;
  status?: string;
  type?: string;
  cluster?: string;
  nodef?: string;
  group?: string;
  /** clé de tri (VmTableSortKey — validée côté web au chargement). */
  sortKey?: string;
  sortDir?: 'asc' | 'desc';
  /** ids de colonnes dans l'ordre d'affichage (sous-ensemble de VM_TABLE_COLUMN_IDS). */
  columns?: string[];
  /** preset actif capturé (VmPresetId) — absent = pas de preset. */
  preset?: string;
}

/** VMS-D — clé racine `vmTable` : sélection de colonnes (D1) + vues (D2). Absent = défauts. */
export interface VmTableConfig {
  columns?: string[];
  views?: VmTableView[];
}

/** 64 W2 — une « fenêtre » du mur d'écrans (page de grille dédiée). */
export interface WallPageConfig {
  id: string;
  name: string;
  layout: WidgetItem[];
  library: string[];
}

/** 64 W2 — config multi-pages du mur d'écrans (scope user-config « wall »). */
export interface WallConfig {
  schema: 1;
  pages: WallPageConfig[];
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
  /**
   * VMS-B (B4) — branches OUVERTES de l'arbre des VMs (/vms) : ids de nœuds
   * (`dc`, endpoint, `ep/nœud`, ou `pool:…` / `tag:…` en regroupement pool/tag).
   * Absent/vide = état par défaut de la page (racine + clusters ouverts).
   * Ordre = insertion ; plafonné à VM_TREE_MAX_EXPANDED, dédoublonné au parse.
   */
  vmTree?: { expanded: string[] };
  /**
   * VMS-D (plan 51) — tableau des VMs (/vms) : sélection de colonnes (D1) +
   * vues sauvegardées (D2). Absent = défauts (colonnes `vmTableDefaultColumns`,
   * aucune vue). TOLÉRANT au parse (forme invalide → clé ignorée, jamais 400 —
   * préférence d'UI, même contrat que `vmTree`).
   */
  vmTable?: VmTableConfig;
  /**
   * 64 W2 (plan 64) — mur d'écrans : config MULTI-PAGES dédiée (objet custom :
   * pages[] = fenêtres du mur ; scope unique, pas de page user-config).
   */
  wall?: WallConfig;
  pages: {
    /** Vue d'ensemble (`/`) — layout unique. */
    overview?: PageConfig;
    /** Vue d'ensemble v5 (`/`) — layout unique, CLÉ PROPRE v5 (indépendance v4↔v5, plan 02 G.4 option b). */
    overviewV5?: PageConfig;
    /** Vue d'ensemble v6 (`/`) — layout unique, CLÉ PROPRE v6 (indépendance v5↔v6). */
    overviewV6?: PageConfig;
    /** Monitor VM — un layout par scope « endpoint/vmid ». */
    vmView?: Record<string, PageConfig>;
    /** Monitor nœud — un layout par scope « endpoint/nomDuNœud ». */
    nodeView?: Record<string, PageConfig>;
    /** Dashboard cluster (hypervision v4) — un layout par scope « endpointId ». */
    endpointView?: Record<string, PageConfig>;
    /** Page nœud (hypervision v4) — un layout par scope « endpointId/nomDuNœud ». */
    nodePage?: Record<string, PageConfig>;
    /** Dashboard cluster (hypervision v5) — CLÉ PROPRE v5 (cf. `overviewV5`). */
    endpointViewV5?: Record<string, PageConfig>;
    /** Page nœud (hypervision v5) — CLÉ PROPRE v5 (cf. `overviewV5`). */
    nodePageV5?: Record<string, PageConfig>;
    /** Dashboard cluster (hypervision v6) — CLÉ PROPRE v6 (cf. `overviewV6`). */
    endpointViewV6?: Record<string, PageConfig>;
    /** Page nœud (hypervision v6) — CLÉ PROPRE v6 (cf. `overviewV6`). */
    nodePageV6?: Record<string, PageConfig>;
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
  /**
   * S6.2 (OVW-G) — Famille fonctionnelle du widget (regroupement de la
   * bibliothèque). Optionnel — les catalogues existants (v4, vm-view,
   * storage…) ne le portent pas (aucun changement de comportement).
   */
  family?: string;
  /**
   * S6.2 (OVW-G) — Widget « avancé » : mergePageConfig le place en
   * BIBLIOTHÈQUE (et non en bas de grille) dès sa première apparition —
   * l'utilisateur l'ajoute s'il le souhaite. Défaut : false (historique).
   */
  defaultInLibrary?: boolean;  /**
   * 64 W2 (plan 64) — la carte rend un GRAPHIQUE (courbe) : les pages du mur
   * ne défilent en rotation que si ≥1 carte graphique (retour utilisateur).
   */
  chart?: boolean;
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
/** VMS-B — borne du nombre de branches ouvertes de l'arbre VMs (clé `vmTree`). */
export const VM_TREE_MAX_EXPANDED = 500;
/** VMS-B — borne (caractères) d'un id de nœud d'arbre VMs (`ep/nœud/vmid`, `pool:…`, `tag:…`). */
export const MAX_VM_TREE_ID_LEN = 256;
/** VMS-D2 (plan 51) — borne du nombre de vues sauvegardées du tableau VMs (par user). */
export const MAX_VM_VIEWS = 20;
/** VMS-D2 — borne (caractères) d'un nom de vue sauvegardée. */
export const MAX_VM_VIEW_NAME_LEN = 64;
/** VMS-D2 — borne (caractères) de la recherche captée par une vue. */
export const MAX_VM_VIEW_QUERY_LEN = 200;
/** VMS-D1 — borne du nombre de colonnes sélectionnées (garde-fou — le catalogue fait 19). */
export const MAX_VM_COLUMNS = 32;
/** VMS-D1 — borne (caractères) d'un id de colonne. */
export const MAX_VM_COLUMN_ID_LEN = 32;
/** S6.2 — borne du nombre de réglages par widget (au-delà : clés en sus ignorées). */
export const MAX_SETTINGS_KEYS_PER_WIDGET = 32;
/** S6.2 — borne (en caractères) d'une valeur de réglage de type string. */
export const MAX_SETTING_VALUE_LEN = 128;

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
  // S6.3 — config « settings-seule » : ni layout ni bibliothèque (useWidgetSetting
  // écrit ses réglages AVANT toute personnalisation de la grille). Le layout
  // retombe sur les défauts design — sinon la grille deviendrait une pile
  // verticale (étape 3 : tous les widgets « manquants »). Une grille volontairement
  // vidée par l'utilisateur a toujours une bibliothèque NON vide → non concernée.
  const settingsOnly = stored != null && stored.layout.length === 0 && (stored.library ?? []).length === 0;
  if (!stored || settingsOnly) {
    // (flèche : `Array.map` passe l'index en 2ᵉ arg — ne pas l'interpréter comme `cols`)
    // S6.2 — les defs `defaultInLibrary` du layout par défaut partent en
    // BIBLIOTHÈQUE (la grille reste lisible ; comportement historique sinon).
    const advanced = new Set(catalog.filter((d) => d.defaultInLibrary).map((d) => d.id));
    const layout: WidgetItem[] = [];
    const library: string[] = [];
    for (const it of defaultLayout.map((it) => clampWidgetItem(it))) {
      if (advanced.has(it.widgetId)) library.push(it.widgetId);
      else layout.push(it);
    }
    if (settingsOnly) {
      const settings = filterSettings(stored.settings, new Set(layout.map((i) => i.widgetId)), new Set(library));
      const page: PageConfig = { layout, library };
      if (settings) page.settings = settings;
      // Plan 21 — le scope mémorisé survit au merge (même si settings-seule).
      if (stored.scope) page.scope = stored.scope;
      return page;
    }
    const fresh: PageConfig = { layout, library };
    if (stored?.scope) fresh.scope = stored.scope;
    return fresh;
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
  //    disque / interface / endpoint). S6.2 — sauf les defs
  //    `defaultInLibrary` : ils vont en BIBLIOTHÈQUE (widgets « avancés »,
  //    ep-<id> au-delà de 6 clusters…).
  const missing = catalog.filter((d) => !seen.has(d.id) && !libSeen.has(d.id));
  if (missing.length > 0) {
    let bottom = kept.reduce((m, i) => Math.max(m, i.y + i.h), 0);
    for (const def of missing) {
      if (def.defaultInLibrary) {
        libSeen.add(def.id); // survit au merge → ses settings sont conservés
        library.push(def.id);
        continue;
      }
      const w = clampInt(def.default.w, 1, USER_CONFIG_GRID_COLS, 4);
      const h = clampInt(def.default.h, 1, MAX_H, 3);
      kept.push({ widgetId: def.id, x: 0, y: bottom, w, h });
      bottom += h;
    }
  }

  // S6.2 (G.1) — Réglages par carte : conservés pour les ids SURVIVANTS
  // (layout ∪ bibliothèque — un widget retiré revient tel qu'il était) ; les
  // orphelins (disparus du catalogue ET de la bibliothèque) sont écartés.
  const settings = filterSettings(stored.settings, seen, libSeen);

  // Plan 21 — le scope mémorisé survit au merge (il ne dépend pas du catalogue).
  const merged: PageConfig = { layout: kept, library };
  if (settings) merged.settings = settings;
  if (stored.scope) merged.scope = stored.scope;
  return merged;
}

/** S6.2 — ne conserve que les settings dont le widgetId survit au merge. */
function filterSettings(
  settings: Record<string, Record<string, WidgetSettingValue>> | undefined,
  layoutIds: Set<string>,
  libraryIds: Set<string>,
): Record<string, Record<string, WidgetSettingValue>> | undefined {
  if (!settings) return undefined;
  const out: Record<string, Record<string, WidgetSettingValue>> = {};
  for (const [widgetId, vals] of Object.entries(settings)) {
    if (layoutIds.has(widgetId) || libraryIds.has(widgetId)) out[widgetId] = vals;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Retire un widget de la grille → bibliothèque (retour aux défauts de la page).
 * S6.2 — les réglages sont CONSERVÉS (G.1 : le widget revient tel qu'il était).
 */
export function removeWidget(page: PageConfig, widgetId: string): PageConfig {
  const next: PageConfig = {
    layout: page.layout.filter((i) => i.widgetId !== widgetId),
    library: page.library.includes(widgetId) ? page.library : [...page.library, widgetId],
  };
  if (page.settings) next.settings = page.settings;
  if (page.scope) next.scope = page.scope;
  return next;
}

/** Réinsère un widget depuis la bibliothèque → fin de grille, taille par défaut. */
export function addWidget(page: PageConfig, def: WidgetDef): PageConfig {
  if (page.layout.some((i) => i.widgetId === def.id)) {
    const next: PageConfig = { layout: page.layout, library: page.library.filter((id) => id !== def.id) };
    if (page.settings) next.settings = page.settings;
    if (page.scope) next.scope = page.scope;
    return next;
  }
  const bottom = page.layout.reduce((m, i) => Math.max(m, i.y + i.h), 0);
  const w = clampInt(def.default.w, 1, USER_CONFIG_GRID_COLS, 4);
  const h = clampInt(def.default.h, 1, MAX_H, 3);
  const next: PageConfig = {
    layout: [...page.layout, { widgetId: def.id, x: 0, y: bottom, w, h }],
    library: page.library.filter((id) => id !== def.id),
  };
  if (page.settings) next.settings = page.settings;
  if (page.scope) next.scope = page.scope;
  return next;
}

/** PageConfig d'une page / d'un scope dans la config (null = absent du fichier). */
export function getScopePage(
  config: UserConfig | null | undefined,
  page: UserConfigPage,
  scope?: string,
): PageConfig | null {
  if (!config) return null;
  if (page === 'overview') return config.pages.overview ?? null;
  if (page === 'overviewV5') return config.pages.overviewV5 ?? null;
  if (page === 'overviewV6') return config.pages.overviewV6 ?? null;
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
  } else if (page === 'overviewV5') {
    base.pages.overviewV5 = pageCfg;
  } else if (page === 'overviewV6') {
    base.pages.overviewV6 = pageCfg;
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
 * VMS-B (B4) — remplace TOUT l'état d'expansion de l'arbre VMs (clé `vmTree`) :
 * la page envoie l'ensemble complet des branches ouvertes (seed par défaut
 * inclus — le repli d'une branche « ouverte par défaut » persiste l'exclusion).
 * Dédoublonné, borné à VM_TREE_MAX_EXPANDED ; liste vide → clé supprimée.
 */
export function setVmTreeExpanded(config: UserConfig | null | undefined, ids: string[]): UserConfig {
  const base: UserConfig = config
    ? { ...config, pages: { ...config.pages } }
    : { schemaVersion: USER_CONFIG_SCHEMA_VERSION, pages: {}, lastUpdated: '' };
  const seen = new Set<string>();
  const expanded: string[] = [];
  for (const id of ids) {
    if (expanded.length >= VM_TREE_MAX_EXPANDED) break;
    if (id.length === 0 || id.length > MAX_VM_TREE_ID_LEN) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    expanded.push(id);
  }
  if (expanded.length > 0) base.vmTree = { expanded };
  else delete base.vmTree;
  return base;
}

/**
 * VMS-D1 (plan 51) — valide une liste d'ids de colonnes : ids du catalogue
 * (`VM_TABLE_COLUMN_IDS`) uniquement, dédoublonnés (le premier gagne), bornés
 * à `MAX_VM_COLUMNS`. `null` = forme invalide (pas un tableau). Liste vide =
 * valide (le tableau retombera alors sur les défauts — voir `setVmTableColumns`).
 */
export function parseVmColumnList(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const valid = new Set(VM_TABLE_COLUMN_IDS);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of raw) {
    if (out.length >= MAX_VM_COLUMNS) break;
    if (typeof id !== 'string' || id.length === 0 || id.length > MAX_VM_COLUMN_ID_LEN) continue;
    if (!valid.has(id) || seen.has(id)) continue; // id inconnu / doublon → ignoré
    seen.add(id);
    out.push(id);
  }
  return out;
}

/** VMS-D2 — valide la liste de vues sauvegardées (bornes + noms dédoublonnés). */
function parseVmViews(raw: unknown): VmTableView[] {
  if (!Array.isArray(raw)) return [];
  const out: VmTableView[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (out.length >= MAX_VM_VIEWS) break;
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
    const r = item as Record<string, unknown>;
    const name = typeof r.name === 'string' ? r.name.trim().slice(0, MAX_VM_VIEW_NAME_LEN) : '';
    if (name.length === 0) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue; // doublon (casse ignorée) → le premier gagne
    seen.add(key);
    const v: VmTableView = { name };
    if (typeof r.q === 'string' && r.q) v.q = r.q.slice(0, MAX_VM_VIEW_QUERY_LEN);
    if (typeof r.status === 'string' && r.status) v.status = r.status.slice(0, 32);
    if (typeof r.type === 'string' && r.type) v.type = r.type.slice(0, 16);
    if (typeof r.cluster === 'string' && r.cluster) v.cluster = r.cluster.slice(0, 64);
    if (typeof r.nodef === 'string' && r.nodef) v.nodef = r.nodef.slice(0, 128);
    if (typeof r.group === 'string' && r.group) v.group = r.group.slice(0, 16);
    if (typeof r.sortKey === 'string' && r.sortKey) v.sortKey = r.sortKey.slice(0, 32);
    if (r.sortDir === 'asc' || r.sortDir === 'desc') v.sortDir = r.sortDir;
    const cols = parseVmColumnList(r.columns);
    if (cols && cols.length > 0) v.columns = cols;
    if (isVmPresetId(typeof r.preset === 'string' ? r.preset : undefined)) v.preset = r.preset as string;
    out.push(v);
  }
  return out;
}

/** Squelette de config mutable (même contrat que `setVmTreeExpanded`). */
function vmTableBase(config: UserConfig | null | undefined): UserConfig {
  return config
    ? { ...config, pages: { ...config.pages } }
    : { schemaVersion: USER_CONFIG_SCHEMA_VERSION, pages: {}, lastUpdated: '' };
}

/**
 * VMS-D1 — remplace la sélection de colonnes (clé `vmTable.columns`) : ensemble
 * COMPLET validé contre le catalogue, dédoublonné, borné. Liste vide / invalide
 * → clé supprimée (retour aux défauts `vmTableDefaultColumns`). Les vues
 * (`vmTable.views`) sont CONSERVÉES.
 */
/** 64 W2 — remplace la config multi-pages du mur d'écrans (clé racine `wall`). */
export function setWallConfig(config: UserConfig | null | undefined, wall: WallConfig | null): UserConfig {
  const base: UserConfig = config
    ? { ...config, pages: { ...config.pages } }
    : { schemaVersion: USER_CONFIG_SCHEMA_VERSION, pages: {}, lastUpdated: '' };
  if (wall && wall.pages.length > 0) base.wall = wall;
  else delete base.wall;
  return base;
}

export function setVmTableColumns(config: UserConfig | null | undefined, columns: string[]): UserConfig {
  const base = vmTableBase(config);
  const parsed = parseVmColumnList(columns);
  const cols = parsed && parsed.length > 0 ? parsed : undefined;
  const cur = base.vmTable;
  if (cols) {
    base.vmTable = { ...(cur ?? {}), columns: cols };
  } else if (cur?.views) {
    base.vmTable = { views: cur.views }; // colonnes retirées, vues conservées
  } else {
    delete base.vmTable;
  }
  return base;
}

/**
 * VMS-D2 — remplace la liste de vues sauvegardées (clé `vmTable.views`, max
 * `MAX_VM_VIEWS`, noms dédoublonnés). Liste vide → clé supprimée. La sélection
 * de colonnes (`vmTable.columns`) est CONSERVÉE.
 */
export function setVmTableViews(config: UserConfig | null | undefined, views: VmTableView[]): UserConfig {
  const base = vmTableBase(config);
  const parsed = parseVmViews(views);
  const cur = base.vmTable;
  if (parsed.length > 0) {
    base.vmTable = { ...(cur ?? {}), views: parsed };
  } else if (cur?.columns) {
    base.vmTable = { columns: cur.columns }; // vues retirées, colonnes conservées
  } else {
    delete base.vmTable;
  }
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
  } else if (page === 'overviewV5') {
    delete base.pages.overviewV5;
  } else if (page === 'overviewV6') {
    delete base.pages.overviewV6;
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

/**
 * S6.2 — Valide les réglages par carte d'une PageConfig (tolérants : une clé
 * mauvaise n'invalide JAMAIS la page). Renvoie `undefined` si rien de valide :
 * - clé widget invalide (vide / > MAX_WIDGET_ID_LEN) ou valeur non-objet → ignorée ;
 * - au-delà de MAX_SETTINGS_KEYS_PER_WIDGET clés brutes par widget → le surplus
 *   est ignoré ;
 * - string > MAX_SETTING_VALUE_LEN → CLAMPÉE (tronquée) ; nombre non fini,
 *   autre type → clé ignorée (le reste du widget est conservé).
 */
export function parseWidgetSettings(raw: unknown): Record<string, Record<string, WidgetSettingValue>> | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const out: Record<string, Record<string, WidgetSettingValue>> = {};
  for (const [widgetId, rawVals] of Object.entries(raw as Record<string, unknown>)) {
    if (widgetId.length === 0 || widgetId.length > MAX_WIDGET_ID_LEN) continue;
    if (typeof rawVals !== 'object' || rawVals === null || Array.isArray(rawVals)) continue;
    const vals: Record<string, WidgetSettingValue> = {};
    let rawCount = 0;
    for (const [k, v] of Object.entries(rawVals as Record<string, unknown>)) {
      if (rawCount >= MAX_SETTINGS_KEYS_PER_WIDGET) break; // au-delà → clés en sus ignorées
      rawCount += 1;
      if (k.length === 0 || k.length > MAX_WIDGET_ID_LEN) continue;
      if (typeof v === 'string') vals[k] = v.length > MAX_SETTING_VALUE_LEN ? v.slice(0, MAX_SETTING_VALUE_LEN) : v;
      else if (typeof v === 'number' && Number.isFinite(v)) vals[k] = v;
      else if (typeof v === 'boolean') vals[k] = v;
      // autre type (null, objet, tableau…) → clé ignorée
    }
    if (Object.keys(vals).length > 0) out[widgetId] = vals;
  }
  return Object.keys(out).length > 0 ? out : undefined;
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
  // S6.2 — réglages par carte : préservés + clampés (jamais null sur une seule
  // clé mauvaise — parseWidgetSettings est tolérant par clé).
  const settings = parseWidgetSettings(r.settings);
  // Plan 21 — périmètre global mémorisé (add-only, tolérant).
  const scope = parseOverviewScope(r.scope);
  const page: PageConfig = { layout, library };
  if (settings) page.settings = settings;
  if (scope) page.scope = scope;
  return page;
}

/**
 * Validation structurelle stricte d'une config (utilisée par le serveur au PUT).
 * Renvoie `null` si la forme est invalide (→ 400) ; sinon la config clampée /
 * dédoublonnée. `lastUpdated` est ignoré ici (le serveur le pose).
 */
/** 64 W2 — borne du nombre de pages du mur d'écrans. */
export const MAX_WALL_PAGES = 12;

export function parseUserConfig(raw: unknown): UserConfig | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  // S6.2 — migration TOLÉRANTE : les fichiers schéma 1 (avant l'upgrade) sont
  // acceptés — `settings` absent = défauts, JAMAIS de perte de disposition.
  // La sortie porte TOUJOURS la version courante : le prochain PUT migre le
  // fichier sur disque en schéma 2.
  if (r.schemaVersion !== 1 && r.schemaVersion !== USER_CONFIG_SCHEMA_VERSION) return null;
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

  // VMS-B — vmTree.expanded : branches ouvertes de l'arbre VMs. TOLÉRANT (à
  // l'inverse de menu/favorites) : forme invalide → clé ignorée, JAMAIS de 400 —
  // c'est une préférence d'UI, pas une donnée structurée. Dédoublonné (le
  // premier gagne), borné à VM_TREE_MAX_EXPANDED ids valides.
  if (r.vmTree !== undefined && typeof r.vmTree === 'object' && r.vmTree !== null && !Array.isArray(r.vmTree)) {
    const exp = (r.vmTree as Record<string, unknown>).expanded;
    if (Array.isArray(exp)) {
      const seenTree = new Set<string>();
      const expanded: string[] = [];
      for (const id of exp) {
        if (expanded.length >= VM_TREE_MAX_EXPANDED) break;
        if (typeof id !== 'string' || id.length === 0 || id.length > MAX_VM_TREE_ID_LEN) continue;
        if (seenTree.has(id)) continue; // doublon → le premier gagne
        seenTree.add(id);
        expanded.push(id);
      }
      if (expanded.length > 0) out.vmTree = { expanded };
    }
  }

  // VMS-D (plan 51) — vmTable : sélection de colonnes + vues sauvegardées.
  // TOLÉRANT (même contrat que vmTree) : forme invalide → clé ignorée, JAMAIS
  // de 400. Colonnes validées contre le catalogue (VM_TABLE_COLUMN_IDS),
  // dédoublonnées (le premier gagne), bornées à MAX_VM_COLUMNS ; vues bornées à
  // MAX_VM_VIEWS, noms dédoublonnés insensibles à la casse (le premier gagne),
  // preset validé contre les ids de presets (absent sinon).
  if (r.vmTable !== undefined && typeof r.vmTable === 'object' && r.vmTable !== null && !Array.isArray(r.vmTable)) {
    const rt = r.vmTable as Record<string, unknown>;
    const cols = parseVmColumnList(rt.columns);
    if (cols && cols.length > 0) out.vmTable = { columns: cols };
    const views = parseVmViews(rt.views);
    if (views.length > 0) out.vmTable = { ...out.vmTable, views };
  }

  if (p.overview !== undefined) {
    const pc = parsePageConfig(p.overview);
    if (!pc) return null;
    out.pages.overview = pc;
  }
  // Clés PROPREMENT v5/v6 (layout unique — même mécanique que `overview`).
  if (p.overviewV5 !== undefined) {
    const pc = parsePageConfig(p.overviewV5);
    if (!pc) return null;
    out.pages.overviewV5 = pc;
  }
  if (p.overviewV6 !== undefined) {
    const pc = parsePageConfig(p.overviewV6);
    if (!pc) return null;
    out.pages.overviewV6 = pc;
  }
  for (const key of ['vmView', 'nodeView', 'endpointView', 'nodePage', 'endpointViewV5', 'nodePageV5', 'endpointViewV6', 'nodePageV6', 'vmSummary', 'nodeSummary', 'storageView', 'sensorHistory'] as const) {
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

  // 64 W2 (plan 64) — mur d'écrans : structure bornée (pages id/name +
  // layout/library). Forme invalide → null → 400 au PUT (strict comme le
  // reste ; jamais de clé inconnue acceptée aveuglément).
  if (r.wall !== undefined) {
    const w = r.wall as Record<string, unknown>;
    if (typeof w !== 'object' || w === null || Array.isArray(w)) return null;
    if (w.schema !== 1 || !Array.isArray(w.pages) || w.pages.length > MAX_WALL_PAGES) return null;
    const pages: WallPageConfig[] = [];
    for (const pg of w.pages as Array<Record<string, unknown>>) {
      if (typeof pg !== 'object' || pg === null || Array.isArray(pg)) return null;
      if (typeof pg.id !== 'string' || pg.id.length === 0 || pg.id.length > 40) return null;
      if (typeof pg.name !== 'string' || pg.name.length === 0 || pg.name.length > 40) return null;
      if (!Array.isArray(pg.layout) || !Array.isArray(pg.library)) return null;
      pages.push({ id: pg.id, name: pg.name, layout: pg.layout as WidgetItem[], library: pg.library as string[] });
    }
    out.wall = { schema: 1, pages };
  }
  return out;
}
