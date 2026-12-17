import type { FastifyInstance } from 'fastify';
import type { DebsecanUrgency, NodeCvesNode, NodeCvesResponse, NodeCvePackage, NodeCveSummary } from '@prox4u/shared';
import { influxTsToUnix } from '../../core/influx.js';
import type { AppContext } from '../../core/poller.js';
import type { CollectedData } from '../../core/collected-data.js';

/**
 * Module CVE par nœud (piste F2, GitHub #56) — `GET /api/node-cves?endpoint=`.
 * Source : tables Telegraf `node_cve` (comptages par urgence Debian) +
 * `cve_packages` (CVE × paquet installée), écrites par
 * `prox4u-telegraf-cve.sh` (debsecan --format detail, throttle 6 h côté nœud).
 *
 * Les tables Telegraf N'ONT PAS de tag cluster → filtrage par les noms de nœud
 * du snapshot de l'endpoint (même approche que le check audit `security_updates`).
 * Dernier point par nœud sur fenêtre **24 h** : le script côté nœud n'écrit
 * qu'une fois toutes les 6 h (throttle debsecan) — une fenêtre plus courte que
 * le throttle ne verrait le point que ~1 h par cycle (widget vide le reste du
 * temps ; bug constaté 2026-12-12). 24 h = 4× marge (nœuds éteints hors
 * travaux) ; l'âge de la mesure est exposé par `summary.at`. Cache 5 min.
 * Tolérant au schéma : tables absentes (script pas déployé) → vide.
 */

const CACHE_TTL_MS = 5 * 60 * 1000;
const WINDOW = '24 hours';

/** Ordre de tri des urgences (hautes d'abord) — pour le tri des paquets. */
const URGENCY_RANK: Record<DebsecanUrgency, number> = { high: 3, medium: 2, low: 1, none: 0 };

export interface CveSummaryRow extends Record<string, string | number | null> {
  node: string | null;
  total: number | string | null;
  urg_high: number | string | null;
  urg_medium: number | string | null;
  urg_low: number | string | null;
  fixable: number | string | null;
  remote_exploitable: number | string | null;
  time: string | number | null;
}

export interface CvePackageRow extends Record<string, string | number | null> {
  node: string | null;
  package: string | null;
  bug: string | null;
  urgency: string | null;
  version: string | null;
  fixed: string | null;
  fixable: number | string | null;
  remotely: number | string | null;
  obsolete: number | string | null;
  time: string | number | null;
}

const num = (v: number | string | null | undefined): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/**
 * Dernier point par nœud : `rows` doit être trié time DESC (contrat SQL) — le
 * PREMIER rencontre par nœud gagne. Nœud sans ligne → absent (pas de faux 0 :
 * « pas de mesure » ≠ « 0 CVE »).
 */
export function cveSummaryFromRows(rows: CveSummaryRow[]): Map<string, NodeCveSummary> {
  const out = new Map<string, NodeCveSummary>();
  for (const r of rows) {
    const node = String(r.node ?? '');
    if (!node || out.has(node)) continue;
    out.set(node, {
      node,
      total: num(r.total),
      urgHigh: num(r.urg_high),
      urgMedium: num(r.urg_medium),
      urgLow: num(r.urg_low),
      fixable: num(r.fixable),
      remote: num(r.remote_exploitable),
      at: influxTsToUnix(r.time),
    });
  }
  return out;
}

/**
 * Dernier point par (nœud, bug, paquet) — rows triés time DESC, premier gagne.
 * Tri de sortie : urgence desc (high → none), puis bug (identifiant stable).
 */
