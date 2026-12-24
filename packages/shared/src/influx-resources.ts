/**
 * Ressources du serveur InfluxDB 3 Core (INF-B/B6, plan 33 vague 3 — spec plan
 * 07 §B6) : InfluxDB 3 Core expose `/metrics` (format Prometheus, Bearer
 * obligé) — mémoire du pool DataFusion, cache Parquet, écritures serveur.
 * Vérifié au labo (InfluxDB 3.11, 2026-12-24) : PAS de métrique CPU processus
 * → affichée seulement ce qui est disponible (spec).
 *
 * Modèle PUR (aucun accès HTTP) : la route appelle `InfluxClient.getMetrics()`
 * puis délègue ici le parsing de l'exposition Prometheus + le hit rate du cache.
 * Testable sans instance. Add-only.
 */

/** Snapshot des métriques ressources extraites de `/metrics` (null = absente). */
export interface InfluxResourcesSnapshot {
  /** pool mémoire DataFusion — borne haute (bytes) */
  memPoolLimitBytes: number | null;
  /** pool mémoire DataFusion — réservé (bytes) */
  memPoolReservedBytes: number | null;
  /** taille du cache Parquet (bytes) */
  parquetCacheBytes: number | null;
  /** nombre de fichiers Parquet en cache */
  parquetCacheFiles: number | null;
  /** accès cache Parquet servis en cache (cumul, monotone) */
  parquetCacheHits: number | null;
  /** accès cache Parquet manqués (miss + miss_while_fetching, cumul) */
  parquetCacheMisses: number | null;
  /** octets écrits côté serveur (cumul, monotone — depuis le démarrage d'InfluxDB) */
  writeBytesTotal: number | null;
  /** lignes écrites côté serveur (cumul, monotone) */
  writeLinesTotal: number | null;
  /** lignes rejetées côté serveur (cumul, monotone) */
  writeLinesRejectedTotal: number | null;
}

/** Réponse GET /api/influxdb/resources. */
export interface InfluxResourcesResponse extends InfluxResourcesSnapshot {
  /** false si `/metrics` injoignable (endpoint absent, auth, réseau) — l'UI n'affiche alors rien de inventé */
  available: boolean;
  /** hit rate du cache Parquet = hits / (hits + misses) ∈ [0,1] — null si aucun accès connu */
  parquetCacheHitRate: number | null;
  /** unix ms de la mesure */
  fetchedAt: number;
}

/** Ligne Prometheus : `nom{labels} valeur` (labels optionnels). */
const METRIC_LINE_RE = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{([^}]*)\})?\s+([^\s]+)\s*$/;

/** Extrait la valeur d'un label `clé="valeur"` dans le bloc labels. */
function labelValue(labels: string, key: string): string | null {
  const m = labels.match(new RegExp(`${key}="([^"]*)"`));
  return m ? m[1] : null;
}

/**
 * Parse l'exposition Prometheus et extrait les métriques ressources connues.
 * Les métriques absentes restent `null` (jamais un faux 0) ; les lignes vides /
 * commentaires / valeurs non numériques sont ignorées. Tolérant aux versions
 * (une métrique renommée = simplement absente).
 */
export function parseInfluxResources(text: string): InfluxResourcesSnapshot {
  const out: InfluxResourcesSnapshot = {
    memPoolLimitBytes: null,
    memPoolReservedBytes: null,
    parquetCacheBytes: null,
    parquetCacheFiles: null,
    parquetCacheHits: null,
    parquetCacheMisses: null,
    writeBytesTotal: null,
    writeLinesTotal: null,
    writeLinesRejectedTotal: null,
  };
  let misses = 0;
  let hasMiss = false;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const m = METRIC_LINE_RE.exec(line);
    if (!m) continue;
    const [, name, labels = '', valueStr] = m;
    const value = Number(valueStr);
    if (!Number.isFinite(value)) continue;
    switch (name) {
      case 'datafusion_mem_pool_bytes': {
        const state = labelValue(labels, 'state');
        if (state === 'limit') out.memPoolLimitBytes = value;
        else if (state === 'reserved') out.memPoolReservedBytes = value;
        break;
      }
      case 'influxdb3_parquet_cache_size_bytes':
        out.parquetCacheBytes = value;
        break;
      case 'influxdb3_parquet_cache_size_number_of_files':
        out.parquetCacheFiles = value;
        break;
      case 'influxdb3_parquet_cache_access_total': {
        const status = labelValue(labels, 'status');
        if (status === 'cached') out.parquetCacheHits = value;
        else if (status === 'miss' || status === 'miss_while_fetching') {
          misses += value;
          hasMiss = true;
        }
        break;
      }
      case 'influxdb3_write_bytes_total':
        out.writeBytesTotal = value;
        break;
      case 'influxdb3_write_lines_total':
        out.writeLinesTotal = value;
        break;
      case 'influxdb3_write_lines_rejected_total':
        out.writeLinesRejectedTotal = value;
        break;
      default:
        break; // histogrammes grpc/http, latences de requêtes — hors périmètre B6
    }
  }
  if (hasMiss) out.parquetCacheMisses = misses;
  return out;
}

/**
 * Construit la réponse ressources : `/metrics` null (injoignable) → `available:
 * false` et tout à null (l'UI n'affiche rien d'inventé) ; sinon snapshot + hit
 * rate du cache Parquet.
 */
export function buildInfluxResources(metricsText: string | null, fetchedAt: number): InfluxResourcesResponse {
  if (metricsText === null) {
    return {
      memPoolLimitBytes: null,
      memPoolReservedBytes: null,
      parquetCacheBytes: null,
      parquetCacheFiles: null,
      parquetCacheHits: null,
      parquetCacheMisses: null,
      writeBytesTotal: null,
      writeLinesTotal: null,
      writeLinesRejectedTotal: null,
      available: false,
      parquetCacheHitRate: null,
      fetchedAt,
    };
  }
  const snap = parseInfluxResources(metricsText);
  const hits = snap.parquetCacheHits;
  const misses = snap.parquetCacheMisses;
  const total = (hits ?? 0) + (misses ?? 0);
  return {
    ...snap,
    available: true,
    parquetCacheHitRate: hits !== null && total > 0 ? hits / total : null,
    fetchedAt,
  };
}