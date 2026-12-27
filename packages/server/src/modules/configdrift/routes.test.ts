import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { driftEmptyState, type DriftState } from '@prox4u/shared';
import type { AppContext, Poller } from '../../core/poller.js';
import { registerConfigDrift } from './routes.js';

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const NOW = Date.now();

function stateWithDiffs(): DriftState {
  return {
    baselineAt: NOW - 3600_000,
    baseline: { categories: { dc: { keyboard: 'fr' } }, collectedAt: NOW - 3600_000 },
    lastSnapshotAt: NOW,
    lastSnapshot: { categories: { dc: { keyboard: 'en' } }, collectedAt: NOW },
    diffs: [
      { path: 'dc.keyboard', op: 'changed', before: 'fr', after: 'en', category: 'dc' },
      { path: 'vm.101.cores', op: 'changed', before: '4', after: '8', category: 'vm', node: 'pve1' },
    ],
  };
}

function mockPoller(resetOk: boolean): Poller {
  return {
    getEndpointDrift: (id: string) =>
      id === 'e-trunc'
        ? { ...stateWithDiffs(), diffTotal: 620 }
        : id === 'e-rich'
          ? {
              // DRF-D1 (plan 52) — fixture riche : firstSeen/lastSeen + partial.
              baselineAt: NOW - 7200_000,
              baseline: { categories: {}, collectedAt: NOW - 7200_000 },
              lastSnapshotAt: NOW - 60_000,
              lastSnapshot: { categories: {}, collectedAt: NOW - 60_000, partial: { categories: ['vm'], vmids: [999] } },
              diffs: [
                { path: 'dc.keyboard', op: 'changed', before: 'fr', after: 'en', category: 'dc', firstSeenAt: NOW - 500_000, lastSeenAt: NOW - 100_000 },
                { path: 'storage[nfs1].content', op: 'added', before: '', after: 'x', category: 'storage', firstSeenAt: NOW - 900_000, lastSeenAt: NOW - 200_000 },
              ],
            }
          : id === 'e1'
            ? stateWithDiffs()
            : driftEmptyState(),
    resetDriftBaseline: vi.fn(async () => (resetOk ? { ok: true, message: 'baseline posée (dc, vm)' } : { ok: false, message: 'endpoint injoignable' })),
    takeDriftSnapshot: vi.fn(async () =>
      resetOk ? { ok: true, message: 'instantané pris — 2 écart(s) vs baseline', diffCount: 2 } : { ok: false, message: 'endpoint injoignable' },
    ),
    acceptDriftPaths: vi.fn(async (_id: string, paths: string[]) =>
      resetOk
        ? { ok: true, message: `${paths.length} écart(s) accepté(s) dans la référence`, applied: paths, skipped: [] }
        : { ok: false, message: 'aucune référence (baseline) pour cet endpoint' },
    ),
  } as unknown as Poller;
}

function makeCtx(auditAppend: ReturnType<typeof vi.fn>, exclusions: string[] = []): AppContext {
  return {
    config: {} as AppContext['config'],
    // DRF-D1 (plan 52) — « e-rich » ajouté au périmètre (fixture résumé enrichi :
    // firstSeen/lastSeen + partial). e1/e2 inchangés (tests legacy).
    endpoints: [{ id: 'e1', name: 'E1' }, { id: 'e2', name: 'E2' }, { id: 'e-rich', name: 'Rich' }],
    logger,
    driftConfig: { getExclusions: () => exclusions } as unknown as AppContext['driftConfig'],
    auth: {
      store: {} as AppContext['auth']['store'],
      sessions: {} as AppContext['auth']['sessions'],
      provider: {} as AppContext['auth']['provider'],
      audit: { append: auditAppend } as unknown as AppContext['auth']['audit'],
    },
    hub: {} as AppContext['hub'],
  } as unknown as AppContext;
}

