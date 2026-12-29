/**
 * Dérive de configuration (piste D1, GitHub #50) — fonctions PURES.
 *
 * Photographie périodique (6 h) de la config du parc, comparée à une BASELINE
 * gérée par l'admin (auto-première + reset admin — décision utilisateur
 * 2026-12-11). Le diff est `{path, op, before, after}` par écart.
 *
 * **Nettoyage avant comparaison** (stabilité du diff) :
 * - clés volatiles PVE retirées récursivement — table **PAR CATÉGORIE**
 *   (D3, plan 29) : `digest`+`version` partout ; `state` JAMAIS retiré pour
 *   `ha` (état voulu `started/stopped/disabled/ignored` — un changement
 *   d'état HA est un vrai changement de config) ; `pos` JAMAIS retiré pour
 *   `firewall` (position réelle des règles — D4) ; pour `vm`, valeurs
 *   passagères PVE (D5 : `lock`, `pending`, `runningmachine`, `runningcpu`) ;
 * - listes triées par clé stable par catégorie (sinon le réordonnancement
 *   PVE parserait en drift) — SAUF `firewall.rules` (ordre réel conservé,
 *   D4 : réordonner les règles est un changement de sécurité) ;
 * - valeurs sensibles (mots de passe, clés, tokens…) **hachées côté serveur**
 *   avant normalisation (`driftRedactSecrets`, node:crypto) — jamais de clair
 *   stocké ; le hachage est injecté par l'appelant (shared reste isomorphe).
 *
 * **Comparaison PAR IDENTIFIANT** (D2, plan 29) : les listes à identifiants
 * connus (`storage[nfs1]`, `ha[vm:101]`, `backup[id]`, `network.zones[zone]`…)
 * sont appariées par identifiant — un ajout en milieu de liste ne cascade plus
 * en faux « modifié ». Listes sans identifiant connu : repli sur l'ensemble
 * des valeurs JSON (multiset — jamais par position). `firewall.rules` :
 * identifiant = contenu normalisé (D4), règle réordonnée → `op: 'moved'`.
 *
 * **Instantané partiel** (D1, plan 29) : `DriftSnapshot.partial` liste les
 * éléments non lus (catégories / vmids) — repris du snapshot précédent et
 * EXCUS de la comparaison (aucun faux « tout supprimé » sur une panne
 * passagère d'API).
 *
 * **Journal fusionné** (D6-lite, plan 29) : `driftMergeDiffs` conserve
 * `firstSeenAt`/`lastSeenAt` par écart (écart connu = même path + même
 * `after`), les écarts résolus sortent du journal ; `DriftState.diffTotal`
 * porte le total PRÉ-troncature (journal borné à `DRIFT_MAX_DIFFS`).
 * Intervalle des snapshots réglable via `data/drift.json` (D8-lite —
 * `driftResolveIntervalMs`, plancher 15 min).
 */

import type { MaintenanceWindow } from './maintenance.js';

/** Catégories snapshottées (spec PegaProx — les 8, décision utilisateur). */
export type DriftCategory =
  | 'vm'
  | 'storage'
  | 'network'
  | 'dc'
  | 'firewall'
  | 'ha'
  | 'backup'
  | 'acl'
  // 61 DRF-F1 (plan 61) — sources légères (spec 11 §F) :
  | 'vnet'
  | 'pool'
  | 'user'
  | 'replication'
  | 'notify'
  | 'metrics-server'
  | 'nodeconfig'
  // 61 DRF-F2 (plan 61) — firewalls (nœud + par VM, ordre réel D4) :
  | 'nodefirewall'
  | 'vmfirewall';

/** Ordre stable des catégories (UI + filtres). */
export const DRIFT_CATEGORIES: DriftCategory[] = [
  'vm',
  'storage',
  'network',
  'dc',
  'firewall',
  'ha',
  'backup',
  'acl',
  'vnet',
  'pool',
  'user',
  'replication',
  'notify',
  'metrics-server',
  'nodeconfig',
  'nodefirewall',
  'vmfirewall',
];

/** Un écart entre la baseline et le dernier snapshot. */
export interface DriftDiff {
  /** Notation point : `vm.101.cores`, `storage[nfs1].content`, `dc.keyboard`… */
  path: string;
  /** D4 (plan 29) : `moved` = règle firewall réordonnée (avant/après = positions). */
  op: 'added' | 'removed' | 'changed' | 'moved';
  /** Valeur avant (stringifiée — sécrets déjà hachés) — l'UI tronque. */
  before: string;
  /** Valeur après (stringifiée) — l'UI tronque. */
  after: string;
  category: DriftCategory;
  /** Attribution nœud pour les diffs de config VM (vmid → nœud). */
  node?: string;
  /**
   * D6-lite (plan 29) — historique de l'écart, fusionné d'un tick à l'autre par
   * `driftMergeDiffs` : premier instantané où l'écart a été OBSERVÉ (conservé
   * tant que le même écart — même path + même `after` — persists) et dernier
   * instantané où il a été RECONFIRMÉ. Absent = état legacy pré-5b (ou écart
   * produit hors tick). Add-only.
   */
  firstSeenAt?: number;
  lastSeenAt?: number;
  /**
   * DRF-E2 (plan 52 — D10) — marque « planifié » : écart dont `firstSeenAt`
   * tombe dans une fenêtre de maintenance ACTIVE (périmètre endpoint —
   * `scope: 'cluster'`, même endpoint, effet `drift: 'planned'` STRICT) —
   * posée par le poller à chaque tick via `markPlannedDiffs`. La métrique
   * d'alarme `config_drift` ne compte PLUS ces écarts (changement planifié
   * = pas d'alarme) ; fenêtre expirée → marque retirée (l'écart redevient
   * visible). Add-only.
   */
  planned?: boolean;
}

/** Snapshot normalisé d'un endpoint (catégories → payloads nettoyés). */
export interface DriftSnapshot {
  categories: Partial<Record<DriftCategory, unknown>>;
  collectedAt: number;
  /**
   * D1 (plan 29) — éléments NON LUS à la collecte (échec de lecture) : repris
   * du snapshot précédent et EXCUS de la comparaison (aucun faux écart).
   * Absent = snapshot complet. Add-only (anciens fichiers sans ce champ).
   */
  partial?: { categories: DriftCategory[]; vmids: number[] };
}

/** État persisté d'un endpoint (store `data/config-drift/<endpointId>.json`). */
export interface DriftState {
  baselineAt: number | null;
  baseline: DriftSnapshot | null;
  lastSnapshotAt: number | null;
  lastSnapshot: DriftSnapshot | null;
  /** Écuts du dernier snapshot vs baseline — bornés (DRIFT_MAX_DIFFS / âge). */
  diffs: DriftDiff[];
  /**
   * D6-lite (plan 29) — nombre TOTAL d'écarts AVANT troncature au plafond
   * (`diffs` ne contient que les plus récents). Absent = fichier legacy ou
   * aucun plafonnement subi → l'affichage retombe sur `diffs.length`. Add-only.
   */
  diffTotal?: number;
  /**
   * Plan 71 (DRF-V2/E1) — historique borné des snapshots normalisés (le plus
   * récent EN DERNIER), pour « comparer deux dates quelconques »
   * (`driftDiffSnapshots(a, b)` s'applique directement). Plafond
   * {@link DRIFT_MAX_SNAPSHOTS}. Absent = fichier legacy (dégradation
   * gracieuse — l'historique se remplit au premier snapshot). Add-only.
   */
  snapshots?: DriftSnapshot[];
}

