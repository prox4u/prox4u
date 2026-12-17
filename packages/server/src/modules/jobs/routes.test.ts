import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AppContext } from '../../core/poller.js';
import { JsonTaskStore } from '../../core/task-store.js';
import { LocalArtifactStore } from '../../core/artifact-store.js';
import { registerJobs } from './routes.js';

let dir: string;

function makeCtx(over: Partial<AppContext> = {}): AppContext {
  return {
    tasks: JsonTaskStore.create(path.join(dir, 'tasks')),
    artifacts: new LocalArtifactStore(path.join(dir, 'artifacts')),
    ...over,
  } as unknown as AppContext;
}

async function makeApp(ctx: AppContext): Promise<FastifyInstance> {
  const app = Fastify();
  registerJobs(app, ctx);
  await app.ready();
  return app;
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'jobs-routes-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('GET /api/jobs (module jobs — S2.4)', () => {
  it('liste vide → { jobs: [] }', async () => {
    const app = await makeApp(makeCtx());
    const res = await app.inject({ method: 'GET', url: '/api/jobs' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ jobs: [] });
    await app.close();
  });

  it('liste + filtres status/kind/limit', async () => {
    const ctx = makeCtx();
    const store = ctx.tasks!;
    const a = store.enqueue('alpha');
    store.update(a.id, { status: 'running' });
    store.update(a.id, { status: 'succeeded' });
    store.enqueue('beta');
    const app = await makeApp(ctx);
    const all = await app.inject({ method: 'GET', url: '/api/jobs' });
    expect(all.json().jobs).toHaveLength(2);
    const queued = await app.inject({ method: 'GET', url: '/api/jobs?status=queued' });
    expect(queued.json().jobs).toHaveLength(1);
    expect(queued.json().jobs[0].kind).toBe('beta');
    const kind = await app.inject({ method: 'GET', url: '/api/jobs?kind=alpha' });
    expect(kind.json().jobs).toHaveLength(1);
    const limited = await app.inject({ method: 'GET', url: '/api/jobs?limit=1' });
    expect(limited.json().jobs).toHaveLength(1);
    await app.close();
  });

  it('store absent → 503', async () => {
    const app = await makeApp(makeCtx({ tasks: undefined }));
    const res = await app.inject({ method: 'GET', url: '/api/jobs' });
    expect(res.statusCode).toBe(503);
    await app.close();
  });
});

describe('GET /api/jobs/:id', () => {
  it('détail 200 ; inconnu → 404', async () => {
    const ctx = makeCtx();
    const t = ctx.tasks!.enqueue('k', { p: 1 }, 'admin');
    const app = await makeApp(ctx);
    const res = await app.inject({ method: 'GET', url: `/api/jobs/${t.id}` });
    expect(res.statusCode).toBe(200);
    expect(res.json().job.id).toBe(t.id);
    expect(res.json().job.params).toEqual({ p: 1 });
    const ko = await app.inject({ method: 'GET', url: '/api/jobs/inconnu' });
    expect(ko.statusCode).toBe(404);
    await app.close();
  });
});

describe('GET /api/jobs/:id/artifact', () => {
  it('télécharge l’artefact de la tâche (Content-Disposition + bytes)', async () => {
    const ctx = makeCtx();
    const t = ctx.tasks!.enqueue('influxdb.backup');
    ctx.artifacts!.put('influxdb.backup', 'backup-raw.zip', Buffer.from('ZZZ'), { taskId: t.id });
    const app = await makeApp(ctx);
    const res = await app.inject({ method: 'GET', url: `/api/jobs/${t.id}/artifact` });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-disposition']).toBe('attachment; filename="backup-raw.zip"');
    expect(res.headers['content-type']).toContain('application/zip');
    expect(res.rawPayload.equals(Buffer.from('ZZZ'))).toBe(true);
    await app.close();
  });

  it('tâche sans artefact → 404 ; tâche inconnue → 404', async () => {
    const ctx = makeCtx();
    const t = ctx.tasks!.enqueue('k');
    const app = await makeApp(ctx);
    const res = await app.inject({ method: 'GET', url: `/api/jobs/${t.id}/artifact` });
    expect(res.statusCode).toBe(404);
    const ko = await app.inject({ method: 'GET', url: '/api/jobs/inconnu/artifact' });
    expect(ko.statusCode).toBe(404);
    await app.close();
  });
});

describe('GET /api/artifacts', () => {
  it('inventaire + filtre kind ; store absent → 503', async () => {
    const ctx = makeCtx();
    ctx.artifacts!.put('alpha', 'a.csv', Buffer.from('1'));
    ctx.artifacts!.put('beta', 'b.zip', Buffer.from('2'));
    const app = await makeApp(ctx);
    const all = await app.inject({ method: 'GET', url: '/api/artifacts' });
    expect(all.json().artifacts).toHaveLength(2);
    const filtered = await app.inject({ method: 'GET', url: '/api/artifacts?kind=beta' });
    expect(filtered.json().artifacts).toHaveLength(1);
    await app.close();
    const app2 = await makeApp(makeCtx({ artifacts: undefined }));
    const ko = await app2.inject({ method: 'GET', url: '/api/artifacts' });
    expect(ko.statusCode).toBe(503);
    await app2.close();
  });
});