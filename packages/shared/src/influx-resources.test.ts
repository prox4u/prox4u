import { describe, it, expect } from 'vitest';
import { parseInfluxResources, buildInfluxResources } from './influx-resources.js';

/** Exposition Prometheus réaliste (extrait du labo — InfluxDB 3.11, 2026-12-24). */
const LAB_METRICS = [
  '# HELP datafusion_mem_pool_bytes Number of bytes within the datafusion memory pool',
  '# TYPE datafusion_mem_pool_bytes gauge',
  'datafusion_mem_pool_bytes{state="limit"} 3052863488',
  'datafusion_mem_pool_bytes{state="reserved"} 0',
  'influxdb3_parquet_cache_access_total{status="cached"} 100264',
  'influxdb3_parquet_cache_access_total{status="miss"} 380392',
  'influxdb3_parquet_cache_access_total{status="miss_while_fetching"} 0',
  'influxdb3_parquet_cache_size_bytes 50515253',
  'influxdb3_parquet_cache_size_number_of_files 2981',
  'influxdb3_write_bytes_total 866126944',
  'influxdb3_write_lines_total 3874198',
  'influxdb3_write_lines_rejected_total 0',
  'grpc_requests_total{path="/api/v2/write",status="ok"} 38545',
  'grpc_request_duration_seconds_bucket{path="/api/v2/write",le="0.5"} 5641',
].join('\n');

describe('parseInfluxResources (INF-B/B6 — /metrics Prometheus)', () => {
  it('exposition labo → toutes les métriques connues extraites', () => {
    const snap = parseInfluxResources(LAB_METRICS);
    expect(snap.memPoolLimitBytes).toBe(3052863488);
    expect(snap.memPoolReservedBytes).toBe(0);
    expect(snap.parquetCacheBytes).toBe(50515253);
    expect(snap.parquetCacheFiles).toBe(2981);
    expect(snap.parquetCacheHits).toBe(100264);
    expect(snap.parquetCacheMisses).toBe(380392); // miss + miss_while_fetching (0)
    expect(snap.writeBytesTotal).toBe(866126944);
    expect(snap.writeLinesTotal).toBe(3874198);
    expect(snap.writeLinesRejectedTotal).toBe(0);
  });

  it('histogrammes grpc/http ignorés (hors périmètre B6)', () => {
    const snap = parseInfluxResources('grpc_requests_total{status="ok"} 42\n');
    expect(snap).toEqual({
      memPoolLimitBytes: null,
      memPoolReservedBytes: null,
      parquetCacheBytes: null,
      parquetCacheFiles: null,
      parquetCacheHits: null,
      parquetCacheMisses: null,
      writeBytesTotal: null,
      writeLinesTotal: null,
      writeLinesRejectedTotal: null,
    });
  });

  it('texte vide / commentaires seuls → tout null (jamais un faux 0)', () => {
    expect(parseInfluxResources('').writeLinesTotal).toBe(null);
    expect(parseInfluxResources('# HELP x\n# TYPE x counter\n').writeLinesTotal).toBe(null);
  });

  it('valeurs non numériques / lignes malformées ignorées sans casser le reste', () => {
    const snap = parseInfluxResources('influxdb3_write_lines_total abc\nligne-casse\ndatafusion_mem_pool_bytes{state="limit"} 12\n');
    expect(snap.writeLinesTotal).toBe(null);
    expect(snap.memPoolLimitBytes).toBe(12);
  });

  it('miss_while_fetching additionné aux misses', () => {
    const snap = parseInfluxResources(
      'influxdb3_parquet_cache_access_total{status="cached"} 5\n' +
        'influxdb3_parquet_cache_access_total{status="miss"} 3\n' +
        'influxdb3_parquet_cache_access_total{status="miss_while_fetching"} 2\n',
    );
    expect(snap.parquetCacheHits).toBe(5);
    expect(snap.parquetCacheMisses).toBe(5);
  });
});

describe('buildInfluxResources', () => {
  it('/metrics null → available:false, tout null (rien d’inventé)', () => {
    const r = buildInfluxResources(null, 1700_000_000_000);
    expect(r.available).toBe(false);
    expect(r.parquetCacheHitRate).toBe(null);
    expect(r.memPoolLimitBytes).toBe(null);
    expect(r.fetchedAt).toBe(1700000000000);
  });

  it('hit rate = hits / (hits + misses) — exposition labo ≈ 0.2086', () => {
    const r = buildInfluxResources(LAB_METRICS, 1);
    expect(r.available).toBe(true);
    expect(r.parquetCacheHitRate).toBeCloseTo(100264 / (100264 + 380392), 6);
  });

  it('aucun accès cache → hit rate null (pas de division par zéro)', () => {
    const r = buildInfluxResources('datafusion_mem_pool_bytes{state="limit"} 7\n', 2);
    expect(r.available).toBe(true);
    expect(r.memPoolLimitBytes).toBe(7);
    expect(r.parquetCacheHitRate).toBe(null);
  });
});