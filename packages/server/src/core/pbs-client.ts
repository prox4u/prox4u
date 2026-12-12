import { readFileSync } from 'node:fs';
import { Agent, fetch } from 'undici';
import type {
  PbsBackupType,
  PbsDatastore,
  PbsGuestBackup,
  PbsJob,
  PbsJobKind,
  PbsServerData,
  PbsSnapshot,
  PbsTask,
  PbsUsageForecast,
} from '@prox4u/shared';
import type { PbsConfig } from './config.js';

/**
 * Client API PBS (Proxmox Backup Server) — piste B2, GitHub #70.
 *
 * Contrat vérifié dans le code source proxmox/pbs + sondé sur PBS 4.2 réel :
 * - base `/api2/json`, envelope `{ data: … }`, port 8007 ;
 * - auth `Authorization: PBSAPIToken <tokenid><sep><secret>` — la doc officielle
 *   indique `:` comme séparateur, la convention PVE est `=` : on essaie `:` puis
 *   `=` (401) et le séparateur qui répond est mémorisé pour la suite ;
 * - champs JSON en kebab-case SAUF les tâches (`/nodes/localhost/tasks`,
 *   struct TaskListItem sans rename → snake_case) ;
 * - les endpoints jobs (`/admin/prune|sync|verify`) et forecast
 *   (`/status/datastore-usage`) absents des vieilles versions PBS → 404 traité
 *   comme « vide » (non bloquant) ;
 * - `/admin/datastore` : forme `DataStoreListItem` `{store, backend-type,
 *   mount-status}` sur PBS 4.2 (clé `store`, champs config absents → null) vs
 *   `DataStoreConfig` `{name, path, gc-schedule…}` sur les versions récentes —
 *   les deux formes sont acceptées.
 *
 * LECTURE SEULE : aucun POST/PUT/DELETE n'est émis (rôles `Audit` +
 * `DatastoreAudit` — deploiement/12-pbs-token.sh).
 */
export class PbsError extends Error {
  constructor(
    public status: number,
    public path: string,
    public body: string,
  ) {
    super(`PBS ${status} sur ${path} : ${body.slice(0, 200)}`);
  }
}

/** Réponses brutes de l'API PBS (kebab-case — cf. pbs-api-types). */
interface RawDataStoreConfig {
  /** clé `name` (DataStoreConfig, master/5-dev) OU `store` (DataStoreListItem, PBS 4.2) */
  name?: string;
  store?: string;
  path?: string;
  comment?: string | null;
  'gc-schedule'?: string | null;
  'maintenance-mode'?: string | null;
  'backend-type'?: string;
  'mount-status'?: string;
}

interface RawDataStoreStatus {
  total?: number;
  used?: number;
  avail?: number;
}

interface RawGroupItem {
  'backup-type'?: string;
  'backup-id'?: string;
  'last-backup'?: number;
  'backup-count'?: number;
  comment?: string | null;
}

/**
 * Snapshot PBS (`GET /admin/datastore/{store}/snapshots` — sondé sur PBS 4.2) :
 * UNE entrée par sauvegarde conservée (restaurable) — la taille par guest n'est
 * PAS dans les groups, elle est ici (champ `size` du snapshot, `backup-time` =
 * instant du backup). Champs `owner` / `protected` / `comment` sondés aussi.
 */
interface RawSnapshot {
  'backup-type'?: string;
  'backup-id'?: string;
  'backup-time'?: number;
  size?: number | null;
  owner?: string | null;
  protected?: boolean;
  comment?: string | null;
}

interface RawJobStatus {
  id: string;
  store: string;
  schedule?: string | null;
  disable?: boolean;
  'last-run-state'?: string | null;
  'last-run-endtime'?: number | null;
  'next-run'?: number | null;
}

interface RawForecast {
  store: string;
  total?: number | null;
  used?: number | null;
  avail?: number | null;
  history?: Array<number | null> | null;
  'history-start'?: number | null;
  'history-delta'?: number | null;
  'estimated-full-date'?: number | null;
  error?: string | null;
}

/** Tâche PBS — snake_case (struct TaskListItem, pas de rename serde). */
interface RawTask {
  upid: string;
  worker_type?: string;
  worker_id?: string | null;
  user?: string;
  starttime?: number;
  endtime?: number | null;
  status?: string | null;
}

const BACKUP_TYPES: ReadonlySet<string> = new Set(['vm', 'ct', 'host']);

function backupType(raw: string | undefined): PbsBackupType {
  return raw != null && BACKUP_TYPES.has(raw) ? (raw as PbsBackupType) : 'vm';
}

/** `avail` PBS = -1 sur erreur filesystem → null. */
function nonNeg(v: number | null | undefined): number | null {
  return v != null && v >= 0 ? v : null;
}

