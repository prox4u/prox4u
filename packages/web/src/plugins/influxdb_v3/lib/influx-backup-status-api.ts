import type { InfluxBackupStatusResponse } from '@prox4u/shared';

/**
 * INF-E (plan 54 — D7) — client de l'état « Sauvegardes » de la carte :
 * GET /api/influx-backup/status (auth module — PAS admin : toute session ;
 * les ACTIONS verify/delete/policy restent admin). Types MIRROIRS de
 * @prox4u/shared (source unique — BackupGroupState/InfluxBackupStatusResponse).
 *
 * Polling 5 min GATED par la visibilité de l'onglet
 * (use-visibility-interval — pattern overview : aucun fetch onglet caché).
 */
export async function fetchInfluxBackupStatus(): Promise<InfluxBackupStatusResponse> {
  const res = await fetch('/api/influx-backup/status', { headers: { Accept: 'application/json' } });
  if (!res.ok) {
    let message = `HTTP ${res.status}`;
    try {
      const body = (await res.json()) as { message?: string; error?: string };
      message = body.message ?? body.error ?? message;
    } catch {
      // corps illisible — le code HTTP suffit
    }
    throw new Error(`/api/influx-backup/status → ${message}`);
  }
  return (await res.json()) as InfluxBackupStatusResponse;
}