import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Zip, ZipDeflate, strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { escapeFieldString, escapeTag, influxTsToUnix, type InfluxClient, type InfluxFieldType, type SqlRow } from './influx.js';
import { shardClientsWithIds } from './influx-shards.js';
import type { AppContext } from './poller.js';

/**
 * Archivage InfluxDB 3 Core (P5, plan-limites-influxdb3.md).
 *
 * `consolidated` a une rétention infinie → croissance sans borne (pas de DELETE en
 * Core). L'archiver exporte périodiquement les lignes de `consolidated` PLUS ANCIENTS
 * que `archiveAgeMs` vers des fichiers CSV (1 / table / jour) dans `archiveDir`, pour
 * un stockage long terme interrogeable hors InfluxDB (DuckDB/Excel/csvtool).
 *
 * - même pattern que le consolidateur : timer + état `data/archive-state.json`
 *   (tmp+rename) + reprise ; `lastArchivedTs` n'avance que si TOUTES les tables
 *   sont archivées avec succès ;
 * - requêtes chunkées (30 j) → toujours sous --query-file-limit ;
 * - table absente / champ absent → ignorée (pas d'échec) ;
 * - CSV (pas de writer Parquet binaire) ; seule dep : `fflate` (zéro dep
 *   transitive) pour l'export ad-hoc multi-tables → ZIP.
 */

/** Tables écrites par le consolidateur dans `consolidated` (liste de référence). */
const ARCHIVE_TABLES = [
  'node_metrics',
  'node_net',
  'storage_metrics',
  'vm_metrics',
  'vm_fs',
  'datastore_metrics',
  'smart_device',
  'sensors',
  'zfs',
  'systemd_units',
] as const;

/** 1ʳᵉ exécution : on remonte au plus à 1 an (borne le backfill initial), en secondes. */
const FIRST_RUN_LOOKBACK_SEC = 365 * 86_400;
/** Tranche de requête (jours) — reste sous --query-file-limit. */
const ARCHIVE_CHUNK_DAYS = 30;

interface State {
  /** borne haute archivée (exclusive), unix seconds */
  lastArchivedTs: number;
}

