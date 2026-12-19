import { computeOvercommit, DEFAULT_OVERCOMMIT_CONFIG } from './overcommit.js';
import type { OvercommitMetric } from './overcommit.js';
import type { EndpointSnapshot, OvercommitConfig, Severity, SeverityOrNa } from './types.js';

/**
 * Table des endpoints (plan 26 — OVW-C C5) : modèle PUR du tableau « endpoints »
 * de la Vue d'ensemble — une ligne par endpoint (champs null-safe : endpoint
 * sans snapshot → « — » partout), tri par colonne avec NULL TOUJOURS EN DERNIER
 * (sans inversion — même règle que `node-matrix.ts`), et LIGNE D'AGRÉGAT en pied
 * (sommes / moyennes / pire risque) calculée sur TOUTES les lignes, indépendamment
 * du tri.
 *
 * Le tri « risque » consomme la sévérité globale du store overcommit-risk
 * (async par endpoint, fournie par l'appelant via `opts.riskSev`) ; `na`/absent
 * → null → dernier. La colonne « couverture backup » n'existe PAS (D1 plan 26 :
 * aucun champ backup par endpoint dans le snapshot WS — chantier serveur distinct).
 */

export type EndpointTableSortKey =
  | 'endpoint'
  | 'state'
  | 'nodes'
  | 'vms'
  | 'cpu'
  | 'ram'
  | 'disk'
  | 'ocCpu'
  | 'ocRam'
  | 'ocDisk'
  | 'risk'
  | 'health'
  | 'audit';

/** État d'une ligne : panne endpoint, données manquantes, ou label de santé PVE. */
export type EndpointTableState = 'error' | 'nodata' | 'nominal' | 'degraded' | 'critical';

/** Rang de tri de l'état : sains d'abord (asc), problèmes d'abord (desc). */
const STATE_RANK: Record<EndpointTableState, number> = {
  nominal: 0,
  degraded: 1,
  critical: 2,
  nodata: 3,
  error: 4,
};

const SEV_RANK: Record<Severity, number> = { ok: 0, warn: 1, crit: 2 };

export interface EndpointTableRow {
  endpointId: string;
  endpointName: string;
  state: EndpointTableState;
  healthScore: number | null;
  /** null si pas de snapshot (pas de 0/0 trompeur). */
  nodesOnline: number | null;
  nodesTotal: number | null;
  vmsRunning: number | null;
  vmsTotal: number | null;
  cpuPct: number | null;
  ramPct: number | null;
  diskPct: number | null;
  /** Ratios de surallocation (null = pas de snapshot) — métrique complète pour l'UI. */
  ocCpu: OvercommitMetric | null;
  ocRam: OvercommitMetric | null;
  ocDisk: OvercommitMetric | null;
  /** Sévérité globale overcommit-risk (null = non fournie / na). */
  riskSev: SeverityOrNa | null;
  auditScore: number | null;
}

export interface EndpointTableAgg {
  clusterCount: number;
  /** Sommes (lignes avec snapshot uniquement). */
  nodesOnline: number;
  nodesTotal: number;
  vmsRunning: number;
  vmsTotal: number;
  /** Moyennes (null si aucune valeur dans le périmètre). */
  avgCpuPct: number | null;
  avgRamPct: number | null;
  avgDiskPct: number | null;
  avgOcCpu: number | null;
  avgOcRam: number | null;
  avgOcDisk: number | null;
  /** Pire risque non-na du périmètre (null si aucun). */
  worstRisk: Severity | null;
  avgHealth: number | null;
  avgAudit: number | null;
}

export interface EndpointTableModel {
  rows: EndpointTableRow[];
  agg: EndpointTableAgg;
}

export interface EndpointTableOpts {
  /** Tri des lignes (null/absent = ordre d'entrée préservé). */
  sort?: { key: EndpointTableSortKey; dir: 'asc' | 'desc' } | null;
  /** Sévérité globale overcommit-risk par identifiant d'endpoint (store async web). */
  riskSev?: Record<string, SeverityOrNa | undefined>;
  /** Config surallocation (défaut : valeurs par défaut intégrées). */
  config?: OvercommitConfig;
}

function average(vals: number[]): number | null {
  if (vals.length === 0) return null;
  return vals.reduce((s, v) => s + v, 0) / vals.length;
}

function worstSeverity(sevs: SeverityOrNa[]): Severity | null {
  let worst: Severity | null = null;
  for (const s of sevs) {
    if (s === 'ok' || s === 'warn' || s === 'crit') {
      if (worst === null || SEV_RANK[s] > SEV_RANK[worst]) worst = s;
    }
  }
  return worst;
}