/**
 * Plan 71 (DRF-V2/E1) — plafond de l'historique de snapshots par endpoint.
 * Les snapshots ne portent que les CATÉGORIES normalisées (collecte vérifiée
 * 3–57 Ko/endpoint au labo) → N=30 ≈ 1,7 Mo max : PAS de compression (déviation
 * documentée de la spec plan 52 « compressés » —complexité inutile à cette
 * échelle). À 6 h de pas = 7,5 jours d'historique (intervalle réglable via
 * `drift.json` — un pas plus court étend l'historique, jamais l'inverse).
 */
export const DRIFT_MAX_SNAPSHOTS = 30;

/** Plafond du journal des diffs (les plus récents survivent). */
export const DRIFT_MAX_DIFFS = 500;
/** Âge maximum des diffs conservés (purge quotidienne côté store). */
export const DRIFT_MAX_AGE_MS = 30 * 24 * 3_600_000;
/** Intervalle entre deux snapshots (spéc PegaProx : toutes les 6 h). */
export const DRIFT_SNAPSHOT_INTERVAL_MS = 6 * 3_600_000;
/**
 * D8-lite (plan 29) — intervalle MINIMAL entre deux snapshots (15 min) :
 * `data/drift.json` `{ intervalHours }` est borné par ce plancher (une valeur
 * plus petite est relevée ; absent/invalide → défaut 6 h).
 */
export const DRIFT_MIN_INTERVAL_MS = 15 * 60_000;

/**
 * D3 (plan 29) — clés volatiles PAR CATÉGORIE (remplace l'ancienne table
 * globale `{digest, state, pos, version}`) :
 * - `digest` + `version` : partout (recalculées à chaque lecture) ;
 * - `state` : retiré partout SAUF `ha` — l'état d'une ressource HA est l'état
 *   VOULU (`started/stopped/disabled/ignored`) : un changement d'état est un
 *   vrai changement de config (aujourd'hui invisible) ;
 * - `pos` : retiré partout SAUF `firewall` — position réelle des règles
 *   (D4 : le réordonnancement est un changement de sécurité) ;
 * - D5 (plan 29) — `vm` : valeurs passagères PVE (verrou de sauvegarde, état
 *   runtime). `VmConfigInfo` (shape parsée) ne les expose déjà pas — défense
 *   en profondeur si la shape évolve un jour.
 */
const VM_TRANSIENT_KEYS = ['lock', 'pending', 'runningmachine', 'runningcpu'];

function buildVolatileKeys(category: DriftCategory): Set<string> {
  const keys = new Set(['digest', 'version']);
  if (category !== 'ha') keys.add('state');
  // 61 DRF-F2 (plan 61) — `pos` significatif pour TOUS les firewalls (ordre =
  // configuration, D4) : exclus uniquement hors firewall.
  if (category !== 'firewall' && category !== 'nodefirewall' && category !== 'vmfirewall') keys.add('pos');
  if (category === 'vm') for (const k of VM_TRANSIENT_KEYS) keys.add(k);
  return keys;
}

const VOLATILE_BY_CATEGORY: Record<DriftCategory, Set<string>> = Object.fromEntries(
  DRIFT_CATEGORIES.map((c) => [c, buildVolatileKeys(c)]),
) as Record<DriftCategory, Set<string>>;

/** Clés de tri des listes par catégorie (stabilité du diff). */
const LIST_SORT_KEYS: Partial<Record<DriftCategory, string[]>> = {
  ha: ['sid'],
  acl: ['path', 'ugid', 'roleid', 'type'],
  backup: ['id'],
  storage: ['storage'],
  // 61 DRF-F1 (plan 61) — tri stable des nouvelles listes.
  vnet: ['vnet'],
  pool: ['poolid'],
  replication: ['id'],
};

/**
 * D2 (plan 29) — identifiants PAR LISTE : appariement par identifiant plutôt
 * que par position (un ajout en milieu de liste ne cascade plus en faux
 * « modifié »). Chemins lisibles : `storage[nfs1].content`, `ha[vm:101].state`.
 */
const LIST_ID_KEYS: Partial<Record<DriftCategory, string[]>> = {
  storage: ['storage'],
  ha: ['sid'],
  acl: ['path', 'ugid', 'roleid', 'type'],
  backup: ['id'],
  // 61 DRF-F1 (plan 61) — appariement par identifiant des nouvelles listes.
  vnet: ['vnet'],
  pool: ['poolid'],
  replication: ['id'],
};

/** Sous-listes identifiées (une catégorie « objet » peut porter plusieurs listes). */
const SUBLIST_ID_KEYS: Record<string, string[]> = {
  'network.zones': ['zone'],
  'network.controllers': ['controller'],
  // 61 DRF-F1 (plan 61) — catégories composites.
  'user.users': ['userid'],
  'user.groups': ['groupid'],
  'user.roles': ['roleid'],
  'notify.targets': ['name'],
  'notify.matchers': ['name'],
  'vnet.vnets': ['vnet'],
  'vnet.subnets': ['vnet', 'subnet'],
  'nodeconfig.nodes': [],
};

/**
 * D4 (plan 29) — identifiant d'une règle firewall = contenu normalisé (champs
 * de politique uniquement) : réordonner ne change PAS l'identifiant (la règle
 * « bouge », elle n'est ni ajoutée ni supprimée). `pos`/`comment`/`enable`/
 * `disable` sont EXCUS de l'identifiant (un commentaire modifié = même règle).
 */
const FW_RULE_ID_FIELDS = ['action', 'type', 'source', 'dest', 'proto', 'dport', 'sport', 'macro', 'iface'];

function firewallRuleId(rule: unknown): string {
  if (!isPlainObject(rule)) return JSON.stringify(rule) ?? String(rule);
  const parts: string[] = [];
  for (const k of FW_RULE_ID_FIELDS) {
    const v = rule[k];
    if (v != null && v !== '') parts.push(`${k}=${String(v)}`);
  }
  return parts.length > 0 ? parts.join(';') : (JSON.stringify(rule) ?? String(rule));
}

/** Identifiant d'un élément de liste (clés connues, sinon JSON complet). */
function listItemId(item: unknown, idKeys: string[] | null): string {
  if (idKeys != null && isPlainObject(item)) {
    return idKeys.map((k) => (item[k] == null ? '' : String(item[k]))).join('|');
  }
  return JSON.stringify(item) ?? String(item);
}

/** Position `pos` numérique d'une règle firewall (null = absente/non numérique
 *  — ex. baseline ancien format sans `pos` : positions incomparables, pas de
 *  `moved` plutôt qu'un faux moved). */
function firewallRulePos(rule: unknown): string | null {
  const p = isPlainObject(rule) ? rule.pos : undefined;
  if (typeof p === 'number' && Number.isFinite(p)) return String(p);
  if (typeof p === 'string' && /^\d+$/.test(p)) return p;
  return null;
}

/**
 * Entrées d'une liste de règles firewall avec identifiant = contenu normalisé
 * (+ suffixe `#2`, `#3`… en cas de doublon — appariement stable, D4). Réutilisé
 * par le diff (`diffFirewallRules`) ET par la résolution de chemin du DRF-C
 * (`driftApplyToBaseline`) : un seul endroit définit l'identifiant d'une règle.
 */
function firewallRuleEntries(list: unknown[]): Array<{ id: string; rule: unknown; pos: string | null }> {
  const seen = new Map<string, number>();
  return list.map((rule) => {
    let id = firewallRuleId(rule);
    const n = seen.get(id) ?? 0;
    seen.set(id, n + 1);
    if (n > 0) id = `${id}#${n + 1}`;
    return { id, rule, pos: firewallRulePos(rule) };
  });
}

