import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetch as undiciFetch } from 'undici';
import type { PbsConfig } from './config.js';
import { PbsClient, PbsError } from './pbs-client.js';

vi.mock('undici', () => ({
  fetch: vi.fn(),
  Agent: class {
    constructor(_opts?: unknown) {}
  },
}));

const mockedFetch = vi.mocked(undiciFetch);

function cfg(): PbsConfig {
  return { id: 'pbs1', name: 'PBS Labo', url: 'https://pbs:8007', apiId: 'prox4u@pbs!prox4u', apiToken: 'uuid-secret' };
}

function jsonRes(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ data }), { status, headers: { 'content-type': 'application/json' } });
}

/** Routage : une réponse par chemin (préfixe). Défaut 404. */
function route(routes: Array<[string, (init?: RequestInit) => Response]>): Array<{ url: string; auth?: string }> {
  const calls: Array<{ url: string; auth?: string }> = [];
  mockedFetch.mockImplementation((async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    calls.push({ url, auth: (init?.headers as Record<string, string> | undefined)?.Authorization });
    for (const [prefix, make] of routes) {
      if (url.includes(prefix)) return make(init);
    }
    return new Response('{"errors":{"code":404}}', { status: 404 });
  }) as never);
  return calls;
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('PbsClient.collect', () => {
  it('collecte complète : kebab-case → camelCase, guests triés du plus récent, forecast + tâches', async () => {
    route([
      ['/admin/datastore/ds1/status', () => jsonRes({ total: 1000, used: 400, avail: 600 })],
      ['/admin/datastore/ds1/groups', () => jsonRes([
        { 'backup-type': 'vm', 'backup-id': '102', 'last-backup': 1000, 'backup-count': 2, comment: 'vieux' },
        { 'backup-type': 'vm', 'backup-id': '101', 'last-backup': 5000, 'backup-count': 7, comment: null },
        { 'backup-type': 'ct', 'backup-id': '200', 'last-backup': 3000, 'backup-count': 1 },
      ])],
      ['/admin/datastore', () => jsonRes([{ name: 'ds1', path: '/data/ds1', 'gc-schedule': 'sun@22:00' }])],
      ['/admin/prune', () => jsonRes([{ id: 'p1', store: 'ds1', schedule: 'daily', 'last-run-state': 'OK', 'last-run-endtime': 900, 'next-run': 9900 }])],
      ['/admin/sync', () => jsonRes([])],
      ['/admin/verify', () => jsonRes([{ id: 'v1', store: 'ds1', disable: false, 'last-run-state': 'Error: x' }])],
      ['/status/datastore-usage', () => jsonRes([{ store: 'ds1', total: 1000, used: 400, avail: 600, 'estimated-full-date': 12345, history: [0.1, null, 0.2] }])],
      ['/nodes/localhost/tasks', () => jsonRes([{ upid: 'UPID:x', worker_type: 'garbage_collection', worker_id: 'ds1', user: 'root@pbs', starttime: 800, endtime: 850, status: 'OK' }])],
    ]);
    const data = await new PbsClient(cfg(), false).collect();
    expect(data.error).toBeNull();
    expect(data.datastores).toHaveLength(1);
    const ds = data.datastores[0]!;
    expect(ds).toMatchObject({ name: 'ds1', path: '/data/ds1', gcSchedule: 'sun@22:00', totalBytes: 1000, usedBytes: 400, availBytes: 600, error: null });
    // tri : le plus récent d'abord (101 @5000, 200 @3000, 102 @1000)
    expect(ds.guests.map((g) => g.backupId)).toEqual(['101', '200', '102']);
    expect(ds.guests[0]).toMatchObject({ backupType: 'vm', backupCount: 7, comment: null });
    // jobs : prune + verify (sync vide)
    expect(data.jobs).toHaveLength(2);
    expect(data.jobs[0]).toMatchObject({ kind: 'prune', id: 'p1', lastRunState: 'OK', nextRunSec: 9900 });
    expect(data.jobs[1]).toMatchObject({ kind: 'verify', id: 'v1', lastRunState: 'Error: x' });
    // forecast
    expect(data.forecasts[0]).toMatchObject({ store: 'ds1', estimatedFullSec: 12345 });
    expect(data.forecasts[0]!.history).toEqual([0.1, null, 0.2]);
    // tâches (snake_case PBS)
    expect(data.tasks[0]).toMatchObject({ upid: 'UPID:x', workerType: 'garbage_collection', workerId: 'ds1', status: 'OK' });
  });

  it('401 avec « : » → réessai avec « = » puis mémorisation (appels suivants en « = »)', async () => {
    const auths: Array<string | undefined> = [];
    mockedFetch.mockImplementation((async (input: unknown, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization ?? '';
      auths.push(auth);
      if (url.includes('/admin/datastore') && !url.includes('/status') && !url.includes('/groups')) {
        // premier appel en « : » → 401 ; ensuite 200 (peu importe le séparateur)
        if (auth.endsWith(':uuid-secret')) return new Response('{"errors":null}', { status: 401 });
        return jsonRes([{ name: 'ds1' }]);
      }
      return new Response('{"errors":{"code":404}}', { status: 404 });
    }) as never);
    const data = await new PbsClient(cfg(), false).collect();
    expect(data.datastores).toHaveLength(1);
    // 1er appel « : » (401) → 2e « = » (200) ; les appels suivants (status/groups/…) utilisent « = »
    expect(auths[0]).toBe('PBSAPIToken prox4u@pbs!prox4u:uuid-secret');
    expect(auths[1]).toBe('PBSAPIToken prox4u@pbs!prox4u=uuid-secret');
    expect(auths.slice(2).every((a) => a === 'PBSAPIToken prox4u@pbs!prox4u=uuid-secret')).toBe(true);
  });

  it('PBS 4.2 — /admin/datastore en forme DataStoreListItem {store} → name résolu, champs config null', async () => {
    route([
      ['/admin/datastore/ds1/status', () => jsonRes({ total: 1000, used: 400, avail: 600 })],
      ['/admin/datastore/ds1/groups', () => jsonRes([{ 'backup-type': 'vm', 'backup-id': '101', 'last-backup': 5000, 'backup-count': 7 }])],
      // forme PBS 4.2 : clé `store` (+ backend-type/mount-status), pas de path/gc-schedule
      ['/admin/datastore', () => jsonRes([{ store: 'ds1', 'backend-type': 'filesystem', 'mount-status': 'active' }])],
    ]);
    const data = await new PbsClient(cfg(), false).collect();
    expect(data.datastores).toHaveLength(1);
    expect(data.datastores[0]).toMatchObject({
      name: 'ds1',
      path: null,
      gcSchedule: null,
      totalBytes: 1000,
      error: null,
    });
    expect(data.datastores[0]!.guests).toHaveLength(1);
  });

  it('/snapshots → liste COMPLÈTE mappée (owner/protected/comment, tri date desc) + taille du DERNIER par guest ; absent → null', async () => {
    route([
      ['/admin/datastore/ds1/status', () => jsonRes({ total: 100, used: 10, avail: 90 })],
      ['/admin/datastore/ds1/groups', () => jsonRes([
        { 'backup-type': 'vm', 'backup-id': '101', 'last-backup': 5000, 'backup-count': 2 },
        { 'backup-type': 'ct', 'backup-id': '102', 'last-backup': 4000, 'backup-count': 1 },
      ])],
      ['/admin/datastore/ds1/snapshots', () => jsonRes([
        { 'backup-type': 'vm', 'backup-id': '101', 'backup-time': 4000, size: 111, owner: 'root@pam', protected: false },
        { 'backup-type': 'vm', 'backup-id': '101', 'backup-time': 5000, size: 222, owner: 'root@pam', protected: true, comment: 'ProxSite2' },
        { 'backup-type': 'ct', 'backup-id': '102', 'backup-time': 3000, size: null },
        { 'backup-type': 'vm', 'backup-id': null, 'backup-time': 9999 }, // sans id → ignoré
      ])],
      ['/admin/datastore', () => jsonRes([{ name: 'ds1' }])],
    ]);
    const data = await new PbsClient(cfg(), false).collect();
    const ds = data.datastores[0]!;
    const guests = ds.guests;
    expect(guests.find((g) => g.backupId === '101')!.lastBackupSizeBytes).toBe(222);
    expect(guests.find((g) => g.backupId === '102')!.lastBackupSizeBytes).toBeNull();
    // Liste complète des sauvegardes disponibles, triée par date décroissante.
    expect(ds.snapshots.map((s) => s.backupTimeSec)).toEqual([5000, 4000, 3000]);
    expect(ds.snapshots[0]).toMatchObject({
      backupType: 'vm',
      backupId: '101',
      sizeBytes: 222,
      owner: 'root@pam',
      protectedSnapshot: true,
      comment: 'ProxSite2',
    });
    expect(ds.snapshots[2]).toMatchObject({ backupType: 'ct', backupId: '102', sizeBytes: null, owner: null, protectedSnapshot: false, comment: null });
  });

  it('PBS ancien (jobs/forecast/tâches en 404) → collecte partielle sans erreur', async () => {
    route([
      ['/admin/datastore/ds1/status', () => jsonRes({ total: 100, used: 10, avail: 90 })],
      ['/admin/datastore/ds1/groups', () => jsonRes([{ 'backup-type': 'vm', 'backup-id': '101', 'last-backup': 500, 'backup-count': 1 }])],
      ['/admin/datastore', () => jsonRes([{ name: 'ds1' }])],
      // /admin/prune, /admin/sync, /admin/verify, /status/datastore, tasks → 404 par défaut
    ]);
    const data = await new PbsClient(cfg(), false).collect();
    expect(data.error).toBeNull();
    expect(data.jobs).toEqual([]);
    expect(data.forecasts).toEqual([]);
    expect(data.tasks).toEqual([]);
    expect(data.datastores[0]!.guests).toHaveLength(1);
  });

  it('avail = -1 (erreur filesystem PBS) → null', async () => {
    route([
      ['/admin/datastore/ds1/status', () => jsonRes({ total: 100, used: 10, avail: -1 })],
      ['/admin/datastore', () => jsonRes([{ name: 'ds1' }])],
    ]);
    const data = await new PbsClient(cfg(), false).collect();
    expect(data.datastores[0]!.availBytes).toBeNull();
  });

  it('status/groups illisibles pour UN datastore → error par datastore, les autres collectés', async () => {
    route([
      ['/admin/datastore/ds1/status', () => jsonRes({ total: 100, used: 10, avail: 90 })],
      ['/admin/datastore/ds1/groups', () => jsonRes([])],
      // ds2 : tout en 403
      ['/admin/datastore/ds2/', () => new Response('{"errors":{"code":403}}', { status: 403 })],
      ['/admin/datastore', () => jsonRes([{ name: 'ds1' }, { name: 'ds2' }])],
    ]);
    const data = await new PbsClient(cfg(), false).collect();
    expect(data.error).toBeNull();
    expect(data.datastores[0]!.error).toBeNull();
    expect(data.datastores[1]!.error).toContain('status illisible');
    expect(data.datastores[1]!.error).toContain('groups illisibles');
  });

  it('/admin/datastore injoignable → PbsError (erreur globale)', async () => {
    route([['/admin/datastore', () => new Response('{"errors":{"code":500}}', { status: 500 })]]);
    await expect(new PbsClient(cfg(), false).collect()).rejects.toThrow(PbsError);
  });
});