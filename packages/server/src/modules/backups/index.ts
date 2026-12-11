import type { FastifyInstance } from 'fastify';
import type { AppContext, Poller } from '../../core/poller.js';
import { registerBackups } from './routes.js';

/**
 * Enregistrement du module Backups PVE natifs (piste B1, GitHub #48) :
 * GET /api/backups — jobs vzdump + état de backup par guest (âge du dernier
 * fichier, dernier essai, jobs couvrants) + résumé « VMs sans backup », par
 * endpoint (cache poller 15 min). Alimente la page /backups (plugin web) ;
 * les alertes passent par les métriques événementielles backup_age /
 * backup_coverage du moteur d'alarmes.
 */
export function registerBackupsModule(app: FastifyInstance, ctx: AppContext, poller: Poller): void {
  registerBackups(app, ctx, poller);
}
