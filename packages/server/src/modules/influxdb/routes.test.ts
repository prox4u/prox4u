import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { AppContext } from '../../core/poller.js';
import type { Role } from '@prox4u/shared';
import { JsonTaskStore, TERMINAL_STATUSES, type SystemTask } from '../../core/task-store.js';
import { TaskRunner } from '../../core/task-runner.js';
import { LocalArtifactStore } from '../../core/artifact-store.js';
import { registerInfluxDbRoutes, TASK_WAIT } from './routes.js';
import { registerInfluxDbTasks, influxTaskAuditHook } from './tasks.js';
import { resetDockerProbeCache } from './repair.js';

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

// ---------- Chantier 30 : docker MOCKÉ ------------------------------------------------
//
// Le socle tâches est RÉEL (makeCtx) → les handlers `influxdb.restart|repair`
// spawneraient le docker RÉEL de cette machine (INTERDIT : le conteneur
// d'InfluxDB du labo ne doit jamais être redémarré par un test). `spawn` est
// donc mocké pour tout le fichier : réponse par clé (jointure des argv), défaut
// « pas de réponse » (échec explicite plutôt qu'un hang).

interface DockerResp {
  code: number;
  stdout?: string;
  stderr?: string;
}

const dockerState = vi.hoisted(() => ({
  responses: new Map<string, DockerResp>(),
  calls: [] as string[][],
}));

vi.mock('node:child_process', () => ({
  spawn: (...args: unknown[]) => {
    const argv = (args[1] ?? []) as string[];
    dockerState.calls.push(argv);
    const key = argv.join(' ');
    const resp = dockerState.responses.get(key) ?? dockerState.responses.get('*') ?? { code: 1, stderr: `mock: pas de réponse pour « ${key} »` };
    const stdoutCbs: Array<(d: Buffer) => void> = [];
    const stderrCbs: Array<(d: Buffer) => void> = [];
    const closeCbs: Array<(code: number | null) => void> = [];
    const child = {
      stdout: { on: (_ev: string, cb: (d: Buffer) => void) => stdoutCbs.push(cb) },
      stderr: { on: (_ev: string, cb: (d: Buffer) => void) => stderrCbs.push(cb) },
      on: (ev: string, cb: (...a: never[]) => void) => {
        if (ev === 'close') closeCbs.push(cb as (code: number | null) => void);
      },
      kill: () => undefined,
    };
    // Réponse asynchrone (microtasks — comme un vrai processus).
    queueMicrotask(() => {
      if (resp.stdout) for (const cb of stdoutCbs) cb(Buffer.from(resp.stdout));
      if (resp.stderr) for (const cb of stderrCbs) cb(Buffer.from(resp.stderr));
      for (const cb of closeCbs) cb(resp.code);
    });
    return child;
  },
}));

const PROBE_KEY = 'version --format {{.Server.Version}}';
const INSPECT_KEY = 'inspect prox4u-influxdb --format {{json .State}}';
const LOGS_500_KEY = 'logs --tail 500 prox4u-influxdb';

/**
 * Chantier 30 : racine DEDIÉE — data-dir + frère `influx-quarantine` uniques
 * (évite toute collision avec repair.test.ts sur /tmp/influx-quarantine en
 * exécution parallèle des fichiers de tests).
 */
const REPAIR_ROOT = mkdtempSync(path.join(tmpdir(), 'influxdb-repair-routes-'));
const REPAIR_DATA_DIR = path.join(REPAIR_ROOT, 'data');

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
  /** lignes renvoyées par querySql PAR fenêtre (losses — INF-B/B2) */
  lossesRows?: Partial<Record<'24h' | '7d' | '30d', Array<Record<string, string | number | null>>>>;
  lossesError?: Error;
  /** schéma renvoyé par tableSchema (explore — INF-B/B5) ; null par défaut */
  schema?: { time: string; tags: string[]; fields: Array<{ name: string; type: string }> } | null;
  /** lignes de stats (count/min/max) de l'explorateur (INF-B/B5) */
  statsRows?: Array<Record<string, string | number | null>>;
  /** lignes d'aperçu (LIMIT 50) de l'explorateur (INF-B/B5) */
  previewRows?: Array<Record<string, string | number | null>>;
  /** texte brut de /metrics (ressources — INF-B/B6) ; absent = null */
  metricsText?: string;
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
  /** résultat de archiver.restoreBackup (mock) — SUPerset INF-D possible */
  restoreResult?: {
    db: string;
    tables: Array<{ table: string; rows: number; written: number; skipped: number }>;
    /** INF-D (plan 53) — champs rapport ajoutés (relais de la réponse). */
    target?: string;
    dryRun?: boolean;
    warnings?: string[];
    /** INF-F (plan 55 — D1) — instance d'écriture effective (relais de la réponse). */
    instance?: string | null;
  };
  /** erreur levée par archiver.restoreBackup (mock) */
  restoreError?: Error;
  /** archiver.backupDatabase BLOQUE jusqu'à l'abort du signal (tests annulation/busy) */
  hangBackup?: boolean;
  /** ne pas câbler le socle tâches (tests 503 runner-missing, rôle edge) */
  noTasks?: boolean;
  /** chantier 30 : dossier de données hôte d'InfluxDB (scan WAL — temporaire vide par défaut) */
  dataDir?: string;
  /** chantier 30 : nom du conteneur docker (sonde/diagnostic réparation) */
  containerName?: string;
  /** INF-E (plan 54 — D4/D5) : config store factice pour les tests de chaîne post-sauvegarde */
  backupCfg?: import('../../core/influx-auto-backup.js').InfluxBackupConfig;
  /** 69 W3 — ids de shards montés (routeur factice : liste + cible). */
  shardIds?: string[];
}

