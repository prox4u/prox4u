import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { InfluxConsolidationInstance, InfluxConsolidationState } from '@prox4u/shared';
import { buildLine, influxTsToUnix, type InfluxClient, type SqlRow } from './influx.js';
import { shardClientsWithIds } from './influx-shards.js';
import type { AppContext } from './poller.js';

const WINDOW_SEC = 300;
/** backfill par tranches d'un jour (évite les requêtes géantes après un long arrêt) */
const CHUNK_SEC = 86_400;

interface State {
  /** borne haute consolidée (exclusive), unix seconds */
  lastTs: number;
}

function num(v: string | number | null | undefined): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Consolidateur : toutes les 5 min, agrège la fenêtre [lastTs, now-5min] de la
 * base raw (buckets 5 min par nœud / par VM) vers la base consolidated.
 *
 * - ne traite que des fenêtres complètes (pas de bucket partiel) ;
 * - reprise après arrêt via data/consolidation-state.json (tmp+rename) ;
 * - en cas d'échec, lastTs n'avance pas → la fenêtre est retravaillée au cycle suivant.
 */
export class InfluxConsolidator {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private lastTs: number;
  private stateFile: string;

  // --- INF-B/B1 : état exposé par getState() (add-only) -------------------------
  /** début du dernier cycle (ms) — null si jamais lancé. */
  private lastCycleAt: number | null = null;
  /** durée du dernier cycle (ms). */
  private lastCycleMs: number | null = null;
  /** lignes totales écrites au dernier cycle (toutes instances). */
  private lastCycleRows = 0;
  /** cycles consécutifs en échec. */
  private consecutiveFailures = 0;
  /** dernière erreur de cycle (null si aucune). */
  private lastError: string | null = null;
  /** dernière réécriture réussie + lignes PAR INSTANCE (clé = endpointId ?? null). */
  private readonly instanceState = new Map<string | null, { rowsWritten: number; lastSuccessAt: number }>();
  /** true dès qu'une donnée est consolidée (état restauré au boot OU cycle réussi) — sinon `lastTs`/`lagSec` = null (pas de faux « à jour »). */
  private consolidated = false;

  constructor(private ctx: AppContext) {
    const here = path.dirname(fileURLToPath(import.meta.url));
    // src/core → racine du repo (4 niveaux)
    const repoRoot = path.resolve(here, '../../../..');
    // hors de data/influxdb/ : ce dossier est chown'é au user du conteneur Docker
    this.stateFile = path.join(repoRoot, 'data/consolidation-state.json');
    // sans état : on repart de la fenêtre précédente (rattrape les écritures
    // d'une instance antérieure si la base raw en contient)
    const restored = this.readState();
    this.lastTs = restored ?? Math.floor(Date.now() / 1000) - WINDOW_SEC;
    this.consolidated = restored != null;
  }

