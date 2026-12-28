import { describe, expect, it } from 'vitest';
import { invHistoryKpis, inventoryDiff, type InvHistorySnapshot } from './inventory-history';

const m = (vmid: number, over: Partial<InvHistorySnapshot['machines'][number]> = {}) => ({
  vmid,
  name: `vm${vmid}`,
  node: 'n1',
  type: 'qemu' as const,
  status: 'running',
  ...over,
});
const snap = (at: number, machines: InvHistorySnapshot['machines']): InvHistorySnapshot => ({ at, machines });

describe('inventoryDiff (58d INV-F5, plan 58)', () => {
  it('ajoutées / supprimées / modifiées (champs nommés), ordre vmid croissant', () => {
    const prev = snap(1, [m(1), m(2, { status: 'stopped' }), m(3, { node: 'n2' })]);
    const cur = snap(2, [m(2, { status: 'running' }), m(3, { node: 'n2', name: 'rename' }), m(4)]);
    const d = inventoryDiff(prev, cur);
    expect(d.added.map((x) => x.vmid)).toEqual([4]);
    expect(d.removed.map((x) => x.vmid)).toEqual([1]);
    expect(d.changed.map((c) => [c.vmid, c.fields])).toEqual([
      [2, ['status']],
      [3, ['name']],
    ]);
  });

  it('identiques → diff vide ; premier snapshot → tout added ; cur null → tout removed', () => {
    const s = snap(1, [m(1), m(2)]);
    expect(inventoryDiff(s, snap(2, [m(1), m(2)]))).toEqual({ added: [], removed: [], changed: [] });
    expect(inventoryDiff(null, s).added.map((x) => x.vmid)).toEqual([1, 2]);
    expect(inventoryDiff(s, null).removed.map((x) => x.vmid)).toEqual([1, 2]);
  });

  it('champs suivis : name/node/type/status seulement', () => {
    const d = inventoryDiff(snap(1, [m(1, { node: 'a' })]), snap(2, [m(1, { node: 'b', type: 'lxc', status: 'stopped' })]));
    expect(d.changed[0].fields).toEqual(['node', 'type', 'status']);
  });
});

describe('invHistoryKpis (58d INV-F5)', () => {
  it('parc / VMs / LXC + null à zéro', () => {
    expect(invHistoryKpis(snap(1, [m(1), m(2, { type: 'lxc' }), m(3, { type: 'lxc' })]))).toEqual({ total: 3, qemu: 1, lxc: 2 });
    expect(invHistoryKpis(null)).toEqual({ total: 0, qemu: 0, lxc: 0 });
  });
});