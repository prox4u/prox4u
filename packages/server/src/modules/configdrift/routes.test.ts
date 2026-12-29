import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { driftEmptyState, type DriftState } from '@prox4u/shared';
import type { AppContext, Poller } from '../../core/poller.js';
import { ConfigDriftStore } from '../../core/config-drift-store.js';
import { DriftEventJournal } from '../../core/drift-event-journal.js';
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
        : id === 'e-cmp'
          ? {
              // DRF-D3 (plan 52) — fixture CÔTÉ MODÈLE pour /compare : snapshots
              // comparables (dc/firewall/backup + vm — jamais comparé).
              baselineAt: null,
              baseline: null,
              lastSnapshotAt: NOW,
              lastSnapshot: {
                categories: {
                  dc: { keyboard: 'fr' },
                  firewall: { rules: [{ pos: 1, type: 'in', action: 'ACCEPT', source: '192.168.1.0/24' }], options: { enable: 1 } },
                  backup: [{ id: '101', nodes: 'pve1' }],
                  vm: { '101': { cores: 4 } },
                },
                collectedAt: NOW,
              },
              diffs: [],
            }
          : id === 'e-rich'
            ? {
                // DRF-D1 (plan 52) — fixture riche : firstSeen/lastSeen + partial.
                // DRF-D3 — catégories du dernier snapshot enrichies (côté « other »
                // de /compare : dc modifié, règle firewall ne differant que par
                // l'IP, backup nœuds pve2, vm — jamais comparé).
                baselineAt: NOW - 7200_000,
                baseline: { categories: {}, collectedAt: NOW - 7200_000 },
                lastSnapshotAt: NOW - 60_000,
                lastSnapshot: {
                  categories: {
                    dc: { keyboard: 'en' },
                    firewall: { rules: [{ pos: 1, type: 'in', action: 'ACCEPT', source: '10.0.0.0/24' }], options: { enable: 1 } },
                    backup: [{ id: '101', nodes: 'pve2' }],
                    vm: { '101': { cores: 8 } },
                  },
                  collectedAt: NOW - 60_000,
                  partial: { categories: ['vm'], vmids: [999] },
                },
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

function makeCtx(auditAppend: ReturnType<typeof vi.fn>, exclusions: string[] = [], configDrift?: ConfigDriftStore, driftEvents?: DriftEventJournal): AppContext {
  return {
    config: {} as AppContext['config'],
    // DRF-D1 (plan 52) — « e-rich » ajouté au périmètre (fixture résumé enrichi :
    // firstSeen/lastSeen + partial). DRF-D3 — « e-cmp » ajouté (côté modèle de
    // /compare). e1/e2 inchangés (tests legacy).
    endpoints: [{ id: 'e1', name: 'E1' }, { id: 'e2', name: 'E2' }, { id: 'e-rich', name: 'Rich' }, { id: 'e-cmp', name: 'Cmp' }],
    logger,
    configDrift,
    driftEvents,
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
  // DRF-D3 (plan 52) — store templates RÉEL en dossier temporaire (pattern
  // tests maintenance) ; isolé par buildApp (pas de fuite entre tests).
  // DRF-E1 — journal d'événements RÉEL (même dossier — layout production).
  const dir = mkdtempSync(path.join(tmpdir(), 'config-drift-routes-'));
  const configDrift = new ConfigDriftStore(dir, logger);
  const driftEvents = new DriftEventJournal(dir, logger);
  const app = Fastify();
  app.addHook('preHandler', (req, _reply, done) => {
    if (role) (req as { authUser?: unknown }).authUser = { id: 'u1', username: role, role, groupIds: [] };
    done();
  });
  registerConfigDrift(app, makeCtx(auditAppend, [], configDrift, driftEvents), mockPoller(resetOk));
  await app.ready();
  return { app, auditAppend, dir, driftEvents };
}

describe('GET /api/config-drift', () => {
  it('sans paramètre → résumé par endpoint (hasBaseline, diffCount)', async () => {
    const { app } = await buildApp('user');
    const res = await app.inject({ method: 'GET', url: '/api/config-drift' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { endpoints: Array<{ endpointId: string; hasBaseline: boolean; diffCount: number }>; categories: string[] };
    expect(body.endpoints).toHaveLength(4); // e1, e2, e-rich (DRF-D1), e-cmp (DRF-D3)
    expect(body.endpoints[0]).toMatchObject({ endpointId: 'e1', hasBaseline: true, diffCount: 2 });
    expect(body.endpoints[1]).toMatchObject({ endpointId: 'e2', hasBaseline: false, diffCount: 0 });
    expect(body.categories).toHaveLength(17);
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

// --- DRF-D3 (plan 52 — spec 11 §D-3) : cohérence inter-clusters

describe('GET /api/config-drift/compare (DRF-D3, plan 52)', () => {
  it('sans model/other → 400 ; endpoint inconnu (modèle ou autre) → 404', async () => {
    const { app } = await buildApp('user');
    const missing = await app.inject({ method: 'GET', url: '/api/config-drift/compare' });
    expect(missing.statusCode).toBe(400);
    const unknownOther = await app.inject({ method: 'GET', url: '/api/config-drift/compare?model=e-cmp&other=nope' });
    expect(unknownOther.statusCode).toBe(404);
    const unknownModel = await app.inject({ method: 'GET', url: '/api/config-drift/compare?model=nope&other=e-rich' });
    expect(unknownModel.statusCode).toBe(404);
    await app.close();
  });

  it('e-cmp → e-rich : diffs calculés côté serveur, vm JAMAIS comparé, IPs filtrées par défaut', async () => {
    const { app } = await buildApp('user');
    const res = await app.inject({ method: 'GET', url: '/api/config-drift/compare?model=e-cmp&other=e-rich' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      model: string;
      other: string;
      categories: string[];
      diffs: Array<{ path: string; category: string; before: string; after: string }>;
      partial: { model: string[]; other: string[] };
    };
    expect(body.model).toBe('e-cmp');
    expect(body.other).toBe('e-rich');
    // D4 — liste blanche IMPOSÉE serveur.
    expect(body.categories).toEqual(['dc', 'firewall', 'backup', 'acl', 'storage']);
    // dc.keyboard (fr→en) + backup[101].nodes (pve1→pve2) ; la règle firewall
    // ne diffère que par son IP (filtrée par l'ignore PAR DÉFAUT) ; vm exclu.
    expect(body.diffs).toHaveLength(2);
    expect(body.diffs.map((d) => d.path).sort()).toEqual(['backup[101].nodes', 'dc.keyboard']);
    expect(body.diffs.find((d) => d.path === 'dc.keyboard')).toMatchObject({ op: 'changed', before: 'fr', after: 'en', category: 'dc' });
    expect(body.diffs.find((d) => d.path === 'backup[101].nodes')).toMatchObject({ before: 'pve1', after: 'pve2' });
    expect(body.partial).toEqual({ model: [], other: ['vm'] });
    // Les snapshots bruts ne sortent PAS de l'API.
    expect('snapshot' in body).toBe(false);
    await app.close();
  });

  it('ignore (cumulé au défaut) : pve\\d+ filtre le diff backup → 1 écart', async () => {
    const { app } = await buildApp('user');
    const res = await app.inject({
      method: 'GET',
      url: `/api/config-drift/compare?model=e-cmp&other=e-rich&ignore=${encodeURIComponent('pve\\d+')}`,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { diffs: Array<{ path: string }> };
    expect(body.diffs).toHaveLength(1);
    expect(body.diffs[0].path).toBe('dc.keyboard');
    await app.close();
  });

  it('endpoint sans snapshot → 422 (modèle ou autre) ; tpl: inconnu → 404 ; tpl: nom invalide → 400', async () => {
    const { app } = await buildApp('user');
    const noSnapModel = await app.inject({ method: 'GET', url: '/api/config-drift/compare?model=e2&other=e-rich' });
    expect(noSnapModel.statusCode).toBe(422);
    const noSnapOther = await app.inject({ method: 'GET', url: '/api/config-drift/compare?model=e-cmp&other=e2' });
    expect(noSnapOther.statusCode).toBe(422);
    const unknownTpl = await app.inject({ method: 'GET', url: '/api/config-drift/compare?model=tpl:absent&other=e-rich' });
    expect(unknownTpl.statusCode).toBe(404);
    const badTplName = await app.inject({ method: 'GET', url: '/api/config-drift/compare?model=tpl:..%2Fx&other=e-rich' });
    expect(badTplName.statusCode).toBe(400);
    await app.close();
  });
});

describe('templates de cohérence (DRF-D3, plan 52)', () => {
  it('GET liste → vide au départ', async () => {
    const { app } = await buildApp('user');
    const res = await app.inject({ method: 'GET', url: '/api/config-drift/templates' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ templates: [] });
    await app.close();
  });

  it('POST : non-admin → 403 ; nom invalide / endpoint inconnu / sans snapshot → 4xx, pas d’audit', async () => {
    const { app, auditAppend } = await buildApp('user');
    const forb = await app.inject({ method: 'POST', url: '/api/admin/config-drift/templates', payload: { name: 'ref', endpoint: 'e-cmp' } });
    expect(forb.statusCode).toBe(403);
    expect(auditAppend).not.toHaveBeenCalled();
    await app.close();

    const a = await buildApp('admin');
    const badName = await a.app.inject({ method: 'POST', url: '/api/admin/config-drift/templates', payload: { name: '../evil', endpoint: 'e-cmp' } });
    expect(badName.statusCode).toBe(400);
    const unknownEp = await a.app.inject({ method: 'POST', url: '/api/admin/config-drift/templates', payload: { name: 'ref', endpoint: 'nope' } });
    expect(unknownEp.statusCode).toBe(404);
    const noSnap = await a.app.inject({ method: 'POST', url: '/api/admin/config-drift/templates', payload: { name: 'ref', endpoint: 'e2' } });
    expect(noSnap.statusCode).toBe(422);
    expect(a.auditAppend).not.toHaveBeenCalled();
    await a.app.close();
  });

  it('round-trip complet : POST admin (audit) → liste (métadonnées) → compare tpl: → DELETE user 403 / admin ok (audit) / re-delete 404', async () => {
    const { app, auditAppend } = await buildApp('admin');
    const created = await app.inject({ method: 'POST', url: '/api/admin/config-drift/templates', payload: { name: 'ref-2026', endpoint: 'e-cmp' } });
    expect(created.statusCode).toBe(200);
    expect(created.json()).toMatchObject({ ok: true, name: 'ref-2026' });
    expect(auditAppend).toHaveBeenCalledWith({ id: 'u1', username: 'admin' }, 'config-drift.template.create', 'ref-2026', { endpoint: 'e-cmp' });

    // Liste : MÉTADONNÉES seules (le snapshot ne sort pas de l'API).
    const list = await app.inject({ method: 'GET', url: '/api/config-drift/templates' });
    const listBody = list.json() as { templates: Array<Record<string, unknown>> };
    expect(listBody.templates).toHaveLength(1);
    expect(listBody.templates[0]).toMatchObject({ name: 'ref-2026', endpointId: 'e-cmp' });
    expect('snapshot' in (listBody.templates[0] as object)).toBe(false);

    // Comparaison sur le modèle — même résultat que le snapshot live de e-cmp.
    const cmp = await app.inject({ method: 'GET', url: '/api/config-drift/compare?model=tpl:ref-2026&other=e-rich' });
    expect(cmp.statusCode).toBe(200);
    const cmpBody = cmp.json() as { diffs: Array<{ path: string }> };
    expect(cmpBody.diffs).toHaveLength(2);

    // Suppression : user → 403 ; admin → ok + audit ; re-delete → 404.
    const u = await buildApp('user');
    const delForb = await u.app.inject({ method: 'DELETE', url: '/api/admin/config-drift/templates/ref-2026' });
    expect(delForb.statusCode).toBe(403);
    await u.app.close();
    const del = await app.inject({ method: 'DELETE', url: '/api/admin/config-drift/templates/ref-2026' });
    expect(del.statusCode).toBe(200);
    expect(auditAppend).toHaveBeenCalledWith({ id: 'u1', username: 'admin' }, 'config-drift.template.delete', 'ref-2026');
    const del404 = await app.inject({ method: 'DELETE', url: '/api/admin/config-drift/templates/ref-2026' });
    expect(del404.statusCode).toBe(404);
    const after = await app.inject({ method: 'GET', url: '/api/config-drift/templates' });
    expect((after.json() as { templates: unknown[] }).templates).toHaveLength(0);
    await app.close();
  });
});

describe('GET /api/config-drift/events (DRF-E1, plan 52)', () => {
  it('journal semé → liste DESC (tous endpoints) + filtres endpoint/type/q/période/limit', async () => {
    const { app, driftEvents } = await buildApp('user');
    driftEvents.append('e1', [
      { t: NOW - 4000, endpointId: 'e1', type: 'appeared', path: 'dc.keyboard', category: 'dc', op: 'changed', before: 'fr', after: 'en' },
      { t: NOW - 3000, endpointId: 'e1', type: 'accepted', path: 'dc.keyboard', category: 'dc', author: 'admin', comment: 'voulu' },
    ]);
    driftEvents.append('e2', [
      { t: NOW - 2000, endpointId: 'e2', type: 'resolved', path: 'storage[nfs1].content', category: 'storage' },
    ]);

    // Tous endpoints — tri DESC (le plus récent d'abord).
    const all = (await app.inject({ method: 'GET', url: '/api/config-drift/events' })).json() as {
      events: Array<{ type: string; endpointId: string; t: number }>;
    };
    expect(all.events).toHaveLength(3);
    expect(all.events.map((e) => e.t)).toEqual([NOW - 2000, NOW - 3000, NOW - 4000]);

    // Filtre endpoint.
    const byEp = (await app.inject({ method: 'GET', url: '/api/config-drift/events?endpoint=e1' })).json() as { events: unknown[] };
    expect(byEp.events).toHaveLength(2);

    // Filtre type.
    const byType = (await app.inject({ method: 'GET', url: '/api/config-drift/events?type=accepted' })).json() as {
      events: Array<{ type: string; author?: string }>;
    };
    expect(byType.events).toHaveLength(1);
    expect(byType.events[0]).toMatchObject({ type: 'accepted', author: 'admin' });

    // Filtre chemin (sous-chaîne, insensible à la casse).
    const byQ = (await app.inject({ method: 'GET', url: '/api/config-drift/events?q=STORAGE' })).json() as { events: unknown[] };
    expect(byQ.events).toHaveLength(1);

    // Période from/to (bornes incluses).
    const byRange = (await app.inject({ method: 'GET', url: `/api/config-drift/events?from=${NOW - 3500}&to=${NOW - 2500}` })).json() as { events: unknown[] };
    expect(byRange.events).toHaveLength(1);

    // Limite (les plus récents).
    const byLimit = (await app.inject({ method: 'GET', url: '/api/config-drift/events?limit=2' })).json() as { events: unknown[] };
    expect(byLimit.events).toHaveLength(2);

    await app.close();
  });

  it('type invalide ignoré (pas de filtre) ; endpoint sans journal → [] ; limit bornée à 1000', async () => {
    const { app, driftEvents } = await buildApp('user');
    driftEvents.append('e1', [
      { t: NOW - 2000, endpointId: 'e1', type: 'appeared', path: 'a', category: 'dc' },
      { t: NOW - 1000, endpointId: 'e1', type: 'resolved', path: 'b', category: 'dc' },
    ]);
    const bad = (await app.inject({ method: 'GET', url: '/api/config-drift/events?type=inconnu' })).json() as { events: unknown[] };
    expect(bad.events).toHaveLength(2); // type invalide → pas de filtre
    const empty = (await app.inject({ method: 'GET', url: '/api/config-drift/events?endpoint=inconnu' })).json() as { events: unknown[] };
    expect(empty.events).toHaveLength(0);
    const huge = await app.inject({ method: 'GET', url: '/api/config-drift/events?limit=99999' });
    expect(huge.statusCode).toBe(200); // bornée (pas de crash)
    await app.close();
  });
});

describe('plan 71 (DRF-V2/E1) — GET /snapshots + /history-diff', () => {
  /** Sème l'historique borné d'un endpoint directement dans le store (fichier). */
  function seedHistory(dir: string, endpointId: string, snaps: Array<{ takenAt: number; keyboard: string }>): void {
    const mk = (t: number, keyboard: string) => ({ collectedAt: t, categories: { dc: { keyboard } } });
    const list = snaps.map((s) => mk(s.takenAt, s.keyboard));
    writeFileSync(
      path.join(dir, `${endpointId}.json`),
      JSON.stringify({
        baselineAt: list[0]!.collectedAt,
        baseline: list[0]!,
        lastSnapshotAt: list[list.length - 1]!.collectedAt,
        lastSnapshot: list[list.length - 1]!,
        diffs: [],
        snapshots: list,
      }),
      { mode: 0o600 },
    );
  }

  it('GET /snapshots → métadonnées takenAt (jamais les catégories) ; endpoint absent → 400', async () => {
    const { app, dir } = await buildApp('user');
    seedHistory(dir, 'e-hist', [
      { takenAt: 1000, keyboard: 'fr' },
      { takenAt: 2000, keyboard: 'fr' },
      { takenAt: 3000, keyboard: 'en' },
    ]);
    const res = await app.inject({ method: 'GET', url: '/api/config-drift/snapshots?endpoint=e-hist' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { endpointId: string; snapshots: Array<{ takenAt: number }>; max: number };
    expect(body.endpointId).toBe('e-hist');
    expect(body.snapshots.map((s) => s.takenAt)).toEqual([1000, 2000, 3000]);
    expect(body.max).toBe(30);
    expect(JSON.stringify(body)).not.toContain('keyboard'); // catégories JAMAIS sorties
    const noEp = await app.inject({ method: 'GET', url: '/api/config-drift/snapshots' });
    expect(noEp.statusCode).toBe(400);
    await app.close();
  });

  it('GET /history-diff → diff serveur from→to ; takenAt inconnu → 400 ; <2 snapshots → 422', async () => {
    const { app, dir } = await buildApp('user');
    seedHistory(dir, 'e-hist', [
      { takenAt: 1000, keyboard: 'fr' },
      { takenAt: 2000, keyboard: 'fr' },
      { takenAt: 3000, keyboard: 'en' },
    ]);
    const res = await app.inject({ method: 'GET', url: '/api/config-drift/history-diff?endpoint=e-hist&from=2000&to=3000' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { endpointId: string; from: number; to: number; diffs: Array<{ path: string; op: string; before: string; after: string }> };
    expect(body.diffs).toEqual([
      expect.objectContaining({ path: 'dc.keyboard', op: 'changed', before: 'fr', after: 'en' }),
    ]);
    // Identiques → pas de diff.
    const same = await app.inject({ method: 'GET', url: '/api/config-drift/history-diff?endpoint=e-hist&from=1000&to=2000' });
    expect((same.json() as { diffs: unknown[] }).diffs).toHaveLength(0);
    // takenAt inconnu → 400.
    const unknown = await app.inject({ method: 'GET', url: '/api/config-drift/history-diff?endpoint=e-hist&from=1000&to=9999' });
    expect(unknown.statusCode).toBe(400);
    // Paramètres absents → 400.
    const missing = await app.inject({ method: 'GET', url: '/api/config-drift/history-diff?endpoint=e-hist&from=1000' });
    expect(missing.statusCode).toBe(400);
    // Endpoint sans historique (<2) → 422.
    const none = await app.inject({ method: 'GET', url: '/api/config-drift/history-diff?endpoint=e2&from=1&to=2' });
    expect(none.statusCode).toBe(422);
    await app.close();
  });
});
