import { ShieldAlert } from 'lucide-react';
import type { Plugin } from '../../core/plugin/types';
import { WhatIfPage } from './pages/whatif';

/**
 * Plugin What-if / SPOF v2 — WIF-B (plan 32, phase 4 / plan 10 W8+W9) : page
 * `whatif_v2` au-dessus du moteur E5 enrichi — état dans l'URL
 * (`?ep/scenario/element/vlan`), tableau des outcomes TRIABLE/FILTRÉ/recherchable
 * avec liens VM (`vmLink`), « pourquoi ce résultat » (règles dans l'ordre),
 * classement avec filtre par type + VLAN + top N « voir tout », vue
 * **tous clusters** (`?ep=all` — classement fusionné + colonne cluster),
 * édition de la criticité depuis la page (admin), bug `loading` v1 corrigé,
 * a11y (`aria-pressed`, en-têtes `scope`), date de collecte affichée.
 *
 * W8 serveur (même commit) : criticité par cluster (`endpoint/vmid` + joker +
 * legacy migré), `poolWeights`, `clusterTagWeights`, lectures bornées
 * (`mapLimit`, D7), `?endpoint=all`, `?refresh=1`, `collectedAt`.
 *
 * Convention de versionnement : v1 (`whatif`) intacte en rollback (`?v=whatif`).
 */
export const whatifPluginV2: Plugin = {
  manifest: {
    id: 'whatif_v2',
    name: 'What-if / SPOF',
    version: '2.0.0',
    routes: [
      { path: '/whatif', element: WhatIfPage },
    ],
    menu: [
      { id: 'whatif', to: '/whatif', labelKey: 'nav.whatif', icon: ShieldAlert, order: 80 },
    ],
  },
  init(ctx) {
    ctx.logger.info('whatif_v2 prêt — 1 route + 1 entrée de menu exposées au host (W8 multi-clusters + W9 page)');
  },
};