/** Copie d'une règle SANS `pos` (la position est un indice, pas du contenu). */
function withoutPos(rule: unknown): unknown {
  if (!isPlainObject(rule)) return rule;
  const { pos: _pos, ...rest } = rule;
  return rest;
}

/** Clés d'identifiants d'une liste (`null` = pas d'identifiant connu → repli). */
function listIdKeys(category: DriftCategory, path: string): string[] | null {
  if (path === category) return LIST_ID_KEYS[category] ?? null;
  return SUBLIST_ID_KEYS[path] ?? null;
}

/**
 * D2 (plan 29) — index id → élément d'une liste. Doublons (même identifiant
 * deux fois) : suffixe `#2`, `#3`… en ordre d'occurrence (appariement stable).
 */
function indexById(list: unknown[], idKeys: string[] | null): Map<string, unknown> {
  const seen = new Map<string, number>();
  const out = new Map<string, unknown>();
  for (const item of list) {
    let id = listItemId(item, idKeys);
    const n = seen.get(id) ?? 0;
    seen.set(id, n + 1);
    if (n > 0) id = `${id}#${n + 1}`;
    out.set(id, item);
  }
  return out;
}

/** Multiset des valeurs JSON d'une liste (repli D2 — jamais positionnel). */
function countByJson(list: unknown[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const item of list) {
    const k = JSON.stringify(item) ?? String(item);
    out.set(k, (out.get(k) ?? 0) + 1);
  }
  return out;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Tri d'une liste : clés de catégorie si connues, sinon JSON complet.
 * D4 (plan 29) : la catégorie `firewall` CONSERVE SON ORDRE RÉEL (le
 * réordonnancement des règles est un changement de sécurité — détecté par
 * `op: 'moved'`, jamais masqué par un tri).
 */
function driftSortList(category: DriftCategory, list: unknown[]): unknown[] {
  if (category === 'firewall') return [...list];
  const keys = LIST_SORT_KEYS[category];
  const cmp = (a: unknown, b: unknown): number => {
    if (keys) {
      for (const k of keys) {
        const av = isPlainObject(a) ? a[k] : undefined;
        const bv = isPlainObject(b) ? b[k] : undefined;
        const as = av == null ? '' : String(av);
        const bs = bv == null ? '' : String(bv);
        if (as !== bs) return as.localeCompare(bs);
      }
      return 0;
    }
    return JSON.stringify(a).localeCompare(JSON.stringify(b));
  };
  return [...list].sort(cmp);
}

/**
 * Normalisation récursive d'un payload de catégorie : retrait des clés
 * volatiles, tri des listes par clé stable. Les valeurs sensibles sont déjà
 * hachées par l'appelant (driftRedactSecrets) — shared ne hash pas (crypto
 * node indisponible côté web).
 */
export function driftNormalize(category: DriftCategory, value: unknown): unknown {
  if (Array.isArray(value)) return driftSortList(category, value.map((v) => driftNormalize(category, v)));
  if (isPlainObject(value)) {
    const volatile = VOLATILE_BY_CATEGORY[category];
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (volatile.has(k)) continue;
      // DRF-C (plan 33) — clé à valeur `undefined` = ABSENTE (sémantique JSON :
      // la persistance la perd de toute façon). La conserver en mémoire faisait
      // générer des diffs FANTÔMES (`added vm.<id>.description` avec
      // `after: "undefined"`) régénérés à chaque tick tant que la baseline
      // persistée ne portait plus la clé — bruit pur (38 écarts sur 65 au labo).
      if (v === undefined) continue;
      out[k] = driftNormalize(category, v);
    }
    // Objets « map » (config VM indexée par vmid) : clés triées numériquement.
    const keys = Object.keys(out);
    const numeric = keys.every((k) => /^\d+$/.test(k));
    if (numeric && keys.length > 1) keys.sort((a, b) => Number(a) - Number(b));
    else keys.sort();
    const sorted: Record<string, unknown> = {};
    for (const k of keys) sorted[k] = out[k];
    return sorted;
  }
  return value;
}

/**
 * Snapshot complet normalisé (catégories déjà passées une par une par l'appelant).
 * `partial` (D1, plan 29) : éléments non lus à la collecte — repris du snapshot
 * précédent par l'appelant, EXCUS de la comparaison. Absent = snapshot complet.
 */
export function driftNormalizeSnapshot(
  raw: Partial<Record<DriftCategory, unknown>>,
  collectedAt: number,
  partial?: { categories: DriftCategory[]; vmids: number[] },
): DriftSnapshot {
  const categories: Partial<Record<DriftCategory, unknown>> = {};
  for (const [k, v] of Object.entries(raw) as Array<[DriftCategory, unknown]>) {
    categories[k] = driftNormalize(k, v);
  }
  return { categories, collectedAt, ...(partial ? { partial } : {}) };
}

function dStr(v: unknown): string {
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}

/**
 * Diff profond baseline → courant.
 *
 * D2 (plan 29) : les listes à identifiants connus sont APPARIÉES par
 * identifiant (union → added/removed/récursion ; chemins `storage[nfs1]`,
 * `ha[vm:101]`) — un ajout en milieu de liste ne cascade plus en faux
 * « modifié ». Listes sans identifiant connu : repli sur le MULTISET des
 * valeurs JSON (ajoutées/retirées, JAMAIS par position).
 * D4 (plan 29) : `firewall.rules` — identifiant = contenu normalisé ; règle
 * présente des deux côtés à des positions `pos` différentes → `moved`
 * (avant/après = positions) + récursion du contenu hors `pos`. Baseline
 * ancien format (règles sans `pos`) : pas de `moved` (positions
 * incomparables) — migration sans bruit.
 * D1 (plan 29) : `current.partial` (catégories/vmids non lus, repris du
 * snapshot précédent) est EXCU de la comparaison — aucun écart pour eux.
 * Types différents → changed. Les diffs `vm.*` portent l'attribution nœud.
 */
