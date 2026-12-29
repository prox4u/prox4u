import { MonitorPlay } from 'lucide-react';
import type { Plugin } from '../../core/plugin/types';
import { WallPage } from './pages/wall';

/**
 * 63 lot 3c (plan 63) — module « Mur d'écrans » : kiosk plein écran de la
 * grille de la vue d'ensemble (widgets de l'utilisateur), entrée de menu de
 * premier rang + contrôle d'accès par module (catalogue). La page réemploie
 * la grille d'hypervision_v5 par import STATIQUE (bundlé au build — même motif
 * que vm-view → hypervision_v4).
 *
 * B6 (2026-12-29) — id `wall_v1` → `wall` : convention v1 = id de la famille
 * (le catalogue porte déjà l'entrée défaut `wall` de DEFAULT_MODULES ; la
 * version `_vN` n'apportait qu'un doublon « Mur d'écrans v1 » masqué par la
 * règle UI des fantômes). Entrée catalogue + userModules `wall_v1` migrés en
 * data (surgery documentée STATUS).
 */
export const wallPlugin: Plugin = {
  manifest: {
    id: 'wall',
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
    ctx.logger.info('wall prêt — mur d’écrans (kiosk de la grille vue d’ensemble) exposé au host');
  },
};