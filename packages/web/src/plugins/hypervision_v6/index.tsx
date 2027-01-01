import { LayoutDashboard } from 'lucide-react';
import type { Plugin } from '../../core/plugin/types';
import { EndpointFleetDot, ProxmoxNavTree } from './components/proxmox-nav-tree';
import { EndpointPage } from './pages/endpoint';
import { NodePage } from './pages/node';
import { OverviewPage } from './pages/overview';

/**
 * Plugin Hypervision v6 — vue d'ensemble du parc, détail endpoint, détail nœud.
 * Copie de v5 (v5 reste intacte en rollback) avec consommation Ceph v2 multi-FSID.
 * Les dispositions et réglages v6 ont leurs propres clés user-config.
 *
 * Herence de la v4 : grille react-grid-layout personnalisable par utilisateur
 * (drag/resize, retrait → bibliothèque, réinsertion, réinitialisation),
 * persistance par compte (GET/PUT/DELETE /api/user-config), bibliothèque sur
 * les 3 pages (Vue d'ensemble `overview`, cluster `endpointView`, nœud
 * `nodePage`) — **mêmes clés user-config que la v4** : la disposition est
 * retrouvée telle quelle en v5 (continuité G.4 du plan 02).
 *
 * Nouveautés v5 (lots S6.1 → S6.4) :
 *  - OVW-A : `<RiskCell/>` en composant (hooks stables), `aggregateKpis` pur
 *    shared + bandeau « N cluster(s) en erreur — données du HH:MM », matrice
 *    nœuds groupée par identifiant d'endpoint (pas par nom) ;
 *  - OVW-G : réglages par carte persistés (`useWidgetSetting` →
 *    `PageConfig.settings`), bibliothèque groupée par famille,
 *    `defaultInLibrary` (widgets avancés + `ep-<id>` au-delà de 6 clusters) ;
 *  - catalogue unique des cartes (`core/widgets/catalog.ts`).
 *
 * Couplage : la page nœud réemploie les composants du Monitor nœud de
 * vm-view_v4 (import STATIQUE — bundlé au build, fonctionne quel que soit l'état
 * du plugin vm-view). Pas de `dependencies` dans le manifest : le loader évalue
 * les dépendances à l'initialisation (ordre sensible — hypervision se charge
 * avant vm-view), et l'import statique suffit au runtime.
 *
 * Convention de versionnement : toute modification d'un module crée une nouvelle
 * version `<id>_vN` — la v4 reste intacte en rollback (?v=hypervision_v4).
 */
export const hypervisionPluginV6: Plugin = {
  manifest: {
    id: 'hypervision_v6',
    name: 'Hypervision',
    version: '0.6.0',
    routes: [
      { path: '/', element: OverviewPage },
      { path: '/e/:endpointId', element: EndpointPage },
      { path: '/e/:endpointId/n/:nodeId', element: NodePage },
    ],
    menu: [
      // « Vue d'ensemble » porte le sous-menu Proxmox (endpoints/nœuds, replié par
      // défaut) + la pastille de santé agrégée — remplace l'ancienne section
      // « PROXMOX » du sidebar.
      {
        id: 'hypervision-overview',
        to: '/',
        labelKey: 'nav.overview',
        icon: LayoutDashboard,
        order: 10,
        submenu: <ProxmoxNavTree />,
        statusDot: EndpointFleetDot,
      },
    ],
  },
  init(ctx) {
    // Rien à initialiser pour l'instant : les données transitent par le store
    // WS du host (core/data) et le client API partagé (ctx.api).
    ctx.logger.info('hypervision_v6 prêt — 3 routes + 1 entrée de menu exposées au host (bibliothèque sur Vue d’ensemble + cluster + nœud)');
  },
};
