import type { FastifyInstance } from 'fastify';
import {
  buildDatastoreForecast,
  buildTopology,
  hasPrunePolicy,
  matchAgentNetsByMac,
  parsePrunePolicy,
  primaryAgentIp,
  type DatastoreForecastPolicy,
  type DatastoreHistoryResponse,
  type DatastorePoint,
  type DatastoreRange,
  type NetworkTopology,
  type ParsedVmNet,
  type PrunePolicy,
  type PveStorage,
  type PveVmResource,
  type StorageInventoryEndpoint,
  type StorageVmRef,
  type TopologyVm,
  type VmAgentNetIf,
} from '@prox4u/shared';
import type { AppContext, EndpointBackups, EndpointRuntime, Poller } from '../../core/poller.js';
import type { PveLimiter } from '../../core/pve-limiter.js';
// 61 TOP-F5 (plan 61) — historique quotidien des topologies + diff.
import path from 'node:path';
import { TopologyHistoryStore, TopologyHistoryWorker, topologyDailyDiff } from './topology-history.js';
import { influxTsToUnix, type SqlRow } from '../../core/influx.js';
import { fanOutQuery } from '../../core/influx-shards.js';
import { enrichRbdStorageWithCeph } from '../ceph/data.js';

const CACHE_TTL_MS = 5 * 60 * 1000;

/**
 * BKP-F (plan 33 vague 3) — entrées de rétention d'un datastore (plateau du
 * forecast de saturation) :
 * - politique de prune FUSIONNÉE des jobs couvrants (activés, `storage` = le
 *   datastore, `prune-backups` non vide) — MAX par bucket : approximation
 *   documentée quand plusieurs jobs couvrent le même datastore (l'union réelle
 *   des fichiers retenus est entre max et somme par bucket) ;
 * - taille marginale MESURÉE : moyenne des tailles des derniers fichiers de
 *   backup des guests dont le dernier fichier est sur le datastore (préfixe
 *   `datastore:` du volid — convention PVE +PBS).
 * Entrées incomplètes → `{}` (pas de plateau — comportement pré-BKP-F).
 */
export function retentionInputsFor(backups: EndpointBackups | null, datastore: string): DatastoreForecastPolicy {
  if (backups == null) return {};
  const merge = (a: PrunePolicy, b: PrunePolicy): PrunePolicy => ({
    last: Math.max(a.last, b.last),
    hourly: Math.max(a.hourly, b.hourly),
    daily: Math.max(a.daily, b.daily),
    weekly: Math.max(a.weekly, b.weekly),
    monthly: Math.max(a.monthly, b.monthly),
    yearly: Math.max(a.yearly, b.yearly),
  });
  let merged: PrunePolicy | null = null;
  for (const j of backups.jobs) {
    if (!j.enabled || j.storage !== datastore) continue;
    const p = parsePrunePolicy(j.pruneBackups);
    if (!hasPrunePolicy(p)) continue;
    merged = merged == null ? p : merge(merged, p);
  }
  if (merged == null) return {};
  const sizes = backups.states
    .filter((s) => s.lastBackupVolid != null && s.lastBackupVolid.startsWith(`${datastore}:`) && s.lastBackupSize != null && s.lastBackupSize > 0)
    .map((s) => s.lastBackupSize as number);
  const marginal = sizes.length > 0 ? sizes.reduce((a, b) => a + b, 0) / sizes.length : null;
  return { prune: merged, marginalBytesPerSnapshot: marginal };
}

/** BKP-F — backups d'un endpoint en sécurité (échec/absent → null → pas de plateau). */
async function endpointBackupsSafe(poller: Poller, endpointId: string): Promise<EndpointBackups | null> {
  try {
    return await poller.getEndpointBackups(endpointId);
  } catch {
    return null;
  }
}

interface CacheEntry<T> {
  at: number;
  value: T;
}

