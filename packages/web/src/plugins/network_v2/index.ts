import { Network } from 'lucide-react';
import type { Plugin } from '../../core/plugin/types';
import { TopologyPage } from './pages/topology';

/**
 * Plugin Network v2 — topologie réseau avec partage IPv4/IPv6.
 * Copie de la v1 ; la v1 reste disponible pour rollback.
 */
export const networkPluginV2: Plugin = {
  manifest: {
    id: 'network_v2',
    name: 'Network',
    version: '0.2.0',
    routes: [
      { path: '/topology', element: TopologyPage },
    ],
    menu: [
      { id: 'network-topology', to: '/topology', labelKey: 'nav.topology', icon: Network, order: 20 },
    ],
  },
  init(ctx) {
    // Rien à initialiser pour l'instant : les données transitent par le client
    // API partagé (ctx.api) et le store WS du host (core/data).
    ctx.logger.info('network_v2 prêt — topologie IPv4/IPv6, route /api/network-topology/v2');
  },
};
