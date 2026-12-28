import { describe, expect, it } from 'vitest';
import { alarmCoverage } from './alarm-coverage';
import type { AlarmRule } from './centreon-nsca';
import type { MultiDashboardSnapshot } from './types';

const rule = (over: Partial<AlarmRule>): AlarmRule =>
  ({
    id: 'r1',
    name: 'r',
    target: { kind: 'vm', endpointId: 'e1', vmid: 101, label: 'vm' },
    metric: 'cpu_pct',
    operator: '>',
    threshold: 90,
    confirmSeconds: 0,
    severity: 'crit',
    pollerId: 'linux',
    centreonHost: 'vm-101',
    centreonService: 'S',
    messageTemplate: '',
    active: true,
    recoveryThreshold: null,
    suppressSeconds: 0,
    acknowledgedAt: null,
    acknowledgedBy: null,
    provisionStatus: 'ok',
    provisionMessage: '',
    lastSendState: null,
    lastSendMessage: '',
    lastAlarmAt: null,
    lastOkSendAt: null,
    lastOutput: '',
    currentState: 'ok',
    ...over,
  }) as AlarmRule;

const snap = (over: Partial<MultiDashboardSnapshot>): MultiDashboardSnapshot =>
  ({
    endpoints: [
      {
        id: 'e1',
        snapshot: {
          vms: [{ vmid: 101, name: 'vm1' }, { vmid: 102, name: 'vm2' }],
          nodes: [{ node: 'pve1', online: true }],
          cluster: { quorumState: null, qdevice: 'unknown' },
        },
      },
    ],
    ...over,
  }) as unknown as MultiDashboardSnapshot;

describe('alarmCoverage (6.6 ALM-G, plan 57)', () => {
  it('1 règle vm active sur 2 VMs → 50 % ; règle inactive non comptée ; node couvert', () => {
    const multi = snap({});
    const cov = alarmCoverage(
      [rule({}), rule({ id: 'r2', active: false, target: { kind: 'vm', endpointId: 'e1', vmid: 102, label: 'vm2' } }), rule({ id: 'r3', target: { kind: 'node', endpointId: 'e1', node: 'pve1', label: 'pve1' } })],
      multi,
    );
    expect(cov).toEqual({ vmsCovered: 1, vmsTotal: 2, nodesCovered: 1, nodesTotal: 1, vmPct: 50 });
  });

  it('parc vide → 0 % (pas de division par zéro) ; multi null → 0', () => {
    expect(alarmCoverage([], null)).toEqual({ vmsCovered: 0, vmsTotal: 0, nodesCovered: 0, nodesTotal: 0, vmPct: 0 });
    expect(alarmCoverage([], snap({ endpoints: [] })).vmPct).toBe(0);
  });
});