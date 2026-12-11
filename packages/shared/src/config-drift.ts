/**
 * Dérive de configuration (piste D1, GitHub #50) — fonctions PURES.
 *
 * Photographie périodique (6 h) de la config du parc, comparée à une BASELINE
 * gérée par l'admin (auto-première + reset admin — décision utilisateur
 * 2026-12-11). Le diff est `{path, op, before, after}` par écart.
 *
 * **Nettoyage avant comparaison** (stabilité du diff) :
 * - clés volatiles PVE (runtime / recalculées : `digest`, `state`, `pos`,
 *   `version`) retirées récursivement ;
 * - listes triées par clé stable par catégorie (sinon le réordonnancement
 *   PVE parserait en drift) ;
 * - valeurs sensibles (mots de passe, clés, tokens…) **hachées côté serveur**
 *   avant normalisation (`driftRedactSecrets`, node:crypto) — jamais de clair
 *   stocké ; le hachage est injecté par l'appelant (shared reste isomorphe).
 */

/** Catégories snapshottées (spec PegaProx — les 8, décision utilisateur). */
export type DriftCategory = 'vm' | 'storage' | 'network' | 'dc' | 'firewall' | 'ha' | 'backup' | 'acl';

/** Ordre stable des catégories (UI + filtres). */
export const DRIFT_CATEGORIES: DriftCategory[] = ['vm', 'storage', 'network', 'dc', 'firewall', 'ha', 'backup', 'acl'];

/** Un écart entre la baseline et le dernier snapshot. */
export interface DriftDiff {
  /** Notation point : `vm.101.cores`, `storage.local.content`, `dc.keyboard`… */
  path: string;
  op: 'added' | 'removed' | 'changed';
  /** Valeur avant (stringifiée — sécrets déjà hachés) — l'UI tronque. */
  before: string;
  /** Valeur après (stringifiée) — l'UI tronque. */
  after: string;
  category: DriftCategory;
  /** Attribution nœud pour les diffs de config VM (vmid → nœud). */
  node?: string;
}

/** Snapshot normalisé d'un endpoint (catégories → payloads nettoyés). */
export interface DriftSnapshot {
  categories: Partial<Record<DriftCategory, unknown>>;
  collectedAt: number;
}

/** État persisté d'un endpoint (store `data/config-drift/<endpointId>.json`). */
export interface DriftState {
  baselineAt: number | null;
  baseline: DriftSnapshot | null;
  lastSnapshotAt: number | null;
  lastSnapshot: DriftSnapshot | null;
  /** Écuts du dernier snapshot vs baseline — bornés (DRIFT_MAX_DIFFS / âge). */
  diffs: DriftDiff[];
}

/** Plafond du journal des diffs (les plus récents survivent). */
export const DRIFT_MAX_DIFFS = 500;
/** Âge maximum des diffs conservés (purge quotidienne côté store). */
export const DRIFT_MAX_AGE_MS = 30 * 24 * 3_600_000;
/** Intervalle entre deux snapshots (spéc PegaProx : toutes les 6 h). */
export const DRIFT_SNAPSHOT_INTERVAL_MS = 6 * 3_600_000;

/** Clés volatiles (PVE runtime / recalculées à chaque lecture) — retirées. */
const VOLATILE_KEYS = new Set(['digest', 'state', 'pos', 'version']);

/** Clés de tri des listes par catégorie (stabilité du diff). */
const LIST_SORT_KEYS: Partial<Record<DriftCategory, string[]>> = {
  ha: ['sid'],
  acl: ['path', 'ugid', 'roleid', 'type'],
  backup: ['id'],
  storage: ['storage'],
};

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Tri d'une liste : clés de catégorie si connues, sinon JSON complet. */
function driftSortList(category: DriftCategory, list: unknown[]): unknown[] {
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
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (VOLATILE_KEYS.has(k)) continue;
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

/** Snapshot complet normalisé (catégories déjà passées une par une par l'appelant). */
export function driftNormalizeSnapshot(raw: Partial<Record<DriftCategory, unknown>>, collectedAt: number): DriftSnapshot {
  const categories: Partial<Record<DriftCategory, unknown>> = {};
  for (const [k, v] of Object.entries(raw) as Array<[DriftCategory, unknown]>) {
    categories[k] = driftNormalize(k, v);
  }
  return { categories, collectedAt };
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
 * Diff profond baseline → courant. Listes déjà triées (normalisation) :
 * comparaison position par position (éléments égaux ignorés), queues en fin =
 * added/removed. Objets : union des clés (added/removed/recurse). Types
 * différents → changed. Les diffs `vm.*` portent l'attribution nœud si fournie.
 */
export function driftDiffSnapshots(
  baseline: DriftSnapshot,
  current: DriftSnapshot,
  vmNode?: Record<string, string>,
): DriftDiff[] {
  const out: DriftDiff[] = [];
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
      const n = Math.max(before.length, after.length);
      for (let i = 0; i < n; i++) {
        const b = i < before.length ? before[i] : undefined;
        const a = i < after.length ? after[i] : undefined;
        const p = `${path}[${i}]`;
        if (i >= before.length) out.push(mk(p, category, '', 'added', dStr(a)));
        else if (i >= after.length) out.push(mk(p, category, dStr(b), 'removed', ''));
        else if (dStr(b) !== dStr(a)) walk(p, category, b, a);
      }
      return;
    }
    if (dStr(before) !== dStr(after)) out.push(mk(path, category, dStr(before), 'changed', dStr(after)));
  };
  const mk = (path: string, category: DriftCategory, before: string, op: DriftDiff['op'], after: string): DriftDiff => {
    let node: string | undefined;
    if (category === 'vm' && vmNode) {
      const m = /^vm\.(\d+)/.exec(path);
      if (m) node = vmNode[m[1]!];
    }
    return { path, op, before, after, category, ...(node ? { node } : {}) };
  };
  for (const cat of DRIFT_CATEGORIES) {
    const b = baseline.categories[cat];
    const a = current.categories[cat];
    if (b === undefined && a === undefined) continue;
    if (b === undefined) {
      // Catégorie apparue : chaque élément top-level = added.
      if (Array.isArray(a)) a.forEach((v, i) => out.push(mk(`${cat}[${i}]`, cat, '', 'added', dStr(v))));
      else if (isPlainObject(a)) for (const k of Object.keys(a)) out.push(mk(`${cat}.${k}`, cat, '', 'added', dStr(a[k])));
      else out.push(mk(cat, cat, '', 'added', dStr(a)));
      continue;
    }
    if (a === undefined) {
      if (Array.isArray(b)) b.forEach((v, i) => out.push(mk(`${cat}[${i}]`, cat, dStr(v), 'removed', '')));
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