/** Échec de collecte d'un endpoint, avec indication si un cache périmé est servi. */
export interface NetworkTopologyError {
  endpointId: string;
  error: string;
  cached: boolean;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Supervision — phase 1B.
 * Topologie réseau auto-découverte : NICs/ponts par nœud (GET /nodes/{n}/network),
 * VM→pont via `bridge=` des interfaces netN / mpN de la config, switches physiques inférés
 * (même nom de pont + même sous-réseau = même switch — builder pur testé dans shared).
 */
export function registerSupervision(app: FastifyInstance, ctx: AppContext, poller: Poller): void {
  const topoCache = new Map<string, CacheEntry<NetworkTopology>>();
  const storageCache = new Map<string, CacheEntry<StorageInventoryEndpoint>>();
  const historyCache = new Map<string, CacheEntry<DatastoreHistoryResponse>>();

  // 61 TOP-F5 (plan 61) — historique quotidien des topologies (keep 30 j,
  // worker K2 tick 60 s) + diff dans le temps (comparaison PURE shared).
  const topoHistory = new TopologyHistoryStore(path.join(path.dirname(ctx.config.authFile ?? 'data'), 'topology-history'));
  const topoHistoryWorker = new TopologyHistoryWorker(ctx, topoHistory, ctx.endpoints);
  topoHistoryWorker.start();

  /** Diff de topologie (dernier point vs veille — `?endpoint=` requis). */
  app.get('/api/topology-history/diff', async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const endpointId = typeof q.endpoint === 'string' && q.endpoint !== '' ? q.endpoint : undefined;
    if (!endpointId) return reply.code(400).send({ error: 'endpoint requis' });
    const out = topologyDailyDiff(topoHistory, endpointId, Date.now());
    if (out == null) return reply.code(404).send({ error: 'pas-diff', message: 'au moins deux jours d\'historique requis' });
    reply.send({ endpointId, ...out, fetchedAt: Date.now() });
  });

  /** Topologie de tous les endpoints (cache 5 min par endpoint). */
  app.get('/api/network-topology', async () => {
    const topologies: NetworkTopology[] = [];
    const errors: NetworkTopologyError[] = [];
    for (const ep of ctx.endpoints) {
      const cached = topoCache.get(ep.id);
      if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
        topologies.push(cached.value);
        continue;
      }
      try {
        const value = await computeTopology(ep, ctx.pveLimiter);
        topoCache.set(ep.id, { at: Date.now(), value });
        topologies.push(value);
      } catch (err) {
        // Dégradation : cache périmé plutôt que rien ; sinon l'endpoint est omis.
        // Dans les deux cas, l'échec reste visible dans `errors` (jamais de faux OK).
        const message = errorMessage(err);
        if (cached) topologies.push(cached.value);
        errors.push({ endpointId: ep.id, error: message, cached: cached != null });
        ctx.logger.warn(`network-topology: endpoint ${ep.id} indisponible : ${message}`);
      }
    }
    return { topologies, errors };
  });

  /**
   * Inventaire stockage → VMs (hypervision, vue type vCenter). Renvoie par endpoint
   * les datastores (capacité, type, nœuds, contenus) et les VMs avec leur champ
   * `storage` (datastore du disque). Le groupement VM→datastore et les agrégats
   * sont calculés côté client (fonctions pures shared/storage-inventory).
   */
  app.get('/api/storage-inventory', async () => {
    const endpoints: StorageInventoryEndpoint[] = [];
    for (const ep of ctx.endpoints) {
      const cached = storageCache.get(ep.id);
      if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
        endpoints.push(cached.value);
        continue;
      }
      try {
        const value = await computeStorageInventory(ctx, ep);
        storageCache.set(ep.id, { at: Date.now(), value });
        endpoints.push(value);
      } catch (err) {
        if (cached) endpoints.push(cached.value);
        else ctx.logger.warn(`storage-inventory: endpoint ${ep.id} indisponible : ${(err as Error).message}`);
      }
    }
    return { endpoints };
  });

  /**
   * Historique + capacity planning par datastore (vue stockage). Renvoie pour
   * chaque datastore de l'endpoint la série temporelle d'occupation (utilisé/total)
   * et la prévision de saturation (jours avant 80/90 %, pente, projection 30 j).
   * Données issues de la mesure InfluxDB `datastore_metrics` (enregistrée par le
   * poller). Vide si InfluxDB indisponible ou si moins de 7 j d'historique.
   */
  app.get('/api/storage-datastore-history', async (req) => {
    const q = req.query as { endpoint?: string; range?: string };
    const epId = q.endpoint ?? ctx.config.defaultEndpointId;
    const range: DatastoreRange = q.range === 'month' ? 'month' : 'year';
    const ep = ctx.endpoints.find((x) => x.id === epId);
    if (!ep) return { endpointId: epId, range, datastores: [] };
    const cacheKey = `${ep.id}:${range}`;
    const cached = historyCache.get(cacheKey);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.value;
    // BKP-F — backups de l'endpoint (jobs prune + tailles mesurées) : entrées
    // du plateau de rétention du forecast. Cache poller 15 min → appel léger.
    const backups = await endpointBackupsSafe(poller, ep.id);
    const value = await computeDatastoreHistory(ctx, ep, range, backups);
    historyCache.set(cacheKey, { at: Date.now(), value });
    return value;
  });
}

