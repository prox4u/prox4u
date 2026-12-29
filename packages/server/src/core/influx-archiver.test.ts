import { mkdtempSync, existsSync, readFileSync, readdirSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { strFromU8, strToU8, unzipSync, zipSync, Zip, ZipDeflate } from 'fflate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppContext } from './poller.js';
import { escapeFieldString, type SqlRow } from './influx.js';
import { InfluxArchiver, createCsvRowParser, parseCsv } from './influx-archiver.js';

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

/** Chemin de l'état (même calcul que l'archiver : <repoRoot>/data/archive-state.json). */
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../../..');
const STATE_FILE = path.join(repoRoot, 'data/archive-state.json');

function makeCtx(
  archiveDir: string,
  querySqlChunked: (db: string, buildSql: (f: string, t: string) => string, from: number, to: number, opts?: { chunkDays?: number }) => Promise<SqlRow[]>,
  extraInflux: Record<string, unknown> = {},
  backupDir?: string,
): AppContext {
  return {
    config: {
      mock: false,
      influx: {
        archiveIntervalMs: 6 * 3_600_000,
        archiveAgeMs: 90 * 86_400_000,
        archiveDir,
        backupDir: backupDir ?? path.join(archiveDir, 'backups'),
      },
    },
    logger,
    influx: {
      enabled: true,
      aggDb: 'consolidated',
      querySqlChunked,
      ...extraInflux,
    },
  } as unknown as AppContext;
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'influx-archive-'));
  if (existsSync(STATE_FILE)) rmSync(STATE_FILE);
});

afterEach(() => {
  if (existsSync(STATE_FILE)) rmSync(STATE_FILE);
  rmSync(dir, { recursive: true, force: true });
});

