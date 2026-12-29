/**
 * Client API des sauvegardes automatiques InfluxDB (onglet Administration,
 * chantier 31 lot 4a ; INF-E plan 54 : politique par base + vérification +
 * copie externe + suppression manuelle). Préfixe /api/admin/influx-backup —
 * guard rôle admin côté serveur. Cookies de session httpOnly envoyés
 * automatiquement (same-origin).
 *
 * Périmètre couvert par un cycle : instance globale + chaque shard
 * (shardClientsWithIds) × ses bases raw/agg/rrd. La purge (rétention D3b) ne
 * supprime QUE des sauvegardes automatiques (jamais les manuelles).
 */

import type { BackupPolicyEntry } from '@prox4u/shared';

export interface InfluxBackupConfig {
  enabled: boolean;
  intervalHours: number;
  keepPerDb: number;
  /** INF-E (plan 54 — D4) — vérification SHA-256+lignes après chaque succès. */
  verifyAfterBackup?: boolean;
  /** INF-E (plan 54 — D5) — dossier de copie externe (vide = désactivée). */
  copyDir?: string;
}

export interface InfluxBackupState {
  enabled: boolean;
  intervalHours: number;
  keepPerDb: number;
  /** INF-E (D4) — vérification enchaînée après chaque sauvegarde réussie. */
  verifyAfterBackup?: boolean;
  /** INF-E (D5) — dossier de copie externe effectif (absent = désactivée). */
  copyDir?: string;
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

/** INF-E (D2) — réponse des routes politique (GET/PUT /api/admin/influx-backup/policy). */
export interface InfluxBackupPolicyResponse {
  entries: BackupPolicyEntry[];
  file: string;
}

/** INF-E (D4) — réponse 202 de POST /api/admin/influx-backup/verify. */
export interface InfluxBackupVerifyResponse {
  id: string;
  task: { id: string; kind: string; status: string };
}

/** INF-E (D10) — réponse de POST /api/admin/influx-backup/import. */
export interface InfluxBackupImportResponse {
  imported: string;
  db: string;
  size: number;
  tables: number;
  rows: number;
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

  /** 69 W2 (INF-F) — ids des instances (shards configurés) pour le sélecteur. */
  async getShardEndpointIds(): Promise<string[]> {
    const res = await request<{ shards: Array<{ endpointId?: string }> }>('/api/admin/influx-shards');
    return (res.shards ?? []).map((x) => x.endpointId).filter((x): x is string => typeof x === 'string');
  },

  /** INF-E (D2) — GET politique par base (entrées + chemin du fichier). */
  getPolicy(): Promise<InfluxBackupPolicyResponse> {
    return request<InfluxBackupPolicyResponse>('/api/admin/influx-backup/policy');
  },

  /**
   * INF-E (D2) — PUT politique (validation serveur : cron → V2, db en DOUBLE,
   * weekday requis si weekly ; reschedule immédiat ; audit). Corps `{ entries }`.
   */
  updatePolicy(entries: BackupPolicyEntry[]): Promise<InfluxBackupPolicyResponse> {
    return request<InfluxBackupPolicyResponse>('/api/admin/influx-backup/policy', {
      method: 'PUT',
      body: JSON.stringify({ entries }),
    });
  },

  /** INF-E (D4) — vérification d'une sauvegarde (tâche K3, 202 { id, task }). */
  verifyBackup(file: string): Promise<InfluxBackupVerifyResponse> {
    return request<InfluxBackupVerifyResponse>('/api/admin/influx-backup/verify', {
      method: 'POST',
      body: JSON.stringify({ file }),
    });
  },

  /** 68 W3 (INF-E V2) — recopie manuelle vers copyDir (tâche K3 `influxdb.backup.copy`). */
  copyBackup(file: string): Promise<InfluxBackupVerifyResponse> {
    return request<InfluxBackupVerifyResponse>('/api/admin/influx-backup/copy', {
      method: 'POST',
      body: JSON.stringify({ file }),
    });
  },

  /** INF-E (D6) — suppression manuelle d'une sauvegarde (sync, audit). */
  deleteBackup(file: string): Promise<{ deleted: string }> {
    return request<{ deleted: string }>('/api/admin/influx-backup/delete', {
      method: 'POST',
      body: JSON.stringify({ file }),
    });
  },

  /**
   * INF-E (D10) — import d'une sauvegarde ZIP externe (multipart/form-data).
   * PAS de Content-Type explicite : le navigateur pose
   * `multipart/form-data; boundary=…` lui-même (FormData). Le serveur stream
   * vers backupDir, exige le manifeste interne Prox4u (sinon 422), ne purge
   * JAMAIS l'import. Réponse 200 { imported, db, size, tables, rows }.
   */
  async importBackup(file: File): Promise<InfluxBackupImportResponse> {
    const form = new FormData();
    form.append('file', file, file.name);
    const res = await fetch('/api/admin/influx-backup/import', { method: 'POST', body: form });
    if (!res.ok) {
      let message = `${res.status}`;
      try {
        const body = (await res.json()) as { message?: string; error?: string };
        message = body.message ?? body.error ?? message;
      } catch {
        // corps illisible — le code HTTP suffit
      }
      throw Object.assign(new Error(message), { status: res.status });
    }
    return (await res.json()) as InfluxBackupImportResponse;
  },
};