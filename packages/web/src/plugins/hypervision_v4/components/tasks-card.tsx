import { useTranslation } from 'react-i18next';
import type { TasksResponse, TaskRow } from '../../../core/api/apiClient';

/**
 * Widgets « Recent tasks » / « Last migrations » de la vue d'ensemble v4
 * (piste C2, GitHub #53) — vignettes lecture du task center : les N dernières
 * tâches (fenêtre 24 h, source /api/tasks) avec badge statut, et les N
 * dernières MIGRATIONS (types contenant `migrate`).
 *
 * Le détail complet (filtres, fenêtre, recherche) vit sur la page /tasks.
 */

function fmtTime(unixSec: number): string {
  return new Date(unixSec * 1000).toLocaleString(undefined, { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function StatusBadge({ task }: { task: TaskRow }) {
  const { t } = useTranslation();
  if (task.endtime == null) {
    return <span className="shrink-0 rounded border border-primary/40 bg-primary/10 px-1 text-[10px] text-primary">{t('tasks.status.running')}</span>;
  }
  if (task.status === 'OK') {
    return <span className="shrink-0 rounded border border-ok/40 bg-ok/10 px-1 text-[10px] text-ok">{t('tasks.status.ok')}</span>;
  }
  return (
    <span className="max-w-[10rem] shrink-0 truncate rounded border border-crit/40 bg-crit/10 px-1 text-[10px] text-crit" title={task.status}>
      {t('tasks.status.failed')}
    </span>
  );
}

function TaskListBody({ tasks, loading, emptyKey }: { tasks: TaskRow[]; loading: boolean; emptyKey: string }) {
  const { t } = useTranslation();
  if (loading && tasks.length === 0) {
    return <div className="p-3 text-xs text-muted-foreground">…</div>;
  }
  if (tasks.length === 0) {
    return <div className="p-3 text-xs text-muted-foreground">{t(emptyKey)}</div>;
  }
  return (
    <ul className="min-h-0 flex-1 space-y-1 overflow-y-auto text-xs">
      {tasks.map((task) => (
        <li key={task.upid} className="flex items-center justify-between gap-2">
          <span className="truncate" title={`${task.type} — ${task.node}${task.vmName != null ? ` — ${task.vmName} (${task.vmid})` : ''}`}>
            <span className="text-muted-foreground tabular-nums">{fmtTime(task.starttime)}</span>{' '}
            {task.vmName != null ? (
              <>
                {task.vmName} <span className="text-muted-foreground">({task.vmid})</span>
              </>
            ) : (
              task.type
            )}
          </span>
          <span className="flex shrink-0 items-center gap-1">
            <span className="text-[10px] text-muted-foreground">{task.node}</span>
            <StatusBadge task={task} />
          </span>
        </li>
      ))}
    </ul>
  );
}

/** « Recent tasks » — N dernières tâches de la fenêtre 24 h. */
export function RecentTasksBody({ data, loading, limit = 12 }: { data: TasksResponse | null; loading: boolean; limit?: number }) {
  const tasks = (data?.tasks ?? []).slice(0, limit);
  return (
    <div className="flex h-full flex-col">
      <TaskListBody tasks={tasks} loading={loading} emptyKey="tasks.widget.noTasks" />
    </div>
  );
}

/** « Last migrations » — dernières tâches de type `*migrate*` (fenêtre 24 h). */
export function LastMigrationsBody({ data, loading, limit = 12 }: { data: TasksResponse | null; loading: boolean; limit?: number }) {
  const tasks = (data?.tasks ?? []).filter((task) => task.type.includes('migrate')).slice(0, limit);
  return (
    <div className="flex h-full flex-col">
      <TaskListBody tasks={tasks} loading={loading} emptyKey="tasks.widget.noMigrations" />
    </div>
  );
}