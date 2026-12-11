import { FileDiff } from 'lucide-react';
import type { Plugin } from '../../core/plugin/types';
import { DriftPage } from './pages/drift';

/**
 * Plugin Dérive de configuration — piste D1, GitHub #50 : snapshots périodiques
 * (6 h) de la config PVE comparés à une baseline gérée par l'admin
 * (auto-première + reset admin). Données servies par GET /api/config-drift ;
 * le reset de baseline est une action admin bornée (audit HMAC).
 *
 * Lecture seule côté PVE (décision 2026-12-10).
 */
export const driftPlugin: Plugin = {
  manifest: {
    id: 'drift',
    name: 'Dérive de configuration',
    version: '1.0.0',
    routes: [
      { path: '/drift', element: DriftPage },
    ],
    menu: [
      { id: 'drift', to: '/drift', labelKey: 'nav.drift', icon: FileDiff, order: 70 },
    ],
  },
  init(ctx) {
    ctx.logger.info('drift prête — 1 route + 1 entrée de menu exposées au host');
  },
};