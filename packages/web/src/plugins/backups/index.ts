import { DatabaseBackup } from 'lucide-react';
import type { Plugin } from '../../core/plugin/types';
import { BackupsPage } from './pages/backups';

/**
 * Plugin Backups — backups PVE natifs (vzdump) : jobs déclarés, état de
 * backup par guest (âge du dernier fichier, dernier essai, jobs couvrants)
 * et résumé « VMs sans backup », par endpoint.
 * Données servies par GET /api/backups (cache poller 15 min).
 *
 * Famille `backups` — le pilotage PBS complet est la issue #8 (Phase 1B).
 */
export const backupsPlugin: Plugin = {
  manifest: {
    id: 'backups',
    name: 'Backups',
    version: '1.0.0',
    routes: [
      { path: '/backups', element: BackupsPage },
    ],
    menu: [
      { id: 'backups', to: '/backups', labelKey: 'nav.backups', icon: DatabaseBackup, order: 55 },
    ],
  },
  init(ctx) {
    ctx.logger.info('backups prêt — 1 route + 1 entrée de menu exposées au host');
  },
};
