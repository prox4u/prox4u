import { Database } from 'lucide-react';
import type { Plugin } from '../../core/plugin/types';
import { InfluxDbPage } from './pages/influxdb';

/**
 * Plugin InfluxDB 3 Core v3 — copie autonome de v2 (G4 plan 70 : refonte page
 * par onglets — Santé/Données/Sauvegardes/Tâches/Instances/Dimensionnement, URL
 * `?tab=`/`?range=`/`?instance=`, suspendu onglet caché, accessibilité dialogues).
 * Périmètre v2 : vision + action + chantier 30 « Réparation & redémarrage » :
 * CHANTIER 30 « Réparation & redémarrage » (carte `repair-card`) : diagnostic du
 * conteneur Docker (sonde + état + WAL corrompus/0 octet + quarantaine),
 * redémarrage et réparation WAL par QUANTAINE réversible (jamais de suppression).
 *
 * Droits (décision D1) : le diagnostic (GET /api/influxdb/repair-status) est gated
 * `canAct` ; redémarrage/réparation (POST /api/influxdb/actions/restart|repair)
 * sont ADMIN STRICTS (contrôle explicite serveur en plus du guard canAct).
 *
 * Convention de versionnement : toute modification d'un module crée une nouvelle
 * version `<id>_vN` — la v1 reste intacte en rollback. L'admin active la version à
 * exposer (onglet Administration → Versions).
 */
export const influxdbPluginV3: Plugin = {
  manifest: {
    id: 'influxdb_v3',
    name: 'InfluxDB',
    version: '3.0.0',
    routes: [{ path: '/influxdb', element: InfluxDbPage }],
    menu: [
      { id: 'influxdb', to: '/influxdb', labelKey: 'nav.influxdb', icon: Database, order: 80 },
    ],
  },
  init(ctx) {
    ctx.logger.info('influxdb_v3 prêt — 1 route + 1 entrée de menu exposées au host (G4 plan 70 — page par onglets ; v2 en rollback)');
  },
};