  start(): void {
    if (!this.ctx.influx.enabled || this.ctx.config.mock) return;
    this.ctx.logger.info(`consolidateur InfluxDB actif (fenêtre ${WINDOW_SEC / 60} min, reprise à t=${this.lastTs})`);
    void this.run();
    this.timer = setInterval(() => void this.run(), WINDOW_SEC * 1_000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private readState(): number | null {
    try {
      if (!existsSync(this.stateFile)) return null;
      const s = JSON.parse(readFileSync(this.stateFile, 'utf8')) as State;
      return Number.isInteger(s.lastTs) && s.lastTs > 0 ? s.lastTs : null;
    } catch {
      return null;
    }
  }

  private writeState(): void {
    try {
      mkdirSync(path.dirname(this.stateFile), { recursive: true });
      const tmp = `${this.stateFile}.tmp`;
      writeFileSync(tmp, JSON.stringify({ lastTs: this.lastTs }));
      renameSync(tmp, this.stateFile);
    } catch (err) {
      this.ctx.logger.warn(`consolidateur : état non sauvegardé (${(err as Error).message})`);
    }
  }

  private async run(): Promise<void> {
    if (this.running) return;
    this.running = true;
    const startedAt = Date.now();
    // lignes écrites PAR INSTANCE pendant ce cycle (clé = endpointId ?? null).
    const cycleRows = new Map<string | null, number>();
    try {
      const end = Math.floor(Date.now() / 1000) - WINDOW_SEC;
      if (end <= this.lastTs) return;
      let from = this.lastTs;
      while (from < end) {
        const to = Math.min(from + CHUNK_SEC, end);
        await this.consolidateRange(from, to, cycleRows);
        from = to;
      }
      this.lastTs = end;
      this.writeState();
      // succès du cycle : horodatage + lignes par instance, échecs remis à zéro.
      this.consolidated = true;
      const doneAt = Date.now();
      this.lastCycleAt = startedAt;
      this.lastCycleMs = doneAt - startedAt;
      this.lastCycleRows = [...cycleRows.values()].reduce((a, b) => a + b, 0);
      for (const [key, rows] of cycleRows) this.instanceState.set(key, { rowsWritten: rows, lastSuccessAt: doneAt });
      this.consecutiveFailures = 0;
      this.lastError = null;
    } catch (err) {
      this.consecutiveFailures++;
      this.lastError = (err as Error).message;
      this.ctx.logger.warn(`consolidateur : cycle en échec (${(err as Error).message}) — reprise au prochain cycle`);
    } finally {
      this.running = false;
    }
  }

  /**
   * INF-B/B1 — état du consolidateur (GET /api/influxdb `consolidation`) :
   * borne consolidée + retard, dernier cycle (début/durée/lignes), échecs
   * consécutifs, dernière erreur, et état PAR INSTANCE (globale + shards).
   * Pur (aucun accès InfluxDB) — appelable à tout moment.
   */
  getState(): InfluxConsolidationState {
    const nowSec = Math.floor(Date.now() / 1000);
    const instances: InfluxConsolidationInstance[] = [...this.instanceState.entries()].map(([endpointId, s]) => ({
      endpointId,
      rowsWritten: s.rowsWritten,
      lastSuccessAt: s.lastSuccessAt,
    }));
    // Instance globale toujours présente (même sans cycle réussi) pour une UI stable.
    if (!instances.some((i) => i.endpointId === null)) instances.unshift({ endpointId: null, rowsWritten: 0, lastSuccessAt: null });
    instances.sort((a, b) => (a.endpointId ?? '').localeCompare(b.endpointId ?? ''));
    return {
      active: this.ctx.influx.enabled && !this.ctx.config.mock,
      windowSec: WINDOW_SEC,
      lastTs: this.consolidated ? this.lastTs : null,
      lagSec: this.consolidated ? Math.max(0, nowSec - this.lastTs) : null,
      lastCycle: this.lastCycleAt != null ? { startedAt: this.lastCycleAt, durationMs: this.lastCycleMs, rowsWritten: this.lastCycleRows } : null,
      consecutiveFailures: this.consecutiveFailures,
      lastError: this.lastError,
      instances,
    };
  }

  /**
   * Agrège [from, to) de raw vers consolidated (buckets 5 min) — pour CHAQUE
   * client (global + shards, GitHub #18). Chaque instance consolide ses propres
   * données (son endpoint). Idempotent : re-consolider une fenêtre réécrit les
   * mêmes lignes (même timestamp) → sur-écriture, pas de doublon.
   */
  private async consolidateRange(from: number, to: number, cycleRows: Map<string | null, number>): Promise<void> {
    for (const { client, endpointId } of shardClientsWithIds(this.ctx)) {
      const key = endpointId ?? null;
      const rows = await this.consolidateClient(client, from, to);
      cycleRows.set(key, (cycleRows.get(key) ?? 0) + rows);
    }
  }

  private async consolidateClient(influx: InfluxClient, from: number, to: number): Promise<number> {
    // bornes ISO UTC : DataFusion ne coerce pas timestamp >= entier
    const iso = (ts: number) => new Date(ts * 1000).toISOString().replace('.000Z', 'Z');
    // lignes legacy (avant le tag cluster) → endpoint par défaut
    const def = this.ctx.config.defaultEndpointId;
    const clusterCol = `COALESCE(cluster, '${def}')`;
    // INF-B/B1 : comptage des lignes écrites (retourné pour l'état par instance).
    let written = 0;
    const wl = (lines: string[]): Promise<unknown> => {
      written += lines.length;
      return influx.writeLp(influx.aggDb, lines);
    };

    const nodeRows = await influx.querySql<SqlRow>(
      influx.rawDb,
      `SELECT date_bin(INTERVAL '5 minutes', time) AS t, ${clusterCol} AS cluster, node,
              AVG(cpu_pct) AS cpu_pct, AVG(ram_pct) AS ram_pct, AVG(disk_pct) AS disk_pct
        FROM node_metrics WHERE time >= '${iso(from)}' AND time < '${iso(to)}'
        GROUP BY t, cluster, node ORDER BY t`,
    );
    const nodeLines = nodeRows.map((r) =>
      buildLine(
        'node_metrics',
        { cluster: String(r.cluster), node: String(r.node) },
        {
          cpu_pct: round2(num(r.cpu_pct)),
          ram_pct: round2(num(r.ram_pct)),
          disk_pct: round2(num(r.disk_pct)),
        },
        influxTsToUnix(r.t),
      ),
    );
    if (nodeLines.length > 0) await wl(nodeLines);

    // Trafic réseau du nœud (mesure dédiée — voir poller.writeInflux).
    const netRows = await influx.querySql<SqlRow>(
      influx.rawDb,
      `SELECT date_bin(INTERVAL '5 minutes', time) AS t, ${clusterCol} AS cluster, node,
              AVG(net_in_bps) AS net_in_bps, AVG(net_out_bps) AS net_out_bps
        FROM node_net WHERE time >= '${iso(from)}' AND time < '${iso(to)}'
        GROUP BY t, cluster, node ORDER BY t`,
    );
    const netLines = netRows.map((r) =>
      buildLine(
        'node_net',
        { cluster: String(r.cluster), node: String(r.node) },
        {
          net_in_bps: Math.round(num(r.net_in_bps)),
          net_out_bps: Math.round(num(r.net_out_bps)),
        },
        influxTsToUnix(r.t),
      ),
    );
    if (netLines.length > 0) await wl(netLines);

    // Stockage VM (endpoint) : mêmes buckets 5 min que node_metrics.
    const storageRows = await influx.querySql<SqlRow>(
      influx.rawDb,
      `SELECT date_bin(INTERVAL '5 minutes', time) AS t, ${clusterCol} AS cluster,
              AVG(used_bytes) AS used, AVG(total_bytes) AS total
        FROM storage_metrics WHERE time >= '${iso(from)}' AND time < '${iso(to)}'
        GROUP BY t, cluster ORDER BY t`,
    );
    const storageLines = storageRows.map((r) =>
      buildLine(
        'storage_metrics',
        { cluster: String(r.cluster) },
        {
          used_bytes: Math.round(num(r.used)),
          total_bytes: Math.round(num(r.total)),
        },
        influxTsToUnix(r.t),
      ),
    );
    if (storageLines.length > 0) await wl(storageLines);

    // Occupation disque : champ absent de la base si aucune VM QEMU running avec agent
    // n'a écrit dans cette fenêtre (ex. fenêtre ne contenant que le cluster de test).
    // InfluxDB 3 Core lève « No field named » sur un champ absent du scan → repli sans
    // ces deux champs (sinon lastTs resterait bloqué sur la fenêtre à jamais).
    const vmDiskSelect = `, AVG(disk_bytes) AS disk_bytes, AVG(disk_alloc_bytes) AS disk_alloc_bytes`;
    const vmSql = (disk: string) =>
      `SELECT date_bin(INTERVAL '5 minutes', time) AS t, ${clusterCol} AS cluster, node, vmid, name,
              AVG(cpu_pct) AS cpu_pct, AVG(mem_bytes) AS mem_bytes,
              AVG(disk_read_bps) AS disk_read_bps, AVG(disk_write_bps) AS disk_write_bps,
              AVG(net_in_bps) AS net_in_bps, AVG(net_out_bps) AS net_out_bps${disk}
        FROM vm_metrics WHERE time >= '${iso(from)}' AND time < '${iso(to)}'
        GROUP BY t, cluster, node, vmid, name ORDER BY t`;
    let vmRows: SqlRow[];
    try {
      vmRows = await influx.querySql<SqlRow>(influx.rawDb, vmSql(vmDiskSelect));
    } catch (err) {
      if (/No field named (disk_bytes|disk_alloc_bytes)/.test((err as Error).message ?? '')) {
        vmRows = await influx.querySql<SqlRow>(influx.rawDb, vmSql(''));
      } else {
        throw err;
      }
    }
    const vmLines = vmRows.map((r) => {
      const fields: Record<string, number> = {
        cpu_pct: round2(num(r.cpu_pct)),
        mem_bytes: Math.round(num(r.mem_bytes)),
          // champs absents sur les anciennes lignes raw → AVG NULL → 0 (fenêtres pré-extension du poller)
          disk_read_bps: Math.round(num(r.disk_read_bps)),
          disk_write_bps: Math.round(num(r.disk_write_bps)),
          net_in_bps: Math.round(num(r.net_in_bps)),
          net_out_bps: Math.round(num(r.net_out_bps)),
        };
        // Occupation disque (réelle) : omise si la fenêtre n'en contient pas (agent indispo / VM récente).
        if (r.disk_bytes != null) fields.disk_bytes = Math.round(num(r.disk_bytes));
        if (r.disk_alloc_bytes != null) fields.disk_alloc_bytes = Math.round(num(r.disk_alloc_bytes));
        return buildLine(
          'vm_metrics',
          { cluster: String(r.cluster), node: String(r.node), vmid: String(r.vmid), name: String(r.name ?? '') },
          fields,
          influxTsToUnix(r.t),
        );
      });
    if (vmLines.length > 0) await wl(vmLines);

    // Occupation disque PAR FILESYSTEM (mesure vm_fs du poller) — état (gauge), pas un flux →
    // MAX sur la fenêtre (valeur représentative), une série par point de montage. Mesure
    // récente : si aucune ligne vm_fs dans la fenêtre, la requête lève « No field named » → repli.
    const fsDiskSelect = `, MAX(used_bytes) AS used_bytes, MAX(total_bytes) AS total_bytes`;
    const fsSql = (disk: string) =>
      `SELECT date_bin(INTERVAL '5 minutes', time) AS t, ${clusterCol} AS cluster, node, vmid, name, mountpoint, dev${disk}
         FROM vm_fs WHERE time >= '${iso(from)}' AND time < '${iso(to)}'
         GROUP BY t, cluster, node, vmid, name, mountpoint, dev ORDER BY t`;
    let fsRows: SqlRow[] = [];
    try {
      fsRows = await influx.querySql<SqlRow>(influx.rawDb, fsSql(fsDiskSelect));
    } catch (err) {
      if (/No field named/.test((err as Error).message ?? '')) {
        fsRows = await influx.querySql<SqlRow>(influx.rawDb, fsSql(''));
      } else if (!/cannot find table|table vm_fs|does not exist/i.test((err as Error).message ?? '')) {
        throw err;
      }
    }
    const fsLines = fsRows
      .filter((r) => r.used_bytes != null)
      .map((r) =>
        buildLine(
          'vm_fs',
          {
            cluster: String(r.cluster),
            node: String(r.node),
            vmid: String(r.vmid),
            name: String(r.name ?? ''),
            mountpoint: String(r.mountpoint ?? '/'),
            dev: String(r.dev ?? ''),
          },
          {
            used_bytes: Math.round(num(r.used_bytes)),
            total_bytes: Math.round(num(r.total_bytes)),
          },
          influxTsToUnix(r.t),
        ),
      );
    if (fsLines.length > 0) await wl(fsLines);

    // Occupation réelle par datastore (mesure datastore_metrics du poller) —
    // agrégée dans le bucket infini pour que l'historique d'occupation survive
    // aux 31 j de rétention raw. Dernier point de chaque fenêtre (l'usage est un
    // état, pas un flux → on ne fait pas de moyenne).
    // raw_used_bytes doit suivre le même chemin que used/total pour que le
    // garde-fou RBD puisse prouver la base logique des nouveaux buckets.
    const dsSql = (withRaw: boolean) =>
      `SELECT date_bin(INTERVAL '5 minutes', time) AS t, ${clusterCol} AS cluster, storage,
              MAX(used_bytes) AS used, MAX(total_bytes) AS total${withRaw ? ', MAX(raw_used_bytes) AS raw_used' : ''}
        FROM datastore_metrics WHERE time >= '${iso(from)}' AND time < '${iso(to)}'
        GROUP BY t, cluster, storage ORDER BY t`;
    let dsRows: SqlRow[];
    try {
      dsRows = await influx.querySql<SqlRow>(influx.rawDb, dsSql(true));
    } catch (err) {
      // Les tables raw anciennes ou non-RBD peuvent ne pas avoir ce champ.
      // Le repli est local à ce client/shard : les autres shards conservent
      // leur schéma complet.
      if (!/No field named\s+['"`]?raw_used_bytes/i.test((err as Error).message ?? '')) throw err;
      dsRows = await influx.querySql<SqlRow>(influx.rawDb, dsSql(false));
    }
    const dsLines = dsRows.map((r) => {
      const fields: Record<string, number> = {
        used_bytes: Math.round(num(r.used)),
        total_bytes: Math.round(num(r.total)),
      };
      const rawUsed = r.raw_used == null || (typeof r.raw_used === 'string' && r.raw_used.trim() === '')
        ? null
        : Number(r.raw_used);
      if (rawUsed != null && Number.isFinite(rawUsed)) fields.raw_used_bytes = Math.round(rawUsed);
      return buildLine(
        'datastore_metrics',
        { cluster: String(r.cluster), storage: String(r.storage) },
        fields,
        influxTsToUnix(r.t),
      );
    });
    if (dsLines.length > 0) await wl(dsLines);

    // --- Tables Telegraf (buckets 15 min) ---
    // Ces mesures arrivent toutes les 10 s ; on agrège en 15 min pour conserver
    // un historique plus long dans consolidated (∞) que les 31 j de raw.

    // SMART : dernier état par (node, device) dans la fenêtre (gauge → MAX/MIN)
    try {
      const smartRows = await influx.querySql<SqlRow>(
        influx.rawDb,
        `SELECT date_bin(INTERVAL '15 minutes', time) AS t, node, device,
                min(model) AS model, min(serial_no) AS serial_no,
                min(health_ok) AS health_ok, max(temp_c) AS temp_c,
                max(power_on_hours) AS power_on_hours,
                max(power_cycle_count) AS power_cycle_count,
                max(reallocated_sectors_count) AS reallocated_sectors_count,
                max(pending_sector_count) AS pending_sector_count,
                max(uncorrectable_sector_count) AS uncorrectable_sector_count,
                max(udma_crc_errors) AS udma_crc_errors,
                max(percentage_used) AS percentage_used,
                min(available_spare) AS available_spare,
                max(critical_warning) AS critical_warning
         FROM smart_device WHERE time >= '${iso(from)}' AND time < '${iso(to)}'
         GROUP BY t, node, device ORDER BY t`,
      );
      const smartLines = smartRows.map((r) => {
        const fields: Record<string, number | string> = {
          temp_c: round2(num(r.temp_c)),
        };
        // Santé SMART tri-state : on ne write `health_ok` que si la fenêtre en
        // contient au moins une valeur (min() ignore les NULL). NULL partout =
        // champ absent dans le bucket (disque virtuel / RAID), jamais `false` —
        // `num()` rendrait 0 même pour `true`, et 0 = FAILED, pas inconnu.
        if (r.health_ok != null) {
          // InfluxDB 3 renvoie un boolean `true`/`false` (pas un nombre) → cast en unknown.
          const v = r.health_ok as unknown;
          fields.health_ok = v === true || v === 1 || v === 'true' || v === 'True' ? 1 : 0;
        }
        if (r.power_on_hours != null) fields.power_on_hours = Math.round(num(r.power_on_hours));
        if (r.power_cycle_count != null) fields.power_cycle_count = Math.round(num(r.power_cycle_count));
        if (r.reallocated_sectors_count != null) fields.reallocated_sectors_count = Math.round(num(r.reallocated_sectors_count));
        if (r.pending_sector_count != null) fields.pending_sector_count = Math.round(num(r.pending_sector_count));
        if (r.uncorrectable_sector_count != null) fields.uncorrectable_sector_count = Math.round(num(r.uncorrectable_sector_count));
        if (r.udma_crc_errors != null) fields.udma_crc_errors = Math.round(num(r.udma_crc_errors));
        if (r.percentage_used != null) fields.percentage_used = round2(num(r.percentage_used));
        if (r.available_spare != null) fields.available_spare = round2(num(r.available_spare));
        if (r.critical_warning != null) fields.critical_warning = Math.round(num(r.critical_warning));
        const tags: Record<string, string> = { node: String(r.node), device: String(r.device) };
        if (r.model) tags.model = String(r.model);
        if (r.serial_no) tags.serial_no = String(r.serial_no);
        return buildLine('smart_device', tags, fields, influxTsToUnix(r.t));
      });
      if (smartLines.length > 0) await wl(smartLines);
    } catch (err) {
      if (!/cannot find table|table smart_device|does not exist|No field named/i.test((err as Error).message ?? '')) {
        throw err;
      }
    }

    // Capteurs : dernier point par (node, chip, feature)
    try {
      const sensorRows = await influx.querySql<SqlRow>(
        influx.rawDb,
        `SELECT date_bin(INTERVAL '15 minutes', time) AS t, node, chip, feature,
                max(temp_input) AS temp_input, min(temp_crit) AS temp_crit,
                max(fan_input) AS fan_input, max(in_input) AS in_input
         FROM sensors WHERE time >= '${iso(from)}' AND time < '${iso(to)}'
         GROUP BY t, node, chip, feature ORDER BY t`,
      );
      const sensorLines = sensorRows
        .filter((r) => r.temp_input != null || r.temp_crit != null || r.fan_input != null || r.in_input != null)
        .map((r) => {
          const fields: Record<string, number> = {};
          if (r.temp_input != null) fields.temp_input = round2(num(r.temp_input));
          if (r.temp_crit != null) fields.temp_crit = round2(num(r.temp_crit));
          if (r.fan_input != null) fields.fan_input = Math.round(num(r.fan_input));
          if (r.in_input != null) fields.in_input = round2(num(r.in_input));
          return buildLine(
            'sensors',
            { node: String(r.node), chip: String(r.chip), feature: String(r.feature) },
            fields,
            influxTsToUnix(r.t),
          );
        });
      if (sensorLines.length > 0) await wl(sensorLines);
    } catch (err) {
      if (!/cannot find table|table sensors|does not exist|No field named/i.test((err as Error).message ?? '')) {
        throw err;
      }
    }

    // ZFS ARC : agrégation 15 min
    try {
      const zfsRows = await influx.querySql<SqlRow>(
        influx.rawDb,
        `SELECT date_bin(INTERVAL '15 minutes', time) AS t, node,
                SUM(arcstats_hits) AS hits, SUM(arcstats_misses) AS misses,
                MAX(arcstats_size) AS size
         FROM zfs WHERE time >= '${iso(from)}' AND time < '${iso(to)}'
         GROUP BY t, node ORDER BY t`,
      );
      const zfsLines = zfsRows.map((r) =>
        buildLine(
          'zfs',
          { node: String(r.node) },
          {
            arcstats_hits: Math.round(num(r.hits)),
            arcstats_misses: Math.round(num(r.misses)),
            arcstats_size: Math.round(num(r.size)),
          },
          influxTsToUnix(r.t),
        ),
      );
      if (zfsLines.length > 0) await wl(zfsLines);
    } catch (err) {
      if (!/cannot find table|table zfs|does not exist|No field named/i.test((err as Error).message ?? '')) {
        throw err;
      }
    }

    // Unités systemd : dernier état par (node, name) — on garde uniquement les non-normales
    try {
      const unitRows = await influx.querySql<SqlRow>(
        influx.rawDb,
        `SELECT date_bin(INTERVAL '15 minutes', time) AS t, node, name,
                min(active) AS active, min(sub) AS sub, min(load) AS load
         FROM systemd_units WHERE time >= '${iso(from)}' AND time < '${iso(to)}'
           AND (active = 'failed' OR load = 'error' OR sub = 'dead')
         GROUP BY t, node, name ORDER BY t`,
      );
      const unitLines = unitRows.map((r) =>
        buildLine(
          'systemd_units',
          { node: String(r.node), name: String(r.name) },
          { active: String(r.active ?? 'unknown'), sub: String(r.sub ?? 'unknown'), load: String(r.load ?? 'unknown') },
          influxTsToUnix(r.t),
        ),
      );
      if (unitLines.length > 0) await wl(unitLines);
    } catch (err) {
      if (!/cannot find table|table systemd_units|does not exist|No field named/i.test((err as Error).message ?? '')) {
        throw err;
      }
    }
    return written;
  }
}