export function driftDiffSnapshots(
  baseline: DriftSnapshot,
  current: DriftSnapshot,
  vmNode?: Record<string, string>,
): DriftDiff[] {
  const out: DriftDiff[] = [];
  const mk = (path: string, category: DriftCategory, before: string, op: DriftDiff['op'], after: string): DriftDiff => {
    let node: string | undefined;
    if (category === 'vm' && vmNode) {
      const m = /^vm\.(\d+)/.exec(path);
      if (m) node = vmNode[m[1]!];
    }
    return { path, op, before, after, category, ...(node ? { node } : {}) };
  };

  const walk = (path: string, category: DriftCategory, before: unknown, after: unknown): void => {
    // Clé présente d'un seul côté (objet parent) → added/removed complet.
    if (before === undefined) {
      out.push(mk(path, category, '', 'added', dStr(after)));
      return;
    }
    if (after === undefined) {
      out.push(mk(path, category, dStr(before), 'removed', ''));
      return;
    }
    if (isPlainObject(before) && isPlainObject(after)) {
      const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
      for (const k of [...keys].sort()) {
        walk(path === '' ? k : `${path}.${k}`, category, before[k], after[k]);
      }
      return;
    }
    if (Array.isArray(before) && Array.isArray(after)) {
      diffArrays(path, category, before, after);
      return;
    }
    if (dStr(before) !== dStr(after)) out.push(mk(path, category, dStr(before), 'changed', dStr(after)));
  };

  /** Comparaison de deux listes : identifiants (D2) ou multiset JSON (repli). */
  const diffArrays = (path: string, category: DriftCategory, before: unknown[], after: unknown[]): void => {
    if (path === 'firewall.rules') {
      diffFirewallRules(path, category, before, after);
      return;
    }
    const idKeys = listIdKeys(category, path);
    if (idKeys != null) {
      const bById = indexById(before, idKeys);
      const aById = indexById(after, idKeys);
      for (const [id, b] of bById) {
        const p = `${path}[${id}]`;
        const a = aById.get(id);
        if (a === undefined) {
          out.push(mk(p, category, dStr(b), 'removed', ''));
          continue;
        }
        if (dStr(b) !== dStr(a)) walk(p, category, b, a);
      }
      for (const [id, a] of aById) {
        if (!bById.has(id)) out.push(mk(`${path}[${id}]`, category, '', 'added', dStr(a)));
      }
      return;
    }
    // Repli (D2) : multiset des valeurs JSON — jamais de comparaison positionnelle.
    const bCount = countByJson(before);
    const aCount = countByJson(after);
    for (const [k, n] of bCount) {
      const missing = n - (aCount.get(k) ?? 0);
      for (let i = 0; i < missing; i++) out.push(mk(path, category, k, 'removed', ''));
    }
    for (const [k, n] of aCount) {
      const extra = n - (bCount.get(k) ?? 0);
      for (let i = 0; i < extra; i++) out.push(mk(path, category, '', 'added', k));
    }
  };

  /**
   * D4 (plan 29) — règles firewall : ordre réel conservé par la normalisation ;
   * appariement par contenu normalisé ; règle réordonnée → `moved` (positions
   * `pos` connues des DEUX côtés) ; contenu comparé hors `pos` (la position
   * n'est pas du contenu — un commentaire modifié = même règle, `changed`).
   */
  const diffFirewallRules = (path: string, category: DriftCategory, before: unknown[], after: unknown[]): void => {
    const bList = firewallRuleEntries(before);
    const aList = firewallRuleEntries(after);
    const aById = new Map(aList.map((e) => [e.id, e]));
    const matched = new Set<string>();
    for (const b of bList) {
      const p = `${path}[${b.id}]`;
      const a = aById.get(b.id);
      if (a === undefined) {
        out.push(mk(p, category, dStr(b.rule), 'removed', ''));
        continue;
      }
      matched.add(b.id);
      if (b.pos != null && a.pos != null && b.pos !== a.pos) {
        out.push(mk(p, category, b.pos, 'moved', a.pos));
      }
      const bc = withoutPos(b.rule);
      const ac = withoutPos(a.rule);
      if (dStr(bc) !== dStr(ac)) walk(p, category, bc, ac);
    }
    for (const a of aList) {
      if (!matched.has(a.id)) out.push(mk(`${path}[${a.id}]`, category, '', 'added', dStr(a.rule)));
    }
  };

  // D1 (plan 29) — éléments non lus : exclus de la comparaison.
  const partialCats = new Set(current.partial?.categories ?? []);
  const partialVmids = new Set(current.partial?.vmids ?? []);
  const omitPartialVms = (v: unknown): unknown => {
    if (!isPlainObject(v) || partialVmids.size === 0) return v;
    const kept: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) {
      if (!partialVmids.has(Number(k))) kept[k] = val;
    }
    return kept;
  };

  for (const cat of DRIFT_CATEGORIES) {
    if (partialCats.has(cat)) continue; // D1 : catégorie non lue → aucun écart
    let b = baseline.categories[cat];
    let a = current.categories[cat];
    if (cat === 'vm') {
      b = omitPartialVms(b);
      a = omitPartialVms(a);
    }
    if (b === undefined && a === undefined) continue;
    if (b === undefined) {
      // Catégorie apparue : chaque élément top-level = added.
      if (Array.isArray(a)) diffArrays(cat, cat, [], a);
      else if (isPlainObject(a)) for (const k of Object.keys(a)) out.push(mk(`${cat}.${k}`, cat, '', 'added', dStr(a[k])));
      else out.push(mk(cat, cat, '', 'added', dStr(a)));
      continue;
    }
    if (a === undefined) {
      if (Array.isArray(b)) diffArrays(cat, cat, b, []);
      else if (isPlainObject(b)) for (const k of Object.keys(b)) out.push(mk(`${cat}.${k}`, cat, dStr(b[k]), 'removed', ''));
      else out.push(mk(cat, cat, dStr(b), 'removed', ''));
      continue;
    }
    walk(cat, cat, b, a);
  }
  return out;
}

/** Compte d'écarts par catégorie (KPIs UI). */
export function driftCountByCategory(diffs: DriftDiff[]): Partial<Record<DriftCategory, number>> {
  const out: Partial<Record<DriftCategory, number>> = {};
  for (const d of diffs) out[d.category] = (out[d.category] ?? 0) + 1;
  return out;
}

/** État vide (endpoint jamais snapshotté). */
export function driftEmptyState(): DriftState {
  return { baselineAt: null, baseline: null, lastSnapshotAt: null, lastSnapshot: null, diffs: [] };
}

/**
 * D8-lite (plan 29) — résout l'intervalle EFFECTIF entre deux snapshots à
 * partir de `intervalHours` (fichier `data/drift.json`) : absent, non numérique,
 * infini ou ≤ 0 → défaut 6 h ; valeur positive → bornée par
 * `DRIFT_MIN_INTERVAL_MS` (15 min — 0,1 h = 6 min est relevé à 15 min).
 */
export function driftResolveIntervalMs(intervalHours: number | null | undefined): number {
  if (typeof intervalHours !== 'number' || !Number.isFinite(intervalHours) || intervalHours <= 0) {
    return DRIFT_SNAPSHOT_INTERVAL_MS;
  }
  return Math.max(Math.round(intervalHours * 3_600_000), DRIFT_MIN_INTERVAL_MS);
}

/**
 * D6-lite (plan 29) — fusion du journal des écarts d'un tick à l'autre :
 * - écart CONNU (même `path` + même `after` dans `previous`) → conserve son
 *   `firstSeenAt` (première observation) et pose `lastSeenAt = now`
 *   (reconfirmé par ce snapshot) — un précédent SANS horodatage (legacy pré-5b)
 *   repart à `now` ;
 * - écart NOUVEAU → `firstSeenAt = lastSeenAt = now` ;
 * - écart de `previous` absent de `current` → RÉSOLU (retiré du journal) ;
 * - doublons (même path + même after, ex. repli multiset D2) : appariement en
 *   file d'attente (ordre d'occurrence stable).
 *
 * Sortie = contenu FRAÎCH de `current` (valeurs + attribution nœud à jour) +
 * horodatages fusionnés ; ordre de `current` conservé. Pure (aucune mutation
 * des entrées). `now` = horodatage du snapshot ayant produit `current`.
 */