export function cvePackagesFromRows(rows: CvePackageRow[]): Map<string, NodeCvePackage[]> {
  const seen = new Set<string>();
  const byNode = new Map<string, NodeCvePackage[]>();
  for (const r of rows) {
    const node = String(r.node ?? '');
    const bug = String(r.bug ?? '');
    const pkg = String(r.package ?? '');
    if (!node || !bug || !pkg) continue;
    const key = `${node}|${bug}|${pkg}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const urgency: DebsecanUrgency =
      r.urgency === 'high' || r.urgency === 'medium' || r.urgency === 'low' ? r.urgency : 'none';
    const fixed =
      typeof r.fixed === 'string' && r.fixed.length > 0
        ? r.fixed
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : [];
    const list = byNode.get(node) ?? [];
    list.push({
      bug,
      pkg,
      urgency,
      version: typeof r.version === 'string' && r.version.length > 0 ? r.version : null,
      fixed,
      fixable: num(r.fixable) > 0,
      remote: num(r.remotely) > 0,
      obsolete: num(r.obsolete) > 0,
    });
    byNode.set(node, list);
  }
  for (const list of byNode.values()) {
    list.sort((a, b) => URGENCY_RANK[b.urgency] - URGENCY_RANK[a.urgency] || a.bug.localeCompare(b.bug));
  }
  return byNode;
}

/** Assemble la réponse : un bloc par nœud AYANT un point `node_cve` récent. */
export function assembleNodeCves(
  endpointId: string,
  summaries: Map<string, NodeCveSummary>,
  packages: Map<string, NodeCvePackage[]>,
): NodeCvesResponse {
  const nodes: NodeCvesNode[] = [...summaries.values()]
    .sort((a, b) => a.node.localeCompare(b.node))
    .map((summary) => ({ node: summary.node, summary, packages: packages.get(summary.node) ?? [] }));
  return { endpoint: endpointId, nodes, fetchedAt: Date.now() };
}

function resolveEndpoint(
  ctx: AppContext,
  id: string | undefined,
  reply: import('fastify').FastifyReply,
): { id: string } | null {
  const epId = typeof id === 'string' && id !== '' ? id : ctx.config.defaultEndpointId;
  const ep = ctx.endpoints.find((e) => e.id === epId);
  if (!ep) {
    reply.code(404).send({ error: 'endpoint-inconnu' });
    return null;
  }
  return ep;
}

export function registerNodeCveRoutes(app: FastifyInstance, ctx: AppContext, collected: CollectedData): void {
  const cache = new Map<string, { at: number; value: NodeCvesResponse }>();

  app.get('/api/node-cves', async (req, reply) => {
    const q = req.query as { endpoint?: string };
    const ep = resolveEndpoint(ctx, q.endpoint, reply);
    if (!ep) return;
    const cached = cache.get(ep.id);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
      reply.send(cached.value);
      return;
    }
    // Nœuds du snapshot poller (endpoint down → pas de liste → vide ; posture
    // conservatrice comme le check audit security_updates).
    const snap = collected.getMulti()?.endpoints.find((e) => e.id === ep.id)?.snapshot;
    const nodeNames = (snap?.nodes ?? []).map((n) => n.node).filter(Boolean);
    let nodes: NodeCvesNode[] = [];
    const influx = ctx.influx;
    if (influx?.enabled && nodeNames.length > 0) {
      const inList = nodeNames.map((n) => `'${n.replace(/'/g, "''")}'`).join(', ');
      try {
        const [summaryRows, packageRows] = await Promise.all([
          influx.querySql<CveSummaryRow>(
            influx.rawDb,
            `SELECT node, total, urg_high, urg_medium, urg_low, fixable, remote_exploitable, time
             FROM node_cve
             WHERE node IN (${inList}) AND time >= now() - INTERVAL '${WINDOW}'
             ORDER BY time DESC`,
          ),
          influx.querySql<CvePackageRow>(
            influx.rawDb,
            `SELECT node, package, bug, urgency, version, fixed, fixable, remotely, obsolete, time
             FROM cve_packages
             WHERE node IN (${inList}) AND time >= now() - INTERVAL '${WINDOW}'
             ORDER BY time DESC`,
          ).catch(() => [] as CvePackageRow[]),
        ]);
        nodes = assembleNodeCves(ep.id, cveSummaryFromRows(summaryRows), cvePackagesFromRows(packageRows)).nodes;
      } catch (err) {
        const msg = (err as Error).message;
        if (!/not found/i.test(msg)) {
          ctx.logger.warn(`node-cves(${ep.id}) : lecture InfluxDB échouée (${msg})`);
        }
      }
    }
    const body: NodeCvesResponse = { endpoint: ep.id, nodes, fetchedAt: Date.now() };
    cache.set(ep.id, { at: Date.now(), value: body });
    reply.send(body);
  });
}
