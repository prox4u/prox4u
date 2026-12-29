import { closeSync, createReadStream, createWriteStream, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { createInflateRaw } from 'node:zlib';
import { pipeline } from 'stream/promises';
import { Unzip, UnzipInflate, Zip, ZipDeflate, strFromU8, strToU8, unzipSync } from 'fflate';
import { RESTORE_TARGET_DB_RE, retentionPruneCount, type BackupKeepPolicy, type RestoreReport, type RestoreTarget } from '@prox4u/shared';
import { escapeFieldString, escapeTag, influxTsToUnix, type InfluxClient, type InfluxFieldType, type SqlRow } from './influx.js';
import { shardClientsWithIds } from './influx-shards.js';
import type { AppContext } from './poller.js';

/**
 * INF-D (plan 53, D6) — true si l'horodatage BRUT a une précision
 * sous-seconde (fraction décimale en ISO, epoch en ms ou non entier). La
 * restauration conserve la précision SECONDE (`influxTsToUnix`) ; ce signal
 * est purement informatif (rapport `subSecondRows`).
 */
function hasSubSecondPrecision(raw: string | number | null): boolean {
  if (raw === null || raw === undefined) return false;
  if (typeof raw === 'number') return !Number.isInteger(raw) || raw > 1e12; // epoch ms ou fraction
  return /\.\d/.test(String(raw)); // parties décimales en ISO (les dates utilisent « - »)
}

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
/**
 * Tranche de requête des SAUVEGARDES (jours) — bien plus petite que l'archive :
 * chaque fenêtre SQL est lue en UN seul string (`res.json()` dans querySqlOnce)
 * et V8 plafonne les chaînes à ~512 Mo (0x1fffffe8) — mesuré en live le
 * 2026-12-22 : fenêtre 30 j sur les grosses tables `raw`/rrd (« Cannot create a
 * string longer than 0x1fffffe8 »). La sauvegarde part de 1 j et `forEachSqlChunk`
 * DIVISE RÉCURSIVEMENT la fenêtre par 2 (plancher 1 h) si la limite est touchée
 * (`systemd_units` : 1,3 M lignes/j) — robuste quel que soit le volume. Le
 * contenu CSV produit est IDENTIQUE (seulement des requêtes plus petites).
 */
const BACKUP_CHUNK_DAYS = 1;
// Taille des tranches de PUSH vers le writer (ZIP ou fichier) : borne le bloc
// synchrone construction du body CSV + strToU8 + deflate par push. Une tranche
// SQL de 30 j (jusqu'à ~100 k lignes) poussée d'un bloc = ~0,4 s de gel mesuré
// en live 20.3 sur l'export 1 an ; 5 000 lignes/push → blocs ~10-30 ms (même
// valeur que la tranche validée par le test de dérive 20.2).
const CSV_PUSH_ROWS = 5000;
// Tranches SQL de l'EXPORT CSV : 7 j au lieu de 30 j. Le coût synchrone dominant
// est le JSON.parse de la réponse InfluxDB d'une tranche (mesuré en live 20.3 :
// tranche 30 j de systemd_units = 23,6 Mo / 179 k lignes → 110 ms de parse —
// pics 84/167 ms sur /api/health pendant l'export 1 an). 7 j → ~26 ms de parse
// par tranche, sous le critère 100 ms. Le Parquet garde ARCHIVE_CHUNK_DAYS
// (granularité documentée des noms de fichiers).
// Le BACKUP garde 30 j — décision arbitrée au lot 20.4 (2026-12-18) : pendant un
// backup legacy via tâche, /api/health monte à 85–117 ms (2 passes, baseline
// 7,7 ms) — ce pic est le JSON.parse d'UNE tranche 30 j de la plus grosse table
// (systemd_units, ~110 ms mesuré en 20.3). Critère « < 100 ms » : tenu sur la
// 2ᵉ passe, dépassé de 17 ms sur la 1ʳᵉ. Passer le backup en 7 j coûterait ×4 de
// requêtes (backup ~2× plus lent : 9 s → ~15-20 s) pour une table volumineuse
// seulement → écart ACCEPTÉ et documenté, pas de changement (suivi éventuel si
// le pic devient gênant en production).
const EXPORT_CHUNK_DAYS = 7;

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
  /** Lot 4a — true si créé par le planificateur de sauvegardes automatiques. */
  auto?: boolean;
  /** Lot 4a — endpoint du shard (null/absent = instance globale). */
  endpointId?: string | null;
  /**
   * INF-E (plan 54 — D4) — empreinte SHA-256 du ZIP FINAL (octets tels qu'écrits
   * sur disque). Écrite dans le COMPAGNON SEUL : le manifeste interne au ZIP ne
   * peut pas contenir sa propre empreinte (auto-référence, piège 3) — les vieux
   * backups sans empreinte → « contrôle lignes seul ».
   */
  sha256?: string;
  /** INF-E (D4) — dernier résultat de vérification (réécriture atomique du compagnon). */
  verify?: { at: string; ok: boolean; note?: string };
  /** INF-E (D5) — dernière tentative de copie externe (JAMAIS bloquante : ok=false + motif). */
  copy?: { dir: string; at: string; ok: boolean; error?: string };
  /** INF-E (D10 — commit ⑥) — marqueur « importé d'un ZIP externe » (JAMAIS purgé). */
  imported?: boolean;
  /** INF-E (D10 — commit ⑥) — horodatage de l'import. */
  importedAt?: string;
}

/**
 * INF-E (plan 54 — D4) — résultat de la vérification d'une sauvegarde :
 * ré-hash SHA-256 EN FLUX + comptage des lignes CSV (en-têtes exclus) vs le
 * manifeste compagnon. `sha256Match: null` = pas d'empreinte à comparer (vieux
 * backup — contrôle lignes seul). `ok` = empreinte conforme ET lignes conformes.
 */
