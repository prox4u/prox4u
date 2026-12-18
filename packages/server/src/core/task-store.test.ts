import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { JsonTaskStore, TaskBusyError } from './task-store.js';

function tmpDir(): string {
  return mkdtempSync(path.join(tmpdir(), 'task-store-'));
}

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

/** Termine une tâche proprement (queued → running → succeeded) — transitions légales. */
function succeed(store: JsonTaskStore, id: string): void {
  store.update(id, { status: 'running' });
  store.update(id, { status: 'succeeded' });
}

describe('JsonTaskStore (K3 — S2.1)', () => {
  it('enqueue → tâche queued ; get/list la retrouvent (tri desc)', () => {
    const dir = tmpDir();
    const store = JsonTaskStore.create(dir, logger);
    const t1 = store.enqueue('a.first', { x: 1 }, 'admin');
    expect(t1.status).toBe('queued');
    expect(t1.kind).toBe('a.first');
    expect(t1.params).toEqual({ x: 1 });
    expect(t1.actor).toBe('admin');
    expect(t1.createdAt).toBeTruthy();
    expect(store.get(t1.id)?.id).toBe(t1.id);
    expect(store.get('inconnu')).toBeNull();
    rmSync(dir, { recursive: true, force: true });
  });

  it('VERROU « une seule tâche active » : 2e enqueue pendant queued/running → TaskBusyError', () => {
    const dir = tmpDir();
    const store = JsonTaskStore.create(dir, logger);
    store.enqueue('lourde');
    expect(() => store.enqueue('autre')).toThrow(TaskBusyError);
    // Une fois terminée, un nouvel enqueue passe.
    const active = store.activeTask()!;
    store.update(active.id, { status: 'running' });
    expect(() => store.enqueue('autre')).toThrow(TaskBusyError);
    store.update(active.id, { status: 'succeeded' });
    expect(store.activeTask()).toBeNull();
    expect(store.enqueue('autre').status).toBe('queued');
    rmSync(dir, { recursive: true, force: true });
  });

  it('transitions légales : queued→running (startedAt posé)→succeeded (finishedAt posé)', () => {
    const dir = tmpDir();
    const store = JsonTaskStore.create(dir, logger);
    const t = store.enqueue('k');
    expect(store.update(t.id, { status: 'running' }).startedAt).toBeTruthy();
    const done = store.update(t.id, { status: 'succeeded', result: { ok: true } });
    expect(done.finishedAt).toBeTruthy();
    expect(done.result).toEqual({ ok: true });
    rmSync(dir, { recursive: true, force: true });
  });

  it('transitions INTERDITES : terminal définitif, queued→succeeded interdit', () => {
    const dir = tmpDir();
    const store = JsonTaskStore.create(dir, logger);
    const t = store.enqueue('k');
    expect(() => store.update(t.id, { status: 'succeeded' })).toThrow(/transition interdite/);
    store.update(t.id, { status: 'running' });
    store.update(t.id, { status: 'failed', error: 'boom' });
    expect(() => store.update(t.id, { status: 'running' })).toThrow(/transition interdite/);
    expect(() => store.update('inconnue', { status: 'running' })).toThrow(/inconnue/);
    rmSync(dir, { recursive: true, force: true });
  });

  it('patch REFUSÉ sur tâche terminée : progression/résultat/erreur/même statut (bug doublon audit 20.5)', () => {
    const dir = tmpDir();
    const store = JsonTaskStore.create(dir, logger);
    const t = store.enqueue('k');
    store.update(t.id, { status: 'running' });
    store.update(t.id, { status: 'succeeded', result: { ok: true } });
    // Un patch SANS changement de statut passait auparavant silencieusement
    // (report() de progression en course avec une annulation → tâche terminée
    // ré-émise → doublon d'audit). Désormais : levée, absorbée par report().
    expect(() => store.update(t.id, { progress: { current: 1, total: 2 } })).toThrow(/déjà terminée/);
    expect(() => store.update(t.id, { result: { nope: true } })).toThrow(/déjà terminée/);
    expect(() => store.update(t.id, { error: 'trop tard' })).toThrow(/déjà terminée/);
    expect(() => store.update(t.id, { status: 'succeeded' })).toThrow(/déjà terminée/);
    // Le document terminal est INTACT (ni écriture, ni corruption) :
    const after = store.get(t.id)!;
    expect(after.status).toBe('succeeded');
    expect(after.progress).toBeUndefined();
    expect(after.result).toEqual({ ok: true });
    rmSync(dir, { recursive: true, force: true });
  });

  it('K10 : markInterruptedOnBoot — queued/running → failed « interrompue » ; terminées intactes', () => {
    const dir = tmpDir();
    const store = JsonTaskStore.create(dir, logger);
    const a = store.enqueue('k');
    store.update(a.id, { status: 'running' });
    succeed(store, a.id); // terminée : survit au boot
    // La tâche active (queued) simule un crash :
    const b = store.enqueue('k2');
    expect(b.status).toBe('queued');

    const store2 = JsonTaskStore.create(dir, logger); // rechargement depuis disque
    expect(store2.get(a.id)?.status).toBe('succeeded');
    const n = store2.markInterruptedOnBoot();
    expect(n).toBe(1);
    const rebooted = store2.get(b.id)!;
    expect(rebooted.status).toBe('failed');
    expect(rebooted.error).toBe('interrompue par un redémarrage du serveur');
    expect(rebooted.finishedAt).toBeTruthy();
    rmSync(dir, { recursive: true, force: true });
  });

  it('prune : supprime les terminées > maxAge ; retourne les IDs (cascade artefacts)', () => {
    const dir = tmpDir();
    const store = JsonTaskStore.create(dir, logger);
    const old = store.enqueue('k');
    succeed(store, old.id);
    // On fabule une fin vieux de 8 jours en réécrivant le document.
    const doc = store['docs'];
    doc.putDoc(old.id, { ...store.get(old.id)!, finishedAt: new Date(Date.now() - 8 * 86_400_000).toISOString() });
    const store2 = JsonTaskStore.create(dir, logger);
    const removed = store2.prune();
    expect(removed).toContain(old.id);
    expect(store2.get(old.id)).toBeNull();
    rmSync(dir, { recursive: true, force: true });
  });

  it('prune : quota keep — les plus anciennes au-delà du quota partent', () => {
    const dir = tmpDir();
    const store = JsonTaskStore.create(dir, logger);
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const t = store.enqueue('k');
      succeed(store, t.id);
      // finishedAt échelonné (1 s par tâche) → ordre de purge déterministe.
      store['docs'].putDoc(t.id, {
        ...store.get(t.id)!,
        finishedAt: new Date(Date.now() - (5 - i) * 1000).toISOString(),
      });
      ids.push(t.id);
    }
    const store2 = JsonTaskStore.create(dir, logger);
    const removed = store2.prune(2); // quota 2 → 3 plus anciennes supprimées
    expect(removed).toEqual([ids[0], ids[1], ids[2]]);
    expect(store2.list()).toHaveLength(2);
    rmSync(dir, { recursive: true, force: true });
  });

  it('list : filtres status/kind + limit', () => {
    const dir = tmpDir();
    const store = JsonTaskStore.create(dir, logger);
    const a = store.enqueue('alpha');
    succeed(store, a.id);
    const b = store.enqueue('beta');
    succeed(store, b.id);
    store.enqueue('gamma'); // reste queued
    expect(store.list({ status: 'queued' })).toHaveLength(1);
    expect(store.list({ kind: 'beta' })).toHaveLength(1);
    expect(store.list()).toHaveLength(3);
    expect(store.list({ limit: 2 })).toHaveLength(2);
    rmSync(dir, { recursive: true, force: true });
  });
});