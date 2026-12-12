import { computeOvercommit } from './overcommit.js';
import type { MultiDashboardSnapshot, OvercommitConfig } from './types.js';

/**
 * H1 — EXPORT PROMETHEUS / OPENMETRICS (GitHub #69).
 *
 * Payload texte OpenMetrics des KPIs CALCULÉS par Prox4u (valeur ajoutée :
 * health score, PRA, audit, overcommit, états endpoint/nœud/VM) — PAS de
 * duplication des métriques brutes Telegraf (déjà dans InfluxDB).
 *
 * Posture honnête : un échantillon `null` (latence inconnue, quorum inconnu,
 * ratio non applicable, ping Influx pas encore mesuré) est OMIS — jamais un
 * 0 inventé. Tri déterministe (endpoint, nœud, vmid, site) pour des diffs
 * stables entre deux scrapes.
 */

/** Échappe une valeur de label OpenMetrics (RFC : `\` `"` et newline). */
export function escapePromLabelValue(v: string): string {
  return v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

function label(pairs: Array<[string, string]>): string {
  if (pairs.length === 0) return '';
  return `{${pairs.map(([k, v]) => `${k}="${escapePromLabelValue(v)}"`).join(',')}}`;
}

function num(v: number): string {
  return Number.isFinite(v) ? String(v) : 'NaN';
}

interface Family {
  name: string;
  help: string;
  samples: string[];
}

/** Collecteur de familles OpenMetrics (HELP/TYPE émis une fois, échantillons ensuite). */
class PromBuilder {
  private families: Family[] = [];

  private fam(name: string, help: string): Family {
    let f = this.families.find((x) => x.name === name);
    if (!f) {
      f = { name, help, samples: [] };
      this.families.push(f);
    }
    return f;
  }

  /** Ajoute un échantillon `name{labels} value` (famille créée à la volée). */
  add(name: string, help: string, labels: Array<[string, string]>, value: number): void {
    this.fam(name, help).samples.push(`${name}${label(labels)} ${num(value)}`);
  }

  toString(): string {
    const out: string[] = [];
    for (const f of this.families) {
      out.push(`# HELP ${f.name} ${f.help}`, `# TYPE ${f.name} gauge`);
      for (const s of f.samples) out.push(s);
    }
    // OpenMetrics exige que le flux se termine par `# EOF` (sinon Prometheus
    // rejette avec « data does not end with # EOF » pour un content-type
    // application/openmetrics-text).
    return `${out.join('\n')}\n# EOF\n`;
  }
}

/**
 * Construit le payload OpenMetrics complet. `multi` = dernier snapshot du
 * poller (WS) ; `overcommit` = config surallocation (overcommit.json) pour
 * les ratios. Zéro nouvelle collecte.
 */
export function buildPrometheusPayload(multi: MultiDashboardSnapshot, overcommit: OvercommitConfig): string {
  const b = new PromBuilder();

  const eps = [...multi.endpoints].sort((a, b2) => a.id.localeCompare(b2.id));
  for (const ep of eps) {
    const e = ep.id;
    b.add('prox4u_endpoint_up', 'Prox4u poll success for the endpoint (1 = up).', [['endpoint', e]], ep.ok ? 1 : 0);
    if (ep.apiLatencyMs != null) {
      b.add('prox4u_endpoint_api_latency_ms', 'Last successful PVE poll wall time in milliseconds.', [['endpoint', e]], ep.apiLatencyMs);
    }
    if (!ep.snapshot) continue;
    b.add('prox4u_endpoint_health_score', 'Prox4u health score 0-100 for the endpoint.', [['endpoint', e]], ep.snapshot.health.score);
    b.add('prox4u_audit_score', 'Prox4u configuration audit score 0-100 for the endpoint.', [['endpoint', e]], ep.snapshot.audit.score);
    const q = ep.snapshot.cluster.quorumState;
    if (q === 'ok' || q === 'lost') {
      b.add('prox4u_cluster_quorum', 'Cluster quorum state (1 = ok, 0 = lost).', [['endpoint', e]], q === 'ok' ? 1 : 0);
    }
    const nodes = [...ep.snapshot.nodes].sort((x, y) => x.node.localeCompare(y.node));
    for (const n of nodes) {
      const p: Array<[string, string]> = [
        ['endpoint', e],
        ['node', n.node],
      ];
      b.add('prox4u_node_up', 'Node reported online by Proxmox (1 = online).', p, n.online ? 1 : 0);
      b.add('prox4u_node_cpu_pct', 'Node CPU usage percent (0-100).', p, n.cpuPct);
      b.add('prox4u_node_ram_pct', 'Node RAM usage percent (0-100).', p, n.ramPct);
      b.add('prox4u_node_disk_pct', 'Node rootfs disk usage percent (0-100).', p, n.diskPct);
    }
    const vms = [...ep.snapshot.vms].sort((x, y) => x.vmid - y.vmid);
    for (const v of vms) {
      b.add(
        'prox4u_vm_up',
        'VM running according to Proxmox (1 = running).',
        [
          ['endpoint', e],
          ['vmid', String(v.vmid)],
          ['name', v.name],
        ],
        v.status === 'running' ? 1 : 0,
      );
    }
    const oc = computeOvercommit(ep.snapshot.kpis, overcommit);
    for (const kind of ['cpu', 'ram', 'disk'] as const) {
      const ratio = oc[kind].ratio;
      if (ratio == null) continue; // non applicable → échantillon omis
      b.add('prox4u_overcommit_ratio', 'Overcommit ratio (allocated / physical capacity) per resource kind.', [
        ['endpoint', e],
        ['kind', kind],
      ], ratio);
    }
  }

  // PRA global cross-endpoints (siteId préfixé `endpoint/site` → labels séparés).
  const pra = multi.globalPra;
  if (pra) {
    const sites = [...pra.sites].sort((x, y) => x.siteId.localeCompare(y.siteId));
    for (const s of sites) {
      if (s.absorptionPct == null) continue; // mono-site → pas d'absorption
      const slash = s.siteId.indexOf('/');
      const endpoint = slash > 0 ? s.siteId.slice(0, slash) : '';
      const site = slash > 0 ? s.siteId.slice(slash + 1) : s.siteId;
      b.add('prox4u_pra_absorption_pct', 'PRA absorption percentage if the site goes down (N-1).', [
        ['endpoint', endpoint],
        ['site', site],
      ], s.absorptionPct);
    }
  }

  if (multi.influx != null && multi.influx.enabled && multi.influx.ping != null) {
    b.add('prox4u_influx_up', 'InfluxDB 3 Core reachable by the poller (1 = ping ok).', [], multi.influx.ping ? 1 : 0);
  }

  return b.toString();
}