/**
 * Historique d'occupation par datastore d'un endpoint.
 *
 * Source primaire : la mesure InfluxDB `datastore_metrics` — l'usage **réel**
 * de chaque datastore (lvmthin via /disks/lvmthin, lvm via /disks/lvm, dir via
 * rootfs), enregistré par le poller à chaque tick. C'est l'occupation exacte
 * (tous les disques VMs confondus, QEMU + LXC), pas un proxy.
 *
 * Backup : tant qu'InfluxDB n'a pas ≥ 7 jours d'historique, on retombe sur les
 * **RRD disque des VMs** (rrdtool, rétention ~1 an) — somme de l'usage disque des
 * VMs stockées sur chaque datastore. C'est un proxy (sous-estime les QEMU dont
 * l'usage RRD lit 0), d'où la priorité à InfluxDB dès qu'il est suffisant.
 *
 * `range` : 'year' (défaut, toute la rétention) ou 'month' (31 j).
 */
async function computeDatastoreHistory(
  ctx: AppContext,
  ep: EndpointRuntime,
  range: DatastoreRange,
  /** BKP-F — backups collectés (jobs + fichiers) : plateau de rétention du forecast. */
  backups: EndpointBackups | null,
): Promise<DatastoreHistoryResponse> {
  const empty: DatastoreHistoryResponse = { endpointId: ep.id, range, datastores: [] };
  // 1) InfluxDB (usage réel) — prioritaire dès qu'il a ≥ 7 jours.
  if (ctx.influx.enabled) {
    try {
      const fromInflux = await influxDatastoreHistory(ctx, ep, range, backups);
      if (fromInflux.legacyRawIgnoredCount) return fromInflux;
      if (fromInflux.datastores.some((d) => distinctDays(d.points) >= MIN_HISTORY_DAYS)) return fromInflux;
    } catch (err) {
      ctx.logger.warn(`storage-datastore-history(${ep.id}) : InfluxDB indisponible → backup RRD (${(err as Error).message})`);
    }
  }
  // 2) Backup RRD (1 an, proxy) — tant qu'InfluxDB est insuffisant.
  const fromRrd = await rrdDatastoreHistory(ctx, ep, range, backups);
  return fromRrd.datastores.length > 0 ? fromRrd : empty;
}

/** Seuil d'historique (jours distincts) en dessous duquel on bascule sur le backup RRD. */
const MIN_HISTORY_DAYS = 7;

/** Nombre de jours distincts couverts par une série de points. */
function distinctDays(points: DatastorePoint[]): number {
  const days = new Set<number>();
  for (const p of points) days.add(p.time - (p.time % 86_400));
  return days.size;
}

