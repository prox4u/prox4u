/**
 * Client API des sauvegardes automatiques InfluxDB (onglet Administration,
 * chantier 31 lot 4a). Préfixe /api/admin/influx-backup — guard rôle admin
 * côté serveur. Cookies de session httpOnly envoyés automatiquement (same-origin).
 *
 * Périmètre couvert par un cycle : instance globale + chaque shard
 * (shardClientsWithIds) × ses bases raw/agg/rrd. La purge (keepPerDb) ne
 * supprime QUE des sauvegardes automatiques (jamais les manuelles).
 */

export interface InfluxBackupConfig {
  enabled: boolean;
  intervalHours: number;
  keepPerDb: number;
}

export interface InfluxBackupState {
  enabled: boolean;
  intervalHours: number;
  keepPerDb: number;
  running: boolean;
  lastRunAt: string | null;
  nextRunAt: number | null;
  lastResult: { files: number; errors: string[]; pruned: number } | null;
}

export interface InfluxBackupAdminResponse {
  config: InfluxBackupConfig;
  state: InfluxBackupState | null;
  file: string;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: {
      Accept: 'application/json',
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
    },
  });
  if (!res.ok) {
    try {
      const body = (await res.json()) as { error?: string; message?: string };
      throw Object.assign(new Error(body.message ?? body.error ?? `${res.status}`), { status: res.status });
    } catch (e) {
      if (e instanceof Error && 'status' in e) throw e;
      throw Object.assign(new Error(`${path} → HTTP ${res.status}`), { status: res.status });
    }
  }
  return (await res.json()) as T;
}

export const influxBackupApi = {
  /** GET → config + état du planificateur + chemin du fichier. */
  get(): Promise<InfluxBackupAdminResponse> {
    return request<InfluxBackupAdminResponse>('/api/admin/influx-backup');
  },

  /** PUT → remplace la config (validation serveur, reschedule immédiat, audit). */
  update(config: InfluxBackupConfig): Promise<InfluxBackupAdminResponse> {
    return request<InfluxBackupAdminResponse>('/api/admin/influx-backup', {
      method: 'PUT',
      body: JSON.stringify(config),
    });
  },
};