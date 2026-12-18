import { randomUUID } from 'node:crypto';
import { JsonDocStore, type DocumentStore } from './doc-store.js';

/**
 * Store de tâches système (règle **K3**, `01-chevauchements-transverses.md` §1) :
 * les actions LONGUES (sauvegarde/restauration InfluxDB, exports volumineux,
 * simulations…) sont des tâches persistées — jamais un calcul dans la route.
 *
 * Implémentation mono-instance : `JsonTaskStore` au-dessus de `JsonDocStore`
 * (K1 — un document par tâche, dossier dédié, écritures atomiques). En
 * Kubernetes (Lot 2) : table SQLite derrière la MÊME interface.
 *
 * Invariants (exigence INF-A, plan `07` §I2) :
 * - **UNE seule tâche active (queued/running) à la fois** — verrou DANS le
 *   store (`enqueue` lève `TaskBusyError`), pas dans l'appelant ;
 * - transitions de statut contrôlées (table `ALLOWED`) — un statut terminal
 *   est définitif ;
 * - **K10** : `markInterruptedOnBoot()` — toute tâche active retrouvée sur
 *   disque devient `failed` (« interrompue par un redémarrage ») ;
 * - `prune()` : rétention bornée (défaut 200 tâches terminées / 7 jours).
 *
 * Le terme interne est « tâche » ; les routes d'exposition sont `/api/jobs`
 * (le plan `01b` §S2.4 — `GET /api/tasks` est déjà pris par le taskcenter PVE).
 */
export type TaskStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface TaskProgress {
  current: number;
  total: number;
  label?: string;
}

export interface SystemTask {
  id: string;
  /** Type de tâche (ex. `influxdb.backup`, `inventory.export`) — enregistré auprès du TaskRunner. */
  kind: string;
  status: TaskStatus;
  /** ISO 8601. */
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  progress?: TaskProgress;
  /** Paramètres de la tâche (JSON libre — validé par le handler). */
  params?: unknown;
  /** Résultat du handler (JSON libre). */
  result?: unknown;
  /** Message d'erreur (statut failed/cancelled). */
  error?: string;
  /** Utilisateur à l'origine de la tâche (optionnel). */
  actor?: string;
}

/** Champs modifiables via `update` (les timestamps sont gérés par le store). */
export interface TaskPatch {
  status?: TaskStatus;
  progress?: TaskProgress;
  result?: unknown;
  error?: string;
}

export interface TaskListFilter {
  status?: TaskStatus;
  kind?: string;
  /** Défaut 100, plafond 1000 (appliqué par l'appelant ou le store). */
  limit?: number;
}

/** Lever par `enqueue` quand une tâche est déjà active (verrou K3/INF-A). */
export class TaskBusyError extends Error {
  constructor(readonly active: SystemTask) {
    super(`une tâche est déjà en cours : ${active.kind} (${active.id})`);
    this.name = 'TaskBusyError';
  }
}

/** Transitions de statut LEGALES — un statut terminal (succeeded/failed/cancelled) est définitif. */
const ALLOWED: Record<TaskStatus, TaskStatus[]> = {
  queued: ['running', 'failed', 'cancelled'],
  running: ['succeeded', 'failed', 'cancelled'],
  succeeded: [],
  failed: [],
  cancelled: [],
};

export const TERMINAL_STATUSES: readonly TaskStatus[] = ['succeeded', 'failed', 'cancelled'];

export interface TaskStore {
  /**
   * Crée une tâche `queued`. Lève `TaskBusyError` si une tâche est déjà
   * active (verrou « une seule tâche lourde à la fois », INF-A).
   */
  enqueue(kind: string, params?: unknown, actor?: string): SystemTask;
  get(id: string): SystemTask | null;
  /** Triées de la plus récente à la plus ancienne. */
  list(filter?: TaskListFilter): SystemTask[];
  /**
   * Applique un patch. Si `status` est présent, la transition doit être
   * légale (sinon `Error`). `startedAt` est posé au passage en `running`,
   * `finishedAt` au passage terminal. Lève si la tâche est inconnue.
   */
  update(id: string, patch: TaskPatch): SystemTask;
  /** La tâche active (queued/running), ou null. */
  activeTask(): SystemTask | null;
  /**
   * K10 : au démarrage, toute tâche active (queued/running) retrouvée sur
   * disque passe à `failed` (« interrompue par un redémarrage »).
   * Retourne le nombre de tâches marquées.
   */
  markInterruptedOnBoot(): number;
  /**
   * Rétention : supprime les tâches TERMINÉES vieilles de plus de `maxAgeMs`
   * (défaut 7 j), puis les plus anciennes au-delà de `keep` (défaut 200).
   * Retourne les IDs supprimés (pour cascade d'artefacts, K4).
   */
  prune(keep?: number, maxAgeMs?: number): string[];
}

/** Défauts de rétention (bornes disque — plan 01b §S2.1). */
export const PRUNE_DEFAULT_KEEP = 200;
export const PRUNE_DEFAULT_MAX_AGE_MS = 7 * 24 * 3_600_000;

type Logger = Pick<Console, 'info' | 'warn' | 'error'>;

/**
 * Implémentation JSON mono-instance : un document par tâche (clé = id) dans
 * le dossier dédié (ex. `data/tasks/`). Cache mémoire chargé au boot —
 * mono-instance, pas de concurrent de fichier (le Lot 2 k8s passera à
 * SQLite avec writer unique = worker).
 */
