import { rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AppContext, EndpointRuntime, Poller } from '../../core/poller.js';
import { assembleNodeCves, cvePackagesFromRows, cveSummaryFromRows, registerNodeCveRoutes, type CvePackageRow, type CveSummaryRow } from './routes.js';

const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, child: () => logger } as never;

// --- Aides pures ------------------------------------------------------------------------

describe('cveSummaryFromRows (F2 #56)', () => {
  const row = (over: Partial<CveSummaryRow> = {}): CveSummaryRow => ({
    node: 'pve1',
    total: 12,
    urg_high: 3,
    urg_medium: 5,
    urg_low: 2,
    fixable: 10,
    remote_exploitable: 4,
    time: '2026-12-11T12:00:00Z',
    ...over,
  });

  it('dernier point par nœud : rows triés time DESC → premier gagne', () => {
    const rows = [row({ time: '2026-12-11T12:00:00Z', total: 12 }), row({ time: '2026-12-11T06:00:00Z', total: 15 })];
    const map = cveSummaryFromRows(rows);
    expect(map.get('pve1')!.total).toBe(12);
  });

  it('nœud sans ligne → ABSENT (pas de mesure ≠ 0 CVE)', () => {
    const map = cveSummaryFromRows([row()]);
    expect(map.has('pve2')).toBe(false);
  });

  it('champs non numériques → 0 (tolérance)', () => {
    const map = cveSummaryFromRows([row({ total: null, urg_high: 'abc' })]);
    expect(map.get('pve1')).toMatchObject({ total: 0, urgHigh: 0 });
  });

  it('timestamp unix → at (secondes)', () => {
    const map = cveSummaryFromRows([row()]);
    expect(map.get('pve1')!.at).toBe(Date.parse('2026-12-11T12:00:00Z') / 1000);
  });
});

describe('cvePackagesFromRows (F2 #56)', () => {
  const row = (over: Partial<CvePackageRow> = {}): CvePackageRow => ({
    node: 'pve1',
    package: 'apache2',
    bug: 'CVE-2024-1234',
    urgency: 'high',
    version: '2.4.62-1~deb12u2',
    fixed: '2.4.63-1, 2.4.63-1~deb12u1',
    fixable: 1,
    remotely: 1,
    obsolete: 0,
    time: '2026-12-11T12:00:00Z',
    ...over,
  });

  it('clé (nœud, bug, paquet) : dernier point (DESC → premier) gagne', () => {
    const rows = [
      row({ time: '2026-12-11T12:00:00Z', version: '2.4.63' }),
      row({ time: '2026-12-11T06:00:00Z', version: '2.4.62' }),
    ];
    const map = cvePackagesFromRows(rows);
    expect(map.get('pve1')).toHaveLength(1);
    expect(map.get('pve1')![0].version).toBe('2.4.63');
  });

  it('tri : urgence desc (high → none) puis bug', () => {
    const rows = [
      row({ bug: 'CVE-2024-0002', urgency: 'low' }),
      row({ bug: 'CVE-2024-0001', urgency: 'none' }),
      row({ bug: 'CVE-2023-9999', urgency: 'high' }),
      row({ bug: 'CVE-2024-0003', urgency: 'medium' }),
    ];
    const list = cvePackagesFromRows(rows).get('pve1')!;
    expect(list.map((p) => p.bug)).toEqual(['CVE-2023-9999', 'CVE-2024-0003', 'CVE-2024-0002', 'CVE-2024-0001']);
  });

  it('urgence inconnue/absente → none ; fixed « » → [] ; version vide → null', () => {
    const list = cvePackagesFromRows([row({ urgency: 'critical', fixed: '', version: '' })]).get('pve1')!;
    expect(list[0]).toMatchObject({ urgency: 'none', fixed: [], version: null });
  });

  it('drapeaux 0/1 → booléens', () => {
    const list = cvePackagesFromRows([row({ fixable: 0, remotely: 1, obsolete: 1 })]).get('pve1')!;
    expect(list[0]).toMatchObject({ fixable: false, remote: true, obsolete: true });
  });
});

describe('assembleNodeCves (F2 #56)', () => {
  it('un bloc par nœud AYANT un point node_cve — tri alpha, paquets attachés', () => {
    const summaries = cveSummaryFromRows([
      { node: 'pve2', total: 1, urg_high: 0, urg_medium: 0, urg_low: 0, fixable: 0, remote_exploitable: 0, time: '2026-12-11T12:00:00Z' },
      { node: 'pve1', total: 5, urg_high: 1, urg_medium: 2, urg_low: 1, fixable: 3, remote_exploitable: 1, time: '2026-12-11T12:00:00Z' },
    ]);
    const packages = cvePackagesFromRows([{ node: 'pve1', package: 'x', bug: 'CVE-1', urgency: 'high', version: '1', fixed: '2', fixable: 1, remotely: 0, obsolete: 0, time: '2026-12-11T12:00:00Z' }]);
    const res = assembleNodeCves('ep1', summaries, packages);
    expect(res.nodes.map((n) => n.node)).toEqual(['pve1', 'pve2']);
    expect(res.nodes[0].packages).toHaveLength(1);
    expect(res.nodes[1].packages).toEqual([]);
    expect(res.endpoint).toBe('ep1');
  });
});

