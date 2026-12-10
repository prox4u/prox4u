import { useEffect, useMemo, useState, type RefObject } from 'react';
import { Download } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { EChartsOption } from 'echarts';
import type {
  MetricsTimeframe,
  VmDiskioResponse,
  VmDiskioSeries,
  VmFsResponse,
  VmFsSeries,
  VmMetricsPoint,
  VmMetricsResponse,
  VmNetResponse,
  VmNetSeries,
} from '@prox4u/shared';
import { Card, CardContent, CardHeader, CardTitle } from '../../../components/ui/card';
import { Skeleton } from '../../../components/ui/skeleton';
import { useEChart } from '../../../hooks/use-echart';
import { useOvercommitConfig } from '../../../core/data/use-endpoint';
import { useTheme } from '../../../store/theme';
import { chartTheme } from '../../../lib/chart-theme';
import { pctOption, rateOption, timeLabel, downloadCsvFile } from '../../../lib/monitor-charts';
import { fetchVmDiskio, fetchVmMetrics, fetchVmFs, fetchVmNet } from '../../../core/api/apiClient';
import { formatBps, formatBytes } from '../../../lib/utils';
import { RangeSelector } from '../../../core/widgets/range-selector';

/** Auto-refresh pendant que l'onglet est ouvert (données pushées toutes les 5 s côté serveur). */
const REFRESH_MS = 60_000;

interface Props {
  endpointId: string;
  vmid: number;
  /** Nom de la VM — utilisé dans le nom du fichier CSV exporté. */
  vmName: string;
  /** RAM allouée (octets) — ligne pointillée d'allocation du graphe mémoire. */
  maxmemBytes: number | null;
  /** Espace disque alloué à la VM (octets, maxdisk) — info, les graphs d'occupation sont par partition. */
  maxdiskBytes: number | null;
}

/**
 * Onglet Monitor d'une VM (v2) : historiques CPU / RAM / Disques I/O / Occupation disque
 * (par partition) / Réseau depuis InfluxDB (vm_metrics + vm_fs), timeframes 1 h / 24 h /
 * 7 j / 30 j, auto-refresh 60 s et export CSV du timeframe affiché.
 *
 * Occupation disque : un graphe PAR FILESYSTEM (point de montage / partition) — QEMU via
 * l'agent invité (get-fsinfo, 5 min), LXC via /cluster/resources. Chaque graphe montre
 * l'espace utilisé + la taille du fs (ligne pointillée d'allocation).
 */
/** Jeu de données complet d'une échelle (4 sources). */
interface VmTfData {
  data: VmMetricsResponse | null;
  fsData: VmFsResponse | null;
  diskioData: VmDiskioResponse | null;
  netData: VmNetResponse | null;
  loading: boolean;
  hasData: boolean;
}
const EMPTY_TF: VmTfData = { data: null, fsData: null, diskioData: null, netData: null, loading: true, hasData: false };

/** Données du monitor (4 sources) PAR échelle — un fetch par échelle distincte de la vue. */
function useVmMonitorData(endpointId: string, vmid: number, tfsKey: string) {
  const [byTf, setByTf] = useState<Record<string, VmTfData>>({});
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const id = setInterval(() => setTick((x) => x + 1), REFRESH_MS);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const list = tfsKey.split(',').filter(Boolean) as MetricsTimeframe[];
    // vm-diskio et vm-net isolés (.catch → null) : leur échec ne doit pas casser le reste.
    Promise.all(
      list.map(async (tf) => {
        const [d, fs, dio, net] = await Promise.all([
          fetchVmMetrics(endpointId, vmid, tf).catch((err) => {
            console.warn('chargement métriques VM en échec', err);
            return null;
          }),
          fetchVmFs(endpointId, vmid, tf).catch(() => null),
          fetchVmDiskio(endpointId, vmid, tf).catch((err) => {
            console.warn('chargement vm-diskio en échec', err);
            return null;
          }),
          fetchVmNet(endpointId, vmid, tf).catch((err) => {
            console.warn('chargement vm-net en échec', err);
            return null;
          }),
        ]);
        return [tf, { data: d, fsData: fs, diskioData: dio, netData: net, loading: false, hasData: !!d && d.points.length > 0 }] as const;
      }),
    ).then((entries) => {
      if (!cancelled) setByTf((prev) => ({ ...prev, ...Object.fromEntries(entries) }));
    });
    return () => {
      cancelled = true;
    };
  }, [endpointId, vmid, tfsKey, tick]);

  return byTf;
}

