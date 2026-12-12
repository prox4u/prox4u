import { describe, expect, it } from 'vitest';
import { buildPrometheusPayload, escapePromLabelValue } from './prometheus.js';
import { DEFAULT_OVERCOMMIT_CONFIG } from './overcommit.js';
import type { MultiDashboardSnapshot } from './types.js';

const GB = 1024 ** 3;

function kpis(over: Partial<Record<string, number>> = {}): MultiDashboardSnapshot['endpoints'][number]['snapshot'] extends null ? never : object {
  return {
    nodes: { online: 1, total: 1 },
    cpuTotalCores: 8,
    cpuUsedCores: 2,
    cpuPct: 25,
    cpuAllocatedCores: 4,
    ramUsedBytes: 8 * GB,
    ramTotalBytes: 32 * GB,
    ramPct: 25,
    ramAllocatedBytes: 16 * GB,
    diskAllocatedBytes: 100 * GB,
    diskThinTotalBytes: 0,
    diskThinAllocatedBytes: 0,
    ...over,
  } as never;
}

function ep(id: string, over: Record<string, unknown> = {}): MultiDashboardSnapshot['endpoints'][number] {
  return {
    id,
    name: id,
    ok: true,
    snapshot: {
      health: { score: 88, label: 'nominal', penalties: [] },
      audit: { score: 71 },
      cluster: { quorumState: 'ok' },
      nodes: [
        { node: 'n2', online: true, cpuPct: 10, ramPct: 20, diskPct: 30 },
        { node: 'n1', online: false, cpuPct: 40, ramPct: 50, diskPct: 60 },
      ],
      vms: [
        { vmid: 102, name: 'vm-b', status: 'running' },
        { vmid: 101, name: 'vm-a', status: 'stopped' },
      ],
      kpis: kpis(),
      ...over,
    },
  } as never;
}

function multi(eps: unknown[], over: Record<string, unknown> = {}): MultiDashboardSnapshot {
  return { endpoints: eps, globalPra: null, influx: null, ...over } as never;
}

describe('escapePromLabelValue (H1, GitHub #69)', () => {
  it('échappe backslash, guillemets et newlines', () => {
    expect(escapePromLabelValue('a\\b')).toBe('a\\\\b');
    expect(escapePromLabelValue('a"b')).toBe('a\\"b');
    expect(escapePromLabelValue('a\nb')).toBe('a\\nb');
    expect(escapePromLabelValue('normal')).toBe('normal');
  });
});

