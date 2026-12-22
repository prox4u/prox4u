import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetch as undiciFetch } from 'undici';
import { buildLine, escapeFieldString, escapeTag, influxTsToUnix, InfluxClient, querySchemaTolerant, type SqlRow } from './influx.js';
import type { InfluxConfig } from './config.js';

// influx.ts importe `fetch` depuis `undici` (comme Prox4uClient) pour pouvoir
// y passer un Agent dédié (CA InfluxDB). On mocke donc le module `undici`,
// pas le fetch global.
vi.mock('undici', () => ({ fetch: vi.fn() }));

const cfg: InfluxConfig = {
  enabled: true,
  url: 'http://localhost:8181',
  token: 'apiv3_test',
  rawDb: 'raw',
  aggDb: 'consolidated',
  rrdDb: 'proxmox',
  caCert: '',
  queueMax: 20_000,
  flushMaxLines: 1_000,
  flushMaxRetries: 3,
  queryChunkDays: 30,
  queryFileLimit: 10_000,
  archiveIntervalMs: 6 * 3_600_000,
  archiveAgeMs: 90 * 86_400_000,
  archiveDir: 'data/influx-archive',
  backupDir: 'data/influx-backups',
  containerName: 'test-influx',
  dataDir: 'data/influxdb',
  deployMode: 'docker' as const, systemdUnit: 'influxdb3', sshTarget: '', sshKey: '', k8sPod: '', k8sNamespace: '',
  backupIntervalHours: 24, backupKeepPerDb: 7,
};

function mockFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>): MockedFetch {
  const fn = vi.mocked(undiciFetch);
  fn.mockImplementation(handler as never);
  return fn as unknown as MockedFetch;
}

type MockedFetch = ReturnType<typeof vi.fn>;

afterEach(() => {
  vi.mocked(undiciFetch).mockReset();
});

describe('buildLine', () => {
  it('construit une ligne simple sans tags', () => {
    expect(buildLine('node_metrics', {}, { cpu_pct: 12.5 }, 1_700_000_000)).toBe(
      'node_metrics cpu_pct=12.5 1700000000',
    );
  });

  it('construit une ligne avec tags et champs mixtes', () => {
    expect(
      buildLine('vm_metrics', { node: 'pve1', vmid: '101' }, { cpu_pct: 42, mem_bytes: 1073741824 }, 1_700_000_005),
    ).toBe('vm_metrics,node=pve1,vmid=101 cpu_pct=42,mem_bytes=1073741824 1700000005');
  });

  it('échappe les tags (virgule, égal, espace)', () => {
    expect(escapeTag('a,b=c d')).toBe('a\\,b\\=c\\ d');
    expect(buildLine('m', { node: 'a b' }, { f: 1 }, 5)).toBe('m,node=a\\ b f=1 5');
  });

  it('retire les antislashs de fin (InfluxDB 3 Core : « may not end with a backslash »)', () => {
    // mountpoint Windows `C:\` (mesure vm_fs) → `C:` (l'antislash de fin est retiré).
    expect(escapeTag('C:\\')).toBe('C:');
    expect(escapeTag('C:\\Users\\')).toBe('C:\\\\Users');
    expect(escapeTag('\\')).toBe('');
    // Un antislash au milieu reste échappé (pas de retrait).
    expect(escapeTag('a\\b')).toBe('a\\\\b');
    expect(buildLine('vm_fs', { mountpoint: 'C:\\' }, { used_bytes: 1 }, 5)).toBe(
      'vm_fs,mountpoint=C: used_bytes=1 5',
    );
  });

  it('encode les champs string avec guillemets échappés', () => {
    expect(escapeFieldString('say "hi"')).toBe('"say \\"hi\\""');
    expect(buildLine('m', {}, { name: 'a"b' }, 5)).toBe('m name="a\\"b" 5');
  });
});