export class PbsClient {
  private agent: Agent;
  /** Séparateur d'auth PBSAPIToken déterminé au premier appel (« : » doc, « = » PVE). */
  private authSep: ':' | '=' | null = null;

  constructor(
    private cfg: PbsConfig,
    tlsRejectUnauthorized: boolean,
    caCert?: string,
  ) {
    // Même posture TLS que les endpoints PVE (caFile → vérification activée).
    this.agent = new Agent({
      connect: { rejectUnauthorized: tlsRejectUnauthorized, ...(caCert ? { ca: caCert } : {}), timeout: 10_000 },
    });
  }

  /**
   * GET PBS (envelope `{data}` déballé). `optional=true` → `null` sur toute
   * erreur HTTP (endpoint absent des vieilles versions PBS, droit insuffisant) :
   * la collecte partielle reste servie plutôt qu'une erreur globale.
   */
  private async get<T>(path: string, optional = false): Promise<T | null> {
    const authId = `${this.cfg.apiId}${this.authSep ?? ':'}${this.cfg.apiToken}`;
    let res = await fetch(`${this.cfg.url}/api2/json${path}`, {
      headers: { Authorization: `PBSAPIToken ${authId}` },
      dispatcher: this.agent,
      signal: AbortSignal.timeout(20_000),
    });
    // 401 avec « : » → on mémorise « = » et on réessaie UNE fois (ambiguïté
    // doc/PVE tranchée à la volée, puis plus jamais testée).
    if (res.status === 401 && this.authSep !== '=') {
      await res.body?.cancel().catch(() => undefined);
      this.authSep = '=';
      res = await fetch(`${this.cfg.url}/api2/json${path}`, {
        headers: { Authorization: `PBSAPIToken ${this.cfg.apiId}=${this.cfg.apiToken}` },
        dispatcher: this.agent,
        signal: AbortSignal.timeout(20_000),
      });
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      if (optional) return null;
      throw new PbsError(res.status, path, body);
    }
    const json = (await res.json()) as { data?: T };
    return json.data ?? null;
  }

