import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { JsonTaskStore, TaskBusyError } from './task-store.js';
import { TaskRunner } from './task-runner.js';
import { MemoryBus, BUS_CHANNEL_TASK_UPDATE } from './bus.js';
import { startWorkerServices, type WorkerServices } from './worker-services.js';
import type { AppContext } from './poller.js';

function tmpDir(): string {
  return mkdtempSync(path.join(tmpdir(), 'task-runner-'));
}

function makeRunner() {
  const dir = tmpDir();
  const store = JsonTaskStore.create(dir);
  const bus = new MemoryBus();
  const events: string[] = [];
  const runner = new TaskRunner(store, { bus, onTaskEvent: (t) => events.push(`${t.kind}:${t.status}`) });
  runner.start();
  return { dir, store, bus, runner, events };
}

/** Attend qu'une condition soit vraie (poll 5 ms, plafond 1 s). */
async function waitFor(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('waitFor : condition jamais vraie');
}

describe('TaskRunner (K3 — S2.2)', () => {
  it('handler OK : queued → running → succeeded, result posé, événements bus + onTaskEvent', async () => {
    const { dir, store, runner, bus, events } = makeRunner();
    const frames: unknown[] = [];
    bus.subscribe(BUS_CHANNEL_TASK_UPDATE, (p) => frames.push(p));
    runner.register('test.ok', () => ({ done: true }));
    const task = runner.submit('test.ok', { a: 1 }, 'admin');
    expect(task.status).toBe('queued');
    await waitFor(() => store.get(task.id)?.status === 'succeeded');
    const done = store.get(task.id)!;
    expect(done.result).toEqual({ done: true });
    expect(done.startedAt).toBeTruthy();
    expect(done.finishedAt).toBeTruthy();
    // Bus : au moins running + succeeded ; hook d'audit : les deux.
    const statuses = (frames as Array<{ status: string }>).map((f) => f.status);
    expect(statuses).toContain('running');
    expect(statuses).toContain('succeeded');
    expect(events).toContain('test.ok:running');
    expect(events).toContain('test.ok:succeeded');
    rmSync(dir, { recursive: true, force: true });
  });

  it('report(progress) → store + frame bus avec la progression', async () => {
    const { dir, store, runner, bus } = makeRunner();
    const progressFrames: number[] = [];
    bus.subscribe(BUS_CHANNEL_TASK_UPDATE, (p) => {
      const f = p as { progress: { current: number } | null };
      if (f.progress) progressFrames.push(f.progress.current);
    });
    runner.register('test.progress', async ({ report }) => {
      report({ current: 1, total: 3 });
      report({ current: 2, total: 3 });
      report({ current: 3, total: 3, label: 'fin' });
      return 'fini';
    });
    const task = runner.submit('test.progress');
    await waitFor(() => store.get(task.id)?.status === 'succeeded');
    // 3 paliers reportés + la frame « succeeded » qui embarque la dernière progression.
    expect(progressFrames).toEqual([1, 2, 3, 3]);
    expect(store.get(task.id)?.progress).toEqual({ current: 3, total: 3, label: 'fin' });
    rmSync(dir, { recursive: true, force: true });
  });

  it('handler qui lève → failed + error ; verrou libéré ensuite', async () => {
    const { dir, store, runner } = makeRunner();
    runner.register('test.ko', () => {
      throw new Error('boom handler');
    });
    const task = runner.submit('test.ko');
    await waitFor(() => store.get(task.id)?.status === 'failed');
    expect(store.get(task.id)?.error).toBe('boom handler');
    // Le verrou est libéré : un nouvel enqueue passe.
    expect(store.activeTask()).toBeNull();
    rmSync(dir, { recursive: true, force: true });
  });

  it('kind sans handler → failed « aucun handler enregistré »', async () => {
    const { dir, store, runner } = makeRunner();
    const task = runner.submit('test.absent');
    await waitFor(() => store.get(task.id)?.status === 'failed');
    expect(store.get(task.id)?.error).toMatch(/aucun handler/);
    rmSync(dir, { recursive: true, force: true });
  });

  it('cancel pendant un handler lent → cancelled, le résultat tardif N’écrase pas', async () => {
    const { dir, store, runner } = makeRunner();
    const seen: { signal?: AbortSignal } = {};
    runner.register('test.slow', async ({ signal }) => {
      seen.signal = signal;
      await new Promise((r) => setTimeout(r, 100));
      return { tardif: true };
    });
    const task = runner.submit('test.slow');
    await waitFor(() => store.get(task.id)?.status === 'running');
    expect(runner.cancel(task.id)).toBe(true);
    expect(store.get(task.id)?.status).toBe('cancelled');
    expect(seen.signal?.aborted).toBe(true);
    // Le handler se termine à vide : statut conservé.
    await new Promise((r) => setTimeout(r, 150));
    expect(store.get(task.id)?.status).toBe('cancelled');
    expect(store.get(task.id)?.result).toBeUndefined();
    // cancel sur tâche terminée/inconnue → false.
    expect(runner.cancel('inconnue')).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });

  it('report() en course avec l’annulation → UN SEUL événement terminal (doublon audit, live 20.5)', async () => {
    const { dir, store, runner, events } = makeRunner();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    runner.register('test.race', async ({ report }) => {
      report({ current: 1, total: 2 });
      await gate; // tenu pendant l'annulation…
      report({ current: 2, total: 2 }); // …puis progression EN COURSE : la tâche est déjà cancelled
      return 'tardif';
    });
    const task = runner.submit('test.race');
    await waitFor(() => store.get(task.id)?.status === 'running');
    expect(runner.cancel(task.id)).toBe(true);
    release?.();
    await new Promise((r) => setTimeout(r, 120)); // laisse la course se résoudre
    // Le hook d'audit (onTaskEvent) ne voit qu'UN seul « cancelled » — le
    // report tardif est refusé par le store (terminal définitif) et absorbé
    // par report().
    expect(events.filter((e) => e === 'test.race:cancelled')).toHaveLength(1);
    // Le document terminal est intact : progression figée au dernier palier légal.
    expect(store.get(task.id)?.progress).toEqual({ current: 1, total: 2 });
    expect(store.get(task.id)?.result).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
  });

  it('submit pendant une tâche en cours → TaskBusyError (verrou store)', () => {
    const { dir, runner } = makeRunner();
    runner.register('test.lourd', () => new Promise((r) => setTimeout(r, 50)));
    runner.submit('test.lourd');
    expect(() => runner.submit('test.autre')).toThrow(TaskBusyError);
    rmSync(dir, { recursive: true, force: true });
  });

  it('K2 : runner non démarré (rôle edge) → submit lève', () => {
    const dir = tmpDir();
    const store = JsonTaskStore.create(dir);
    const runner = new TaskRunner(store);
    expect(runner.isStarted()).toBe(false);
    expect(() => runner.submit('k')).toThrow(/non démarré/);
    rmSync(dir, { recursive: true, force: true });
  });

  it('K2 : startWorkerServices edge → runner NON démarré ; all/absent → démarré', () => {
    const dir = tmpDir();
    const makeCtx = (role?: AppContext['role']): AppContext =>
      ({
        config: { mock: false },
        influx: { enabled: false },
        logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
        role,
      }) as unknown as AppContext;
    const services = () =>
      ({
        poller: { start: vi.fn() },
        consolidator: { start: vi.fn() },
        archiver: { start: vi.fn() },
        runner: new TaskRunner(JsonTaskStore.create(dir)),
      }) as unknown as WorkerServices;

    const edgeServices = services();
    startWorkerServices(makeCtx('edge'), edgeServices);
    expect(edgeServices.runner?.isStarted()).toBe(false);

    const allServices = services();
    startWorkerServices(makeCtx(undefined), allServices);
    expect(allServices.runner?.isStarted()).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  it('onTaskEvent qui lève → tâche quand même successful (erreurs isolées)', async () => {
    const dir = tmpDir();
    const store = JsonTaskStore.create(dir);
    const runner = new TaskRunner(store, {
      onTaskEvent: () => {
        throw new Error('audit cassé');
      },
    });
    runner.start();
    runner.register('test.audit', () => 'ok');
    const task = runner.submit('test.audit');
    await waitFor(() => store.get(task.id)?.status === 'succeeded');
    expect(store.get(task.id)?.result).toBe('ok');
    rmSync(dir, { recursive: true, force: true });
  });
});