/** Historique par datastore depuis InfluxDB `datastore_metrics` (usage réel). */
async function influxDatastoreHistory(
  ctx: AppContext,
  ep: EndpointRuntime,
  range: DatastoreRange,
  backups: EndpointBackups | null,
): Promise<DatastoreHistoryResponse> {
  const window = range === 'month' ? '31 days' : '365 days';
  let rbdStorages: Set<string> | null = null;
  try {
    const storages = await ep.source.getStorage();
    rbdStorages = new Set(storages.filter((storage) => storage.type === 'rbd').map((storage) => storage.storage));
  } catch (err) {
    // Fail closed : si les types sont illisibles, on n'invente pas de série logique.
    ctx.logger.warn(`storage-datastore-history(${ep.id}) : types de stockage illisibles (${(err as Error).message})`);
  }
  const ignoredLegacyRaw = new Map<string, Set<string>>();
  // Les DEUX buckets InfluxDB :
  //  - raw (rétention 31 j) : haute résolution (un point par tick du poller)
  //  - infini (consolidated) : buckets 5 min, rétention illimitée (historique long terme)
  // On fusionne les deux et on dédoublonne par horodatage (raw prime, plus fin).
  const runHistoryQuery = async (db: 'raw' | 'agg') => {
    const base = `SELECT cluster, "storage", time, used_bytes, total_bytes
                  FROM datastore_metrics
                  WHERE time >= now() - INTERVAL '${window}' AND ${clusterFilter(ctx, ep.id)}
                  ORDER BY time`;
    const withRaw = base.replace('used_bytes, total_bytes', 'used_bytes, raw_used_bytes, total_bytes');
    try {
      return await fanOutQuery<SqlRow>(ctx, db, withRaw);
    } catch (err) {
      if (!/No field named raw_used_bytes/i.test((err as Error).message)) throw err;
      // Les buckets consolidés plus anciens n'ont pas ce champ : leurs points
      // RBD seront exclus par le garde-fou de base de calcul, sans panne globale.
      return await fanOutQuery<SqlRow>(ctx, db, base);
    }
  };
  const [rawRows, aggRows] = await Promise.all([runHistoryQuery('raw'), runHistoryQuery('agg')]);
  // Par (storage, time) : le point raw (fin) prime sur le point consolidé (5 min).
  const byKey = new Map<string, { storage: string; point: DatastorePoint }>();
  const add = (r: SqlRow, raw: boolean) => {
    const cluster = String(r.cluster ?? ep.id);
    if (cluster !== ep.id) return;
    const storage = String(r.storage ?? '');
    const total = Number(r.total_bytes ?? 0);
    if (!storage || total <= 0) return;
    const time = influxTsToUnix(r.time);
    const key = `${cluster}@${storage}@${time}`;
    if (rbdStorages === null || (rbdStorages.has(storage) && r.raw_used_bytes == null)) {
      const ignored = ignoredLegacyRaw.get(storage) ?? new Set<string>();
      ignored.add(key);
      ignoredLegacyRaw.set(storage, ignored);
      return;
    }
    const existing = byKey.get(key);
    // raw remplace consolidé ; consolidé n'écrase pas un point raw déjà présent.
    if (existing && raw === false) return;
    byKey.set(key, { storage, point: { time, used: Number(r.used_bytes ?? 0), total } });
  };
  for (const r of aggRows) add(r, false);
  for (const r of rawRows) add(r, true);
  const byStorage = new Map<string, { total: number; points: DatastorePoint[] }>();
  for (const { storage, point } of byKey.values()) {
    const e = byStorage.get(storage) ?? { total: point.total, points: [] };
    e.points.push(point);
    byStorage.set(storage, e);
  }
  const datastores = [...byStorage.entries()].map(([storage, { total, points }]) => {
    points.sort((a, b) => a.time - b.time);
    const ignoredCount = ignoredLegacyRaw.get(storage)?.size ?? 0;
    return {
      storage,
      totalBytes: points[points.length - 1]?.total ?? total,
      points,
      forecast: buildDatastoreForecast(points, retentionInputsFor(backups, storage)),
      ...(ignoredCount > 0 ? { legacyRawIgnoredCount: ignoredCount } : {}),
    };
  });
  datastores.sort((a, b) => a.storage.localeCompare(b.storage));
  const totalIgnored = [...ignoredLegacyRaw.values()].reduce((sum, keys) => sum + keys.size, 0);
  return {
    endpointId: ep.id,
    range,
    datastores,
    ...(totalIgnored > 0 ? { legacyRawIgnoredCount: totalIgnored } : {}),
  };
}

