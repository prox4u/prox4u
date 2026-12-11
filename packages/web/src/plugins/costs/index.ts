import { Coins } from 'lucide-react';
import type { Plugin } from '../../core/plugin/types';
import { CostsPage } from './pages/costs';

/**
 * Plugin Analytics coûts & énergie — lot 3 « pistes PegaProx », GitHub #51 :
 * chargeback € par VM (modèle linéaire documenté), énergie kWh/CO₂ (PUE) et
 * verdicts right-sizing (avg/p95/max sur fenêtre InfluxDB réglable 7/30/90 j).
 * 100 % lecture seule (décision 2026-12-10) ; taux édités par l'admin
 * (onglet Administration « Coûts & énergie », data/chargeback.json).
 */
export const costsPlugin: Plugin = {
  manifest: {
    id: 'costs',
    name: 'Coûts & énergie',
    version: '1.0.0',
    routes: [
      { path: '/costs', element: CostsPage },
    ],
    menu: [
      { id: 'costs', to: '/costs', labelKey: 'nav.costs', icon: Coins, order: 75 },
    ],
  },
  init(ctx) {
    ctx.logger.info('costs prête — 1 route + 1 entrée de menu exposées au host');
  },
};