describe('querySchemaTolerant (robustesse schéma Telegraf, GitHub #29/#30)', () => {
  it('retourne les colonnes complètes si la requête passe', async () => {
    const run = vi.fn(async (cols: string[]) => [{ cols: cols.join(',') }]);
    const rows = await querySchemaTolerant(run, ['a', 'b'], ['a']);
    expect(run).toHaveBeenCalledTimes(1);
    expect(rows).toEqual([{ cols: 'a,b' }]);
  });

  it('retente avec les colonnes de base sur « No field named »', async () => {
    const run = vi.fn(async (cols: string[]) => {
      if (cols.length > 1) throw new Error('InfluxDB query_sql raw → HTTP 500: No field named b');
      return [{ cols: cols.join(',') }];
    });
    const rows = await querySchemaTolerant(run, ['a', 'b'], ['a']);
    expect(run).toHaveBeenCalledTimes(2);
    expect(rows).toEqual([{ cols: 'a' }]);
  });

  it('réjette toute autre erreur (pas de retry)', async () => {
    const run = vi.fn(async () => {
      throw new Error('fetch failed');
    });
    await expect(querySchemaTolerant(run, ['a', 'b'], ['a'])).rejects.toThrow('fetch failed');
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe('influxTsToUnix', () => {
  it('force le Z sur un ISO sans fuseau (UTC InfluxDB)', () => {
    expect(influxTsToUnix('2026-10-01T15:54:00')).toBe(Math.floor(Date.parse('2026-10-01T15:54:00Z') / 1000));
  });

  it('ne double pas le Z si déjà présent', () => {
    expect(influxTsToUnix('2026-10-01T15:54:00Z')).toBe(Math.floor(Date.parse('2026-10-01T15:54:00Z') / 1000));
  });

  it('gère un décalage explicite +02:00', () => {
    expect(influxTsToUnix('2026-10-01T17:54:00+02:00')).toBe(Math.floor(Date.parse('2026-10-01T15:54:00Z') / 1000));
  });

  it('accepte un epoch en secondes', () => {
    expect(influxTsToUnix(1_790_870_040)).toBe(1_790_870_040);
  });

  it('convertit un epoch en millisecondes', () => {
    expect(influxTsToUnix(1_790_870_040_000)).toBe(1_790_870_040);
  });

  it('renvoie 0 pour null/undefined', () => {
    expect(influxTsToUnix(null)).toBe(0);
  });
});

describe('InfluxClient.writeLp', () => {
  it('POST /api/v3/write_lp avec Bearer token et précision seconde', async () => {
    const fetchFn = mockFetch((url, init) => {
      expect(String(url)).toBe('http://localhost:8181/api/v3/write_lp?db=raw&precision=s');
      expect(init?.method).toBe('POST');
      expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer apiv3_test');
      expect(init?.body).toBe('m f=1 5\nm f=2 6');
      return new Response(null, { status: 204 });
    });
    const client = new InfluxClient(cfg);
    await client.writeLp('raw', ['m f=1 5', 'm f=2 6']);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('lève une erreur sur HTTP non 2xx', async () => {
    mockFetch(() => new Response('forbidden', { status: 403 }));
    const client = new InfluxClient(cfg);
    await expect(client.writeLp('raw', ['m f=1 5'])).rejects.toThrow(/HTTP 403/);
  });
});

describe('InfluxClient.querySql', () => {
  it('mappe columns/values en objets', async () => {
    mockFetch((url, init) => {
      expect(String(url)).toBe('http://localhost:8181/api/v3/query_sql');
      const body = JSON.parse(String(init?.body)) as { db: string; q: string };
      expect(body.db).toBe('raw');
      expect(body.q).toContain('SELECT');
      return Response.json({
        results: [
          {
            series: [
              {
                columns: ['t', 'node', 'cpu_pct'],
                name: 'node_metrics',
                values: [
                  ['2025-10-01T00:00:00Z', 'pve1', 12.5],
                  ['2025-10-01T00:05:00Z', 'pve1', null],
                ],
              },
            ],
          },
        ],
      });
    });
    const client = new InfluxClient(cfg);
    const rows = await client.querySql<SqlRow>('raw', 'SELECT 1');
    expect(rows).toEqual([
      { t: '2025-10-01T00:00:00Z', node: 'pve1', cpu_pct: 12.5 },
      { t: '2025-10-01T00:05:00Z', node: 'pve1', cpu_pct: null },
    ]);
  });

  it('accepte le format tableau d’objets (défaut InfluxDB 3)', async () => {
    mockFetch(() =>
      Response.json([
        { t: '2026-10-01T15:54:00', node: 'proxmox', cpu_pct: 0.38 },
        { t: '2026-10-01T15:53:00', node: 'proxmox', cpu_pct: null },
      ]),
    );
    const client = new InfluxClient(cfg);
    const rows = await client.querySql<SqlRow>('raw', 'SELECT 1');
    expect(rows).toEqual([
      { t: '2026-10-01T15:54:00', node: 'proxmox', cpu_pct: 0.38 },
      { t: '2026-10-01T15:53:00', node: 'proxmox', cpu_pct: null },
    ]);
  });

  it('renvoie [] quand il n’y a pas de série', async () => {
    mockFetch(() => Response.json({ results: [{ series: [] }] }));
    const client = new InfluxClient(cfg);
    await expect(client.querySql('raw', 'SELECT 1')).resolves.toEqual([]);
  });

  it('lève une erreur sur HTTP non 2xx', async () => {
    mockFetch(() => new Response('bad sql', { status: 400 }));
    const client = new InfluxClient(cfg);
    await expect(client.querySql('raw', 'SELECT oops')).rejects.toThrow(/HTTP 400/);
  });
});

describe('InfluxClient.createDatabase', () => {
  it('POST /api/v3/configure/database avec retention_period', async () => {
    const fetchFn = mockFetch((url, init) => {
      expect(String(url)).toBe('http://localhost:8181/api/v3/configure/database');
      expect(JSON.parse(String(init?.body))).toEqual({ db: 'raw', retention_period: '31d' });
      return new Response(null, { status: 201 });
    });
    const client = new InfluxClient(cfg);
    await client.createDatabase('raw', '31d');
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('omet retention_period quand il est absent (rétention infinie)', async () => {
    const fetchFn = mockFetch((_url, init) => {
      expect(JSON.parse(String(init?.body))).toEqual({ db: 'consolidated' });
      return new Response(null, { status: 201 });
    });
    const client = new InfluxClient(cfg);
    await client.createDatabase('consolidated');
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('ignore le 409 (base existante)', async () => {
    mockFetch(() => new Response('exists', { status: 409 }));
    const client = new InfluxClient(cfg);
    await expect(client.createDatabase('raw', '31d')).resolves.toBeUndefined();
  });
});

describe('InfluxClient.listDatabases', () => {
  it('GET /api/v3/configure/database?format=json — clé iox::database (format réel InfluxDB 3 Core)', async () => {
    const fetchFn = mockFetch((url) => {
      expect(String(url)).toBe('http://localhost:8181/api/v3/configure/database?format=json');
      return Response.json([
        { 'iox::database': '_internal' },
        { 'iox::database': 'consolidated' },
        { 'iox::database': 'raw' },
      ]);
    });
    const client = new InfluxClient(cfg);
    const dbs = await client.listDatabases();
    expect(dbs).toEqual([
      { name: '_internal', retention: null },
      { name: 'consolidated', retention: null },
      { name: 'raw', retention: null },
    ]);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('repli sur les clés db/name (autres versions)', async () => {
    mockFetch(() => Response.json([{ db: 'a' }, { name: 'b' }, { other: 'c' }]));
    const client = new InfluxClient(cfg);
    await expect(client.listDatabases()).resolves.toEqual([
      { name: 'a', retention: null },
      { name: 'b', retention: null },
    ]);
  });

  it('renvoie [] sur HTTP non 2xx (ex. 400 « missing field format »)', async () => {
    mockFetch(() => new Response('missing field `format`', { status: 400 }));
    const client = new InfluxClient(cfg);
    await expect(client.listDatabases()).resolves.toEqual([]);
  });

  it('renvoie [] sur réponse inattendue', async () => {
    mockFetch(() => Response.json({ surprise: true }));
    const client = new InfluxClient(cfg);
    await expect(client.listDatabases()).resolves.toEqual([]);
  });
});

describe('InfluxClient.enqueue/flush', () => {
  // laisse s'achever le flush coalescé (délai 25 ms)
  const settle = () => new Promise((r) => setTimeout(r, 60));

  it('écrit les lignes enfileées par lot', async () => {
    const fetchFn = mockFetch(() => new Response(null, { status: 204 }));
    const client = new InfluxClient(cfg);
    client.enqueue('m f=1 5');
    client.enqueue('m f=2 6');
    await settle();
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(String((fetchFn.mock.calls[0][1] as RequestInit).body)).toBe('m f=1 5\nm f=2 6');
    expect(client.pending).toBe(0);
  });

  it('ré-enfile le lot en cas d’échec (reprise au prochain flush)', async () => {
    const fetchFn = mockFetch(() => new Response('down', { status: 503 }));
    const client = new InfluxClient(cfg);
    client.enqueue('m f=1 5');
    await settle();
    expect(client.pending).toBe(1);

    fetchFn.mockImplementation(() => new Response(null, { status: 204 }));
    await client.flush();
    expect(client.pending).toBe(0);
  });

  it('ne fait rien si InfluxDB est désactivé', async () => {
    const fetchFn = mockFetch(() => new Response(null, { status: 204 }));
    const client = new InfluxClient({ ...cfg, enabled: false });
    client.enqueue('m f=1 5');
    await settle();
    expect(fetchFn).not.toHaveBeenCalled();
    expect(client.pending).toBe(0);
  });
});

describe('InfluxClient.ping', () => {
  it('renvoie true sur 2xx', async () => {
    mockFetch(() => new Response(null, { status: 204 }));
    await expect(new InfluxClient(cfg).ping()).resolves.toBe(true);
  });

  it('renvoie false en cas d’erreur réseau', async () => {
    mockFetch(() => {
      throw new Error('ECONNREFUSED');
    });
    await expect(new InfluxClient(cfg).ping()).resolves.toBe(false);
  });
});

describe('InfluxClient P1 — backpressure', () => {
  const settle = () => new Promise((r) => setTimeout(r, 60));

  it('compte enqueued/flushed via getStats()', async () => {
    mockFetch(() => new Response(null, { status: 204 }));
    const client = new InfluxClient(cfg);
    client.enqueue('m f=1 5');
    client.enqueue('m f=2 6');
    await settle();
    const s = client.getStats();
    expect(s.enqueued).toBe(2);
    expect(s.flushed).toBe(2);
    expect(s.dropped).toBe(0);
    expect(s.queueDepth).toBe(0);
    expect(s.enabled).toBe(true);
  });

  it('abandonne les plus anciennes quand la file déborde (queueMax)', async () => {
    mockFetch(() => new Response(null, { status: 204 }));
    const client = new InfluxClient({ ...cfg, queueMax: 2 });
    client.enqueue('m f=1 5');
    client.enqueue('m f=2 6');
    client.enqueue('m f=3 7'); // file pleine → abandonne la 1ʳᵉ
    await settle();
    const s = client.getStats();
    expect(s.enqueued).toBe(3);
    expect(s.dropped).toBe(1);
    expect(s.flushed).toBe(2);
    expect(s.lastDropAt).not.toBeNull();
  });

  it('dead-letter après N échecs consécutifs (plus de ré-enfilement infini)', async () => {
    mockFetch(() => new Response('down', { status: 503 }));
    const client = new InfluxClient({ ...cfg, flushMaxRetries: 2 });
    client.enqueue('m f=1 5');
    await client.flush(); // échec 1 → ré-enfile
    expect(client.pending).toBe(1);
    await client.flush(); // échec 2 = max → dead-letter
    expect(client.pending).toBe(0);
    const s = client.getStats();
    expect(s.dropped).toBe(1);
    expect(s.failedBatches).toBe(2);
    expect(s.lastErrorAt).not.toBeNull();
  });
});

describe('InfluxClient P2 — querySqlChunked', () => {
  it('découpe [from,to) en tranches et concatène les résultats', async () => {
    const bounds: Array<[string, string]> = [];
    mockFetch((_url, init) => {
      const body = JSON.parse(String(init?.body)) as { q: string };
      const m = body.q.match(/time >= '([^']+)' AND time < '([^']+)'/);
      if (m) bounds.push([m[1], m[2]]);
      return Response.json([{ t: m?.[1] ?? '?', n: 1 }]);
    });
    const client = new InfluxClient(cfg);
    const from = 1_700_000_000;
    const to = from + 90 * 86_400;
    const rows = await client.querySqlChunked(
      'raw',
      (f, t) => `SELECT * FROM m WHERE time >= '${f}' AND time < '${t}'`,
      from,
      to,
      { chunkDays: 30 },
    );
    expect(bounds.length).toBe(3); // 90 j / 30 j = 3 tranches
    expect(rows.length).toBe(3);
    // bornes contiguës : la fin d'une tranche = le début de la suivante
    expect(bounds[1][0]).toBe(bounds[0][1]);
    expect(bounds[2][0]).toBe(bounds[1][1]);
  });

  it('ignore une tranche « table absente » et garde les autres', async () => {
    let call = 0;
    mockFetch(() => {
      call++;
      if (call === 2) return new Response('cannot find table m', { status: 400 });
      return Response.json([{ t: `c${call}`, n: 1 }]);
    });
    const client = new InfluxClient(cfg);
    const from = 1_700_000_000;
    const to = from + 90 * 86_400; // 3 tranches de 30 j ; la 2ᵉ échoue
    const rows = await client.querySqlChunked(
      'raw',
      (f, t) => `SELECT * FROM m WHERE time >= '${f}' AND time < '${t}'`,
      from,
      to,
      { chunkDays: 30 },
    );
    expect(rows.length).toBe(2); // tranches 1 et 3, la 2 ignorée
  });
});

describe('InfluxClient plan 20 — forEachSqlChunk (dévèrement par tranche, INF-A)', () => {
  it('découpe [from,to) en tranches et déverse chaque tranche à onChunk (bornes contiguës)', async () => {
    const bounds: Array<[string, string]> = [];
    mockFetch((_url, init) => {
      const body = JSON.parse(String(init?.body)) as { q: string };
      const m = body.q.match(/time >= '([^']+)' AND time < '([^']+)'/);
      if (m) bounds.push([m[1], m[2]]);
      return Response.json([{ t: m?.[1] ?? '?', n: 1 }]);
    });
    const client = new InfluxClient(cfg);
    const from = 1_700_000_000;
    const to = from + 90 * 86_400;
    const seen: number[] = [];
    const total = await client.forEachSqlChunk(
      'raw',
      (f, t) => `SELECT * FROM m WHERE time >= '${f}' AND time < '${t}'`,
      from,
      to,
      (rows, cf, ct) => {
        seen.push(rows.length);
        expect(ct).toBeGreaterThan(cf);
      },
      { chunkDays: 30 },
    );
    expect(bounds.length).toBe(3); // 90 j / 30 j = 3 tranches
    expect(seen).toEqual([1, 1, 1]); // une remise par tranche (rien d'accumulé)
    expect(total).toBe(3); // total des lignes remises
    expect(bounds[1][0]).toBe(bounds[0][1]); // bornes contiguës (comme querySqlChunked)
    expect(bounds[2][0]).toBe(bounds[1][1]);
  });

  it('ignore une tranche « table absente » et déverse les autres', async () => {
    let call = 0;
    mockFetch(() => {
      call++;
      if (call === 2) return new Response('cannot find table m', { status: 400 });
      return Response.json([{ t: `c${call}`, n: 1 }]);
    });
    const client = new InfluxClient(cfg);
    const from = 1_700_000_000;
    const to = from + 90 * 86_400; // 3 tranches de 30 j ; la 2ᵉ échoue
    let chunks = 0;
    const total = await client.forEachSqlChunk(
      'raw',
      (f, t) => `SELECT * FROM m WHERE time >= '${f}' AND time < '${t}'`,
      from,
      to,
      () => {
        chunks++;
      },
      { chunkDays: 30 },
    );
    expect(chunks).toBe(2); // tranches 1 et 3 déversées, la 2 ignorée
    expect(total).toBe(2);
  });

  it('propage une erreur onChunk (pas seulement « table absente »)', async () => {
    mockFetch(() => Response.json([{ t: 'x' }]));
    const client = new InfluxClient(cfg);
    await expect(
      client.forEachSqlChunk('raw', (f, t) => `SELECT * FROM m WHERE time >= '${f}' AND time < '${t}'`, 1000, 2000, () => {
        throw new Error('disk full');
      }),
    ).rejects.toThrow(/disk full/);
  });

  it('lot 4c — limite de string V8 (~512 Mo) : fenêtre divisée par 2 (récursif) jusqu’à tenir', async () => {
    const LIMIT_ERR = 'Invalid string length: Cannot create a string longer than 0x1fffffe8 characters';
    const bounds: Array<[number, number]> = [];
    mockFetch((_url, init) => {
      const body = JSON.parse(String(init?.body)) as { q: string };
      const m = body.q.match(/time >= '([^']+)' AND time < '([^']+)'/);
      const f = m ? Date.parse(m[1]!) : 0;
      const t = m ? Date.parse(m[2]!) : 0;
      bounds.push([f, t]);
      // Réponse ≥ 12 h « dépasserait » 512 Mo → RangeError comme res.json() sur un corps géant.
      if (t - f >= 12 * 3600 * 1000) {
        return { ok: true, json: async () => { throw new RangeError(LIMIT_ERR); } } as unknown as Response;
      }
      return Response.json([{ t: m?.[1] ?? '?', n: 1 }]);
    });
    const client = new InfluxClient(cfg);
    const from = 1_700_000_000;
    const to = from + 24 * 3600; // une journée en une tranche 1 j → 24h KO → 2×12h KO → 4×6h OK
    const seen: number[] = [];
    const total = await client.forEachSqlChunk(
      'raw',
      (f, t) => `SELECT * FROM m WHERE time >= '${f}' AND time < '${t}'`,
      from,
      to,
      (rows) => { seen.push(rows.length); },
      { chunkDays: 1 },
    );
    expect(total).toBe(4);
    expect(seen).toEqual([1, 1, 1, 1]); // une remise par sous-fenêtre réussie
    expect(bounds).toHaveLength(7); // 1 + 2 + 4 appels (échecs compris)
    // Sous-fenêtres RÉUSSIES : contiguës et dans l'ordre chronologique.
    const ok = bounds.filter(([f, t]) => t - f < 12 * 3600 * 1000);
    const h = (n: number) => (from + n * 3600) * 1000;
    expect(ok).toEqual([[h(0), h(6)], [h(6), h(12)], [h(12), h(18)], [h(18), h(24)]]);
  });

  it('lot 4c — plancher 1 h : limite de string persistante → erreur propagée', async () => {
    const LIMIT_ERR = 'Cannot create a string longer than 0x1fffffe8 characters';
    mockFetch(() => ({ ok: true, json: async () => { throw new RangeError(LIMIT_ERR); } }) as unknown as Response);
    const client = new InfluxClient(cfg);
    const from = 1_700_000_000;
    // 2 h → division 2h→1h ; à 1 h le plancher est atteint (t-f > 3600 faux) → propagation.
    await expect(
      client.forEachSqlChunk('raw', (f, t) => `SELECT * FROM m WHERE time >= '${f}' AND time < '${t}'`, from, from + 2 * 3600, () => {}, { chunkDays: 1 }),
    ).rejects.toThrow(/string longer than/i);
  });
});

describe('InfluxClient P2 — querySqlRaw / querySqlChunkedRaw (Parquet, GitHub #15)', () => {
  const PQ = (s: string) => new TextEncoder().encode(s);

  it('querySqlRaw : renvoie les octets bruts + header Accept transmis', async () => {
    const pq = PQ('PAR1data');
    mockFetch((url, init) => {
      expect(String(url)).toContain('/api/v3/query_sql');
      expect((init?.headers as Record<string, string>)['Accept']).toBe('application/vnd.apache.parquet');
      return new Response(pq, { status: 200, headers: { 'Content-Type': 'application/vnd.apache.parquet' } });
    });
    const data = await new InfluxClient(cfg).querySqlRaw('consolidated', 'SELECT * FROM m', 'application/vnd.apache.parquet');
    expect(data).toEqual(pq);
  });

  it('querySqlRaw : fenêtre sans données → 200 + 0 octet', async () => {
    mockFetch(() => new Response(new Uint8Array(0), { status: 200 }));
    const data = await new InfluxClient(cfg).querySqlRaw('consolidated', 'SELECT * FROM m', 'application/vnd.apache.parquet');
    expect(data.length).toBe(0);
  });

  it('querySqlRaw : erreur HTTP → throw (message tronqué)', async () => {
    mockFetch(() => new Response("Error during planning: table 'x' not found", { status: 400 }));
    await expect(
      new InfluxClient(cfg).querySqlRaw('consolidated', 'SELECT * FROM m', 'application/vnd.apache.parquet'),
    ).rejects.toThrow(/not found/);
  });

  it('querySqlChunkedRaw : 1 fichier/tranche non vide, tranches vides ignorées', async () => {
    let call = 0;
    mockFetch(() => {
      call++;
      if (call === 2) return new Response(new Uint8Array(0), { status: 200 }); // tranche 2 vide
      return new Response(PQ(`PAR1${call}`), { status: 200 });
    });
    const from = 1_700_000_000;
    const to = from + 90 * 86_400; // 3 tranches de 30 j
    const chunks = await new InfluxClient(cfg).querySqlChunkedRaw(
      'consolidated',
      (f, t) => `SELECT * FROM m WHERE time >= '${f}' AND time < '${t}'`,
      from,
      to,
      { chunkDays: 30 },
    );
    expect(chunks.length).toBe(2); // tranches 1 et 3 (la 2 vide)
    expect(chunks[0].data).toEqual(PQ('PAR11'));
    expect(chunks[1].data).toEqual(PQ('PAR13'));
    // bornes : 1ʳᵉ [from, from+30j) ; 3ᵉ [from+60j, to)
    expect(chunks[0].from).toBe(from);
    expect(chunks[0].to).toBe(from + 30 * 86_400);
    expect(chunks[1].from).toBe(from + 60 * 86_400);
    expect(chunks[1].to).toBe(to);
  });

  it('querySqlChunkedRaw : tranche « table absente » (not found) ignorée', async () => {
    let call = 0;
    mockFetch(() => {
      call++;
      if (call === 2) return new Response("Error during planning: table 'm' not found", { status: 400 });
      return new Response(PQ(`PAR1${call}`), { status: 200 });
    });
    const from = 1_700_000_000;
    const chunks = await new InfluxClient(cfg).querySqlChunkedRaw(
      'consolidated',
      (f, t) => `SELECT * FROM m WHERE time >= '${f}' AND time < '${t}'`,
      from,
      from + 90 * 86_400,
      { chunkDays: 30 },
    );
    expect(chunks.length).toBe(2); // tranches 1 et 3, la 2 (not found) ignorée
  });

  it('querySqlChunkedRaw : autre erreur (500) → throw', async () => {
    mockFetch(() => new Response('boom', { status: 500 }));
    await expect(
      new InfluxClient(cfg).querySqlChunkedRaw('consolidated', (f, t) => `... ${f} ${t}`, 1000, 2000, { chunkDays: 30 }),
    ).rejects.toThrow(/500/);
  });
});

describe('InfluxClient P4 — getServerInfo', () => {
  it('renvoie la version si présente', async () => {
    mockFetch(() => Response.json({ version: '3.11.5' }));
    const info = await new InfluxClient(cfg).getServerInfo();
    expect(info.version).toBe('3.11.5');
  });

  it('renvoie null en cas d’erreur réseau', async () => {
    mockFetch(() => {
      throw new Error('ECONNREFUSED');
    });
    const info = await new InfluxClient(cfg).getServerInfo();
    expect(info.version).toBeNull();
  });
});
