import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { AppContext } from '../../core/poller.js';
import type { Role } from '@prox4u/shared';
import { registerInfluxDbRoutes } from './routes.js';

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

// La suppression du fichier temporaire part de l'événement 'close' du stream
// serveur, émis APRÈS que le client ait fini de lire la réponse (race mesurée
// sous contention CPU en suite complète) : on attend la disparition plutôt
// qu'asserter sur l'instant T (contrat = « supprimé après envoi »).
async function waitGone(file: string): Promise<void> {
  for (let i = 0; i < 100 && existsSync(file); i++) await new Promise((r) => setTimeout(r, 20));
}

const writeStats = {
  enabled: true,
  queueDepth: 3,
  enqueued: 100,
  flushed: 97,
  dropped: 0,
  failedBatches: 0,
  lastDropAt: null,
  lastErrorAt: null,
};
const queryStats = { lastQueryMs: 12, lastQueryAt: 1_700_000_000_000, lastQueryError: null };
const fileEst = { chunkDays: 30, chunkFiles: 4320, yearFiles: 52560, fileLimit: 10000, headroom: 'ok' as const };

interface MockOpts {
  enabled?: boolean;
  ping?: boolean;
  version?: string | null;
  databases?: Array<{ name: string; retention: string | null }>;
  /** tables renvoyées par listTables */
  tables?: string[];
  /** lignes renvoyées par querySql (history) */
  historyRows?: Array<Record<string, string | number | null>>;
  historyError?: Error;
  /** groupes de l'utilisateur courant (pour canAct) */
  groupIds?: string[];
  role?: Role;
  /** dossier d'archivage (route download) */
  archiveDir?: string;
  /** dossier de sauvegardes (routes backup/restore/download) */
  backupDir?: string;
  /** config d'écriture actuelle (route sizing — détection sous-dimensionnement) */
  queueMax?: number;
  flushMaxLines?: number;
  queryFileLimit?: number;
  /** résultat de archiver.backupDatabase (mock) */
  backupResult?: { file: string; tables: Array<{ table: string; rows: number }>; totalRows: number };
  /** sauvegardes renvoyées par archiver.listBackups (mock) */
  backups?: Array<{ file: string; db: string; createdAt: string; size: number; tables: number; rows: number }>;
  /** résultat de archiver.restoreBackup (mock) */
  restoreResult?: { db: string; tables: Array<{ table: string; rows: number; written: number; skipped: number }> };
  /** erreur levée par archiver.restoreBackup (mock) */
  restoreError?: Error;
}

function makeCtx(over: MockOpts = {}): AppContext {
  const enabled = over.enabled ?? true;
  const querySql = vi.fn(async () => {
    if (over.historyError) throw over.historyError;
    return over.historyRows ?? [];
  });
  const ctx = {
    config: {
      influxActionGroups: ['Administrateurs', 'Exploitations'],
      influx: {
        archiveDir: over.archiveDir ?? '/tmp/prox4u-influx-test',
        backupDir: over.backupDir ?? '/tmp/prox4u-influx-backup-test',
        queueMax: over.queueMax ?? 20_000,
        flushMaxLines: over.flushMaxLines ?? 1_000,
        queryFileLimit: over.queryFileLimit ?? 10_000,
      },
    } as AppContext['config'],
    endpoints: [],
    logger,
    influx: {
      enabled,
      getStats: () => ({ ...writeStats, enabled }),
      getQueryStats: () => queryStats,
      fileEstimate: () => fileEst,
      ping: async () => over.ping ?? true,
      getServerInfo: async () => ({ version: over.version ?? '3.11.5', raw: {} }),
      listDatabases: async () => over.databases ?? [{ name: 'raw', retention: '31d' }, { name: 'consolidated', retention: null }],
      listTables: vi.fn(async () => over.tables ?? []),
      querySql,
      flush: vi.fn(async () => undefined),
      dropDatabase: vi.fn(async () => undefined),
      dropTable: vi.fn(async () => undefined),
      createDatabase: vi.fn(async () => undefined),
      rawDb: 'raw',
      aggDb: 'consolidated',
    } as unknown as AppContext['influx'],
    archiver: {
      runNow: async () => ({ from: 1, to: 2 }),
      resetState: () => 123,
      exportTable: async (table: string) => ({ file: `/tmp/${table}.csv`, rows: 5 }),
      exportTablesZip: async (tables: string[]) => ({
        file: '/tmp/export.zip',
        exports: tables.map((t) => ({ table: t, rows: 5 })),
      }),
      // Lot 20.3 : le builder ÉCRIT un fichier temporaire et le route le stream
      // puis le supprime — le mock écrit un vrai fichier pour couvrir le chemin.
      buildTablesZip: vi.fn(async (tables: string[]) => {
        const file = path.join(mkdtempSync(path.join(tmpdir(), 'export-dl-')), 'export.zip');
        writeFileSync(file, 'ZIPDATA');
        return {
          filename: 'export-2026-01-01_2026-01-02-000000.zip',
          file,
          exports: tables.map((t) => ({ table: t, rows: 5 })),
        };
      }),
      getState: () => ({ lastArchivedTs: 1000, archiveDir: '/tmp/arch', fileCount: 3, totalBytes: 1234 }),
      backupDatabase: vi.fn(async () => over.backupResult ?? { file: 'backup-raw-2026-11-25-190000.zip', tables: [{ table: 'node_metrics', rows: 5 }], totalRows: 5 }),
      listBackups: () => over.backups ?? [],
      restoreBackup: vi.fn(async () => {
        if (over.restoreError) throw over.restoreError;
        return over.restoreResult ?? { db: 'raw', tables: [{ table: 'node_metrics', rows: 5, written: 5, skipped: 0 }] };
      }),
    } as unknown as AppContext['archiver'],
    auth: {
      store: {
        groupById: (id: string) => (id === 'g-admin' ? { id, name: 'Administrateurs' } : id === 'g-exp' ? { id, name: 'Exploitations' } : { id, name: 'Autres' }),
        userById: () => ({ id: 'u1', username: 'tester' }),
      },
      audit: { append: vi.fn() },
    } as unknown as AppContext['auth'],
    userConfig: {} as AppContext['userConfig'],
    hub: {} as AppContext['hub'],
  } as AppContext;
  (ctx as unknown as { __querySql: ReturnType<typeof vi.fn> }).__querySql = querySql;
  return ctx;
}