/** Lecture Storage avec enrichissement RBD depuis les mesures Ceph v2 scopées. */
async function getStorageForInventory(ctx: AppContext, ep: EndpointRuntime): Promise<PveStorage[]> {
  const storages = await ep.source.getStorage();
  const result = await enrichRbdStorageWithCeph(ctx, {
    nodes: ep.sites.flatMap((site) => site.nodes ?? []),
    endpointId: ep.id,
  }, storages);
  return result.storages;
}

/**
 * Backup RRD : somme de l'usage disque (RRD `disk`) des VMs stockées sur chaque
 * datastore, sur la rétention RRD (~1 an). Proxy de l'occupation — sous-estime
 * les QEMU (usage RRD = 0). `range` pilote la résolution (year=hebdo, month=jour).
 */
async function rrdDatastoreHistory(
  ctx: AppContext,
  ep: EndpointRuntime,
  range: DatastoreRange,
  backups: EndpointBackups | null,
): Promise<DatastoreHistoryResponse> {
  const timeframe = range === 'month' ? 'month' : 'year';
  const empty: DatastoreHistoryResponse = { endpointId: ep.id, range, datastores: [] };
  try {
    const [storages, resources] = await Promise.all([getStorageForInventory(ctx, ep), ep.source.getResources()]);
    // VMs groupées par datastore — multi-disque : chaque disque est attribué à son datastore.
    const vmsByStorage = new Map<string, PveVmResource[]>();
    for (const r of resources) {
      if (r.template) continue;
      if (r.disks && r.disks.length > 0) {
        for (const d of r.disks) {
          const arr = vmsByStorage.get(d.storage) ?? [];
          arr.push(r);
          vmsByStorage.set(d.storage, arr);
        }
      } else if (r.storage) {
        const arr = vmsByStorage.get(r.storage) ?? [];
        arr.push(r);
        vmsByStorage.set(r.storage, arr);
      }
    }
    // On parcourt TOUS les datastores (pas seulement ceux avec VMs) : un
    // datastore dir (ISOs/backups) n'a aucune VM donc aucun RRD disque, mais un
    // usage réel connu → on lui synthétise une ligne plate à cet usage.
    const datastores: DatastoreHistoryResponse['datastores'] = [];
    const now = Math.floor(Date.now() / 1000);
    const daySec = 86_400;
    const days = range === 'month' ? 31 : 365;
    for (const s of storages) {
      const storage = s.storage;
      const total = s.total ?? 0;
      const realUsed = s.used ?? 0;
      if (total <= 0 && realUsed <= 0) continue; // datastore sans capacité connue → ignoré
      const vms = vmsByStorage.get(storage) ?? [];
      let points: DatastorePoint[];
      if (vms.length > 0) {
        // Une VM peut apparaître plusieurs fois (multi-disque même datastore) → dédoublonner.
        const unique = [...new Map(vms.map((v) => [`${v.node}/${v.vmid}`, v])).values()];
        // D7 (S4.4 pilote) : chaque appel RRD passe par le budget PVE GLOBAL de
        // l'endpoint (ctx.pveLimiter — partagé avec poller/inventaire/… qui
        // migreront) ; le mapLimitCollect local (5) reste le bornage par vague.
        const rrds = await mapLimitCollect(unique, 5, (v) =>
          ctx.pveLimiter
            ? ctx.pveLimiter.run(ep.id, () => ep.source.getRrddata('vm', v.node, v.vmid, timeframe, v.type))
            : ep.source.getRrddata('vm', v.node, v.vmid, timeframe, v.type),
        );
        const byTime = new Map<number, number>();
        for (const rrd of rrds) for (const p of rrd) if (p.disk !== null) byTime.set(p.time, (byTime.get(p.time) ?? 0) + p.disk);
        // Le RRD sous-estime les QEMU (disk = 0). Si la somme RRD est ~0 mais que
        // le datastore a un usage réel connu, on affiche une ligne plate à l'usage
        // réel plutôt qu'une courbe trompeuse à 0 %. Dès que InfluxDB a ≥ 7 j, on
        // bascule sur l'usage réel historique (plus besoin de ce repli).
        const maxRrd = byTime.size > 0 ? Math.max(...byTime.values()) : 0;
        const rrdBlind = total > 0 && maxRrd <= total * 0.001 && realUsed > 0;
        if (byTime.size > 0) {
          points = [...byTime.entries()].map(([time, used]) => ({ time, used: rrdBlind ? realUsed : used, total }));
        } else {
          // VMs sans RRD disque (trop récentes) → ligne plate à l'usage réel (0 % si vide).
          points = flatSeries(now, days, daySec, realUsed, total);
        }
      } else {
        // Datastore SANS VM (dir ISOs/backups) ou VIDE : pas de RRD → ligne plate à
        // l'usage réel (0 % si vide). Toujours une courbe, jamais « aucun historique ».
        points = flatSeries(now, days, daySec, realUsed, total);
      }
      if (points.length > 0) {
        datastores.push({ storage, totalBytes: total, points, forecast: buildDatastoreForecast(points, retentionInputsFor(backups, storage)) });
      }
    }
    datastores.sort((a, b) => a.storage.localeCompare(b.storage));
    return { endpointId: ep.id, range, datastores };
  } catch (err) {
    ctx.logger.warn(`storage-datastore-history(${ep.id}) : backup RRD en échec : ${(err as Error).message}`);
    return empty;
  }
}

