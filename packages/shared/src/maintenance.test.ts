import { describe, expect, it } from 'vitest';
import {
  activeWindows,
  driftStateFor,
  isAlarmMuted,
  parseMaintenanceWindow,
  windowCoversTarget,
  type MaintenanceWindow,
} from './maintenance';

const T0 = Date.parse('2026-12-17T12:00:00Z');

function win(over: Partial<MaintenanceWindow> = {}): MaintenanceWindow {
  return {
    id: 'w1',
    scope: 'cluster',
    endpointId: 'ep1',
    start: T0,
    end: T0 + 3_600_000,
    motif: 'Remplacement disque',
    author: 'admin',
    effects: { alarms: 'muted', drift: 'planned', statusPage: 'banner' },
    ...over,
  };
}

describe('maintenance (socle S7.1 — fenêtres de maintenance)', () => {
  it('parseMaintenanceWindow : fenêtre cluster valide', () => {
    const w = parseMaintenanceWindow({
      id: 'w1', scope: 'cluster', endpointId: 'ep1',
      start: T0, end: T0 + 1000, motif: 'TRAVAIL', author: 'jdupont',
    });
    expect(w).toEqual({
      id: 'w1', scope: 'cluster', endpointId: 'ep1', start: T0, end: T0 + 1000,
      motif: 'TRAVAIL', author: 'jdupont',
      effects: { alarms: 'muted', drift: 'planned', statusPage: 'banner' },
    });
  });

  it('parseMaintenanceWindow : cohérence scope/champs exigée', () => {
    const base = { id: 'w', endpointId: 'ep1', start: T0, end: T0 + 1, motif: 'm', author: 'a' };
    expect(parseMaintenanceWindow({ ...base, scope: 'node' })).toBeNull(); // node sans champ node
    expect(parseMaintenanceWindow({ ...base, scope: 'node', node: 'pve1' })?.node).toBe('pve1');
    expect(parseMaintenanceWindow({ ...base, scope: 'vm', vmid: 0 })).toBeNull(); // vmid ≤ 0
    expect(parseMaintenanceWindow({ ...base, scope: 'vm', vmid: 1.5 })).toBeNull(); // non entier
    expect(parseMaintenanceWindow({ ...base, scope: 'vm', vmid: 101 })?.vmid).toBe(101);
    expect(parseMaintenanceWindow({ ...base, scope: 'tag' })).toBeNull();
    expect(parseMaintenanceWindow({ ...base, scope: 'tag', tag: 'prod' })?.tag).toBe('prod');
    expect(parseMaintenanceWindow({ ...base, scope: 'rule' })).toBeNull();
    expect(parseMaintenanceWindow({ ...base, scope: 'inconnu' })).toBeNull();
  });

  it('parseMaintenanceWindow : malformés → null (jamais de throw)', () => {
    expect(parseMaintenanceWindow(null)).toBeNull();
    expect(parseMaintenanceWindow('x')).toBeNull();
    expect(parseMaintenanceWindow([])).toBeNull();
    const base = { id: 'w', scope: 'cluster', endpointId: 'ep1', motif: 'm', author: 'a' };
    expect(parseMaintenanceWindow({ ...base, start: 'x', end: T0 + 1 })).toBeNull();
    expect(parseMaintenanceWindow({ ...base, start: T0, end: T0 })).toBeNull(); // end <= start
    expect(parseMaintenanceWindow({ ...base, start: T0, end: T0 - 1 })).toBeNull();
    expect(parseMaintenanceWindow({ ...base, start: T0, end: T0 + 1, motif: '  ' })).toBeNull();
    expect(parseMaintenanceWindow({ ...base, start: T0, end: T0 + 1, id: '' })).toBeNull();
  });

  it('activeWindows : début INCLUS, fin EXCLUE', () => {
    const w = win({ start: T0, end: T0 + 1000 });
    expect(activeWindows([w], T0)).toHaveLength(1);
    expect(activeWindows([w], T0 + 999)).toHaveLength(1);
    expect(activeWindows([w], T0 + 1000)).toHaveLength(0);
    expect(activeWindows([w], T0 - 1)).toHaveLength(0);
  });

  it('windowCoversTarget : chaque scope', () => {
    const vm = { kind: 'vm' as const, endpointId: 'ep1', vmid: 101, tags: ['prod'] };
    const node = { kind: 'node' as const, endpointId: 'ep1', node: 'pve1' };
    const cluster = { kind: 'cluster' as const, endpointId: 'ep1' };
    expect(windowCoversTarget(win({ scope: 'cluster' }), vm, T0)).toBe(true);
    expect(windowCoversTarget(win({ scope: 'cluster' }), node, T0)).toBe(true);
    expect(windowCoversTarget(win({ scope: 'cluster' }), cluster, T0)).toBe(true);
    expect(windowCoversTarget(win({ scope: 'node', node: 'pve1' }), node, T0)).toBe(true);
    expect(windowCoversTarget(win({ scope: 'node', node: 'pve2' }), node, T0)).toBe(false);
    expect(windowCoversTarget(win({ scope: 'node', node: 'pve1' }), vm, T0)).toBe(false); // scope node ne couvre pas une VM
    expect(windowCoversTarget(win({ scope: 'vm', vmid: 101 }), vm, T0)).toBe(true);
    expect(windowCoversTarget(win({ scope: 'vm', vmid: 102 }), vm, T0)).toBe(false);
    expect(windowCoversTarget(win({ scope: 'tag', tag: 'prod' }), vm, T0)).toBe(true);
    expect(windowCoversTarget(win({ scope: 'tag', tag: 'dev' }), vm, T0)).toBe(false);
    expect(windowCoversTarget(win({ scope: 'tag', tag: 'prod' }), node, T0)).toBe(false);
    // endpoint différent → jamais
    expect(windowCoversTarget(win({ endpointId: 'ep2' }), cluster, T0)).toBe(false);
    // hors fenêtre
    expect(windowCoversTarget(win({ start: T0 + 1 }), cluster, T0)).toBe(false);
  });

  it('scope=rule : couvre la règle ciblée (consommation ALM-C future)', () => {
    const ruleTarget = { kind: 'vm' as const, endpointId: 'ep1', vmid: 101, ruleId: 'r1' };
    expect(windowCoversTarget(win({ scope: 'rule', ruleId: 'r1' }), ruleTarget, T0)).toBe(true);
    expect(windowCoversTarget(win({ scope: 'rule', ruleId: 'r2' }), ruleTarget, T0)).toBe(false);
    expect(windowCoversTarget(win({ scope: 'rule', ruleId: 'r1' }), { ...ruleTarget, ruleId: undefined }, T0)).toBe(false);
  });

  it('isAlarmMuted / driftStateFor : bornes + périmètres', () => {
    const windows = [win({ scope: 'vm', vmid: 101 }), win({ scope: 'node', node: 'pve1' })];
    expect(isAlarmMuted(windows, { kind: 'vm', endpointId: 'ep1', vmid: 101 }, T0)).toBe(true);
    expect(isAlarmMuted(windows, { kind: 'vm', endpointId: 'ep1', vmid: 102 }, T0)).toBe(false);
    expect(isAlarmMuted(windows, { kind: 'vm', endpointId: 'ep1', vmid: 101 }, T0 + 3_600_000)).toBe(false);
    expect(driftStateFor(windows, { endpointId: 'ep1', node: 'pve1' }, T0)).toBe('planned');
    expect(driftStateFor(windows, { endpointId: 'ep1', vmid: 101 }, T0)).toBe('planned');
    expect(driftStateFor(windows, { endpointId: 'ep1', vmid: 102 }, T0)).toBe('normal');
    expect(driftStateFor([], { endpointId: 'ep1' }, T0)).toBe('normal');
  });
});