/** Valeur de tri d'une ligne (null = toujours en dernier, quelle que soit la direction). */
function sortValue(row: EndpointTableRow, key: EndpointTableSortKey): number | string | null {
  switch (key) {
    case 'endpoint':
      return row.endpointName;
    case 'state':
      return STATE_RANK[row.state];
    case 'nodes':
      return row.nodesOnline;
    case 'vms':
      return row.vmsTotal;
    case 'cpu':
      return row.cpuPct;
    case 'ram':
      return row.ramPct;
    case 'disk':
      return row.diskPct;
    case 'ocCpu':
      return row.ocCpu?.ratio ?? null;
    case 'ocRam':
      return row.ocRam?.ratio ?? null;
    case 'ocDisk':
      return row.ocDisk?.ratio ?? null;
    case 'risk':
      return row.riskSev === 'ok' || row.riskSev === 'warn' || row.riskSev === 'crit'
        ? SEV_RANK[row.riskSev]
        : null;
    case 'health':
      return row.healthScore;
    case 'audit':
      return row.auditScore;
  }
}

function compareRows(
  sort: { key: EndpointTableSortKey; dir: 'asc' | 'desc' },
  a: EndpointTableRow,
  b: EndpointTableRow,
): number {
  const va = sortValue(a, sort.key);
  const vb = sortValue(b, sort.key);
  // null toujours en dernier, sans inversion (jamais de faux 0 / faux ok en tête).
  if (va == null && vb == null) return a.endpointName.localeCompare(b.endpointName);
  if (va == null) return 1;
  if (vb == null) return -1;
  let cmp = typeof va === 'string' || typeof vb === 'string'
    ? String(va).localeCompare(String(vb))
    : (va as number) - (vb as number);
  if (cmp !== 0) return sort.dir === 'desc' ? -cmp : cmp;
  // Départage déterministe : nom d'endpoint.
  return a.endpointName.localeCompare(b.endpointName);
}

/** Construit le modèle de la table des endpoints pour les endpoints donnés. */
export function buildEndpointTableModel(eps: EndpointSnapshot[], opts: EndpointTableOpts = {}): EndpointTableModel {
  const config = opts.config ?? DEFAULT_OVERCOMMIT_CONFIG;
  const rows: EndpointTableRow[] = eps.map((ep) => {
    const snap = ep.snapshot;
    const k = snap?.kpis ?? null;
    const report = k ? computeOvercommit(k, config) : null;
    const state: EndpointTableState = !ep.ok
      ? 'error'
      : !snap
        ? 'nodata'
        : snap.health.label;
    return {
      endpointId: ep.id,
      endpointName: ep.name,
      state,
      healthScore: snap ? snap.health.score : null,
      nodesOnline: snap ? snap.cluster.nodesOnline : null,
      nodesTotal: snap ? snap.cluster.nodesTotal : null,
      vmsRunning: k ? k.vmsRunning : null,
      vmsTotal: k ? k.vmsTotal : null,
      cpuPct: k ? k.cpuPct : null,
      ramPct: k ? k.ramPct : null,
      diskPct: k ? k.storagePct : null,
      ocCpu: report ? report.cpu : null,
      ocRam: report ? report.ram : null,
      ocDisk: report ? report.disk : null,
      riskSev: opts.riskSev?.[ep.id] ?? null,
      auditScore: snap?.audit?.score ?? null,
    };
  });

  const sorted = opts.sort ? [...rows].sort((a, b) => compareRows(opts.sort!, a, b)) : rows;

  const withSnap = rows.filter((r) => r.nodesTotal !== null);
  const agg: EndpointTableAgg = {
    clusterCount: rows.length,
    nodesOnline: withSnap.reduce((s, r) => s + (r.nodesOnline ?? 0), 0),
    nodesTotal: withSnap.reduce((s, r) => s + (r.nodesTotal ?? 0), 0),
    vmsRunning: rows.reduce((s, r) => s + (r.vmsRunning ?? 0), 0),
    vmsTotal: rows.reduce((s, r) => s + (r.vmsTotal ?? 0), 0),
    avgCpuPct: average(rows.filter((r) => r.cpuPct !== null).map((r) => r.cpuPct as number)),
    avgRamPct: average(rows.filter((r) => r.ramPct !== null).map((r) => r.ramPct as number)),
    avgDiskPct: average(rows.filter((r) => r.diskPct !== null).map((r) => r.diskPct as number)),
    avgOcCpu: average(rows.filter((r) => r.ocCpu?.ratio != null).map((r) => r.ocCpu!.ratio as number)),
    avgOcRam: average(rows.filter((r) => r.ocRam?.ratio != null).map((r) => r.ocRam!.ratio as number)),
    avgOcDisk: average(rows.filter((r) => r.ocDisk?.ratio != null).map((r) => r.ocDisk!.ratio as number)),
    worstRisk: worstSeverity(rows.map((r) => r.riskSev ?? 'na')),
    avgHealth: average(rows.filter((r) => r.healthScore !== null).map((r) => r.healthScore as number)),
    avgAudit: average(rows.filter((r) => r.auditScore !== null).map((r) => r.auditScore as number)),
  };

  return { rows: sorted, agg };
}