  /**
   * Collecte complète d'un serveur PBS. Erreur GLOBALE seulement si la liste
   * des datastores échoue (sinon données partielles + champ `error` par zone).
   */
  async collect(): Promise<PbsServerData> {
    const nowSec = Math.floor(Date.now() / 1000);
    const rawStores = await this.get<RawDataStoreConfig[]>('/admin/datastore');
    if (rawStores == null) throw new PbsError(0, '/admin/datastore', 'réponse vide');

    // Par datastore : capacité (status) + guests (groups) en parallèle.
    // Clé du nom : `name` (DataStoreConfig) ou `store` (DataStoreListItem — PBS 4.2) ;
    // les champs config (path, gc-schedule…) n'existent que dans la forme `name`.
    const datastores: PbsDatastore[] = [];
    const perStore = await Promise.all(
      rawStores
        .filter((raw) => (raw.name ?? raw.store) != null)
        .map(async (raw): Promise<PbsDatastore> => {
          const storeName = raw.name ?? raw.store!;
          const [status, groups, snapshotsRaw] = await Promise.all([
            this.get<RawDataStoreStatus>(`/admin/datastore/${encodeURIComponent(storeName)}/status`, true),
            this.get<RawGroupItem[]>(`/admin/datastore/${encodeURIComponent(storeName)}/groups`, true),
            // Liste des sauvegardes conservées + taille par guest : seuls les
            // snapshots les portent (404 toléré → vide/null, pas d'erreur
            // datastore : ce sont des bonus).
            this.get<RawSnapshot[]>(`/admin/datastore/${encodeURIComponent(storeName)}/snapshots`, true),
          ]);
          // Liste COMPLÈTE des snapshots conservés (sauvegardes restaurables),
          // triée par date décroissante — la taille du DERNIER snapshot par
          // guest en est dérivée (backup-time max).
          const snapshots: PbsSnapshot[] = (snapshotsRaw ?? [])
            .filter((s) => s['backup-id'] != null)
            .map((s) => ({
              backupType: backupType(s['backup-type']),
              backupId: String(s['backup-id']),
              backupTimeSec: Number(s['backup-time'] ?? 0),
              sizeBytes: s.size ?? null,
              owner: s.owner ?? null,
              protectedSnapshot: s.protected === true,
              comment: s.comment ?? null,
            }))
            .sort((a, b) => b.backupTimeSec - a.backupTimeSec);
          const sizeByGuest = new Map<string, { time: number; size: number | null }>();
          for (const s of snapshots) {
            const key = `${s.backupType}/${s.backupId}`;
            const cur = sizeByGuest.get(key);
            if (cur == null || s.backupTimeSec >= cur.time) sizeByGuest.set(key, { time: s.backupTimeSec, size: s.sizeBytes });
          }
          const guests: PbsGuestBackup[] = (groups ?? [])
            .filter((g) => g['backup-id'] != null && g['last-backup'] != null)
            .map((g) => {
              const key = `${backupType(g['backup-type'])}/${g['backup-id']}`;
              return {
                backupType: backupType(g['backup-type']),
                backupId: String(g['backup-id']),
                lastBackupAtSec: Number(g['last-backup']),
                backupCount: Number(g['backup-count'] ?? 0),
                comment: g.comment ?? null,
                lastBackupSizeBytes: sizeByGuest.get(key)?.size ?? null,
              };
            })
            .sort((a, b) => b.lastBackupAtSec - a.lastBackupAtSec);
          const errs: string[] = [];
          if (groups == null) errs.push('groups illisibles');
          if (status == null) errs.push('status illisible');
          return {
            name: storeName,
            path: raw.path ?? null,
            comment: raw.comment ?? null,
            gcSchedule: raw['gc-schedule'] ?? null,
            maintenanceMode: raw['maintenance-mode'] ?? null,
            totalBytes: nonNeg(status?.total),
            usedBytes: nonNeg(status?.used),
            availBytes: nonNeg(status?.avail),
            guests,
            snapshots,
            error: errs.length > 0 ? errs.join(' — ') : null,
          };
        }),
    );
    datastores.push(...perStore);

    // Jobs planifiés (PBS ≥ 3.x) — 404 = version ancienne → vide.
    const jobs: PbsJob[] = [];
    const jobKinds: Array<[PbsJobKind, string]> = [
      ['prune', '/admin/prune'],
      ['sync', '/admin/sync'],
      ['verify', '/admin/verify'],
    ];
    const rawJobs = await Promise.all(
      jobKinds.map(async ([kind, path]) => {
        const list = await this.get<RawJobStatus[]>(path, true);
        return (list ?? []).map((j): PbsJob => ({
          kind,
          id: j.id,
          store: j.store,
          schedule: j.schedule ?? null,
          disabled: j.disable === true,
          lastRunState: j['last-run-state'] ?? null,
          lastRunEndtimeSec: j['last-run-endtime'] ?? null,
          nextRunSec: j['next-run'] ?? null,
        }));
      }),
    );
    for (const list of rawJobs) jobs.push(...list);

    // Forecast (historique d'usage + saturation estimée par PBS) — PBS ≥ 3.x.
    // Chemin réel : /status/datastore-usage (vérifié dans src/api2/status.rs).
    let forecasts: PbsUsageForecast[] = [];
    const rawForecasts = await this.get<RawForecast[]>('/status/datastore-usage', true);
    if (rawForecasts != null) {
      forecasts = rawForecasts.map((f) => ({
        store: f.store,
        totalBytes: nonNeg(f.total),
        usedBytes: nonNeg(f.used),
        availBytes: nonNeg(f.avail),
        history: f.history ?? null,
        historyStartSec: f['history-start'] ?? null,
        historyDeltaSec: f['history-delta'] ?? null,
        estimatedFullSec: f['estimated-full-date'] ?? null,
        error: f.error ?? null,
      }));
    }

    // Tâches récentes (bornées — le log PBS peut être long). `limit=500` :
    // la fenêtre des compteurs « Backups (30 j) » ne doit pas être tronquée
    // par la pagination PBS (champ `total` > limit si beaucoup de tâches).
    let tasks: PbsTask[] = [];
    const rawTasks = await this.get<RawTask[]>('/nodes/localhost/tasks?limit=500', true);
    if (rawTasks != null) {
      tasks = rawTasks.map((t) => ({
        upid: t.upid,
        workerType: t.worker_type ?? '?',
        workerId: t.worker_id ?? null,
        user: t.user ?? '?',
        starttimeSec: Number(t.starttime ?? 0),
        endtimeSec: t.endtime ?? null,
        status: t.status ?? null,
      }));
    }

    return {
      id: this.cfg.id,
      name: this.cfg.name,
      url: this.cfg.url,
      fetchedAtSec: nowSec,
      datastores,
      jobs,
      tasks,
      forecasts,
      error: null,
    };
  }
}

/**
 * Fabrique des clients PBS depuis la config (clusters.json → `pbs`).
 * Le CA (caFile) est lu une fois ici (comme Prox4uClient) — chemin résolu.
 */
export function createPbsClients(
  pbs: PbsConfig[],
  tlsRejectUnauthorized: boolean,
): Array<{ cfg: PbsConfig; client: PbsClient }> {
  return pbs.map((cfg) => {
    let caCert: string | undefined;
    if (cfg.caFile) {
      try {
        caCert = readFileSync(cfg.caFile, 'utf8');
      } catch {
        caCert = undefined; // posture globale conservée — le premier appel échouera bruyamment
      }
    }
    return { cfg, client: new PbsClient(cfg, cfg.caFile ? true : tlsRejectUnauthorized, caCert) };
  });
}