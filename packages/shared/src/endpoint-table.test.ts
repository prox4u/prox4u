import { describe, expect, it } from 'vitest';
import { buildEndpointTableModel, type EndpointTableModel } from './endpoint-table.js';
import type { EndpointSnapshot } from './types.js';

/** Snapshot minimal (champs lus par la table uniquement). */
function snap(over: Record<string, unknown> = {}) {
  return {
    health: { score: 80, label: 'nominal', penalties: [] },
    audit: { score: 90 },
    cluster: { nodesOnline: 2, nodesTotal: 3 },
    kpis: { cpuPct: 20, ramPct: 40, storagePct: 60, vmsRunning: 5, vmsTotal: 8 },
    ...over,
  };
}

function ep(id: string, name: string, ok = true, snapshot: unknown = snap()): EndpointSnapshot {
  return { id, name, ok, snapshot } as unknown as EndpointSnapshot;
}

describe('buildEndpointTableModel', () => {
  it('lignes : champs avec snapshot + état dérivé', () => {
    const m = buildEndpointTableModel([ep('ep', 'C')]);
    const r = m.rows[0];
    expect(r.state).toBe('nominal');
    expect(r.healthScore).toBe(80);
    expect(r.nodesOnline).toBe(2);
    expect(r.nodesTotal).toBe(3);
    expect(r.vmsRunning).toBe(5);
    expect(r.vmsTotal).toBe(8);
    expect(r.cpuPct).toBe(20);
    expect(r.auditScore).toBe(90);
    expect(r.ocCpu).not.toBeNull();
  });

  it('endpoint en panne → error ; sans snapshot → nodata + null partout', () => {
    const m = buildEndpointTableModel([
      ep('e1', 'Down', false, null),
      ep('e2', 'NoSnap', true, null),
    ]);
    expect(m.rows[0].state).toBe('error');
    expect(m.rows[1].state).toBe('nodata');
    expect(m.rows[1].healthScore).toBeNull();
    expect(m.rows[1].nodesTotal).toBeNull();
    expect(m.rows[1].ocCpu).toBeNull();
    expect(m.rows[1].cpuPct).toBeNull();
  });

  it('tri state : desc = problèmes d’abord (error en tête), asc = sains d’abord', () => {
    const eps = [
      ep('e1', 'B', true, snap({ health: { score: 50, label: 'critical', penalties: [] } })),
      ep('e2', 'A'),
      ep('e3', 'C', false, null),
    ];
    const desc = buildEndpointTableModel(eps, { sort: { key: 'state', dir: 'desc' } });
    expect(desc.rows.map((r) => r.state)).toEqual(['error', 'critical', 'nominal']);
    const asc = buildEndpointTableModel(eps, { sort: { key: 'state', dir: 'asc' } });
    expect(asc.rows.map((r) => r.state)).toEqual(['nominal', 'critical', 'error']);
  });

  it('tri numérique desc + null TOUJOURS en dernier sans inversion', () => {
    const eps = [
      ep('e1', 'Hi', true, snap({ kpis: { cpuPct: 90, ramPct: 10, storagePct: 10, vmsRunning: 1, vmsTotal: 1 } })),
      ep('e2', 'Lo', true, snap({ kpis: { cpuPct: 10, ramPct: 10, storagePct: 10, vmsRunning: 1, vmsTotal: 1 } })),
      ep('e3', 'None', true, null),
    ];
    const desc = buildEndpointTableModel(eps, { sort: { key: 'cpu', dir: 'desc' } });
    expect(desc.rows.map((r) => r.endpointName)).toEqual(['Hi', 'Lo', 'None']);
    const asc = buildEndpointTableModel(eps, { sort: { key: 'cpu', dir: 'asc' } });
    expect(asc.rows.map((r) => r.endpointName)).toEqual(['Lo', 'Hi', 'None']); // null toujours en dernier
  });

  it('tri endpoint asc + départage déterministe par nom', () => {
    const m = buildEndpointTableModel(
      [ep('e2', 'Zeta'), ep('e1', 'Alpha'), ep('e3', 'Mid')],
      { sort: { key: 'endpoint', dir: 'asc' } },
    );
    expect(m.rows.map((r) => r.endpointName)).toEqual(['Alpha', 'Mid', 'Zeta']);
  });

  it('tri risk : na/absent en dernier, crit en tête en desc', () => {
    const eps = [ep('e1', 'A'), ep('e2', 'B'), ep('e3', 'C'), ep('e4', 'D')];
    const m = buildEndpointTableModel(eps, {
      sort: { key: 'risk', dir: 'desc' },
      riskSev: { e1: 'crit', e2: 'na', e3: undefined, e4: 'warn' },
    });
    expect(m.rows.map((r) => r.endpointName)).toEqual(['A', 'D', 'B', 'C']); // crit, warn, puis na/absent départagés par nom
  });

  it('agrégats : sommes, moyennes (null si vide), pire risque, moyennes scores — indépendants du tri', () => {
    const eps = [
      ep('e1', 'A', true, snap({ health: { score: 60, label: 'degraded', penalties: [] }, audit: { score: 70 } })),
      ep('e2', 'B', true, snap({ health: { score: 100, label: 'nominal', penalties: [] }, audit: { score: 50 } })),
      ep('e3', 'C', false, null),
    ];
    const unsorted = buildEndpointTableModel(eps, { riskSev: { e1: 'warn', e2: 'crit' } });
    const sorted = buildEndpointTableModel(eps, { sort: { key: 'endpoint', dir: 'asc' }, riskSev: { e1: 'warn', e2: 'crit' } });
    for (const m of [unsorted, sorted]) {
      expect(m.agg.clusterCount).toBe(3);
      expect(m.agg.nodesOnline).toBe(4); // 2+2 (sans snapshot exclu)
      expect(m.agg.nodesTotal).toBe(6);
      expect(m.agg.vmsRunning).toBe(10);
      expect(m.agg.vmsTotal).toBe(16);
      expect(m.agg.avgCpuPct).toBe(20);
      expect(m.agg.avgHealth).toBe(80); // (60+100)/2
      expect(m.agg.avgAudit).toBe(60); // (70+50)/2
      expect(m.agg.worstRisk).toBe('crit');
    }
  });

  it('moyennes null si aucune valeur dans le périmètre', () => {
    const m = buildEndpointTableModel([ep('e', 'Solo', false, null)]);
    expect(m.agg.avgCpuPct).toBeNull();
    expect(m.agg.avgHealth).toBeNull();
    expect(m.agg.worstRisk).toBeNull();
    expect(m.agg.nodesTotal).toBe(0);
  });

  it('sans opts : ordre d’entrée préservé (add-only)', () => {
    const m: EndpointTableModel = buildEndpointTableModel([ep('e2', 'Z'), ep('e1', 'A')]);
    expect(m.rows.map((r) => r.endpointName)).toEqual(['Z', 'A']);
  });

  it('ne mute pas les entrées', () => {
    const eps = [ep('e1', 'B'), ep('e2', 'A')];
    buildEndpointTableModel(eps, { sort: { key: 'endpoint', dir: 'asc' } });
    expect(eps.map((e) => e.name)).toEqual(['B', 'A']);
  });
});