describe('InfluxArchiver', () => {
  it('exporte les lignes consolidated en CSV 1/table/jour (groupement par jour UTC)', async () => {
    const now = Math.floor(Date.now() / 1000);
    const tA = now - 100 * 86_400; // jour A (dans la fenêtre [365j, 90j])
    const tB = now - 101 * 86_400; // jour B
    const dayA = new Date(tA * 1000).toISOString().slice(0, 10);
    const dayB = new Date(tB * 1000).toISOString().slice(0, 10);
    const rows: SqlRow[] = [
      { time: tA, cpu_pct: 10, node: 'pve1' },
      { time: tA + 3600, cpu_pct: 12, node: 'pve1' },
      { time: tB, cpu_pct: 20, node: 'pve1' },
    ];
    const archiver = new InfluxArchiver(
      makeCtx(dir, async (_db, buildSql) => {
        const sql = buildSql('x', 'y');
        if (sql.includes('"node_metrics"')) return rows;
        return []; // autres tables : vides
      }),
    );
    await (archiver as unknown as { run: () => Promise<void> }).run();

    const fileA = path.join(dir, `node_metrics-${dayA}.csv`);
    const fileB = path.join(dir, `node_metrics-${dayB}.csv`);
    expect(existsSync(fileA)).toBe(true);
    expect(existsSync(fileB)).toBe(true);
    const csvA = readFileSync(fileA, 'utf8').trim().split('\n');
    expect(csvA[0]).toBe('time,cpu_pct,node'); // en-tête
    expect(csvA.length).toBe(3); // 2 lignes + en-tête
    const csvB = readFileSync(fileB, 'utf8').trim().split('\n');
    expect(csvB.length).toBe(2); // 1 ligne + en-tête
    // état avancé jusqu'au cutoff (now - 90 j) — tolérance 2 s (franchise de seconde)
    const state = JSON.parse(readFileSync(STATE_FILE, 'utf8')) as { lastArchivedTs: number };
    expect(Math.abs(state.lastArchivedTs - (now - 90 * 86_400))).toBeLessThanOrEqual(2);
  });

  it('ignore une table absente (pas d’échec, état avance quand même)', async () => {
    const now = Math.floor(Date.now() / 1000);
    const archiver = new InfluxArchiver(
      makeCtx(dir, async (_db, buildSql) => {
        const sql = buildSql('x', 'y');
        if (sql.includes('"node_metrics"')) {
          throw new Error('InfluxDB query_sql consolidated → HTTP 400: cannot find table node_metrics');
        }
        return [{ time: now - 100 * 86_400, f: 1 }];
      }),
    );
    await (archiver as unknown as { run: () => Promise<void> }).run(); // ne doit pas lever
    expect(existsSync(STATE_FILE)).toBe(true);
    const state = JSON.parse(readFileSync(STATE_FILE, 'utf8')) as { lastArchivedTs: number };
    expect(Math.abs(state.lastArchivedTs - (now - 90 * 86_400))).toBeLessThanOrEqual(2);
  });

  it('erreur autre que « table absente » : état ne avance pas', async () => {
    const archiver = new InfluxArchiver(
      makeCtx(dir, async () => {
        throw new Error('InfluxDB query_sql consolidated → HTTP 500: boom');
      }),
    );
    await (archiver as unknown as { run: () => Promise<void> }).run(); // catch interne → pas de throw
    expect(existsSync(STATE_FILE)).toBe(false); // writeState non appelé
  });

  it('reprend de lastArchivedTs : rien de nouveau → pas de requête', async () => {
    const now = Math.floor(Date.now() / 1000);
    // état pré-écrit PLUS RÉCENT que le cutoff (89 j < 90 j) → from > to → rien à archiver
    mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    writeFileSync(STATE_FILE, JSON.stringify({ lastArchivedTs: now - 89 * 86_400 }));
    let called = 0;
    const archiver = new InfluxArchiver(
      makeCtx(dir, async () => {
        called++;
        return [];
      }),
    );
    await (archiver as unknown as { run: () => Promise<void> }).run();
    expect(called).toBe(0);
  });

  // ---------- Sauvegarde / restauration ----------

  it('backupDatabase : ZIP (1 CSV/table + manifest.json) dans backupDir', async () => {
    const t0 = 1767225600; // 2026-01-01T00:00:00Z
    const iso = (ts: number) => new Date(ts * 1000).toISOString().replace('.000Z', 'Z');
    const rows: SqlRow[] = [
      { time: iso(t0), node: 'n1', usage: 1.5, label: 'a,b' },
      { time: iso(t0 + 300), node: 'n1', usage: 2.5, label: null },
    ];
    const backupDir = path.join(dir, 'backups');
    const archiver = new InfluxArchiver(
      makeCtx(
        dir,
        async () => [], // querySqlChunked : plus appelé par backupDatabase (plan 20 → forEachSqlChunk)
        {
          listTables: async () => ['cpu', 'empty_t'],
          tableSchema: async (_db: string, table: string) =>
            table === 'cpu'
              ? { time: 'time', tags: ['node'], fields: [{ name: 'usage', type: 'float64' }, { name: 'label', type: 'utf8' }] }
              : { time: 'time', tags: [], fields: [{ name: 'f', type: 'float64' }] },
          querySql: async (_db: string, sql: string) =>
            sql.includes('"cpu"') ? [{ min: rows[0].time, max: rows[1].time }] : [{ min: null, max: null }],
          getServerInfo: async () => ({ version: '3.11.5', raw: {} }),
          // Déversement en une tranche (le découpage 30 j réel est testé dans
          // influx.test.ts — cf. forEachSqlChunk).
          forEachSqlChunk: async (
            _db: string,
            buildSql: (f: string, t: string) => string,
            from: number,
            to: number,
            onChunk: (chunkRows: SqlRow[], cf: number, ct: number) => void | Promise<void>,
          ) => {
            const data = buildSql('x', 'y').includes('"cpu"') ? rows : [];
            if (data.length > 0) await onChunk(data, from, to);
            return data.length;
          },
        },
        backupDir,
      ),
    );
    const r = await archiver.backupDatabase('raw');
    expect(r.tables).toEqual([
      { table: 'cpu', rows: 2 },
      { table: 'empty_t', rows: 0 }, // table vide : dans le manifeste, sans CSV
    ]);
    expect(r.totalRows).toBe(2);
    expect(r.file).toMatch(/^backup-raw-\d{4}-\d{2}-\d{2}-\d{6}\.zip$/);
    const full = path.join(backupDir, r.file);
    expect(existsSync(full)).toBe(true);
    const zip = unzipSync(readFileSync(full));
    expect(Object.keys(zip).sort()).toEqual(['cpu.csv', 'manifest.json']); // empty_t sans CSV
    const m = JSON.parse(strFromU8(zip['manifest.json'])) as {
      db: string;
      influxVersion: string | null;
      tables: Array<{ name: string; rows: number; time: string; tags: string[]; fields: unknown[] }>;
    };
    expect(m.db).toBe('raw');
    expect(m.influxVersion).toBe('3.11.5');
    expect(m.tables).toEqual([
      { name: 'cpu', rows: 2, time: 'time', tags: ['node'], fields: [{ name: 'usage', type: 'float64' }, { name: 'label', type: 'utf8' }] },
      { name: 'empty_t', rows: 0, time: 'time', tags: [], fields: [{ name: 'f', type: 'float64' }] },
    ]);
    const csv = strFromU8(zip['cpu.csv']);
    expect(csv.split('\n')[0]).toBe('time,node,usage,label');
    expect(csv.split('\n')[1]).toContain('"a,b"'); // échappement CSV (virgule)
    expect(csv.split('\n')[2]).toBe(`${iso(t0 + 300)},n1,2.5,`); // label null → vide
    // Compagnon I3 (plan 20) : MÊME JSON à côté du ZIP, écrit après le rename.
    // INF-E (plan 54 — D4) — add-only : le compagnon porte EN PLUS le sha256
    // du ZIP final (le manifeste interne ne peut pas contenir sa propre empreinte).
    const companion = path.join(backupDir, r.file.slice(0, -'.zip'.length) + '.manifest.json');
    expect(existsSync(companion)).toBe(true);
    const inner = JSON.parse(strFromU8(zip['manifest.json'])) as Record<string, unknown>;
    expect(JSON.parse(readFileSync(companion, 'utf8'))).toEqual({ ...inner, sha256: expect.any(String) });
    // Pas de résidu .part.
    expect(existsSync(`${full}.part`)).toBe(false);
  });

  it('backupDatabase : tranche SQL réduite (lot 4c — limite string V8 ~512 Mo sur les grosses tables)', async () => {
    const backupDir = path.join(dir, 'backups');
    let capturedOpts: { chunkDays?: number } | undefined;
    const archiver = new InfluxArchiver(
      makeCtx(
        dir,
        async () => [],
        {
          listTables: async () => ['cpu'],
          tableSchema: async () => ({ time: 'time', tags: [], fields: [{ name: 'f', type: 'float64' }] }),
          // min/max RÉELS : sans plage, backupDatabase saute le streaming
          // (`p.from && p.max` falsy → forEachSqlChunk jamais appelé).
          querySql: async () => [{ min: '2026-01-01T00:00:00Z', max: '2026-01-02T00:00:00Z' }],
          getServerInfo: async () => ({ version: '3.11.5', raw: {} }),
          forEachSqlChunk: async (
            _db: string,
            _buildSql: (f: string, t: string) => string,
            _from: number,
            _to: number,
            _onChunk: (rows: SqlRow[], cf: number, ct: number) => void | Promise<void>,
            opts?: { chunkDays?: number },
          ) => {
            capturedOpts = opts;
            return 0;
          },
        },
        backupDir,
      ),
    );
    const r = await archiver.backupDatabase('raw', { auto: true });
    // La fenêtre 30 j dépassait la limite de chaîne V8 sur raw/rrd (mesuré en
    // live le 2026-12-22, premier cycle auto) → la sauvegarde découpe en 1 j
    // (contenu CSV identique, requêtes plus petites).
    expect(capturedOpts?.chunkDays).toBe(1);
    // Manifeste compagnon : drapeau auto (la purge ne touche que celles-ci).
    const companion = JSON.parse(
      readFileSync(path.join(backupDir, r.file.slice(0, -'.zip'.length) + '.manifest.json'), 'utf8'),
    ) as { auto?: boolean; endpointId?: string };
    expect(companion.auto).toBe(true);
    expect(companion.endpointId).toBeUndefined(); // global → champ absent
  });

  it('backupDatabase : shard → nommage à plat backup-<endpointId>-<db>-… + manifeste endpointId (lot 4a)', async () => {
    const backupDir = path.join(dir, 'backups');
    // Client shard factice (opts.client remplace le global — backupDatabase le respecte).
    const shardClient = {
      listTables: async () => [],
      tableSchema: async () => null,
      querySql: async () => [],
      getServerInfo: async () => ({ version: '3.11.5', raw: {} }),
      forEachSqlChunk: async () => 0,
    };
    const archiver = new InfluxArchiver(makeCtx(dir, async () => [], {}, backupDir));
    const r = await archiver.backupDatabase('raw', { auto: true, endpointId: 'ep-a', client: shardClient as never });
    expect(r.file).toMatch(/^backup-ep-a-raw-\d{4}-\d{2}-\d{2}-\d{6}\.zip$/);
    const companion = JSON.parse(
      readFileSync(path.join(backupDir, r.file.slice(0, -'.zip'.length) + '.manifest.json'), 'utf8'),
    ) as { auto?: boolean; endpointId?: string };
    expect(companion).toMatchObject({ auto: true, endpointId: 'ep-a' });
  });

  it('backupDatabase : plusieurs tranches → en-tête une seule fois, CSV identique à la v1', async () => {
    const t0 = 1767225600; // 2026-01-01T00:00:00Z
    const iso = (ts: number) => new Date(ts * 1000).toISOString().replace('.000Z', 'Z');
    const chunk1: SqlRow[] = [{ time: iso(t0), node: 'n1', usage: 1.5 }];
    const chunk2: SqlRow[] = [{ time: iso(t0 + 300), node: 'n1', usage: 2.5 }];
    const backupDir = path.join(dir, 'backups');
    const archiver = new InfluxArchiver(
      makeCtx(
        dir,
        async () => [],
        {
          listTables: async () => ['cpu'],
          tableSchema: async () => ({ time: 'time', tags: ['node'], fields: [{ name: 'usage', type: 'float64' }] }),
          querySql: async () => [{ min: chunk1[0].time, max: chunk2[0].time }],
          // Deux tranches déversées successivement (le découpage 30 j réel est
          // testé dans influx.test.ts) : l'entrée CSV doit valoir la concaténation
          // des tranches AVEC un seul en-tête — identité octet pour octet v1.
          forEachSqlChunk: async (
            _db: string,
            _b: (f: string, t: string) => string,
            from: number,
            to: number,
            onChunk: (chunkRows: SqlRow[], cf: number, ct: number) => void | Promise<void>,
          ) => {
            await onChunk(chunk1, from, from + 100);
            await onChunk(chunk2, from + 100, to);
            return 2;
          },
        },
        backupDir,
      ),
    );
    const r = await archiver.backupDatabase('raw');
    expect(r.totalRows).toBe(2);
    const zip = unzipSync(readFileSync(path.join(backupDir, r.file)));
    expect(strFromU8(zip['cpu.csv'])).toBe(`time,node,usage\n${iso(t0)},n1,1.5\n${iso(t0 + 300)},n1,2.5\n`);
  });

  it('backupDatabase : opts.tables (INF-E plan 54 — D12) → sous-ensemble sauvegardé, manifeste exact', async () => {
    const t0 = 1767225600; // 2026-01-01T00:00:00Z
    const iso = (ts: number) => new Date(ts * 1000).toISOString().replace('.000Z', 'Z');
    const backupDir = path.join(dir, 'backups');
    const archiver = new InfluxArchiver(
      makeCtx(
        dir,
        async () => [],
        {
          listTables: async () => ['cpu', 'mem'],
          tableSchema: async () => ({ time: 'time', tags: [], fields: [{ name: 'usage', type: 'float64' }] }),
          querySql: async () => [{ min: iso(t0), max: iso(t0 + 300) }],
          forEachSqlChunk: async (
            _db: string,
            _b: (f: string, t: string) => string,
            from: number,
            _to: number,
            onChunk: (chunkRows: SqlRow[], cf: number, ct: number) => void | Promise<void>,
          ) => {
            await onChunk([{ time: iso(t0), usage: 1.5 }], from, from + 100);
            return 1;
          },
        },
        backupDir,
      ),
    );
    // 'inconnue' → ignorée silencieusement (le manifeste liste le réellement sauvegardé).
    const r = await archiver.backupDatabase('raw', { tables: ['cpu', 'inconnue'] });
    expect(r.tables.map((t) => t.table)).toEqual(['cpu']);
    const zip = unzipSync(readFileSync(path.join(backupDir, r.file)));
    expect(Object.keys(zip).filter((k) => k.endsWith('.csv'))).toEqual(['cpu.csv']);
    const companion = JSON.parse(
      readFileSync(path.join(backupDir, r.file.slice(0, -'.zip'.length) + '.manifest.json'), 'utf8'),
    ) as { tables: Array<{ name: string }> };
    expect(companion.tables.map((t) => t.name)).toEqual(['cpu']);
  });

  it('68 W2 — ranges PAR table : lignes hors plage non écrites (manifeste honnête)', async () => {
    const t0 = 1767225600;
    const iso = (ts: number) => new Date(ts * 1000).toISOString().replace('.000Z', 'Z');
    const backupDir = path.join(dir, 'backups');
    const archiver = new InfluxArchiver(
      makeCtx(
        dir,
        async () => [],
        {
          listTables: async () => ['cpu'],
          tableSchema: async () => ({ time: 'time', tags: [], fields: [{ name: 'usage', type: 'float64' }] }),
          querySql: async () => [{ min: iso(t0), max: iso(t0 + 200) }],
          forEachSqlChunk: async (
            _db: string,
            _b: (f: string, t: string) => string,
            from: number,
            _to: number,
            onChunk: (chunkRows: SqlRow[], cf: number, ct: number) => void | Promise<void>,
          ) => {
            await onChunk(
              [{ time: iso(t0), usage: 1 }, { time: iso(t0 + 100), usage: 2 }, { time: iso(t0 + 200), usage: 3 }],
              from,
              from + 300,
            );
            return 3;
          },
        },
        backupDir,
      ),
    );
    const r = await archiver.backupDatabase('raw', { ranges: { cpu: { from: t0 + 50, to: t0 + 150 } } });
    expect(r.tables[0].rows).toBe(1); // seule la ligne t0+100 dans [t0+50, t0+150)
    const zip = unzipSync(readFileSync(path.join(backupDir, r.file)));
    const csv = strFromU8(zip['cpu.csv']).trim().split('\n');
    expect(csv).toHaveLength(2); // en-tête + 1 ligne
    expect(csv[1]).toContain('2');
  });

  it('backupDatabase : échec en cours → .part supprimé, ni ZIP ni compagnon', async () => {
    const t0 = 1767225600;
    const iso = (ts: number) => new Date(ts * 1000).toISOString().replace('.000Z', 'Z');
    const backupDir = path.join(dir, 'backups');
    const archiver = new InfluxArchiver(
      makeCtx(
        dir,
        async () => [],
        {
          listTables: async () => ['ok_t', 'bad_t'],
          tableSchema: async () => ({ time: 'time', tags: [], fields: [{ name: 'f', type: 'float64' }] }),
          querySql: async () => [{ min: iso(t0), max: iso(t0 + 300) }],
          forEachSqlChunk: async (
            _db: string,
            buildSql: (f: string, t: string) => string,
            from: number,
            to: number,
            onChunk: (chunkRows: SqlRow[], cf: number, ct: number) => void | Promise<void>,
          ) => {
            if (buildSql('x', 'y').includes('"bad_t"')) {
              throw new Error('InfluxDB query_sql raw → HTTP 500: boom'); // ≠ table absente → propagé
            }
            await onChunk([{ time: iso(t0), f: 1 }], from, to);
            return 1;
          },
        },
        backupDir,
      ),
    );
    await expect(archiver.backupDatabase('raw')).rejects.toThrow(/boom/);
    // Rien de visible : ni ZIP final, ni .part, ni compagnon.
    expect(readdirSync(backupDir).filter((f) => f.startsWith('backup-'))).toEqual([]);
  });

  it('listBackups : manifestes lus + tri décroissant + non-backup ignoré', async () => {
    const backupDir = path.join(dir, 'backups');
    mkdirSync(backupDir, { recursive: true });
    const mk = (file: string, db: string, createdAt: string, rows: number) => {
      const manifest = { db, createdAt, influxVersion: null, tables: [{ name: 't', rows, time: 'time', tags: [], fields: [] }] };
      writeFileSync(path.join(backupDir, file), Buffer.from(zipSync({ 'manifest.json': strToU8(JSON.stringify(manifest)) })));
    };
    mk('backup-raw-2026-11-25-190000.zip', 'raw', '2026-11-25T19:00:00.000Z', 10);
    mk('backup-raw-2026-11-24-100000.zip', 'raw', '2026-11-24T10:00:00.000Z', 5);
    writeFileSync(path.join(backupDir, 'export-x.zip'), 'pas une sauvegarde');
    const archiver = new InfluxArchiver(makeCtx(dir, async () => [], {}, backupDir));
    const list = archiver.listBackups();
    expect(list.map((b) => b.file)).toEqual(['backup-raw-2026-11-25-190000.zip', 'backup-raw-2026-11-24-100000.zip']);
    expect(list[0]).toMatchObject({ db: 'raw', tables: 1, rows: 10 });
    // INF-D (plan 53) — add-only : noms + nb de lignes PAR table (cases à cocher web).
    expect(list[0].tableList).toEqual([{ name: 't', rows: 10 }]);
    // Migration paresseuse I3 : les ZIP v1 (sans compagnon) ont été migrés.
    expect(existsSync(path.join(backupDir, 'backup-raw-2026-11-25-190000.manifest.json'))).toBe(true);
    expect(existsSync(path.join(backupDir, 'backup-raw-2026-11-24-100000.manifest.json'))).toBe(true);
  });

  it('listBackups : compagnon valide → ZIP corrompu quand même listé (ZIP jamais ouvert)', async () => {
    const backupDir = path.join(dir, 'backups');
    mkdirSync(backupDir, { recursive: true });
    const manifest = {
      db: 'raw',
      createdAt: '2026-12-01T10:00:00.000Z',
      influxVersion: null,
      tables: [{ name: 't', rows: 7, time: 'time', tags: [], fields: [] }],
    };
    // ZIP illisible + compagnon valide (cas v2 : listBackups lit le compagnon seul).
    writeFileSync(path.join(backupDir, 'backup-raw-2026-12-01-100000.zip'), 'PAS UN ZIP');
    writeFileSync(path.join(backupDir, 'backup-raw-2026-12-01-100000.manifest.json'), JSON.stringify(manifest));
    const archiver = new InfluxArchiver(makeCtx(dir, async () => [], {}, backupDir));
    const list = archiver.listBackups();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ file: 'backup-raw-2026-12-01-100000.zip', db: 'raw', tables: 1, rows: 7 });
  });

  it('listBackups : drapeaux auto/endpointId exposés (INF-E planificateur — add-only, champs absents sinon)', () => {
    const backupDir = path.join(dir, 'backups');
    mkdirSync(backupDir, { recursive: true });
    const mk = (file: string, manifest: Record<string, unknown>) => {
      writeFileSync(path.join(backupDir, file), 'ZIP-factice'); // compagnon valide → ZIP jamais ouvert
      writeFileSync(path.join(backupDir, file.replace(/\.zip$/, '.manifest.json')), JSON.stringify(manifest));
    };
    mk('backup-raw-auto.zip', { db: 'raw', createdAt: '2026-12-27T01:00:00.000Z', tables: [], auto: true, endpointId: 'ep-a' });
    mk('backup-raw-man.zip', { db: 'raw', createdAt: '2026-12-27T02:00:00.000Z', tables: [] });
    const archiver = new InfluxArchiver(makeCtx(dir, async () => [], {}, backupDir));
    const list = archiver.listBackups();
    expect(list.map((b) => b.file)).toEqual(['backup-raw-man.zip', 'backup-raw-auto.zip']); // tri DESC
    expect(list[0]!.auto).toBeUndefined(); // manuelle → champs absents (spread conditionnel)
    expect(list[0]!.endpointId).toBeUndefined();
    expect(list[1]!.auto).toBe(true);
    expect(list[1]!.endpointId).toBe('ep-a');
  });

  it('listBackups : ZIP v1 sans compagnon → listé + compagnon créé, puis ZIP plus ouvert', async () => {
    const backupDir = path.join(dir, 'backups');
    mkdirSync(backupDir, { recursive: true });
    const manifest = {
      db: 'raw',
      createdAt: '2026-11-25T18:41:23.000Z',
      influxVersion: '3.11.5',
      tables: [{ name: 't', rows: 10, time: 'time', tags: [], fields: [] }],
    };
    const zipFile = path.join(backupDir, 'backup-raw-2026-11-25-184123.zip');
    writeFileSync(
      zipFile,
      Buffer.from(zipSync({ 'manifest.json': strToU8(JSON.stringify(manifest)), 't.csv': strToU8('time\n') })),
    );
    const archiver = new InfluxArchiver(makeCtx(dir, async () => [], {}, backupDir));
    // 1ᵉr appel : ZIP v1 lu UNE fois (filter manifest.json), compagnon créé.
    expect(archiver.listBackups()).toHaveLength(1);
    const companion = path.join(backupDir, 'backup-raw-2026-11-25-184123.manifest.json');
    expect(existsSync(companion)).toBe(true);
    expect(JSON.parse(readFileSync(companion, 'utf8'))).toEqual(manifest);
    // 2ᵉ appel : le compagnon suffit — le ZIP est corrompu entre-temps, toujours listé.
    writeFileSync(zipFile, 'corrompu');
    expect(archiver.listBackups()).toHaveLength(1);
  });

  it('listBackups : dossier absent → []', async () => {
    const archiver = new InfluxArchiver(makeCtx(dir, async () => [], {}, path.join(dir, 'absent')));
    expect(archiver.listBackups()).toEqual([]);
  });

  it('restoreBackup : round-trip backup → restore (createDatabase + createTable + line-protocol)', async () => {
    const t0 = 1767225600; // 2026-01-01T00:00:00Z
    const iso = (ts: number) => new Date(ts * 1000).toISOString().replace('.000Z', 'Z');
    const rows: SqlRow[] = [
      { time: iso(t0), node: 'n1', usage: 1.5, label: 'a,b' },
      { time: iso(t0 + 300), node: 'n1', usage: 2.5, label: null },
    ];
    const backupDir = path.join(dir, 'backups');
    const archiver = new InfluxArchiver(
      makeCtx(
        dir,
        async () => [], // querySqlChunked : plus appelé par backupDatabase (plan 20)
        {
          listTables: async () => ['cpu'],
          tableSchema: async () => ({ time: 'time', tags: ['node'], fields: [{ name: 'usage', type: 'float64' }, { name: 'label', type: 'utf8' }] }),
          querySql: async (_db: string, sql: string) =>
            sql.includes('"cpu"') ? [{ min: rows[0].time, max: rows[1].time }] : [{ min: null, max: null }],
          forEachSqlChunk: async (
            _db: string,
            buildSql: (f: string, t: string) => string,
            from: number,
            to: number,
            onChunk: (chunkRows: SqlRow[], cf: number, ct: number) => void | Promise<void>,
          ) => {
            const data = buildSql('x', 'y').includes('"cpu"') ? rows : [];
            if (data.length > 0) await onChunk(data, from, to);
            return data.length;
          },
        },
        backupDir,
      ),
    );
    const r = await archiver.backupDatabase('raw');

    // Restauration : mock frais qui capture createDatabase / createTable / writeLp.
    const calls: { createDb: string[]; createTable: Array<[string, string, string[], unknown[]]>; lp: string[][] } = {
      createDb: [],
      createTable: [],
      lp: [],
    };
    const archiver2 = new InfluxArchiver(
      makeCtx(
        dir,
        async () => [],
        {
          createDatabase: async (db: string) => {
            calls.createDb.push(db);
          },
          createTable: async (db: string, table: string, tags: string[], fields: unknown[]) => {
            calls.createTable.push([db, table, tags, fields]);
          },
          writeLp: async (_db: string, lines: string[]) => {
            calls.lp.push([...lines]);
          },
        },
        backupDir,
      ),
    );
    const res = await archiver2.restoreBackup(r.file);
    expect(res.db).toBe('raw');
    expect(res.tables).toMatchObject([{ table: 'cpu', rows: 2, written: 2, skipped: 0 }]);
    expect(calls.createDb).toEqual(['raw']);
    expect(calls.createTable).toEqual([
      ['raw', 'cpu', ['node'], [{ name: 'usage', type: 'float64' }, { name: 'label', type: 'utf8' }]],
    ]);
    expect(calls.lp).toHaveLength(1);
    expect(calls.lp[0]).toEqual([
      `cpu,node=n1 usage=1.5,label="a,b" ${nsOf(t0)}`, // string avec virgule + tag
      `cpu,node=n1 usage=2.5 ${nsOf(t0 + 300)}`, // label vide → champ omis
    ]);
  });

  it('restoreBackup : champ absent → skipped (line-protocol exige ≥ 1 champ)', async () => {
    const backupDir = path.join(dir, 'backups');
    mkdirSync(backupDir, { recursive: true });
    const file = 'backup-t-2026-01-01-000000.zip';
    const manifest = {
      db: 't',
      createdAt: '2026-01-01T00:00:00.000Z',
      influxVersion: null,
      tables: [{ name: 't1', rows: 2, time: 'time', tags: [], fields: [{ name: 'f', type: 'float64' }] }],
    };
    const csv = 'time,f\n2026-01-01T00:00:00Z,\n2026-01-01T00:00:01Z,42\n';
    writeFileSync(path.join(backupDir, file), Buffer.from(zipSync({ 'manifest.json': strToU8(JSON.stringify(manifest)), 't1.csv': strToU8(csv) })));
    const lp: string[][] = [];
    const archiver = new InfluxArchiver(
      makeCtx(
        dir,
        async () => [],
        {
          createDatabase: async () => undefined,
          createTable: async () => undefined,
          writeLp: async (_db: string, lines: string[]) => {
            lp.push([...lines]);
          },
        },
        backupDir,
      ),
    );
    const res = await archiver.restoreBackup(file);
    expect(res.tables).toMatchObject([{ table: 't1', rows: 2, written: 1, skipped: 1 }]);
    expect(lp[0]).toEqual([`t1 f=42 ${nsOf(1767225601)}`]);
  });

  it('restoreBackup : fichier absent → erreur « backup not found »', async () => {
    const archiver = new InfluxArchiver(makeCtx(dir, async () => [], {}, path.join(dir, 'backups')));
    await expect(archiver.restoreBackup('backup-x.zip')).rejects.toThrow(/backup not found/);
  });

  // ---------- Lot 20.2 : restauration EN FLUX (plan 20a) ----------

  it('restoreBackup : ZIP v1 sans compagnon → manifeste extrait en passe 1 streaming, round-trip identique', async () => {
    const backupDir = path.join(dir, 'backups');
    mkdirSync(backupDir, { recursive: true });
    const t0 = 1767225600;
    const iso = (ts: number) => new Date(ts * 1000).toISOString().replace('.000Z', 'Z');
    const file = 'backup-raw-2026-01-01-000000.zip';
    const manifest = {
      db: 'raw',
      createdAt: '2026-01-01T00:00:00.000Z',
      influxVersion: '3.11.5',
      tables: [
        { name: 'cpu', rows: 2, time: 'time', tags: ['node'], fields: [{ name: 'usage', type: 'float64' }, { name: 'label', type: 'utf8' }] },
      ],
    };
    // v1 : manifest.json en DERNIÈRE entrée (ordre legacy), AUCUN compagnon →
    // le manifeste doit être extrait par une passe 1 streaming du ZIP.
    writeFileSync(
      path.join(backupDir, file),
      Buffer.from(
        zipSync({
          'cpu.csv': strToU8(`time,node,usage,label\n${iso(t0)},n1,1.5,"a,b"\n${iso(t0 + 300)},n1,2.5,\n`),
          'manifest.json': strToU8(JSON.stringify(manifest)),
        }),
      ),
    );
    const lp: string[][] = [];
    const archiver = new InfluxArchiver(
      makeCtx(
        dir,
        async () => [],
        {
          createDatabase: async () => undefined,
          createTable: async () => undefined,
          writeLp: async (_db: string, lines: string[]) => {
            lp.push([...lines]);
          },
        },
        backupDir,
      ),
    );
    const res = await archiver.restoreBackup(file);
    expect(res.db).toBe('raw');
    expect(res.tables).toMatchObject([{ table: 'cpu', rows: 2, written: 2, skipped: 0 }]);
    expect(lp.flat()).toEqual([
      `cpu,node=n1 usage=1.5,label="a,b" ${nsOf(t0)}`,
      `cpu,node=n1 usage=2.5 ${nsOf(t0 + 300)}`,
    ]);
  });

  it('restoreBackup : valeurs piégeantes (virgule, newline, guillemets) → lp identique (round-trip complet)', async () => {
    const t0 = 1767225600;
    const iso = (ts: number) => new Date(ts * 1000).toISOString().replace('.000Z', 'Z');
    const rows: SqlRow[] = [
      { time: iso(t0), s: 'a,b', n: 1 },
      { time: iso(t0 + 1), s: 'line1\nline2', n: 2 }, // NEWLINE dans champ cité CSV
      { time: iso(t0 + 2), s: 'say "hi"', n: 3 }, // guillemets échappés "" côté CSV
    ];
    const backupDir = path.join(dir, 'backups');
    const archiver = new InfluxArchiver(
      makeCtx(
        dir,
        async () => [],
        {
          listTables: async () => ['t1'],
          tableSchema: async () => ({ time: 'time', tags: [], fields: [{ name: 's', type: 'utf8' }, { name: 'n', type: 'float64' }] }),
          querySql: async (_db: string, sql: string) =>
            sql.includes('"t1"') ? [{ min: rows[0].time, max: rows[2].time }] : [{ min: null, max: null }],
          forEachSqlChunk: async (
            _db: string,
            buildSql: (f: string, t: string) => string,
            from: number,
            to: number,
            onChunk: (chunkRows: SqlRow[], cf: number, ct: number) => void | Promise<void>,
          ) => {
            const data = buildSql('x', 'y').includes('"t1"') ? rows : [];
            if (data.length > 0) await onChunk(data, from, to);
            return data.length;
          },
        },
        backupDir,
      ),
    );
    const r = await archiver.backupDatabase('raw');
    const lp: string[][] = [];
    const archiver2 = new InfluxArchiver(
      makeCtx(
        dir,
        async () => [],
        {
          createDatabase: async () => undefined,
          createTable: async () => undefined,
          writeLp: async (_db: string, lines: string[]) => {
            lp.push([...lines]);
          },
        },
        backupDir,
      ),
    );
    const res = await archiver2.restoreBackup(r.file);
    expect(res.tables).toMatchObject([{ table: 't1', rows: 3, written: 3, skipped: 0 }]);
    // Valeurs reconstruites à l'identique : le round-trip CSV (cités, "" échappés,
    // newlines) restitue exactement la valeur d'origine, re-échappée par
    // escapeFieldString (règles d'échappement testées dans influx.test.ts — ici
    // on vérifie le CSV, pas l'échappement).
    expect(lp.flat()).toEqual([
      `t1 s=${escapeFieldString('a,b')},n=1 ${nsOf(t0)}`,
      `t1 s=${escapeFieldString('line1\nline2')},n=2 ${nsOf(t0 + 1)}`,
      `t1 s=${escapeFieldString('say "hi"')},n=3 ${nsOf(t0 + 2)}`,
    ]);
  });

  it('createCsvRowParser : toutes les tailles de morceau ≡ parseCsv (piège : "" coupé, cités multi-lignes)', () => {
    const csv = [
      'time,node,label,note', // en-tête
      '2026-01-01T00:00:00Z,n1,simple,ok', // ligne simple
      '2026-01-01T00:05:00Z,n1,"a,b","has,comma"', // virgules dans champs cités
      '2026-01-01T00:10:00Z,n2,"line1\nline2",multi', // NEWLINE dans champ cité
      '2026-01-01T00:15:00Z,n2,"say ""hi""",quote', // "" échappé dans champ cité
      '2026-01-01T00:20:00Z,n3,,empty', // champ vide
      '',
    ].join('\n');
    const ref = parseCsv(csv);
    expect(ref).toHaveLength(6);
    for (const chunkSize of [1, 2, 3, 5, 7, 13, 64, 997, 1000]) {
      const p = createCsvRowParser();
      const rows: string[][] = [];
      for (let i = 0; i < csv.length; i += chunkSize) {
        rows.push(...p.push(csv.slice(i, i + chunkSize)));
      }
      rows.push(...p.flush());
      expect(rows).toEqual(ref); // identique au parseur texte complet, y compris octet par octet
    }
  });

  it('restoreBackup : annulation (signal) → « restore cancelled », writeLp stoppé au lot courant', async () => {
    const backupDir = path.join(dir, 'backups');
    mkdirSync(backupDir, { recursive: true });
    const file = 'backup-big-2026-01-01-000000.zip';
    const manifest = {
      db: 'big',
      createdAt: '2026-01-01T00:00:00.000Z',
      influxVersion: null,
      tables: [{ name: 't1', rows: 2500, time: 'time', tags: [], fields: [{ name: 'f', type: 'float64' }] }],
    };
    let csv = 'time,f\n';
    for (let i = 0; i < 2500; i++) csv += `2026-01-01T00:00:00Z,${i}\n`;
    writeFileSync(
      path.join(backupDir, file),
      Buffer.from(zipSync({ 't1.csv': strToU8(csv), 'manifest.json': strToU8(JSON.stringify(manifest)) })),
    );
    const ac = new AbortController();
    const lp: string[][] = [];
    const archiver = new InfluxArchiver(
      makeCtx(
        dir,
        async () => [],
        {
          createDatabase: async () => undefined,
          createTable: async () => undefined,
          writeLp: async (_db: string, lines: string[]) => {
            lp.push([...lines]);
            ac.abort(); // annulation APRÈS le 1er lot : le reste ne doit pas partir
          },
        },
        backupDir,
      ),
    );
    await expect(archiver.restoreBackup(file, { signal: ac.signal })).rejects.toThrow(/cancelled/);
    expect(lp).toHaveLength(1); // seulement le 1er lot déjà vidangé — le reste ne part pas
    // 65 W1bis — granularité = morceaux décompressés (plus le chunking 16 Ko
    // compressé qui garantissait exactement 1000) ; le contrat est « lot courant
    // non vide, pas la suite » (2500 lignes → 1 seul appel writeLp).
    expect(lp[0].length).toBeGreaterThan(0);
  });

  it('restoreBackup : tag NULL / colonne absente du CSV → tag omis (valeur vide = lp invalide)', async () => {
    const backupDir = path.join(dir, 'backups');
    mkdirSync(backupDir, { recursive: true });
    const file = 'backup-t-2026-01-01-000000.zip';
    const manifest = {
      db: 't',
      createdAt: '2026-01-01T00:00:00.000Z',
      influxVersion: null,
      tables: [{ name: 'vm_metrics', rows: 3, time: 'time', tags: ['cluster', 'node'], fields: [{ name: 'cpu_pct', type: 'float64' }] }],
    };
    // Colonne `cluster` ABSENTE du header (IOx omet les colonnes tout-NULL du
    // SELECT) + cellule `node` vide sur la 3ᵉ ligne (NULL dans une colonne
    // existante). Les deux → tag OMITTED (une valeur de tag vide est invalide
    // en line-protocol — IOx 400 « Expected tag value »).
    const csv = 'time,node,cpu_pct\n2026-01-01T00:00:00Z,proxmox,1.5\n2026-01-01T00:00:01Z,pve2,2.5\n2026-01-01T00:00:02Z,,3.5\n';
    writeFileSync(
      path.join(backupDir, file),
      Buffer.from(zipSync({ 'vm_metrics.csv': strToU8(csv), 'manifest.json': strToU8(JSON.stringify(manifest)) })),
    );
    const lp: string[][] = [];
    const archiver = new InfluxArchiver(
      makeCtx(
        dir,
        async () => [],
        {
          createDatabase: async () => undefined,
          createTable: async () => undefined,
          writeLp: async (_db: string, lines: string[]) => {
            lp.push([...lines]);
          },
        },
        backupDir,
      ),
    );
    const res = await archiver.restoreBackup(file);
    expect(res.tables).toMatchObject([{ table: 'vm_metrics', rows: 3, written: 3, skipped: 0 }]);
    expect(lp.flat()).toEqual([
      `vm_metrics,node=proxmox cpu_pct=1.5 ${nsOf(1767225600)}`, // cluster absent du CSV → omis
      `vm_metrics,node=pve2 cpu_pct=2.5 ${nsOf(1767225601)}`,
      `vm_metrics cpu_pct=3.5 ${nsOf(1767225602)}`, // node vide → omis ; 1 champ suffisant
    ]);
  });

  // ---- INF-D (plan 53) — restauration maîtrisée : cibles / tables / plage /
  //      essai à blanc / raisons typées / sous-seconde / progression / rejet. ----

  /** Construit un ZIP de sauvegarde (entrées CSV + manifeste en DERNIÈRE entrée). */
  function makeRestoreZip(
    backupDir: string,
    file: string,
    manifest: Record<string, unknown>,
    csvs: Record<string, string>,
  ): void {
    mkdirSync(backupDir, { recursive: true });
    const zip: Record<string, Uint8Array> = {};
    for (const [name, content] of Object.entries(csvs)) zip[name] = strToU8(content);
    zip['manifest.json'] = strToU8(JSON.stringify(manifest)); // P4 : manifeste en dernier
    writeFileSync(path.join(backupDir, file), Buffer.from(zipSync(zip)));
  }

  /**
   * 65 W1bis — ZIP au format du writer DE PROD (`streamZip` : ZipDeflate en
   * flux → data descriptors bit3, tailles réelles dans le seul répertoire
   * central). Régression : l'Unzip incrémental fflate tronquait ce format
   * (EOF mesuré sur les backups réels) — le restore lit désormais par
   * répertoire central.
   */
  function makeStreamingZipDir(
    backupDir: string,
    file: string,
    manifest: Record<string, unknown>,
    csvs: Record<string, string>,
  ): void {
    mkdirSync(backupDir, { recursive: true });
    const out: Uint8Array[] = [];
    const z = new Zip((err, chunk) => {
      if (err) throw err;
      if (chunk && chunk.length > 0) out.push(chunk);
    });
    for (const [name, content] of Object.entries({ ...csvs, 'manifest.json': JSON.stringify(manifest) })) {
      const f = new ZipDeflate(name, { level: 6 });
      z.add(f);
      f.push(strToU8(content), true);
    }
    z.end();
    const total = out.reduce((n, c) => n + c.length, 0);
    const buf = new Uint8Array(total);
    let o = 0;
    for (const c of out) {
      buf.set(c, o);
      o += c.length;
    }
    writeFileSync(path.join(backupDir, file), Buffer.from(buf));
  }

  interface MockTableSchema {
    time: string;
    tags: string[];
    fields: Array<{ name: string; type: string }>;
  }

  /** Mock InfluxClient qui ENREGISTRE tous les appels (sauvegarde + restauration). */
  /** 65 W1 — seconde exacte en ns (chaîne, sans arrondi double). */
  const nsOf = (ts: number) => `${ts}000000000`;

  function makeRestoreMock(opts?: {
    existingDbs?: string[];
    schemaFor?: Record<string, MockTableSchema>;
    overrides?: Record<string, unknown>;
  }): {
    calls: {
      createDatabase: string[];
      createTable: Array<[string, string]>;
      writeLp: Array<{ db: string; lines: string[]; precision: string }>;
      dropTable: Array<[string, string]>;
      listDatabases: number;
      tableSchema: Array<[string, string]>;
    };
    influx: Record<string, unknown>;
  } {
    const calls = {
      createDatabase: [] as string[],
      createTable: [] as Array<[string, string]>,
      writeLp: [] as Array<{ db: string; lines: string[]; precision: string }>,
      // (precision add-only 65 W1 — défaut 's'.)
      dropTable: [] as Array<[string, string]>,
      listDatabases: 0,
      tableSchema: [] as Array<[string, string]>,
    };
    const existing = new Set(opts?.existingDbs ?? []);
    const influx: Record<string, unknown> = {
      enabled: true,
      aggDb: 'consolidated',
      querySqlChunked: async () => [],
      listTables: async () => [],
      tableSchema: async (db: string, table: string) => {
        calls.tableSchema.push([db, table]);
        return opts?.schemaFor?.[table] ?? null;
      },
      querySql: async () => [{ min: null, max: null }],
      forEachSqlChunk: async () => 0,
      createDatabase: async (db: string) => {
        calls.createDatabase.push(db);
        existing.add(db);
      },
      createTable: async (db: string, table: string) => {
        calls.createTable.push([db, table]);
      },
      writeLp: async (db: string, lines: string[], precision?: string) => {
        calls.writeLp.push({ db, lines: [...lines], precision: precision ?? 's' });
      },
      dropTable: async (db: string, table: string) => {
        calls.dropTable.push([db, table]);
      },
      listDatabases: async () => {
        calls.listDatabases++;
        return [...existing].map((name) => ({ name, retention: null }));
      },
      ...opts?.overrides,
    };
    return { calls, influx };
  }

  const isoOf = (ts: number): string => new Date(ts * 1000).toISOString().replace('.000Z', 'Z');

  it('INF-D new-db : restaure vers targetDb (createDatabase + writeLp sur la nouvelle base)', async () => {
    const backupDir = path.join(dir, 'backups');
    const manifest = {
      db: 'raw',
      createdAt: '2026-01-01T00:00:00.000Z',
      influxVersion: null,
      tables: [{ name: 't1', rows: 2, time: 'time', tags: [], fields: [{ name: 'f', type: 'float64' }] }],
    };
    const csv = 'time,f\n2026-01-01T00:00:00Z,1\n2026-01-01T00:00:01Z,2\n';
    makeRestoreZip(backupDir, 'backup-raw-2026-01-01-000000.zip', manifest, { 't1.csv': csv });
    const { calls, influx } = makeRestoreMock({ existingDbs: ['raw'] }); // 'restore_x' n'existe pas
    const archiver = new InfluxArchiver(makeCtx(dir, async () => [], influx, backupDir));
    const res = await archiver.restoreBackup('backup-raw-2026-01-01-000000.zip', { target: 'new-db', targetDb: 'restore_x' });
    expect(res.db).toBe('restore_x');
    expect(res.target).toBe('new-db');
    expect(res.dryRun).toBe(false);
    expect(calls.createDatabase).toContain('restore_x');
    expect(calls.createTable).toContainEqual(['restore_x', 't1']);
    expect(calls.writeLp.every((w) => w.db === 'restore_x')).toBe(true);
    expect(calls.writeLp[0].lines).toHaveLength(2);
    expect(res.tables).toMatchObject([{ table: 't1', rows: 2, written: 2, valid: 2, skipped: 0, schemaOk: true }]);
  });

  it('INF-D new-db : targetDb déjà existant → erreur « database already exists » (pas d’écrasement silencieux)', async () => {
    const backupDir = path.join(dir, 'backups');
    const manifest = {
      db: 'raw',
      createdAt: '2026-01-01T00:00:00.000Z',
      influxVersion: null,
      tables: [{ name: 't1', rows: 1, time: 'time', tags: [], fields: [{ name: 'f', type: 'float64' }] }],
    };
    makeRestoreZip(backupDir, 'backup-raw-x.zip', manifest, { 't1.csv': 'time,f\n2026-01-01T00:00:00Z,1\n' });
    const { calls, influx } = makeRestoreMock({ existingDbs: ['restore_x'] }); // targetDb existe
    const archiver = new InfluxArchiver(makeCtx(dir, async () => [], influx, backupDir));
    await expect(
      archiver.restoreBackup('backup-raw-x.zip', { target: 'new-db', targetDb: 'restore_x' }),
    ).rejects.toThrow(/database already exists/);
    expect(calls.writeLp).toHaveLength(0); // aucune écriture
  });

  it('INF-D replace : sans force → erreur (destructif — garde-fou INF-C)', async () => {
    const backupDir = path.join(dir, 'backups');
    const manifest = {
      db: 'raw',
      createdAt: '2026-01-01T00:00:00.000Z',
      influxVersion: null,
      tables: [{ name: 't1', rows: 1, time: 'time', tags: [], fields: [{ name: 'f', type: 'float64' }] }],
    };
    makeRestoreZip(backupDir, 'backup-raw-x.zip', manifest, { 't1.csv': 'time,f\n2026-01-01T00:00:00Z,1\n' });
    const { calls, influx } = makeRestoreMock();
    const archiver = new InfluxArchiver(makeCtx(dir, async () => [], influx, backupDir));
    await expect(archiver.restoreBackup('backup-raw-x.zip', { target: 'replace' })).rejects.toThrow(/force/);
    expect(calls.dropTable).toHaveLength(0); // aucun drop sans force
  });

  it('INF-D replace : force → sauvegarde de sécurité AVANT drop des tables, puis restauration vers la base d’origine', async () => {
    const backupDir = path.join(dir, 'backups');
    const t0 = 1767225600;
    const manifest = {
      db: 'raw',
      createdAt: '2026-01-01T00:00:00.000Z',
      influxVersion: null,
      tables: [{ name: 't1', rows: 2, time: 'time', tags: ['node'], fields: [{ name: 'f', type: 'float64' }] }],
    };
    const csv = 'time,node,f\n2026-01-01T00:00:00Z,n1,1\n2026-01-01T00:00:01Z,n2,2\n';
    makeRestoreZip(backupDir, 'backup-raw-2026-01-01-000000.zip', manifest, { 't1.csv': csv });
    const { calls, influx } = makeRestoreMock({
      existingDbs: ['raw'],
      overrides: {
        // Mocks de la sauvegarde de sécurité (backupDatabase('raw')) :
        listTables: async () => ['t1'],
        tableSchema: async () => ({ time: 'time', tags: ['node'], fields: [{ name: 'f', type: 'float64' }] }),
        querySql: async (_db: string, sql: string) =>
          sql.includes('"t1"') ? [{ min: isoOf(t0), max: isoOf(t0 + 1) }] : [{ min: null, max: null }],
        forEachSqlChunk: async (
          _db: string,
          buildSql: (f: string, t: string) => string,
          from: number,
          to: number,
          onChunk: (chunkRows: SqlRow[], cf: number, ct: number) => void | Promise<void>,
        ) => {
          const data = buildSql('x', 'y').includes('"t1"')
            ? [{ time: isoOf(t0), node: 'n1', f: 1 }, { time: isoOf(t0 + 1), node: 'n2', f: 2 }]
            : [];
          if (data.length > 0) await onChunk(data, from, to);
          return data.length;
        },
      },
    });
    const archiver = new InfluxArchiver(makeCtx(dir, async () => [], influx, backupDir));
    const res = await archiver.restoreBackup('backup-raw-2026-01-01-000000.zip', { target: 'replace', force: true });
    // Drop des tables sélectionnées (avant la restauration).
    expect(calls.dropTable).toContainEqual(['raw', 't1']);
    // Restauration vers la base d'origine.
    expect(res.db).toBe('raw');
    expect(res.target).toBe('replace');
    expect(calls.writeLp.every((w) => w.db === 'raw')).toBe(true);
    expect(res.tables).toMatchObject([{ table: 't1', written: 2, valid: 2 }]);
    // Sauvegarde de sécurité : avertissement + ZIP créé à côté de la source.
    expect(res.warnings.some((w) => /sauvegarde de sécurité/.test(w))).toBe(true);
    const zips = readdirSync(backupDir).filter((f) => f.endsWith('.zip'));
    expect(zips.length).toBeGreaterThanOrEqual(2);
  });

  it('INF-D tables : sous-ensemble du manifeste → seules les tables sélectionnées sont créées/écrites', async () => {
    const backupDir = path.join(dir, 'backups');
    const manifest = {
      db: 'raw',
      createdAt: '2026-01-01T00:00:00.000Z',
      influxVersion: null,
      tables: [
        { name: 't1', rows: 1, time: 'time', tags: [], fields: [{ name: 'f', type: 'float64' }] },
        { name: 't2', rows: 1, time: 'time', tags: [], fields: [{ name: 'f', type: 'float64' }] },
      ],
    };
    makeRestoreZip(backupDir, 'backup-raw-x.zip', manifest, {
      't1.csv': 'time,f\n2026-01-01T00:00:00Z,1\n',
      't2.csv': 'time,f\n2026-01-01T00:00:00Z,2\n',
    });
    const { calls, influx } = makeRestoreMock();
    const archiver = new InfluxArchiver(makeCtx(dir, async () => [], influx, backupDir));
    const res = await archiver.restoreBackup('backup-raw-x.zip', { tables: ['t2'] });
    expect(calls.createTable.map(([, t]) => t)).toEqual(['t2']); // seule t2 créée
    expect(res.tables).toHaveLength(1);
    expect(res.tables[0].table).toBe('t2');
    expect(calls.writeLp[0].lines).toEqual([`t2 f=2 ${nsOf(1767225600)}`]);
  });

  it('INF-D tables : nom hors manifeste → erreur (liste blanche D2)', async () => {
    const backupDir = path.join(dir, 'backups');
    const manifest = {
      db: 'raw',
      createdAt: '2026-01-01T00:00:00.000Z',
      influxVersion: null,
      tables: [{ name: 't1', rows: 1, time: 'time', tags: [], fields: [{ name: 'f', type: 'float64' }] }],
    };
    makeRestoreZip(backupDir, 'backup-raw-x.zip', manifest, { 't1.csv': 'time,f\n2026-01-01T00:00:00Z,1\n' });
    const { calls, influx } = makeRestoreMock();
    const archiver = new InfluxArchiver(makeCtx(dir, async () => [], influx, backupDir));
    await expect(archiver.restoreBackup('backup-raw-x.zip', { tables: ['inconnue'] })).rejects.toThrow(/table hors manifeste/);
    expect(calls.writeLp).toHaveLength(0);
  });

  it('INF-D plage [from, to) : lignes hors plage ignorées (raison out-of-range)', async () => {
    const backupDir = path.join(dir, 'backups');
    const t0 = 1767225600;
    const manifest = {
      db: 'raw',
      createdAt: '2026-01-01T00:00:00.000Z',
      influxVersion: null,
      tables: [{ name: 't1', rows: 3, time: 'time', tags: [], fields: [{ name: 'f', type: 'float64' }] }],
    };
    // 3 lignes : t0, t0+100, t0+200. Plage [t0+50, t0+150) → seule t0+100.
    const csv = `time,f\n${isoOf(t0)},1\n${isoOf(t0 + 100)},2\n${isoOf(t0 + 200)},3\n`;
    makeRestoreZip(backupDir, 'backup-raw-x.zip', manifest, { 't1.csv': csv });
    const { calls, influx } = makeRestoreMock();
    const archiver = new InfluxArchiver(makeCtx(dir, async () => [], influx, backupDir));
    const res = await archiver.restoreBackup('backup-raw-x.zip', { from: t0 + 50, to: t0 + 150 });
    expect(res.tables[0].written).toBe(1);
    expect(res.tables[0].valid).toBe(1);
    expect(res.tables[0].ignored['out-of-range']).toBe(2);
    expect(res.tables[0].skipped).toBe(2);
    expect(calls.writeLp[0].lines).toEqual([`t1 f=2 ${nsOf(t0 + 100)}`]);
  });

  it('INF-D dryRun : aucune écriture (ni createDatabase, ni writeLp), rapport valid/ignored', async () => {
    const backupDir = path.join(dir, 'backups');
    const t0 = 1767225600;
    const manifest = {
      db: 'raw',
      createdAt: '2026-01-01T00:00:00.000Z',
      influxVersion: null,
      tables: [{ name: 't1', rows: 2, time: 'time', tags: [], fields: [{ name: 'f', type: 'float64' }] }],
    };
    // Ligne 1 valide ; ligne 2 sans horodatage (time vide) → no-timestamp.
    const csv = `time,f\n${isoOf(t0)},1\n,2\n`;
    makeRestoreZip(backupDir, 'backup-raw-x.zip', manifest, { 't1.csv': csv });
    const { calls, influx } = makeRestoreMock();
    const archiver = new InfluxArchiver(makeCtx(dir, async () => [], influx, backupDir));
    const res = await archiver.restoreBackup('backup-raw-x.zip', { dryRun: true });
    // AUCUNE écriture.
    expect(calls.createDatabase).toHaveLength(0);
    expect(calls.createTable).toHaveLength(0);
    expect(calls.writeLp).toHaveLength(0);
    expect(res.dryRun).toBe(true);
    expect(res.tables[0].written).toBe(0); // dry-run : jamais d'écriture
    expect(res.tables[0].valid).toBe(1); // écrirait 1
    expect(res.tables[0].ignored['no-timestamp']).toBe(1);
    expect(res.tables[0].schemaOk).toBe(true);
  });

  it('INF-D dryRun replace : force NON exigé (n’écrit rien)', async () => {
    const backupDir = path.join(dir, 'backups');
    const manifest = {
      db: 'raw',
      createdAt: '2026-01-01T00:00:00.000Z',
      influxVersion: null,
      tables: [{ name: 't1', rows: 1, time: 'time', tags: [], fields: [{ name: 'f', type: 'float64' }] }],
    };
    makeRestoreZip(backupDir, 'backup-raw-x.zip', manifest, { 't1.csv': 'time,f\n2026-01-01T00:00:00Z,1\n' });
    const { calls, influx } = makeRestoreMock();
    const archiver = new InfluxArchiver(makeCtx(dir, async () => [], influx, backupDir));
    const res = await archiver.restoreBackup('backup-raw-x.zip', { target: 'replace', dryRun: true });
    expect(res.dryRun).toBe(true);
    expect(calls.dropTable).toHaveLength(0); // pas de drop en essai à blanc
    expect(calls.writeLp).toHaveLength(0);
  });

  it('INF-D raisons : no-fields (ligne ignorée) + emptyTagOmitted (ligne écrite, tag vide omis)', async () => {
    const backupDir = path.join(dir, 'backups');
    const manifest = {
      db: 'raw',
      createdAt: '2026-01-01T00:00:00.000Z',
      influxVersion: null,
      tables: [{ name: 't1', rows: 3, time: 'time', tags: ['node'], fields: [{ name: 'f', type: 'float64' }] }],
    };
    // L1 : node=n1, f=1 → écrite. L2 : node vide, f=2 → écrite + emptyTagOmitted.
    // L3 : node=n3, f vide → no-fields (ignorée).
    const csv = 'time,node,f\n2026-01-01T00:00:00Z,n1,1\n2026-01-01T00:00:01Z,,2\n2026-01-01T00:00:02Z,n3,\n';
    makeRestoreZip(backupDir, 'backup-raw-x.zip', manifest, { 't1.csv': csv });
    const { influx } = makeRestoreMock();
    const archiver = new InfluxArchiver(makeCtx(dir, async () => [], influx, backupDir));
    const res = await archiver.restoreBackup('backup-raw-x.zip');
    expect(res.tables[0].written).toBe(2);
    expect(res.tables[0].emptyTagOmitted).toBe(1);
    expect(res.tables[0].ignored['no-fields']).toBe(1);
    expect(res.tables[0].skipped).toBe(1);
  });

  it('INF-D subSecondRows : horodatage sous-seconde signalé (seconde conservée — D6)', async () => {
    const backupDir = path.join(dir, 'backups');
    const t0 = 1767225600;
    const manifest = {
      db: 'raw',
      createdAt: '2026-01-01T00:00:00.000Z',
      influxVersion: null,
      tables: [{ name: 't1', rows: 2, time: 'time', tags: [], fields: [{ name: 'f', type: 'float64' }] }],
    };
    // L1 : fraction sous-seconde ; L2 : seconde entière.
    const csv = `time,f\n2026-01-01T00:00:00.123Z,1\n${isoOf(t0 + 1)},2\n`;
    makeRestoreZip(backupDir, 'backup-raw-x.zip', manifest, { 't1.csv': csv });
    const { calls, influx } = makeRestoreMock();
    const archiver = new InfluxArchiver(makeCtx(dir, async () => [], influx, backupDir));
    const res = await archiver.restoreBackup('backup-raw-x.zip');
    expect(res.tables[0].subSecondRows).toBe(1);
    // 65 W1 — fraction ISO perdue (floor) mais seconde exacte réécrite en ns.
    expect(calls.writeLp[0].lines).toEqual([`t1 f=1 ${nsOf(t0)}`, `t1 f=2 ${nsOf(t0 + 1)}`]);
  });

  it('65 W1 : ns ENTIER du CSV réécrit tel quel (precision ns + nsPreserved + subSecondRows)', async () => {
    const backupDir = path.join(dir, 'backups');
    const manifest = {
      db: 'raw',
      createdAt: '2026-01-01T00:00:00.000Z',
      influxVersion: null,
      tables: [{ name: 't1', rows: 2, time: 'time', tags: [], fields: [{ name: 'f', type: 'float64' }] }],
    };
    // L1 : ns entier avec fraction de seconde ; L2 : ns entier pile à la seconde.
    const csv = 'time,f\n1767225600123456789,1\n1767225601000000000,2\n';
    makeRestoreZip(backupDir, 'backup-raw-x.zip', manifest, { 't1.csv': csv });
    const { calls, influx } = makeRestoreMock();
    const archiver = new InfluxArchiver(makeCtx(dir, async () => [], influx, backupDir));
    const res = await archiver.restoreBackup('backup-raw-x.zip');
    expect(res.tables[0].subSecondRows).toBe(2); // granularité ns par nature
    expect(res.tables[0].nsPreserved).toBe(true);
    // Chaînes ns RÉÉCRITES TELLES QUELLES (aucun arrondi double) + precision ns.
    expect(calls.writeLp[0].lines).toEqual(['t1 f=1 1767225600123456789', 't1 f=2 1767225601000000000']);
    expect(calls.writeLp[0].precision).toBe('ns');
  });

  it("65 W1 : ns='seconds' → comportement historique (precision s ; ns entier = no-timestamp)", async () => {
    const backupDir = path.join(dir, 'backups');
    const t0 = 1767225600;
    const manifest = {
      db: 'raw',
      createdAt: '2026-01-01T00:00:00.000Z',
      influxVersion: null,
      tables: [{ name: 't1', rows: 2, time: 'time', tags: [], fields: [{ name: 'f', type: 'float64' }] }],
    };
    const csv = `time,f\n${isoOf(t0)},1\n1767225600123456789,2\n`;
    makeRestoreZip(backupDir, 'backup-raw-x.zip', manifest, { 't1.csv': csv });
    const { calls, influx } = makeRestoreMock();
    const archiver = new InfluxArchiver(makeCtx(dir, async () => [], influx, backupDir));
    const res = await archiver.restoreBackup('backup-raw-x.zip', { ns: 'seconds' });
    expect(res.tables[0].nsPreserved).toBe(false);
    // L2 (ns entier) : non reconnu en mode seconds → no-timestamp (historique).
    expect(res.tables[0].written).toBe(1);
    expect(res.tables[0].ignored['no-timestamp']).toBe(1);
    expect(calls.writeLp[0].lines).toEqual([`t1 f=1 ${t0}`]);
    expect(calls.writeLp[0].precision).toBe('s');
  });

  it('65 W1 : plage PAR table prime sur la globale (ranges[t] > from/to globaux)', async () => {
    const backupDir = path.join(dir, 'backups');
    const t0 = 1767225600;
    const manifest = {
      db: 'raw',
      createdAt: '2026-01-01T00:00:00.000Z',
      influxVersion: null,
      tables: [
        { name: 't1', rows: 2, time: 'time', tags: [], fields: [{ name: 'f', type: 'float64' }] },
        { name: 't2', rows: 2, time: 'time', tags: [], fields: [{ name: 'f', type: 'float64' }] },
      ],
    };
    // Globale [t0+50, t0+150) ; plage dédiée t1 [t0, t0+50) → t1 ne garde QUE t0,
    // t2 suit la globale (t0+100).
    const csv = `time,f\n${isoOf(t0)},X\n${isoOf(t0 + 100)},Y\n`;
    makeRestoreZip(backupDir, 'backup-raw-x.zip', manifest, {
      't1.csv': csv.replace('X', '1').replace('Y', '2'),
      't2.csv': csv.replace('X', '3').replace('Y', '4'),
    });
    const { calls, influx } = makeRestoreMock();
    const archiver = new InfluxArchiver(makeCtx(dir, async () => [], influx, backupDir));
    const res = await archiver.restoreBackup('backup-raw-x.zip', {
      from: t0 + 50,
      to: t0 + 150,
      ranges: { t1: { from: t0, to: t0 + 50 } },
    });
    const byTable = new Map(res.tables.map((t) => [t.table, t]));
    expect(byTable.get('t1')?.written).toBe(1);
    expect(byTable.get('t1')?.ignored['out-of-range']).toBe(1); // t0+100 hors [t0, t0+50)
    expect(byTable.get('t2')?.written).toBe(1);
    expect(byTable.get('t2')?.ignored['out-of-range']).toBe(1); // t0 hors globale
    const lpAll = calls.writeLp.flatMap((c) => c.lines);
    expect(lpAll).toContain(`t1 f=1 ${nsOf(t0)}`);
    expect(lpAll).toContain(`t2 f=4 ${nsOf(t0 + 100)}`);
  });

  it('65 W1 : ranges clé hors manifeste → erreur (liste blanche)', async () => {
    const backupDir = path.join(dir, 'backups');
    const manifest = {
      db: 'raw',
      createdAt: '2026-01-01T00:00:00.000Z',
      influxVersion: null,
      tables: [{ name: 't1', rows: 1, time: 'time', tags: [], fields: [{ name: 'f', type: 'float64' }] }],
    };
    makeRestoreZip(backupDir, 'backup-raw-x.zip', manifest, { 't1.csv': 'time,f\n2026-01-01T00:00:00Z,1\n' });
    const { calls, influx } = makeRestoreMock();
    const archiver = new InfluxArchiver(makeCtx(dir, async () => [], influx, backupDir));
    await expect(
      archiver.restoreBackup('backup-raw-x.zip', { ranges: { hors: { from: 0, to: 10 } } }),
    ).rejects.toThrow(/ranges: table hors manifeste/);
    expect(calls.writeLp).toHaveLength(0);
  });

  it('65 W1bis : ZIP streaming (data descriptors bit3 — format writer prod) → restore par répertoire central', async () => {
    const backupDir = path.join(dir, 'backups');
    const t0 = 1767225600;
    const manifest = {
      db: 'raw',
      createdAt: '2026-01-01T00:00:00.000Z',
      influxVersion: null,
      tables: [{ name: 't1', rows: 2, time: 'time', tags: [], fields: [{ name: 'f', type: 'float64' }] }],
    };
    makeStreamingZipDir(backupDir, 'backup-raw-x.zip', manifest, {
      't1.csv': `time,f\n${isoOf(t0)},1\n${isoOf(t0 + 1)},2\n`,
      'ignored.csv': 'time,f\n2026-01-01T00:00:00Z,9\n', // hors manifeste — jamais lue
    });
    // Sanity : le ZIP porte bien bit3 (data descriptors — en-tête local à csize 0).
    const raw = readFileSync(path.join(backupDir, 'backup-raw-x.zip'));
    expect(raw.readUInt16LE(6) & 8).toBe(8);
    const { calls, influx } = makeRestoreMock();
    const archiver = new InfluxArchiver(makeCtx(dir, async () => [], influx, backupDir));
    const res = await archiver.restoreBackup('backup-raw-x.zip');
    expect(res.tables).toMatchObject([{ table: 't1', rows: 2, written: 2, skipped: 0 }]);
    expect(calls.writeLp[0].lines).toEqual([`t1 f=1 ${nsOf(t0)}`, `t1 f=2 ${nsOf(t0 + 1)}`]);
    expect(calls.writeLp[0].precision).toBe('ns');
  });

  it('INF-D onTable : progression par table (done/total/table)', async () => {
    const backupDir = path.join(dir, 'backups');
    const manifest = {
      db: 'raw',
      createdAt: '2026-01-01T00:00:00.000Z',
      influxVersion: null,
      tables: [
        { name: 't1', rows: 1, time: 'time', tags: [], fields: [{ name: 'f', type: 'float64' }] },
        { name: 't2', rows: 1, time: 'time', tags: [], fields: [{ name: 'f', type: 'float64' }] },
      ],
    };
    makeRestoreZip(backupDir, 'backup-raw-x.zip', manifest, {
      't1.csv': 'time,f\n2026-01-01T00:00:00Z,1\n',
      't2.csv': 'time,f\n2026-01-01T00:00:00Z,2\n',
    });
    const { influx } = makeRestoreMock();
    const archiver = new InfluxArchiver(makeCtx(dir, async () => [], influx, backupDir));
    const progress: Array<[number, number, string]> = [];
    await archiver.restoreBackup('backup-raw-x.zip', {
      onTable: (done, total, table) => progress.push([done, total, table]),
    });
    expect(progress).toHaveLength(2);
    expect(progress.every(([, total]) => total === 2)).toBe(true);
    expect(progress.map(([, , t]) => t).sort()).toEqual(['t1', 't2']);
    expect(progress.map(([done]) => done).sort()).toEqual([1, 2]);
  });

  it('INF-D rejected : lot refusé par writeLp → lignes comptées rejected + avertissement (le reste continue)', async () => {
    const backupDir = path.join(dir, 'backups');
    const t0 = 1767225600;
    const manifest = {
      db: 'raw',
      createdAt: '2026-01-01T00:00:00.000Z',
      influxVersion: null,
      tables: [{ name: 't1', rows: 2, time: 'time', tags: [], fields: [{ name: 'f', type: 'float64' }] }],
    };
    const csv = `time,f\n${isoOf(t0)},1\n${isoOf(t0 + 1)},2\n`;
    makeRestoreZip(backupDir, 'backup-raw-x.zip', manifest, { 't1.csv': csv });
    const { influx } = makeRestoreMock({
      overrides: {
        writeLp: async () => {
          throw new Error('InfluxDB write → HTTP 400: bad row');
        },
      },
    });
    const archiver = new InfluxArchiver(makeCtx(dir, async () => [], influx, backupDir));
    const res = await archiver.restoreBackup('backup-raw-x.zip');
    expect(res.tables[0].ignored.rejected).toBe(2);
    expect(res.tables[0].written).toBe(0); // les 2 lignes du lot refusé
    expect(res.warnings.some((w) => /lot refusé/.test(w))).toBe(true);
  });

  it('backupDatabase : en-tête = SCHÉMA (IOx omet les clés NULL des lignes JSON)', async () => {
    const t0 = 1767225600;
    const iso = (ts: number) => new Date(ts * 1000).toISOString().replace('.000Z', 'Z');
    const backupDir = path.join(dir, 'backups');
    const archiver = new InfluxArchiver(
      makeCtx(
        dir,
        async () => [],
        {
          listTables: async () => ['vm_metrics'],
          tableSchema: async () => ({ time: 'time', tags: ['cluster'], fields: [{ name: 'cpu_pct', type: 'float64' }] }),
          querySql: async (_db: string, sql: string) =>
            sql.includes('"vm_metrics"') ? [{ min: iso(t0), max: iso(t0 + 300) }] : [{ min: null, max: null }],
          // 1ʳᵉ tranche : clés SANS « cluster » (IOx omet les NULL — lignes
          // anciennes) ; 2ᵉ tranche : avec. L'ancien en-tête (Object.keys de la
          // 1ʳᵉ ligne) aurait perdu la colonne cluster et ses valeurs.
          forEachSqlChunk: async (
            _db: string,
            _b: (f: string, t: string) => string,
            from: number,
            to: number,
            onChunk: (chunkRows: SqlRow[], cf: number, ct: number) => void | Promise<void>,
          ) => {
            await onChunk([{ time: iso(t0), cpu_pct: 1.5 } as SqlRow], from, from + 100);
            await onChunk([{ time: iso(t0 + 300), cluster: 'proxmox', cpu_pct: 2.5 } as SqlRow], from + 100, to);
            return 2;
          },
        },
        backupDir,
      ),
    );
    const r = await archiver.backupDatabase('raw');
    const zip = unzipSync(readFileSync(path.join(backupDir, r.file)));
    // En-tête = schéma (time, cluster, cpu_pct) ; cellule NULL → vide.
    expect(strFromU8(zip['vm_metrics.csv'])).toBe(`time,cluster,cpu_pct\n${iso(t0)},,1.5\n${iso(t0 + 300)},proxmox,2.5\n`);
  });

  it('backup 200 k lignes + restore + export : bloc synchrone max de la boucle < 100 ms', async () => {
    const t0 = 1767225600;
    const N = 200_000;
    const iso = (ts: number) => new Date(ts * 1000).toISOString().replace('.000Z', 'Z');
    const rowsOf = (from: number, count: number): SqlRow[] =>
      Array.from({ length: count }, (_, i) => ({ time: iso(from + i), node: 'n1', usage: i % 100 }));
    // Fixture construite AVANT la fenêtre de mesure : la construction de 200 k
    // objets est elle-même un bloc synchrone — on mesure le TRAITEMENT du
    // produit (pushCsvRows), pas le fixture.
    const ALL_ROWS = rowsOf(t0, N);
    const backupDir = path.join(dir, 'backups');
    // Les mocks simulent l'I/O RÉSEAU par une macrotask (setTimeout 0) : en
    // production chaque tranche (backup) et chaque lot writeLp (restore) arrive
    // par le réseau — sans ce yield, une chaîne de microtasks affamerait les
    // phases de la boucle même avec du code 100 % en flux.
    const yieldIO = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
    const archiver = new InfluxArchiver(
      makeCtx(
        dir,
        async () => [], // export : volume négligeable (le CSV complet en mémoire est la cible du lot 20.3)
        {
          listTables: async () => ['cpu'],
          tableSchema: async () => ({ time: 'time', tags: ['node'], fields: [{ name: 'usage', type: 'float64' }] }),
          querySql: async (_db: string, sql: string) =>
            sql.includes('"cpu"') ? [{ min: iso(t0), max: iso(t0 + N - 1) }] : [{ min: null, max: null }],
          forEachSqlChunk: async (
            _db: string,
            _b: (f: string, t: string) => string,
            from: number,
            to: number,
            onChunk: (chunkRows: SqlRow[], cf: number, ct: number) => void | Promise<void>,
          ) => {
            // UN SEUL chunk de 200 k lignes : en production une tranche SQL de
            // 30 j peut être énorme — pushCsvRows doit borner le bloc synchrone
            // (construction body + strToU8 + deflate) EN INTERNE (5 000 lignes
            // par push), sans que le mock ait à découper.
            await onChunk(ALL_ROWS, from, to);
            await yieldIO(); // réponse réseau (macrotask)
            return N;
          },
        },
        backupDir,
      ),
    );
    // Retard MAXIMAL CONTIGÜ de la boucle : tick toutes les 10 ms, retard =
    // (heure réelle − heure attendue), puis RESYNCHRO (expected = now + 10) —
    // sous charge continue les ticks ratés ne sont pas rattrapés (un seul tick
    // par phase), donc sans resynchro la dérive s'accumule artificiellement.
    // (monitorEventLoopDelay non utilisable ici : en Node 24.20 ses valeurs
    // restent ≈ la résolution même quand la boucle est bloquée — vérifié.)
    let expected = Date.now() + 10;
    let maxDelayMs = 0;
    const timer = setInterval(() => {
      const now = Date.now();
      const delay = now - expected;
      if (delay > maxDelayMs) maxDelayMs = delay;
      expected = now + 10; // resynchro : on mesure le pire RETARD UNIQUE, pas l'accumulation
    }, 10);
    try {
      const r = await archiver.backupDatabase('raw');
      expect(r.totalRows).toBe(N);
      const archiver2 = new InfluxArchiver(
        makeCtx(
          dir,
          async () => [],
          {
            createDatabase: async () => undefined,
            createTable: async () => undefined,
            writeLp: async () => {
              await yieldIO(); // simulation I/O réseau (macrotask)
            },
          },
          backupDir,
        ),
      );
      const res = await archiver2.restoreBackup(r.file);
      expect(res.tables).toMatchObject([{ table: 'cpu', rows: N, written: N, skipped: 0 }]);
      // Export : chemin couvert (volume négligeable — zipSync en mémoire = cible 20.3).
      await archiver.buildTablesZip(['cpu'], t0, t0 + 86_400);
    } finally {
      clearInterval(timer);
    }
    // L'ancien code (zipSync + unzipSync totaux sur 200 k lignes) bloquerait la
    // boucle de SECONDES en un seul bloc synchrone → ce test échouerait.
    expect(maxDelayMs).toBeLessThan(100);
  }, 30_000);

  // ---------- Export Parquet (GitHub #15) ----------

  it('tableParquet : 1 tranche → <table>.parquet (octets bruts API)', async () => {
    const pq = strToU8('PAR1node');
    const archiver = new InfluxArchiver(
      makeCtx(dir, async () => [], {
        querySqlChunkedRaw: async (_db: string, _b: (f: string, t: string) => string, from: number, to: number) => [
          { from, to, data: pq },
        ],
      }),
    );
    const from = 1767225600; // 2026-01-01
    const r = await archiver.tableParquet('consolidated', 'node_metrics', from, from + 86_400);
    expect(r.files).toHaveLength(1);
    expect(r.files[0].name).toBe('node_metrics.parquet');
    expect(r.files[0].data).toEqual(pq);
  });

  it('tableParquet : N tranches → <table>-<from>_<to>.parquet par tranche', async () => {
    const from = 1767225600; // 2026-01-01
    const d30 = 30 * 86_400;
    const to = from + 61 * 86_400; // 61 j → 2 tranches (30 j + 31 j)
    const archiver = new InfluxArchiver(
      makeCtx(dir, async () => [], {
        querySqlChunkedRaw: async () => [
          { from, to: from + d30, data: strToU8('PAR1a') },
          { from: from + d30, to, data: strToU8('PAR1b') },
        ],
      }),
    );
    const r = await archiver.tableParquet('consolidated', 'node_metrics', from, to);
    expect(r.files).toHaveLength(2);
    const day = (ts: number) => new Date(ts * 1000).toISOString().slice(0, 10);
    expect(r.files[0].name).toBe(`node_metrics-${day(from)}_${day(from + d30)}.parquet`);
    expect(r.files[1].name).toBe(`node_metrics-${day(from + d30)}_${day(to)}.parquet`);
  });

  it('tableParquet : table absente (0 tranche) → 0 fichier', async () => {
    const archiver = new InfluxArchiver(
      makeCtx(dir, async () => [], { querySqlChunkedRaw: async () => [] }),
    );
    const r = await archiver.tableParquet('consolidated', 'node_metrics', 1000, 2000);
    expect(r.files).toEqual([]);
  });

  it('buildTablesZip format=parquet : ZIP avec .parquet + exports rows:null / files', async () => {
    const from = 1767225600;
    const archiver = new InfluxArchiver(
      makeCtx(dir, async () => [], {
        querySqlChunkedRaw: async (_db: string, _b: (f: string, t: string) => string, f: number, t: number) => [
          { from: f, to: t, data: strToU8('PAR1node') },
        ],
      }),
    );
    const r = await archiver.buildTablesZip(['node_metrics'], from, from + 86_400, 'parquet');
    expect(r.exports).toEqual([{ table: 'node_metrics', rows: null, files: 1 }]);
    const zip = unzipSync(readFileSync(r.file));
    expect(Object.keys(zip)).toEqual(['node_metrics.parquet']);
    expect(strFromU8(zip['node_metrics.parquet'])).toBe('PAR1node');
  });

  it('buildTablesZip format=csv (défaut) : exports rows:number / files (comportement inchangé)', async () => {
    const from = 1767225600;
    const archiver = new InfluxArchiver(
      makeCtx(dir, async () => [], {
        tableSchema: async () => ({ time: 'time', tags: [], fields: [{ name: 'cpu', type: 'float64' }] }),
        forEachSqlChunk: async (
          _db: string,
          _b: (f: string, t: string) => string,
          f: number,
          t: number,
          onChunk: (chunkRows: SqlRow[], cf: number, ct: number) => void | Promise<void>,
        ) => {
          await onChunk([{ time: '2026-01-01T00:00:00Z', cpu: 1 } as SqlRow], f, t);
          return 1;
        },
      }),
    );
    const r = await archiver.buildTablesZip(['node_metrics'], from, from + 86_400);
    expect(r.exports).toEqual([{ table: 'node_metrics', rows: 1, files: 1 }]);
    const zip = unzipSync(readFileSync(r.file));
    expect(Object.keys(zip)).toEqual(['node_metrics.csv']);
    expect(strFromU8(zip['node_metrics.csv'])).toBe('time,cpu\n2026-01-01T00:00:00Z,1\n');
  });

  it('buildTablesZip format=csv : en-tête = SCHÉMA (clé NULL omis par IOx sur la 1ʳᵉ tranche)', async () => {
    const from = 1767225600;
    const archiver = new InfluxArchiver(
      makeCtx(dir, async () => [], {
        tableSchema: async () => ({ time: 'time', tags: ['cluster'], fields: [{ name: 'cpu_pct', type: 'float64' }] }),
        // 1ʳᵉ tranche SANS la clé « cluster » (IOx omet les clés NULL des lignes
        // JSON), 2ᵉ avec : l'ancien en-tête « 1ʳᵉ ligne » aurait perdu la colonne.
        forEachSqlChunk: async (
          _db: string,
          _b: (f: string, t: string) => string,
          f: number,
          t: number,
          onChunk: (chunkRows: SqlRow[], cf: number, ct: number) => void | Promise<void>,
        ) => {
          await onChunk([{ time: '2026-01-01T00:00:00Z', cpu_pct: 1.5 } as SqlRow], f, f + 100);
          await onChunk([{ time: '2026-01-01T00:05:00Z', cluster: 'proxmox', cpu_pct: 2.5 } as SqlRow], f + 100, t);
          return 2;
        },
      }),
    );
    const r = await archiver.buildTablesZip(['vm_metrics'], from, from + 86_400);
    expect(r.exports).toEqual([{ table: 'vm_metrics', rows: 2, files: 1 }]);
    const zip = unzipSync(readFileSync(r.file));
    expect(strFromU8(zip['vm_metrics.csv'])).toBe(
      'time,cluster,cpu_pct\n2026-01-01T00:00:00Z,,1.5\n2026-01-01T00:05:00Z,proxmox,2.5\n',
    );
  });

  it('buildTablesZip : échec en cours → .part supprimé, pas de ZIP apparent', async () => {
    const from = 1767225600;
    const archiver = new InfluxArchiver(
      makeCtx(dir, async () => [], {
        tableSchema: async () => ({ time: 'time', tags: [], fields: [{ name: 'v', type: 'float64' }] }),
        forEachSqlChunk: async () => {
          throw new Error('boom réseau');
        },
      }),
    );
    await expect(archiver.buildTablesZip(['t1'], from, from + 86_400)).rejects.toThrow(/boom/);
    expect(readdirSync(dir).filter((f) => f.startsWith('export-'))).toEqual([]);
  });

  it('buildTablesZip : collision de noms (même seconde) → suffixe -2', async () => {
    // Fake UNIQUEMENT Date (hhmmss du nom de fichier) : un useFakeTimers()
    // complet figerait aussi setImmediate — la cession de pushCsvRows ne
    // jamais rendre la main et le test partirait en timeout.
    vi.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z'), toFake: ['Date'] });
    try {
      const from = 1767225600;
      const mk = (): InfluxArchiver =>
        new InfluxArchiver(
          makeCtx(dir, async () => [], {
            tableSchema: async () => ({ time: 'time', tags: [], fields: [{ name: 'v', type: 'float64' }] }),
            forEachSqlChunk: async (
              _db: string,
              _b: (f: string, t: string) => string,
              f: number,
              t: number,
              onChunk: (chunkRows: SqlRow[], cf: number, ct: number) => void | Promise<void>,
            ) => {
              await onChunk([{ time: '2026-01-01T00:00:00Z', v: 1 } as SqlRow], f, t);
              return 1;
            },
          }),
        );
      const a = await mk().buildTablesZip(['t1'], from, from + 86_400);
      const b = await mk().buildTablesZip(['t1'], from, from + 86_400);
      expect(a.filename).toBe('export-2026-01-01_2026-01-02-000000.zip');
      expect(b.filename).toBe('export-2026-01-01_2026-01-02-000000-2.zip');
      expect(existsSync(a.file)).toBe(true);
      expect(existsSync(b.file)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  // ---------- Lot 20.4 (INF-A, I2) : opts add-only { signal, onTable } ----------

  it('buildTablesZip : signal déjà aborté → lève « export annulé », aucun ZIP ni .part', async () => {
    const from = 1767225600;
    const ac = new AbortController();
    ac.abort();
    const archiver = new InfluxArchiver(
      makeCtx(dir, async () => [], {
        tableSchema: async () => ({ time: 'time', tags: [], fields: [{ name: 'v', type: 'float64' }] }),
        forEachSqlChunk: async () => 0,
      }),
    );
    await expect(archiver.buildTablesZip(['t1'], from, from + 86_400, 'csv', { signal: ac.signal })).rejects.toThrow(
      /annulé/,
    );
    expect(readdirSync(dir).filter((f) => f.startsWith('export-'))).toEqual([]);
  });

  it('buildTablesZip : abort ENTRE les tables (via onTable) → lève, table suivante non déversée', async () => {
    const from = 1767225600;
    const ac = new AbortController();
    const seen: string[] = [];
    const archiver = new InfluxArchiver(
      makeCtx(dir, async () => [], {
        tableSchema: async () => ({ time: 'time', tags: [], fields: [{ name: 'v', type: 'float64' }] }),
        forEachSqlChunk: async () => 0,
      }),
    );
    await expect(
      archiver.buildTablesZip(['t1', 't2'], from, from + 86_400, 'csv', {
        signal: ac.signal,
        // Après la 1ʳᵉ table : abort → la 2ᵉ itération lève en tête de boucle.
        onTable: (_done, _total, table) => {
          seen.push(table);
          ac.abort();
        },
      }),
    ).rejects.toThrow(/annulé/);
    expect(seen).toEqual(['t1']); // t2 non traité
    expect(readdirSync(dir).filter((f) => f.startsWith('export-'))).toEqual([]); // .part nettoyé
  });

  it('buildTablesZip : onTable publié par table (done/total/nom, format csv)', async () => {
    const from = 1767225600;
    const calls: Array<[number, number, string]> = [];
    const archiver = new InfluxArchiver(
      makeCtx(dir, async () => [], {
        tableSchema: async () => ({ time: 'time', tags: [], fields: [{ name: 'v', type: 'float64' }] }),
        forEachSqlChunk: async () => 0,
      }),
    );
    await archiver.buildTablesZip(['t1', 't2'], from, from + 86_400, 'csv', {
      onTable: (done, total, table) => calls.push([done, total, table]),
    });
    expect(calls).toEqual([
      [1, 2, 't1'],
      [2, 2, 't2'],
    ]);
  });

  it('backupDatabase : signal déjà aborté → lève, aucun ZIP dans backupDir', async () => {
    const backupDir = path.join(dir, 'backups');
    const ac = new AbortController();
    ac.abort();
    const archiver = new InfluxArchiver(
      makeCtx(
        dir,
        async () => [],
        {
          listTables: async () => ['cpu'],
          tableSchema: async () => ({ time: 'time', tags: [], fields: [{ name: 'v', type: 'float64' }] }),
          querySql: async () => [{ min: null, max: null }],
        },
        backupDir,
      ),
    );
    await expect(archiver.backupDatabase('raw', { signal: ac.signal })).rejects.toThrow(/annulée/);
    expect(existsSync(backupDir)).toBe(false); // rien créé (abort avant écriture)
  });

  it('backupDatabase : onTable par table (done/total/nom)', async () => {
    const t0 = 1767225600;
    const iso = (ts: number) => new Date(ts * 1000).toISOString().replace('.000Z', 'Z');
    const backupDir = path.join(dir, 'backups');
    const calls: Array<[number, number, string]> = [];
    const archiver = new InfluxArchiver(
      makeCtx(
        dir,
        async () => [],
        {
          listTables: async () => ['cpu', 'empty_t'],
          tableSchema: async (_db: string, _table: string) => ({
            time: 'time',
            tags: [],
            fields: [{ name: 'v', type: 'float64' }],
          }),
          querySql: async (_db: string, sql: string) =>
            sql.includes('"cpu"') ? [{ min: iso(t0), max: iso(t0 + 300) }] : [{ min: null, max: null }],
          forEachSqlChunk: async (
            _db: string,
            buildSql: (f: string, t: string) => string,
            from: number,
            to: number,
            onChunk: (chunkRows: SqlRow[], cf: number, ct: number) => void | Promise<void>,
          ) => {
            if (!buildSql('x', 'y').includes('"cpu"')) return 0;
            await onChunk([{ time: iso(t0), v: 1 } as SqlRow], from, to);
            return 1;
          },
        },
        backupDir,
      ),
    );
    const r = await archiver.backupDatabase('raw', {
      onTable: (done, total, table) => calls.push([done, total, table]),
    });
    expect(r.tables).toEqual([
      { table: 'cpu', rows: 1 },
      { table: 'empty_t', rows: 0 },
    ]);
    expect(calls).toEqual([
      [1, 2, 'cpu'],
      [2, 2, 'empty_t'],
    ]);
  });

  it('exportTable : CSV en flux + en-tête schéma ; table vide → file "" et aucun fichier', async () => {
    const from = 1767225600;
    const mk = (rows: SqlRow[]): InfluxArchiver =>
      new InfluxArchiver(
        makeCtx(dir, async () => [], {
          tableSchema: async () => ({ time: 'time', tags: ['cluster'], fields: [{ name: 'cpu_pct', type: 'float64' }] }),
          forEachSqlChunk: async (
            _db: string,
            _b: (f: string, t: string) => string,
            f: number,
            t: number,
            onChunk: (chunkRows: SqlRow[], cf: number, ct: number) => void | Promise<void>,
          ) => {
            for (const r of rows) await onChunk([r], f, t);
            return rows.length;
          },
        }),
      );
    const r = await mk([{ time: '2026-01-01T00:00:00Z', cluster: 'proxmox', cpu_pct: 1.5 } as SqlRow]).exportTable(
      'vm_metrics',
      from,
      from + 86_400,
    );
    expect(r.rows).toBe(1);
    expect(readFileSync(r.file, 'utf8')).toBe('time,cluster,cpu_pct\n2026-01-01T00:00:00Z,proxmox,1.5\n');
    expect(existsSync(`${r.file}.part`)).toBe(false);
    const empty = await mk([]).exportTable('vm_metrics', from, from + 86_400);
    expect(empty).toEqual({ file: '', rows: 0 });
    expect(readdirSync(dir)).toEqual([path.basename(r.file)]); // seul le CSV non vide
  });
});

// ---------------------------------------------------------------------------
// INF-E (plan 54) — intégrité SHA-256 (D4), copie externe (D5), compagnon
// ---------------------------------------------------------------------------

const T0 = 1767225600; // 2026-01-01T00:00:00Z
const isoTs = (ts: number): string => new Date(ts * 1000).toISOString().replace('.000Z', 'Z');

/** Une sauvegarde réelle (1 table « cpu », 2 lignes) dans `backupDir` — base des tests INF-E. */
async function backupOne(backupDir: string): Promise<{ archiver: InfluxArchiver; file: string }> {
  const archiver = new InfluxArchiver(
    makeCtx(
      dir,
      async () => [],
      {
        listTables: async () => ['cpu'],
        tableSchema: async () => ({ time: 'time', tags: [], fields: [{ name: 'usage', type: 'float64' }] }),
        querySql: async () => [{ min: isoTs(T0), max: isoTs(T0 + 300) }],
        forEachSqlChunk: async (
          _db: string,
          _b: (f: string, t: string) => string,
          from: number,
          _to: number,
          onChunk: (chunkRows: SqlRow[], cf: number, ct: number) => void | Promise<void>,
        ) => {
          await onChunk([{ time: isoTs(T0), usage: 1.5 }, { time: isoTs(T0 + 300), usage: 2.5 }], from, from + 100);
          return 2;
        },
      },
      backupDir,
    ),
  );
  const r = await archiver.backupDatabase('raw');
  return { archiver, file: r.file };
}

const companionOf = (backupDir: string, file: string): string =>
  path.join(backupDir, `${file.slice(0, -'.zip'.length)}.manifest.json`);

describe('INF-E (plan 54 — D4/D5) : sha256, verifyBackup, copyBackup, compagnon', () => {
  it('backupDatabase : compagnon porte le sha256 = empreinte des octets du ZIP final', async () => {
    const backupDir = path.join(dir, 'backups');
    const { file } = await backupOne(backupDir);
    const companion = JSON.parse(readFileSync(companionOf(backupDir, file), 'utf8')) as { sha256?: string };
    const zipBytes = readFileSync(path.join(backupDir, file));
    expect(companion.sha256).toBe(createHash('sha256').update(zipBytes).digest('hex'));
    // Le manifeste INTERNE (dans le ZIP) ne peut pas contenir sa propre empreinte (piège 3).
    const zip = unzipSync(zipBytes);
    const inner = JSON.parse(strFromU8(zip['manifest.json']!)) as { sha256?: string };
    expect(inner.sha256).toBeUndefined();
  });

  it('verifyBackup : backup neuf → ok, empreinte conforme, lignes 2/2', async () => {
    const backupDir = path.join(dir, 'backups');
    const { archiver, file } = await backupOne(backupDir);
    const v = await archiver.verifyBackup(file);
    expect(v).toMatchObject({ ok: true, sha256Match: true, rowsManifest: 2, rowsActual: 2 });
    expect(v.note).toContain('conforme');
  });

  it('verifyBackup : bit-flip → ok:false + empreinte DIVERGENTE (lignes illisibles ou divergentes)', async () => {
    const backupDir = path.join(dir, 'backups');
    const { archiver, file } = await backupOne(backupDir);
    const full = path.join(backupDir, file);
    const bytes = readFileSync(full);
    const i = Math.floor(bytes.length * 0.6); // zone données/annuaire — jamais le tout début
    bytes[i] = bytes[i]! ^ 0xff;
    writeFileSync(full, bytes);
    const v = await archiver.verifyBackup(file);
    expect(v.ok).toBe(false);
    expect(v.sha256Match).toBe(false);
    expect(v.note).toContain('DIVERGENTE');
  });

  it('verifyBackup : vieux backup SANS empreinte → sha256Match null + note « empreinte absente », lignes seules', async () => {
    const backupDir = path.join(dir, 'backups');
    mkdirSync(backupDir, { recursive: true });
    const csv = 'time,usage\n2026-01-01T00:00:00Z,1.5\n2026-01-01T00:05:00Z,2.5\n';
    const manifest = { db: 'raw', createdAt: '2026-12-20T00:00:00.000Z', influxVersion: null, tables: [{ name: 'cpu', rows: 2, time: 'time', tags: [], fields: [] }] };
    writeFileSync(
      path.join(backupDir, 'backup-raw-old.zip'),
      zipSync({ 'cpu.csv': strToU8(csv), 'manifest.json': strToU8(JSON.stringify(manifest)) }),
    );
    writeFileSync(companionOf(backupDir, 'backup-raw-old.zip'), JSON.stringify(manifest)); // compagnon sans sha256
    const archiver = new InfluxArchiver(makeCtx(dir, async () => [], {}, backupDir));
    const v = await archiver.verifyBackup('backup-raw-old.zip');
    expect(v.sha256Match).toBeNull();
    expect(v.ok).toBe(true); // lignes conformes (2/2)
    expect(v.rowsActual).toBe(2);
    expect(v.note).toContain('empreinte absente');
  });

  it('verifyBackup : compagnon absent → ok:false + note (migration paresseuse de listBackups d’habitude devant)', async () => {
    const backupDir = path.join(dir, 'backups');
    mkdirSync(backupDir, { recursive: true });
    writeFileSync(path.join(backupDir, 'backup-raw-v1.zip'), zipSync({ 'manifest.json': strToU8('{}') }));
    const archiver = new InfluxArchiver(makeCtx(dir, async () => [], {}, backupDir));
    const v = await archiver.verifyBackup('backup-raw-v1.zip');
    expect(v.ok).toBe(false);
    expect(v.note).toContain('compagnon absent');
  });

  it('verifyBackup : nom invalide / fichier introuvable → lève (contrat : corruptions = résultat, pas exception)', async () => {
    const backupDir = path.join(dir, 'backups');
    const { archiver } = await backupOne(backupDir);
    await expect(archiver.verifyBackup('../../etc/passwd')).rejects.toThrow(/invalide/);
    await expect(archiver.verifyBackup('backup-inconnu.zip')).rejects.toThrow(/introuvable/);
  });

  it('copyBackup : dossier absent → mkdir + ZIP et compagnon identiques, aucun résidu .tmp', async () => {
    const backupDir = path.join(dir, 'backups');
    const { archiver, file } = await backupOne(backupDir);
    const copyDir = path.join(dir, 'copies', 'sub'); // absent → créé
    const zipBefore = readFileSync(path.join(backupDir, file));
    const compBefore = readFileSync(companionOf(backupDir, file), 'utf8');
    const c = await archiver.copyBackup(file, copyDir);
    expect(c.ok).toBe(true);
    expect(readFileSync(path.join(copyDir, file))).toEqual(zipBefore);
    expect(readFileSync(companionOf(copyDir, file), 'utf8')).toBe(compBefore);
    expect(readdirSync(copyDir).sort()).toEqual([file, path.basename(companionOf(copyDir, file))].sort());
  });

  it('copyBackup : cible impossible (component = fichier → ENOTDIR) → ok:false, SOURCE conservée, pas de crash', async () => {
    const backupDir = path.join(dir, 'backups');
    const { archiver, file } = await backupOne(backupDir);
    writeFileSync(path.join(dir, 'pas-un-dossier'), 'x'); // mkdirSync échoue (ENOTDIR)
    const c = await archiver.copyBackup(file, path.join(dir, 'pas-un-dossier', 'sub'));
    expect(c.ok).toBe(false);
    expect('error' in c && c.error).toBeTruthy();
    expect(existsSync(path.join(backupDir, file))).toBe(true); // exigence Q2 : sauvegarde conservée
    expect(existsSync(path.join(dir, 'pas-un-dossier', 'sub'))).toBe(false); // rien de créé
  });

  it('copyBackup : copyDir identique au backupDir → refusé (copie de soi-même), source intacte', async () => {
    const backupDir = path.join(dir, 'backups');
    const { archiver, file } = await backupOne(backupDir);
    const c = await archiver.copyBackup(file, backupDir);
    expect(c.ok).toBe(false);
    expect(existsSync(path.join(backupDir, file))).toBe(true);
    expect(readdirSync(backupDir).filter((f) => f.startsWith('.tmp-'))).toHaveLength(0);
  });

  it('updateBackupCompanion : verify puis copy fusionnés, champs existants préservés, atomicité (pas de .tmp)', async () => {
    const backupDir = path.join(dir, 'backups');
    const { archiver, file } = await backupOne(backupDir);
    const before = JSON.parse(readFileSync(companionOf(backupDir, file), 'utf8')) as Record<string, unknown>;
    archiver.updateBackupCompanion(file, { verify: { at: '2026-12-28T01:00:00.000Z', ok: true, note: 'empreinte conforme' } });
    archiver.updateBackupCompanion(file, { copy: { dir: '/mnt/copies', at: '2026-12-28T01:00:01.000Z', ok: false, error: 'EACCES' } });
    const after = JSON.parse(readFileSync(companionOf(backupDir, file), 'utf8')) as Record<string, unknown>;
    expect(after.verify).toMatchObject({ ok: true, note: 'empreinte conforme' });
    expect(after.copy).toMatchObject({ ok: false, error: 'EACCES', dir: '/mnt/copies' });
    expect(after.db).toBe(before.db);
    expect(after.sha256).toBe(before.sha256);
    expect(after.tables).toEqual(before.tables);
    expect(existsSync(`${companionOf(backupDir, file)}.tmp`)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// INF-E (plan 54 — D3b) — pruneGroup : rétention par (instance, base),
// fichiers RÉELS (le prune ne parse pas les ZIP — compagnons seuls lus)
// ---------------------------------------------------------------------------

describe('InfluxArchiver.pruneGroup (INF-E plan 54 — D3b)', () => {
  /** Crée N sauvegardes fictives (ZIP factice + compagnon) dans backupDir. */
  function mkGroup(
    backupDir: string,
    entries: Array<{ file: string; auto?: boolean; db?: string; endpointId?: string | null; ageDays: number }>,
  ): void {
    mkdirSync(backupDir, { recursive: true });
    for (const e of entries) {
      writeFileSync(path.join(backupDir, e.file), 'ZIP-factice');
      const manifest: Record<string, unknown> = {
        db: e.db ?? 'raw',
        createdAt: new Date(Date.now() - e.ageDays * 86_400_000).toISOString(),
        influxVersion: null,
        tables: [],
      };
      if (e.auto) manifest.auto = true;
      if (e.endpointId) manifest.endpointId = e.endpointId;
      writeFileSync(path.join(backupDir, `${e.file.slice(0, -'.zip'.length)}.manifest.json`), JSON.stringify(manifest));
    }
  }

  const filesIn = (backupDir: string): string[] => readdirSync(backupDir).filter((f) => f.endsWith('.zip')).sort();

  it('keep count : purge le SUFFIXE des plus anciens (8 → keep 3 → 5 purgées), plus récentes conservées', () => {
    const backupDir = path.join(dir, 'backups');
    mkGroup(
      backupDir,
      Array.from({ length: 8 }, (_, i) => ({ file: `backup-raw-d${8 - i}.zip`, auto: true, ageDays: 8 - i })),
    ); // d1 = plus récent … d8 = plus ancien
    const archiver = new InfluxArchiver(makeCtx(dir, async () => [], {}, backupDir));
    const res = archiver.pruneGroup(null, 'raw', { count: 3 });
    expect(res.deleted).toHaveLength(5);
    expect(res.kept).toBe(3);
    expect(filesIn(backupDir)).toEqual(['backup-raw-d1.zip', 'backup-raw-d2.zip', 'backup-raw-d3.zip']);
    // Compagnons des purgées partis aussi.
    expect(existsSync(path.join(backupDir, 'backup-raw-d8.manifest.json'))).toBe(false);
    expect(existsSync(path.join(backupDir, 'backup-raw-d1.manifest.json'))).toBe(true);
  });

  it('keep days : purge l\'âge > N jours ; count + days = UNION (le plus strict purge)', () => {
    const backupDir = path.join(dir, 'backups');
    mkGroup(backupDir, [
      { file: 'backup-raw-a.zip', auto: true, ageDays: 1 },
      { file: 'backup-raw-b.zip', auto: true, ageDays: 4 },
      { file: 'backup-raw-d.zip', auto: true, ageDays: 9 },
      { file: 'backup-raw-e.zip', auto: true, ageDays: 12 },
    ]);
    const archiver = new InfluxArchiver(makeCtx(dir, async () => [], {}, backupDir));
    // days 7 → purge les 2 (9 j, 12 j) ; count 4 → ne purgerait que 1 — union = 2.
    const res = archiver.pruneGroup(null, 'raw', { count: 4, days: 7 });
    expect(res.deleted).toHaveLength(2);
    expect(filesIn(backupDir)).toEqual(['backup-raw-a.zip', 'backup-raw-b.zip']);
  });

  it('manuelles/importées (sans auto), autres bases et shards JAMAIS touchés', () => {
    const backupDir = path.join(dir, 'backups');
    mkGroup(backupDir, [
      { file: 'backup-raw-a.zip', auto: true, ageDays: 5 },
      { file: 'backup-raw-b.zip', auto: true, ageDays: 4 },
      { file: 'backup-raw-c.zip', auto: true, ageDays: 3 },
      { file: 'backup-raw-man.zip', ageDays: 1 }, // manuelle → intacte
      { file: 'backup-raw-a-ep.zip', auto: true, ageDays: 2, endpointId: 'ep-a' }, // shard → intact
      { file: 'backup-raw-x.zip', auto: true, ageDays: 2, db: 'consolidated' }, // autre base → intacte
    ]);
    const archiver = new InfluxArchiver(makeCtx(dir, async () => [], {}, backupDir));
    const res = archiver.pruneGroup(null, 'raw', { count: 2 });
    expect(res.deleted).toHaveLength(1); // 3 autos raw global → keep 2 → 1 purge
    expect(filesIn(backupDir)).toEqual([
      'backup-raw-a-ep.zip',
      'backup-raw-b.zip',
      'backup-raw-c.zip',
      'backup-raw-man.zip',
      'backup-raw-x.zip',
    ]);
  });
});

// ---------------------------------------------------------------------------
// INF-F (plan 55 — D1/D2) — restoreBackup ROUTÉ par instance : écriture vers
// l'instance nommée par le manifeste (shard) ; override `instance` ; cible
// inconnue → erreur EXPLICITE (pas de repli global silencieux) ; sharding
// dormant (manifeste sans endpointId) → global (comportement inchangé).
// ---------------------------------------------------------------------------

describe('InfluxArchiver.restoreBackup routage (INF-F plan 55)', () => {
  const T0 = 1767225600; // 2026-01-01T00:00:00Z
  const iso = (ts: number) => new Date(ts * 1000).toISOString().replace('.000Z', 'Z');
  const ROWS: SqlRow[] = [{ time: iso(T0), node: 'n1', usage: 1.5 }];

  /** Archiveur « source » (mock global alimenté) → ZIP + compagnon RÉELS. */
  async function mkBackup(backupDir: string): Promise<string> {
    const archiver = new InfluxArchiver(
      makeCtx(
        dir,
        async () => [],
        {
          listTables: async () => ['cpu'],
          tableSchema: async () => ({ time: 'time', tags: ['node'], fields: [{ name: 'usage', type: 'float64' }] }),
          querySql: async (_db: string, sql: string) =>
            sql.includes('"cpu"') ? [{ min: ROWS[0].time, max: ROWS[0].time }] : [{ min: null, max: null }],
          forEachSqlChunk: async (
            _db: string,
            buildSql: (f: string, t: string) => string,
            from: number,
            to: number,
            onChunk: (r: SqlRow[], cf: number, ct: number) => void | Promise<void>,
          ) => {
            const data = buildSql('x', 'y').includes('"cpu"') ? ROWS : [];
            if (data.length > 0) await onChunk(data, from, to);
            return data.length;
          },
        },
        backupDir,
      ),
    );
    const r = await archiver.backupDatabase('raw');
    return r.file;
  }

  /** Mock enregistreur d'écritures (createDatabase / writeLp). */
  function recorder() {
    const calls = { createDb: [] as string[], lp: 0 };
    const client = {
      createDatabase: async (db: string) => {
        calls.createDb.push(db);
      },
      createTable: async () => undefined,
      writeLp: async (_db: string, lines: string[]) => {
        calls.lp += lines.length;
      },
    };
    return { calls, client };
  }

  function ctxWith(globalClient: unknown, shards: Array<{ client: unknown; endpointId: string | null }>, backupDir: string) {
    const ctx = makeCtx(dir, async () => [], globalClient as Record<string, unknown>, backupDir) as AppContext & {
      influxShards?: unknown;
    };
    ctx.influxShards = { allWithIds: () => shards } as never; // mock (types router non exportés ici)
    return ctx;
  }

  function setEndpoint(backupDir: string, file: string, endpointId: string | null): void {
    const p = path.join(backupDir, `${file.slice(0, -'.zip'.length)}.manifest.json`);
    const m = JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>;
    if (endpointId === null) delete m.endpointId;
    else m.endpointId = endpointId;
    writeFileSync(p, JSON.stringify(m));
  }

  it('manifeste shard → écriture vers le client SHARD (global intact), rapport instance = endpointId', async () => {
    const backupDir = path.join(dir, 'backups');
    const file = await mkBackup(backupDir);
    setEndpoint(backupDir, file, 'sh1');
    const g = recorder();
    const s = recorder();
    const archiver = new InfluxArchiver(
      ctxWith(g.client, [{ client: s.client, endpointId: 'sh1' }, { client: g.client, endpointId: null }], backupDir),
    );
    const res = await archiver.restoreBackup(file);
    expect(res.instance).toBe('sh1');
    expect(s.calls.createDb).toEqual(['raw']);
    expect(s.calls.lp).toBe(1);
    expect(g.calls.createDb).toEqual([]);
    expect(g.calls.lp).toBe(0);
  });

  it('shard absent → erreur explicite « instance inconnue » (PAS de repli global silencieux)', async () => {
    const backupDir = path.join(dir, 'backups');
    const file = await mkBackup(backupDir);
    setEndpoint(backupDir, file, 'sh1');
    const g = recorder();
    const archiver = new InfluxArchiver(ctxWith(g.client, [{ client: g.client, endpointId: null }], backupDir));
    await expect(archiver.restoreBackup(file)).rejects.toThrow(/instance « sh1 » inconnue/);
    expect(g.calls.createDb).toEqual([]);
  });

  it('override instance=null → global EXPLICITE même avec manifeste shard (Q2 sélecteur)', async () => {
    const backupDir = path.join(dir, 'backups');
    const file = await mkBackup(backupDir);
    setEndpoint(backupDir, file, 'sh1');
    const g = recorder();
    const s = recorder();
    const archiver = new InfluxArchiver(
      ctxWith(g.client, [{ client: s.client, endpointId: 'sh1' }, { client: g.client, endpointId: null }], backupDir),
    );
    const res = await archiver.restoreBackup(file, { instance: null });
    expect(res.instance).toBeNull();
    expect(g.calls.createDb).toEqual(['raw']);
    expect(s.calls.createDb).toEqual([]);
  });

  it('override cible inconnue → erreur ; manifeste sans endpointId → global (dormance)', async () => {
    const backupDir = path.join(dir, 'backups');
    const file = await mkBackup(backupDir);
    const g = recorder();
    const s = recorder();
    const archiver = new InfluxArchiver(
      ctxWith(g.client, [{ client: s.client, endpointId: 'sh1' }, { client: g.client, endpointId: null }], backupDir),
    );
    await expect(archiver.restoreBackup(file, { instance: 'sh2' })).rejects.toThrow(/instance « sh2 » inconnue/);
    const res = await archiver.restoreBackup(file); // manifeste sans endpointId → global
    expect(res.instance).toBeNull();
    expect(g.calls.createDb).toEqual(['raw']);
    expect(s.calls.createDb).toEqual([]);
  });
});
