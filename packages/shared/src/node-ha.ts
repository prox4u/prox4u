import type { NodeHaState, NodeHealth } from './types.js';

/**
 * Extrait les états HA par nœud du statut du HA manager
 * (`GET /cluster/ha/status/manager_status`, API PVE).
 *
 * Forme PVE (vérifiée sur PVE 9.1.1 ; `node_request.maintenance` arrives avec le
 * patch fix #6144 sur PVE ≥ 9.2) :
 * `{ manager_status: { node_status: { <node>: 'online'|'offline'|'fence'|'unknown'|'maintenance' },
 *                      node_request?: { <node>: { maintenance?: 0|1 } } },
 *    lrm_status: { <node>: { state?: string, mode?: string } },
 *    quorum: {...} }`
 *
 * Un nœud est « géré » par la pile HA s'il figure dans `node_status` (vu par le CRM) —
 * même règle que la CLI `ha-manager` (« node is not part of HA » sinon).
 * Fonction pure testée : toute forme inattendue → `{}` (le poller ne casse jamais).
 */
export function extractNodeHaStates(data: unknown): Record<string, NodeHaState> {
  const out: Record<string, NodeHaState> = {};
  if (!data || typeof data !== 'object') return out;
  const root = data as Record<string, unknown>;
  const ms = (root.manager_status ?? {}) as Record<string, unknown>;
  const nodeStatus = (ms.node_status ?? {}) as Record<string, unknown>;
  const nodeRequest = (ms.node_request ?? {}) as Record<string, unknown>;
  const lrmStatus = (root.lrm_status ?? {}) as Record<string, unknown>;

  const nodes = new Set([...Object.keys(nodeStatus), ...Object.keys(lrmStatus)]);
  for (const node of nodes) {
    const crm = nodeStatus[node];
    const lrm = lrmStatus[node] as Record<string, unknown> | undefined;
    const req = nodeRequest[node] as Record<string, unknown> | undefined;
    out[node] = {
      managed: crm !== undefined,
      crmState: typeof crm === 'string' ? crm : null,
      lrmState: typeof lrm?.state === 'string' ? lrm.state : null,
      maintenanceRequested: req?.maintenance === true || req?.maintenance === 1,
    };
  }
  return out;
}

/**
 * Le nœud est-il en mode maintenance ? Trois signaux complémentaires (patch PVE
 * fix #6144) : état CRM (`maintenance`), état LRM (`maintenance`), ou demande
 * enregistrée par le CRM (`maintenanceRequested`). Fonction pure testée.
 */
export function isNodeInMaintenance(n: NodeHealth): boolean {
  const ha = n.ha;
  if (!ha) return false;
  return ha.crmState === 'maintenance' || ha.lrmState === 'maintenance' || ha.maintenanceRequested;
}