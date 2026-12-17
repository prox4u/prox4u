import { BUS_CHANNEL_TASK_UPDATE, type EventBus } from './bus.js';
import type { SystemTask, TaskProgress, TaskStore } from './task-store.js';

/** Callback de progression passé au handler (→ store + bus K5). */
export type TaskReport = (progress: TaskProgress) => void;

export interface TaskHandlerContext {
  task: SystemTask;
  report: TaskReport;
  /** Annulation coopérative : le handler doit surveiller `signal.aborted`. */
  signal: AbortSignal;
}

export type TaskHandler = (ctx: TaskHandlerContext) => Promise<unknown> | unknown;

export interface TaskRunnerOptions {
  /** Bus K5 — chaque transition/progression est publiée sur `task-update`. */
  bus?: EventBus;
  /**
   * Hook post-événement (audit `influxdb.task` côté INF-A, plan `07` §I2 —
   * le core ne dépend PAS du module auth). Erreurs isolées.
   */
  onTaskEvent?: (task: SystemTask) => void;
  logger?: Pick<Console, 'info' | 'warn' | 'error'>;
}

/**
 * Exécuteur de tâches système (K3 — plan `01b` §S2.2) : `register(kind,
 * handler)` + `submit(kind, params)` fire-and-forget. Le verrou
 * « une tâche à la fois » est DANS le store (TaskBusyError remonte à
 * l'appelant) ; l'exécuteur ne fait que piloter le cycle de vie
 * queued → running → succeeded|failed|cancelled et publier sur le bus.
 *
 * **K2** : `start()` n'est appelé que par `startWorkerServices` — un
 * processus `edge` ne démarre JAMAIS le runner, donc `submit` y lève.
 * Annulation : `cancel(id)` passe la tâche en `cancelled` + abort le
 * signal ; un handler déjà terminé n'est PAS écrasé.
 */
export class TaskRunner {
  private readonly handlers = new Map<string, TaskHandler>();
  private readonly controllers = new Map<string, AbortController>();
  private started = false;

  constructor(
    private readonly store: TaskStore,
    private readonly opts: TaskRunnerOptions = {},
  ) {}

  /** Enregistre le handler d'un type de tâche (doublon : écrasement). */
  register(kind: string, handler: TaskHandler): void {
    this.handlers.set(kind, handler);
  }

  /** Appelé par startWorkerServices (jamais en rôle edge). */
  start(): void {
    this.started = true;
  }

  isStarted(): boolean {
    return this.started;
  }

  /**
   * Crée la tâche (verrou store inclus) et lance son exécution en
   * fire-and-forget. Retourne la tâche `queued` immédiatement.
   * Lève `TaskBusyError` si une tâche est déjà active ; lève si le runner
   * n'est pas démarré (rôle edge — K2).
   */
  submit(kind: string, params?: unknown, actor?: string): SystemTask {
    if (!this.started) throw new Error('task runner non démarré (rôle edge ?)');
    const task = this.store.enqueue(kind, params, actor);
    void this.run(task);
    return task;
  }

  /**
   * Annule une tâche active : statut `cancelled` + abort du signal.
   * `false` si la tâche est inconnue ou déjà terminée. Le handler en cours
   * de foot n'est PAS écrasé à la fin (run() vérifie le statut courant).
   */
  cancel(id: string): boolean {
    const task = this.store.get(id);
    if (!task || (task.status !== 'queued' && task.status !== 'running')) return false;
    let cancelled: SystemTask;
    try {
      cancelled = this.store.update(id, { status: 'cancelled' });
    } catch {
      return false;
    }
    this.controllers.get(id)?.abort();
    this.controllers.delete(id);
    this.emit(cancelled);
    return true;
  }

  private async run(task: SystemTask): Promise<void> {
    const controller = new AbortController();
    this.controllers.set(task.id, controller);
    const report: TaskReport = (progress) => {
      try {
        this.emit(this.store.update(task.id, { progress }));
      } catch {
        // tâche annulée/supprimée entre-temps : la progression est perdue, sans bruit.
      }
    };
    try {
      this.emit(this.store.update(task.id, { status: 'running' }));
      const handler = this.handlers.get(task.kind);
      if (!handler) throw new Error(`aucun handler enregistré pour « ${task.kind} »`);
      const result = await handler({ task, report, signal: controller.signal });
      // Annulée pendant l'exécution → on ne touche plus au statut terminal.
      if (this.store.get(task.id)?.status === 'running') {
        this.emit(this.store.update(task.id, { status: 'succeeded', result }));
      }
    } catch (err) {
      const current = this.store.get(task.id);
      if (current && (current.status === 'running' || current.status === 'queued')) {
        this.emit(this.store.update(task.id, { status: 'failed', error: (err as Error).message }));
      }
    } finally {
      this.controllers.delete(task.id);
    }
  }

  /** Publie sur le bus (K5) + notifie le hook d'audit — erreurs isolées. */
  private emit(task: SystemTask): void {
    this.opts.bus?.publish(BUS_CHANNEL_TASK_UPDATE, {
      id: task.id,
      kind: task.kind,
      status: task.status,
      progress: task.progress ?? null,
    });
    try {
      this.opts.onTaskEvent?.(task);
    } catch (err) {
      this.opts.logger?.warn('task-runner : onTaskEvent en échec — %s', (err as Error).message);
    }
  }
}