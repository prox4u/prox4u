import type { FastifyInstance } from 'fastify';
import type { AppContext, Poller } from '../../core/poller.js';
import { registerPbs } from './routes.js';

/**
 * Enregistrement du module PBS (piste B2, GitHub #70) : GET /api/pbs —
 * supervision des serveurs Proxmox Backup Server (datastores, capacity,
 * âge par guest, jobs, forecast), cache poller 15 min. Section « PBS » de
 * la page /backups (plugin web).
 */
export function registerPbsModule(app: FastifyInstance, ctx: AppContext, poller: Poller): void {
  void ctx; // signature homogène avec les autres modules (ctx non nécessaire ici)
  registerPbs(app, poller);
}