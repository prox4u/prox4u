import { Database } from 'lucide-react';
import type { Plugin } from '../../core/plugin/types';
import { InfluxDbPage } from './pages/influxdb';

/**
 * Plugin InfluxDB 3 Core v2 — même périmètre que la v1 (vision + action) PLUS le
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
export const influxdbPluginV2: Plugin = {
  manifest: {
    id: 'influxdb_v2',
    name: 'InfluxDB',
    version: '2.0.0',
    routes: [{ path: '/influxdb', element: InfluxDbPage }],
    menu: [
      { id: 'influxdb', to: '/influxdb', labelKey: 'nav.influxdb', icon: Database, order: 80 },
    ],
  },
  init(ctx) {
    ctx.logger.info('influxdb_v2 prêt — 1 route + 1 entrée de menu exposées au host (+ réparation/redémarrage InfluxDB, chantier 30)');
  },
};