async function buildApp(role: 'admin' | 'user' | undefined, resetOk = true) {
  const auditAppend = vi.fn();
  const app = Fastify();
  app.addHook('preHandler', (req, _reply, done) => {
    if (role) (req as { authUser?: unknown }).authUser = { id: 'u1', username: role, role, groupIds: [] };
    done();
  });
  registerConfigDrift(app, makeCtx(auditAppend), mockPoller(resetOk));
  await app.ready();
  return { app, auditAppend };
}

describe('GET /api/config-drift', () => {
  it('sans paramètre → résumé par endpoint (hasBaseline, diffCount)', async () => {
    const { app } = await buildApp('user');
    const res = await app.inject({ method: 'GET', url: '/api/config-drift' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { endpoints: Array<{ endpointId: string; hasBaseline: boolean; diffCount: number }>; categories: string[] };
    expect(body.endpoints).toHaveLength(3);
    expect(body.endpoints[0]).toMatchObject({ endpointId: 'e1', hasBaseline: true, diffCount: 2 });
    expect(body.endpoints[1]).toMatchObject({ endpointId: 'e2', hasBaseline: false, diffCount: 0 });
    expect(body.categories).toHaveLength(8);
    await app.close();
  });

  it('DRF-D1 (plan 52) — résumé enrichi add-only : severityCounts, diffTotal, partial, baselineAgeSec, lastEventAt', async () => {
    const { app } = await buildApp('user');
    const res = await app.inject({ method: 'GET', url: '/api/config-drift' });
    const body = res.json() as {
      endpoints: Array<{
        endpointId: string;
        severityCounts: { crit: number; medium: number; low: number };
        diffTotal: number;
        partial: unknown;
        baselineAgeSec: number | null;
        lastEventAt: number | null;
      }>;
    };
    const e1 = body.endpoints.find((e) => e.endpointId === 'e1')!;
    // Fixture stateWithDiffs : dc.keyboard → low · vm.101.cores → medium (driftSeverity).
    expect(e1.severityCounts).toEqual({ crit: 0, medium: 1, low: 1 });
    expect(e1.diffTotal).toBe(2); // legacy sans diffTotal → repli diffs.length
    expect(e1.partial).toBeNull(); // fixture sans partial
    expect(e1.baselineAgeSec).toBeGreaterThanOrEqual(3600); // baseline = NOW − 1 h
    expect(e1.baselineAgeSec).toBeLessThan(3600 + 60);
    expect(e1.lastEventAt).toBeNull(); // fixture sans firstSeenAt/lastSeenAt
    // e2 = état vide → tout à zéro / null.
    const e2 = body.endpoints.find((e) => e.endpointId === 'e2')!;
    expect(e2.severityCounts).toEqual({ crit: 0, medium: 0, low: 0 });
    expect(e2.baselineAgeSec).toBeNull();
    expect(e2.lastEventAt).toBeNull();
    await app.close();
  });

  it('DRF-D1 — lastEventAt = max(firstSeen/lastSeen) + partial transmis + legacy diffCount inchangé', async () => {
    const { app } = await buildApp('user');
    const res = await app.inject({ method: 'GET', url: '/api/config-drift' });
    const body = res.json() as {
      endpoints: Array<{
        endpointId: string;
        severityCounts: { crit: number; medium: number; low: number };
        partial: { categories: string[]; vmids: number[] } | null;
        lastEventAt: number | null;
        diffCount: number;
      }>;
    };
    const rich = body.endpoints.find((e) => e.endpointId === 'e-rich')!;
    // storage[...] → crit · dc.keyboard → low.
    expect(rich.severityCounts).toEqual({ crit: 1, medium: 0, low: 1 });
    // max(lastSeen) = NOW − 100 000 (dc.keyboard).
    expect(rich.lastEventAt).toBe(NOW - 100_000);
    expect(rich.partial).toEqual({ categories: ['vm'], vmids: [999] });
    expect(rich.diffCount).toBe(2); // champ legacy INCHANGÉ
    await app.close();
  });

  it('?endpoint=e1 → état complet + diffs + counts par catégorie', async () => {
    const { app } = await buildApp('user');
    const res = await app.inject({ method: 'GET', url: '/api/config-drift?endpoint=e1' });
    const body = res.json() as { diffs: Array<{ path: string }>; counts: Record<string, number>; diffTotal: number };
    expect(body.diffs).toHaveLength(2);
    expect(body.counts).toEqual({ dc: 1, vm: 1 });
    // D6-lite — état legacy sans diffTotal → repli sur diffs.length.
    expect(body.diffTotal).toBe(2);
    await app.close();
  });

  it('?endpoint=e-trunc → diffTotal = total pré-troncature (journal borné)', async () => {
    const { app } = await buildApp('user');
    const res = await app.inject({ method: 'GET', url: '/api/config-drift?endpoint=e-trunc' });
    const body = res.json() as { diffs: unknown[]; diffTotal: number };
    expect(body.diffs).toHaveLength(2);
    expect(body.diffTotal).toBe(620); // « N affichés sur M » côté web
    await app.close();
  });
});

describe('POST /api/admin/config-drift/baseline', () => {
  it('non admin → 403', async () => {
    const { app, auditAppend } = await buildApp('user');
    const res = await app.inject({ method: 'POST', url: '/api/admin/config-drift/baseline', payload: { endpoint: 'e1' } });
    expect(res.statusCode).toBe(403);
    expect(auditAppend).not.toHaveBeenCalled();
    await app.close();
  });

  it('sans endpoint → 400', async () => {
    const { app } = await buildApp('admin');
    const res = await app.inject({ method: 'POST', url: '/api/admin/config-drift/baseline', payload: {} });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it('admin + endpoint → ok + audit HMAC « config-drift.baseline »', async () => {
    const { app, auditAppend } = await buildApp('admin');
    const res = await app.inject({ method: 'POST', url: '/api/admin/config-drift/baseline', payload: { endpoint: 'e1' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true });
    expect(auditAppend).toHaveBeenCalledWith({ id: 'u1', username: 'admin' }, 'config-drift.baseline', 'e1');
    await app.close();
  });

  it('endpoint injoignable (reset ko) → 422, pas d’audit', async () => {
    const { app, auditAppend } = await buildApp('admin', false);
    const res = await app.inject({ method: 'POST', url: '/api/admin/config-drift/baseline', payload: { endpoint: 'e1' } });
    expect(res.statusCode).toBe(422);
    expect(auditAppend).not.toHaveBeenCalled();
    await app.close();
  });
});

describe('POST /api/admin/config-drift/snapshot (D8-lite, plan 29)', () => {
  it('non admin → 403', async () => {
    const { app, auditAppend } = await buildApp('user');
    const res = await app.inject({ method: 'POST', url: '/api/admin/config-drift/snapshot', payload: { endpoint: 'e1' } });
    expect(res.statusCode).toBe(403);
    expect(auditAppend).not.toHaveBeenCalled();
    await app.close();
  });

  it('sans endpoint → 400', async () => {
    const { app } = await buildApp('admin');
    const res = await app.inject({ method: 'POST', url: '/api/admin/config-drift/snapshot', payload: {} });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it('admin + endpoint → ok + audit HMAC « config-drift.snapshot »', async () => {
    const { app, auditAppend } = await buildApp('admin');
    const res = await app.inject({ method: 'POST', url: '/api/admin/config-drift/snapshot', payload: { endpoint: 'e1' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, diffCount: 2 });
    expect(auditAppend).toHaveBeenCalledWith({ id: 'u1', username: 'admin' }, 'config-drift.snapshot', 'e1');
    await app.close();
  });

  it('endpoint injoignable (snapshot ko) → 422, pas d’audit', async () => {
    const { app, auditAppend } = await buildApp('admin', false);
    const res = await app.inject({ method: 'POST', url: '/api/admin/config-drift/snapshot', payload: { endpoint: 'e1' } });
    expect(res.statusCode).toBe(422);
    expect(auditAppend).not.toHaveBeenCalled();
    await app.close();
  });
});
// --- DRF-C (plan 33 vague 3) : exclusions (C2) + acceptation à l'unité (C1) -------------

describe('GET /api/config-drift — exclusions (DRF-C/C2)', () => {
  it('motifs actifs exposés (add-only) — résumé et détail', async () => {
    const auditAppend = vi.fn();
    const app = Fastify();
    app.addHook('preHandler', (req, _reply, done) => {
      (req as { authUser?: unknown }).authUser = { id: 'u1', username: 'user', role: 'user', groupIds: [] };
      done();
    });
    registerConfigDrift(app, makeCtx(auditAppend, ['vm.*.lock', 'dc.keyboard']), mockPoller(true));
    await app.ready();
    const sum = await app.inject({ method: 'GET', url: '/api/config-drift' });
    expect((sum.json() as { exclusions: string[] }).exclusions).toEqual(['vm.*.lock', 'dc.keyboard']);
    const det = await app.inject({ method: 'GET', url: '/api/config-drift?endpoint=e1' });
    expect((det.json() as { exclusions: string[] }).exclusions).toEqual(['vm.*.lock', 'dc.keyboard']);
    await app.close();
  });

  it('sans drift.json → exclusions [] (comportement pré-DRF-C)', async () => {
    const { app } = await buildApp('user');
    const res = await app.inject({ method: 'GET', url: '/api/config-drift' });
    expect((res.json() as { exclusions: string[] }).exclusions).toEqual([]);
    await app.close();
  });
});

describe('POST /api/admin/config-drift/accept (DRF-C/C1)', () => {
  it('non admin → 403', async () => {
    const { app, auditAppend } = await buildApp('user');
    const res = await app.inject({ method: 'POST', url: '/api/admin/config-drift/accept', payload: { endpoint: 'e1', paths: ['dc.keyboard'] } });
    expect(res.statusCode).toBe(403);
    expect(auditAppend).not.toHaveBeenCalled();
    await app.close();
  });

  it('sans endpoint / sans paths → 400', async () => {
    const { app } = await buildApp('admin');
    const noEp = await app.inject({ method: 'POST', url: '/api/admin/config-drift/accept', payload: { paths: ['dc.keyboard'] } });
    expect(noEp.statusCode).toBe(400);
    const noPaths = await app.inject({ method: 'POST', url: '/api/admin/config-drift/accept', payload: { endpoint: 'e1', paths: [] } });
    expect(noPaths.statusCode).toBe(400);
    const junk = await app.inject({ method: 'POST', url: '/api/admin/config-drift/accept', payload: { endpoint: 'e1', paths: [42, '', '  '] } });
    expect(junk.statusCode).toBe(400);
    await app.close();
  });

  it('admin → ok + applied/skipped + audit HMAC avec détails (chemins dédoublonnés/trimés)', async () => {
    const { app, auditAppend } = await buildApp('admin');
    const res = await app.inject({
      method: 'POST',
      url: '/api/admin/config-drift/accept',
      payload: { endpoint: 'e1', paths: [' dc.keyboard ', 'dc.keyboard', 'vm.101.cores'], comment: '  voulus  ' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { ok: boolean; applied: string[] };
    expect(body.ok).toBe(true);
    expect(body.applied).toEqual(['dc.keyboard', 'vm.101.cores']); // dédoublonnés + trimés
    expect(auditAppend).toHaveBeenCalledWith(
      { id: 'u1', username: 'admin' },
      'config-drift.accept',
      'e1',
      { paths: 2, applied: 2, skipped: 0, comment: 'voulus' },
    );
    await app.close();
  });

  it('poller ko (pas de référence) → 422, pas d’audit', async () => {
    const { app, auditAppend } = await buildApp('admin', false);
    const res = await app.inject({ method: 'POST', url: '/api/admin/config-drift/accept', payload: { endpoint: 'e1', paths: ['dc.keyboard'] } });
    expect(res.statusCode).toBe(422);
    expect(auditAppend).not.toHaveBeenCalled();
    await app.close();
  });
});
