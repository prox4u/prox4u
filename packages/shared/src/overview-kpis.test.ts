import { describe, expect, it } from 'vitest';
import type { EndpointSnapshot, KpiSummary } from './types';
import { aggregateKpis } from './overview-kpis';

const NOW = Date.parse('2026-12-17T12:00:00Z');

function kpis(over: Partial<KpiSummary> = {}): KpiSummary {
  return {
    nodes: { online: 2, total: 2 },
    cpuTotalCores: 8,
    cpuUsedCores: 2,
    cpuPct: 25,
    cpuAllocatedCores: 4,
    ramUsedBytes: 1000,
    ramTotalBytes: 4000,
    ramPct: 25,
    ramAllocatedBytes: 2000,
    diskAllocatedBytes: 100,
    diskThinAllocatedBytes: 50,
    diskThinTotalBytes: 200,
    storageUsedBytes: 300,
    storageTotalBytes: 1000,
    storagePct: 30,
    storageDaysToFull: null,
    vmsRunning: 3,
    vmsStopped: 1,
    vmsTotal: 4,
    vmsAgentDown: 0,
    ...over,
  };
}

function ep(over: Partial<EndpointSnapshot> = {}): EndpointSnapshot {
  return {
    id: 'e1',
    name: 'E1',
    ok: true,
    snapshot: { generatedAt: NOW, kpis: kpis() } as unknown as EndpointSnapshot['snapshot'],
    ...over,
  };
}

describe('aggregateKpis (socle S6.1 / OVW-A2 — fonction pure)', () => {
  it('somme pondérée sur les snapshots présents (comportement historique)', () => {
    const r = aggregateKpis(
      [
        ep({ id: 'a', snapshot: { generatedAt: NOW, kpis: kpis({ cpuTotalCores: 8, cpuUsedCores: 2, ramTotalBytes: 4000, ramUsedBytes: 1000, storageTotalBytes: 1000, storageUsedBytes: 300, nodes: { online: 2, total: 2 }, vmsTotal: 4 }) } as EndpointSnapshot['snapshot'] }),
        ep({ id: 'b', snapshot: { generatedAt: NOW, kpis: kpis({ cpuTotalCores: 4, cpuUsedCores: 1, ramTotalBytes: 2000, ramUsedBytes: 500, storageTotalBytes: 500, storageUsedBytes: 100, nodes: { online: 1, total: 1 }, vmsTotal: 2 }) } as EndpointSnapshot['snapshot'] }),
      ],
      { nowMs: NOW },
    );
    expect(r.staleEndpoints).toEqual([]);
    expect(r.kpis.cpuTotalCores).toBe(12);
    expect(r.kpis.cpuPct).toBe(25); // 3/12
    expect(r.kpis.ramTotalBytes).toBe(6000);
    expect(r.kpis.nodes).toEqual({ online: 3, total: 3 });
    expect(r.kpis.vmsTotal).toBe(6);
  });

  it('endpoint en erreur (ok=false) : agrégé (historique) MAIS listé périmé — jamais silencieux', () => {
    const r = aggregateKpis(
      [ep({ id: 'a' }), ep({ id: 'b', ok: false, error: 'timeout', snapshot: { generatedAt: NOW - 600_000, kpis: kpis() } as EndpointSnapshot['snapshot'] })],
      { nowMs: NOW },
    );
    expect(r.kpis.cpuTotalCores).toBe(16); // le snapshot daté compte TOUJOURS (pas d'exclusion sans opt-in)
    expect(r.staleEndpoints).toEqual([{ id: 'b', name: 'E1', generatedAt: NOW - 600_000 }]);
  });

  it('endpoint en erreur SANS snapshot : périmé (generatedAt 0), hors agrégat', () => {
    const r = aggregateKpis([ep({ id: 'a' }), ep({ id: 'b', ok: false, snapshot: null })], { nowMs: NOW });
    expect(r.kpis.cpuTotalCores).toBe(8);
    expect(r.staleEndpoints).toEqual([{ id: 'b', name: 'E1', generatedAt: 0 }]);
  });

  it('maxSnapshotAgeMs : snapshot périmé listé (agrégat inchangé — exclusion = option V2)', () => {
    const old = ep({ id: 'old', snapshot: { generatedAt: NOW - 2 * 3_600_000, kpis: kpis() } as EndpointSnapshot['snapshot'] });
    const r1 = aggregateKpis([old], { nowMs: NOW }); // pas d'option → pas périmé
    expect(r1.staleEndpoints).toEqual([]);
    const r2 = aggregateKpis([old], { nowMs: NOW, maxSnapshotAgeMs: 3_600_000 });
    expect(r2.staleEndpoints).toHaveLength(1);
    expect(r2.kpis.cpuTotalCores).toBe(8); // toujours agrégé (opt-in V2 seulement)
  });

  it('storageDaysToFull = min des non-null ; liste vide → 0/na', () => {
    const r = aggregateKpis([
      ep({ id: 'a', snapshot: { generatedAt: NOW, kpis: kpis({ storageDaysToFull: 30 }) } as EndpointSnapshot['snapshot'] }),
      ep({ id: 'b', snapshot: { generatedAt: NOW, kpis: kpis({ storageDaysToFull: 12 }) } as EndpointSnapshot['snapshot'] }),
    ], { nowMs: NOW });
    expect(r.kpis.storageDaysToFull).toBe(12);
    const empty = aggregateKpis([], { nowMs: NOW });
    expect(empty.kpis.cpuTotalCores).toBe(0);
    expect(empty.kpis.cpuPct).toBe(0);
    expect(empty.kpis.storageDaysToFull).toBeNull();
    expect(empty.staleEndpoints).toEqual([]);
  });

  it('pure : les endpoints d’entrée ne sont pas mutés', () => {
    const eps = [ep({ id: 'a' }), ep({ id: 'b', ok: false })];
    const before = JSON.parse(JSON.stringify(eps));
    aggregateKpis(eps, { nowMs: NOW });
    expect(eps).toEqual(before);
  });
});