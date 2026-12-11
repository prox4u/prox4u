import { Activity } from 'lucide-react';
import type { Plugin } from '../../core/plugin/types';
import { TimelinePage } from './pages/timeline';

/**
 * Plugin Timeline — « flight recorder » unifié (piste C1, GitHub #49) :
 * tâches PVE + transitions d'alarmes + up/down nœuds + audit admin (admin
 * uniquement), corrélation « peu avant » ±10 min, filtres périmètre/kinds/
 * fenêtre + pagination. Données servies par GET /api/timeline.
 *
 * Famille `timeline` — lecture seule (les actions vivent dans leurs modules).
 */
export const timelinePlugin: Plugin = {
  manifest: {
    id: 'timeline',
    name: 'Timeline',
    version: '1.0.0',
    routes: [
      { path: '/timeline', element: TimelinePage },
    ],
    menu: [
      { id: 'timeline', to: '/timeline', labelKey: 'nav.timeline', icon: Activity, order: 65 },
    ],
  },
  init(ctx) {
    ctx.logger.info('timeline prête — 1 route + 1 entrée de menu exposées au host');
  },
};
