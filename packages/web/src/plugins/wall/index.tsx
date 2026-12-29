import { MonitorPlay } from 'lucide-react';
import type { Plugin } from '../../core/plugin/types';
import { WallPage } from './pages/wall';

/**
 * 63 lot 3c (plan 63) — module « Mur d'écrans » : kiosk plein écran de la
 * grille de la vue d'ensemble (widgets de l'utilisateur), entrée de menu de
 * premier rang + contrôle d'accès par module (catalogue). La page réemploie
 * la grille d'hypervision_v5 par import STATIQUE (bundlé au build — même motif
 * que vm-view → hypervision_v4).
 */
export const wallPlugin: Plugin = {
  manifest: {
    id: 'wall_v1',
    name: 'Mur d’écrans',
    version: '1.0.0',
    routes: [{ path: '/wall', element: WallPage }],
    menu: [
      {
        id: 'wall',
        to: '/wall',
        labelKey: 'nav.wall',
        icon: MonitorPlay,
        order: 11,
      },
    ],
  },
  init(ctx) {
    ctx.logger.info('wall_v1 prêt — mur d’écrans (kiosk de la grille vue d’ensemble) exposé au host');
  },
};