// --- Route --------------------------------------------------------------------------------

describe('GET /api/node-cves (F2 #56)', () => {
  let dir: string;
  let app: FastifyInstance;
  let sqlLog: string[];

  const summaryRows: CveSummaryRow[] = [
    { node: 'pve1', total: 7, urg_high: 2, urg_medium: 3, urg_low: 1, fixable: 6, remote_exploitable: 2, time: '2026-12-11T12:00:00Z' },
    { node: 'pve2', total: 0, urg_high: 0, urg_medium: 0, urg_low: 0, fixable: 0, remote_exploitable: 0, time: '2026-12-11T12:00:00Z' },
  ];
  const packageRows: CvePackageRow[] = [
    { node: 'pve1', package: 'apache2', bug: 'CVE-2023-1', urgency: 'high', version: '2.4.62', fixed: '2.4.63', fixable: 1, remotely: 1, obsolete: 0, time: '2026-12-11T12:00:00Z' },
  ];

  function makeCtx(routes: Record<string, (sql: string) => unknown[]>, pollerNodes: string[] = ['pve1', 'pve2']): AppContext {
    const endpoints: EndpointRuntime[] = [
      { id: 'ep1', name: 'ep1', url: 'https://x', source: {} as never, sites: [] },
      { id: 'ep2', name: 'ep2', url: 'https://y', source: {} as never, sites: [] },
    ];
    const ctx = {
      config: { authFile: path.join(dir, 'auth.json'), defaultEndpointId: 'ep1' } as AppContext['config'],
      endpoints,
      logger,
      influx: {
        enabled: true,
        rawDb: 'raw',
        querySql: async (_db: string, sql: string) => {
          for (const [frag, fn] of Object.entries(routes)) {
            if (sql.includes(frag)) {
              sqlLog.push(sql);
              return fn(sql);
            }
          }
          return [];
        },
      } as unknown as AppContext['influx'],
      auth: {} as AppContext['auth'],
      userConfig: {} as AppContext['userConfig'],
      hub: {} as AppContext['hub'],
    };
    const poller = {
      getMulti: () =>
        pollerNodes.length === 0
          ? null
          : ({
              endpoints: [
                { id: 'ep1', snapshot: { nodes: pollerNodes.map((node) => ({ node, online: true })) } },
                { id: 'ep2', snapshot: { nodes: [] } },
              ],
            } as never),
    } as unknown as Poller;
    void ctx;
    return Object.assign(ctx, { __poller: poller }) as AppContext & { __poller: Poller };
  }

  function makeApp(nodes: string[] = ['pve1', 'pve2'], routes?: Record<string, (sql: string) => unknown[]>): FastifyInstance {
    const a = Fastify();
    const ctx = makeCtx(routes ?? { 'FROM node_cve': () => summaryRows, 'FROM cve_packages': () => packageRows }, nodes);
    registerNodeCveRoutes(a, ctx, (ctx as unknown as { __poller: Poller }).__poller);
    return a;
  }

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'node-cves-'));
    sqlLog = [];
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('réponse : un bloc par nœud mesuré, paquets attachés, filtre IN par nœuds du snapshot', async () => {
    app = makeApp();
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/api/node-cves?endpoint=ep1' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { endpoint: string; nodes: Array<{ node: string; summary: { total: number }; packages: unknown[] }> };
    expect(body.endpoint).toBe('ep1');
    expect(body.nodes.map((n) => n.node)).toEqual(['pve1', 'pve2']);
    expect(body.nodes[0].summary.total).toBe(7);
    expect(body.nodes[0].packages).toHaveLength(1);
    expect(body.nodes[1].packages).toHaveLength(0);
    const sql = sqlLog.find((s) => s.includes('FROM node_cve'))!;
    expect(sql).toContain("node IN ('pve1', 'pve2')");
    expect(sql).toContain("INTERVAL '24 hours'");
    await app.close();
  });

  it('endpoint inconnu → 404 ; défaut = defaultEndpointId', async () => {
    app = makeApp();
    await app.ready();
    expect((await app.inject({ method: 'GET', url: '/api/node-cves?endpoint=nope' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/api/node-cves' })).statusCode).toBe(200);
    await app.close();
  });

  it('tables absentes (script pas déployé) → nodes [] sans erreur', async () => {
    app = makeApp(['pve1'], {
      'FROM node_cve': () => {
        throw new Error("table 'public.iox.node_cve' not found");
      },
      'FROM cve_packages': () => {
        throw new Error("table 'public.iox.cve_packages' not found");
      },
    });
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/api/node-cves?endpoint=ep1' });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { nodes: unknown[] }).nodes).toEqual([]);
    await app.close();
  });

  it('endpoint down (pas de snapshot → pas de nœuds) → [] sans requête SQL', async () => {
    app = makeApp([]);
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/api/node-cves?endpoint=ep1' });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { nodes: unknown[] }).nodes).toEqual([]);
    expect(sqlLog).toHaveLength(0);
    await app.close();
  });
});
