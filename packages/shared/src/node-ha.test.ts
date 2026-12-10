import { describe, expect, it } from 'vitest';
import { extractNodeHaStates, isNodeInMaintenance } from './node-ha.js';
import type { NodeHealth } from './types.js';

/** Forme réelle observée sur PVE 9.1.1 (GET /cluster/ha/status/manager_status). */
const LAB_MANAGER_STATUS = {
  manager_status: {
    timestamp: 1796904039,
    master_node: 'proxmox',
    service_status: { 'vm:105': { running: 1, state: 'started', uid: 'rZI', node: 'proxmox' } },
    node_status: { proxmox: 'online' },
  },
  lrm_status: {
    proxmox: {
      results: { HW3: { exit_code: 0, state: 'started', sid: 'vm:104' } },
      timestamp: 1796904040,
      mode: 'active',
      state: 'active',
    },
  },
  quorum: { node: 'proxmox', quorate: '1' },
};

function node(partial: Partial<NodeHealth>): NodeHealth {
  return { node: 'pve1', online: true, siteId: null, cpuPct: 1, ramPct: 1, diskPct: 1, uptimeSec: 1, severity: 'ok', cpus: 4, memUsedBytes: 1, memTotalBytes: 2, rootfsUsedBytes: 1, rootfsTotalBytes: 2, loadavg: null, cpuAllocCores: 0, ramAllocBytes: 0, ...partial };
}

describe('extractNodeHaStates', () => {
  it('extrait les états CRM + LRM de la forme réelle PVE 9.1.1', () => {
    const states = extractNodeHaStates(LAB_MANAGER_STATUS);
    expect(states).toEqual({
      proxmox: { managed: true, crmState: 'online', lrmState: 'active', maintenanceRequested: false },
    });
  });

  it('détecte un nœud en maintenance vu par le CRM', () => {
    const states = extractNodeHaStates({
      manager_status: { node_status: { pve1: 'maintenance', pve2: 'online' } },
      lrm_status: { pve1: { state: 'maintenance' }, pve2: { state: 'active' } },
    });
    expect(states.pve1).toMatchObject({ managed: true, crmState: 'maintenance', lrmState: 'maintenance' });
    expect(states.pve2.crmState).toBe('online');
  });

  it('relève la demande de maintenance enregistrée par le CRM (PVE ≥ 9.2, fix #6144)', () => {
    const states = extractNodeHaStates({
      manager_status: { node_status: { pve1: 'online' }, node_request: { pve1: { maintenance: 1 } } },
    });
    expect(states.pve1.maintenanceRequested).toBe(true);
  });

  it('un nœud uniquement dans lrm_status reste marqué non géré côté CRM', () => {
    const states = extractNodeHaStates({ lrm_status: { pve1: { state: 'active' } } });
    expect(states.pve1).toEqual({ managed: false, crmState: null, lrmState: 'active', maintenanceRequested: false });
  });

  it('toute forme inattendue → {} (le poller ne casse jamais)', () => {
    expect(extractNodeHaStates(undefined)).toEqual({});
    expect(extractNodeHaStates(null)).toEqual({});
    expect(extractNodeHaStates('nope')).toEqual({});
    expect(extractNodeHaStates({ manager_status: 'nope', lrm_status: 42 })).toEqual({});
  });
});

describe('isNodeInMaintenance', () => {
  it('false sans état HA (nœud hors HA ou API indisponible)', () => {
    expect(isNodeInMaintenance(node({}))).toBe(false);
    expect(isNodeInMaintenance(node({ ha: null }))).toBe(false);
  });

  it('true sur l’état CRM « maintenance »', () => {
    expect(isNodeInMaintenance(node({ ha: { managed: true, crmState: 'maintenance', lrmState: 'active', maintenanceRequested: false } }))).toBe(true);
  });

  it('true sur l’état LRM « maintenance » (CRM pas encore répercuté)', () => {
    expect(isNodeInMaintenance(node({ ha: { managed: true, crmState: 'online', lrmState: 'maintenance', maintenanceRequested: false } }))).toBe(true);
  });

  it('true sur une demande enregistrée par le CRM (fix #6144)', () => {
    expect(isNodeInMaintenance(node({ ha: { managed: true, crmState: 'online', lrmState: 'active', maintenanceRequested: true } }))).toBe(true);
  });

  it('false en état HA normal', () => {
    expect(isNodeInMaintenance(node({ ha: { managed: true, crmState: 'online', lrmState: 'active', maintenanceRequested: false } }))).toBe(false);
  });
});