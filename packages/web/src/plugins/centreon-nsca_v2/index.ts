import { Siren } from 'lucide-react';
import type { Plugin } from '../../core/plugin/types';
import { CreateRulePage } from './pages/create-rule';
import { EditRulePage } from './pages/edit-rule';
import { RulesPage } from './pages/rules';

/**
 * Plugin Alarmes & Checks passifs NSCA — tableau v2 (centreon-nsca_v2, ALM-D
 * plan 32 vague 2) : copie INTÉGRALE de la v1 (convention famille — les
 * formulaires seront modifiés en ALM-E sur CETTE copie) + réécriture du
 * tableau des règles :
 *
 * - colonnes riches MASQUABLES (localStorage `prox4u.alarms.columns`, pattern
 *   INV-F1.1) : valeur actuelle + unité, seuils, état + depuis quand, dernier
 *   envoi, poller NOM, cluster NOM, hôte/service, provisioning ;
 * - cible avec LIEN (vmLink — seule identité canonique D5 — ou page nœud) ;
 * - filtres TOUT-EN-URL (validateurs purs) + tri (SortableHead, aria-sort) +
 *   pagination 50/100/250 (pattern drift_v2) ;
 * - MIS À JOUR EN DIRECT : message WS « alarms » (canal bus K5, overlay vivant
 *   publié par l'engine en fin de tick) fusionné par id sur le GET ; repli :
 *   polling 30 s SUSPENDU onglet caché (use-visibility-interval) ;
 * - actions GROUPÉES (sélection) : activer/désactiver, acquitter,
 *   reprovisionner, tester, supprimer, MAINTENANCE (fenêtres S7 scope=rule —
 *   dialogue durée + motif, admin) — résumé du résultat par règle ;
 * - R8 : boîte de confirmation INTÉGRÉE (Dialog) — plus de window.confirm ;
 * - panneau détail (clic) : définition + dernières transitions (history) +
 *   dernière trame + dernier envoi. Le graphique de la valeur est reporté au
 *   chantier G1 (historique par règle) — écart assumé et documenté ;
 * - export CSV/JSON de la vue filtrée + a11y (role=switch, aria-checked).
 *
 * - /alarms       : Page 2 v2 — tableau des règles ci-dessus.
 * - /alarms/new   : Page 1 — formulaire de création (copie v1 — ALM-E).
 * - /alarms/edit/:id : édition (copie v1 — ALM-E).
 *
 * Page 3 (configuration du module) : onglet « Centreon (NSCA) » de
 * l'Administration (inchangé — partagé v1/v2).
 *
 * Convention de versionnement : v1 (`centreon-nsca`) intacte en rollback
 * (`?v=centreon-nsca`) ; même flag de module, id de menu famille réutilisé.
 */
export const centreonNscaPluginV2: Plugin = {
  manifest: {
    id: 'centreon-nsca_v2',
    name: 'Alarmes & Centreon',
    version: '2.0.0',
    routes: [
      { path: '/alarms', element: RulesPage },
      { path: '/alarms/new', element: CreateRulePage },
      { path: '/alarms/edit/:id', element: EditRulePage },
    ],
    menu: [
      { id: 'centreon-nsca', to: '/alarms', labelKey: 'nav.alarms', icon: Siren, order: 60 },
    ],
  },
  init(ctx) {
    ctx.logger.info('centreon-nsca_v2 prêt — 3 routes (/alarms, /alarms/new, /alarms/edit/:id) + 1 entrée de menu exposées au host (ALM-D)');
  },
};