export function driftMergeDiffs(previous: DriftDiff[], current: DriftDiff[], now: number): DriftDiff[] {
  if (previous.length === 0) return current.map((d) => ({ ...d, firstSeenAt: now, lastSeenAt: now }));
  const queues = new Map<string, DriftDiff[]>();
  for (const p of previous) {
    const k = `${p.path}\u0000${p.after}`;
    const q = queues.get(k);
    if (q) q.push(p);
    else queues.set(k, [p]);
  }
  return current.map((d) => {
    const k = `${d.path}\u0000${d.after}`;
    const p = queues.get(k)?.shift();
    return { ...d, firstSeenAt: p?.firstSeenAt ?? now, lastSeenAt: now };
  });
}
/**
 * DRF-B/C3 (plan 11) — gravité d'un écart, RÈGLES PAR DÉFAUT (la surcharge
 * `drift.json` arrive au DRF-C). Critique : catégories sécurité (firewall, acl,
 * ha, storage) + options datacenter (hors `keyboard`) ; Faible : champs
 * descriptifs (`vm.<id>.description|tags|name`, `dc.keyboard`) ; Moyenne : le
 * reste (ressources VM, réseau, backup). Pure — affichée en badge, triable,
 * filtrable (`?sev=`) et (DRF-C) métrique d'alarme `config_drift_critical`.
 */
export type DriftSeverity = 'crit' | 'medium' | 'low';

/** Ordre de tri des gravités (critique d'abord). */
export const DRIFT_SEVERITY_ORDER: Record<DriftSeverity, number> = { crit: 0, medium: 1, low: 2 };

export function driftSeverity(path: string, category: DriftCategory): DriftSeverity {
  if (path === 'dc.keyboard') return 'low';
  if (/^vm\.\d+\.(description|tags|name)$/.test(path)) return 'low';
  // Catégories sécurité (le `category` encode le préfixe du chemin — y compris
  // les formes à identifiant `ha[vm:101]…`, `storage[nfs1]…`).
  if (
    category === 'dc' ||
    category === 'firewall' ||
    category === 'acl' ||
    category === 'ha' ||
    category === 'storage' ||
    category === 'user' ||
    category === 'nodefirewall' ||
    category === 'vmfirewall'
  )
    return 'crit';
  return 'medium';
}

/** Un « objet » auquel un écart s'applique (regroupement de la vue par objet, DRF-B). */
export interface DriftObject {
  /** Clé stable de regroupement : `vm:101`, `storage:nfs1`, `ha:vm:101`, `firewall.rules`… */
  key: string;
  /** Libellé lisible (l'identifiant brut, ou « VM <vmid> »). */
  label: string;
  /** vmid si l'objet est une VM (lien Vue VM). */
  vmid?: number;
  /** nom du datastore si la catégorie est storage (lien page Stockage). */
  datastore?: string;
}

/**
 * DRF-B (plan 11 §B.3) — objet d'un écart déduit du chemin :
 * - `vm.<id>.*` → VM `<id>` (lien Vue VM) ;
 * - `<cat>[<ident>]…` (stockages, règles HA, zones SDN, jobs backup…) →
 *   l'identifiant entre crochets ; `ha[vm:<id>]` expose aussi le vmid ;
 *   `storage[<name>]` expose le datastore (lien page Stockage) ;
 * - sans identifiant → préfixe à 2 segments (`firewall.rules`, `network.vnets`…).
 * Pure — le regroupement de la vue objet s'appuie sur `key`.
 */
export function driftObjectOf(path: string): DriftObject {
  const vm = /^vm\.(\d+)(?:\.|$)/.exec(path);
  if (vm) return { key: `vm:${vm[1]}`, label: `VM ${vm[1]}`, vmid: Number(vm[1]) };
  const br = /^([^\[\]]+?)\[([^\]]+)\]/.exec(path);
  if (br) {
    const head = br[1];
    const ident = br[2];
    const haVm = /^vm:(\d+)$/.exec(ident);
    if (haVm) return { key: `${head}:${ident}`, label: ident, vmid: Number(haVm[1]) };
    if (head === 'storage') return { key: `storage:${ident}`, label: ident, datastore: ident };
    return { key: `${head}:${ident}`, label: ident };
  }
  const prefix = path.split('.').slice(0, 2).join('.');
  return { key: prefix, label: prefix };
}

// --- DRF-C (plan 33 vague 3 — spec 11 §C) : exclusions par motif + acceptation à l'unité

/**
 * Découpe un chemin de dérive en SEGMENTS (grammaire produit par
 * `driftDiffSnapshots`) : `.` sépare les segments HORS crochets ; `[ident]`
 * forme UN segment (un identifiant peut contenir des `.` — ex. ids de règles
 * firewall avec CIDR, chemins d'ACL — jamais `]`). `null` si crochets
 * déséquilibrés. Les crochets sont CONSERVÉS dans le segment (`[nfs1]`) : un
 * motif s'écrit dans la notation des chemins (`storage[nfs1].content`).
 */
function driftPathTokens(s: string): string[] | null {
  const segs: string[] = [];
  let cur = '';
  let inBracket = false;
  let justClosed = false; // viens de fermer ']' — le '.' suivant ne doit PAS pousser de segment vide
  for (const c of s) {
    if (c === '[' && !inBracket) {
      if (cur !== '') {
        segs.push(cur);
        cur = '';
      }
      inBracket = true;
      justClosed = false;
      continue;
    }
    if (c === ']' && inBracket) {
      segs.push(`[${cur}]`);
      cur = '';
      inBracket = false;
      justClosed = true;
      continue;
    }
    if (c === '.' && !inBracket) {
      if (cur !== '' || !justClosed) segs.push(cur);
      cur = '';
      justClosed = false;
      continue;
    }
    cur += c;
    justClosed = false;
  }
  if (inBracket) return null; // '[' non refermé — motif malformé (ignoré)
  // Segment terminal : poussé sauf si la chaîne se termine juste après ']'
  // (mais JAMAIS vide pour un '.' terminal — 'vm.101.' reste malformé).
  if (cur !== '' || !justClosed || segs.length === 0) segs.push(cur);
  return segs;
}

/**
 * DRF-C/C2 — un chemin est-il EXCLU par un motif ? Motif = chemin à segments
 * avec `*` sur n'importe quel segment — UN segment par `*` (sémantique stricte
 * et documentée) : `vm.*.lock` exclut `vm.101.lock` mais PAS `vm.101.cores`
 * (même nombre de segments exigé). `[*]` = joker d'IDENTIFIANT (matche n'importe
 * quel segment `[...]`, ex. `storage[*].content`). Motif sans joker = égalité
 * stricte. Motif malformé (crochets déséquilibrés) ou vide → ignoré (jamais
 * bloquant). Liste vide → jamais exclu.
 */
export function driftPathExcluded(path: string, patterns: string[]): boolean {
  if (patterns.length === 0) return false;
  const segs = driftPathTokens(path);
  if (segs == null) return false;
  for (const raw of patterns) {
    const p = raw.trim();
    if (p === '') continue;
    const pt = driftPathTokens(p);
    if (pt == null || pt.length !== segs.length) continue;
    if (
      pt.every((s, i) => {
        const seg = segs[i]!;
        if (s === '*') return true;
        if (s === seg) return true;
        return s === '[*]' && seg.startsWith('[') && seg.endsWith(']');
      })
    ) {
      return true;
    }
  }
  return false;
}

/** Filtre les éléments dont le `path` est exclu (générique — DriftDiff et outr). */
export function driftFilterExcluded<T extends { path: string }>(items: T[], patterns: string[]): T[] {
  if (patterns.length === 0) return items;
  return items.filter((it) => !driftPathExcluded(it.path, patterns));
}

/** Jeton de chemin résolvable : clé d'objet OU identifiant de liste. */
type DriftPathToken = { type: 'key'; key: string } | { type: 'id'; id: string };