/** Échappement CSV minimal (guillemets, virgules, retours à la ligne). */
function csvEscape(v: string | number | null | undefined): string {
  if (v === null || v === undefined) return '';
  const s = String(v);
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

/**
 * Identifiant SQL DuckDB entre guillemets (guillemets internes doublés).
 * Requis pour les noms de tables avec tiret (ex. `proxmox-support`) —
 * un identifiant brut avec `-` casse le parser.
 */
function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** Convertit la valeur `time` d'une ligne en jour YYYY-MM-DD (UTC). */
function dayOf(row: SqlRow): string | null {
  const t = row.time;
  const ts = typeof t === 'number' ? t : influxTsToUnix(typeof t === 'string' ? t : null);
  if (!ts) return null;
  return new Date(ts * 1000).toISOString().slice(0, 10);
}

/** Entrée du manifeste de sauvegarde : schéma complet (time + tags + champs typés). */
interface BackupTableManifest {
  name: string;
  rows: number;
  time: string;
  tags: string[];
  fields: Array<{ name: string; type: InfluxFieldType }>;
}

/** manifest.json d'une sauvegarde (ZIP) — suffit à la restauration. */
interface BackupManifest {
  db: string;
  createdAt: string;
  influxVersion: string | null;
  tables: BackupTableManifest[];
}

/**
 * Entrée d'un ZIP écrit EN FLUX (plan 20, INF-A) : les données sont poussées
 * morceau par morceau (chaque push déverse le deflate de la tranche courante
 * vers le disque avec backpressure — mémoire bornée à UNE tranche).
 */
interface ZipEntryWriter {
  /** Pousse un morceau de données (définitif : last=false par défaut). */
  push(data: Uint8Array, last?: boolean): Promise<void>;
  /** Termine l'entrée (flush deflate + fin ZIP). À appeler après le dernier push. */
  end(): Promise<void>;
}

/**
 * Parseur CSV RFC4180 minimal (champ cité : virgules, guillemets doublés,
 * retours à la ligne). Compatible avec l'échappement de csvEscape.
 */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else field += c;
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n') {
      row.push(field);
      field = '';
      rows.push(row);
      row = [];
    } else if (c !== '\r') {
      field += c;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

export class InfluxArchiver {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private lastArchivedTs: number;
  private stateFile: string;

  constructor(private ctx: AppContext) {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const repoRoot = path.resolve(here, '../../../..');
    // hors de data/influxdb/ (chown du conteneur) — à côté de consolidation-state.json
    this.stateFile = path.join(repoRoot, 'data/archive-state.json');
    this.lastArchivedTs = this.readState() ?? Math.floor(Date.now() / 1000) - FIRST_RUN_LOOKBACK_SEC;
  }

  start(): void {
    const { influx, config } = this.ctx;
    if (!influx.enabled || config.mock) return;
    this.ctx.logger.info(
      `archiver InfluxDB actif (intervalle ${Math.round(config.influx.archiveIntervalMs / 3_600_000)} h, ` +
        `âge archivé ${Math.round(config.influx.archiveAgeMs / 86_400_000)} j, reprise à t=${this.lastArchivedTs})`,
    );
    void this.run();
    this.timer = setInterval(() => void this.run(), config.influx.archiveIntervalMs);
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
      return Number.isInteger(s.lastArchivedTs) && s.lastArchivedTs > 0 ? s.lastArchivedTs : null;
    } catch {
      return null;
    }
  }

  private writeState(): void {
    try {
      mkdirSync(path.dirname(this.stateFile), { recursive: true });
      const tmp = `${this.stateFile}.tmp`;
      writeFileSync(tmp, JSON.stringify({ lastArchivedTs: this.lastArchivedTs }));
      renameSync(tmp, this.stateFile);
    } catch (err) {
      this.ctx.logger.warn(`archiver : état non sauvegardé (${(err as Error).message})`);
    }
  }

  /**
   * Noyau d'un cycle d'archivage : archive [lastArchivedTs, cutoff) et avance
   * l'état. Renvoie la plage archivée (null si rien de nouveau à archiver).
   * Ne gère PAS le guard `running` ni le logging — c'est au caller (run/runNow).
   */
  private async doRun(): Promise<{ from: number; to: number } | null> {
    const now = Math.floor(Date.now() / 1000);
    const to = now - Math.floor(this.ctx.config.influx.archiveAgeMs / 1000); // cutoff : on n'archive que l'ancien
    const from = this.lastArchivedTs;
    if (from >= to) return null; // rien de nouveau à archiver
    await this.archiveRange(from, to);
    this.lastArchivedTs = to;
    this.writeState();
    return { from, to };
  }

  private async run(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const r = await this.doRun();
      if (r) this.ctx.logger.info(`archiver : ${r.from} → ${r.to} archivé (CSV dans ${this.ctx.config.influx.archiveDir})`);
    } catch (err) {
      // lastArchivedTs n'avance pas → reprise au cycle suivant
      this.ctx.logger.warn(`archiver : cycle en échec (${(err as Error).message}) — reprise au prochain cycle`);
    } finally {
      this.running = false;
    }
  }

  /**
   * Action manuelle : cycle d'archivage IMMÉDIAT (POST /api/influxdb/actions/archive/run).
   * Renvoie la plage archivée, ou null si un cycle est déjà en cours / rien à archiver.
   * Lève si l'archivage échoue (le caller renvoie 500).
   */
  async runNow(): Promise<{ from: number; to: number } | null> {
    if (this.running) return null;
    this.running = true;
    try {
      return await this.doRun();
    } finally {
      this.running = false;
    }
  }

  /**
   * Action manuelle : réinitialise l'état d'archivage (POST /api/influxdb/actions/archive/reset)
   * → re-archivage depuis 1 an (FIRST_RUN_LOOKBACK_SEC). Renvoie la nouvelle borne.
   */
  resetState(): number {
    this.lastArchivedTs = Math.floor(Date.now() / 1000) - FIRST_RUN_LOOKBACK_SEC;
    this.writeState();
    return this.lastArchivedTs;
  }

  /**
   * État de l'archivage (GET /api/influxdb) : borne archivée, dossier, nb de
   * fichiers CSV + taille totale. Défensif : dossier absent → 0 fichier.
   */
  getState(): { lastArchivedTs: number; archiveDir: string; fileCount: number; totalBytes: number } {
    let fileCount = 0;
    let totalBytes = 0;
    // Récursif : les shards écrivent dans des sous-dossiers `/<endpointId>/`
    // (GitHub #18) — on compte les CSV de la racine ET des sous-dossiers.
    const walk = (dir: string): void => {
      for (const f of readdirSync(dir)) {
        const full = path.join(dir, f);
        const st = statSync(full);
        if (st.isDirectory()) walk(full);
        else if (f.endsWith('.csv')) {
          fileCount++;
          totalBytes += st.size;
        }
      }
    };
    try {
      walk(this.ctx.config.influx.archiveDir);
    } catch {
      // dossier absent (jamais archivé) → 0
    }
    return { lastArchivedTs: this.lastArchivedTs, archiveDir: this.ctx.config.influx.archiveDir, fileCount, totalBytes };
  }

  /**
   * Requiert [from, to) d'une table (chunké 30 j) et construit le CSV en mémoire
   * (entête + lignes, `\n` final). Table absente → 0 ligne (querySqlChunked
   * ignore « cannot find table »). `db`/`table` sont validés par le caller.
   */
  async tableCsv(db: string, table: string, from: number, to: number): Promise<{ csv: string; rows: number }> {
    const influx = this.ctx.influx;
    const rows = await influx.querySqlChunked<SqlRow>(
      db,
      (_f, _t) => `SELECT * FROM ${quoteIdent(table)} WHERE time >= '${_f}' AND time < '${_t}' ORDER BY time`,
      from,
      to,
      { chunkDays: ARCHIVE_CHUNK_DAYS },
    );
    if (rows.length === 0) return { csv: '', rows: 0 };
    const columns = Object.keys(rows[0]);
    const lines = [columns.join(',')];
    for (const r of rows) lines.push(columns.map((c) => csvEscape(r[c])).join(','));
    return { csv: lines.join('\n') + '\n', rows: rows.length };
  }

  /**
   * Requiert [from, to) d'une table (chunké 30 j) et renvoie les fichiers
   * Parquet (1 par tranche non vide, générés par l'API InfluxDB — header
   * `Accept: application/vnd.apache.parquet`, zéro dépendance — GitHub #15).
   * Impossible de concaténer des Parquet sans lib → 1 fichier/tranche.
   * Nommage : 1 tranche → `<table>.parquet` ; N tranches →
   * `<table>-<from>_<to>.parquet` par tranche. Table absente → 0 fichier.
   * Le nb de lignes est inconnu sans lib de lecture (rows: null côté caller).
   */
  async tableParquet(
    db: string,
    table: string,
    from: number,
    to: number,
  ): Promise<{ files: Array<{ name: string; data: Uint8Array }> }> {
    const influx = this.ctx.influx;
    const chunks = await influx.querySqlChunkedRaw(
      db,
      (_f, _t) => `SELECT * FROM ${quoteIdent(table)} WHERE time >= '${_f}' AND time < '${_t}' ORDER BY time`,
      from,
      to,
      { chunkDays: ARCHIVE_CHUNK_DAYS },
    );
    if (chunks.length === 0) return { files: [] };
    const day = (ts: number) => new Date(ts * 1000).toISOString().slice(0, 10);
    const files = chunks.map((c) => ({
      name: chunks.length === 1 ? `${table}.parquet` : `${table}-${day(c.from)}_${day(c.to)}.parquet`,
      data: c.data,
    }));
    return { files };
  }

  /**
   * Export ad-hoc d'une table de `consolidated` sur [from, to) vers un CSV
   * (POST /api/influxdb/actions/export, repli single-table). Renvoie le chemin du
   * fichier + nb de lignes (file='' si aucune ligne).
   */
  async exportTable(table: string, from: number, to: number): Promise<{ file: string; rows: number }> {
    mkdirSync(this.ctx.config.influx.archiveDir, { recursive: true });
    const { csv, rows } = await this.tableCsv(this.ctx.influx.aggDb, table, from, to);
    if (rows === 0) return { file: '', rows: 0 };
    const day = (ts: number) => new Date(ts * 1000).toISOString().slice(0, 10);
    const file = path.join(this.ctx.config.influx.archiveDir, `export-${table}-${day(from)}_${day(to)}.csv`);
    writeFileSync(file, csv);
    return { file, rows };
  }

  /**
   * Construit le ZIP d'export MULTI-tables EN MÉMOIRE (sans écriture disque) :
   * 1 CSV par table (format 'csv', défaut) ou 1+ Parquet par table (format
   * 'parquet' — 1 fichier/tranche de 30 j, GitHub #15). `export-<from>_<to>-<hhmmss>.zip`.
   * Les tables vides sont exclues du ZIP. Renvoie le nom de fichier + les bytes
   * du ZIP + le détail par table (rows: null pour Parquet — inconnu sans lib de
   * lecture ; files = nb de fichiers dans le ZIP). Sert le téléchargement direct
   * (?download=1) et exportTablesZip (mode disque).
   */
  async buildTablesZip(
    tables: string[],
    from: number,
    to: number,
    format: 'csv' | 'parquet' = 'csv',
  ): Promise<{
    filename: string;
    data: Uint8Array;
    exports: Array<{ table: string; rows: number | null; files: number }>;
  }> {
    const files: Record<string, Uint8Array> = {};
    const exports: Array<{ table: string; rows: number | null; files: number }> = [];
    for (const table of tables) {
      if (format === 'parquet') {
        const { files: pqFiles } = await this.tableParquet(this.ctx.influx.aggDb, table, from, to);
        exports.push({ table, rows: null, files: pqFiles.length });
        for (const f of pqFiles) files[f.name] = f.data;
      } else {
        const { csv, rows } = await this.tableCsv(this.ctx.influx.aggDb, table, from, to);
        exports.push({ table, rows, files: rows > 0 ? 1 : 0 });
        if (rows > 0) files[`${table}.csv`] = strToU8(csv);
      }
    }
    const day = (ts: number) => new Date(ts * 1000).toISOString().slice(0, 10);
    const hhmmss = new Date().toISOString().slice(11, 19).replace(/:/g, '');
    const filename = `export-${day(from)}_${day(to)}-${hhmmss}.zip`;
    return { filename, data: zipSync(files, { level: 6 }), exports };
  }

  /**
   * Export ad-hoc MULTI-tables (POST /api/influxdb/actions/export avec `tables[]`,
   * mode disque legacy) : construit le ZIP en mémoire puis l'écrit dans
   * `archiveDir`. Renvoie le chemin du ZIP + le détail par table.
   */
  async exportTablesZip(
    tables: string[],
    from: number,
    to: number,
    format: 'csv' | 'parquet' = 'csv',
  ): Promise<{ file: string; exports: Array<{ table: string; rows: number | null; files: number }> }> {
    const { filename, data, exports } = await this.buildTablesZip(tables, from, to, format);
    mkdirSync(this.ctx.config.influx.archiveDir, { recursive: true });
    const file = path.join(this.ctx.config.influx.archiveDir, filename);
    writeFileSync(file, Buffer.from(data));
    return { file, exports };
  }

  // ---------- Sauvegarde / restauration de bases ----------

  /**
   * Sauvegarde COMPLÈTE d'une base (POST /api/influxdb/actions/database/backup) :
   * ZIP persistant dans `backupDir` = 1 CSV par table (historique complet) +
   * `manifest.json` (db, date, version, schéma time/tags/champs par table — lu
   * depuis information_schema, indispensable à la restauration). Les tables vides
   * sont dans le manifeste (rows: 0) sans CSV. `db` est validée par le caller.
   *
   * Plan 20 (INF-A, I1a) : écriture EN FLUX — chaque tranche 30 j est poussée
   * dans l'entrée ZIP au fur et à mesure (streamZip : `.part` → rename, seul un
   * ZIP complet est visible) ; seule la tranche courante vit en mémoire (avant :
   * tous les CSV + zipSync = boucle d'événements gelée, C1). Un manifeste
   * compagnon `<base>.manifest.json` est écrit À CÔTÉ du ZIP (I3) — listBackups
   * n'ouvre plus le ZIP (migration paresseuse pour les v1). Contenu du ZIP et
   * du manifeste : STRICTEMENT identiques à la v1 (en-tête = colonnes de la
   * 1ʳᵉ ligne, csvEscape, manifest.json en dernière entrée).
   */
  async backupDatabase(
    db: string,
  ): Promise<{ file: string; tables: Array<{ table: string; rows: number }>; totalRows: number }> {
    const influx = this.ctx.influx;
    const backupDir = this.ctx.config.influx.backupDir;
    const tables = await influx.listTables(db);
    // Phases 1+2 inchangées : schémas + plages réelles [min(time), max(time)]
    // (évite les chunks vides) AVANT l'écriture — le manifeste a besoin du nb
    // de lignes par table, connu seulement après le déversement de chaque table.
    const prepared: Array<{ table: string; schema: BackupTableManifest; from: number; max: number }> = [];
    for (const table of tables) {
      const schema = await influx.tableSchema(db, table);
      if (!schema) continue; // table disparue entre-temps
      const range = await influx.querySql<{ min: string | number | null; max: string | number | null }>(
        db,
        `SELECT min(time) AS min, max(time) AS max FROM ${quoteIdent(table)}`,
      );
      prepared.push({
        table,
        schema: { name: table, rows: 0, time: schema.time, tags: schema.tags, fields: schema.fields },
        from: influxTsToUnix(range[0]?.min ?? null),
        max: influxTsToUnix(range[0]?.max ?? null),
      });
    }
    const info = influx.getServerInfo ? await influx.getServerInfo().catch(() => null) : null;
    const version = info?.version ?? null;
    const day = new Date().toISOString().slice(0, 10);
    const hhmmss = new Date().toISOString().slice(11, 19).replace(/:/g, '');
    const file = `backup-${db}-${day}-${hhmmss}.zip`;
    mkdirSync(backupDir, { recursive: true });
    const tableResults: Array<{ table: string; rows: number }> = [];
    let totalRows = 0;
    const manifest: BackupManifest = {
      db,
      createdAt: '', // posé juste avant sérialisation (heure de fin, comme la v1)
      influxVersion: version,
      tables: [],
    };
    // Phase 3 : écriture en flux — 1 entrée CSV par table (tranches poussées au
    // fil de l'eau) + manifest.json en dernière entrée (ordre v1 conservé).
    await this.streamZip(path.join(backupDir, file), async (makeEntry) => {
      for (const p of prepared) {
        let rows = 0;
        if (p.from && p.max) {
          // Borne haute EXCLUSIVE (time < to) → max + 1 pour inclure la dernière
          // ligne (sinon la ligne à max(time) est perdue). Identique à la v1.
          const to = p.max + 1;
          let entry: ZipEntryWriter | null = null;
          let columns: string[] = [];
          rows = await influx.forEachSqlChunk<SqlRow>(
            db,
            (_f, _t) => `SELECT * FROM ${quoteIdent(p.table)} WHERE time >= '${_f}' AND time < '${_t}' ORDER BY time`,
            p.from,
            to,
            async (chunkRows) => {
              if (chunkRows.length === 0) return;
              if (!entry) {
                // En-tête = colonnes de la 1ʳᵉ ligne (identité v1 : Object.keys(rows[0])).
                columns = Object.keys(chunkRows[0]);
                entry = makeEntry(`${p.table}.csv`);
                await entry.push(strToU8(columns.join(',') + '\n'));
              }
              const body = chunkRows.map((r) => columns.map((c) => csvEscape(r[c])).join(',')).join('\n');
              await entry.push(strToU8(body + '\n'));
            },
            { chunkDays: ARCHIVE_CHUNK_DAYS },
          );
          // `entry` est assigné dans le callback forEachSqlChunk (invisible au
          // CFA de TS, qui le croit toujours `null`) : assertion pour échapper
          // au narrowing. Une entrée CSV n'existe que si ≥1 tranche non vide.
          const written = entry as ZipEntryWriter | null;
          if (written) await written.end();
        }
        // Table vide : dans le manifeste (rows: 0, sans CSV) — schéma préservé.
        p.schema.rows = rows;
        manifest.tables.push(p.schema);
        tableResults.push({ table: p.table, rows });
        totalRows += rows;
      }
      manifest.createdAt = new Date().toISOString();
      const entry = makeEntry('manifest.json');
      // UN seul final par entrée : les données en last=false, end() porte le final.
      await entry.push(strToU8(JSON.stringify(manifest, null, 2)));
      await entry.end();
    });
    // Compagnon I3 : MÊME JSON à côté du ZIP (écrit APRÈS le rename — le ZIP
    // final est la preuve de succès). Best-effort : en cas d'échec, listBackups
    // migre paresseusement (lit le ZIP une fois, puis crée le compagnon).
    try {
      writeFileSync(
        path.join(backupDir, `${file.slice(0, -'.zip'.length)}.manifest.json`),
        JSON.stringify(manifest, null, 2),
      );
    } catch (err) {
      this.ctx.logger.warn(`archiver : manifeste compagnon non écrit (${(err as Error).message})`);
    }
    return { file, tables: tableResults, totalRows };
  }

  /**
   * Écrit un ZIP EN FLUX vers `full` (plan 20, INF-A) : `add` reçoit une usine
   * à entrées (`makeEntry`) et pousse les données au fil de l'eau ; chaque push
   * déverse le deflate de la tranche courante vers un `createWriteStream` avec
   * BACKPRESSURE (drain) — seule la tranche courante vit en mémoire (avant :
   * zipSync = tout en mémoire + boucle d'événements gelée). Écrit d'abord
   * `<full>.part`, RENOMME à la fin (un plantage ne laisse jamais de ZIP
   * tronqué apparent) ; en cas d'échec, le `.part` est supprimé. Le chunk
   * final (répertoire central, final=true) est écrit avant stream.end() —
   * motif validé par prototype (fflate 0.8.3).
   */
  private async streamZip(
    full: string,
    add: (makeEntry: (filename: string) => ZipEntryWriter) => Promise<void>,
  ): Promise<void> {
    const part = `${full}.part`;
    const stream = createWriteStream(part);
    const finished = new Promise<void>((resolve, reject) => {
      stream.once('finish', () => resolve());
      stream.once('error', (err: Error) => reject(err));
    });
    // Le chemin d'échec n'attend PAS `finished` : si le stream émet une erreur
    // après destroy() (fd jamais ouvert, dossier supprimé entre-temps…), la
    // revalidation sans consommateur serait une unhandled rejection. Le
    // `await finished` du succès voit quand même la rejection.
    void finished.catch(() => undefined);
    const pending: Uint8Array[] = [];
    let zipError: Error | null = null;
    const z = new Zip((err, chunk) => {
      if (err) {
        zipError = err;
        return;
      }
      if (chunk && chunk.length > 0) pending.push(chunk);
    });
    const waitForDrain = (): Promise<void> =>
      new Promise((resolve, reject) => {
        const onDrain = () => {
          stream.removeListener('error', onError);
          resolve();
        };
        const onError = (err: Error) => {
          stream.removeListener('drain', onDrain);
          reject(err);
        };
        stream.once('drain', onDrain);
        stream.once('error', onError);
      });
    const pump = async (): Promise<void> => {
      while (pending.length > 0) {
        if (zipError) throw zipError;
        const c = pending.shift()!;
        if (!stream.write(Buffer.from(c))) await waitForDrain();
      }
      if (zipError) throw zipError;
    };
    const makeEntry = (filename: string): ZipEntryWriter => {
      const f = new ZipDeflate(filename, { level: 6 });
      z.add(f);
      return {
        async push(data: Uint8Array, last = false): Promise<void> {
          f.push(data, last);
          await pump();
        },
        async end(): Promise<void> {
          f.push(new Uint8Array(0), true);
          await pump();
        },
      };
    };
    try {
      await add(makeEntry);
      z.end(); // émet le répertoire central (chunk final) → pending
      await pump();
      stream.end();
      await finished; // createWriteStream ouvre le fd ASYNCHRONEMENTE : attendre 'finish'
      renameSync(part, full);
    } catch (err) {
      stream.destroy();
      try {
        unlinkSync(part);
      } catch {
        // déjà absent (stream jamais ouvert / déjà supprimé)
      }
      throw err;
    }
  }

  /**
   * Liste des sauvegardes (GET /api/influxdb/backups) : lit le manifeste
   * COMPAGNON `<base>.manifest.json` de chaque ZIP de `backupDir` (I3, plan 20)
   * — le ZIP n'est PLUS ouvert du tout pour les sauvegardes v2. ZIP v1 (sans
   * compagnon) : lecture unique du ZIP (`unzipSync` filtré sur manifest.json)
   * + création du compagnon = MIGRATION PARESSEUSE (les appels suivants lisent
   * le compagnon ; un compagnon corrompu est réparé de la même façon).
   * ZIP corrompu / sans manifeste → ignoré. Tri date décroissante. Défensif :
   * dossier absent → [].
   */
  listBackups(): Array<{ file: string; db: string; createdAt: string; size: number; tables: number; rows: number }> {
    const backupDir = this.ctx.config.influx.backupDir;
    let entries: string[] = [];
    try {
      entries = readdirSync(backupDir);
    } catch {
      return [];
    }
    const out: Array<{ file: string; db: string; createdAt: string; size: number; tables: number; rows: number }> = [];
    for (const f of entries) {
      if (!/^backup-[\w.-]+\.zip$/.test(f)) continue;
      const full = path.join(backupDir, f);
      let size = 0;
      try {
        size = statSync(full).size;
      } catch {
        continue;
      }
      const companion = path.join(backupDir, `${f.slice(0, -'.zip'.length)}.manifest.json`);
      let manifest: BackupManifest | null = null;
      // 1) compagnon (v2) — lecture d'un petit JSON, jamais le ZIP.
      try {
        const parsed = JSON.parse(readFileSync(companion, 'utf8')) as BackupManifest;
        if (parsed && Array.isArray(parsed.tables)) manifest = parsed;
      } catch {
        // absent (v1) ou illisible → repli sur le ZIP ci-dessous (répare).
      }
      // 2) repli v1 : lit le ZIP UNE fois (filter → ne décompresse que le
      // manifeste), puis crée le compagnon (migration paresseuse).
      if (!manifest) {
        try {
          const zip = unzipSync(readFileSync(full), { filter: (file) => file.name === 'manifest.json' });
          const raw = zip['manifest.json'];
          if (!raw) continue;
          const parsed = JSON.parse(strFromU8(raw)) as BackupManifest;
          if (!parsed || !Array.isArray(parsed.tables)) continue;
          manifest = parsed;
          try {
            writeFileSync(companion, JSON.stringify(manifest, null, 2));
          } catch {
            // best-effort : sans compagnon, le prochain appel refait la même
            // lecture du ZIP (comportement v1) — pas bloquant.
          }
        } catch {
          continue; // ZIP corrompu / manifeste illisible → ignoré
        }
      }
      out.push({
        file: f,
        db: manifest.db,
        createdAt: manifest.createdAt,
        size,
        tables: manifest.tables.length,
        rows: manifest.tables.reduce((s, t) => s + t.rows, 0),
      });
    }
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /**
   * Restaure une sauvegarde (POST /api/influxdb/actions/database/restore) :
   * unzip → createDatabase (idempotent) → pour chaque table du manifeste :
   * createTable (idempotent, schéma du manifeste) + réinjection line-protocol
   * par lots de 1000 lignes (writeLp, précision seconde). Cible = base d'origine
   * du manifeste ; table existante → append (doublons possibles).
   * Lève si le fichier est absent ou le manifeste illisible.
   */
  async restoreBackup(
    file: string,
  ): Promise<{ db: string; tables: Array<{ table: string; rows: number; written: number; skipped: number }> }> {
    const influx = this.ctx.influx;
    const full = path.join(this.ctx.config.influx.backupDir, file);
    if (!existsSync(full)) throw new Error(`backup not found: ${file}`);
    const zip = unzipSync(readFileSync(full));
    const raw = zip['manifest.json'];
    if (!raw) throw new Error(`backup sans manifeste: ${file}`);
    const manifest = JSON.parse(strFromU8(raw)) as BackupManifest;
    await influx.createDatabase(manifest.db);
    const results: Array<{ table: string; rows: number; written: number; skipped: number }> = [];
    for (const t of manifest.tables) {
      await influx.createTable(manifest.db, t.name, t.tags, t.fields);
      let written = 0;
      let skipped = 0;
      const csvRaw = zip[`${t.name}.csv`];
      if (csvRaw) {
        const lines = parseCsv(strFromU8(csvRaw));
        const header = lines[0] ?? [];
        const timeIdx = t.time ? header.indexOf(t.time) : -1;
        const tagIdxs = t.tags.map((tag) => header.indexOf(tag));
        const fieldIdxs = t.fields.map((f) => ({ f, idx: header.indexOf(f.name) }));
        const batch: string[] = [];
        for (const row of lines.slice(1)) {
          const ts = timeIdx >= 0 ? influxTsToUnix(row[timeIdx] ?? null) : 0;
          if (!ts) {
            skipped++;
            continue;
          }
          const tagPart = t.tags
            .map((tag, i) => `${tag}=${escapeTag(row[tagIdxs[i]] ?? '')}`)
            .join(',');
          const fieldParts: string[] = [];
          for (const { f, idx } of fieldIdxs) {
            const v = row[idx];
            if (v === null || v === undefined || v === '') continue; // champ absent
            fieldParts.push(
              f.type === 'utf8' ? `${escapeTag(f.name)}=${escapeFieldString(v)}` : `${escapeTag(f.name)}=${v}`,
            );
          }
          if (fieldParts.length === 0) {
            skipped++; // line-protocol exige ≥ 1 champ
            continue;
          }
          batch.push([t.name, tagPart].filter(Boolean).join(',') + ` ${fieldParts.join(',')} ${ts}`);
          written++;
          if (batch.length >= 1000) {
            await influx.writeLp(manifest.db, batch);
            batch.length = 0;
          }
        }
        if (batch.length > 0) await influx.writeLp(manifest.db, batch);
      }
      results.push({ table: t.name, rows: t.rows, written, skipped });
    }
    return { db: manifest.db, tables: results };
  }

  /** Archive [from, to) de `consolidated` vers CSV (1 fichier / table / jour). */
  private async archiveRange(from: number, to: number): Promise<void> {
    // Sharding (GitHub #18) : chaque instance archive sa propre base consolidated.
    // Le global écrit à la racine de archiveDir (comportement d'origine) ; chaque
    // shard écrit dans un sous-dossier `/<endpointId>/` (évite les collisions de
    // fichiers `${table}-${day}.csv` entre instances).
    for (const { client: influx, endpointId } of shardClientsWithIds(this.ctx)) {
      await this.archiveClient(influx, endpointId, from, to);
    }
  }

  private async archiveClient(influx: InfluxClient, endpointId: string | null, from: number, to: number): Promise<void> {
    const outDir = endpointId
      ? path.join(this.ctx.config.influx.archiveDir, endpointId)
      : this.ctx.config.influx.archiveDir;
    mkdirSync(outDir, { recursive: true });
    for (const table of ARCHIVE_TABLES) {
      // Chunké (30 j) → chaque requête reste sous --query-file-limit.
      let rows: SqlRow[];
      try {
        rows = await influx.querySqlChunked<SqlRow>(
          influx.aggDb,
          (_f, _t) => `SELECT * FROM ${quoteIdent(table)} WHERE time >= '${_f}' AND time < '${_t}' ORDER BY time`,
          from,
          to,
          { chunkDays: ARCHIVE_CHUNK_DAYS },
        );
      } catch (err) {
        // table absente / champ absent → ignorée ; autre erreur → propagée (reprise)
        if (!/cannot find table|does not exist|No field named/i.test((err as Error).message ?? '')) throw err;
        continue;
      }
      if (rows.length === 0) continue;
      // Regroupement par jour (UTC) → 1 CSV / table / jour.
      const byDay = new Map<string, SqlRow[]>();
      for (const r of rows) {
        const day = dayOf(r);
        if (!day) continue;
        const arr = byDay.get(day);
        if (arr) arr.push(r);
        else byDay.set(day, [r]);
      }
      const columns = Object.keys(rows[0]);
      for (const [day, dayRows] of byDay) {
        const lines = [columns.join(',')];
        for (const r of dayRows) lines.push(columns.map((c) => csvEscape(r[c])).join(','));
        const file = path.join(outDir, `${table}-${day}.csv`);
        writeFileSync(file, lines.join('\n') + '\n');
      }
    }
  }
}