/**
 * Série temporelle plate à un niveau d'usage constant — repli quand il n'y a
 * pas d'historique mesurable (datastore sans VM, VMs sans RRD). Donne au moins
 * une courbe + un forecast « stable » au lieu de « aucun historique ».
 */
function flatSeries(now: number, days: number, daySec: number, used: number, total: number): DatastorePoint[] {
  return Array.from({ length: days }, (_, i) => ({
    time: now - (days - 1 - i) * daySec,
    used,
    total,
  }));
}

/** map avec concurrence limitée, collecte les résultats. */
async function mapLimitCollect<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (i < items.length) {
        const idx = i++;
        out[idx] = await fn(items[idx]);
      }
    }),
  );
  return out;
}

/** Filtre SQL strict « cluster = endpoint ». Les lignes legacy sans tag sont exclues plutôt que attribuées au défaut. */
export function clusterFilter(_ctx: AppContext, epId: string): string {
  const literal = `'${epId.replace(/'/g, "''")}'`;
  return `cluster = ${literal}`;
}

/** Datastores + VMs (avec leur datastore) d'un endpoint, depuis sa source. */
async function computeStorageInventory(ctx: AppContext, ep: EndpointRuntime): Promise<StorageInventoryEndpoint> {
  const [storages, resources] = await Promise.all([getStorageForInventory(ctx, ep), ep.source.getResources()]);
  const vms: StorageVmRef[] = [];
  for (const r of resources) {
    if (r.template) continue; // les templates ne sont pas des workloads
    // Multi-disque : une référence par (VM, datastore), taille = Σ des disques de
    // la VM sur ce datastore (config `size=`). Une VM à disques sur N datastores
    // apparaît donc sur N datastores.
    if (r.disks && r.disks.length > 0) {
      const byStorage = new Map<string, number>();
      for (const d of r.disks) byStorage.set(d.storage, (byStorage.get(d.storage) ?? 0) + d.sizeBytes);
      for (const [storage, sizeBytes] of byStorage) {
        vms.push({ vmid: r.vmid, name: r.name, node: r.node, status: r.status, diskBytes: sizeBytes, storage });
      }
      continue;
    }
    // Repli : disques non parsés → disque principal (storage + maxdisk).
    if (!r.storage) continue;
    vms.push({
      vmid: r.vmid,
      name: r.name,
      node: r.node,
      status: r.status,
      diskBytes: r.maxdisk ?? 0,
      storage: r.storage,
    });
  }
  return { endpointId: ep.id, storages, vms };
}

/**
 * Complète les interfaces de config avec les IPs live du guest agent (jointure par MAC) :
 * - `nets[].ip` ← IP primaire (IPv4 d'abord) quand la config n'en a pas ;
 * - `agentIps` ← liste complète par interface (v4 + v6), absente si aucune jointure.
 */