/** Décomposition riche d'un chemin : catégorie + jetons (null si grammaire inconnue). */
function driftParsePath(path: string): { cat: DriftCategory; tokens: DriftPathToken[] } | null {
  const segs = driftPathTokens(path);
  if (segs == null || segs.length === 0 || segs[0] === '') return null;
  const cat = segs[0]!;
  if (!(DRIFT_CATEGORIES as string[]).includes(cat)) return null;
  const tokens: DriftPathToken[] = [];
  for (const s of segs.slice(1)) {
    if (s.startsWith('[') && s.endsWith(']') && s.length >= 2) tokens.push({ type: 'id', id: s.slice(1, -1) });
    else if (s === '') return null; // segment vide (chemin se terminant par '.')
    else tokens.push({ type: 'key', key: s });
  }
  return { cat: cat as DriftCategory, tokens };
}

/** Résultat d'une navigation : conteneur + jeton final résolu (ou échec). */
interface DriftNavHit {
  /** Conteneur du jeton final (objet → clé ; tableau → élément). */
  parent: Record<string, unknown> | unknown[];
  token: DriftPathToken;
  /** Valeur au chemin complet. */
  value: unknown;
  /** Index de l'élément si le parent est un tableau (null sinon / introuvable). */
  index: number | null;
}

/** Clés d'identifiants de la liste au CHEMIN donné (top-level ou sous-liste). */
function listIdKeysAt(cat: DriftCategory, prefix: string): string[] | null {
  if (prefix === cat) return LIST_ID_KEYS[cat] ?? null;
  return SUBLIST_ID_KEYS[prefix] ?? null;
}

/**
 * Navigue un snapshot jusqu'au jeton final — MÊME grammaire que le diff :
 * objets par clé, listes à identifiants par id (`firewall.rules` → contenu
 * normalisé D4, autres → `listIdKeys`/`indexById`). Échec si chaîne absente,
 * jeton de clé sur une liste, liste multiset sans identifiant, ou primitif
 * intermédiaire.
 */
function driftNav(snapshot: DriftSnapshot, cat: DriftCategory, tokens: DriftPathToken[]): DriftNavHit | null {
  let node: unknown = snapshot.categories[cat];
  if (node === undefined) return null;
  let prefix: string = cat;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    const last = i === tokens.length - 1;
    if (Array.isArray(node)) {
      if (tok.type !== 'id') return null;
      let el: unknown;
      let idx = -1;
      if (prefix === 'firewall.rules') {
        const entries = firewallRuleEntries(node);
        const j = entries.findIndex((e) => e.id === tok.id);
        if (j >= 0) {
          idx = j;
          el = entries[j]!.rule;
        }
      } else {
        const idKeys = listIdKeysAt(cat, prefix);
        if (idKeys == null) return null; // repli multiset — pas d'identifiant exploitable
        el = indexById(node, idKeys).get(tok.id);
        if (el !== undefined) idx = node.indexOf(el);
      }
      if (el === undefined) return null;
      if (last) return { parent: node, token: tok, value: el, index: idx >= 0 ? idx : null };
      node = el;
      continue;
    }
    if (isPlainObject(node)) {
      if (tok.type !== 'key') return null;
      const child = node[tok.key];
      if (child === undefined) return null;
      if (last) return { parent: node, token: tok, value: child, index: null };
      node = child;
      prefix = `${prefix}.${tok.key}`;
      continue;
    }
    return null;
  }
  return null; // aucun jeton (chemin = catégorie seule) — hors périmètre
}

/** Clone profond d'une valeur JSON-safe (snapshots normalisés + hachés). */
function driftCloneValue(v: unknown): unknown {
  if (v === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(v)) as unknown;
  } catch {
    return v;
  }
}

/** Résultat de l'acceptation à l'unité (DRF-C/C1). */
export interface DriftAcceptOutcome {
  /** Chemins réellement appliqués à la référence. */
  applied: string[];
  /** Chemins ignorés + raison (chaîne absente de la référence, multiset…). */
  skipped: Array<{ path: string; reason: string }>;
}

/**
 * DRF-C/C1 — applique la valeur ACTUELLE sur les seuls chemins demandés dans la
 * référence (baseline) : « c'est normal, take this value as the new reference ».
 * Pur — la baseline d'entrée n'est JAMAIS mutée (clone profond), `current` en
 * lecture seule. Déterministe : même entrée → même sortie.
 *
 * Sémantique par écart :
 * - chemin résoluble dans `current` → sa valeur TYPÉE (normalisée, sécrets déjà
 *   hachés) est posée dans la baseline : remplacement (clé / élément de liste)
 *   ou AJOUT (clé absente ; élément nouveau ajouté en fin de liste — sans
 *   conséquence sur le diff suivant : appariement PAR IDENTIFIANT, l'ordre des
 *   listes à id est insignifiant ; les règles firewall portent leur `pos` dans
 *   l'objet cloné) ;
 * - chemin ABSENT de `current` (écart « removed ») → supprimé de la baseline
 *   (clé d'objet ou élément de liste) ;
 * - chaîne introuvable dans la baseline, chemin = catégorie seule (repli
 *   multiset sans identité) → IGNORÉ avec raison tracée (l'admin utilise la
 *   réinitialisation globale de référence pour ces cas).
 *
 * Après application, `driftDiffSnapshots(nouvelleBaseline, current)` ne
 * contient PLUS les chemins appliqués (valeurs identiques — même normalisation
 * des deux côtés).
 */
export function driftApplyToBaseline(
  baseline: DriftSnapshot,
  current: DriftSnapshot,
  paths: string[],
): { baseline: DriftSnapshot; outcome: DriftAcceptOutcome } {
  const clone: DriftSnapshot = {
    categories: driftCloneValue(baseline.categories) as Partial<Record<DriftCategory, unknown>>,
    collectedAt: baseline.collectedAt,
    ...(baseline.partial ? { partial: baseline.partial } : {}),
  };
  const applied: string[] = [];
  const skipped: Array<{ path: string; reason: string }> = [];

  for (const path of paths) {
    const parsed = driftParsePath(path);
    if (parsed == null || parsed.tokens.length === 0) {
      skipped.push({ path, reason: 'chemin non résolvable (catégorie seule ou grammaire inconnue)' });
      continue;
    }
    const { cat, tokens } = parsed;
    const last = tokens[tokens.length - 1]!;
    const inCurrent = driftNav(current, cat, tokens);

    if (inCurrent != null) {
      // Écart présent côté actuel (changed/added/moved) → poser la valeur actuelle.
      // Conteneur dans la baseline : catégorie seule ou navigation sans le jeton final.
      const parentContainer: unknown =
        tokens.length === 1 ? clone.categories[cat] : driftNav(clone, cat, tokens.slice(0, -1))?.value;
      if (!isPlainObject(parentContainer) && !Array.isArray(parentContainer)) {
        skipped.push({ path, reason: 'chaîne absente de la référence' });
        continue;
      }
      const value = driftCloneValue(inCurrent.value);
      if (Array.isArray(parentContainer)) {
        if (last.type !== 'id') {
          skipped.push({ path, reason: 'jeton de clé sur une liste' });
          continue;
        }
        const hit = driftNav(clone, cat, tokens);
        if (hit != null && hit.index != null && Array.isArray(hit.parent)) hit.parent[hit.index] = value;
        else parentContainer.push(value); // élément nouveau — fin de liste (diff par id : ordre insignifiant)
      } else {
        if (last.type !== 'key') {
          skipped.push({ path, reason: 'jeton d’identifiant sur un objet' });
          continue;
        }
        parentContainer[last.key] = value;
      }
      applied.push(path);
      continue;
    }

    // Écart absent de `current` (removed) → supprimer de la baseline.
    const hit = driftNav(clone, cat, tokens);
    if (hit == null) {
      skipped.push({ path, reason: 'écart introuvable dans la référence' });
      continue;
    }
    if (Array.isArray(hit.parent) && hit.index != null) hit.parent.splice(hit.index, 1);
    else if (isPlainObject(hit.parent) && hit.token.type === 'key') delete hit.parent[hit.token.key];
    else {
      skipped.push({ path, reason: 'suppression non résolvable' });
      continue;
    }
    applied.push(path);
  }
  return { baseline: clone, outcome: { applied, skipped } };
}

