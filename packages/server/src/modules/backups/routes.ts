import type { FastifyInstance } from 'fastify';
import type { BackupGuestState, BackupSummary, BackupsEndpointData, BackupsResponse } from '@prox4u/shared';
import type { AppContext } from '../../core/poller.js';
import type { CollectedData } from '../../core/collected-data.js';

/**
 * Résumé de couverture backup d'un endpoint (templates exclus) — pur, testé.
 * `oldestAgeHours` = âge du backup LE PLUS VIEUX (null si aucun fichier).
 */
export function backupSummary(states: BackupGuestState[], nowMs: number): BackupSummary {
  const guests = states.filter((s) => !s.isTemplate);
  const nowSec = nowMs / 1000;
  let withBackup = 0;
  let oldest: number | null = null;
  for (const s of guests) {
    if (s.lastBackupAtSec == null) continue;
    withBackup += 1;
    const age = Math.max(0, nowSec - s.lastBackupAtSec) / 3600;
    if (oldest == null || age > oldest) oldest = age;
  }
  return { total: guests.length, withBackup, withoutBackup: guests.length - withBackup, oldestAgeHours: oldest };
}

/**
 * Module Backups PVE natifs (piste B1, GitHub #48) — GET /api/backups :
 * jobs de backup + état de backup par guest + résumé, PAR endpoint (cache
 * poller 15 min — collecte décrite dans `Poller.getEndpointBackups`).
 * Lecture seule ; les alertes (backup_age/backup_coverage) passent par le
 * moteur d'alarmes existant (métriques événementielles).
 */
export function registerBackups(app: FastifyInstance, ctx: AppContext, collected: CollectedData): void {
  app.get('/api/backups', async (req, reply) => {
    // `?refresh=1` (bouton « Rafraîchir ») : court-circuite le cache 15 min —
    // une sauvegarde faite juste avant doit être visible immédiatement.
    const force = (req.query as { refresh?: string } | undefined)?.refresh === '1';
    const endpoints = await Promise.all(
      ctx.endpoints.map(async (ep): Promise<BackupsEndpointData> => {
        const data = await collected.getEndpointBackups(ep.id, force);
        if (!data) {
          return {
            endpointId: ep.id,
            name: ep.name,
            available: false,
            error: 'collecte impossible — datastore backup illisible ou endpoint injoignable',
          };
        }
        return {
          endpointId: ep.id,
          name: ep.name,
          available: true,
          jobs: data.jobs,
          vms: data.states,
          storagesScanned: data.storagesScanned,
          fetchedAt: data.fetchedAt,
          summary: backupSummary(data.states, data.fetchedAt),
        };
      }),
    );
    const body: BackupsResponse = { endpoints };
    reply.send(body);
  });
}
