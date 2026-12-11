import { ShieldAlert } from 'lucide-react';
import type { Plugin } from '../../core/plugin/types';
import { WhatIfPage } from './pages/whatif';

/**
 * Plugin What-if / SPOF — simulateur de panne (E5, GitHub #52) : simuler la
 * panne d'un datastore / PBS / bridge réseau et prédire l'outcome par VM
 * (down/degraded/moved/restarted) avec RAISON + AFFIRMATION typée
 * (known/calculated/assumed — ne jamais survendre la prédiction), classement
 * SPOF par élément et criticité hybride (tags PVE réglables + surcharges
 * admin, onglet Administration « What-if »). 100 % lecture seule PVE
 * (décision 2026-12-10) ; `node_failure` est déjà couvert par le PRA N-1.
 */
export const whatifPlugin: Plugin = {
  manifest: {
    id: 'whatif',
    name: 'What-if / SPOF',
    version: '1.0.0',
    routes: [
      { path: '/whatif', element: WhatIfPage },
    ],
    menu: [
      { id: 'whatif', to: '/whatif', labelKey: 'nav.whatif', icon: ShieldAlert, order: 80 },
    ],
  },
  init(ctx) {
    ctx.logger.info('whatif prête — 1 route + 1 entrée de menu exposées au host');
  },
};