// --- DRF-D3 (plan 52 — spec 11 §D-3) : cohérence entre clusters

/**
 * D4 (plan 52) — catégories COMPARABLES entre clusters (« de politique »,
 * spec D-3) : `dc` / `firewall` / `backup` / `acl` / `storage`. `vm`,
 * `network` et `ha` sont EXCLUES : vmids, noms de nœuds et identifiants
 * propres à chaque cluster — les comparer n'a pas de sens (un écart « vm.101
 * absent de l'autre cluster » serait du bruit pur). Liste blanche IMPOSÉE
 * côté serveur (route compare) ET ici (défense en profondeur —
 * `driftCompareClusters` filtre toute catégorie non comparable).
 */
export const DRIFT_COMPARE_CATEGORIES: DriftCategory[] = ['dc', 'firewall', 'backup', 'acl', 'storage'];

/** Plafond du nombre de motifs d'exclusion de comparaison (borne défensive). */
export const DRIFT_MAX_COMPARE_IGNORE = 50;

/**
 * D5 (plan 52) — motifs d'exclusion PAR DÉFAUT de la comparaison
 * inter-clusters : sources de REGEX (sensibles à la casse) testées sur le
 * CHEMIN et les valeurs avant/après de chaque écart. Défaut : identifiants
 * réseau propres à l'infrastructure de chaque cluster (IPv4/CIDR, MAC) — une
 * règle firewall dont la source diffère d'un cluster à l'autre n'est pas une
 * « incohérence de politique » mais une infrastructure différente. Les noms
 * de nœuds / identifiants de datastore propres à un cluster sont inconnus a
 * priori → l'admin les ajoute via le champ `ignore` optionnel (onglet
 * Cohérence, avancé replié). Un regex invalide est IGNORÉ (best-effort —
 * jamais bloquant, comme les exclusions drift.json).
 */
export const DRIFT_COMPARE_DEFAULT_IGNORE: string[] = [
  '\\b\\d{1,3}(?:\\.\\d{1,3}){3}(?:/\\d{1,2})?\\b', // IPv4 / CIDR
  '\\b(?:[0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}\\b', // MAC
];

/**
 * D5 (plan 52) — comparaison inter-clusters (« Cohérence », onglet de la page
 * /drift, spec D-3) : écarts entre le snapshot du cluster MODÈLE et celui
 * d'un autre cluster, restreints aux catégories comparables (D4), puis
 * filtrés par les motifs d'exclusion (regex sur chemin/before/after).
 *
 * Réutilise `driftDiffSnapshots` TEL QUEL (comparaison par identifiant —
 * zéro régression sur l'existant, testée) : `model` joue le rôle de « avant »
 * (baseline), `other` celui d'« après » (snapshot courant). Les catégories
 * marquées `partial` dans `other` sont sautées par `driftDiffSnapshots`
 * (jamais de faux écart sur des données non lues).
 *
 * @param model snapshot du cluster modèle (référence de comparaison).
 * @param other snapshot de l'autre cluster.
 * @param categories catégories demandées — intersectées avec la liste
 *   blanche D4 (vm/network/ha jamais comparées, même si demandées).
 * @param ignore motifs d'exclusion (regex) — défaut
 *   {@link DRIFT_COMPARE_DEFAULT_IGNORE}.
 */
export function driftCompareClusters(
  model: DriftSnapshot,
  other: DriftSnapshot,
  categories: DriftCategory[] = DRIFT_COMPARE_CATEGORIES,
  ignore: string[] = DRIFT_COMPARE_DEFAULT_IGNORE,
): DriftDiff[] {
  // D4 — liste blanche : toute catégorie non comparable est jetée (défense en
  // profondeur ; la route serveur ne passe que DRIFT_COMPARE_CATEGORIES).
  const allowed = new Set(categories.filter((c) => DRIFT_COMPARE_CATEGORIES.includes(c)));
  const pick = (cats: Partial<Record<DriftCategory, unknown>>): Partial<Record<DriftCategory, unknown>> => {
    const out: Partial<Record<DriftCategory, unknown>> = {};
    for (const c of DRIFT_COMPARE_CATEGORIES) if (allowed.has(c) && cats[c] !== undefined) out[c] = cats[c];
    return out;
  };
  const modelSub: DriftSnapshot = { categories: pick(model.categories), collectedAt: model.collectedAt };
  // `other` conservé avec son `partial` (driftDiffSnapshots skippe ses
  // catégories non lues — aucun faux écart sur données manquantes).
  const otherSub: DriftSnapshot = { ...other, categories: pick(other.categories) };
  const diffs = driftDiffSnapshots(modelSub, otherSub);
  // D5 — filtres d'exclusion (regex sensiblement à la casse sur chemin,
  // before et after ; regex invalide → ignoré, best-effort).
  const regexes: RegExp[] = [];
  for (const raw of ignore.slice(0, DRIFT_MAX_COMPARE_IGNORE)) {
    if (typeof raw !== 'string') continue;
    const p = raw.trim();
    if (p === '') continue;
    try {
      regexes.push(new RegExp(p));
    } catch {
      /* motif invalide — ignoré (jamais bloquant) */
    }
  }
  if (regexes.length === 0) return diffs;
  return diffs.filter((d) => !regexes.some((re) => re.test(d.path) || re.test(d.before) || re.test(d.after)));
}

// --- DRF-E1 (plan 52 — spec 11 §E-1) : journal d'événements + attribution

/** Types d'événement du journal de dérive (D6). */
export type DriftEventType = 'appeared' | 'resolved' | 'accepted';

/**
 * Événement du journal de dérive (D6 — `data/config-drift/events-<endpoint>.jsonl`).
 * Émis par le tick poller (`appeared` / `resolved` — delta prev vs current,
 * clé de fusion `driftMergeDiffs` : même path + même `after` persiste) et par
 * la route d'acceptation (`accepted` — double écriture avec `DriftAcceptJournal`,
 * celui-ci INCHANGÉ pour la compat rollback).
 */
export interface DriftEvent {
  /** instant (epoch ms) — tick/collecte pour appeared/resolved, action pour accepted. */
  t: number;
  endpointId: string;
  type: DriftEventType;
  /** chemin de l'écart (notation `driftDiffSnapshots`). */
  path: string;
  category: DriftCategory;
  op?: DriftDiff['op'];
  before?: string;
  after?: string;
  /** `accepted` uniquement — auteur (username). */
  author?: string;
  /** `accepted` uniquement — commentaire libre de l'admin. */
  comment?: string;
}

/**
 * D7 (plan 52) — forme MINIMALE d'une tâche PVE pour l'attribution (structurelle
 * — compatible `PveTaskInfo` et `TaskRow` web sans couplage d'import).
 */
export interface DriftAttributionTask {
  upid: string;
  type: string;
  /** champ PVE `id` : vmid (CHAÎNE) pour les tâches guest, '' sinon. */
  id: string;
  /** unix SECONDES. */
  starttime: number;
  endtime?: number | null;
}