export interface BackupVerifyResult {
  ok: boolean;
  sha256Match: boolean | null;
  rowsManifest: number | null;
  rowsActual: number;
  note?: string;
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
 * Parseur CSV RFC4180 incrémental (plan 20, lot 20.2 — INF-A/I1b) : même
 * machine à états que parseCsv mais alimentée morceau par morceau (rend les
 * lignes complétées par chaque morceau). Robuste à TOUTE coupure de chunk —
 * dont un `"` en FIN de morceau qui peut être le 1ᵉʳ d'un `""` échappé
 * (différé via `pendingQuote`, tranché au morceau suivant). Champs cités
 * multi-lignes et virgules citées : `inQuotes` persiste. Validé octet par
 * octet (prototype 2026-12-18, plan 20a P3).
 */
export function createCsvRowParser(): { push(text: string): string[][]; flush(): string[][] } {
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let pendingQuote = false;
  const out: string[][] = [];
  return {
    push(text: string): string[][] {
      out.length = 0;
      let i = 0;
      if (pendingQuote) {
        // `"` diffééré du morceau précédent : doublé → échappé ; sinon citant
        // fermé et 1ᵉʳ caractère de ce morceau re-traité HORS citation.
        if (text.length === 0) return out; // rien de nouveau : on garde en attente
        if (text[0] === '"') {
          field += '"';
          i = 1;
          pendingQuote = false;
        } else {
          inQuotes = false;
          pendingQuote = false;
        }
      }
      for (; i < text.length; i++) {
        const c = text[i];
        if (inQuotes) {
          if (c === '"') {
            if (i + 1 === text.length) {
              pendingQuote = true; // `"` en fin de morceau → indécidable pour l'instant
              break;
            }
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
          out.push(row);
          row = [];
        } else if (c !== '\r') {
          field += c;
        }
      }
      return out;
    },
    flush(): string[][] {
      // Rangée finale sans `\n` clôturent (défensif : nos CSV finissent toujours par \n).
      const res: string[][] = [];
      if (field.length > 0 || row.length > 0) {
        row.push(field);
        res.push(row);
        row = [];
        field = '';
      }
      return res;
    },
  };
}

/**
 * Parseur CSV RFC4180 minimal (champ cité : virgules, guillemets doublés,
 * retours à la ligne). Compatible avec l'échappement de csvEscape. Réexprimé
 * sur le parseur incrémental (une seule machine à états — plan 20, lot 20.2).
 * Exporté pour les tests (référence du parseur incrémental, plan 20a §4.4).
 */
export function parseCsv(text: string): string[][] {
  const p = createCsvRowParser();
  return [...p.push(text), ...p.flush()];
}

// ---------------------------------------------------------------------------
// INF-E (plan 54 — D4, piège 4) — lecture ZIP EN FLUX : le fichier n'est
// JAMAIS chargé en mémoire (raw labo = 532 Mo). Deux primitives :
// - {@link fileSha256} — empreinte de TOUS les octets (stream 1 Mo) ;
// - {@link countZipCsvRows} — lignes CSV d'un ZIP de sauvegarde : répertoire
//   central LU PAR POSITION (EOCD → central directory — octets bornés), puis
//   chaque entrée `.csv` décompressée EN FLUX (zlib createInflateRaw / store,
//   stream par morceaux, `createCsvRowParser`, en-tête exclu). Méthodes 8
//   (deflate — tous les backups Prox4u) et 0 (store) ; ZIP64 → erreur explicite.
// ---------------------------------------------------------------------------

/** SHA-256 EN FLUX de tous les octets d'un fichier (mémoire bornée à un morceau). */
async function fileSha256(file: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256');
  const stream = createReadStream(file);
  try {
    for await (const chunk of stream) {
      if (signal?.aborted) throw new Error('vérification annulée');
      hash.update(chunk as Buffer);
    }
  } finally {
    stream.destroy();
  }
  return hash.digest('hex');
}

/** Décompresse EN FLUX l'entrée [dataOffset, dataOffset+size[ et compte ses lignes CSV (en-tête exclu). */
async function countEntryRows(full: string, dataOffset: number, method: number, size: number): Promise<number> {
  if (size <= 0) return 0; // entrée vide (pas de CSV Prox4u — défensif)
  const parser = createCsvRowParser();
  const decoder = new TextDecoder('utf-8'); // stream:true — multi-octets coupés entre morceaux
  let completed = 0;
  const feed = (buf: string | Buffer): void => {
    completed += parser.push(typeof buf === 'string' ? buf : decoder.decode(buf, { stream: true })).length;
  };
  await new Promise<void>((resolve, reject) => {
    const rs = createReadStream(full, { start: dataOffset, end: dataOffset + size - 1 });
    rs.once('error', reject);
    if (method === 0) {
      // store : octets(bruts) — décodage direct.
      rs.on('data', feed);
      rs.once('end', () => {
        completed += parser.flush().length;
        resolve();
      });
      return;
    }
    // deflate : décompression en flux (backpressure gérée par pipe).
    const inflator = createInflateRaw();
    inflator.on('data', feed);
    inflator.once('error', reject);
    inflator.once('end', () => {
      completed += parser.flush().length;
      resolve();
    });
    rs.pipe(inflator);
  });
  return Math.max(0, completed - 1); // 1ʳᵉ ligne = en-tête (colonnes du schéma)
}

/**
 * Inf-E (plan 54 — commit ⑥) — entrée du répertoire central ZIP, résolue :
 * offset des données compressées (en-tête local 30 o + nom + extra lu).
 */
interface ZipCentralEntry {
  name: string;
  /** 0 = store (octets bruts), 8 = deflate. */
  method: number;
  /** Taille des données COMPRESSÉES (plage à lire entre dataOffset et +compSize). */
  compSize: number;
  dataOffset: number;
}

/**
 * Inf-E (plan 54 — commit ⑥) — parse le répertoire central d'un ZIP via son
 * EOCD (scan en arrière des 64 derniers Ko) et résout l'offset des données de
 * CHAQUE entrée (en-tête local vérifié). Mémoire bornée : EOCD + central
 * directory (≤ 64 Mo) + en-têtes locaux. Lève sur ZIP illisible/corrompu ou
 * ZIP64 (non pris en charge — les backups Prox4u sont < 4 Go).
 */
function readZipCentral(fd: number): ZipCentralEntry[] {
  const { size } = fstatSync(fd);
  // EOCD : signature PK\x05\x06, 22 octets + commentaire (≤ 65535) → scan
  // en arrière dans les 64 derniers Ko (bornes : min(taille, 65557)).
  const tailLen = Math.min(size, 65_557);
  const tail = Buffer.alloc(tailLen);
  readSync(fd, tail, 0, tailLen, size - tailLen);
  let eocd = -1;
  for (let i = tailLen - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('ZIP invalide : répertoire central introuvable (EOCD)');
  const total = tail.readUInt16LE(eocd + 10);
  const cdSize = tail.readUInt32LE(eocd + 12);
  const cdOffset = tail.readUInt32LE(eocd + 16);
  if (cdOffset === 0xffffffff || cdSize === 0xffffffff) throw new Error('ZIP64 non pris en charge');
  if (cdSize > 64 * 1024 * 1024 || cdOffset + cdSize > size) throw new Error('ZIP invalide : répertoire central incohérent');
  const cd = Buffer.alloc(cdSize);
  readSync(fd, cd, 0, cdSize, cdOffset);
  const entries: ZipCentralEntry[] = [];
  let pos = 0;
  for (let n = 0; n < total; n++) {
    if (pos + 46 > cd.length || cd.readUInt32LE(pos) !== 0x02014b50) break;
    const method = cd.readUInt16LE(pos + 10);
    const compSize = cd.readUInt32LE(pos + 20);
    const nameLen = cd.readUInt16LE(pos + 28);
    const extraLen = cd.readUInt16LE(pos + 30);
    const commentLen = cd.readUInt16LE(pos + 32);
    const localOffset = cd.readUInt32LE(pos + 42);
    const name = cd.toString('utf8', pos + 46, pos + 46 + nameLen);
    pos += 46 + nameLen + extraLen + commentLen;
    // En-tête local (30 o + nom + extra) → début des données compressées.
    const lh = Buffer.alloc(30);
    readSync(fd, lh, 0, 30, localOffset);
    if (lh.readUInt32LE(0) !== 0x04034b50) throw new Error(`ZIP invalide : en-tête local absent pour « ${name} »`);
    entries.push({ name, method, compSize, dataOffset: localOffset + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28) });
  }
  return entries;
}

/**
 * Inf-E (plan 54 — commit ⑥) — lit une entrée ZIP dans un Buffer PLAFONNÉ à
 * `maxBytes` (défaut 4 MiB — manifeste d'import). Méthodes 8 (deflate —
 * createInflateRaw) et 0 (store) ; LÈVE si l'entrée dépasse le plafond (entrée
 * démesurée → refus franc). Mémoire bornée à maxBytes.
 */
async function readEntryBytes(full: string, entry: ZipCentralEntry, maxBytes = 4 * 1024 * 1024): Promise<Buffer> {
  if (entry.compSize === 0) return Buffer.alloc(0);
  if (entry.compSize > maxBytes) throw new Error(`entrée « ${entry.name} » trop volumineuse (> ${maxBytes} o)`);
  if (entry.method !== 8 && entry.method !== 0) throw new Error(`méthode ZIP non supportée (${entry.method}) pour « ${entry.name} »`);
  const chunks: Buffer[] = [];
  let total = 0;
  await new Promise<void>((resolve, reject) => {
    const rs = createReadStream(full, { start: entry.dataOffset, end: entry.dataOffset + entry.compSize - 1 });
    rs.once('error', reject);
    const push = (buf: string | Buffer): void => {
      const b = typeof buf === 'string' ? Buffer.from(buf) : buf;
      total += b.length;
      if (total > maxBytes) {
        // Plafond DÉPASSÉ en décompression (entrée compacts→démesurée) : refus.
        reject(new Error(`entrée « ${entry.name} » trop volumineuse (> ${maxBytes} o)`));
        rs.destroy();
        return;
      }
      chunks.push(b);
    };
    if (entry.method === 0) {
      rs.on('data', push);
      rs.once('end', () => resolve());
      return;
    }
    const inflator = createInflateRaw();
    inflator.on('data', push);
    inflator.once('error', reject);
    inflator.once('end', () => resolve());
    rs.pipe(inflator);
  });
  return Buffer.concat(chunks);
}

/**
 * Compte les lignes CSV (toutes entrées `.csv`, en-têtes exclus) d'un ZIP de
 * sauvegarde SANS jamais le charger en mémoire : répertoire central via
 * {@link readZipCentral} (EOCD + lecture par position), puis décompression en
 * flux de chaque entrée. Lève sur ZIP illisible/corrompu (caller → note
 * « lignes illisibles »). Mémoire bornée : EOCD + central directory + 1 morceau.
 */
async function countZipCsvRows(full: string, signal?: AbortSignal): Promise<number> {
  const fd = openSync(full, 'r');
  try {
    let rows = 0;
    for (const entry of readZipCentral(fd)) {
      if (!entry.name.endsWith('.csv')) continue; // manifest.json etc. — hors comptage
      if (entry.method !== 8 && entry.method !== 0) throw new Error(`méthode ZIP non supportée (${entry.method}) pour « ${entry.name} »`);
      if (signal?.aborted) throw new Error('vérification annulée');
      rows += await countEntryRows(full, entry.dataOffset, entry.method, entry.compSize);
    }
    return rows;
  } finally {
    closeSync(fd);
  }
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
   * Colonnes du header CSV = SCHÉMA de la table (time + tags + champs, ordre du
   * manifeste) — PAS les clés de la 1ʳᵉ ligne : IOx omet les clés NULL des lignes
   * JSON, un en-tête « 1ʳᵉ ligne » tronquerait la colonne dès qu'une tranche
   * ancienne manque une clé (bug v1 hérité mesuré en live 20.2 sur le backup :
   * vm_metrics/cluster — 20 652 valeurs perdues). Cellule NULL/absente → vide
   * (csvEscape), fidèle à la source. Sert à l'export CSV (lot 20.3) comme au
   * backup (20.2).
   */
  private csvColumns(schema: { time: string; tags: string[]; fields: Array<{ name: string }> }): string[] {
    return [...(schema.time ? [schema.time] : []), ...schema.tags, ...schema.fields.map((f) => f.name)];
  }

  /**
   * Pousse des lignes CSV vers `emit` par tranches de CSV_PUSH_ROWS lignes :
   * borne le bloc synchrone (construction du body + strToU8 + deflate côté
   * ZIP) — une tranche SQL de 30 j entière serait un seul bloc synchrone de
   * plusieurs centaines de ms (mesuré en live 20.3 : 0,42 s de retard sur
   * /api/health pendant l'export 1 an). Sert au backup (20.2), à l'export ZIP
   * et à l'export fichier (20.3). L'en-tête est poussé une fois, avant.
   */
  private async pushCsvRows(
    rows: SqlRow[],
    columns: string[],
    emit: (body: string) => Promise<void>,
    opts?: { header?: string },
  ): Promise<void> {
    if (opts?.header !== undefined) await emit(opts.header);
    for (let i = 0; i < rows.length; i += CSV_PUSH_ROWS) {
      const body = rows
        .slice(i, i + CSV_PUSH_ROWS)
        .map((r) => columns.map((c) => csvEscape(r[c])).join(','))
        .join('\n');
      await emit(body + '\n');
      // Cession de la boucle entre deux pushes : une chaîne d'`await` sur des
      // promesses déjà résolues ne laisse que des MICROTÂCHES — la phase timers
      // n'est jamais atteinte et un tick setInterval dérive de toute la chaîne
      // (mesuré en live 20.3 : pics 100-220 ms pendant l'export 1 an).
      // setImmediate (phase check) rend la main à chaque itération → le retard
      // mesuré reste celui d'UN push (corps CSV + deflate, ~10-30 ms).
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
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
   *
   * Lot 20.3 (INF-A, I1c) : EN FLUX — les tranches sont poussées au fil de l'eau
   * dans un `createWriteStream` (`.part` → rename) au lieu de cumuler le CSV
   * complet en mémoire ; header = SCHÉMA (csvColumns). Table vide → aucun fichier
   * écrit (removeIfEmpty).
   */
  async exportTable(table: string, from: number, to: number): Promise<{ file: string; rows: number }> {
    const influx = this.ctx.influx;
    mkdirSync(this.ctx.config.influx.archiveDir, { recursive: true });
    const schema = await influx.tableSchema(influx.aggDb, table);
    if (!schema) return { file: '', rows: 0 }; // table disparue / absente
    const columns = this.csvColumns(schema);
    const day = (ts: number) => new Date(ts * 1000).toISOString().slice(0, 10);
    const full = path.join(this.ctx.config.influx.archiveDir, `export-${table}-${day(from)}_${day(to)}.csv`);
    let rows = 0;
    const wrote = await this.streamTextFile(full, async (push) => {
      let headerDone = false;
      rows = await influx.forEachSqlChunk<SqlRow>(
        influx.aggDb,
        (_f, _t) => `SELECT * FROM ${quoteIdent(table)} WHERE time >= '${_f}' AND time < '${_t}' ORDER BY time`,
        from,
        to,
        async (chunkRows) => {
          if (chunkRows.length === 0) return;
          if (!headerDone) {
            await push(columns.join(',') + '\n');
            headerDone = true;
          }
          // Push par tranches bornées (CSV_PUSH_ROWS) — cf. pushCsvRows.
          await this.pushCsvRows(chunkRows, columns, push);
        },
        { chunkDays: EXPORT_CHUNK_DAYS },
      );
    }, { removeIfEmpty: true });
    return { file: wrote ? full : '', rows };
  }

  /**
   * Construit le ZIP d'export MULTI-tables EN FLUX sur disque : 1 CSV par table
   * (format 'csv', défaut) ou 1+ Parquet par table (format 'parquet' —
   * 1 fichier/tranche de 30 j, GitHub #15). `export-<from>_<to>-<hhmmss>.zip`.
   * Les tables vides sont exclues du ZIP. Renvoie le nom de fichier + le CHEMIN
   * écrit + le détail par table (rows: null pour Parquet — inconnu sans lib de
   * lecture ; files = nb de fichiers dans le ZIP). Sert le téléchargement direct
   * (?download=1, streamé puis temporaire supprimé) et exportTablesZip (mode
   * disque).
   *
   * Lot 20.3 (INF-A, I1c) : plus de `zipSync` ni de CSV cumulé en mémoire — le
   * writer incrémental `streamZip` (20.1) pousse chaque tranche au fil de l'eau
   * (`.part` → rename) ; header CSV = SCHÉMA (csvColumns, bug en-tête 20.2).
   * Bornes mémoire : tranche courante (csv) ; N tranches Parquet d'une table
   * (bytes bruts API par tranche — identique à avant, pas de régression).
   *
   * Lot 20.4 (INF-A, I2) — opts ADD-ONLY : `signal` (annulation coopérative,
   * vérifiée ENTRE les tables — un abort lève, le `.part` est nettoyé par
   * streamZip) ; `onTable(done, total, table)` après chaque table (progression
   * TaskRunner). Sans opts : comportement identique à 20.3.
   */
  async buildTablesZip(
    tables: string[],
    from: number,
    to: number,
    format: 'csv' | 'parquet' = 'csv',
    opts?: { signal?: AbortSignal; onTable?: (done: number, total: number, table: string) => void },
  ): Promise<{
    filename: string;
    file: string;
    exports: Array<{ table: string; rows: number | null; files: number }>;
  }> {
    const influx = this.ctx.influx;
    const signal = opts?.signal;
    const day = (ts: number) => new Date(ts * 1000).toISOString().slice(0, 10);
    const hhmmss = new Date().toISOString().slice(11, 19).replace(/:/g, '');
    mkdirSync(this.ctx.config.influx.archiveDir, { recursive: true });
    // Anti-collision : deux écritures à la même seconde (download + mode disque,
    // ou deux downloads) → suffixe -2, -3… au lieu d'écraser un fichier en cours.
    let filename = `export-${day(from)}_${day(to)}-${hhmmss}.zip`;
    let full = path.join(this.ctx.config.influx.archiveDir, filename);
    for (let n = 2; existsSync(full); n++) {
      filename = `export-${day(from)}_${day(to)}-${hhmmss}-${n}.zip`;
      full = path.join(this.ctx.config.influx.archiveDir, filename);
    }
    const exports: Array<{ table: string; rows: number | null; files: number }> = [];
    await this.streamZip(full, async (makeEntry) => {
      for (const table of tables) {
        // Annulation coopérative (lot 20.4) : vérifiée ENTRE les tables — un
        // abort lève ici, streamZip détruit le stream et supprime le `.part`.
        if (signal?.aborted) throw new Error('export annulé');
        if (format === 'parquet') {
          const { files: pqFiles } = await this.tableParquet(influx.aggDb, table, from, to);
          exports.push({ table, rows: null, files: pqFiles.length });
          for (const f of pqFiles) {
            const entry = makeEntry(f.name);
            await entry.push(f.data);
            await entry.end();
          }
          opts?.onTable?.(exports.length, tables.length, table);
          continue;
        }
        const schema = await influx.tableSchema(influx.aggDb, table);
        if (!schema) {
          exports.push({ table, rows: 0, files: 0 }); // table absente : ZIP sans CSV
          opts?.onTable?.(exports.length, tables.length, table);
          continue;
        }
        const columns = this.csvColumns(schema);
        let entry: ZipEntryWriter | null = null;
        const rows = await influx.forEachSqlChunk<SqlRow>(
          influx.aggDb,
          (_f, _t) => `SELECT * FROM ${quoteIdent(table)} WHERE time >= '${_f}' AND time < '${_t}' ORDER BY time`,
          from,
          to,
          async (chunkRows) => {
            if (chunkRows.length === 0) return;
            if (!entry) {
              entry = makeEntry(`${table}.csv`);
              await entry.push(strToU8(columns.join(',') + '\n'));
            }
            // Push par tranches bornées (CSV_PUSH_ROWS) — cf. pushCsvRows.
            const e = entry;
            await this.pushCsvRows(chunkRows, columns, (body) => e.push(strToU8(body)));
          },
          { chunkDays: EXPORT_CHUNK_DAYS },
        );
        // `entry` assigné dans le callback (invisible au CFA de TS) : assertion
        // comme dans backupDatabase. Une entrée CSV n'existe que si ≥1 tranche.
        const written = entry as ZipEntryWriter | null;
        if (written) await written.end();
        exports.push({ table, rows, files: rows > 0 ? 1 : 0 });
        opts?.onTable?.(exports.length, tables.length, table);
      }
    });
    return { filename, file: full, exports };
  }

  /**
   * Export ad-hoc MULTI-tables (POST /api/influxdb/actions/export avec `tables[]`,
   * mode disque legacy) : wrapper mince sur le builder en flux (lot 20.3 — plus
   * de `Buffer.from(zipSync)`). Renvoie le chemin du ZIP + le détail par table.
   */
  async exportTablesZip(
    tables: string[],
    from: number,
    to: number,
    format: 'csv' | 'parquet' = 'csv',
  ): Promise<{ file: string; exports: Array<{ table: string; rows: number | null; files: number }> }> {
    const { file, exports } = await this.buildTablesZip(tables, from, to, format);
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
   * du manifeste : identiques à la v1 SAUF l'en-tête CSV = colonnes du SCHÉMA (time + tags + champs) au lieu des colonnes de la
   * 1ʳᵉ ligne, csvEscape, manifest.json en dernière entrée — IOx omet les clés NULL des lignes JSON, l'ancien en-tête perdait des colonnes entières (bug v1 hérité, mesuré en live 20.2 sur vm_metrics/cluster).
   *
   * Lot 20.4 (INF-A, I2) — opts ADD-ONLY : `signal` (annulation coopérative :
   * vérifié entre les tables des phases 1 et 3 — un abort lève, le `.part` est
   * nettoyé par streamZip) ; `onTable(done, total, table)` appelé après chaque
   * table déversée (progression vers le TaskRunner). Sans opts : comportement
   * identique à 20.2.
   */
  async backupDatabase(
    db: string,
    opts?: {
      signal?: AbortSignal;
      onTable?: (done: number, total: number, table: string) => void;
      /** Lot 4a — client cible (défaut = instance globale) ; sert les shards. */
      client?: InfluxClient;
      /** Lot 4a — marqueur « sauvegarde automatique » (manifeste ; la purge ne touche que celles-ci). */
      auto?: boolean;
      /** Lot 4a — endpoint du shard (nommage + manifeste ; absent = global). */
      endpointId?: string | null;
      /** INF-E (plan 54 — D12) — sous-ensemble de tables à sauvegarder
       *  (absent = TOUTES ; noms inconnus ignorés — le manifeste ne liste que
       *  le réellement sauvegardé, le dialogue de restauration reste exact). */
      tables?: string[];
    },
  ): Promise<{ file: string; tables: Array<{ table: string; rows: number }>; totalRows: number }> {
    const influx = opts?.client ?? this.ctx.influx;
    const backupDir = this.ctx.config.influx.backupDir;
    const signal = opts?.signal;
    const throwIfAborted = (): void => {
      if (signal?.aborted) throw new Error(`sauvegarde de « ${db} » annulée`);
    };
    const listedTables = await influx.listTables(db);
    // INF-E (plan 54 — D12) — sous-ensemble de tables par politique (option
    // ADD-ONLY `opts.tables` ; absent = TOUTES). Les noms inconnus sont
    // ignorés silencieusement (le manifeste liste le réellement sauvegardé).
    const tables = opts?.tables ? listedTables.filter((t) => opts.tables?.includes(t)) : listedTables;
    // Phases 1+2 inchangées : schémas + plages réelles [min(time), max(time)]
    // (évite les chunks vides) AVANT l'écriture — le manifeste a besoin du nb
    // de lignes par table, connu seulement après le déversement de chaque table.
    const prepared: Array<{ table: string; schema: BackupTableManifest; from: number; max: number }> = [];
    for (const table of tables) {
      throwIfAborted();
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
    // Lot 4a : shards — préfixe `endpointId` (sanitizé) pour un nommage À PLAT
    // compatible avec listBackups/restore (regex `backup-[\w.-]+\.zip`) sans
    // collision entre instances ; global = nommage d'origine inchangé.
    const prefix = opts?.endpointId ? `${opts.endpointId.replace(/[^\w.-]/g, '_')}-` : '';
    const file = `backup-${prefix}${db}-${day}-${hhmmss}.zip`;
    mkdirSync(backupDir, { recursive: true });
    const tableResults: Array<{ table: string; rows: number }> = [];
    let totalRows = 0;
    const manifest: BackupManifest = {
      db,
      createdAt: '', // posé juste avant sérialisation (heure de fin, comme la v1)
      influxVersion: version,
      tables: [],
      // Lot 4a — add-only : la purge (pruneAutoBackups) ne touche que `auto`.
      ...(opts?.auto ? { auto: true } : {}),
      ...(opts?.endpointId ? { endpointId: opts.endpointId } : {}),
    };
    // Phase 3 : écriture en flux — 1 entrée CSV par table (tranches poussées au
    // fil de l'eau) + manifest.json en dernière entrée (ordre v1 conservé).
    // INF-E (D4) : streamZip retourne le sha256 des octets finaux → écrit dans
    // le COMPAGNON SEUL (le manifeste interne, sérialisé pendant l'écriture,
    // ne peut pas contenir sa propre empreinte).
    const sha256 = await this.streamZip(path.join(backupDir, file), async (makeEntry) => {
      let done = 0;
      for (const p of prepared) {
        throwIfAborted();
        let rows = 0;
        if (p.from && p.max) {
          // Borne haute EXCLUSIVE (time < to) → max + 1 pour inclure la dernière
          // ligne (sinon la ligne à max(time) est perdue). Identique à la v1.
          const to = p.max + 1;
          let entry: ZipEntryWriter | null = null;
          // En-tête = SCHÉMA (time + tags + champs), PAS Object.keys(1ʳᵉ ligne) :
          // IOx omet les clés NULL des lignes JSON → la 1ʳᵉ tranche (lignes les
          // plus anciennes, ex. sans « cluster ») donnerait un en-tête incomplet
          // et TOUTES les valeurs ultérieures de cette colonne seraient perdues
          // (bug mesuré en live 20.2 : vm_metrics/cluster — 20 652 valeurs).
          // Les colonnes du schéma sont le contrat de la table (même manifeste) ;
          // cellule NULL → vide (la restauration omet le tag — round-trip fidèle).
          const columns = this.csvColumns(p.schema);
          rows = await influx.forEachSqlChunk<SqlRow>(
            db,
            (_f, _t) => `SELECT * FROM ${quoteIdent(p.table)} WHERE time >= '${_f}' AND time < '${_t}' ORDER BY time`,
            p.from,
            to,
            async (chunkRows) => {
              if (chunkRows.length === 0) return;
              if (!entry) {
                entry = makeEntry(`${p.table}.csv`);
                await entry.push(strToU8(columns.join(',') + '\n'));
              }
              // Push par tranches bornées (CSV_PUSH_ROWS) — bloc synchrone
              // construction+deflate limité (cf. pushCsvRows).
              const e = entry;
              await this.pushCsvRows(chunkRows, columns, (body) => e.push(strToU8(body)));
            },
            { chunkDays: BACKUP_CHUNK_DAYS },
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
        done += 1;
        opts?.onTable?.(done, prepared.length, p.table);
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
    // INF-E (D4) — add-only : `sha256` du ZIP final (compagnon SEUL ; le
    // manifeste interne déjà sérialisé dans le ZIP ne peut pas le contenir).
    try {
      writeFileSync(
        path.join(backupDir, `${file.slice(0, -'.zip'.length)}.manifest.json`),
        JSON.stringify({ ...manifest, sha256 }, null, 2),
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
   *
   * INF-E (plan 54 — D4) : retourne le SHA-256 de TOUS les octets écrits
   * (hashe chaque chunk au passage vers le stream = octets du ZIP final —
   * mémoire bornée). Écrit dans le COMPAGNON SEUL par l'appelant (le
   * manifeste interne ne peut pas contenir sa propre empreinte).
   */
  private async streamZip(
    full: string,
    add: (makeEntry: (filename: string) => ZipEntryWriter) => Promise<void>,
  ): Promise<string> {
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
    const hash = createHash('sha256'); // INF-E D4 — empreinte des octets finaux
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
        hash.update(c); // INF-E D4 — chaque octet écrit au stream est hashé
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
      return hash.digest('hex'); // INF-E D4 — sha256 du ZIP final (compagnon seul)
    } catch (err) {
      stream.destroy();
      // createWriteStream ouvre le fd ASYNCHRONEMENTE : un unlinkSync immédiat
      // peut tourner AVANT fs.open → le fichier est créé APRÈS la suppression
      // (.part orphelin quand le process est sous charge CPU). On attend la
      // fermeture complète du stream (fd relâché) avant de supprimer ;
      // `closed` déjà vrai = 'close' déjà émis → suppression directe.
      if (!stream.closed) {
        await new Promise<void>((resolve) => stream.once('close', () => resolve()));
      }
      try {
        unlinkSync(part);
      } catch {
        // déjà absent (stream jamais ouvert / déjà supprimé)
      }
      throw err;
    }
  }

  /**
   * Écrit un fichier TEXTE en flux (plan 20, lot 20.3 — INF-A/I1c) : `write`
   * reçoit un `push(chunk)` qui déverse dans un `createWriteStream` avec
   * BACKPRESSURE (drain) — seule la tranche courante vit en mémoire. Écrit
   * d'abord `<full>.part`, RENOMME à la fin ; en cas d'échec le `.part` est
   * supprimé. `removeIfEmpty` : si `write` n'a rien poussé (table vide), le
   * fichier final n'est PAS créé (contrat exportTable : file='' si 0 ligne).
   */
  private async streamTextFile(
    full: string,
    write: (push: (chunk: string) => Promise<void>) => Promise<void>,
    opts?: { removeIfEmpty?: boolean },
  ): Promise<boolean> {
    const part = `${full}.part`;
    const stream = createWriteStream(part);
    const finished = new Promise<void>((resolve, reject) => {
      stream.once('finish', () => resolve());
      stream.once('error', (err: Error) => reject(err));
    });
    // Même motif que streamZip : le chemin d'échec n'attend PAS `finished`.
    void finished.catch(() => undefined);
    let bytes = 0;
    const push = async (chunk: string): Promise<void> => {
      bytes += Buffer.byteLength(chunk);
      if (!stream.write(chunk)) {
        await new Promise<void>((resolve, reject) => {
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
      }
    };
    try {
      await write(push);
      stream.end();
      await finished;
      if (opts?.removeIfEmpty && bytes === 0) {
        unlinkSync(part);
        return false;
      }
      renameSync(part, full);
      return true;
    } catch (err) {
      stream.destroy();
      // createWriteStream ouvre le fd ASYNCHRONEMENTE : un unlinkSync immédiat
      // peut tourner AVANT fs.open → le fichier est créé APRÈS la suppression
      // (.part orphelin quand le process est sous charge CPU). On attend la
      // fermeture complète du stream (fd relâché) avant de supprimer ;
      // `closed` déjà vrai = 'close' déjà émis → suppression directe.
      if (!stream.closed) {
        await new Promise<void>((resolve) => stream.once('close', () => resolve()));
      }
      try {
        unlinkSync(part);
      } catch {
        // déjà absent (stream jamais ouvert / déjà supprimé)
      }
      throw err;
    }
  }

  /**
   * Lecture d'un ZIP EN FLUX (plan 20, lot 20.2 — INF-A/I1b) : le fichier est
   * poussé à un `Unzip` incrémental morceau borné par morceau (avec
   * `register(UnzipInflate)` — OBLIGATOIRE, nos ZIP sont en deflate ; l'`Unzip`
   * nu n'enregistre que le pass-through 0). Pour chaque entrée rencontrée,
   * `onEntry(name, subscribe)` est appelé SYNCHRONEMENTE : elle branche son
   * handler de données via `subscribe(onData)` (onData est appelé de façon
   * synchrone avec les morceaux décompressés pendant le push — P2).
   *
   * Backpressure : `awaitCredit` est appelé (et attendu) après chaque push — il
   * laisse le consommateur rattraper (vidange de la file line-protocol) sans
   * quoi elle déborderait. `signal` vérifié entre les morceaux (annulation
   * coopérative). Mémoire bornée : un morceau décompressé + ce que le
   * consommateur rétient (plus jamais le ZIP entier).
   */
  private async streamZipEntries(
    full: string,
    onEntry: (name: string, subscribe: (onData: (chunk: Uint8Array, final: boolean) => void) => void) => void,
    opts?: { signal?: AbortSignal; awaitCredit?: () => Promise<void> | void },
  ): Promise<void> {
    const signal = opts?.signal;
    const awaitCredit = opts?.awaitCredit;
    const uz = new Unzip((file) => {
      onEntry(file.name, (onData) => {
        file.ondata = (err, chunk, final) => {
          if (err) throw err;
          onData(chunk ?? new Uint8Array(0), final);
        };
        file.start();
      });
    });
    uz.register(UnzipInflate); // deflate (compression 8) — requis pour les ZIP ZipDeflate (P1)
    const size = statSync(full).size;
    let read = 0;
    // Morceaux de LECTURE bornés à 16 Ko (défaut 64 Ko) : un push de 64 Ko
    // décompresse ~400 Ko → un seul bloc synchrone inflate+parse de ~90 ms
    // (mesuré, test dérive 20.2). 16 Ko → ~100 Ko décompressés → blocs ~20 ms :
    // la boucle d'événements reste responsive (< 100 ms) quel que soit le ZIP.
    const stream = createReadStream(full, { highWaterMark: 16 * 1024 });
    try {
      for await (const chunk of stream) {
        if (signal?.aborted) throw new Error('restore cancelled');
        read += chunk.length;
        uz.push(chunk as Uint8Array, read >= size); // final=true sur le morceau qui clôt le fichier
        await awaitCredit?.(); // consommateur : vidange de la file + yield boucle d'événements
      }
    } finally {
      stream.destroy();
    }
  }

  /**
   * Passe 1 (v1 sans compagnon, P4) : extrait `manifest.json` du ZIP en flux,
   * en COULANT les autres entrées (décompressées puis jetées — mémoire bornée,
   * CPU uniquement). Renvoie null si absent / illisible (le caller lève
   * « backup sans manifeste »). Les v2 (compagnon présent) n'appellent pas ceci.
   */
  private async extractManifestStreamed(full: string, signal?: AbortSignal): Promise<BackupManifest | null> {
    let manifest: BackupManifest | null = null;
    await this.streamZipEntries(
      full,
      (name, subscribe) => {
        if (name !== 'manifest.json') {
          subscribe(() => undefined); // coule : décompresse puis jette (mémoire bornée)
          return;
        }
        const decoder = new TextDecoder('utf-8'); // UTF-8 scindé entre morceaux (P3 bis)
        let text = '';
        subscribe((chunk, final) => {
          text += decoder.decode(chunk, { stream: !final });
          if (final) {
            try {
              const parsed = JSON.parse(text) as BackupManifest;
              if (parsed && Array.isArray(parsed.tables)) manifest = parsed;
            } catch {
              // manifeste illisible → null
            }
          }
        });
      },
      { signal },
    );
    return manifest;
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
  listBackups(): Array<{ file: string; db: string; createdAt: string; size: number; tables: number; rows: number; tableList: Array<{ name: string; rows: number }>; auto?: boolean; endpointId?: string; verify?: { at: string; ok: boolean; note?: string }; copy?: { dir: string; at: string; ok: boolean; error?: string } }> {
    const backupDir = this.ctx.config.influx.backupDir;
    let entries: string[] = [];
    try {
      entries = readdirSync(backupDir);
    } catch {
      return [];
    }
    const out: Array<{ file: string; db: string; createdAt: string; size: number; tables: number; rows: number; tableList: Array<{ name: string; rows: number }>; auto?: boolean; endpointId?: string; verify?: { at: string; ok: boolean; note?: string }; copy?: { dir: string; at: string; ok: boolean; error?: string } }> = [];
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
        // INF-D (plan 53) — add-only : noms + nb de lignes PAR table (cases à
        // cocher du dialogue de restauration ; le manifeste les a déjà en mémoire).
        tableList: manifest.tables.map((t) => ({ name: t.name, rows: t.rows })),
        // Lot 4a — add-only : drapeaux auto/shard (la purge s'en sert).
        ...(manifest.auto ? { auto: true } : {}),
        ...(manifest.endpointId ? { endpointId: manifest.endpointId } : {}),
        // INF-E (plan 54 — D4/D5) — add-only : états verify/copie relayés
        // (carte « Sauvegardes » — GET /api/influx-backup/status, D7).
        ...(manifest.verify ? { verify: manifest.verify } : {}),
        ...(manifest.copy ? { copy: manifest.copy } : {}),
      });
    }
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /**
   * Lot 4a — purge des sauvegardes AUTOMATIQUES : par groupe (instance, base),
   * ne conserve que les `keepPerDb` plus récents et supprime les ZIP + manifestes
   * compagnons plus anciens. Garde-fous : les sauvegardes MANUELLES (manifeste
   * sans `auto: true`) ne sont JAMAIS purgées, ni les ZIP v1 sans compagnon
   * (drapeau inconnu → préservé). Retourne les fichiers supprimés (journal).
   */
  pruneAutoBackups(keepPerDb: number): { deleted: string[]; kept: number } {
    const backupDir = this.ctx.config.influx.backupDir;
    let entries: string[] = [];
    try {
      entries = readdirSync(backupDir);
    } catch {
      return { deleted: [], kept: 0 };
    }
    const keep = Math.max(1, Math.floor(keepPerDb));
    const groups = new Map<string, Array<{ file: string; createdAt: string }>>();
    for (const f of entries) {
      if (!/^backup-[\w.-]+\.zip$/.test(f)) continue;
      const companion = path.join(backupDir, `${f.slice(0, -'.zip'.length)}.manifest.json`);
      let manifest: BackupManifest;
      try {
        manifest = JSON.parse(readFileSync(companion, 'utf8')) as BackupManifest;
      } catch {
        continue; // v1 (pas de compagnon) ou illisible → JAMAIS purgé
      }
      if (manifest.auto !== true) continue; // manuel → JAMAIS purgé
      const key = `${manifest.endpointId ?? ''}|${manifest.db}`;
      const g = groups.get(key) ?? [];
      g.push({ file: f, createdAt: manifest.createdAt });
      groups.set(key, g);
    }
    const deleted: string[] = [];
    let kept = 0;
    for (const g of groups.values()) {
      g.sort((a, b) => b.createdAt.localeCompare(a.createdAt)); // plus récent d'abord (ISO)
      kept += Math.min(g.length, keep);
      for (const old of g.slice(keep)) {
        try {
          unlinkSync(path.join(backupDir, old.file));
        } catch {
          continue; // disparu entre-temps → compagnon probablement déjà parti
        }
        try {
          unlinkSync(path.join(backupDir, `${old.file.slice(0, -'.zip'.length)}.manifest.json`));
        } catch {
          // compagnon déjà absent — le ZIP est parti, c'est l'essentiel
        }
        deleted.push(old.file);
      }
    }
    return { deleted, kept };
  }

  /**
   * INF-E (plan 54 — D3b) — rétention PAR GROUPE (instance, base) après une
   * sauvegarde RÉUSSIE : conserve les plus récents selon `keep` (count ET/OU
   * days — prédicat pur shared {@link retentionPruneCount} : position > count OU
   * âge > days, union = max des suffixes d'une liste triée) ; supprime les ZIP +
   * compagnons au-delà. AUTO uniquement (manuelles/importées/v1 JAMAIS — même
   * garde-fou que {@link pruneAutoBackups}). Best-effort : dossier absent →
   * no-op ; fichier disparu entre-temps → ignoré. `kept` = conservés dans le groupe.
   */
  pruneGroup(endpointId: string | null, db: string, keep: BackupKeepPolicy): { deleted: string[]; kept: number } {
    const backupDir = this.ctx.config.influx.backupDir;
    let entries: string[] = [];
    try {
      entries = readdirSync(backupDir);
    } catch {
      return { deleted: [], kept: 0 };
    }
    const group: Array<{ file: string; createdAtMs: number }> = [];
    for (const f of entries) {
      if (!/^backup-[\w.-]+\.zip$/.test(f)) continue;
      const companion = path.join(backupDir, `${f.slice(0, -'.zip'.length)}.manifest.json`);
      let manifest: BackupManifest;
      try {
        manifest = JSON.parse(readFileSync(companion, 'utf8')) as BackupManifest;
      } catch {
        continue; // v1 (pas de compagnon) ou illisible → JAMAIS purgé
      }
      if (manifest.auto !== true) continue; // manuel/importé → JAMAIS purgé
      if (manifest.db !== db) continue;
      if ((manifest.endpointId ?? null) !== (endpointId ?? null)) continue;
      const t = Date.parse(manifest.createdAt);
      group.push({ file: f, createdAtMs: Number.isFinite(t) ? t : 0 });
    }
    group.sort((a, b) => b.createdAtMs - a.createdAtMs); // plus récent d'abord
    // retentionPruneCount retourne le NOMBRE À PURGER (suffixe des plus anciens) :
    // la purge commence à l'index `length - prune` (sinon on purgerait `prune`
    // entrées au lieu de `length - prune` — bug constaté en recette live ⑥).
    const prune = retentionPruneCount(group, keep, Date.now());
    const deleted: string[] = [];
    for (const old of group.slice(group.length - prune)) {
      try {
        unlinkSync(path.join(backupDir, old.file));
      } catch {
        continue; // disparu entre-temps → compagnon probablement déjà parti
      }
      try {
        unlinkSync(path.join(backupDir, `${old.file.slice(0, -'.zip'.length)}.manifest.json`));
      } catch {
        // compagnon déjà absent — le ZIP est parti, c'est l'essentiel
      }
      deleted.push(old.file);
    }
    return { deleted, kept: group.length - deleted.length };
  }

  /**
   * INF-E (plan 54 — D4) — vérification d'intégrité d'une sauvegarde :
   * ré-hash SHA-256 EN FLUX de tous les octets + comptage des lignes CSV
   * (en-têtes exclus, {@link countZipCsvRows} — jamais readFileSync, piège 4 :
   * raw 532 Mo OK) vs le manifeste compagnon (`rows` cumulé, `sha256`).
   *
   * - compagnon absent/illisible → `ok:false` + note (la migration paresseuse
   *   de listBackups le recrée d'habitude avant une vérif UI) ;
   * - vieux backup SANS `sha256` → `sha256Match:null` + note « empreinte
   *   absente — contrôle lignes seul » (D4) ;
   * - ZIP corrompu (bit flip) → inflate/lecture en échec → note « lignes
   *   illisibles » et/ou empreinte divergente → `ok:false`.
   *
   * Lève UNIQUEMENT sur nom invalide / fichier introuvable / annulation
   * (signal) — les corruptions sont un RÉSULTAT (`ok:false`), pas une exception.
   * Le résultat est persisté dans le compagnon par l'appelant
   * ({@link updateBackupCompanion}, réécriture atomique du petit JSON).
   */
  async verifyBackup(file: string, opts?: { signal?: AbortSignal }): Promise<BackupVerifyResult> {
    const backupDir = this.ctx.config.influx.backupDir;
    if (!/^backup-[\w.-]+\.zip$/.test(file)) throw new Error('nom de sauvegarde invalide');
    const full = path.join(backupDir, file);
    if (!existsSync(full)) throw new Error(`sauvegarde « ${file} » introuvable`);
    let manifest: BackupManifest | null = null;
    try {
      manifest = JSON.parse(readFileSync(path.join(backupDir, `${file.slice(0, -'.zip'.length)}.manifest.json`), 'utf8')) as BackupManifest;
    } catch {
      // v1 (pas de compagnon) ou JSON illisible
    }
    if (!manifest || !Array.isArray(manifest.tables)) {
      return { ok: false, sha256Match: null, rowsManifest: null, rowsActual: 0, note: 'compagnon absent ou illisible — vérification impossible' };
    }
    const rowsManifest = manifest.tables.reduce((s, t) => s + (Number(t.rows) || 0), 0);
    const sha = await fileSha256(full, opts?.signal);
    const sha256Match = typeof manifest.sha256 === 'string' && manifest.sha256 !== '' ? sha === manifest.sha256 : null;
    let rowsActual = 0;
    let rowsError: string | null = null;
    try {
      rowsActual = await countZipCsvRows(full, opts?.signal);
    } catch (err) {
      // ZIP corrompu : l'inflation échoue — l'empreinte prouve déjà la divergence.
      rowsError = (err as Error).message;
    }
    const rowsOk = rowsError == null && rowsActual === rowsManifest;
    const ok = sha256Match == null ? rowsOk : sha256Match && rowsOk;
    const rowsDesc =
      rowsError != null
        ? `lignes illisibles (${rowsError})`
        : `lignes ${rowsActual}/${rowsManifest} ${rowsOk ? 'conformes' : 'DIVERGENTES'}`;
    const note =
      sha256Match == null ? `empreinte absente — contrôle lignes seul : ${rowsDesc}` : `empreinte ${sha256Match ? 'conforme' : 'DIVERGENTE'} · ${rowsDesc}`;
    return { ok, sha256Match, rowsManifest, rowsActual, note };
  }

  /**
   * INF-E (plan 54 — D4/D5) — mise à jour de champs du compagnon d'une
   * sauvegarde (`verify` / `copy`) : réécriture ATOMIQUE du petit JSON
   * (tmp → rename). Best-effort : un échec loggue un warn (le ZIP reste la
   * preuve de succès ; le compagnon est la métadonnée — listBackups répare).
   */
  updateBackupCompanion(file: string, patch: { verify?: BackupManifest['verify']; copy?: BackupManifest['copy'] }): void {
    try {
      const backupDir = this.ctx.config.influx.backupDir;
      const companion = path.join(backupDir, `${file.slice(0, -'.zip'.length)}.manifest.json`);
      let manifest: BackupManifest;
      try {
        manifest = JSON.parse(readFileSync(companion, 'utf8')) as BackupManifest;
      } catch {
        return; // v1 sans compagnon → rien à mettre à jour (migration paresseuse)
      }
      const tmp = `${companion}.tmp`;
      writeFileSync(tmp, `${JSON.stringify({ ...manifest, ...patch }, null, 2)}\n`, 'utf8');
      renameSync(tmp, companion);
    } catch (err) {
      this.ctx.logger.warn(`archiver : compagnon non mis à jour (${(err as Error).message})`);
    }
  }

  /**
   * Inf-E (plan 54 — commit ⑥, D10) — lit le `manifest.json` INTERNE d'un ZIP
   * de sauvegarde (entrée « manifest.json », méthodes 8/0, ≤ 4 MiB) et valide
   * sa forme minimale (db/createdAt/tables[]). Retourne `null` sur TOUT échec
   * (fichier absent, ZIP illisible, entrée absente, JSON invalide, forme
   * inattendue) — la route d'import convertit en 422 `not-a-prox4u-backup`.
   *
   * Mémoire bornée : EOCD + central directory + l'entrée manifeste seule
   * (JAMAIS le ZIP complet — piège 4 : raw labo 532 Mo). Consommé par la route
   * POST /api/admin/influx-backup/import (validation REQUEISE avant l'acceptation).
   */
  async readZipManifest(full: string): Promise<BackupManifest | null> {
    let fd: number | null = null;
    try {
      if (!existsSync(full)) return null;
      fd = openSync(full, 'r');
      const entry = readZipCentral(fd).find((e) => e.name === 'manifest.json');
      if (!entry) return null;
      const manifest = JSON.parse((await readEntryBytes(full, entry)).toString('utf8')) as BackupManifest;
      if (typeof manifest?.db !== 'string' || typeof manifest?.createdAt !== 'string' || !Array.isArray(manifest?.tables)) {
        return null; // JSON valide mais forme inattendue → pas une sauvegarde Prox4u
      }
      return manifest;
    } catch {
      return null;
    } finally {
      if (fd !== null) closeSync(fd);
    }
  }

  /**
   * INF-E (plan 54 — D5) — copie externe d'une sauvegarde (ZIP + compagnon
   * avec l'état verify FINAL) vers `copyDir` : ATOMIQUE (`.tmp-<file>` →
   * rename), `mkdir -p` tenté si absent (pratique labo). REFUSÉ si `copyDir`
   * identique au dossier de sauvegarde (copie de soi-même — grossièreté).
   *
   * NE LÈVE JAMAIS : tout échec (montage NFS absent/injoignable, permissions,
   * dossier plein — exigence utilisateur Q2 2026-12-28) → `{ ok:false, error }`
   * et le `.tmp` partiel est nettoyé. L'appelant trace l'état (compagnon +
   * carte) ; la sauvegarde SOURCE est toujours conservée — un cycle ne peut
   * PAS échouer sur la copie.
   */
  async copyBackup(file: string, copyDir: string): Promise<{ ok: true } | { ok: false; error: string }> {
    const backupDir = this.ctx.config.influx.backupDir;
    const src = path.join(backupDir, file);
    const srcCompanion = path.join(backupDir, `${file.slice(0, -'.zip'.length)}.manifest.json`);
    const tmp = path.join(copyDir, `.tmp-${file}`);
    try {
      if (!/^backup-[\w.-]+\.zip$/.test(file)) throw new Error('nom de sauvegarde invalide');
      if (!existsSync(src)) throw new Error(`source introuvable : ${file}`);
      if (path.resolve(copyDir) === path.resolve(backupDir)) throw new Error('copyDir identique au dossier de sauvegarde');
      mkdirSync(copyDir, { recursive: true });
      // ZIP en flux (backpressure gérée par pipeline ; mémoire bornée).
      await pipeline(createReadStream(src), createWriteStream(tmp));
      renameSync(tmp, path.join(copyDir, file));
      // Compagnon (petit JSON — readFileSync OK) APRÈS le ZIP : il porte
      // l'état verify final (la vérification précède la copie dans la chaîne).
      if (existsSync(srcCompanion)) {
        const destCompanion = path.join(copyDir, `${file.slice(0, -'.zip'.length)}.manifest.json`);
        writeFileSync(`${destCompanion}.tmp`, readFileSync(srcCompanion));
        renameSync(`${destCompanion}.tmp`, destCompanion);
      }
      return { ok: true };
    } catch (err) {
      // Nettoyage du `.tmp` partiel (jamais de résidu dans copyDir).
      try {
        unlinkSync(tmp);
      } catch {
        // absent (échec avant création / déjà renommé)
      }
      return { ok: false, error: (err as Error).message.slice(0, 300) };
    }
  }

  /**
   * Restaure une sauvegarde (POST /api/influxdb/actions/database/restore),
   * version EN FLUX (plan 20, lot 20.2 — INF-A/I1b) : le ZIP n'est JAMAIS
   * chargé en entier — lecture par morceaux bornés via streamZipEntries
   * (Unzip incrémental), chaque CSV parsé ligne par ligne (parseur
   * incrémental), réinjection line-protocol par lots de 1000 (writeLp,
   * précision seconde). Mémoire bornée à un morceau décompressé + un lot lp.
   *
   * INF-D (plan 53 — spec 07 §D/I5) — opts ADD-ONLY (D8 : sans eux,
   * comportement + réponses IDENTIQUES à 20.2 ; le rapport est un SUPERSET —
   * champs legacy conservés, nouveaux ajoutés) :
   * - `target` : `original` (append base d'origine — défaut) | `new-db`
   *   (restaure vers `targetDb`, qui NE DOIT PAS exister déjà → erreur, pas
   *   d'écrasement silencieux) | `replace` (destructif : sauvegarde de
   *   sécurité de la base d'origine → drop des tables sélectionnées →
   *   restauration ; `force: true` exigé hors essai à blanc) ;
   * - `tables` : sous-ensemble du manifeste (null/absent = TOUTES ; nom hors
   *   manifeste → erreur — liste blanche D2) ;
   * - `from`/`to` : plage de dates [from, to) en epoch SECONDES (D3, globale
   *   à toutes les tables ; les lignes hors plage sont ignorées, raison
   *   typée `out-of-range`) ;
   * - `dryRun` : essai à blanc (D4) — lit le ZIP, compte les lignes par
   *   raison, valide le schéma, N'ÉCRIT RIEN (ni base, ni table, ni ligne) ;
   * - `onTable(done, total, table)` : progression par table (task runner).
   *
   * Rapport enrichi (D5/D6) : par table `valid`/`written`/`skipped` (legacy =
   * somme des raisons) + raisons typées (`no-timestamp`, `no-fields`,
   * `out-of-range`, `rejected` — lot refusé par InfluxDB, compté et continué),
   * `emptyTagOmitted` (informatif — la ligne EST écrite), `schemaOk`,
   * `subSecondRows` (seconde conservée — simple signal).
   *
   * `signal` optionnel (annulation coopérative, branchée aux tâches en
   * 20.4) : vérifié entre les morceaux et avant chaque lot.
   * Lève si le fichier est absent, le manifeste illisible ou l'annulation.
   */
  async restoreBackup(
    file: string,
    opts?: {
      signal?: AbortSignal;
      /** INF-D — cible de restauration (défaut `original` = comportement 20.2). */
      target?: RestoreTarget;
      /** INF-D — requis si `target='new-db'` (regex validée ; défense en profondeur). */
      targetDb?: string;
      /** INF-D — sous-ensemble du manifeste (null/absent = toutes les tables). */
      tables?: string[] | null;
      /** INF-D — epoch secondes, borne basse INCLUSIVE. */
      from?: number | null;
      /** INF-D — epoch secondes, borne haute EXCLUSIVE. */
      to?: number | null;
      /** INF-D — essai à blanc : aucune écriture, rapport seul. */
      dryRun?: boolean;
      /** INF-D — exigé pour `replace` hors essai à blanc (garde-fou INF-C). */
      force?: boolean;
      /** INF-D — progression par table (task runner K3). */
      onTable?: (done: number, total: number, table: string) => void;
      /** INF-F (plan 55 — D2) — override d'instance : null = global explicite, chaîne = shard, absent = manifeste. */
      instance?: string | null;
      /** INF-F (plan 55 — D1) — client injecté (tests) ; sinon résolu par le routeur de shards. */
      client?: InfluxClient;
      /** 65 W1 (INF-D V2) — précision d'horodatage : 'preserve' (défaut) | 'seconds'. */
      ns?: 'preserve' | 'seconds';
      /** 65 W1 (INF-D V2) — plage PAR table (prime sur la plage globale). */
      ranges?: Record<string, { from: number | null; to: number | null }> | null;
    },
  ): Promise<RestoreReport> {
    // INF-F (plan 55 — D1/D2) : client d'écriture résolu APRÈS lecture du
    // manifeste (instance du manifeste ou override `instance`) — bloc plus bas ;
    // `let` car la résolution suit le manifeste.
    let influx: InfluxClient;
    const signal = opts?.signal;
    const target: RestoreTarget = opts?.target ?? 'original';
    const dryRun = opts?.dryRun ?? false;
    // 65 W1 (INF-D V2) — ns + plages par table (add-only ; défauts = historique).
    const ns: 'preserve' | 'seconds' = opts?.ns === 'seconds' ? 'seconds' : 'preserve';
    const ranges = opts?.ranges ?? null;
    // Validations défensives (la route normalise via normalizeRestoreOptions —
    // D1/D8 : l'archiver reste sûr même appelé directement par un handler).
    if (target === 'new-db' && (!opts?.targetDb || !RESTORE_TARGET_DB_RE.test(opts.targetDb))) {
      throw new Error('paramètres invalides : targetDb requis pour target=new-db');
    }
    if (target === 'replace' && !dryRun && opts?.force !== true) {
      throw new Error('target=replace exige force: true (destructif — sauvegarde de sécurité + drop des tables)');
    }
    const from = opts?.from ?? null;
    const to = opts?.to ?? null;
    const full = path.join(this.ctx.config.influx.backupDir, file);
    if (!existsSync(full)) throw new Error(`backup not found: ${file}`);
    // (1) Manifeste AVANT les CSV (P4 : il est en DERNIÈRE entrée du ZIP) :
    //     compagnon `<base>.manifest.json` (v2) si lisible, sinon passe 1
    //     streaming du ZIP (v1 sans compagnon).
    let manifest: BackupManifest | null = null;
    const companion = full.slice(0, -'.zip'.length) + '.manifest.json';
    if (existsSync(companion)) {
      try {
        const parsed = JSON.parse(readFileSync(companion, 'utf8')) as BackupManifest;
        if (parsed && Array.isArray(parsed.tables)) manifest = parsed;
      } catch {
        // compagnon corrompu → repli sur le manifeste interne du ZIP
      }
    }
    if (!manifest) manifest = await this.extractManifestStreamed(full, signal);
    if (!manifest) throw new Error(`backup sans manifeste: ${file}`);
    const m = manifest; // const (narrowing capturé par les closures)
    // INF-F (plan 55 — D1/D2) : la restauration est ROUTÉE vers l'instance
    // nommée par le manifeste (shard) — historiquement figée sur le global
    // (risque de misplaced data sur un backup shard). Override ADD-ONLY
    // `instance` (null = global explicite) ; cible inconnue → erreur EXPLICITE
    // (pas de repli silencieux — misplaced data pire qu'une erreur). Sharding
    // dormant (manifeste sans endpointId, aucun shard) → global : comportement
    // strictement inchangé (motif dormance INF-E).
    const hasOverride = opts?.instance !== undefined;
    const wanted = hasOverride ? (opts.instance as string | null) : (m.endpointId ?? null);
    influx = (opts?.client ??
      (wanted == null
        ? this.ctx.influx
        : shardClientsWithIds(this.ctx).find((x) => (x.endpointId ?? null) === wanted)?.client)) as InfluxClient;
    if (!influx) throw new Error(`instance « ${wanted} » inconnue (shard retiré ?)`);
    const reportInstance = wanted;
    // (2) Tables sélectionnées (D2) : null/absent = TOUTES ; sinon liste
    //     blanche contre le manifeste (dédoublonnée — nom hors manifeste → erreur).
    let selected: BackupTableManifest[];
    if (opts?.tables == null) {
      selected = m.tables;
    } else {
      const byName = new Map(m.tables.map((t) => [t.name, t] as [string, BackupTableManifest]));
      selected = [];
      for (const name of new Set(opts.tables)) {
        const t = byName.get(name);
        if (!t) throw new Error(`table hors manifeste: ${name}`);
        selected.push(t);
      }
    }
    // 65 W1 (INF-D V2) — plages par table : liste blanche contre le manifeste
    // (nom hors manifeste → erreur, même posture que `tables`).
    if (ranges !== null) {
      const known = new Set(m.tables.map((t) => t.name));
      for (const name of Object.keys(ranges)) {
        if (!known.has(name)) throw new Error(`ranges: table hors manifeste: ${name}`);
      }
    }
    const targetDb = target === 'new-db' ? (opts?.targetDb as string) : m.db;
    const warnings: string[] = [];
    // (3) new-db (D1) : la cible NE DOIT PAS exister déjà (pas d'écrasement
    //     silencieux — l'admin choisit `replace`). Défense en profondeur : la
    //     route pré-checke aussi (409 avant soumission de la tâche).
    if (target === 'new-db') {
      const dbs = await influx.listDatabases();
      if (dbs.some((d) => d.name === targetDb)) {
        throw new Error(`database already exists: ${targetDb}`);
      }
    }
    // (4) replace (D1, destructif) : sauvegarde de sécurité COMPLÈTE de la
    //     base d'origine (pattern INF-C), PUIS drop des tables sélectionnées —
    //     avant toute écriture. L'essai à blanc n'écrit rien → ignoré.
    if (target === 'replace' && !dryRun) {
      // INF-F : la sauvegarde de sécurité lit AUSSI l'instance effective (shard).
      const bk = await this.backupDatabase(m.db, { signal, client: influx });
      warnings.push(`sauvegarde de sécurité créée : ${bk.file}`);
      for (const t of selected) {
        await influx.dropTable(m.db, t.name);
      }
    }
    // (5) Base + tables sélectionnées créées AVANT le flux (P5 : les lignes
    //     lp sont auto-porteuses → vidange de lots table-agnostique possible).
    //     Essai à blanc : AUCUNE écriture (D4).
    if (!dryRun) {
      await influx.createDatabase(targetDb);
      for (const t of selected) {
        await influx.createTable(targetDb, t.name, t.tags, t.fields);
      }
    }
    // (6) Essai à blanc (D4, spec 07 §D.3) : validation du schéma PAR RAPPORT
    //     À LA BASE CIBLE — champs présents dans la cible mais absents du
    //     backup → avertissement informatif (deviendront NULL), jamais bloquant.
    if (dryRun && target !== 'new-db' && typeof influx.tableSchema === 'function') {
      for (const t of selected) {
        try {
          const existing = await influx.tableSchema(targetDb, t.name);
          if (!existing) continue; // table absente de la cible → rien à comparer
          const backupFields = new Set(t.fields.map((f) => f.name));
          const missing = existing.fields.filter((f) => !backupFields.has(f.name));
          if (missing.length > 0) {
            warnings.push(`table « ${t.name} » : ${missing.length} champ(s) de la base cible absent(s) du backup (deviendront NULL)`);
          }
        } catch {
          // cible injoignable / table absente → comparaison sautée
        }
      }
    }
    // (7) File line-protocol + vidange table-agnostique (P2 : ondata est
    //     SYNCHRONE, writeLp est ASYNCHRONE → la vidange se fait dans
    //     awaitCredit, après chaque morceau poussé à l'Unzip). Chaque entrée
    //     porte sa table (comptage `rejected` par table si le lot est refusé).
    const queue: Array<{ table: string; lp: string }> = [];
    interface TableCounters {
      written: number;
      valid: number;
      skipped: number;
      ignored: { 'no-timestamp': number; 'no-fields': number; 'out-of-range': number; rejected: number };
      emptyTagOmitted: number;
      subSecondRows: number;
      nsPreserved: boolean;
      schemaOk: boolean;
    }
    const counters = new Map<string, TableCounters>();
    const drain = async (): Promise<void> => {
      while (queue.length > 0) {
        if (signal?.aborted) throw new Error('restore cancelled'); // annulation entre les lots
        const batch = queue.splice(0, 1000);
        try {
          // 65 W1 — précision homogène par mode de restauration (add-only).
          await influx.writeLp(targetDb, batch.map((b) => b.lp), ns === 'preserve' ? 'ns' : 's');
        } catch (err) {
          // Lot refusé par InfluxDB (D5 `rejected`) : lignes comptées (écrites
          // → rejetées) + avertissement porteur du message ; le RESTE continue
          // (un lot invalide ne doit pas perdre une restauration entière).
          for (const b of batch) {
            const c = counters.get(b.table);
            if (c) {
              c.written = Math.max(0, c.written - 1);
              c.ignored.rejected += 1;
              c.skipped += 1;
            }
          }
          warnings.push(`lot refusé par InfluxDB (${batch.length} ligne(s) : ${String(err).slice(0, 200)})`);
        }
      }
    };
    // (8) Passe 2 : CSV de chaque table SÉLECTIONNÉE, parsés ligne par ligne en flux.
    const schemaByTable = new Map<string, BackupTableManifest>(
      selected.map((t) => [t.name, t] as [string, BackupTableManifest]),
    );
    let doneTables = 0;
    await this.streamZipEntries(
      full,
      (name, subscribe) => {
        if (name === 'manifest.json') {
          subscribe(() => undefined); // déjà lu en amont → coule
          return;
        }
        const tableName = name.endsWith('.csv') ? name.slice(0, -'.csv'.length) : null;
        const t = tableName != null ? schemaByTable.get(tableName) : undefined;
        if (tableName == null || !t) {
          subscribe(() => undefined); // entrée inconnue / table non sélectionnée → coule
          return;
        }
        const parser = createCsvRowParser();
        const decoder = new TextDecoder('utf-8'); // UTF-8 scindé entre morceaux
        let header: string[] | null = null;
        let timeIdx = -1;
        let tagIdxs: number[] = [];
        let fieldIdxs: Array<{ f: { name: string; type: InfluxFieldType }; idx: number }> = [];
        let written = 0;
        let valid = 0;
        let skipped = 0;
        let emptyTagOmitted = 0;
        let subSecondRows = 0;
        let nsPreserved = false;
        let schemaOk = true;
        const ignored: TableCounters['ignored'] = { 'no-timestamp': 0, 'no-fields': 0, 'out-of-range': 0, rejected: 0 };
        subscribe((chunk, final) => {
          const rows = parser.push(decoder.decode(chunk, { stream: !final }));
          if (final) rows.push(...parser.flush());
          for (const row of rows) {
            if (header === null) {
              header = row; // 1ʳᵉ ligne = en-tête
              const h = row; // const : narrowing capturé par les flèches ci-dessous
              timeIdx = t.time ? h.indexOf(t.time) : -1;
              tagIdxs = t.tags.map((tag) => h.indexOf(tag));
              fieldIdxs = t.fields.map((f) => ({ f, idx: h.indexOf(f.name) }));
              // D4 schemaOk : TOUTES les colonnes du manifeste présentes dans
              // l'en-tête CSV (time déclaré, tags, champs).
              schemaOk =
                (t.time ? timeIdx >= 0 : true) &&
                tagIdxs.every((i) => i >= 0) &&
                fieldIdxs.every(({ idx }) => idx >= 0);
              continue;
            }
            const rawTime = timeIdx >= 0 ? row[timeIdx] ?? null : null;
            // 65 W1 (INF-D V2) — time ns ENTIER (chaîne du parseur CSV) :
            // influxTsToUnix ne le reconnaît pas (Date.parse → NaN) → conversion
            // epoch s ici. La chaîne ORIGINALE est conservée (aucune perte de
            // précision : Number() arrondirait au double le plus proche).
            let nsStr: string | null = null;
            let ts = influxTsToUnix(rawTime);
            if (ns === 'preserve' && typeof rawTime === 'string' && /^\d{16,}$/.test(rawTime.trim())) {
              nsStr = rawTime.trim();
              ts = Math.floor(Number(nsStr) / 1e9);
            }
            if (!ts) {
              ignored['no-timestamp'] += 1;
              skipped++;
              continue;
            }
            // Sous-seconde : ISO décimal OU ns entiers (granularité ns par nature).
            if (nsStr !== null || hasSubSecondPrecision(rawTime)) subSecondRows++;
            if (nsStr !== null) nsPreserved = true;
            // 65 W1 (INF-D V2) — plage PAR table (prime sur la globale D3).
            const tr = ranges?.[t.name];
            const effFrom = tr !== undefined ? tr.from : from;
            const effTo = tr !== undefined ? tr.to : to;
            if ((effFrom !== null && ts < effFrom) || (effTo !== null && ts >= effTo)) {
              ignored['out-of-range'] += 1;
              skipped++;
              continue;
            }
            // Tag NULL/absent (cellule CSV vide — IOx omet les clés NULL des
            // lignes JSON, et une colonne tout-NULL peut manquer du SELECT) →
            // tag OMITTED : un point sans ce tag est stocké NULL, à l'identique
            // de la ligne source. Une valeur de tag VIDE serait invalide en
            // line-protocol (IOx 400 « Expected tag value » — bug mesuré en
            // live 20.2 sur vm_metrics/cluster). Compté `emptyTagOmitted`
            // (informatif — la ligne EST écrite, D5).
            const tagParts: string[] = [];
            let hadEmptyTag = false;
            for (let i = 0; i < t.tags.length; i++) {
              const v = row[tagIdxs[i]];
              if (v === null || v === undefined || v === '') {
                hadEmptyTag = true;
                continue;
              }
              tagParts.push(`${t.tags[i]}=${escapeTag(v)}`);
            }
            if (hadEmptyTag) emptyTagOmitted++;
            const tagPart = tagParts.join(',');
            const fieldParts: string[] = [];
            for (const { f, idx } of fieldIdxs) {
              const v = row[idx];
              if (v === null || v === undefined || v === '') continue; // champ absent
              fieldParts.push(
                f.type === 'utf8' ? `${escapeTag(f.name)}=${escapeFieldString(v)}` : `${escapeTag(f.name)}=${v}`,
              );
            }
            if (fieldParts.length === 0) {
              ignored['no-fields'] += 1; // line-protocol exige ≥ 1 champ
              skipped++;
              continue;
            }
            // 65 W1 — preserve : ns tels quels (chaîne CSV) sinon seconde EXACTE
            // (ts×10⁹, sans perte pour des entiers < 2^53×256) ; seconds : legacy.
            const lpTs = ns === 'preserve' ? (nsStr ?? String(ts * 1_000_000_000)) : String(ts);
            const lp = [t.name, tagPart].filter(Boolean).join(',') + ` ${fieldParts.join(',')} ${lpTs}`;
            valid++; // D4 : essai à blanc = « écrirait » ; sinon = écrit
            if (!dryRun) {
              queue.push({ table: t.name, lp });
              written++;
            }
          }
          if (final) {
            counters.set(t.name, { written, valid, skipped, ignored, emptyTagOmitted, subSecondRows, nsPreserved, schemaOk });
            doneTables++;
            opts?.onTable?.(doneTables, selected.length, t.name);
          }
        });
      },
      { signal, awaitCredit: drain },
    );
    await drain(); // résiduel (dernier lot < 1000)
    return {
      db: targetDb,
      target,
      dryRun,
      instance: reportInstance, // INF-F (plan 55 — D1) : instance effective (null = global)
      tables: selected.map((t) => {
        const c = counters.get(t.name);
        return {
          table: t.name,
          rows: t.rows,
          written: c?.written ?? 0,
          skipped: c?.skipped ?? 0,
          valid: c?.valid ?? 0,
          ignored: c?.ignored ?? { 'no-timestamp': 0, 'no-fields': 0, 'out-of-range': 0, rejected: 0 },
          emptyTagOmitted: c?.emptyTagOmitted ?? 0,
          schemaOk: c?.schemaOk ?? false,
          subSecondRows: c?.subSecondRows ?? 0,
          nsPreserved: ns === 'preserve' ? c?.nsPreserved ?? false : false,
        };
      }),
      warnings,
    };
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
