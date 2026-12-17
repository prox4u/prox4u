import type { EndpointSnapshot, KpiSummary } from './types.js';

/**
 * Agrégation des KPIs globaux de la vue d'ensemble — socle **S6.1 / OVW-A2**
 * (`02-vue-ensemble-ameliorations.md` chantier A) : fonction **pure** extraite
 * de `hypervision_v5/pages/overview.tsx` pour être testée unitairement.
 *
 * Le bug corrigé : l'agrégat additionnait `ep.snapshot` même quand
 * `ep.ok === false` (snapshot = dernier poll RÉUSSI) — les KPIs globaux
 * mélangeaient donc des valeurs datées **sans le dire**. La fonction retourne
 * désormais `staleEndpoints` (endpoints en erreur OU snapshot plus périmé que
 * `maxSnapshotAgeMs`) pour que l'appelant affiche un bandeau explicite
 * (« N cluster(s) en erreur — données du HH:MM »). **Exclusion** des agrégats :
 * option V2 (opt-in) — changer les chiffres sans opt-in est un risque de confiance.
 */

/** Endpoint compté avec des données datées (pour le bandeau). */
export interface StaleEndpointRef {
  id: string;
  name: string;
  /** instant du dernier poll réussi (ms) — 0 si aucun snapshot. */
  generatedAt: number;
}

export interface AggregateKpisResult {
  /** agrégat pondéré par capacité (comportement historique, inchangé). */
  kpis: KpiSummary;
  /** endpoints en erreur (`ok === false`) ou au snapshot périmé — JAMAIS silencieux. */
  staleEndpoints: StaleEndpointRef[];
}

export interface AggregateKpisOptions {
  /** instant de référence (ms) — défaut `Date.now()` (injectable en test). */
  nowMs?: number;
  /**
   * Un snapshot plus ancien que `nowMs - maxSnapshotAgeMs` compte comme périmé.
   * Défaut : `Number.POSITIVE_INFINITY` (seuls `ok === false` sont périmés —
   * comportement historique conservé ; l'exclusion par âge est une option V2).
   */
  maxSnapshotAgeMs?: number;
}

/** Agrège les KPIs de tous les endpoints (pondération par capacité) + périmètres. */
export function aggregateKpis(eps: EndpointSnapshot[], opts?: AggregateKpisOptions): AggregateKpisResult {
  const nowMs = opts?.nowMs ?? Date.now();
  const maxAge = opts?.maxSnapshotAgeMs ?? Number.POSITIVE_INFINITY;
  const withSnap = eps.filter((e) => e.snapshot != null);
  const staleEndpoints: StaleEndpointRef[] = [];
  for (const ep of eps) {
    const gen = ep.snapshot?.generatedAt ?? 0;
    const failed = !ep.ok;
    const aged = ep.snapshot != null && maxAge !== Number.POSITIVE_INFINITY && nowMs - gen > maxAge;
    if (failed || aged) staleEndpoints.push({ id: ep.id, name: ep.name, generatedAt: gen });
  }
  const snaps = withSnap.map((e) => e.snapshot!.kpis);
  const sum = (f: (k: KpiSummary) => number) => snaps.reduce((s, k) => s + f(k), 0);
  const cpuTotal = sum((k) => k.cpuTotalCores);
  const ramTotal = sum((k) => k.ramTotalBytes);
  const diskTotal = sum((k) => k.storageTotalBytes);
  const days = snaps.map((k) => k.storageDaysToFull).filter((d): d is number => d !== null);
  const kpis: KpiSummary = {
    nodes: { online: sum((k) => k.nodes.online), total: sum((k) => k.nodes.total) },
    cpuTotalCores: cpuTotal,
    cpuUsedCores: sum((k) => k.cpuUsedCores),
    cpuPct: cpuTotal ? Math.round((sum((k) => k.cpuUsedCores) / cpuTotal) * 1000) / 10 : 0,
    cpuAllocatedCores: sum((k) => k.cpuAllocatedCores),
    ramUsedBytes: sum((k) => k.ramUsedBytes),
    ramTotalBytes: ramTotal,
    ramPct: ramTotal ? Math.round((sum((k) => k.ramUsedBytes) / ramTotal) * 1000) / 10 : 0,
    ramAllocatedBytes: sum((k) => k.ramAllocatedBytes),
    diskAllocatedBytes: sum((k) => k.diskAllocatedBytes),
    diskThinAllocatedBytes: sum((k) => k.diskThinAllocatedBytes),
    diskThinTotalBytes: sum((k) => k.diskThinTotalBytes),
    storageUsedBytes: sum((k) => k.storageUsedBytes),
    storageTotalBytes: diskTotal,
    storagePct: diskTotal ? Math.round((sum((k) => k.storageUsedBytes) / diskTotal) * 1000) / 10 : 0,
    storageDaysToFull: days.length ? Math.min(...days) : null,
    vmsRunning: sum((k) => k.vmsRunning),
    vmsStopped: sum((k) => k.vmsStopped),
    vmsTotal: sum((k) => k.vmsTotal),
    vmsAgentDown: sum((k) => k.vmsAgentDown ?? 0),
  };
  return { kpis, staleEndpoints };
}