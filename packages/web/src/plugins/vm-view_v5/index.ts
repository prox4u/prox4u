import { MonitorSmartphone } from 'lucide-react';
import type { Plugin } from '../../core/plugin/types';
import { VmViewPage } from './pages/vm-view';

/**
 * Plugin Vue VM v5 — copie de la v4 + chantier VMS-B (plan 32, vague 2, spé
 * plan 06 B1–B5). v4 reste INTACTE en rollback (`?v=vm-view_v4`) ; les scopes
 * user-config de page (`vmView`/`nodeView`/`vmSummary`/`nodeSummary`) sont
 * RÉUTILISÉS (mêmes catalogues de widgets) + nouvelle clé racine `vmTree`
 * (branches ouvertes de l'arbre, B4).
 *
 * Nouveautés v5 :
 *  - B1 tableau multi-clusters : colonne Cluster (si ≥ 2 endpoints), filtres
 *    cluster / nœud dans l'URL (`?cluster=`, `?nodef=`), regroupement optionnel
 *    par cluster ou nœud (`?group=`) avec sous-totaux ;
 *  - B2 grands parcs : pagination 50/100/250/tout, feuilles VM limitées par
 *    nœud dans l'arbre, arbre reconstruit uniquement si la STRUCTURE change
 *    (`vmTreeFingerprint`), index Map endpoint/vmid, lignes mémoïsées ;
 *  - B3 recherche étendue : nom, vmid, nœud, IP, tags, hostname, pool, statut
 *    + syntaxe `tag:` / `node:` / `ip:` / `status:` (champ de recherche propre
 *    à l'arbre, filtre les branches) ;
 *  - B4 arbre : branches ouvertes mémorisées (user-config `vmTree`), regroupement
 *    Cluster → pool / tag (`?tgroup=`), accessibilité complète (role=tree,
 *    roving tabindex), indicateurs nœuds hors ligne / maintenance / alertes ;
 *  - B5 appels : minuteurs des monitors suspendus quand l'onglet est caché
 *    (`useVisibilityTick`).
 *
 * Convention de versionnement : toute modification d'un module crée une nouvelle
 * version `<id>_vN` — la v4 reste intacte en rollback. L'admin active la version à
 * exposer (onglet Administration → Versions).
 */
export const vmViewPluginV5: Plugin = {
  manifest: {
    id: 'vm-view_v5',
    name: 'VM View',
    version: '0.5.0',
    routes: [
      { path: '/vms', element: VmViewPage },
    ],
    menu: [
      { id: 'vm-view', to: '/vms', labelKey: 'nav.vmView', icon: MonitorSmartphone, order: 40 },
    ],
  },
  init(ctx) {
    ctx.logger.info('vm-view_v5 prêt — 1 route + 1 entrée de menu exposées au host (VMS-B : multi-clusters, grands parcs, recherche étendue, arbre pool/tag + a11y, monitors à visibilité)');
  },
};