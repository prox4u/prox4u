import { ListChecks } from 'lucide-react';
import type { Plugin } from '../../core/plugin/types';
import { TasksPage } from './pages/tasks';

/**
 * Plugin Task center — tâches PVE (piste C2, GitHub #53) : tâches récentes /
 * en cours / échouées + migrations, fenêtre réglable 1 h / 24 h / 7 j / 30 j.
 * Source : `GET /cluster/tasks` agrégé (cache poller 60 s, zéro nouvelle
 * collecte). 100 % lecture seule (décision 2026-12-10). Les vignettes
 * « Recent tasks » / « Last migrations » vivent dans la grille
 * hypervision_v5 (widgets recent-tasks / last-migrations, ex-v4).
 */
export const taskCenterPlugin: Plugin = {
  manifest: {
    id: 'task-center',
    name: 'Task center',
    version: '1.0.0',
    routes: [
      { path: '/tasks', element: TasksPage },
    ],
    menu: [
      { id: 'task-center', to: '/tasks', labelKey: 'nav.taskCenter', icon: ListChecks, order: 67 },
    ],
  },
  init(ctx) {
    ctx.logger.info('task-center prête — 1 route + 1 entrée de menu exposées au host');
  },
};