import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AppContext, Poller } from '../../core/poller.js';
import { syncTopologyOnce } from './sync.js';

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

/** Source PVE factice : /nodes + /cluster/resources + /nodes/<nœud> (comment). */
function fakeSource(nodes: Array<{ name: string; ip?: string; comment?: string }>, down = false) {
  return {
    getPveJson: vi.fn(async (p: string) => {
      if (down) return null;
      if (p === '/nodes') return nodes.map((n) => ({ node: n.name }));
      if (p === '/cluster/resources')
        return nodes.filter((n) => n.ip).map((n) => ({ type: 'node', node: n.name, ip: n.ip }));
      const m = /^\/nodes\/(.+)$/.exec(p);
      if (m) {
        const n = nodes.find((x) => x.name === decodeURIComponent(m[1]!));
        return { comment: n?.comment ?? '' };
      }
      return null;
    }),
  };
}

function makeCtx(
  topology: Array<{ name: string; site: string; batiment: string; salle: string }> | undefined,
  source: ReturnType<typeof fakeSource>,
): AppContext {
  return {
    config: {
      mock: false,
      tlsRejectUnauthorized: false,
      defaultEndpointId: 'ep-a',
      pbs: [],
      endpoints: [
        {
          id: 'ep-a',
          name: 'A',
          url: 'https://a:8006',
          tokenHeader: 'u!T=v',
          ...(topology ? { topology: { nodes: topology } } : {}),
        },
      ],
    },
    endpoints: [{ id: 'ep-a', name: 'A', url: 'https://a:8006', source, sites: [] }],
    logger,
    auth: { audit: { append: vi.fn() } },
  } as unknown as AppContext;
}