export class JsonTaskStore implements TaskStore {
  private readonly tasks = new Map<string, SystemTask>();

  constructor(
    private readonly docs: JsonDocStore,
    private readonly logger?: Logger,
  ) {
    for (const key of docs.listKeys()) {
      const task = docs.getDoc<SystemTask>(key);
      if (task && typeof task.id === 'string') this.tasks.set(task.id, task);
    }
  }

  /** Fabrique pratique : dossier dédié + JsonDocStore interne. */
  static create(dir: string, logger?: Logger): JsonTaskStore {
    return new JsonTaskStore(new JsonDocStore(dir, logger), logger);
  }

  private persist(task: SystemTask): void {
    this.docs.putDoc(task.id, task);
  }

  enqueue(kind: string, params?: unknown, actor?: string): SystemTask {
    const active = this.activeTask();
    if (active) throw new TaskBusyError(active);
    const now = new Date().toISOString();
    const task: SystemTask = { id: randomUUID(), kind, status: 'queued', createdAt: now, params, actor };
    this.tasks.set(task.id, task);
    this.persist(task);
    // Snapshot : l'appelant voit « queued » même si run() mutate l'objet en mémoire.
    return { ...task };
  }

  get(id: string): SystemTask | null {
    return this.tasks.get(id) ?? null;
  }

  list(filter?: TaskListFilter): SystemTask[] {
    let rows = [...this.tasks.values()];
    if (filter?.status) rows = rows.filter((t) => t.status === filter.status);
    if (filter?.kind) rows = rows.filter((t) => t.kind === filter.kind);
    rows.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
    const limit = Math.min(Math.max(1, filter?.limit ?? 100), 1000);
    return rows.slice(0, limit);
  }

  update(id: string, patch: TaskPatch): SystemTask {
    const task = this.tasks.get(id);
    if (!task) throw new Error(`tâche inconnue : ${id}`);
    if (TERMINAL_STATUSES.includes(task.status)) {
      // Invariant « un statut terminal est définitif » (plan 01b §S2.1) : AUCUN
      // patch ne passe — ni changement de statut, ni MÊME statut, ni
      // progression/résultat/erreur. Constat live 20.5 : un report() de
      // progression en course avec une annulation émettait la tâche déjà
      // terminée → doublon d'audit `influxdb.task` (le catch de report() dans
      // TaskRunner est conçu pour absorber cette levée « sans bruit »).
      if (patch.status !== undefined && patch.status !== task.status) {
        throw new Error(`transition interdite : ${task.status} → ${patch.status} (tâche ${id})`);
      }
      throw new Error(`tâche déjà terminée (${task.status}) — patch refusé (tâche ${id})`);
    }
    if (patch.status !== undefined && patch.status !== task.status) {
      if (!ALLOWED[task.status].includes(patch.status)) {
        throw new Error(`transition interdite : ${task.status} → ${patch.status} (tâche ${id})`);
      }
      task.status = patch.status;
      if (patch.status === 'running' && !task.startedAt) task.startedAt = new Date().toISOString();
      if (TERMINAL_STATUSES.includes(patch.status)) task.finishedAt = new Date().toISOString();
    }
    if (patch.progress !== undefined) task.progress = patch.progress;
    if (patch.result !== undefined) task.result = patch.result;
    if (patch.error !== undefined) task.error = patch.error;
    this.persist(task);
    return task;
  }

  activeTask(): SystemTask | null {
    for (const t of this.tasks.values()) {
      if (t.status === 'queued' || t.status === 'running') return t;
    }
    return null;
  }

  markInterruptedOnBoot(): number {
    let n = 0;
    for (const t of [...this.tasks.values()]) {
      if (t.status !== 'queued' && t.status !== 'running') continue;
      this.update(t.id, { status: 'failed', error: 'interrompue par un redémarrage du serveur' });
      n += 1;
    }
    if (n > 0) this.logger?.warn(`task-store : ${n} tâche(s) interrompue(s) par un redémarrage (K10)`);
    return n;
  }

  prune(keep = PRUNE_DEFAULT_KEEP, maxAgeMs = PRUNE_DEFAULT_MAX_AGE_MS): string[] {
    const cutoff = Date.now() - maxAgeMs;
    const terminal = [...this.tasks.values()]
      .filter((t) => TERMINAL_STATUSES.includes(t.status))
      .sort((a, b) => ((a.finishedAt ?? a.createdAt) < (b.finishedAt ?? b.createdAt) ? -1 : 1));
    const removed: string[] = [];
    for (const t of terminal) {
      const end = Date.parse(t.finishedAt ?? t.createdAt);
      if (Number.isNaN(end) || end >= cutoff) continue; // assez récente : conservée (mais comptée ci-dessous)
      this.tasks.delete(t.id);
      this.docs.deleteDoc(t.id);
      removed.push(t.id);
    }
    // Au-delà du quota `keep` : on retire les plus anciennes des restantes.
    const excess = terminal.length - removed.length - keep;
    if (excess > 0) {
      const oldestFirst = terminal
        .filter((t) => !removed.includes(t.id))
        .sort((a, b) => ((a.finishedAt ?? a.createdAt) > (b.finishedAt ?? b.createdAt) ? 1 : -1));
      for (const t of oldestFirst.slice(0, excess)) {
        this.tasks.delete(t.id);
        this.docs.deleteDoc(t.id);
        removed.push(t.id);
      }
    }
    return removed;
  }
}

/** Re-export pratique pour les tests/câblage. */
export type { DocumentStore };