function makeCtx(over: MockOpts = {}): AppContext {
  const enabled = over.enabled ?? true;
  const querySql = vi.fn(async (_db?: string, sql?: string) => {
    // INF-B/B2 — requêtes de pertes : lignes par fenêtre (détectées via l'INTERVAL
    // du SQL). Les tests history ne posent pas `lossesRows` → chemin inchangé.
    if (over.lossesError) throw over.lossesError;
    if (over.lossesRows && sql) {
      if (sql.includes("'24 hours'")) return over.lossesRows['24h'] ?? [];
      if (sql.includes("'7 days'")) return over.lossesRows['7d'] ?? [];
      if (sql.includes("'30 days'")) return over.lossesRows['30d'] ?? [];
    }
    // INF-B/B5 — explorateur : stats (count/min/max) puis aperçu (LIMIT 50).
    if (sql && sql.includes('count() AS n')) return over.statsRows ?? [];
    if (sql && sql.includes('LIMIT 50')) return over.previewRows ?? [];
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
        // Chantier 30 : repair-status/restart/repair (spawn docker MOCKÉ en tête
        // de fichier — aucune opération réelle ; data-dir temporaire vide).
        containerName: over.containerName ?? 'prox4u-influxdb',
        dataDir: over.dataDir ?? REPAIR_DATA_DIR,
        // Chantier 31 : mode docker par défaut (argv inchangés) — les modes
        // systemd/ssh/k8s sont couverts par runtime.test.ts.
        deployMode: 'docker',
        systemdUnit: 'influxdb3',
        sshTarget: '',
        sshKey: '',
        k8sPod: '',
        k8sNamespace: '',
        backupIntervalHours: 24,
        backupKeepPerDb: 7,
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
      // INF-B/B5 — explorateur : schéma de table (information_schema).
      tableSchema: vi.fn(async () => over.schema ?? null),
      // INF-B/B6 — ressources : /metrics Prometheus (texte brut, null = indispo).
      getMetrics: vi.fn(async () => over.metricsText ?? null),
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
      backupDatabase: vi.fn(async (_db: string, opts?: { signal?: AbortSignal }) => {
        // hangBackup : bloque JUSQUÀ l'abort (tests annulation/busy/504) — pas
        // de timer (une promesse non résolue ne retient pas la boucle d'événements).
        if (over.hangBackup) {
          await new Promise<void>((_resolve, reject) => {
            opts?.signal?.addEventListener(
              'abort',
              () => reject(new Error('sauvegarde annulée')),
              { once: true },
            );
          });
        }
        return over.backupResult ?? { file: 'backup-raw-2026-11-25-190000.zip', tables: [{ table: 'node_metrics', rows: 5 }], totalRows: 5 };
      }),
      listBackups: () => over.backups ?? [],
      restoreBackup: vi.fn(async () => {
        if (over.restoreError) throw over.restoreError;
        return over.restoreResult ?? { db: 'raw', tables: [{ table: 'node_metrics', rows: 5, written: 5, skipped: 0 }] };
      }),
      // INF-E (plan 54) — rétention D3b + chaîne post-succès D4/D5 (mocks).
      pruneGroup: vi.fn(() => ({ deleted: [], kept: 0 })),
      verifyBackup: vi.fn(async () => ({ ok: true, sha256Match: true, rowsManifest: 5, rowsActual: 5 })),
      copyBackup: vi.fn(async () => ({ ok: true as const })),
      updateBackupCompanion: vi.fn(),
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
  // INF-E (plan 54 — D4/D5) : store de config factice (chaîne post-sauvegarde).
  if (over.backupCfg) {
    (ctx as { influxBackupStore?: unknown }).influxBackupStore = { get: () => over.backupCfg };
  }
  // Lot 20.4 : socle tâches RÉEL (store tmpdir + runner démarré + artefacts
  // tmpdir) — les actions legacy passent désormais par une tâche (submitAndWait),
  // comme en production. `noTasks` : tests 503 runner-missing (rôle edge).
  if (!over.noTasks) {
    const taskDir = mkdtempSync(path.join(tmpdir(), 'influx-tasks-'));
    ctx.tasks = JsonTaskStore.create(path.join(taskDir, 'tasks'), logger);
    ctx.artifacts = new LocalArtifactStore(path.join(taskDir, 'artifacts'), logger);
    ctx.tasksRunner = new TaskRunner(ctx.tasks, { logger });
    registerInfluxDbTasks(ctx);
    ctx.tasksRunner.start();
  }
  // 69 W3 — routeur de shards factice (ids connus ; cible = client global).
  if (over.shardIds) {
    const ids = over.shardIds;
    (ctx as { influxShards?: unknown }).influxShards = {
      shardEndpointIds: () => ids,
      forEndpoint: (id?: string) => (ids.includes(id ?? '') ? ctx.influx : ctx.influx),
      allWithIds: () => ids.map((id) => ({ client: ctx.influx, endpointId: id })),
      hasShards: () => true,
      reload: () => {},
    };
  }
  (ctx as unknown as { __querySql: ReturnType<typeof vi.fn> }).__querySql = querySql;
  return ctx;
}

async function boot(
  ctx: AppContext,
  authUser?: { id: string; username: string; role: Role; groupIds: string[] },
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

const admin = { id: 'u1', username: 'admin', role: 'admin' as Role, groupIds: [] };
const userAdmin = { id: 'u2', username: 'user-admin', role: 'user' as Role, groupIds: ['g-admin'] };
const userOther = { id: 'u3', username: 'user-other', role: 'user' as Role, groupIds: ['g-other'] };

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
  it('day : points mappés (t unix, valeurs numériques, série lots en échec), source=influx', async () => {
    const rows = [
      { t: '2026-11-23T10:00:00Z', queue_depth: 5, dropped_total: 0, query_ms: 10, enqueued_total: 100, failed_batches_total: 0 },
      { t: '2026-11-23T10:05:00Z', queue_depth: 7, dropped_total: 2, query_ms: 20, enqueued_total: 200, failed_batches_total: 1 },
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
      failedBatches: 0,
    });
    expect(body.points[1].queueDepth).toBe(7);
    expect(body.points[1].failedBatches).toBe(1);
    await app.close();
  });

  it('B3 : trou de data → buckets manquants comblés à NULL (santé inconnue, jamais un faux 0)', async () => {
    const rows = [
      { t: '2026-11-23T10:00:00Z', queue_depth: 5, dropped_total: 0, query_ms: 10, enqueued_total: 100, failed_batches_total: 0 },
      { t: '2026-11-23T10:15:00Z', queue_depth: 7, dropped_total: 2, query_ms: 20, enqueued_total: 200, failed_batches_total: 1 },
    ];
    const ctx = makeCtx({ historyRows: rows });
    const app = await boot(ctx, admin);
    const res = await app.inject({ method: 'GET', url: '/api/influxdb/history?range=day' });
    const body = res.json();
    expect(body.source).toBe('influx');
    expect(body.points).toHaveLength(4); // 10:00 · 10:05 · 10:10 · 10:15
    expect(body.points[1]).toEqual({
      t: Math.floor(Date.parse('2026-11-23T10:05:00Z') / 1000),
      queueDepth: null,
      dropped: null,
      queryMs: null,
      enqueued: null,
      failedBatches: null,
    });
    expect(body.points[2].queueDepth).toBe(null);
    expect(body.points[2].failedBatches).toBe(null);
    expect(body.points[3].queueDepth).toBe(7); // dernier point réel conservé
    expect(body.points[3].failedBatches).toBe(1);
    await app.close();
  });

  it('B3 : colonne failed_batches_total absente (ligne ancienne donnée) → null, le reste mappé', async () => {
    const rows = [{ t: '2026-11-23T10:00:00Z', queue_depth: 5, dropped_total: 0, query_ms: 10, enqueued_total: 100 }];
    const ctx = makeCtx({ historyRows: rows });
    const app = await boot(ctx, admin);
    const res = await app.inject({ method: 'GET', url: '/api/influxdb/history?range=day' });
    const body = res.json();
    expect(body.points[0].failedBatches).toBe(null);
    expect(body.points[0].queueDepth).toBe(5);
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

describe('GET /api/influxdb/losses (INF-B/B2 — pertes fenêtrées influxdb_self)', () => {
  it('InfluxDB activé → fenêtres calculées (deltas de cumulés) + sinceStartup, source=influx', async () => {
    const ctx = makeCtx({
      lossesRows: {
        '24h': [
          { t: '2026-11-23T10:00:00Z', dropped: 0, failed_batches: 0, flushed: 100 },
          { t: '2026-11-23T10:05:00Z', dropped: 2, failed_batches: 1, flushed: 250 },
        ],
        '7d': [
          { t: '2026-11-17T10:00:00Z', dropped: 0, failed_batches: 0, flushed: 10 },
          { t: '2026-11-23T10:00:00Z', dropped: 2, failed_batches: 1, flushed: 300 },
        ],
        '30d': [],
      },
    });
    const app = await boot(ctx, admin);
    const res = await app.inject({ method: 'GET', url: '/api/influxdb/losses' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.source).toBe('influx');
    // sinceStartup = mémoire du processus (writeStats du mock : flushed 97, dropped 0).
    expect(body.sinceStartup).toEqual({ dropped: 0, failedBatches: 0, flushed: 97 });
    expect(body.windows['24h']).toEqual({ dropped: 2, failedBatches: 1, flushed: 150, resets: 0, samples: 2 });
    expect(body.windows['7d']).toEqual({ dropped: 2, failedBatches: 1, flushed: 290, resets: 0, samples: 2 });
    expect(body.windows['30d']).toEqual({ dropped: 0, failedBatches: 0, flushed: 0, resets: 0, samples: 0 });
    await app.close();
  });

  it('baisse de compteur dans la fenêtre (redémarrage) → resets compté, pertes de la transition à 0', async () => {
    const ctx = makeCtx({
      lossesRows: {
        '24h': [
          { t: '2026-11-23T10:00:00Z', dropped: 10, failed_batches: 0, flushed: 0 },
          { t: '2026-11-23T10:05:00Z', dropped: 3, failed_batches: 0, flushed: 0 },
        ],
      },
    });
    const app = await boot(ctx, admin);
    const body = (await app.inject({ method: 'GET', url: '/api/influxdb/losses' })).json();
    expect(body.windows['24h'].resets).toBe(1);
    expect(body.windows['24h'].dropped).toBe(0);
    await app.close();
  });

  it('fenêtres sans aucune ligne → source=empty (fenêtres zéro, sinceStartup conservé)', async () => {
    const ctx = makeCtx({ lossesRows: {} });
    const app = await boot(ctx, admin);
    const body = (await app.inject({ method: 'GET', url: '/api/influxdb/losses' })).json();
    expect(body.source).toBe('empty');
    expect(body.windows['24h']).toEqual({ dropped: 0, failedBatches: 0, flushed: 0, resets: 0, samples: 0 });
    expect(body.sinceStartup).toEqual({ dropped: 0, failedBatches: 0, flushed: 97 });
    await app.close();
  });

  it('erreur SQL (table absente / InfluxDB down) → source=empty, jamais de 500', async () => {
    const ctx = makeCtx({ lossesError: new Error('cannot find table influxdb_self') });
    const app = await boot(ctx, admin);
    const res = await app.inject({ method: 'GET', url: '/api/influxdb/losses' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.source).toBe('empty');
    expect(body.windows['30d'].samples).toBe(0);
    await app.close();
  });

  it('InfluxDB désactivé → source=disabled, sinceStartup présent (compteurs mémoire)', async () => {
    const ctx = makeCtx({ enabled: false });
    const app = await boot(ctx, admin);
    const body = (await app.inject({ method: 'GET', url: '/api/influxdb/losses' })).json();
    expect(body.source).toBe('disabled');
    expect(body.sinceStartup).toEqual({ dropped: 0, failedBatches: 0, flushed: 97 });
    await app.close();
  });

  it('cache 5 min : le 2ᵉ appel ne re-query pas (3 fenêtres = 3 requêtes, pas 6)', async () => {
    const ctx = makeCtx({ lossesRows: { '24h': [{ t: '2026-11-23T10:00:00Z', dropped: 0, failed_batches: 0, flushed: 1 }] } });
    const app = await boot(ctx, admin);
    await app.inject({ method: 'GET', url: '/api/influxdb/losses' });
    await app.inject({ method: 'GET', url: '/api/influxdb/losses' });
    const qs = (ctx as unknown as { __querySql: ReturnType<typeof vi.fn> }).__querySql;
    expect(qs).toHaveBeenCalledTimes(3);
    await app.close();
  });
});

describe('GET /api/influxdb/explore (INF-B/B5 — explorateur des bases)', () => {
  it('tables + schéma + stats (count/min/max) mappés, db par défaut = raw', async () => {
    const ctx = makeCtx({
      tables: ['node_metrics'],
      schema: { time: 'time', tags: ['node'], fields: [{ name: 'usage', type: 'float64' }] },
      statsRows: [{ n: 42, first_time: '2026-11-23T10:00:00Z', last_time: '2026-11-23T10:05:00Z' }],
    });
    const app = await boot(ctx, admin);
    const res = await app.inject({ method: 'GET', url: '/api/influxdb/explore' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.db).toBe('raw');
    expect(body.tables).toHaveLength(1);
    expect(body.tables[0]).toEqual({
      name: 'node_metrics',
      tags: ['node'],
      fields: [{ name: 'usage', type: 'float64' }],
      rowCount: 42,
      firstAt: Math.floor(Date.parse('2026-11-23T10:00:00Z') / 1000),
      lastAt: Math.floor(Date.parse('2026-11-23T10:05:00Z') / 1000),
    });
    expect(typeof body.fetchedAt).toBe('number');
    await app.close();
  });

  it('table vide → rowCount 0 mais firstAt/lastAt null (honnête)', async () => {
    const ctx = makeCtx({ tables: ['empty_t'], schema: null, statsRows: [{ n: 0, first_time: null, last_time: null }] });
    const app = await boot(ctx, admin);
    const body = (await app.inject({ method: 'GET', url: '/api/influxdb/explore?db=raw' })).json();
    expect(body.tables[0].rowCount).toBe(0);
    expect(body.tables[0].firstAt).toBe(null);
    expect(body.tables[0].tags).toEqual([]);
    await app.close();
  });

  it('schéma et stats en échec → tags/fields vides, stats null (jamais un faux 0, jamais de 500)', async () => {
    const ctx = makeCtx({ tables: ['bad_t'], schema: null });
    // stats KO : querySql lève sur les requêtes de stats.
    const qs = (ctx as unknown as { __querySql: ReturnType<typeof vi.fn> }).__querySql;
    qs.mockImplementation(async () => {
      throw new Error('table inexistante');
    });
    const app = await boot(ctx, admin);
    const res = await app.inject({ method: 'GET', url: '/api/influxdb/explore?db=raw' });
    expect(res.statusCode).toBe(200);
    expect(res.json().tables[0]).toEqual({ name: 'bad_t', tags: [], fields: [], rowCount: null, firstAt: null, lastAt: null });
    await app.close();
  });

  it('db invalide → 400', async () => {
    const ctx = makeCtx({ tables: [] });
    const app = await boot(ctx, admin);
    const res = await app.inject({ method: 'GET', url: '/api/influxdb/explore?db=bad%27db' });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it('InfluxDB désactivé → tables vides (pas de crash)', async () => {
    const ctx = makeCtx({ enabled: false });
    const app = await boot(ctx, admin);
    const body = (await app.inject({ method: 'GET', url: '/api/influxdb/explore?db=raw' })).json();
    expect(body.tables).toEqual([]);
    await app.close();
  });

  it('cache 15 min : le 2ᵉ appel ne re-queue pas les stats', async () => {
    const ctx = makeCtx({
      tables: ['t1', 't2'],
      schema: null,
      statsRows: [{ n: 1, first_time: null, last_time: null }],
    });
    const app = await boot(ctx, admin);
    await app.inject({ method: 'GET', url: '/api/influxdb/explore?db=raw' });
    await app.inject({ method: 'GET', url: '/api/influxdb/explore?db=raw' });
    const qs = (ctx as unknown as { __querySql: ReturnType<typeof vi.fn> }).__querySql;
    expect(qs).toHaveBeenCalledTimes(2); // 1 stats par table, puis cache
    await app.close();
  });
});

describe('GET /api/influxdb/explore/preview (INF-B/B5 — 50 dernières lignes)', () => {
  it('lignes + colonnes + chaîne tronquée à 200 caractères, truncated=false', async () => {
    const long = 'x'.repeat(250);
    const ctx = makeCtx({
      previewRows: [{ time: '2026-11-23T10:00:00Z', node: 'proxmox', label: long }],
    });
    const app = await boot(ctx, admin);
    const res = await app.inject({ method: 'GET', url: '/api/influxdb/explore/preview?db=raw&table=node_metrics' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.columns).toEqual(['time', 'node', 'label']);
    expect(body.rows).toHaveLength(1);
    expect(body.rows[0][2]).toBe(`${'x'.repeat(200)}…`);
    expect(body.truncated).toBe(false);
    await app.close();
  });

  it('exactement 50 lignes → truncated=true (il peut y en avoir davantage)', async () => {
    const rows = Array.from({ length: 50 }, (_, i) => ({ time: `t${i}`, v: i }));
    const ctx = makeCtx({ previewRows: rows });
    const app = await boot(ctx, admin);
    const body = (await app.inject({ method: 'GET', url: '/api/influxdb/explore/preview?db=raw&table=t1' })).json();
    expect(body.rows).toHaveLength(50);
    expect(body.truncated).toBe(true);
    await app.close();
  });

  it('table/db invalides → 400 ; erreur SQL → 502 ; désactivé → 503', async () => {
    const ctx = makeCtx({ previewRows: [] });
    const app = await boot(ctx, admin);
    expect((await app.inject({ method: 'GET', url: '/api/influxdb/explore/preview?db=raw&table=bad%27t' })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/api/influxdb/explore/preview?db=raw&table=t1' })).statusCode).toBe(200);
    await app.close();

    const ctxErr = makeCtx({ previewRows: [] });
    const qsErr = (ctxErr as unknown as { __querySql: ReturnType<typeof vi.fn> }).__querySql;
    qsErr.mockImplementation(async () => {
      throw new Error('boom');
    });
    const appErr = await boot(ctxErr, admin);
    expect((await appErr.inject({ method: 'GET', url: '/api/influxdb/explore/preview?db=raw&table=t1' })).statusCode).toBe(502);
    await appErr.close();

    const ctxOff = makeCtx({ enabled: false });
    const appOff = await boot(ctxOff, admin);
    expect((await appOff.inject({ method: 'GET', url: '/api/influxdb/explore/preview?db=raw&table=t1' })).statusCode).toBe(503);
    await appOff.close();
  });
});

describe('GET /api/influxdb/resources (INF-B/B6 — /metrics Prometheus)', () => {
  const LAB_METRICS = [
    'datafusion_mem_pool_bytes{state="limit"} 3052863488',
    'datafusion_mem_pool_bytes{state="reserved"} 0',
    'influxdb3_parquet_cache_access_total{status="cached"} 100',
    'influxdb3_parquet_cache_access_total{status="miss"} 300',
    'influxdb3_parquet_cache_size_bytes 50515253',
    'influxdb3_parquet_cache_size_number_of_files 2981',
    'influxdb3_write_bytes_total 866126944',
    'influxdb3_write_lines_total 3874198',
    'influxdb3_write_lines_rejected_total 0',
  ].join('\n');

  it('/metrics dispo → valeurs parsées + hit rate 0.25, available=true', async () => {
    const ctx = makeCtx({ metricsText: LAB_METRICS });
    const app = await boot(ctx, admin);
    const res = await app.inject({ method: 'GET', url: '/api/influxdb/resources' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.available).toBe(true);
    expect(body.memPoolLimitBytes).toBe(3052863488);
    expect(body.parquetCacheBytes).toBe(50515253);
    expect(body.parquetCacheHitRate).toBeCloseTo(0.25, 6);
    expect(body.writeLinesTotal).toBe(3874198);
    await app.close();
  });

  it('/metrics null (absent/injoignable) → available:false, tout null', async () => {
    const ctx = makeCtx({});
    const app = await boot(ctx, admin);
    const body = (await app.inject({ method: 'GET', url: '/api/influxdb/resources' })).json();
    expect(body.available).toBe(false);
    expect(body.memPoolLimitBytes).toBe(null);
    expect(body.parquetCacheHitRate).toBe(null);
    await app.close();
  });

  it('InfluxDB désactivé → available:false (pas d’appel /metrics)', async () => {
    const ctx = makeCtx({ enabled: false, metricsText: LAB_METRICS });
    const app = await boot(ctx, admin);
    const body = (await app.inject({ method: 'GET', url: '/api/influxdb/resources' })).json();
    expect(body.available).toBe(false);
    const gm = (ctx.influx as unknown as { getMetrics: ReturnType<typeof vi.fn> }).getMetrics;
    expect(gm).not.toHaveBeenCalled();
    await app.close();
  });

  it('cache 60 s : le 2ᵉ appel ne re-fetch pas /metrics', async () => {
    const ctx = makeCtx({ metricsText: LAB_METRICS });
    const app = await boot(ctx, admin);
    await app.inject({ method: 'GET', url: '/api/influxdb/resources' });
    await app.inject({ method: 'GET', url: '/api/influxdb/resources' });
    const gm = (ctx.influx as unknown as { getMetrics: ReturnType<typeof vi.fn> }).getMetrics;
    expect(gm).toHaveBeenCalledTimes(1);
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
    // Lot 20.4 : le fichier vient du builder (mock = fichier tmpdir réel).
    const build = (ctx.archiver as unknown as { buildTablesZip: ReturnType<typeof vi.fn> }).buildTablesZip;
    const built = (await build.mock.results[0].value) as { file: string };
    expect(res.json()).toEqual({
      ok: true,
      file: built.file,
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
    const ctx = makeCtx();
    const app = await boot(ctx, admin);
    const res = await app.inject({
      method: 'POST', url: '/api/influxdb/actions/export',
      payload: { table: 'node_metrics', from: 1000, to: 2000 },
    });
    expect(res.statusCode).toBe(200);
    const build = (ctx.archiver as unknown as { buildTablesZip: ReturnType<typeof vi.fn> }).buildTablesZip;
    const built = (await build.mock.results[0].value) as { file: string };
    expect(res.json()).toEqual({
      ok: true,
      file: built.file,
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
    // Lot 20.4 : le 5ᵉ argument (opts signal/onTable) est ajouté par le handler.
    expect(build.mock.calls[0].slice(0, 4)).toEqual([['node_metrics', 'vm_metrics'], 1000, 2000, 'csv']);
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
    expect(build.mock.calls[0].slice(0, 4)).toEqual([['node_metrics'], 1000, 2000, 'parquet']);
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
      payload: { db: 'consolidated', retention: '2y', force: true },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, db: 'consolidated', retention: '2y', backup: null });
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
      payload: { db: 'consolidated', force: true },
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
    const res = await app.inject({ method: 'POST', url: '/api/influxdb/actions/database/drop', payload: { db: 'raw', force: true } });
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
    const res = await app.inject({ method: 'POST', url: '/api/influxdb/actions/database/drop', payload: { db: 'raw', backup: true, force: true } });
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
    const res = await app.inject({ method: 'POST', url: '/api/influxdb/actions/database/drop', payload: { db: 'raw', backup: true, force: true } });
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
    // Lot 20.4 : appelé par le handler de tâche avec { signal, onTable }.
    expect(backup.mock.calls[0][0]).toBe('raw');
    expect(backup.mock.calls[0][1]).toEqual(expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect((ctx.auth.audit.append as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(
      { id: 'u1', username: 'tester' }, 'influxdb.action', 'database/backup',
      { db: 'raw', file: 'backup-raw-2026-11-25-190000.zip', tables: 1, rows: 5 },
    );
    await app.close();
  });

  it('69 W3 — shard add-only : inconnu → 400 ; connu → tâche ciblée (endpointId)', async () => {
    const ctx = makeCtx({ shardIds: ['ep-a'] });
    const app = await boot(ctx, admin);
    const bad = await app.inject({ method: 'POST', url: '/api/influxdb/actions/database/backup', payload: { db: 'raw', shard: 'nope' } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toMatchObject({ code: 'unknown-instance' });
    const ok = await app.inject({ method: 'POST', url: '/api/influxdb/actions/database/backup', payload: { db: 'raw', shard: 'ep-a' } });
    expect(ok.statusCode).toBe(200);
    const backup = (ctx.archiver as unknown as { backupDatabase: ReturnType<typeof vi.fn> }).backupDatabase;
    expect(backup.mock.calls[0][1]).toEqual(expect.objectContaining({ endpointId: 'ep-a' }));
    // recreate/drop : même garde (id inconnu → 400 avant toute écriture).
    for (const [url, payload] of [
      ['database/recreate', { db: 'raw', backup: false, force: true, shard: 'nope' }],
      ['database/drop', { db: 'raw', backup: true, force: true, shard: 'nope' }],
      ['table/drop', { db: 'raw', table: 'node_metrics', backup: true, shard: 'nope' }],
    ] as const) {
      const res = await app.inject({ method: 'POST', url: `/api/influxdb/actions/${url}`, payload });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: 'unknown-instance' });
    }
    // drop ciblé : pré-sauvegarde + drop sur le client de la cible.
    const dropOk = await app.inject({ method: 'POST', url: '/api/influxdb/actions/database/drop', payload: { db: 'raw', backup: true, force: true, shard: 'ep-a' } });
    expect(dropOk.statusCode).toBe(200);
    expect(backup.mock.calls[backup.mock.calls.length - 1][1]).toEqual(expect.objectContaining({ endpointId: 'ep-a' }));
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
    // Lot 20.4 : appelé par le handler de tâche avec { signal }.
    expect(restore.mock.calls[0][0]).toBe('backup-raw-2026-11-25-190000.zip');
    expect(restore.mock.calls[0][1]).toEqual(expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect((ctx.auth.audit.append as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(
      { id: 'u1', username: 'tester' }, 'influxdb.action', 'database/restore',
      { file: 'backup-raw-2026-11-25-190000.zip', db: 'raw', tables: 1, rows: 5 },
    );
    await app.close();
  });

  // INF-F (plan 55 — D1, recette) : l'instance d'écriture EFFECTIVE du rapport
  // doit voyager dans la réponse HTTP (sinon le dialogue web retombait sur
  // « Instance globale » quelle que soit la cible routée par le manifeste).
  it('database/restore : réponse transmet instance (shard / globale null)', async () => {
    const ctx = makeCtx({ restoreResult: { db: 'consolidated', tables: [], instance: 'clusterproxmox' } });
    const app = await boot(ctx, admin);
    const res = await app.inject({
      method: 'POST', url: '/api/influxdb/actions/database/restore',
      payload: { file: 'backup-clusterproxmox-consolidated-2026-12-28-183842.zip', dryRun: true },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().instance).toBe('clusterproxmox');
    await app.close();
    const ctx2 = makeCtx({ restoreResult: { db: 'consolidated', tables: [], instance: null } });
    const app2 = await boot(ctx2, admin);
    const res2 = await app2.inject({
      method: 'POST', url: '/api/influxdb/actions/database/restore',
      payload: { file: 'backup-consolidated-2026-12-28-182540.zip' },
    });
    expect(res2.statusCode).toBe(200);
    expect(res2.json().instance).toBeNull();
    await app2.close();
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

  // ---- INF-D (plan 53) — restauration maîtrisée : options de la route. ----

  it('INF-D restore : options invalides → 400 bad-options (target/targetDb/force/plage/tables)', async () => {
    const app = await boot(makeCtx(), admin);
    const file = 'backup-raw-2026-11-25-190000.zip';
    const badPayloads = [
      { file, target: 'shard' }, // cible inconnue
      { file, target: 'new-db' }, // new-db sans targetDb
      { file, target: 'new-db', targetDb: 'Upper' }, // targetDb invalide
      { file, target: 'replace' }, // replace sans force
      { file, from: 200, to: 100 }, // to <= from
      { file, tables: [] }, // tables vides
    ];
    for (const payload of badPayloads) {
      const res = await app.inject({ method: 'POST', url: '/api/influxdb/actions/database/restore', payload });
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe('bad-options');
    }
    await app.close();
  });

  it('INF-D restore : new-db avec targetDb existant → 409 db-exists (pré-check, aucune tâche)', async () => {
    const ctx = makeCtx(); // bases par défaut incluent « raw »
    const app = await boot(ctx, admin);
    const res = await app.inject({
      method: 'POST', url: '/api/influxdb/actions/database/restore',
      payload: { file: 'backup-raw-2026-11-25-190000.zip', target: 'new-db', targetDb: 'raw' },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('db-exists');
    const restore = (ctx.archiver as unknown as { restoreBackup: ReturnType<typeof vi.fn> }).restoreBackup;
    expect(restore).not.toHaveBeenCalled(); // échoue AVANT soumission
    await app.close();
  });

  it('INF-D restore : options valides → 200 + transmises à restoreBackup (target/targetDb)', async () => {
    const ctx = makeCtx({
      restoreResult: {
        db: 'restore_x',
        tables: [{ table: 'node_metrics', rows: 5, written: 5, skipped: 0 }],
        target: 'new-db',
        dryRun: false,
        warnings: [],
      },
    });
    const app = await boot(ctx, admin);
    const res = await app.inject({
      method: 'POST', url: '/api/influxdb/actions/database/restore',
      payload: { file: 'backup-raw-2026-11-25-190000.zip', target: 'new-db', targetDb: 'restore_x' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, db: 'restore_x', target: 'new-db' });
    const restore = (ctx.archiver as unknown as { restoreBackup: ReturnType<typeof vi.fn> }).restoreBackup;
    expect(restore.mock.calls[0][1]).toEqual(expect.objectContaining({ target: 'new-db', targetDb: 'restore_x' }));
    await app.close();
  });

  it('INF-D restore : dryRun → 200 + dryRun transmis + tracé dans l’audit', async () => {
    const ctx = makeCtx({
      restoreResult: {
        db: 'raw',
        tables: [{ table: 'node_metrics', rows: 5, written: 0, skipped: 0 }],
        target: 'original',
        dryRun: true,
        warnings: [],
      },
    });
    const app = await boot(ctx, admin);
    const res = await app.inject({
      method: 'POST', url: '/api/influxdb/actions/database/restore',
      payload: { file: 'backup-raw-2026-11-25-190000.zip', dryRun: true },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, dryRun: true });
    const restore = (ctx.archiver as unknown as { restoreBackup: ReturnType<typeof vi.fn> }).restoreBackup;
    expect(restore.mock.calls[0][1]).toEqual(expect.objectContaining({ dryRun: true }));
    // L'audit trace l'essai à blanc (champs conditionnels INF-D).
    expect((ctx.auth.audit.append as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(
      { id: 'u1', username: 'tester' }, 'influxdb.action', 'database/restore',
      expect.objectContaining({ dryRun: true }),
    );
    await app.close();
  });

  it('INF-D restore : table hors manifeste → 400 bad-table (liste blanche D2)', async () => {
    const app = await boot(makeCtx({ restoreError: new Error('table hors manifeste: inconnue') }), admin);
    const res = await app.inject({
      method: 'POST', url: '/api/influxdb/actions/database/restore',
      payload: { file: 'backup-raw-2026-11-25-190000.zip', tables: ['inconnue'] },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('bad-table');
    await app.close();
  });

  it('table/drop : ok + audit', async () => {
    const ctx = makeCtx({ tables: ['influxdb_self'] });
    const app = await boot(ctx, admin);
    const res = await app.inject({
      method: 'POST', url: '/api/influxdb/actions/table/drop',
      payload: { db: 'raw', table: 'influxdb_self' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, db: 'raw', table: 'influxdb_self', backup: null });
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

  // --- INF-C (plan 29) : garde-fous des actions destructives -----------------------

  it('INF-C table/drop : table inexistante → 404 table-not-found, dropTable non appelé', async () => {
    const ctx = makeCtx({ tables: ['autre'] });
    const app = await boot(ctx, admin);
    const res = await app.inject({
      method: 'POST', url: '/api/influxdb/actions/table/drop',
      payload: { db: 'raw', table: 'influxdb_self' },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('table-not-found');
    const drop = (ctx.influx as unknown as { dropTable: ReturnType<typeof vi.fn> }).dropTable;
    expect(drop).not.toHaveBeenCalled();
    await app.close();
  });

  it('INF-C table/drop : base inexistante → 404 db-not-found', async () => {
    const app = await boot(makeCtx({ databases: [{ name: 'consolidated', retention: null }] }), admin);
    const res = await app.inject({
      method: 'POST', url: '/api/influxdb/actions/table/drop',
      payload: { db: 'nope', table: 'x' },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('db-not-found');
    await app.close();
  });

  it('INF-C database/drop : base active sans force → 400 force-required, dropDatabase non appelé', async () => {
    const ctx = makeCtx();
    const app = await boot(ctx, admin);
    const res = await app.inject({ method: 'POST', url: '/api/influxdb/actions/database/drop', payload: { db: 'raw' } });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('force-required');
    const drop = (ctx.influx as unknown as { dropDatabase: ReturnType<typeof vi.fn> }).dropDatabase;
    expect(drop).not.toHaveBeenCalled();
    await app.close();
  });

  it('INF-C database/recreate : base active sans force → 400 force-required', async () => {
    const ctx = makeCtx();
    const app = await boot(ctx, admin);
    const res = await app.inject({
      method: 'POST', url: '/api/influxdb/actions/database/recreate',
      payload: { db: 'consolidated' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('force-required');
    const drop = (ctx.influx as unknown as { dropDatabase: ReturnType<typeof vi.fn> }).dropDatabase;
    expect(drop).not.toHaveBeenCalled();
    await app.close();
  });

  it('INF-C database/drop : base NON active → pas de force requis (garde-fou ciblé)', async () => {
    const ctx = makeCtx({ databases: [{ name: 'autre', retention: null }] });
    const app = await boot(ctx, admin);
    const res = await app.inject({ method: 'POST', url: '/api/influxdb/actions/database/drop', payload: { db: 'autre' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, db: 'autre', backup: null });
    await app.close();
  });

  it('INF-C : tâche en cours sur la même base → 409 busy (action destructive bloquée)', async () => {
    const ctx = makeCtx({ tables: ['influxdb_self'] });
    // Tâche active stubée (déterministe — le runner réel serait asynchrone).
    ctx.tasks = {
      activeTask: () => ({ id: 't1', kind: 'influxdb.backup', status: 'running', createdAt: '2026-12-20T00:00:00Z', params: { db: 'raw' } }),
    } as unknown as AppContext['tasks'];
    const app = await boot(ctx, admin);
    const res = await app.inject({
      method: 'POST', url: '/api/influxdb/actions/table/drop',
      payload: { db: 'raw', table: 'influxdb_self' },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('task-running');
    const drop = (ctx.influx as unknown as { dropTable: ReturnType<typeof vi.fn> }).dropTable;
    expect(drop).not.toHaveBeenCalled();
    await app.close();
  });

  it('INF-C database/recreate : backup=true → sauvegarde préalable (avant drop+create) + backup dans la réponse', async () => {
    const ctx = makeCtx();
    const app = await boot(ctx, admin);
    const res = await app.inject({
      method: 'POST', url: '/api/influxdb/actions/database/recreate',
      payload: { db: 'consolidated', force: true, backup: true },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, db: 'consolidated', retention: null, backup: 'backup-raw-2026-11-25-190000.zip' });
    const backup = (ctx.archiver as unknown as { backupDatabase: ReturnType<typeof vi.fn> }).backupDatabase;
    const drop = (ctx.influx as unknown as { dropDatabase: ReturnType<typeof vi.fn> }).dropDatabase;
    expect(backup).toHaveBeenCalledWith('consolidated');
    // la sauvegarde précède le drop+create
    expect(backup.mock.invocationCallOrder[0]).toBeLessThan(drop.mock.invocationCallOrder[0]);
    await app.close();
  });

  it('INF-C table/drop : backup=true → sauvegarde de la base entière avant le drop de la table', async () => {
    const ctx = makeCtx({ tables: ['influxdb_self'] });
    const app = await boot(ctx, admin);
    const res = await app.inject({
      method: 'POST', url: '/api/influxdb/actions/table/drop',
      payload: { db: 'raw', table: 'influxdb_self', backup: true },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, db: 'raw', table: 'influxdb_self', backup: 'backup-raw-2026-11-25-190000.zip' });
    const backup = (ctx.archiver as unknown as { backupDatabase: ReturnType<typeof vi.fn> }).backupDatabase;
    const drop = (ctx.influx as unknown as { dropTable: ReturnType<typeof vi.fn> }).dropTable;
    expect(backup).toHaveBeenCalledWith('raw');
    expect(backup.mock.invocationCallOrder[0]).toBeLessThan(drop.mock.invocationCallOrder[0]);
    await app.close();
  });

  it('INF-C table/drop : backup=true + sauvegarde en échec → dropTable non exécuté', async () => {
    const ctx = makeCtx({ tables: ['influxdb_self'] });
    (ctx.archiver as unknown as { backupDatabase: ReturnType<typeof vi.fn> }).backupDatabase = vi.fn(async () => {
      throw new Error('boom');
    });
    const app = await boot(ctx, admin);
    const res = await app.inject({
      method: 'POST', url: '/api/influxdb/actions/table/drop',
      payload: { db: 'raw', table: 'influxdb_self', backup: true },
    });
    expect(res.statusCode).toBe(500);
    const drop = (ctx.influx as unknown as { dropTable: ReturnType<typeof vi.fn> }).dropTable;
    expect(drop).not.toHaveBeenCalled();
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

// ---------- Lot 20.4 : tâches InfluxDB (socle K3) + compat legacy ----------

/** Attend qu'une tâche atteigne un statut terminal (poll 10 ms, borne 3 s). */
async function waitTask(store: JsonTaskStore, id: string): Promise<SystemTask> {
  const deadline = Date.now() + 3_000;
  for (;;) {
    const t = store.get(id);
    if (!t) throw new Error('tâche perdue du store');
    if (TERMINAL_STATUSES.includes(t.status)) return t;
    if (Date.now() > deadline) throw new Error(`tâche ${id} non terminée après 3 s (${t.status})`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('POST/GET /api/influxdb/tasks (lot 20.4 — socle K3)', () => {
  it('backup : 202 { id, task } puis tâche succeeded (résultat = retour archiver)', async () => {
    const ctx = makeCtx();
    const app = await boot(ctx, admin);
    const res = await app.inject({
      method: 'POST', url: '/api/influxdb/tasks',
      payload: { kind: 'influxdb.backup', params: { db: 'raw' } },
    });
    expect(res.statusCode).toBe(202);
    const body = res.json();
    expect(typeof body.id).toBe('string');
    expect(body.task.kind).toBe('influxdb.backup');
    expect(['queued', 'running']).toContain(body.task.status);
    expect(body.task.actor).toBe('u1');
    const done = await waitTask(ctx.tasks as JsonTaskStore, body.id);
    expect(done.status).toBe('succeeded');
    expect(done.result).toEqual({ file: 'backup-raw-2026-11-25-190000.zip', tables: [{ table: 'node_metrics', rows: 5 }], totalRows: 5 });
    await app.close();
  });

  it('INF-E chaîne : verifyAfterBackup + copyDir → vérification, copie et compagnon appelés après succès (résultat = sauvegarde)', async () => {
    const ctx = makeCtx({
      backupCfg: { enabled: true, intervalHours: 24, keepPerDb: 7, verifyAfterBackup: true, copyDir: '/mnt/copies' },
    });
    const app = await boot(ctx, admin);
    const res = await app.inject({
      method: 'POST', url: '/api/influxdb/tasks',
      payload: { kind: 'influxdb.backup', params: { db: 'raw' } },
    });
    expect(res.statusCode).toBe(202);
    const done = await waitTask(ctx.tasks as JsonTaskStore, res.json().id);
    expect(done.status).toBe('succeeded');
    expect(done.result).toMatchObject({ file: 'backup-raw-2026-11-25-190000.zip', totalRows: 5 });
    const arch = ctx.archiver as unknown as {
      verifyBackup: ReturnType<typeof vi.fn>;
      copyBackup: ReturnType<typeof vi.fn>;
      updateBackupCompanion: ReturnType<typeof vi.fn>;
    };
    expect(arch.verifyBackup).toHaveBeenCalledWith('backup-raw-2026-11-25-190000.zip');
    expect(arch.copyBackup).toHaveBeenCalledWith('backup-raw-2026-11-25-190000.zip', '/mnt/copies');
    expect(arch.updateBackupCompanion).toHaveBeenCalledTimes(2); // verify puis copy
    expect(arch.updateBackupCompanion.mock.calls[0]![1]).toMatchObject({ verify: { ok: true } });
    expect(arch.updateBackupCompanion.mock.calls[1]![1]).toMatchObject({ copy: { ok: true, dir: '/mnt/copies' } });
    await app.close();
  });

  it('INF-E chaîne : copie en échec (exigence Q2) → la tâche RÉUSSIT quand même (compagnon copy.ok=false + motif)', async () => {
    const ctx = makeCtx({
      backupCfg: { enabled: true, intervalHours: 24, keepPerDb: 7, verifyAfterBackup: true, copyDir: '/mnt/nfs-absent' },
    });
    const arch = ctx.archiver as unknown as { copyBackup: ReturnType<typeof vi.fn> };
    arch.copyBackup = vi.fn(async () => ({ ok: false, error: 'ENOENT : montage absent' }));
    const app = await boot(ctx, admin);
    const res = await app.inject({
      method: 'POST', url: '/api/influxdb/tasks',
      payload: { kind: 'influxdb.backup', params: { db: 'raw' } },
    });
    const done = await waitTask(ctx.tasks as JsonTaskStore, res.json().id);
    expect(done.status).toBe('succeeded'); // un cycle ne meurt JAMAIS sur la copie
    expect(done.result).toMatchObject({ totalRows: 5 });
    expect(arch.copyBackup).toHaveBeenCalledTimes(1);
    const upd = (ctx.archiver as unknown as { updateBackupCompanion: ReturnType<typeof vi.fn> }).updateBackupCompanion;
    expect(upd.mock.calls[0]![1]).toMatchObject({ verify: { ok: true } }); // vérification non affectée
    expect(upd.mock.calls[1]![1]).toMatchObject({ copy: { ok: false, error: 'ENOENT : montage absent' } });
    await app.close();
  });

  it('INF-E : kind influxdb.backup.verify HORS whitelist utilisateur → 400 bad-kind (route admin seule)', async () => {
    const ctx = makeCtx();
    const app = await boot(ctx, admin);
    const res = await app.inject({
      method: 'POST', url: '/api/influxdb/tasks',
      payload: { kind: 'influxdb.backup.verify', params: { file: 'backup-raw-2026-11-25-190000.zip' } },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('bad-kind');
    await app.close();
  });

  it('INF-E : handler influxdb.backup.verify (submit direct) → verifyBackup + résultat persisté dans le compagnon', async () => {
    const ctx = makeCtx();
    const app = await boot(ctx, admin);
    const runner = ctx.tasksRunner!;
    const task = runner.submit('influxdb.backup.verify', { file: 'backup-raw-2026-11-25-190000.zip' }, 'u1');
    const done = await waitTask(ctx.tasks as JsonTaskStore, task.id);
    expect(done.status).toBe('succeeded');
    expect(done.result).toMatchObject({ ok: true, sha256Match: true });
    const arch = ctx.archiver as unknown as {
      verifyBackup: ReturnType<typeof vi.fn>;
      updateBackupCompanion: ReturnType<typeof vi.fn>;
    };
    expect(arch.verifyBackup).toHaveBeenCalledWith('backup-raw-2026-11-25-190000.zip', expect.objectContaining({ signal: expect.anything() }));
    expect(arch.updateBackupCompanion).toHaveBeenCalledTimes(1);
    expect(arch.updateBackupCompanion.mock.calls[0]![0]).toBe('backup-raw-2026-11-25-190000.zip');
    expect(arch.updateBackupCompanion.mock.calls[0]![1]).toMatchObject({ verify: { ok: true } });
    // Paramètre invalide → tâche failed (validation DANS le handler — contrat K3).
    const bad = runner.submit('influxdb.backup.verify', { file: 'bad name' }, 'u1');
    const doneBad = await waitTask(ctx.tasks as JsonTaskStore, bad.id);
    expect(doneBad.status).toBe('failed');
    expect(doneBad.error).toContain('file');
    await app.close();
  });

  it('kind inconnu → 400 bad-kind ; params invalides → tâche failed (message)', async () => {
    const ctx = makeCtx();
    const app = await boot(ctx, admin);
    const bad = await app.inject({ method: 'POST', url: '/api/influxdb/tasks', payload: { kind: 'influxdb.drop', params: {} } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().code).toBe('bad-kind');
    const res = await app.inject({
      method: 'POST', url: '/api/influxdb/tasks',
      payload: { kind: 'influxdb.backup', params: { db: 'raw; DROP' } },
    });
    expect(res.statusCode).toBe(202);
    const done = await waitTask(ctx.tasks as JsonTaskStore, res.json().id);
    expect(done.status).toBe('failed');
    expect(done.error).toContain('db');
    await app.close();
  });

  it('export : artefact K4 copié (kind/taskId, contenu identique)', async () => {
    const ctx = makeCtx();
    const app = await boot(ctx, admin);
    const res = await app.inject({
      method: 'POST', url: '/api/influxdb/tasks',
      payload: { kind: 'influxdb.export', params: { tables: ['node_metrics'], from: 1000, to: 2000 } },
    });
    expect(res.statusCode).toBe(202);
    const id = res.json().id;
    const done = await waitTask(ctx.tasks as JsonTaskStore, id);
    expect(done.status).toBe('succeeded');
    const result = done.result as { filename: string; file: string; artifactId?: string };
    expect(result.artifactId).toBeTruthy();
    const refs = (ctx.artifacts as LocalArtifactStore).list({ kind: 'influxdb-export', taskId: id });
    expect(refs).toHaveLength(1);
    expect(refs[0].filename).toBe(result.filename);
    const data = (ctx.artifacts as LocalArtifactStore).get(refs[0].id);
    expect(data?.data.toString()).toBe('ZIPDATA');
    await app.close();
  });

  it('doublon même cible → 409 duplicate ; même kind autre cible → 409 busy', async () => {
    const ctx = makeCtx({ hangBackup: true });
    const app = await boot(ctx, admin);
    const first = await app.inject({
      method: 'POST', url: '/api/influxdb/tasks',
      payload: { kind: 'influxdb.backup', params: { db: 'raw' } },
    });
    expect(first.statusCode).toBe(202);
    // Même kind + même db → duplicate.
    const dup = await app.inject({
      method: 'POST', url: '/api/influxdb/tasks',
      payload: { kind: 'influxdb.backup', params: { db: 'raw' } },
    });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().code).toBe('duplicate');
    expect(dup.json().active.id).toBe(first.json().id);
    // Même kind + autre db → busy (verrou store).
    const busy = await app.inject({
      method: 'POST', url: '/api/influxdb/tasks',
      payload: { kind: 'influxdb.backup', params: { db: 'consolidated' } },
    });
    expect(busy.statusCode).toBe(409);
    expect(busy.json().code).toBe('busy');
    await app.close();
  });

  it('cancel : 200 puis statut cancelled ; id inconnu → 404 ; terminée → 409', async () => {
    const ctx = makeCtx({ hangBackup: true });
    const app = await boot(ctx, admin);
    const first = await app.inject({
      method: 'POST', url: '/api/influxdb/tasks',
      payload: { kind: 'influxdb.backup', params: { db: 'raw' } },
    });
    const id = first.json().id as string;
    // Attendre le passage en running (signal armé).
    for (let i = 0; i < 100 && (ctx.tasks as JsonTaskStore).get(id)?.status !== 'running'; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const cancel = await app.inject({ method: 'POST', url: `/api/influxdb/tasks/${id}/cancel` });
    expect(cancel.statusCode).toBe(200);
    expect(cancel.json()).toEqual({ ok: true });
    expect((ctx.tasks as JsonTaskStore).get(id)?.status).toBe('cancelled');
    // Terminée (annulée) → 409 task-finished.
    const again = await app.inject({ method: 'POST', url: `/api/influxdb/tasks/${id}/cancel` });
    expect(again.statusCode).toBe(409);
    expect(again.json().code).toBe('task-finished');
    // Inconnue → 404.
    const unknown = await app.inject({ method: 'POST', url: '/api/influxdb/tasks/inexistante/cancel' });
    expect(unknown.statusCode).toBe(404);
    await app.close();
  });

  it('GET liste (filtres kind/status) + GET détail + 404', async () => {
    const ctx = makeCtx();
    const app = await boot(ctx, admin);
    await app.inject({ method: 'POST', url: '/api/influxdb/tasks', payload: { kind: 'influxdb.archive.run', params: {} } });
    await app.inject({ method: 'POST', url: '/api/influxdb/tasks', payload: { kind: 'influxdb.backup', params: { db: 'raw' } } });
    // Les deux ne peuvent pas être actives en même temps (verrou) : la 2ᵉ est 409.
    const list = await app.inject({ method: 'GET', url: '/api/influxdb/tasks' });
    expect(list.statusCode).toBe(200);
    const tasks = list.json().tasks as SystemTask[];
    expect(tasks.length).toBeGreaterThanOrEqual(1);
    for (const t of tasks) expect(t.kind.startsWith('influxdb.')).toBe(true);
    const onlyBackup = await app.inject({ method: 'GET', url: '/api/influxdb/tasks?kind=influxdb.backup' });
    for (const t of onlyBackup.json().tasks as SystemTask[]) expect(t.kind).toBe('influxdb.backup');
    const first = tasks[0];
    const detail = await app.inject({ method: 'GET', url: `/api/influxdb/tasks/${first.id}` });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().task.id).toBe(first.id);
    const missing = await app.inject({ method: 'GET', url: '/api/influxdb/tasks/inexistante' });
    expect(missing.statusCode).toBe(404);
    await app.close();
  });

  it('runner absent (rôle edge) → 503 runner-missing (POST + cancel) ; store absent → 503 (GET)', async () => {
    const ctx = makeCtx({ noTasks: true });
    const app = await boot(ctx, admin);
    const post = await app.inject({ method: 'POST', url: '/api/influxdb/tasks', payload: { kind: 'influxdb.backup', params: { db: 'raw' } } });
    expect(post.statusCode).toBe(503);
    expect(post.json().code).toBe('runner-missing');
    const cancel = await app.inject({ method: 'POST', url: '/api/influxdb/tasks/x/cancel' });
    expect(cancel.statusCode).toBe(503);
    const list = await app.inject({ method: 'GET', url: '/api/influxdb/tasks' });
    expect(list.statusCode).toBe(503);
    expect(list.json().code).toBe('tasks-missing');
    await app.close();
  });

  it('InfluxDB désactivé → 404 influx-disabled ; archiver absent → 503', async () => {
    const off = await boot(makeCtx({ enabled: false }), admin);
    const res = await off.inject({ method: 'POST', url: '/api/influxdb/tasks', payload: { kind: 'influxdb.backup', params: { db: 'raw' } } });
    expect(res.statusCode).toBe(404);
    await off.close();
    const ctx = makeCtx();
    delete (ctx as { archiver?: unknown }).archiver;
    const app = await boot(ctx, admin);
    const res2 = await app.inject({ method: 'POST', url: '/api/influxdb/tasks', payload: { kind: 'influxdb.backup', params: { db: 'raw' } } });
    expect(res2.statusCode).toBe(503);
    expect(res2.json().code).toBe('archiver-missing');
    await app.close();
  });
});

describe('compat legacy via tâches (plan 07 A2.8) — submitAndWait', () => {
  it('archive/run : runner absent → 503 runner-missing', async () => {
    const app = await boot(makeCtx({ noTasks: true }), admin);
    const res = await app.inject({ method: 'POST', url: '/api/influxdb/actions/archive/run' });
    expect(res.statusCode).toBe(503);
    expect(res.json().code).toBe('runner-missing');
    await app.close();
  });

  it('backup legacy : tâche active sur la même cible → 409 busy', async () => {
    const ctx = makeCtx({ hangBackup: true });
    const app = await boot(ctx, admin);
    const first = await app.inject({
      method: 'POST', url: '/api/influxdb/tasks',
      payload: { kind: 'influxdb.backup', params: { db: 'raw' } },
    });
    expect(first.statusCode).toBe(202);
    const legacy = await app.inject({ method: 'POST', url: '/api/influxdb/actions/database/backup', payload: { db: 'raw' } });
    expect(legacy.statusCode).toBe(409);
    expect(legacy.json().code).toBe('busy');
    expect(legacy.json().active.id).toBe(first.json().id);
    await app.close();
  });

  it('archive/run bloquée → 504 task-timeout (bornes resserées)', async () => {
    const ctx = makeCtx();
    (ctx.archiver as unknown as { runNow: unknown }).runNow = vi.fn(() => new Promise(() => undefined));
    const prev = { ...TASK_WAIT };
    TASK_WAIT.pollMs = 5;
    TASK_WAIT.timeoutMs = 40;
    try {
      const app = await boot(ctx, admin);
      const res = await app.inject({ method: 'POST', url: '/api/influxdb/actions/archive/run' });
      expect(res.statusCode).toBe(504);
      expect(res.json().code).toBe('task-timeout');
      await app.close();
    } finally {
      Object.assign(TASK_WAIT, prev);
    }
  });

  it('restore legacy : échec « backup not found » → 404 (contrat préservé)', async () => {
    const ctx = makeCtx({ restoreError: new Error('backup not found: backup-x.zip') });
    const app = await boot(ctx, admin);
    const res = await app.inject({
      method: 'POST', url: '/api/influxdb/actions/database/restore',
      payload: { file: 'backup-x.zip' },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('file-not-found');
    await app.close();
  });

  it('restore legacy : autre échec → 500 task-failed (message)', async () => {
    const ctx = makeCtx({ restoreError: new Error('disk full') });
    const app = await boot(ctx, admin);
    const res = await app.inject({
      method: 'POST', url: '/api/influxdb/actions/database/restore',
      payload: { file: 'backup-x.zip' },
    });
    expect(res.statusCode).toBe(500);
    expect(res.json().code).toBe('task-failed');
    expect(res.json().message).toBe('disk full');
    await app.close();
  });

  it('progression publiée pendant la tâche (report → store + bus optionnel)', async () => {
    const ctx = makeCtx();
    // backupDatabase mock : 3 tables, report via onTable.
    (ctx.archiver as unknown as { backupDatabase: unknown }).backupDatabase = vi.fn(
      async (_db: string, opts?: { onTable?: (done: number, total: number, table: string) => void }) => {
        for (const t of ['a', 'b', 'c']) opts?.onTable?.(['a', 'b', 'c'].indexOf(t) + 1, 3, t);
        return { file: 'f.zip', tables: [], totalRows: 0 };
      },
    );
    const app = await boot(ctx, admin);
    const res = await app.inject({
      method: 'POST', url: '/api/influxdb/tasks',
      payload: { kind: 'influxdb.backup', params: { db: 'raw' } },
    });
    const done = await waitTask(ctx.tasks as JsonTaskStore, res.json().id);
    expect(done.status).toBe('succeeded');
    // La progression FINALE est dans le store (la suivante peut avoir écrasé
    // les intermédiaires — le contrat est « dernier rapport connu »).
    expect(done.progress).toEqual({ current: 3, total: 3, label: 'c' });
    await app.close();
  });
});

describe('influxTaskAuditHook (C9)', () => {
  const baseTask = (over: Partial<SystemTask>): SystemTask => ({
    id: 't1',
    kind: 'influxdb.backup',
    status: 'succeeded',
    createdAt: '2026-12-18T10:00:00.000Z',
    finishedAt: '2026-12-18T10:00:02.500Z',
    params: { db: 'raw' },
    ...over,
  });

  it('tâche terminale → append influxdb.task (durée, params)', () => {
    const append = vi.fn();
    const hook = influxTaskAuditHook({ append }, (id) => (id === 'u1' ? { username: 'tester' } : undefined));
    hook(baseTask({ actor: 'u1' }));
    expect(append).toHaveBeenCalledWith(
      { id: 'u1', username: 'tester' },
      'influxdb.task',
      'influxdb.backup',
      { taskId: 't1', status: 'succeeded', durationMs: 2500, params: { db: 'raw' } },
    );
  });

  it('failed → erreur incluse ; sans actor → system', () => {
    const append = vi.fn();
    const hook = influxTaskAuditHook({ append }, () => undefined);
    hook(baseTask({ status: 'failed', error: 'boom' }));
    const call = append.mock.calls[0];
    expect(call[0]).toEqual({ id: 'system', username: 'system' });
    expect(call[3]).toMatchObject({ status: 'failed', error: 'boom', durationMs: 2500 });
  });

  it('non terminale ou hors influxdb.* → rien', () => {
    const append = vi.fn();
    const hook = influxTaskAuditHook({ append }, () => undefined);
    hook(baseTask({ status: 'running', finishedAt: undefined }));
    hook(baseTask({ status: 'queued', finishedAt: undefined }));
    hook(baseTask({ kind: 'other.job' }));
    expect(append).not.toHaveBeenCalled();
  });
});

// ---------- Chantier 30 — repair-status / restart / repair (D1 : admin strict) ----------
//
// docker MOCKÉ en tête de fichier (le socle tâches est RÉEL → sans mock, un
// test spawnerait le docker de cette machine). Audit : l'acteur résolu via
// ctx.auth.store.userById → « tester » (mock du harnais), pas « admin ».

describe('Chantier 30 — repair-status / restart / repair (admin strict, D1)', () => {
  /** docker « standard disponible » + conteneur sain (sonde + inspect + logs bénins). */
  function dockerHealthy(): void {
    dockerState.responses.set(PROBE_KEY, { code: 0, stdout: '3.11.5' });
    dockerState.responses.set(INSPECT_KEY, { code: 0, stdout: JSON.stringify({ Status: 'running', Health: { Status: 'healthy' }, RestartCount: 0 }) });
    dockerState.responses.set(LOGS_500_KEY, { code: 0, stdout: 'INFO influxdb3_wal::object_store: replaying WAL file with details n_ops=1 wal_file_number=725168' });
  }

  beforeEach(() => {
    resetDockerProbeCache();
    dockerState.calls.length = 0;
    dockerState.responses.clear();
    dockerHealthy();
  });

  it('GET /api/influxdb/repair-status : userOther (hors groupes) → 403 (gate canAct, avant toute sonde)', async () => {
    const app = await boot(makeCtx(), userOther);
    const res = await app.inject({ method: 'GET', url: '/api/influxdb/repair-status' });
    expect(res.statusCode).toBe(403);
    expect(dockerState.calls).toHaveLength(0);
    await app.close();
  });

  it('GET repair-status : userAdmin (g-admin) → 200 + forme du diagnostic', async () => {
    const app = await boot(makeCtx(), userAdmin);
    const res = await app.inject({ method: 'GET', url: '/api/influxdb/repair-status' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.docker).toEqual({ available: true, version: '3.11.5' });
    expect(body.container).toMatchObject({ status: 'running', health: 'healthy' });
    expect(body.corruptWals).toEqual([]);
    expect(body.zeroByteWals).toEqual([]);
    expect(body.quarantined).toEqual([]);
    expect(body.dataDir).toBe(REPAIR_DATA_DIR);
    expect(body.containerName).toBe('prox4u-influxdb');
    await app.close();
  });

  it('GET repair-status : docker KO → available:false + container null (scan FS conservé)', async () => {
    dockerState.responses.set(PROBE_KEY, { code: 1, stderr: 'Cannot connect to the Docker daemon' });
    const app = await boot(makeCtx(), admin);
    const res = await app.inject({ method: 'GET', url: '/api/influxdb/repair-status' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.docker.available).toBe(false);
    expect(body.docker.reason).toContain('Cannot connect');
    expect(body.container).toBeNull();
    expect(body.corruptWals).toEqual([]);
    await app.close();
  });

  it('POST /api/influxdb/actions/restart : userAdmin (groupe mais PAS admin) → 403 admin-only (D1)', async () => {
    const app = await boot(makeCtx(), userAdmin);
    const res = await app.inject({ method: 'POST', url: '/api/influxdb/actions/restart' });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('admin-required');
    expect(dockerState.calls).toHaveLength(0);
    await app.close();
  });

  it('POST restart : userOther → 403', async () => {
    const app = await boot(makeCtx(), userOther);
    const res = await app.inject({ method: 'POST', url: '/api/influxdb/actions/restart' });
    expect(res.statusCode).toBe(403);
    await app.close();
  });

  it('POST restart : admin → 200 + rapport + audit (tentative tracée)', async () => {
    dockerState.responses.set('restart -t 60 prox4u-influxdb', { code: 0 });
    const ctx = makeCtx();
    const app = await boot(ctx, admin);
    const res = await app.inject({ method: 'POST', url: '/api/influxdb/actions/restart' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(true);
    expect(body.healthy).toBe(true);
    expect(typeof body.durationMs).toBe('number');
    expect((ctx.auth.audit.append as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(
      { id: 'u1', username: 'tester' },
      'influxdb.action',
      'restart',
      { ok: true, durationMs: expect.any(Number), healthy: true },
    );
    await app.close();
  });

  it('POST restart : admin + docker KO → 422 + rapport ok:false + audit (tentative tracée aussi)', async () => {
    dockerState.responses.set(PROBE_KEY, { code: 1, stderr: 'command not found' });
    const ctx = makeCtx();
    const app = await boot(ctx, admin);
    const res = await app.inject({ method: 'POST', url: '/api/influxdb/actions/restart' });
    expect(res.statusCode).toBe(422);
    const body = res.json();
    expect(body.ok).toBe(false);
    expect(body.message).toContain('docker CLI inaccessible');
    expect(dockerState.calls.some((c) => c[0] === 'restart')).toBe(false);
    expect((ctx.auth.audit.append as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(
      { id: 'u1', username: 'tester' },
      'influxdb.action',
      'restart',
      { ok: false, durationMs: 0, healthy: null },
    );
    await app.close();
  });

  it('POST /api/influxdb/actions/repair : userAdmin (groupe mais PAS admin) → 403 (D1)', async () => {
    const app = await boot(makeCtx(), userAdmin);
    const res = await app.inject({ method: 'POST', url: '/api/influxdb/actions/repair' });
    expect(res.statusCode).toBe(403);
    expect(dockerState.calls).toHaveLength(0);
    await app.close();
  });

  it('POST repair : admin → 200 no-op propre (conteneur sain) + audit + ordre stop→logs→start', async () => {
    dockerState.responses.set('stop -t 60 prox4u-influxdb', { code: 0 });
    dockerState.responses.set('start prox4u-influxdb', { code: 0 });
    const ctx = makeCtx();
    const app = await boot(ctx, admin);
    const res = await app.inject({ method: 'POST', url: '/api/influxdb/actions/repair' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(true);
    expect(body.quarantined).toEqual([]);
    expect(body.failed).toEqual([]);
    expect(body.message).toContain('aucun WAL corrompu');
    const ops = dockerState.calls.map((c) => c[0]);
    expect(ops.indexOf('stop')).toBeLessThan(ops.indexOf('logs'));
    expect(ops.indexOf('logs')).toBeLessThan(ops.indexOf('start'));
    expect((ctx.auth.audit.append as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(
      { id: 'u1', username: 'tester' },
      'influxdb.action',
      'repair',
      { ok: true, durationMs: expect.any(Number), healthy: true, quarantined: 0, failed: 0 },
    );
    await app.close();
  });

  it('POST repair : admin + docker KO → 422 + audit', async () => {
    dockerState.responses.set(PROBE_KEY, { code: 1, stderr: 'cannot connect' });
    const ctx = makeCtx();
    const app = await boot(ctx, admin);
    const res = await app.inject({ method: 'POST', url: '/api/influxdb/actions/repair' });
    expect(res.statusCode).toBe(422);
    expect(res.json().message).toContain('runbook');
    expect((ctx.auth.audit.append as ReturnType<typeof vi.fn>)).toHaveBeenCalledOnce();
    await app.close();
  });

  it('POST /api/influxdb/tasks : kinds restart/repair HORS whitelist → 400 bad-kind (pas de contournement D1)', async () => {
    // userAdmin passe le gate canAct de la route générique — mais les kinds
    // d'infra ne sont PAS dans INFLUX_TASK_KINDS : refus 400 avant tout submit.
    const app = await boot(makeCtx(), userAdmin);
    for (const kind of ['influxdb.restart', 'influxdb.repair']) {
      const res = await app.inject({ method: 'POST', url: '/api/influxdb/tasks', payload: { kind, params: {} } });
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe('bad-kind');
    }
    expect(dockerState.calls).toHaveLength(0);
    await app.close();
  });
});

// ---------- INF-B (plan 33 vague 3) : consolidation (B1) + fraîcheur (B4) ----------

describe('INF-B/B1 — GET /api/influxdb `consolidation` (add-only)', () => {
  it('sans consolidateur monté → consolidation null (mocks de tests)', async () => {
    const app = await boot(makeCtx(), admin);
    const res = await app.inject({ method: 'GET', url: '/api/influxdb' });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { consolidation: unknown }).consolidation).toBeNull();
    await app.close();
  });

  it('avec consolidateur → état exposé (forme InfluxConsolidationState)', async () => {
    const ctx = makeCtx();
    ctx.consolidator = {
      getState: () => ({
        active: true,
        windowSec: 300,
        lastTs: 1_000_000,
        lagSec: 42,
        lastCycle: { startedAt: 999, durationMs: 120, rowsWritten: 30 },
        consecutiveFailures: 0,
        lastError: null,
        instances: [{ endpointId: null, rowsWritten: 30, lastSuccessAt: 999 }],
      }),
    } as unknown as AppContext['consolidator'];
    const app = await boot(ctx, admin);
    const res = await app.inject({ method: 'GET', url: '/api/influxdb' });
    const c = (res.json() as { consolidation: { active: boolean; lagSec: number | null; instances: unknown[] } }).consolidation;
    expect(c).toMatchObject({ active: true, lagSec: 42, windowSec: 300 });
    expect(c.instances).toHaveLength(1);
    await app.close();
  });
});

describe('INF-B/B4 — GET /api/influxdb/freshness (spec 07 §B4)', () => {
  /** poller mock : getSizingInput (sizing) + getMulti (nœuds attendus fraîcheur). */
  function freshPoller(nodes: Array<{ cluster: string; node: string }>) {
    return {
      getSizingInput: () => ({ vms: 0, nodes: 0, datastores: 0, endpoints: 0, tickSeconds: 5 }),
      getMulti: () => {
        const byEp = new Map<string, string[]>();
        for (const e of nodes) byEp.set(e.cluster, [...(byEp.get(e.cluster) ?? []), e.node]);
        return {
          endpoints: [...byEp.entries()].map(([id, ns]) => ({ id, snapshot: { nodes: ns.map((node) => ({ node })) } })),
        };
      },
    };
  }

  it('InfluxDB activé → réponse bien formée (10 sources, lignes = nœuds × sources, counts cohérents)', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    // Une donnée fraîche (~5 s) par nœud — toutes sources partagent le mock querySql.
    const ctx = makeCtx({ historyRows: [{ node: 'n1', t: nowSec - 5, cluster: 'ep1' }, { node: 'n2', t: nowSec - 5, cluster: 'ep1' }] });
    const app = await boot(ctx, admin, freshPoller([
      { cluster: 'ep1', node: 'n1' },
      { cluster: 'ep1', node: 'n2' },
    ]));
    const res = await app.inject({ method: 'GET', url: '/api/influxdb/freshness' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      enabled: boolean;
      windowSec: number;
      sources: Array<{ id: string; thresholdSec: number; expectedSec: number }>;
      rows: Array<{ cluster: string; node: string; source: string; state: string; ageSec: number | null }>;
      counts: Record<string, number>;
    };
    expect(body.enabled).toBe(true);
    expect(body.windowSec).toBe(86_400);
    expect(body.sources).toHaveLength(10);
    for (const s of body.sources) expect(s.thresholdSec).toBe(3 * s.expectedSec);
    // 2 nœuds attendus × 10 sources = 20 lignes.
    expect(body.rows).toHaveLength(20);
    // Somme des counts = nb de lignes.
    const countSum = Object.values(body.counts).reduce((a, b) => a + b, 0);
    expect(countSum).toBe(body.rows.length);
    // Données fraîches (~5 s) → poller (seuil 15 s) et telegraf (seuil 30 s) = ok.
    expect(body.counts.ok).toBe(20);
    await app.close();
  });

  it('nœud attendu sans donnée → jamais vu (never) sur toutes ses sources', async () => {
    const ctx = makeCtx({ historyRows: [] }); // aucune donnée dans aucune table.
    const app = await boot(ctx, admin, freshPoller([{ cluster: 'ep1', node: 'ghost' }]));
    const res = await app.inject({ method: 'GET', url: '/api/influxdb/freshness' });
    const body = res.json() as { rows: Array<{ state: string }>; counts: Record<string, number> };
    expect(body.rows).toHaveLength(10);
    expect(body.rows.every((r) => r.state === 'never')).toBe(true);
    expect(body.counts.never).toBe(10);
    await app.close();
  });

  it('InfluxDB désactivé → enabled:false, rows vides (réponse honnête, pas de 500)', async () => {
    const app = await boot(makeCtx({ enabled: false }), admin, freshPoller([]));
    const res = await app.inject({ method: 'GET', url: '/api/influxdb/freshness' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { enabled: boolean; rows: unknown[]; counts: Record<string, number> };
    expect(body.enabled).toBe(false);
    expect(body.rows).toEqual([]);
    expect(body.counts).toEqual({ ok: 0, late: 0, silent: 0, never: 0, na: 0 });
    await app.close();
  });

  it('table absente (querySql lève) → source muette, JAMAIS d\'erreur 500', async () => {
    const ctx = makeCtx({ historyError: new Error('cannot find table zfs') });
    const app = await boot(ctx, admin, freshPoller([{ cluster: 'ep1', node: 'n1' }]));
    const res = await app.inject({ method: 'GET', url: '/api/influxdb/freshness' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { enabled: boolean; rows: Array<{ state: string }> };
    expect(body.enabled).toBe(true);
    // toutes les sources échouent → le nœud attendu est « jamais vu ».
    expect(body.rows.every((r) => r.state === 'never')).toBe(true);
    await app.close();
  });

  it('cache 1 min : un second appel dans la TTL ne re-requête pas', async () => {
    const ctx = makeCtx({ historyRows: [{ node: 'n1', t: Math.floor(Date.now() / 1000) - 5, cluster: 'ep1' }] });
    const app = await boot(ctx, admin, freshPoller([{ cluster: 'ep1', node: 'n1' }]));
    await app.inject({ method: 'GET', url: '/api/influxdb/freshness' });
    const callsAfterFirst = (ctx as unknown as { __querySql: ReturnType<typeof vi.fn> }).__querySql.mock.calls.length;
    await app.inject({ method: 'GET', url: '/api/influxdb/freshness' });
    const callsAfterSecond = (ctx as unknown as { __querySql: ReturnType<typeof vi.fn> }).__querySql.mock.calls.length;
    expect(callsAfterSecond).toBe(callsAfterFirst); // pas de nouvelle requête (cache)
    expect(callsAfterFirst).toBeGreaterThan(0);
    await app.close();
  });
});