async function boot(
  ctx: AppContext,
  authUser?: { id: string; role: Role; groupIds: string[] },
  poller?: { getSizingInput: () => { vms: number; nodes: number; datastores: number; endpoints: number; tickSeconds: number } },
): Promise<FastifyInstance> {
  const app = Fastify();
  if (authUser) {
    app.addHook('onRequest', async (req) => {
      req.authUser = authUser;
    });
  }
  registerInfluxDbRoutes(app, ctx, poller as never);
  await app.ready();
  return app;
}

const admin = { id: 'u1', role: 'admin' as Role, groupIds: [] };
const userAdmin = { id: 'u2', role: 'user' as Role, groupIds: ['g-admin'] };
const userOther = { id: 'u3', role: 'user' as Role, groupIds: ['g-other'] };

describe('GET /api/influxdb/sizing (P3 — calculateur de dimensionnement, GitHub #19)', () => {
  const mockPoller = (over: {
    vms?: number;
    nodes?: number;
    datastores?: number;
    endpoints?: number;
    tickSeconds?: number;
  } = {}) => ({
    getSizingInput: () => ({
      vms: over.vms ?? 500,
      nodes: over.nodes ?? 10,
      datastores: over.datastores ?? 5,
      endpoints: over.endpoints ?? 2,
      tickSeconds: over.tickSeconds ?? 5,
    }),
  });

  it('parc réel + config actuelle → recommandation + justification + warnings', async () => {
    const app = await boot(makeCtx({ flushMaxLines: 1_000 }), admin, mockPoller({ vms: 500, nodes: 10, endpoints: 2, datastores: 5 }));
    const res = await app.inject({ method: 'GET', url: '/api/influxdb/sizing' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    // input = parc réel du poller
    expect(body.input).toEqual({ vms: 500, nodes: 10, datastores: 5, endpoints: 2, tickSeconds: 5 });
    // 1 + 2 + 10×2 + 500×3 + 5 = 1528 lignes/tick
    expect(body.sizing.linesPerTick).toBe(1528);
    // tick 5 s → 12 ticks/min
    expect(body.sizing.linesPerMinute).toBe(1528 * 12);
    // flushMaxLines recommandé 2300 > actuel 1000 → warning
    expect(body.sizing.flushMaxLines).toBe(2300);
    expect(body.sizing.warnings.some((w: string) => w.includes('flushMaxLines'))).toBe(true);
    // justification présente (5 lignes)
    expect(body.sizing.justification).toHaveLength(5);
    // config requête constante
    expect(body.sizing.queryFileLimit).toBe(10_000);
    await app.close();
  });

  it('config actuelle suffisante → aucun warning', async () => {
    const app = await boot(
      makeCtx({ flushMaxLines: 5_000, queueMax: 50_000, queryFileLimit: 20_000 }),
      admin,
      mockPoller({ vms: 100, nodes: 4 }),
    );
    const res = await app.inject({ method: 'GET', url: '/api/influxdb/sizing' });
    expect(res.statusCode).toBe(200);
    expect(res.json().sizing.warnings).toEqual([]);
    await app.close();
  });

  it('sans poller → 503 poller-missing', async () => {
    const app = await boot(makeCtx(), admin);
    const res = await app.inject({ method: 'GET', url: '/api/influxdb/sizing' });
    expect(res.statusCode).toBe(503);
    expect(res.json().code).toBe('poller-missing');
    await app.close();
  });
});

describe('GET /api/influxdb', () => {
  it('enabled : ping/version/bases + compteurs + headroom + canAct', async () => {
    const app = await boot(makeCtx(), admin);
    const res = await app.inject({ method: 'GET', url: '/api/influxdb' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.enabled).toBe(true);
    expect(body.ping).toBe(true);
    expect(body.version).toBe('3.11.5');
    expect(body.databases).toEqual([
      { name: 'raw', retention: '31d' },
      { name: 'consolidated', retention: null },
    ]);
    expect(body.write.queueDepth).toBe(3);
    expect(body.write.enqueued).toBe(100);
    expect(body.query.lastQueryMs).toBe(12);
    expect(body.fileEstimate.headroom).toBe('ok');
    expect(body.fileEstimate.chunkFiles).toBe(4320);
    await app.close();
  });

  it('désactivé : enabled=false, pas de fetch (ping/version nuls, bases vides)', async () => {
    const app = await boot(makeCtx({ enabled: false }), admin);
    const res = await app.inject({ method: 'GET', url: '/api/influxdb' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.enabled).toBe(false);
    expect(body.ping).toBe(false);
    expect(body.version).toBeNull();
    expect(body.databases).toEqual([]);
    expect(body.write.enabled).toBe(false);
    await app.close();
  });

  it('headroom propagé tel quel (warn/crit)', async () => {
    const ctx = makeCtx();
    (ctx.influx as { fileEstimate: () => unknown }).fileEstimate = () => ({
      chunkDays: 30, chunkFiles: 9000, yearFiles: 52560, fileLimit: 10000, headroom: 'warn',
    });
    const app = await boot(ctx, admin);
    const res = await app.inject({ method: 'GET', url: '/api/influxdb' });
    expect(res.json().fileEstimate.headroom).toBe('warn');
    await app.close();
  });

  it('canAct : admin=true, membre groupe autorisé=true, hors groupe=false, sans session=false', async () => {
    const appA = await boot(makeCtx(), admin);
    expect((await appA.inject({ method: 'GET', url: '/api/influxdb' })).json().canAct).toBe(true);
    await appA.close();

    const appG = await boot(makeCtx(), userAdmin);
    expect((await appG.inject({ method: 'GET', url: '/api/influxdb' })).json().canAct).toBe(true);
    await appG.close();

    const appO = await boot(makeCtx(), userOther);
    expect((await appO.inject({ method: 'GET', url: '/api/influxdb' })).json().canAct).toBe(false);
    await appO.close();

    const appN = await boot(makeCtx());
    expect((await appN.inject({ method: 'GET', url: '/api/influxdb' })).json().canAct).toBe(false);
    await appN.close();
  });
});

describe('GET /api/influxdb/history', () => {
  it('day : points mappés (t unix, valeurs numériques), source=influx', async () => {
    const rows = [
      { t: '2026-11-23T10:00:00Z', queue_depth: 5, dropped_total: 0, query_ms: 10, enqueued_total: 100 },
      { t: '2026-11-23T10:05:00Z', queue_depth: 7, dropped_total: 2, query_ms: 20, enqueued_total: 200 },
    ];
    const ctx = makeCtx({ historyRows: rows });
    const app = await boot(ctx, admin);
    const res = await app.inject({ method: 'GET', url: '/api/influxdb/history?range=day' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.range).toBe('day');
    expect(body.source).toBe('influx');
    expect(body.points).toHaveLength(2);
    expect(body.points[0]).toEqual({
      t: Math.floor(Date.parse('2026-11-23T10:00:00Z') / 1000),
      queueDepth: 5,
      dropped: 0,
      queryMs: 10,
      enqueued: 100,
    });
    expect(body.points[1].queueDepth).toBe(7);
    await app.close();
  });

  it('trou de data → buckets manquants comblés à 0 (pas de fausse pente)', async () => {
    const rows = [
      { t: '2026-11-23T10:00:00Z', queue_depth: 5, dropped_total: 0, query_ms: 10, enqueued_total: 100 },
      { t: '2026-11-23T10:15:00Z', queue_depth: 7, dropped_total: 2, query_ms: 20, enqueued_total: 200 },
    ];
    const ctx = makeCtx({ historyRows: rows });
    const app = await boot(ctx, admin);
    const res = await app.inject({ method: 'GET', url: '/api/influxdb/history?range=day' });
    const body = res.json();
    expect(body.source).toBe('influx');
    expect(body.points).toHaveLength(4); // 10:00 · 10:05 · 10:10 · 10:15
    expect(body.points[1]).toEqual({
      t: Math.floor(Date.parse('2026-11-23T10:05:00Z') / 1000),
      queueDepth: 0,
      dropped: 0,
      queryMs: 0,
      enqueued: 0,
    });
    expect(body.points[2].queueDepth).toBe(0);
    expect(body.points[3].queueDepth).toBe(7); // dernier point réel conservé
    await app.close();
  });

  it('range invalide → défaut day', async () => {
    const ctx = makeCtx({ historyRows: [] });
    const app = await boot(ctx, admin);
    const res = await app.inject({ method: 'GET', url: '/api/influxdb/history?range=bogus' });
    expect(res.json().range).toBe('day');
    await app.close();
  });

  it('table absente (erreur SQL) → points=[], source=empty', async () => {
    const ctx = makeCtx({ historyError: new Error('cannot find table influxdb_self') });
    const app = await boot(ctx, admin);
    const res = await app.inject({ method: 'GET', url: '/api/influxdb/history?range=week' });
    expect(res.json()).toEqual({ range: 'week', points: [], source: 'empty' });
    await app.close();
  });

  it('InfluxDB désactivé → source=disabled', async () => {
    const ctx = makeCtx({ enabled: false });
    const app = await boot(ctx, admin);
    const res = await app.inject({ method: 'GET', url: '/api/influxdb/history?range=month' });
    expect(res.json()).toEqual({ range: 'month', points: [], source: 'disabled' });
    await app.close();
  });

  it('cache 5 min : la 2ᵉ requête ne re-query pas', async () => {
    const ctx = makeCtx({ historyRows: [{ t: '2026-11-23T10:00:00Z', queue_depth: 1, dropped_total: 0, query_ms: 1, enqueued_total: 1 }] });
    const app = await boot(ctx, admin);
    await app.inject({ method: 'GET', url: '/api/influxdb/history?range=day' });
    await app.inject({ method: 'GET', url: '/api/influxdb/history?range=day' });
    const qs = (ctx as unknown as { __querySql: ReturnType<typeof vi.fn> }).__querySql;
    expect(qs).toHaveBeenCalledTimes(1);
    await app.close();
  });
});

describe('GET /api/influxdb/tables', () => {
  it('défaut : base consolidated + tables listées', async () => {
    const ctx = makeCtx({ tables: ['node_metrics', 'vm_metrics'] });
    const app = await boot(ctx, admin);
    const res = await app.inject({ method: 'GET', url: '/api/influxdb/tables' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ db: 'consolidated', tables: ['node_metrics', 'vm_metrics'] });
    const lt = (ctx.influx as unknown as { listTables: ReturnType<typeof vi.fn> }).listTables;
    expect(lt).toHaveBeenCalledWith('consolidated');
    await app.close();
  });

  it('db explicite + cache 5 min : la 2ᵉ requête ne re-query pas', async () => {
    const ctx = makeCtx({ tables: ['a'] });
    const app = await boot(ctx, admin);
    await app.inject({ method: 'GET', url: '/api/influxdb/tables?db=raw' });
    await app.inject({ method: 'GET', url: '/api/influxdb/tables?db=raw' });
    const lt = (ctx.influx as unknown as { listTables: ReturnType<typeof vi.fn> }).listTables;
    expect(lt).toHaveBeenCalledTimes(1);
    expect(lt).toHaveBeenCalledWith('raw');
    await app.close();
  });

  it('db invalide → 400 bad-db', async () => {
    const app = await boot(makeCtx(), admin);
    const res = await app.inject({ method: 'GET', url: '/api/influxdb/tables?db=raw; DROP' });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('bad-db');
    await app.close();
  });

  it('InfluxDB désactivé → 404 influx-disabled', async () => {
    const app = await boot(makeCtx({ enabled: false }), admin);
    const res = await app.inject({ method: 'GET', url: '/api/influxdb/tables' });
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('influx-disabled');
    await app.close();
  });
});

describe('GET /api/influxdb/backups', () => {
  it('liste des sauvegardes (manifestes) — ouverte à toute session', async () => {
    const backups = [
      { file: 'backup-raw-2026-11-25-190000.zip', db: 'raw', createdAt: '2026-11-25T19:00:00.000Z', size: 1234, tables: 2, rows: 10 },
      { file: 'backup-consolidated-2026-11-24-100000.zip', db: 'consolidated', createdAt: '2026-11-24T10:00:00.000Z', size: 999, tables: 1, rows: 5 },
    ];
    const app = await boot(makeCtx({ backups }), undefined); // sans session : lecture ouverte
    const res = await app.inject({ method: 'GET', url: '/api/influxdb/backups' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ backups });
    await app.close();
  });

  it('aucune sauvegarde → []', async () => {
    const app = await boot(makeCtx(), admin);
    const res = await app.inject({ method: 'GET', url: '/api/influxdb/backups' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ backups: [] });
    await app.close();
  });

  it('archiver absent → 503 archiver-missing', async () => {
    const ctx = makeCtx();
    delete (ctx as { archiver?: unknown }).archiver;
    const app = await boot(ctx, admin);
    const res = await app.inject({ method: 'GET', url: '/api/influxdb/backups' });
    expect(res.statusCode).toBe(503);
    expect(res.json().code).toBe('archiver-missing');
    await app.close();
  });
});

describe('POST /api/influxdb/actions/*', () => {
  it('flush : ok + audit', async () => {
    const ctx = makeCtx();
    const app = await boot(ctx, admin);
    const res = await app.inject({ method: 'POST', url: '/api/influxdb/actions/flush' });
    expect(res.statusCode).toBe(200);
    expect(res.json().ok).toBe(true);
    expect((ctx.auth.audit.append as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(
      { id: 'u1', username: 'tester' }, 'influxdb.action', 'flush', undefined,
    );
    await app.close();
  });

  it('flush : InfluxDB désactivé → 404', async () => {
    const app = await boot(makeCtx({ enabled: false }), admin);
    const res = await app.inject({ method: 'POST', url: '/api/influxdb/actions/flush' });
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('influx-disabled');
    await app.close();
  });

  it('archive/run : ok + archived + audit', async () => {
    const ctx = makeCtx();
    const app = await boot(ctx, admin);
    const res = await app.inject({ method: 'POST', url: '/api/influxdb/actions/archive/run' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, archived: { from: 1, to: 2 } });
    expect((ctx.auth.audit.append as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(
      { id: 'u1', username: 'tester' }, 'influxdb.action', 'archive/run', { archived: { from: 1, to: 2 } },
    );
    await app.close();
  });

  it('archive/reset : ok + lastArchivedTs + audit', async () => {
    const ctx = makeCtx();
    const app = await boot(ctx, admin);
    const res = await app.inject({ method: 'POST', url: '/api/influxdb/actions/archive/reset' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, lastArchivedTs: 123 });
    await app.close();
  });

  it('export : tables[] multi → ZIP + exports + audit (rows cumulées)', async () => {
    const ctx = makeCtx();
    const app = await boot(ctx, admin);
    const res = await app.inject({
      method: 'POST', url: '/api/influxdb/actions/export',
      payload: { tables: ['node_metrics', 'vm_metrics'], from: 1000, to: 2000 },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      ok: true,
      file: '/tmp/export.zip',
      exports: [
        { table: 'node_metrics', rows: 5 },
        { table: 'vm_metrics', rows: 5 },
      ],
    });
    expect((ctx.auth.audit.append as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(
      { id: 'u1', username: 'tester' }, 'influxdb.action', 'export',
      { tables: ['node_metrics', 'vm_metrics'], from: 1000, to: 2000, rows: 10, format: 'csv' },
    );
    await app.close();
  });

  it('export : repli legacy table (string) → [table]', async () => {
    const app = await boot(makeCtx(), admin);
    const res = await app.inject({
      method: 'POST', url: '/api/influxdb/actions/export',
      payload: { table: 'node_metrics', from: 1000, to: 2000 },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      ok: true,
      file: '/tmp/export.zip',
      exports: [{ table: 'node_metrics', rows: 5 }],
    });
    await app.close();
  });

  it('export : tables vide → 400 bad-table', async () => {
    const app = await boot(makeCtx(), admin);
    const res = await app.inject({
      method: 'POST', url: '/api/influxdb/actions/export',
      payload: { tables: [], from: 1000, to: 2000 },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('bad-table');
    await app.close();
  });

  it('export : nom invalide dans tables → 400 bad-table', async () => {
    const app = await boot(makeCtx(), admin);
    const res = await app.inject({
      method: 'POST', url: '/api/influxdb/actions/export',
      payload: { tables: ['ok_table', 'bad name!'], from: 1000, to: 2000 },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('bad-table');
    await app.close();
  });

  it('export : table invalide (legacy) → 400 bad-table', async () => {
    const app = await boot(makeCtx(), admin);
    const res = await app.inject({
      method: 'POST', url: '/api/influxdb/actions/export',
      payload: { table: 'bad name!', from: 1000, to: 2000 },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('bad-table');
    await app.close();
  });

  it('export?download=1 : ZIP binaire streamé + X-Export-Summary + temporaire supprimé', async () => {
    const ctx = makeCtx();
    const app = await boot(ctx, admin);
    const res = await app.inject({
      method: 'POST', url: '/api/influxdb/actions/export?download=1',
      payload: { tables: ['node_metrics', 'vm_metrics'], from: 1000, to: 2000 },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('application/zip');
    expect(res.headers['content-disposition']).toBe('attachment; filename="export-2026-01-01_2026-01-02-000000.zip"');
    expect(typeof res.headers['x-export-summary']).toBe('string');
    expect(JSON.parse(res.headers['x-export-summary'] as string)).toEqual({
      tables: 2, rows: 10, format: 'csv', file: 'export-2026-01-01_2026-01-02-000000.zip',
    });
    expect(res.payload).toBe('ZIPDATA');
    const build = (ctx.archiver as unknown as { buildTablesZip: ReturnType<typeof vi.fn> }).buildTablesZip;
    expect(build).toHaveBeenCalledWith(['node_metrics', 'vm_metrics'], 1000, 2000, 'csv');
    // Lot 20.3 : le fichier temporaire écrit par le builder est supprimé après envoi.
    const file = (build.mock.results[0].value as { file: string }).file;
    await waitGone(file);
    expect(existsSync(file)).toBe(false);
    await app.close();
  });

  it('export?download=1 : octets identiques (sha256) en VRAI HTTP sur 300 Ko', async () => {
    // Vrai serveur HTTP : light-my-request (app.inject) TRONQUE les streams
    // (artefact mesuré en 20.2) — le vrai HTTP pipe intégralement le fichier.
    const bytes = Buffer.from(Array.from({ length: 300_000 }, (_, i) => (i * 7919 + 13) % 256));
    const ctx = makeCtx();
    const app = await boot(ctx, admin);
    let tempFile = '';
    (ctx.archiver as unknown as { buildTablesZip: unknown }).buildTablesZip = async () => {
      tempFile = path.join(mkdtempSync(path.join(tmpdir(), 'export-dl-big-')), 'export.zip');
      writeFileSync(tempFile, bytes);
      return { filename: 'export-big.zip', file: tempFile, exports: [{ table: 't', rows: 1, files: 1 }] };
    };
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    const res = await fetch(`http://127.0.0.1:${port}/api/influxdb/actions/export?download=1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tables: ['t'], from: 1000, to: 2000 }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/zip');
    const payload = Buffer.from(await res.arrayBuffer());
    expect(payload.length).toBe(300_000);
    expect(createHash('sha256').update(payload).digest('hex'))
      .toBe(createHash('sha256').update(bytes).digest('hex'));
    // Temporaires supprimés après envoi.
    await waitGone(tempFile);
    expect(existsSync(tempFile)).toBe(false);
    await app.close();
  });

  it('export?download=1 format=parquet : ZIP + Summary avec format (buildTablesZip "parquet")', async () => {
    const ctx = makeCtx();
    const app = await boot(ctx, admin);
    const res = await app.inject({
      method: 'POST', url: '/api/influxdb/actions/export?download=1',
      payload: { tables: ['node_metrics'], from: 1000, to: 2000, format: 'parquet' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('application/zip');
    const summary = JSON.parse(res.headers['x-export-summary'] as string);
    expect(summary.format).toBe('parquet');
    const build = (ctx.archiver as unknown as { buildTablesZip: ReturnType<typeof vi.fn> }).buildTablesZip;
    expect(build).toHaveBeenCalledWith(['node_metrics'], 1000, 2000, 'parquet');
    await app.close();
  });

  it('export : format invalide → 400 bad-format', async () => {
    const app = await boot(makeCtx(), admin);
    const res = await app.inject({
      method: 'POST', url: '/api/influxdb/actions/export',
      payload: { tables: ['node_metrics'], from: 1000, to: 2000, format: 'xlsx' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('bad-format');
    await app.close();
  });

  it('export?download=1 : validations identiques (tables vide → 400)', async () => {
    const app = await boot(makeCtx(), admin);
    const res = await app.inject({
      method: 'POST', url: '/api/influxdb/actions/export?download=1',
      payload: { tables: [], from: 1000, to: 2000 },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('bad-table');
    await app.close();
  });

  it('export : range invalide (from>=to) → 400 bad-range', async () => {
    const app = await boot(makeCtx(), admin);
    const res = await app.inject({
      method: 'POST', url: '/api/influxdb/actions/export',
      payload: { table: 'node_metrics', from: 2000, to: 1000 },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('bad-range');
    await app.close();
  });

  it('database/recreate : drop + create (rétention) + audit', async () => {
    const ctx = makeCtx();
    const app = await boot(ctx, admin);
    const res = await app.inject({
      method: 'POST', url: '/api/influxdb/actions/database/recreate',
      payload: { db: 'consolidated', retention: '2y' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, db: 'consolidated', retention: '2y' });
    const drop = (ctx.influx as unknown as { dropDatabase: ReturnType<typeof vi.fn> }).dropDatabase;
    const create = (ctx.influx as unknown as { createDatabase: ReturnType<typeof vi.fn> }).createDatabase;
    expect(drop).toHaveBeenCalledWith('consolidated');
    expect(create).toHaveBeenCalledWith('consolidated', '2y');
    await app.close();
  });

  it('database/recreate : rétention absente → create sans rétention (infinie)', async () => {
    const ctx = makeCtx();
    const app = await boot(ctx, admin);
    const res = await app.inject({
      method: 'POST', url: '/api/influxdb/actions/database/recreate',
      payload: { db: 'consolidated' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().retention).toBeNull();
    const create = (ctx.influx as unknown as { createDatabase: ReturnType<typeof vi.fn> }).createDatabase;
    expect(create).toHaveBeenCalledWith('consolidated', undefined);
    await app.close();
  });

  it('database/recreate : base inexistante → 404 db-not-found', async () => {
    const app = await boot(makeCtx(), admin);
    const res = await app.inject({
      method: 'POST', url: '/api/influxdb/actions/database/recreate',
      payload: { db: 'nope' },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('db-not-found');
    await app.close();
  });

  it('database/recreate : rétention invalide → 400 bad-retention', async () => {
    const app = await boot(makeCtx(), admin);
    const res = await app.inject({
      method: 'POST', url: '/api/influxdb/actions/database/recreate',
      payload: { db: 'consolidated', retention: '2 ans' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('bad-retention');
    await app.close();
  });

  it('database/drop : ok + audit (backup=null sans option)', async () => {
    const ctx = makeCtx();
    const app = await boot(ctx, admin);
    const res = await app.inject({ method: 'POST', url: '/api/influxdb/actions/database/drop', payload: { db: 'raw' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, db: 'raw', backup: null });
    const drop = (ctx.influx as unknown as { dropDatabase: ReturnType<typeof vi.fn> }).dropDatabase;
    expect(drop).toHaveBeenCalledWith('raw');
    await app.close();
  });

  it('database/drop : db invalide → 400 bad-db', async () => {
    const app = await boot(makeCtx(), admin);
    const res = await app.inject({ method: 'POST', url: '/api/influxdb/actions/database/drop', payload: { db: 'raw; DROP' } });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('bad-db');
    await app.close();
  });

  it('database/drop : backup=true → sauvegarde préalable (avant drop) + backup dans la réponse', async () => {
    const ctx = makeCtx();
    const app = await boot(ctx, admin);
    const res = await app.inject({ method: 'POST', url: '/api/influxdb/actions/database/drop', payload: { db: 'raw', backup: true } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, db: 'raw', backup: 'backup-raw-2026-11-25-190000.zip' });
    const backup = (ctx.archiver as unknown as { backupDatabase: ReturnType<typeof vi.fn> }).backupDatabase;
    const drop = (ctx.influx as unknown as { dropDatabase: ReturnType<typeof vi.fn> }).dropDatabase;
    expect(backup).toHaveBeenCalledWith('raw');
    expect(drop).toHaveBeenCalledWith('raw');
    // la sauvegarde précède le drop
    expect(backup.mock.invocationCallOrder[0]).toBeLessThan(drop.mock.invocationCallOrder[0]);
    await app.close();
  });

  it('database/drop : backup=true + sauvegarde en échec → drop non exécuté', async () => {
    const ctx = makeCtx();
    (ctx.archiver as unknown as { backupDatabase: ReturnType<typeof vi.fn> }).backupDatabase = vi.fn(async () => {
      throw new Error('boom');
    });
    const app = await boot(ctx, admin);
    const res = await app.inject({ method: 'POST', url: '/api/influxdb/actions/database/drop', payload: { db: 'raw', backup: true } });
    expect(res.statusCode).toBe(500);
    const drop = (ctx.influx as unknown as { dropDatabase: ReturnType<typeof vi.fn> }).dropDatabase;
    expect(drop).not.toHaveBeenCalled();
    await app.close();
  });

  it('database/backup : ok + file/dir/tables/totalRows + audit', async () => {
    const ctx = makeCtx();
    const app = await boot(ctx, admin);
    const res = await app.inject({ method: 'POST', url: '/api/influxdb/actions/database/backup', payload: { db: 'raw' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      ok: true,
      db: 'raw',
      file: 'backup-raw-2026-11-25-190000.zip',
      dir: '/tmp/prox4u-influx-backup-test',
      tables: [{ table: 'node_metrics', rows: 5 }],
      totalRows: 5,
    });
    const backup = (ctx.archiver as unknown as { backupDatabase: ReturnType<typeof vi.fn> }).backupDatabase;
    expect(backup).toHaveBeenCalledWith('raw');
    expect((ctx.auth.audit.append as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(
      { id: 'u1', username: 'tester' }, 'influxdb.action', 'database/backup',
      { db: 'raw', file: 'backup-raw-2026-11-25-190000.zip', tables: 1, rows: 5 },
    );
    await app.close();
  });

  it('database/backup : db invalide → 400 bad-db', async () => {
    const app = await boot(makeCtx(), admin);
    const res = await app.inject({ method: 'POST', url: '/api/influxdb/actions/database/backup', payload: { db: 'raw; DROP' } });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('bad-db');
    await app.close();
  });

  it('database/backup : base inexistante → 404 db-not-found', async () => {
    const app = await boot(makeCtx(), admin);
    const res = await app.inject({ method: 'POST', url: '/api/influxdb/actions/database/backup', payload: { db: 'nope' } });
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('db-not-found');
    await app.close();
  });

  it('database/backup : InfluxDB désactivé → 404', async () => {
    const app = await boot(makeCtx({ enabled: false }), admin);
    const res = await app.inject({ method: 'POST', url: '/api/influxdb/actions/database/backup', payload: { db: 'raw' } });
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('influx-disabled');
    await app.close();
  });

  it('database/restore : ok + db/tables + audit', async () => {
    const ctx = makeCtx();
    const app = await boot(ctx, admin);
    const res = await app.inject({
      method: 'POST', url: '/api/influxdb/actions/database/restore',
      payload: { file: 'backup-raw-2026-11-25-190000.zip' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      ok: true,
      db: 'raw',
      tables: [{ table: 'node_metrics', rows: 5, written: 5, skipped: 0 }],
    });
    const restore = (ctx.archiver as unknown as { restoreBackup: ReturnType<typeof vi.fn> }).restoreBackup;
    expect(restore).toHaveBeenCalledWith('backup-raw-2026-11-25-190000.zip');
    expect((ctx.auth.audit.append as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(
      { id: 'u1', username: 'tester' }, 'influxdb.action', 'database/restore',
      { file: 'backup-raw-2026-11-25-190000.zip', db: 'raw', tables: 1, rows: 5 },
    );
    await app.close();
  });

  it('database/restore : fichier invalide (slash / pattern) → 400 bad-file', async () => {
    const app = await boot(makeCtx(), admin);
    for (const file of ['../etc/passwd.zip', 'export-a.zip', 'backup-raw.csv', '']) {
      const res = await app.inject({ method: 'POST', url: '/api/influxdb/actions/database/restore', payload: { file } });
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe('bad-file');
    }
    await app.close();
  });

  it('database/restore : sauvegarde absente → 404 file-not-found', async () => {
    const app = await boot(makeCtx({ restoreError: new Error('backup not found: backup-x.zip') }), admin);
    const res = await app.inject({
      method: 'POST', url: '/api/influxdb/actions/database/restore',
      payload: { file: 'backup-x.zip' },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('file-not-found');
    await app.close();
  });

  it('table/drop : ok + audit', async () => {
    const ctx = makeCtx();
    const app = await boot(ctx, admin);
    const res = await app.inject({
      method: 'POST', url: '/api/influxdb/actions/table/drop',
      payload: { db: 'raw', table: 'influxdb_self' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, db: 'raw', table: 'influxdb_self' });
    const drop = (ctx.influx as unknown as { dropTable: ReturnType<typeof vi.fn> }).dropTable;
    expect(drop).toHaveBeenCalledWith('raw', 'influxdb_self');
    await app.close();
  });

  it('table/drop : noms invalides → 400 bad-name', async () => {
    const app = await boot(makeCtx(), admin);
    const res = await app.inject({
      method: 'POST', url: '/api/influxdb/actions/table/drop',
      payload: { db: 'raw', table: 'a b' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('bad-name');
    await app.close();
  });

  it('archiver absent → 503 archiver-missing (archive/run)', async () => {
    const ctx = makeCtx();
    delete (ctx as { archiver?: unknown }).archiver;
    const app = await boot(ctx, admin);
    const res = await app.inject({ method: 'POST', url: '/api/influxdb/actions/archive/run' });
    expect(res.statusCode).toBe(503);
    expect(res.json().code).toBe('archiver-missing');
    await app.close();
  });
});

describe('GET /api/influxdb/actions/download', () => {
  const dir = '/tmp/prox4u-influx-download-test';

  it('ZIP d\'export valide → 200 + Content-Disposition attachment + contenu', async () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'export-2026-11-18_2026-11-25-165022.zip'), 'ZIPDATA');
    const app = await boot(makeCtx({ archiveDir: dir }), admin);
    const res = await app.inject({ method: 'GET', url: '/api/influxdb/actions/download?file=export-2026-11-18_2026-11-25-165022.zip' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/zip');
    expect(res.headers['content-disposition']).toBe('attachment; filename="export-2026-11-18_2026-11-25-165022.zip"');
    expect(res.payload).toBe('ZIPDATA');
    await app.close();
  });

  it('CSV single valide → 200 + content-type csv', async () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'export-node_metrics-2026-11-24_2026-11-25.csv'), 'a,b\n1,2\n');
    const app = await boot(makeCtx({ archiveDir: dir }), admin);
    const res = await app.inject({ method: 'GET', url: '/api/influxdb/actions/download?file=export-node_metrics-2026-11-24_2026-11-25.csv' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.payload).toBe('a,b\n1,2\n');
    await app.close();
  });

  it('path traversal (slash) → 400 bad-file', async () => {
    const app = await boot(makeCtx({ archiveDir: dir }), admin);
    const res = await app.inject({ method: 'GET', url: '/api/influxdb/actions/download?file=../etc/passwd.zip' });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('bad-file');
    await app.close();
  });

  it('nom sans pattern export- → 400 bad-file', async () => {
    const app = await boot(makeCtx({ archiveDir: dir }), admin);
    const res = await app.inject({ method: 'GET', url: '/api/influxdb/actions/download?file=node_metrics-2026-11-24.csv' });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('bad-file');
    await app.close();
  });

  it('fichier absent → 404 file-not-found', async () => {
    const app = await boot(makeCtx({ archiveDir: dir }), admin);
    const res = await app.inject({ method: 'GET', url: '/api/influxdb/actions/download?file=export-2026-01-01_2026-01-02-000000.zip' });
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('file-not-found');
    await app.close();
  });

  it('archiver absent → 503 archiver-missing', async () => {
    const ctx = makeCtx({ archiveDir: dir });
    delete (ctx as { archiver?: unknown }).archiver;
    const app = await boot(ctx, admin);
    const res = await app.inject({ method: 'GET', url: '/api/influxdb/actions/download?file=export-a_b.zip' });
    expect(res.statusCode).toBe(503);
    expect(res.json().code).toBe('archiver-missing');
    await app.close();
  });

  it('ZIP de sauvegarde valide → 200 (dossier de sauvegardes)', async () => {
    const backupDir = '/tmp/prox4u-influx-backup-download-test';
    mkdirSync(backupDir, { recursive: true });
    writeFileSync(path.join(backupDir, 'backup-raw-2026-11-25-190000.zip'), 'BACKUPZIP');
    const app = await boot(makeCtx({ archiveDir: dir, backupDir }), admin);
    const res = await app.inject({ method: 'GET', url: '/api/influxdb/actions/download?file=backup-raw-2026-11-25-190000.zip' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/zip');
    expect(res.headers['content-disposition']).toBe('attachment; filename="backup-raw-2026-11-25-190000.zip"');
    expect(res.payload).toBe('BACKUPZIP');
    await app.close();
  });

  it('streaming (lot 20.2) : octets identiques (sha256) sur fichier binaire 300 Ko', async () => {
    const backupDir = '/tmp/prox4u-influx-backup-download-stream-test';
    mkdirSync(backupDir, { recursive: true });
    // Octets pseudo-aléatoires déterministes (300 Ko → plusieurs morceaux de stream).
    const bytes = Buffer.from(Array.from({ length: 300_000 }, (_, i) => (i * 7919 + 13) % 256));
    writeFileSync(path.join(backupDir, 'backup-raw-2026-12-18-120000.zip'), bytes);
    const app = await boot(makeCtx({ archiveDir: dir, backupDir }), admin);
    // VRAI serveur HTTP : light-my-request (app.inject) TRONQUE les streams
    // (artefact mesuré : 282 422/300 000 octets), alors que le vrai HTTP pipe
    // le stream intégralement — c'est le comportement production à couvrir.
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    const res = await fetch(`http://127.0.0.1:${port}/api/influxdb/actions/download?file=backup-raw-2026-12-18-120000.zip`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/zip');
    const payload = Buffer.from(await res.arrayBuffer());
    expect(payload.length).toBe(300_000);
    expect(createHash('sha256').update(payload).digest('hex'))
      .toBe(createHash('sha256').update(bytes).digest('hex'));
    await app.close();
  });

  it('sauvegarde .csv (pattern zip uniquement) → 400 bad-file', async () => {
    const app = await boot(makeCtx({ archiveDir: dir }), admin);
    const res = await app.inject({ method: 'GET', url: '/api/influxdb/actions/download?file=backup-raw.csv' });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('bad-file');
    await app.close();
  });

  it('sauvegarde absente → 404 file-not-found', async () => {
    const app = await boot(makeCtx({ archiveDir: dir }), admin);
    const res = await app.inject({ method: 'GET', url: '/api/influxdb/actions/download?file=backup-raw-2020-01-01-000000.zip' });
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('file-not-found');
    await app.close();
  });
});