describe('topologysync (sync auto de la topologie clusters.json)', () => {
  let dir: string;
  let cwd0: string;
  let file: string;

  beforeEach(() => {
    cwd0 = process.cwd();
    dir = mkdtempSync(path.join(tmpdir(), 'topologysync-'));
    file = path.join(dir, 'clusters.json');
    process.chdir(dir);
  });
  afterEach(() => {
    process.chdir(cwd0);
    rmSync(dir, { recursive: true, force: true });
  });

  function seedDoc(topology?: Array<{ name: string; site: string; batiment: string; salle: string }>) {
    const doc: Record<string, unknown> = {
      default: 'ep-a',
      endpoints: [
        {
          id: 'ep-a',
          name: 'A',
          url: 'https://a:8006',
          user: 'u',
          tokenId: 'T',
          tokenValue: 'secret-a',
          ...(topology ? { topology: { nodes: topology } } : {}),
        },
      ],
    };
    writeFileSync(file, JSON.stringify(doc, null, 2), { mode: 0o600 });
    return doc;
  }

  const readDoc = () => JSON.parse(readFileSync(file, 'utf8')) as {
    endpoints: Array<{ id: string; topology?: { nodes: Array<{ name: string; url?: string; site: string }> } }>;
  };

  it('nœud nouveau → AJOUTÉ à clusters.json (url + comment) + audit system + reload à chaud', async () => {
    seedDoc([{ name: 'n1', site: 'SITE_A', batiment: 'BAT_A', salle: 'SALLE_1' }]);
    const source = fakeSource([
      { name: 'n1', ip: '10.0.0.1', comment: 'SITE_A / BAT_A / SALLE_1' },
      { name: 'n2', ip: '10.0.0.2', comment: 'SITE_B / BAT_B / SALLE_2' },
    ]);
    const ctx = makeCtx([{ name: 'n1', site: 'SITE_A', batiment: 'BAT_A', salle: 'SALLE_1' }], source);
    const reloadEndpoints = vi.fn();
    const results = await syncTopologyOnce(ctx, { reloadEndpoints } as unknown as Poller);

    expect(results[0]).toMatchObject({ endpointId: 'ep-a', added: ['n2'] });
    const nodes = readDoc().endpoints[0]!.topology!.nodes;
    expect(nodes.map((n) => n.name)).toEqual(['n1', 'n2']);
    expect(nodes[1]).toMatchObject({ name: 'n2', url: 'https://10.0.0.2:8006', site: 'SITE_B', batiment: 'BAT_B', salle: 'SALLE_2' });
    // nœud existant : localisation conservée, PAS réécrite depuis le comment
    expect(nodes[0]).toMatchObject({ site: 'SITE_A', batiment: 'BAT_A', salle: 'SALLE_1' });
    // audit + rechargement à chaud
    const append = (ctx.auth as unknown as { audit: { append: ReturnType<typeof vi.fn> } }).audit.append;
    expect(append).toHaveBeenCalledWith({ id: 'system', username: 'system' }, 'endpoints.topology_sync', 'ep-a', { added: ['n2'] });
    expect(reloadEndpoints).toHaveBeenCalledTimes(1);
    // ctx.config.aligné après le hot reload (topologie reposée depuis le fichier)
    expect(ctx.config.endpoints[0]!.topology!.nodes.map((n) => n.name)).toEqual(['n1', 'n2']);
  });

  it('nœud nouveau SANS comment → mots-clés A_CHANGER ; SANS ip → pas d’url', async () => {
    seedDoc([{ name: 'n1', site: 'S', batiment: 'B', salle: 'X' }]);
    const source = fakeSource([{ name: 'n1' }, { name: 'n2' }]);
    const ctx = makeCtx([{ name: 'n1', site: 'S', batiment: 'B', salle: 'X' }], source);
    const results = await syncTopologyOnce(ctx, { reloadEndpoints: vi.fn() } as unknown as Poller);
    expect(results[0]!.added).toEqual(['n2']);
    const n2 = readDoc().endpoints[0]!.topology!.nodes.find((n) => n.name === 'n2')!;
    expect(n2.site).toBe('SITE_A_CHANGER');
    expect(n2.url).toBeUndefined();
  });

  it('aucun nœud nouveau → fichier INTACT, pas d’audit, pas de reload', async () => {
    seedDoc([{ name: 'n1', site: 'S', batiment: 'B', salle: 'X' }]);
    const before = readFileSync(file, 'utf8');
    const ctx = makeCtx([{ name: 'n1', site: 'S', batiment: 'B', salle: 'X' }], fakeSource([{ name: 'n1', ip: '10.0.0.1' }]));
    const reloadEndpoints = vi.fn();
    const results = await syncTopologyOnce(ctx, { reloadEndpoints } as unknown as Poller);
    expect(results[0]).toMatchObject({ added: [], obsolete: [] });
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(reloadEndpoints).not.toHaveBeenCalled();
  });

  it('nœud obsolète (déclaré, absent du cluster) → SIGNALÉ seulement, fichier intact', async () => {
    seedDoc([
      { name: 'n1', site: 'S', batiment: 'B', salle: 'X' },
      { name: 'gone', site: 'S', batiment: 'B', salle: 'X' },
    ]);
    const before = readFileSync(file, 'utf8');
    const ctx = makeCtx(
      [
        { name: 'n1', site: 'S', batiment: 'B', salle: 'X' },
        { name: 'gone', site: 'S', batiment: 'B', salle: 'X' },
      ],
      fakeSource([{ name: 'n1', ip: '10.0.0.1' }]),
    );
    const results = await syncTopologyOnce(ctx, { reloadEndpoints: vi.fn() } as unknown as Poller);
    expect(results[0]).toMatchObject({ added: [], obsolete: ['gone'] });
    expect(readFileSync(file, 'utf8')).toBe(before); // JAMAIS de suppression auto
  });

  it('endpoint sans topologie → skip no-topology (pas de création surprise)', async () => {
    seedDoc(); // pas de topology
    const before = readFileSync(file, 'utf8');
    const ctx = makeCtx(undefined, fakeSource([{ name: 'n1', ip: '10.0.0.1' }]));
    const results = await syncTopologyOnce(ctx, { reloadEndpoints: vi.fn() } as unknown as Poller);
    expect(results[0]).toMatchObject({ added: [], obsolete: [], skipped: 'no-topology' });
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('API injoignable → skip api-down (pas de faux « obsolète »)', async () => {
    seedDoc([{ name: 'n1', site: 'S', batiment: 'B', salle: 'X' }]);
    const ctx = makeCtx([{ name: 'n1', site: 'S', batiment: 'B', salle: 'X' }], fakeSource([], true));
    const results = await syncTopologyOnce(ctx, { reloadEndpoints: vi.fn() } as unknown as Poller);
    expect(results[0]).toMatchObject({ added: [], obsolete: [], skipped: 'api-down' });
  });

  it('/cluster/resources en échec → nœud ajouté SANS url (le sync ne tombe pas en échec)', async () => {
    seedDoc([{ name: 'n1', site: 'S', batiment: 'B', salle: 'X' }]);
    const nodes = [{ name: 'n1', ip: '10.0.0.1' }, { name: 'n2', ip: '10.0.0.2' }];
    const base = fakeSource(nodes);
    const source = fakeSource(nodes);
    source.getPveJson.mockImplementation(
      async (p: string) => (p === '/cluster/resources' ? Promise.reject(new Error('KO HTTP')) : base.getPveJson(p)),
    );
    const ctx = makeCtx([{ name: 'n1', site: 'S', batiment: 'B', salle: 'X' }], source);
    const results = await syncTopologyOnce(ctx, { reloadEndpoints: vi.fn() } as unknown as Poller);
    expect(results[0]).toMatchObject({ added: ['n2'], obsolete: [] });
    const n2 = readDoc().endpoints[0]!.topology!.nodes.find((n) => n.name === 'n2')!;
    expect(n2.url).toBeUndefined();
  });

  it('comment illisible (erreur API sur /nodes/<nœud>) → A_CHANGER, le sync continue', async () => {
    seedDoc([{ name: 'n1', site: 'S', batiment: 'B', salle: 'X' }]);
    const fallback = fakeSource([{ name: 'n1', ip: '10.0.0.1' }, { name: 'n2', ip: '10.0.0.2' }]);
    const source = fakeSource([{ name: 'n1', ip: '10.0.0.1' }, { name: 'n2', ip: '10.0.0.2' }]);
    source.getPveJson.mockImplementation(async (p: string) => {
      if (p === '/nodes/n2') throw new Error('boom');
      return fallback.getPveJson(p);
    });
    const ctx = makeCtx([{ name: 'n1', site: 'S', batiment: 'B', salle: 'X' }], source);
    const results = await syncTopologyOnce(ctx, { reloadEndpoints: vi.fn() } as unknown as Poller);
    expect(results[0]!.added).toEqual(['n2']);
    const n2 = readDoc().endpoints[0]!.topology!.nodes.find((n) => n.name === 'n2')!;
    expect(n2.site).toBe('SITE_A_CHANGER');
    expect(n2.url).toBe('https://10.0.0.2:8006');
  });
});