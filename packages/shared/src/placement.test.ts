import { describe, expect, it } from 'vitest';
import { freeCapacityElsewhere, nodeAllocations } from './placement.js';
import type { PveNodeStatus, PveVmResource } from './types.js';

function vm(vmid: number, node: string, cpuAlloc?: number, maxmem?: number): PveVmResource {
  return { vmid, name: `vm${vmid}`, node, cpuAlloc, maxmem } as PveVmResource;
}

function node(name: string, cpus: number, memTotal: number): PveNodeStatus {
  return { node: name, cpus, memTotal } as PveNodeStatus;
}

describe('nodeAllocations (D3 — S3.3)', () => {
  it('Σ cpuAlloc + Σ maxmem par nœud (toutes VMs confondues)', () => {
    const alloc = nodeAllocations([vm(101, 'pve1', 4, 16 * 2**30), vm(102, 'pve1', 2, 8 * 2**30), vm(103, 'pve2', 8, 32 * 2**30)]);
    expect(alloc.get('pve1')).toEqual({ cpu: 6, ramBytes: 24 * 2**30 });
    expect(alloc.get('pve2')).toEqual({ cpu: 8, ramBytes: 32 * 2**30 });
  });

  it('champs absents → 0 (cpuAlloc/maxmem optionnels)', () => {
    const alloc = nodeAllocations([vm(101, 'pve1')]);
    expect(alloc.get('pve1')).toEqual({ cpu: 0, ramBytes: 0 });
  });

  it('nœud sans VM → absent de la carte', () => {
    const alloc = nodeAllocations([vm(101, 'pve1', 4)]);
    expect(alloc.has('pve2')).toBe(false);
  });

  it('liste vide → carte vide', () => {
    expect(nodeAllocations([]).size).toBe(0);
  });
});

describe('freeCapacityElsewhere (D3 — S3.3)', () => {
  const nodes = [node('pve1', 16, 64 * 2**30), node('pve2', 16, 64 * 2**30)];

  it('capacité libre = Σ max(0, capacité − alloué) hors exclus', () => {
    const alloc = nodeAllocations([vm(101, 'pve1', 4, 16 * 2**30)]);
    const free = freeCapacityElsewhere(nodes, alloc, new Set(['pve1']));
    expect(free).toEqual({ cpu: 16, ramBytes: 64 * 2**30 }); // seul pve2 compte
  });

  it('plancher 0 : surallocation existante → pas de capacité négative', () => {
    const alloc = nodeAllocations([vm(101, 'pve1', 999, 999 * 2**30)]);
    const free = freeCapacityElsewhere(nodes, alloc, new Set(['pve2']));
    expect(free).toEqual({ cpu: 0, ramBytes: 0 }); // pve1 saturé, pas de crédit
  });

  it('nœud sans allocation → capacité pleine', () => {
    const free = freeCapacityElsewhere(nodes, nodeAllocations([]), new Set(['inconnu']));
    expect(free).toEqual({ cpu: 32, ramBytes: 128 * 2**30 });
  });

  it('tous les nœuds exclus → 0', () => {
    const free = freeCapacityElsewhere(nodes, nodeAllocations([]), new Set(['pve1', 'pve2']));
    expect(free).toEqual({ cpu: 0, ramBytes: 0 });
  });

  it('champs nœud absents (cpus/memTotal undefined) → 0', () => {
    const free = freeCapacityElsewhere([node('pveX', undefined as never, undefined as never)], nodeAllocations([]), new Set());
    expect(free).toEqual({ cpu: 0, ramBytes: 0 });
  });
});