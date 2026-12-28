import type { AlarmRule } from './centreon-nsca.js';
import type { MultiDashboardSnapshot } from './types.js';

/**
 * 6.6 ALM-G (plan 57) — couverture de l'alarmes : part des VMs/nœuds du parc
 * couverts par AU MOINS UNE règle active (cible vm → vmid+endpoint ; cible
 * node → node+endpoint). Pur — calculé à la demande (route /api/alarms/
 * engine-health), jamais stocké.
 */
export interface AlarmCoverage {
  vmsCovered: number;
  vmsTotal: number;
  nodesCovered: number;
  nodesTotal: number;
  /** pourcentage VMs (0–100, 1 décimale) — 0 si parc vide. */
  vmPct: number;
}

export function alarmCoverage(rules: AlarmRule[], multi: MultiDashboardSnapshot | null): AlarmCoverage {
  const active = rules.filter((r) => r.active);
  let vmsTotal = 0;
  let vmsCovered = 0;
  let nodesTotal = 0;
  let nodesCovered = 0;
  for (const ep of multi?.endpoints ?? []) {
    const snap = ep.snapshot;
    if (!snap) continue;
    for (const v of snap.vms) {
      vmsTotal++;
      if (active.some((r) => r.target.kind === 'vm' && r.target.endpointId === ep.id && r.target.vmid === v.vmid)) vmsCovered++;
    }
    for (const n of snap.nodes) {
      nodesTotal++;
      if (active.some((r) => r.target.kind === 'node' && r.target.endpointId === ep.id && r.target.node === n.node)) nodesCovered++;
    }
  }
  const vmPct = vmsTotal === 0 ? 0 : Math.round((vmsCovered / vmsTotal) * 1000) / 10;
  return { vmsCovered, vmsTotal, nodesCovered, nodesTotal, vmPct };
}