/** Résultat d'une attribution « Probablement » (D7) — corrélation, PAS preuve. */
export interface DriftTaskAttribution {
  /** utilisateur PVE parsé de l'upid (ex. `root@pam`). */
  user: string;
  /** type de tâche (ex. `qmconfig`). */
  type: string;
  /** fin de tâche (unix secondes — repli sur `starttime` si en cours). */
  endtimeSec: number;
}

/**
 * D7 (plan 52) — TYPES DE TÂCHES PVE PAR CATÉGORIE de dérive (table de
 * correspondance COMMENTÉE — spec E1). Seules les catégories où PVE crée une
 * tâche pour un changement de CONFIG sont listées ; pour les autres, aucune
 * tâche n'existe → pas d'attribution (null — honnête).
 *
 * - `vm` : chaque changement de config crée une tâche — et l'`id` de la tâche
 *   doit égaler le vmid du chemin (`qmconfig:101` ≠ `qmconfig:102`, imposé par
 *   `attributeDriftTask`) ;
 * - `storage` : seuls les scans créent une tâche (`pvesm set`/… est local —
 *   attribution « faible », documentée) ;
 * - `dc` : appels d'API génériques (`pvesh`) — pas de type plus précis ;
 * - `firewall` / `acl` / `backup` / `ha` / `network` : PVE ne crée PAS de tâche
 *   pour les changements de config (règles, ACL, définitions de jobs) → absent
 *   de la table = pas d'attribution.
 */
export const TASK_TYPES_BY_CATEGORY: Partial<Record<DriftCategory, string[]>> = {
  vm: ['qmcreate', 'qmdestroy', 'qmconfig', 'qmmove', 'qmresize', 'qmreset', 'qmrecover', 'qmsetfirewall', 'qmcloudinit'],
  storage: ['pvesm_scan'],
  dc: ['pvesh', 'pvesetting'],
};

/**
 * Utilisateur d'un UPID PVE — `UPID:<nœud>:<pid>:<stamp>:<type>:<id>:<user>:`
 * (le `user` est le DERNIER champ avant le `:` terminal). Malformé → ''.
 */
export function driftUpidUser(upid: string): string {
  const parts = upid.split(':');
  const last = parts[parts.length - 1];
  const user = last === '' ? parts[parts.length - 2] : last;
  return typeof user === 'string' ? user : '';
}

/** Tolérance par défaut de la fenêtre d'attribution (D7 — bornée). */
export const DRIFT_ATTRIBUTION_TOLERANCE_MS = 5 * 60_000;

/**
 * D7 (plan 52) — attribution « Probablement » d'un écart APPARU à une tâche PVE.
 * **Corrélation, pas preuve** (spec E1 — rester prudent ; l'UI affiche «
 * Probablement : … » + la mention).
 *
 * Règles : fenêtre `[firstSeenAt − tolérance, lastSeenAt + tolérance]` (défaut
 * ±5 min — bornée) ; type de tâche ∈ {@link TASK_TYPES_BY_CATEGORY} de la
 * catégorie ; pour `vm`, `id` de la tâche == vmid du chemin ; candidat retenu
 * = celui le PLUS PROCHE de `firstSeenAt` (instant d'observation de l'écart).
 * Sans candidat → `null` (honnête — jamais de faux coupable).
 */
export function attributeDriftTask(
  diff: Pick<DriftDiff, 'path' | 'category' | 'firstSeenAt' | 'lastSeenAt'>,
  tasks: DriftAttributionTask[],
  toleranceMs: number = DRIFT_ATTRIBUTION_TOLERANCE_MS,
): DriftTaskAttribution | null {
  const first = diff.firstSeenAt;
  if (first == null) return null;
  const last = diff.lastSeenAt ?? first;
  const types = TASK_TYPES_BY_CATEGORY[diff.category];
  if (types == null || types.length === 0) return null;
  const from = first - toleranceMs;
  const to = last + toleranceMs;
  // vm : la tâche doit porter le vmid du chemin (qmconfig:101 ≠ 102).
  const vmid = diff.category === 'vm' ? /^vm\.(\d+)/.exec(diff.path)?.[1] : undefined;
  let best: { task: DriftAttributionTask; timeSec: number; delta: number } | null = null;
  for (const task of tasks) {
    if (!types.includes(task.type)) continue;
    if (vmid != null && task.id !== vmid) continue;
    const timeSec = task.endtime ?? task.starttime;
    const timeMs = timeSec * 1000;
    if (timeMs < from || timeMs > to) continue;
    const delta = Math.abs(timeMs - first);
    if (best == null || delta < best.delta) best = { task, timeSec, delta };
  }
  if (best == null) return null;
  return { user: driftUpidUser(best.task.upid), type: best.task.type, endtimeSec: best.timeSec };
}

// --- DRF-E2 (plan 52 — spec 11 §E-2) : fenêtres de maintenance planifiées

/**
 * DRF-E2 (plan 52 — D10) — marquage « planifié » : les diffs dont
 * `firstSeenAt` tombe dans une fenêtre de maintenance ACTIVE (à `nowMs`)
 * sont marqués `planned = true` ; sinon la marque est RETIRÉE (fenêtre
 * expirée/supprimée → l'écart redevient visible : métrique + UI).
 *
 * Sélection STRICTE des fenêtres (déviation D10 documentée — réutilisation
 * du store existant `data/maintenance-windows.json`, pas de `drift.json
 * windows` dédié) :
 * - effet `drift === 'planned'` STRICT (défense en profondeur — les fenêtres
 *   créées par le store le déclarent toujours ; une fenêtre écrite à la main
 *   sans cet effet ne marque PAS la dérive — une fenêtre `alarms: 'muted'`
 *   seule ne marque PAS la dérive) ;
 * - périmètre ENDPOINT uniquement : `scope === 'cluster'` (les scopes
 *   `vm`/`rule`/`node`/`tag` ciblent un travail spécifique — ils ne marquent
 *   PAS la dérive de politique) ;
 * - même endpoint (`endpointId` — si le paramètre est omis, aucun filtre
 *   endpoint : l'appelant doit pré-filtrer) ;
 * - `firstSeenAt` dans `[start, end)` — début INCLUS, fin EXCLUE (sémantique
 *   `activeWindows`).
 *
 * Pure — aucune mutation (nouveaux objets si la marque change). Les diffs
 * SANS `firstSeenAt` (legacy) ne sont jamais marqués (honnête — instant
 * d'apparition inconnu).
 */
export function markPlannedDiffs(
  diffs: DriftDiff[],
  windows: MaintenanceWindow[],
  nowMs: number,
  endpointId?: string,
): DriftDiff[] {
  const candidates = windows.filter(
    (w) =>
      w.start <= nowMs &&
      nowMs < w.end &&
      w.scope === 'cluster' &&
      w.effects?.drift === 'planned' &&
      (endpointId == null || w.endpointId === endpointId),
  );
  if (candidates.length === 0) {
    // Aucune fenêtre candidate : retirer les marques existantes (fenêtre
    // expirée/supprimée — l'écart redevient compté par la métrique).
    return diffs.some((d) => d.planned === true) ? diffs.map((d) => ({ ...d, planned: false })) : diffs;
  }
  return diffs.map((d) => {
    const seen = d.firstSeenAt;
    const planned = seen != null && candidates.some((w) => seen >= w.start && seen < w.end);
    if (planned === (d.planned === true)) return d; // marque inchangée
    return { ...d, planned };
  });
}