export function enrichVmAgentIps(
  nets: ParsedVmNet[],
  agentNets: VmAgentNetIf[],
): { nets: ParsedVmNet[]; agentIps?: Record<string, string[]> } {
  const joined = matchAgentNetsByMac(nets, agentNets);
  if (joined.size === 0) return { nets };
  const agentIps = Object.fromEntries(joined);
  return {
    nets: nets.map((n) => {
      const ips = agentIps[n.iface];
      return !n.ip && ips?.length ? { ...n, ip: primaryAgentIp(ips) ?? null } : n;
    }),
    agentIps,
  };
}

/** Assemble la topologie d'un endpoint depuis sa source (réseau nœuds + ressources VMs). */
// WIF-E3 (plan 45) — exportée pour réutilisation par le collect whatif
// (join de la topologie physique dans le scénario panne réseau physique).
// Les appels PVE sous-jacents sont déjà mis en cache (getNetwork poller,
// config VM 1 h, agent 60 s) + cache 5 min interne à la route.
export async function computeTopology(ep: EndpointRuntime, limiter?: PveLimiter): Promise<NetworkTopology> {
  // Les lectures globales passent aussi par le budget de l'endpoint. En l'absence
  // de limiteur (mocks/anciens tests), elles conservent le comportement historique.
  const run = <T>(fn: () => Promise<T>): Promise<T> => (limiter ? limiter.run(ep.id, fn) : fn());
  const [nodeNets, resources] = await Promise.all([run(() => ep.source.getNetwork()), run(() => ep.source.getResources())]);

  const workloads = resources.filter((r) => !r.template); // les templates ne sont pas des workloads réseau

  const loadVm = async (r: PveVmResource): Promise<TopologyVm> => {
    let configError: string | undefined;
    let nets: ParsedVmNet[] = [];
    try {
      const cfg = await ep.source.getVmConfig(r.node, r.vmid, r.type);
      if (cfg == null) configError = 'configuration VM indisponible';
      else nets = cfg.nets ?? [];
    } catch (err) {
      configError = `configuration VM indisponible : ${errorMessage(err)}`;
    }

    let enriched: { nets: ParsedVmNet[]; agentIps?: Record<string, string[]> } = { nets };
    // Si la config est illisible, ne pas inventer de jointure agent sur des nets vides.
    if (r.status === 'running' && configError == null) {
      try {
        // IPs live par interface (guest agent QEMU / netns LXC PVE ≥ 9 — cache 60 s).
        const live =
          r.type === 'qemu' ? await ep.source.getVmAgentNets(r.node, r.vmid) : await ep.source.getLxcInterfaces(r.node, r.vmid);
        enriched = enrichVmAgentIps(nets, live);
      } catch (err) {
        // La config reste exploitable, mais les IPs live sont explicitement inconnues.
        configError = `IPs live indisponibles : ${errorMessage(err)}`;
      }
    }

    return {
      vmid: r.vmid,
      name: r.name,
      type: r.type,
      status: r.status,
      node: r.node,
      nets: enriched.nets,
      agentIps: enriched.agentIps,
      netInBps: r.netin,
      netOutBps: r.netout,
      ...(configError ? { configError } : {}),
    };
  };

  // PveLimiter.map borne les tâches VM et utilise le budget GLOBAL de l'endpoint.
  // Le callback ne rappelle pas `run` : cela éviterait un auto-deadlock à concurrence 1.
  let vms: TopologyVm[];
  if (limiter) {
    vms = await limiter.map(ep.id, workloads, loadVm);
  } else {
    vms = [];
    for (const r of workloads) vms.push(await loadVm(r));
  }

  return buildTopology({
    endpointId: ep.id,
    nodes: nodeNets.map((n) => ({
      node: n.node,
      online: n.online,
      ip: n.ip,
      nics: n.nics,
      bridges: n.bridges,
      bonds: n.bonds, // TOP-A — la sémantique d'impact bond ne s'active que si peuplé
    })),
    vms,
  });
}