describe('buildPrometheusPayload (H1, GitHub #69)', () => {
  it('endpoint up + health + audit + quorum + nœuds triés + VMs triées', () => {
    const out = buildPrometheusPayload(multi([ep('e2'), ep('e1')]), DEFAULT_OVERCOMMIT_CONFIG);
    // tri déterministe des endpoints
    expect(out.indexOf('prox4u_endpoint_up{endpoint="e1"}')).toBeLessThan(out.indexOf('prox4u_endpoint_up{endpoint="e2"}'));
    // nœuds triés par nom (n1 avant n2)
    expect(out.indexOf('prox4u_node_up{endpoint="e1",node="n1"}')).toBeLessThan(out.indexOf('prox4u_node_up{endpoint="e1",node="n2"}'));
    expect(out).toContain('prox4u_node_up{endpoint="e1",node="n1"} 0');
    expect(out).toContain('prox4u_node_up{endpoint="e1",node="n2"} 1');
    // VMs triées par vmid
    expect(out.indexOf('prox4u_vm_up{endpoint="e1",vmid="101"')).toBeLessThan(out.indexOf('prox4u_vm_up{endpoint="e1",vmid="102"'));
    expect(out).toContain('prox4u_vm_up{endpoint="e1",vmid="101",name="vm-a"} 0');
    expect(out).toContain('prox4u_vm_up{endpoint="e1",vmid="102",name="vm-b"} 1');
    expect(out).toContain('prox4u_endpoint_health_score{endpoint="e1"} 88');
    expect(out).toContain('prox4u_audit_score{endpoint="e1"} 71');
    expect(out).toContain('prox4u_cluster_quorum{endpoint="e1"} 1');
    // HELP/TYPE par famille
    expect(out).toContain('# TYPE prox4u_endpoint_up gauge');
    expect(out).toContain('# HELP prox4u_node_cpu_pct');
  });

  it('endpoint DOWN → up 0 mais santé/audit/VMs exposés (dernier snapshot)', () => {
    const e = ep('e1');
    (e as { ok: boolean }).ok = false;
    const out = buildPrometheusPayload(multi([e]), DEFAULT_OVERCOMMIT_CONFIG);
    expect(out).toContain('prox4u_endpoint_up{endpoint="e1"} 0');
    expect(out).toContain('prox4u_endpoint_health_score{endpoint="e1"} 88');
  });

  it('endpoint sans snapshot → uniquement up (+ latence si connue), rien d’inventé', () => {
    const e = { id: 'e1', name: 'e1', ok: true, apiLatencyMs: 123, snapshot: null } as never;
    const out = buildPrometheusPayload(multi([e]), DEFAULT_OVERCOMMIT_CONFIG);
    expect(out).toContain('prox4u_endpoint_up{endpoint="e1"} 1');
    expect(out).toContain('prox4u_endpoint_api_latency_ms{endpoint="e1"} 123');
    expect(out).not.toContain('prox4u_node_up');
    expect(out).not.toContain('prox4u_vm_up');
  });

  it('valeurs null OMITES : quorum inconnu, latence null, ping null, ratio thin 0 → omis', () => {
    const e = ep('e1');
    (e.snapshot as { cluster: { quorumState: string | null } }).cluster.quorumState = null;
    const m = multi([e], { influx: { enabled: true, ping: null } });
    const out = buildPrometheusPayload(m, DEFAULT_OVERCOMMIT_CONFIG);
    expect(out).not.toContain('prox4u_cluster_quorum');
    expect(out).not.toContain('prox4u_endpoint_api_latency_ms');
    expect(out).not.toContain('prox4u_influx_up');
    // diskThinTotalBytes = 0 → ratio disk non applicable → omis (cpu/ram présents)
    expect(out).not.toContain('prox4u_overcommit_ratio{endpoint="e1",kind="disk"}');
    expect(out).toContain('prox4u_overcommit_ratio{endpoint="e1",kind="cpu"}');
  });

  it('PRA global : absorption préfixée dédoublée en labels endpoint+site ; mono-site omis', () => {
    const m = multi([ep('e1')], {
      globalPra: {
        globalSeverity: 'ok',
        affectedVms: [],
        sites: [
          { siteId: 'ep1/siteA', siteName: 'A', absorptionPct: 42.5, severity: 'ok' },
          { siteId: 'siteSolo', siteName: 'Solo', absorptionPct: null, severity: 'na' },
        ],
      },
    });
    const out = buildPrometheusPayload(m, DEFAULT_OVERCOMMIT_CONFIG);
    expect(out).toContain('prox4u_pra_absorption_pct{endpoint="ep1",site="siteA"} 42.5');
    expect(out).not.toContain('siteSolo');
  });

  it('influx enabled + ping ok → prox4u_influx_up 1', () => {
    const out = buildPrometheusPayload(multi([ep('e1')], { influx: { enabled: true, ping: true } }), DEFAULT_OVERCOMMIT_CONFIG);
    expect(out).toContain('prox4u_influx_up 1');
  });

  it('déterminisme : même entrée → même sortie (diff stable entre scrapes)', () => {
    const m = multi([ep('e1'), ep('e2')]);
    expect(buildPrometheusPayload(m, DEFAULT_OVERCOMMIT_CONFIG)).toBe(buildPrometheusPayload(m, DEFAULT_OVERCOMMIT_CONFIG));
  });

  it('se termine par # EOF (exigence OpenMetrics — Prometheus rejette sinon)', () => {
    const out = buildPrometheusPayload(multi([ep('e1')]), DEFAULT_OVERCOMMIT_CONFIG);
    expect(out.endsWith('# EOF\n')).toBe(true);
  });

  it('label avec guillemets échappé (nom de VM exotique)', () => {
    const e = ep('e1');
    (e.snapshot as { vms: Array<{ vmid: number; name: string; status: string }> }).vms = [
      { vmid: 1, name: 'vm"x', status: 'running' },
    ];
    const out = buildPrometheusPayload(multi([e]), DEFAULT_OVERCOMMIT_CONFIG);
    expect(out).toContain('name="vm\\"x"');
  });
});