export function VmMonitor({ endpointId, vmid, vmName, maxmemBytes, maxdiskBytes }: Props) {
  const { t } = useTranslation();
  const theme = useTheme((s) => s.theme);
  const config = useOvercommitConfig();
  // Échelle PAR graphique (id widget → timeframe) — indépendante d'un graphe à l'autre.
  const [tfMap, setTfMap] = useState<Record<string, MetricsTimeframe>>({});
  const tfOf = (id: string): MetricsTimeframe => tfMap[id] ?? 'day';
  const setTfOf = (id: string, r: MetricsTimeframe) => setTfMap((m) => ({ ...m, [id]: r }));
  const tfsKey = useMemo(() => [...new Set([...Object.values(tfMap), 'day'])].join(','), [tfMap]);
  const byTf = useVmMonitorData(endpointId, vmid, tfsKey);
  const get = (id: string): VmTfData => byTf[tfOf(id)] ?? EMPTY_TF;
  const cat = byTf.day ?? EMPTY_TF;
  const { data, fsData, diskioData, netData } = cat;

  const ct = chartTheme(theme);

  /** CPU : % du CPU alloué (0–100) + bandes de seuils overcommit.json. */
  const cpuTf = tfOf('cpu');
  const cpuD = get('cpu');
  const cpuOption = useMemo<EChartsOption | null>(() => {
    if (!cpuD.hasData || !cpuD.data) return null;
    return pctOption(
      ct,
      cpuTf,
      cpuD.data.points.map((p) => p.time),
      [{ name: t('vm.mon.cpu'), data: cpuD.data.points.map((p) => p.cpuPct), color: ct.cpu, areaAlpha: '55' }],
      { warnPct: config.usage.warnPct, critPct: config.usage.critPct },
    );
  }, [cpuD, cpuTf, ct, t, config]);

  /** RAM : utilisée (octets) + ligne pointillée d'allocation si connue. */
  const memTf = tfOf('mem');
  const memD = get('mem');
  const memOption = useMemo<EChartsOption | null>(() => {
    if (!memD.hasData || !memD.data) return null;
    return {
      animation: false,
      grid: { top: 24, right: 16, bottom: 20, left: 56 },
      tooltip: {
        trigger: 'axis',
        backgroundColor: ct.tooltipBg,
        borderColor: ct.tooltipBorder,
        textStyle: { color: ct.tooltipText, fontSize: 11 },
        axisPointer: { type: 'line', lineStyle: { color: ct.axisLine } },
        valueFormatter: (v) => (typeof v === 'number' ? formatBytes(v) : String(v)),
      },
      xAxis: {
        type: 'category',
        boundaryGap: false,
        data: memD.data.points.map((p) => p.time),
        axisLine: { lineStyle: { color: ct.axisLine } },
        axisTick: { show: false },
        axisLabel: { color: ct.axisLabel, fontSize: 10, formatter: (v: string) => timeLabel(Number(v), memTf) },
      },
      yAxis: {
        type: 'value',
        axisLabel: { color: ct.axisLabel, fontSize: 10, formatter: (v: number) => formatBytes(v) },
        splitLine: { lineStyle: { color: ct.splitLine } },
      },
      series: [
        {
          name: t('vm.mon.mem'),
          type: 'line',
          smooth: true,
          symbol: 'none',
          data: memD.data.points.map((p) => p.memBytes),
          lineStyle: { width: 2, color: ct.ram },
          itemStyle: { color: ct.ram },
          areaStyle: {
            color: {
              type: 'linear',
              x: 0, y: 0, x2: 0, y2: 1,
              colorStops: [
                { offset: 0, color: `${ct.ram}44` },
                { offset: 1, color: `${ct.ram}00` },
              ],
            },
          },
          // ligne d'allocation (pointillés indigo) — si la RAM allouée est connue
          markLine:
            maxmemBytes != null && maxmemBytes > 0
              ? {
                  silent: true,
                  symbol: 'none',
                  lineStyle: { type: 'dashed', color: '#6366f1', width: 1.5 },
                  label: {
                    formatter: `${t('vm.mon.alloc')} ${formatBytes(maxmemBytes)}`,
                    color: '#6366f1',
                    fontSize: 10,
                    position: 'insideEndTop',
                  },
                  data: [{ yAxis: maxmemBytes }],
                }
              : undefined,
        },
      ],
    };
  }, [memD, memTf, ct, t, maxmemBytes]);

  /** Disques I/O : lecture + écriture (octets/s). */
  const diskTf = tfOf('disk');
  const diskD = get('disk');
  const diskOption = useMemo<EChartsOption | null>(() => {
    if (!diskD.hasData || !diskD.data) return null;
    return rateOption(ct, diskTf, diskD.data.points.map((p) => p.time), [
      { name: t('vm.mon.disk.read'), data: diskD.data.points.map((p) => p.diskReadBps), color: ct.diskRead },
      { name: t('vm.mon.disk.write'), data: diskD.data.points.map((p) => p.diskWriteBps), color: ct.diskWrite },
    ]);
  }, [diskD, diskTf, ct, t]);

  /** Réseau : RX + TX (bits/s, unité PVE — même convention que le dashboard). */
  const netTf = tfOf('net');
  const netD = get('net');
  const netOption = useMemo<EChartsOption | null>(() => {
    if (!netD.hasData || !netD.data) return null;
    return rateOption(ct, netTf, netD.data.points.map((p) => p.time), [
      { name: t('network.rx'), data: netD.data.points.map((p) => p.netInBps), color: ct.netIn },
      { name: t('network.tx'), data: netD.data.points.map((p) => p.netOutBps), color: ct.netOut },
    ]);
  }, [netD, netTf, ct, t]);

  const cpuRef = useEChart(cpuOption);
  const memRef = useEChart(memOption);
  const diskRef = useEChart(diskOption);
  const netRef = useEChart(netOption);

  /** Colonnes CSV (général) : cpu/mem/io/réseau. L'occupation par partition est exportée par son propre graphe. */
  const ALL_COLS: { label: string; get: (p: VmMetricsPoint) => number | null }[] = [
    { label: 'cpu_pct', get: (p) => p.cpuPct },
    { label: 'mem_bytes', get: (p) => p.memBytes },
    { label: 'disk_read_bps', get: (p) => p.diskReadBps },
    { label: 'disk_write_bps', get: (p) => p.diskWriteBps },
    { label: 'net_in_bps', get: (p) => p.netInBps },
    { label: 'net_out_bps', get: (p) => p.netOutBps },
  ];

  /**
   * Export CSV du timeframe affiché (on exporte ce qu'on voit) — BOM UTF-8 + échappement.
   * `scope` = all (général) / cpu / mem / disk / net → nom de fichier + colonnes.
   */
  const downloadCsv = (scope: string, cols: typeof ALL_COLS, srcData: VmMetricsResponse | null, srcTf: MetricsTimeframe) => {
    if (!srcData || srcData.points.length === 0) return;
    const header = ['timestamp', ...cols.map((c) => c.label)];
    const rows = srcData.points.map((p) => [
      new Date(p.time * 1000).toISOString(),
      ...cols.map((c) => {
        const v = c.get(p);
        return v != null ? String(v) : '';
      }),
    ]);
    downloadCsvFile(`vm-metrics-${vmName}-${scope}-${srcTf}-${new Date().toISOString().slice(0, 10)}.csv`, header, rows);
  };

  /** Carte graphe (titre + source + export CSV du graphe + zone de rendu). */
  const chartCard = (title: string, ref: RefObject<HTMLDivElement>, showSource: boolean, onExport: (() => void) | undefined, id: string) => {
    const d = get(id);
    return (
    <Card>
      <CardHeader draggable={false} className="flex-row items-center justify-between gap-2">
        <CardTitle>{title}</CardTitle>
        <div className="flex items-center gap-1.5">
          {showSource && d.data && d.hasData && (
            <span className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${d.data.source === 'influx' ? 'bg-primary/15 text-primary' : 'bg-secondary text-muted-foreground'}`}>
              {t(`metrics.source.${d.data.source}`)}
            </span>
          )}
          {onExport && (
            <button
              onClick={onExport}
              disabled={!d.hasData}
              title={t('vm.mon.export')}
              className="rounded-md border p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
            >
              <Download className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </CardHeader>
      <CardContent className="relative flex flex-col">
        <RangeSelector value={tfOf(id)} onChange={(r) => setTfOf(id, r)} />
        {d.loading && !d.hasData ? (
          <Skeleton className="min-h-[260px] w-full flex-1" />
        ) : (
          <div ref={ref} className={`min-h-[260px] w-full flex-1 ${d.loading ? 'opacity-50' : ''}`} />
        )}
      </CardContent>
    </Card>
    );
  };

  return (
    <div className="flex flex-col gap-3">
      {/* Pas de série : InfluxDB indisponible, ou VM arrêtée / trop récente. */}
      {data && data.source === 'insufficientData' ? (
        <div className="rounded-lg border px-3 py-6 text-center text-xs text-muted-foreground">
          {t('vm.mon.insufficient')}
        </div>
      ) : (
        /* Un graphe par ligne (pleine largeur) + export CSV par graphe.
           Occupation disque : UN GRAPHE PAR FILESYSTEM (partition) — un composant par série. */
        <div className="flex flex-col gap-3">
          {chartCard(t('vm.mon.cpu'), cpuRef, true, () => downloadCsv('cpu', ALL_COLS.slice(0, 1), cpuD.data, cpuTf), 'cpu')}
          {chartCard(t('vm.mon.mem'), memRef, false, () => downloadCsv('mem', ALL_COLS.slice(1, 2), memD.data, memTf), 'mem')}
          {chartCard(t('metrics.disk'), diskRef, false, () => downloadCsv('disk', ALL_COLS.slice(2, 4), diskD.data, diskTf), 'disk')}
          {/* I/O PAR DISQUE de la VM (agent hôte + mapping device-mapper). */}
          <PerDeviceDiskSection data={diskioData} tfOf={tfOf} setTfOf={setTfOf} loading={cat.loading} vmName={vmName} />
          {/* Occupation disque par partition (agent invité QEMU / rootfs LXC). */}
          <FsOccupancySection fsData={fsData} vmName={vmName} tfOf={tfOf} setTfOf={setTfOf} loading={cat.loading} maxdiskBytes={maxdiskBytes} />
          {chartCard(t('vm.mon.net'), netRef, false, () => downloadCsv('net', ALL_COLS.slice(4), netD.data, netTf), 'net')}
          {/* Réseau PAR INTERFACE de la VM (agent hôte, joint MAC → tap). */}
          <PerIfaceNetSection data={netData} tfOf={tfOf} setTfOf={setTfOf} loading={cat.loading} vmName={vmName} />
        </div>
      )}
    </div>
  );
}

/**
 * Section « Occupation disque » : un graphe PAR FILESYSTEM (point de montage / partition).
 * Chaque graphe = espace utilisé (courbe) + taille du fs (ligne pointillée d'allocation).
 */
function FsOccupancySection({
  fsData,
  vmName,
  tfOf,
  setTfOf,
  loading,
  maxdiskBytes,
}: {
  fsData: VmFsResponse | null;
  vmName: string;
  tfOf: (id: string) => MetricsTimeframe;
  setTfOf: (id: string, r: MetricsTimeframe) => void;
  loading: boolean;
  maxdiskBytes: number | null;
}) {
  const { t } = useTranslation();
  if (!fsData || fsData.series.length === 0) {
    return (
      <Card>
        <CardHeader draggable={false}>
          <CardTitle>{t('vm.mon.diskUsage')}</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="rounded-lg border px-3 py-6 text-center text-xs text-muted-foreground">
            {t('vm.mon.fsNone')}
          </div>
        </CardContent>
      </Card>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      {fsData.series.map((s) => (
        <FsUsageChart key={s.mountpoint} series={s} vmName={vmName} id={`fs-${s.mountpoint}`} tfOf={tfOf} setTfOf={setTfOf} loading={loading} hasData={s.points.length > 0} />
      ))}
      {maxdiskBytes != null && maxdiskBytes > 0 && (
        <p className="px-1 text-[11px] text-muted-foreground">
          {t('vm.mon.fsTotal')} {formatBytes(maxdiskBytes)}
        </p>
      )}
    </div>
  );
}

/** Graphe d'occupation d'UN filesystem (partition) : utilisé + taille (allocation). */
function FsUsageChart({ series, vmName, id, tfOf, setTfOf, loading, hasData }: { series: VmFsSeries; vmName: string; id: string; tfOf: (id: string) => MetricsTimeframe; setTfOf: (id: string, r: MetricsTimeframe) => void; loading: boolean; hasData: boolean }) {
  const tf = tfOf(id);
  const { t } = useTranslation();
  const theme = useTheme((s) => s.theme);
  const ct = chartTheme(theme);

  const option = useMemo<EChartsOption | null>(() => {
    if (series.points.length === 0) return null;
    const times = series.points.map((p) => p.time);
    // taille du filesystem (constante) — 2ᵉ série plate pour apparaître dans la légende
    const total = series.points[series.points.length - 1]?.totalBytes ?? null;
    const totalData = series.points.map((p) => p.totalBytes ?? total ?? null);
    return {
      animation: false,
      grid: { top: 32, right: 16, bottom: 20, left: 56 },
      tooltip: {
        trigger: 'axis',
        backgroundColor: ct.tooltipBg,
        borderColor: ct.tooltipBorder,
        textStyle: { color: ct.tooltipText, fontSize: 11 },
        axisPointer: { type: 'line', lineStyle: { color: ct.axisLine } },
        valueFormatter: (v) => (typeof v === 'number' ? formatBytes(v) : String(v)),
      },
      legend: {
        top: 0,
        right: 0,
        itemWidth: 12,
        itemHeight: 3,
        textStyle: { color: ct.legend, fontSize: 11 },
        data: [t('vm.mon.fsUsed'), t('vm.mon.alloc')],
      },
      xAxis: {
        type: 'category',
        boundaryGap: false,
        data: times,
        axisLine: { lineStyle: { color: ct.axisLine } },
        axisTick: { show: false },
        axisLabel: { color: ct.axisLabel, fontSize: 10, formatter: (v: string) => timeLabel(Number(v), tf) },
      },
      yAxis: {
        type: 'value',
        axisLabel: { color: ct.axisLabel, fontSize: 10, formatter: (v: number) => formatBytes(v) },
        splitLine: { lineStyle: { color: ct.splitLine } },
      },
      series: [
        {
          name: t('vm.mon.fsUsed'),
          type: 'line',
          smooth: true,
          symbol: 'none',
          data: series.points.map((p) => p.usedBytes),
          lineStyle: { width: 2, color: ct.disk },
          itemStyle: { color: ct.disk },
          areaStyle: {
            color: {
              type: 'linear',
              x: 0, y: 0, x2: 0, y2: 1,
              colorStops: [
                { offset: 0, color: `${ct.disk}44` },
                { offset: 1, color: `${ct.disk}00` },
              ],
            },
          },
        },
        {
          name: t('vm.mon.alloc'),
          type: 'line',
          smooth: false,
          symbol: 'none',
          data: totalData,
          lineStyle: { type: 'dashed', width: 1.5, color: '#6366f1' },
          itemStyle: { color: '#6366f1' },
        },
      ],
    };
  }, [series, tf, ct, t]);

  const ref = useEChart(option);

  const exportCsv = () => {
    if (series.points.length === 0) return;
    const header = ['timestamp', 'used_bytes', 'total_bytes'];
    const rows = series.points.map((p) => [
      new Date(p.time * 1000).toISOString(),
      p.usedBytes != null ? String(p.usedBytes) : '',
      p.totalBytes != null ? String(p.totalBytes) : '',
    ]);
    const mp = (series.mountpoint || 'root').replace(/[^a-zA-Z0-9_-]/g, '_');
    downloadCsvFile(`vm-fs-${vmName}-${mp}-${tf}-${new Date().toISOString().slice(0, 10)}.csv`, header, rows);
  };

  const title = `${t('vm.mon.diskUsage')} — ${series.mountpoint}`;

  return (
    <Card>
      <CardHeader draggable={false} className="flex-row items-center justify-between gap-2">
        <CardTitle>{title}</CardTitle>
        <button
          onClick={exportCsv}
          disabled={series.points.length === 0}
          title={t('vm.mon.export')}
          className="rounded-md border p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
        >
          <Download className="h-3.5 w-3.5" />
        </button>
      </CardHeader>
      <CardContent className="relative flex flex-col">
        <RangeSelector value={tf} onChange={(r) => setTfOf(id, r)} />
        {loading && !hasData ? (
          <Skeleton className="min-h-[260px] w-full flex-1" />
        ) : (
          <div ref={ref} className={`min-h-[260px] w-full flex-1 ${loading ? 'opacity-50' : ''}`} />
        )}
      </CardContent>
    </Card>
  );
}

/**
 * Section « Disques I/O — par device (hôte) » : I/O réelle par disque de la VM,
 * depuis le nœud hôte (Telegraf diskio + mapping dm-N → LV PVE via dm_names).
 * États dégradés encodés, pas de pic faux :
 *  - `noMapping` : agent pas encore (re)déployé (table dm_names absente) ;
 *  - `insufficientData` : mapping présent mais aucun LV dm pour cette VM
 *    (stockage non LVM-thin — ZFS/dir — ou VM sans volume).
 */
function PerDeviceDiskSection({
  data,
  tfOf,
  setTfOf,
  loading,
  vmName,
}: {
  data: VmDiskioResponse | null;
  tfOf: (id: string) => MetricsTimeframe;
  setTfOf: (id: string, r: MetricsTimeframe) => void;
  loading: boolean;
  vmName: string;
}) {
  const { t } = useTranslation();

  if (!data) {
    return (
      <Card>
        <CardHeader draggable={false}>
          <CardTitle>{t('vm.mon.perDevice')}</CardTitle>
        </CardHeader>
        <CardContent>
          {loading && <Skeleton className="min-h-[260px] w-full" />}
        </CardContent>
      </Card>
    );
  }

  if (data.series.length === 0) {
    const msg = data.source === 'noMapping' ? t('vm.mon.perDevice.noMapping') : t('vm.mon.perDevice.none');
    return (
      <Card>
        <CardHeader draggable={false}>
          <CardTitle title={t('vm.mon.perDevice.hint')}>{t('vm.mon.perDevice')}</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="rounded-lg border px-3 py-6 text-center text-xs text-muted-foreground">{msg}</div>
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <p className="px-1 text-[11px] text-muted-foreground">{t('vm.mon.perDevice.hint')}</p>
      {data.series.map((s) => (
        <PerDeviceChart key={`${s.node}-${s.device}`} series={s} id={`diskio-${s.node}-${s.device}`} tfOf={tfOf} setTfOf={setTfOf} loading={loading} vmName={vmName} />
      ))}
    </div>
  );
}

/** Graphe d'UN disque de la VM : débits (lecture/écriture) + saturation (busy % + IOPS) + export CSV. */
function PerDeviceChart({
  series,
  id,
  tfOf,
  setTfOf,
  loading,
  vmName,
}: {
  series: VmDiskioSeries;
  id: string;
  tfOf: (id: string) => MetricsTimeframe;
  setTfOf: (id: string, r: MetricsTimeframe) => void;
  loading: boolean;
  vmName: string;
}) {
  const tf = tfOf(id);
  const { t } = useTranslation();
  const theme = useTheme((s) => s.theme);
  const ct = chartTheme(theme);

  const times = useMemo(() => series.points.map((p) => p.t), [series]);

  /** Débits : lecture (trait plein) + écriture (pointillé), octets/s. */
  const rwOption = useMemo<EChartsOption | null>(() => {
    if (times.length === 0) return null;
    return {
      animation: false,
      grid: { top: 32, right: 16, bottom: 20, left: 56 },
      tooltip: {
        trigger: 'axis',
        backgroundColor: ct.tooltipBg,
        borderColor: ct.tooltipBorder,
        textStyle: { color: ct.tooltipText, fontSize: 11 },
        axisPointer: { type: 'line', lineStyle: { color: ct.axisLine } },
        valueFormatter: (v) => (typeof v === 'number' ? formatBps(v) : String(v)),
      },
      legend: {
        top: 0,
        right: 0,
        itemWidth: 12,
        itemHeight: 3,
        textStyle: { color: ct.legend, fontSize: 11 },
        data: [t('vm.mon.disk.read'), t('vm.mon.disk.write')],
      },
      xAxis: {
        type: 'category',
        boundaryGap: false,
        data: times,
        axisLine: { lineStyle: { color: ct.axisLine } },
        axisTick: { show: false },
        axisLabel: { color: ct.axisLabel, fontSize: 10, formatter: (v: string) => timeLabel(Number(v), tf) },
      },
      yAxis: {
        type: 'value',
        axisLabel: { color: ct.axisLabel, fontSize: 10, formatter: (v: number) => formatBps(v) },
        splitLine: { lineStyle: { color: ct.splitLine } },
      },
      series: [
        {
          name: t('vm.mon.disk.read'),
          type: 'line',
          smooth: true,
          symbol: 'none',
          data: series.points.map((p) => p.readBps),
          lineStyle: { width: 2, color: ct.diskRead },
          itemStyle: { color: ct.diskRead },
          areaStyle: {
            color: {
              type: 'linear',
              x: 0, y: 0, x2: 0, y2: 1,
              colorStops: [
                { offset: 0, color: `${ct.diskRead}44` },
                { offset: 1, color: `${ct.diskRead}00` },
              ],
            },
          },
        },
        {
          name: t('vm.mon.disk.write'),
          type: 'line',
          smooth: true,
          symbol: 'none',
          data: series.points.map((p) => p.writeBps),
          lineStyle: { width: 2, type: 'dashed', color: ct.diskWrite },
          itemStyle: { color: ct.diskWrite },
        },
      ],
    };
  }, [series, times, tf, ct, t]);

  /** Saturation : busy % (Δ io_time, 0–100, convention iostat) + IOPS (2ᵉ axe). */
  const busyOption = useMemo<EChartsOption | null>(() => {
    if (times.length === 0) return null;
    return {
      animation: false,
      grid: { top: 32, right: 40, bottom: 20, left: 36 },
      tooltip: {
        trigger: 'axis',
        backgroundColor: ct.tooltipBg,
        borderColor: ct.tooltipBorder,
        textStyle: { color: ct.tooltipText, fontSize: 11 },
        axisPointer: { type: 'line', lineStyle: { color: ct.axisLine } },
        formatter: (params: unknown) => {
          const arr = params as Array<{ axisValue: string | number; seriesName: string; value: number | null; marker: string }>;
          if (!Array.isArray(arr) || arr.length === 0) return '';
          const head = timeLabel(Number(arr[0].axisValue), tf);
          const lines = arr.map((p) => {
            const v = typeof p.value === 'number' ? p.value.toFixed(1) : '—';
            const unit = p.seriesName === t('vm.mon.busy') ? ' %' : '';
            return `${p.marker} ${p.seriesName} : ${v}${unit}`;
          });
          return `${head}<br/>${lines.join('<br/>')}`;
        },
      },
      legend: {
        top: 0,
        right: 0,
        itemWidth: 12,
        itemHeight: 3,
        textStyle: { color: ct.legend, fontSize: 11 },
        data: [t('vm.mon.busy'), t('vm.mon.iops')],
      },
      xAxis: {
        type: 'category',
        boundaryGap: false,
        data: times,
        axisLine: { lineStyle: { color: ct.axisLine } },
        axisTick: { show: false },
        axisLabel: { color: ct.axisLabel, fontSize: 10, formatter: (v: string) => timeLabel(Number(v), tf) },
      },
      yAxis: [
        {
          type: 'value',
          min: 0,
          max: 100,
          axisLabel: { color: ct.axisLabel, fontSize: 10, formatter: '{value} %' },
          splitLine: { lineStyle: { color: ct.splitLine } },
        },
        {
          type: 'value',
          position: 'right',
          axisLabel: { color: ct.axisLabel, fontSize: 10 },
          splitLine: { show: false },
        },
      ],
      series: [
        {
          name: t('vm.mon.busy'),
          type: 'line',
          yAxisIndex: 0,
          smooth: true,
          symbol: 'none',
          data: series.points.map((p) => p.busyPct),
          lineStyle: { width: 2, color: ct.disk },
          itemStyle: { color: ct.disk },
          areaStyle: {
            color: {
              type: 'linear',
              x: 0, y: 0, x2: 0, y2: 1,
              colorStops: [
                { offset: 0, color: `${ct.disk}44` },
                { offset: 1, color: `${ct.disk}00` },
              ],
            },
          },
        },
        {
          name: t('vm.mon.iops'),
          type: 'line',
          yAxisIndex: 1,
          smooth: true,
          symbol: 'none',
          data: series.points.map((p) => p.iops),
          lineStyle: { width: 1.5, type: 'dashed', color: ct.cpu },
          itemStyle: { color: ct.cpu },
        },
      ],
    };
  }, [series, times, tf, ct, t]);

  const rwRef = useEChart(rwOption);
  const busyRef = useEChart(busyOption);

  const exportCsv = () => {
    if (series.points.length === 0) return;
    const header = ['timestamp', 'read_bps', 'write_bps', 'iops', 'busy_pct', 'await_ms'];
    const rows = series.points.map((p) => [
      new Date(p.t * 1000).toISOString(),
      p.readBps != null ? String(p.readBps) : '',
      p.writeBps != null ? String(p.writeBps) : '',
      p.iops != null ? String(p.iops) : '',
      p.busyPct != null ? String(p.busyPct) : '',
      p.awaitMs != null ? String(p.awaitMs) : '',
    ]);
    const dev = series.label.replace(/[^a-zA-Z0-9_-]/g, '_');
    downloadCsvFile(`vm-diskio-${vmName}-${dev}-${tf}-${new Date().toISOString().slice(0, 10)}.csv`, header, rows);
  };

  const title = `${t('vm.mon.perDevice')} — ${series.label}`;

  return (
    <Card>
      <CardHeader draggable={false} className="flex-row items-center justify-between gap-2">
        <CardTitle>{title}</CardTitle>
        <button
          onClick={exportCsv}
          disabled={series.points.length === 0}
          title={t('vm.mon.export')}
          className="rounded-md border p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
        >
          <Download className="h-3.5 w-3.5" />
        </button>
      </CardHeader>
      <CardContent className="relative flex flex-col gap-2">
        <RangeSelector value={tf} onChange={(r) => setTfOf(id, r)} />
        {loading && times.length === 0 ? (
          <Skeleton className="min-h-[160px] w-full" />
        ) : times.length === 0 ? (
          <div className="rounded-lg border px-3 py-4 text-center text-xs text-muted-foreground">
            {t('vm.mon.perDevice.noData')}
          </div>
        ) : (
          <>
            <div ref={rwRef} className={`h-[170px] w-full ${loading ? 'opacity-50' : ''}`} />
            <div ref={busyRef} className={`h-[170px] w-full ${loading ? 'opacity-50' : ''}`} />
          </>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * Section « Réseau — par interface » : UN GRAPHIQUE PAR CARTE de la VM
 * (net0, net1…), trafic réel mesuré côté hôte sur le device tap (agent
 * Telegraf `net`), joint à la config PVE par MAC. Le graphe « Réseau »
 * ci-dessus reste l'agrégat Proxmox. États dégradés encodés :
 *  - `noMapping` : agent pas encore (re)déployé (tables net / net_if_mac) ;
 *  - `insufficientData` : VM absente du snapshot ou config réseau non lue ;
 *  - carte sans tap (VM arrêtée, SDN/OVS) : graphe vide + libellé explicite.
 */
function PerIfaceNetSection({
  data,
  tfOf,
  setTfOf,
  loading,
  vmName,
}: {
  data: VmNetResponse | null;
  tfOf: (id: string) => MetricsTimeframe;
  setTfOf: (id: string, r: MetricsTimeframe) => void;
  loading: boolean;
  vmName: string;
}) {
  const { t } = useTranslation();

  if (!data) {
    return (
      <Card>
        <CardHeader draggable={false}>
          <CardTitle>{t('vm.mon.netPerIface')}</CardTitle>
        </CardHeader>
        <CardContent>
          {loading && <Skeleton className="min-h-[260px] w-full" />}
        </CardContent>
      </Card>
    );
  }

  if (data.series.length === 0) {
    const msg = data.source === 'noMapping' ? t('vm.mon.netPerIface.noMapping') : t('vm.mon.netPerIface.none');
    return (
      <Card>
        <CardHeader draggable={false}>
          <CardTitle title={t('vm.mon.netPerIface.hint')}>{t('vm.mon.netPerIface')}</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="rounded-lg border px-3 py-6 text-center text-xs text-muted-foreground">{msg}</div>
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <p className="px-1 text-[11px] text-muted-foreground">{t('vm.mon.netPerIface.hint')}</p>
      {data.series.map((s) => (
        <PerIfaceChart key={s.iface} series={s} id={`net-${s.iface}`} tfOf={tfOf} setTfOf={setTfOf} loading={loading} vmName={vmName} />
      ))}
    </div>
  );
}

/** Graphe de débit d'UNE carte de la VM : RX (plein) + TX (pointillé), octets/s. */
function PerIfaceChart({
  series,
  id,
  tfOf,
  setTfOf,
  loading,
  vmName,
}: {
  series: VmNetSeries;
  id: string;
  tfOf: (id: string) => MetricsTimeframe;
  setTfOf: (id: string, r: MetricsTimeframe) => void;
  loading: boolean;
  vmName: string;
}) {
  const tf = tfOf(id);
  const { t } = useTranslation();
  const theme = useTheme((s) => s.theme);
  const ct = chartTheme(theme);

  const times = useMemo(() => series.points.map((p) => p.t), [series]);

  const option = useMemo(() => {
    if (times.length === 0) return null;
    return rateOption(ct, tf, times, [
      { name: t('network.rx'), data: series.points.map((p) => p.inBps), color: ct.netIn },
      { name: t('network.tx'), data: series.points.map((p) => p.outBps), color: ct.netOut },
    ]);
  }, [series, times, tf, ct, t]);

  const ref = useEChart(option);

  const exportCsv = () => {
    if (series.points.length === 0) return;
    const header = ['timestamp', 'in_bps', 'out_bps'];
    const rows = series.points.map((p) => [
      new Date(p.t * 1000).toISOString(),
      p.inBps != null ? String(p.inBps) : '',
      p.outBps != null ? String(p.outBps) : '',
    ]);
    const dev = series.iface.replace(/[^a-zA-Z0-9_-]/g, '_');
    downloadCsvFile(`vm-net-${vmName}-${dev}-${tf}-${new Date().toISOString().slice(0, 10)}.csv`, header, rows);
  };

  /** Note d'état dégradé : tap non trouvé (MAC) ou aucune mesure sur la fenêtre. */
  const note = !series.hostIface
    ? series.mac
      ? t('vm.mon.netPerIface.noMac', { mac: series.mac })
      : t('vm.mon.netPerIface.noData')
    : series.points.length === 0
      ? t('vm.mon.netPerIface.noData')
      : null;

  return (
    <Card>
      <CardHeader draggable={false} className="flex-row items-center justify-between gap-2">
        <CardTitle title={series.hostIface ? `tap hôte : ${series.hostIface}` : undefined}>
          {t('vm.mon.netPerIface')} — {series.label}
        </CardTitle>
        <button
          onClick={exportCsv}
          disabled={series.points.length === 0}
          title={t('vm.mon.export')}
          className="rounded-md border p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
        >
          <Download className="h-3.5 w-3.5" />
        </button>
      </CardHeader>
      <CardContent className="relative flex flex-col gap-2">
        <RangeSelector value={tf} onChange={(r) => setTfOf(id, r)} />
        {loading && times.length === 0 ? (
          <Skeleton className="min-h-[160px] w-full" />
        ) : note ? (
          <div className="rounded-lg border px-3 py-4 text-center text-xs text-muted-foreground">{note}</div>
        ) : (
          <div ref={ref} className={`h-[170px] w-full ${loading ? 'opacity-50' : ''}`} />
        )}
      </CardContent>
    </Card>
  );
}
