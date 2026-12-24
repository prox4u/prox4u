import { hypervisionPlugin } from '../../plugins/hypervision';
import { hypervisionPluginV2 } from '../../plugins/hypervision_v2';
import { hypervisionPluginV3 } from '../../plugins/hypervision_v3';
import { hypervisionPluginV4 } from '../../plugins/hypervision_v4';
import { hypervisionPluginV5 } from '../../plugins/hypervision_v5';
import { networkPlugin } from '../../plugins/network';
import { storagePlugin } from '../../plugins/storage';
import { vmViewPlugin } from '../../plugins/vm-view';
import { vmViewPluginV2 } from '../../plugins/vm-view_v2';
import { vmViewPluginV3 } from '../../plugins/vm-view_v3';
import { vmViewPluginV4 } from '../../plugins/vm-view_v4';
import { vmViewPluginV5 } from '../../plugins/vm-view_v5';
import { proxmoxInventoryPlugin } from '../../plugins/proxmox-inventory';
import { centreonNscaPlugin } from '../../plugins/centreon-nsca';
import { centreonNscaPluginV2 } from '../../plugins/centreon-nsca_v2';
import { backupsPlugin } from '../../plugins/backups';
import { timelinePlugin } from '../../plugins/timeline';
import { driftPlugin } from '../../plugins/drift';
import { driftPluginV2 } from '../../plugins/drift_v2';
import { costsPlugin } from '../../plugins/costs';
import { whatifPlugin } from '../../plugins/whatif';
import { whatifPluginV2 } from '../../plugins/whatif_v2';
import { taskCenterPlugin } from '../../plugins/task-center';
import { nodeSensorsPlugin } from '../../plugins/node-sensors';
import { auditPlugin } from '../../plugins/audit';
import { influxdbPlugin } from '../../plugins/influxdb';
import { influxdbPluginV2 } from '../../plugins/influxdb_v2';
import { docsPlugin } from '../../plugins/docs';
import { FEATURES } from '../config/features';
import type { Plugin } from './types';

/**
 * Tableau statique des plugins (imports explicites).
 * Un plugin n'est chargé que si son feature flag est ON (défaut) ; un flag OFF
 * désactive proprement le module (disjoncteur, voir core/config/features.ts).
 *
 * Versionnement : les versions d'une même famille sont listées côte à côte
 * (`vm-view` + `vm-view_v2`) — le loader initialise TOUTES les
 * versions ; la plus récente porte la route canonique de la famille.
 */
export const PLUGINS: Plugin[] = [
  // Famille hypervision : v1 (rollback) + v2 (vue d'ensemble personnalisable par user)
  // + v3 (bibliothèque complétée : widget températures par nœud, référence ProxMenux)
  // + v4 (bibliothèque sur TOUTES les pages : cluster + nœud — grille unifiée)
  // + v5 (socle S6 : OVW-A bugs corrigés + OVW-G réglages par carte persistés —
  //   v4 GELÉE en rollback, même clé user-config → continuité des dispositions).
  ...(FEATURES.USE_PLUGIN_HYPERVISION
    ? [hypervisionPlugin, hypervisionPluginV2, hypervisionPluginV3, hypervisionPluginV4, hypervisionPluginV5]
    : []),
  ...(FEATURES.USE_PLUGIN_NETWORK ? [networkPlugin] : []),
  ...(FEATURES.USE_PLUGIN_STORAGE ? [storagePlugin] : []),
  // Famille vm-view : v1 (rollback) + v2 (console web PVE) + v3 (monitors personnalisables par user)
  // + v4 (bibliothèque complétée : 6 widgets Monitor nœud, référence ProxMenux)
  // + v5 (plan 32 VMS-B : multi-clusters B1, grands parcs B2, recherche étendue B3,
  //   arbre pool/tag + a11y + indicateurs nœuds B4, monitors à visibilité B5 —
  //   v4 GELÉE en rollback, mêmes clés user-config → continuité des dispositions).
  ...(FEATURES.USE_PLUGIN_VM_VIEW ? [vmViewPlugin, vmViewPluginV2, vmViewPluginV3, vmViewPluginV4, vmViewPluginV5] : []),
  // Famille proxmox-inventory : inventaire consolidé (une machine par ligne + export).
  ...(FEATURES.USE_PLUGIN_PROXMOX_INVENTORY ? [proxmoxInventoryPlugin] : []),
  // Famille centreon-nsca : alarmes & checks passifs NSCA (règles → Centreon)
  // + v2 (ALM-D plan 32 : tableau v2 — colonnes riches masquables, filtres
  //   tout-en-URL, canal WS « alarms » K5, actions groupées, R8, exports —
  //   v1 intacte en rollback `?v=centreon-nsca`, mêmes flag + id de menu).
  ...(FEATURES.USE_PLUGIN_CENTREON_NSCA ? [centreonNscaPlugin, centreonNscaPluginV2] : []),
  // Famille backups : backups PVE natifs vzdump (jobs, VMs sans backup, âge vs RPO).
  ...(FEATURES.USE_PLUGIN_BACKUPS ? [backupsPlugin] : []),
  // Famille timeline : flight recorder unifié (tâches PVE + alarmes + nœuds + audit admin).
  ...(FEATURES.USE_PLUGIN_TIMELINE ? [timelinePlugin] : []),
  // Famille drift : dérive de configuration (snapshots 6 h vs baseline admin)
  // + v2 (DRF-B plan 32 : URL, vue objet, avant/après, exports — v1 en rollback).
  ...(FEATURES.USE_PLUGIN_DRIFT ? [driftPlugin, driftPluginV2] : []),
  // Famille costs : analytics coûts/énergie/right-sizing (lot 3, GitHub #51).
  ...(FEATURES.USE_PLUGIN_COSTS ? [costsPlugin] : []),
  // Famille whatif : simulateur de panne / classement SPOF (E5, GitHub #52)
  // + v2 (WIF-B plan 32 : URL, tableau triable, vue tous clusters, édition
  //   criticité — v1 en rollback, moteur E5 enrichi W8 serveur).
  ...(FEATURES.USE_PLUGIN_WHATIF ? [whatifPlugin, whatifPluginV2] : []),
  // Famille task-center : tâches PVE récentes/échouées/migrations (C2, GitHub #53).
  ...(FEATURES.USE_PLUGIN_TASK_CENTER ? [taskCenterPlugin] : []),
  // Famille node-sensors : métriques locales Telegraf (SMART, capteurs, ZFS, unités).
  ...(FEATURES.USE_PLUGIN_NODE_SENSORS ? [nodeSensorsPlugin] : []),
  // Famille audit : 2ᵉ score de configuration (best-practices, P3) — checks purs,
  // audit dans le snapshot WS, constats cliquables vers la VM/nœud/stockage.
  ...(FEATURES.USE_PLUGIN_AUDIT ? [auditPlugin] : []),
  // Famille influxdb : v1 (rollback) + v2 (CHANTIER 30 — carte « Réparation &
  // redémarrage » : diagnostic conteneur, redémarrage et réparation WAL par
  // quarantaine réversible ; opérations admin strictes). Vision + action sur
  // InfluxDB 3 Core (KPIs, graphiques, bases, archivage, actions restreintes aux
  // groupes INFLUX_ACTION_GROUPS).
  ...(FEATURES.USE_PLUGIN_INFLUXDB ? [influxdbPlugin, influxdbPluginV2] : []),
  // Famille docs : notices d'utilisation par module (Markdown → HTML, accès
  // par module = visibleModuleIds).
  ...(FEATURES.USE_PLUGIN_DOCS ? [docsPlugin] : []),
];
