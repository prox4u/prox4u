import { useEffect, useMemo, useState, type RefObject } from 'react';
import { Download } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { EChartsOption } from 'echarts';
import type { MetricsPoint, MetricsResponse, MetricsTimeframe, NodeSystemRow } from '@prox4u/shared';
import { Card, CardContent, CardHeader, CardTitle } from '../../../components/ui/card';
import { Skeleton } from '../../../components/ui/skeleton';
import { useEChart } from '../../../hooks/use-echart';
import { useOvercommitConfig } from '../../../core/data/use-endpoint';
import { useTheme } from '../../../store/theme';
import { chartTheme } from '../../../lib/chart-theme';
import { pctOption, rateOption, downloadCsvFile } from '../../../lib/monitor-charts';
import { fetchMetrics, fetchNodeSystem } from '../../../core/api/apiClient';
import { NodeSystemCard } from './node-system-card';
import { CpuCoresCard } from './cpu-cores-card';
import { NodeDiskioCard } from './node-diskio-card';
import { NodeNetCard } from './node-net-card';
import { RangeSelector } from '../../../core/widgets/range-selector';

/** Auto-refresh pendant que l'onglet est ouvert (données pushées toutes les 5 s côté serveur). */
const REFRESH_MS = 60_000;

interface Props {
  endpointId: string;
  /** Nom du nœud PVE — filtre `node` de /api/metrics + nom du fichier CSV exporté. */
  node: string;
}

/**
 * Onglet Monitor d'un nœud Proxmox (v2) : historiques CPU / RAM / Disque rootfs / Réseau
 * depuis InfluxDB (node_metrics via /api/metrics?node=) + sections agent hôte (Telegraf,
 * même source que la carte « Système » de la Vue d'ensemble) : Système (load/iowait/swap/
 * uptime du nœud), CPU par cœur (point courant), I/O disques par device physique. Même
 * expérience que le Monitor VM : un graphe par ligne, timeframes 1 h / 24 h / 7 j / 30 j
 * (pilotent aussi la section I/O disques), auto-refresh 60 s, export CSV.
 */
export function NodeMonitor({ endpointId, node }: Props) {
  const { t } = useTranslation();
  const theme = useTheme((s) => s.theme);
  const config = useOvercommitConfig();
  // Échelle PAR graphique (id → timeframe) — indépendante d'un graphe à l'autre.
  const [tfMap, setTfMap] = useState<Record<string, MetricsTimeframe>>({});
  const tfOf = (id: string): MetricsTimeframe => tfMap[id] ?? 'day';
  const setTfOf = (id: string, r: MetricsTimeframe) => setTfMap((m) => ({ ...m, [id]: r }));
  // Les 4 graphes PVE fetchent PAR échelle (une requête par échelle DISTINCTE ;
  // les sections I/O disques et réseau ont leur propre échelle et fetchent
  // chacune de leur côté).
  const pveKey = useMemo(
    () => [...new Set(['cpu', 'ram', 'rootfs', 'net'].map((id) => tfMap[id] ?? 'day'))].join(','),
    [tfMap],
  );
  const [byTf, setByTf] = useState<Record<string, MetricsResponse | null>>({});
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  const [sysRows, setSysRows] = useState<NodeSystemRow[]>([]);
  const [sysLoading, setSysLoading] = useState(true);

  useEffect(() => {
    const id = setInterval(() => setTick((x) => x + 1), REFRESH_MS);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    const list = pveKey.split(',').filter(Boolean) as MetricsTimeframe[];
    Promise.all(
      list.map(async (tf) => {
        try {
          return [tf, await fetchMetrics(tf, endpointId, node)] as const;
        } catch (err) {
          console.warn('chargement métriques nœud en échec', err);
          return [tf, null] as const;
        }
      }),
    ).then((entries) => {
      if (!cancelled) setByTf((prev) => ({ ...prev, ...Object.fromEntries(entries) }));
    })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [endpointId, node, pveKey, tick]);

  const get = (id: string): MetricsResponse | null => byTf[tfOf(id)] ?? null;
  // Source « day » : bannière « données insuffisantes ».
  const cat = byTf.day ?? null;
  const hasData = !!cat && cat.points.length > 0;

  /** Système hôte (Telegraf 10 s) — source indépendante de node_metrics : dernier point
   *  du nœud affiché, partagé par les sections « Système » et « CPU par cœur ». */
  useEffect(() => {
    let cancelled = false;
    const load = () => {
      fetchNodeSystem()
        .then((r) => {
          if (!cancelled) setSysRows(r.nodes);
        })
        .catch((err) => console.warn('chargement node-system (monitor nœud) en échec', err))
        .finally(() => {
          if (!cancelled) setSysLoading(false);
        });
    };
    load();
    const id = setInterval(load, REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, []);
  const sysRow = sysRows.find((r) => r.node === node);

  const ct = chartTheme(theme);
  /** Graphe PVE affiché tant que la 1ʳᵉ série n'est pas revenue (skeleton pendant le
   *  chargement) ; les sections agent hôte sont indépendantes et restent montées. */
  const showCharts = hasData || loading;
  const bands = { warnPct: config.usage.warnPct, critPct: config.usage.critPct };

  // Options PAR graphe : chaque option lit SES données (son échelle tfMap[id]).
  const cpuTf = tfOf('cpu');
  const cpuD = get('cpu');
  const cpuOption = useMemo<EChartsOption | null>(() => {
    if (!cpuD || cpuD.points.length === 0) return null;
    return pctOption(ct, cpuTf, cpuD.points.map((p) => p.time), [
      { name: t('metrics.cpu'), data: cpuD.points.map((p) => p.cpuPct), color: ct.cpu },
    ], bands);
  }, [cpuD, cpuTf, ct, t, config]);

  /** RAM : % de la mémoire du nœud (0–100) + bandes de seuils. */
  const ramTf = tfOf('ram');
  const ramD = get('ram');
  const ramOption = useMemo<EChartsOption | null>(() => {
    if (!ramD || ramD.points.length === 0) return null;
    return pctOption(ct, ramTf, ramD.points.map((p) => p.time), [
      { name: t('metrics.ram'), data: ramD.points.map((p) => p.ramPct), color: ct.ram },
    ], bands);
  }, [ramD, ramTf, ct, t, config]);

  /** Disque système (rootfs) : % d'occupation. */
  const rootfsTf = tfOf('rootfs');
  const rootfsD = get('rootfs');
  const diskOption = useMemo<EChartsOption | null>(() => {
    if (!rootfsD || rootfsD.points.length === 0) return null;
    return pctOption(ct, rootfsTf, rootfsD.points.map((p) => p.time), [
      { name: t('node.kpi.rootfs'), data: rootfsD.points.map((p) => p.storagePct), color: ct.disk },
    ]);
  }, [rootfsD, rootfsTf, ct, t]);

  /** Réseau : RX + TX (bits/s, unité PVE — même convention que le dashboard). */
  const netTf = tfOf('net');
  const netD = get('net');
  const netOption = useMemo<EChartsOption | null>(() => {
    if (!netD || netD.points.length === 0) return null;
    return rateOption(ct, netTf, netD.points.map((p) => p.time), [
      { name: t('network.rx'), data: netD.points.map((p) => p.netInBps), color: ct.netIn },
      { name: t('network.tx'), data: netD.points.map((p) => p.netOutBps), color: ct.netOut },
    ]);
  }, [netD, netTf, ct, t]);

  const cpuRef = useEChart(cpuOption);
  const ramRef = useEChart(ramOption);
  const diskRef = useEChart(diskOption);
  const netRef = useEChart(netOption);

  /** Colonnes CSV par point — l'export général couvre les 5 champs, chaque graphe les siens. */
  const ALL_COLS: { label: string; get: (p: MetricsPoint) => number | null }[] = [
    { label: 'cpu_pct', get: (p) => p.cpuPct },
    { label: 'ram_pct', get: (p) => p.ramPct },
    { label: 'disk_rootfs_pct', get: (p) => p.storagePct },
    { label: 'net_in_bps', get: (p) => p.netInBps },
    { label: 'net_out_bps', get: (p) => p.netOutBps },
  ];

  /**
   * Export CSV du timeframe affiché (on exporte ce qu'on voit) — BOM UTF-8 + échappement.
   * `scope` = all (général) / cpu / ram / disk / net → nom de fichier + colonnes.
   */
  const downloadCsv = (scope: string, cols: typeof ALL_COLS, srcData: MetricsResponse | null, srcTf: MetricsTimeframe) => {
    if (!srcData || srcData.points.length === 0) return;
    const header = ['timestamp', ...cols.map((c) => c.label)];
    const rows = srcData.points.map((p) => [
      new Date(p.time * 1000).toISOString(),
      ...cols.map((c) => {
        const v = c.get(p);
        return v != null ? String(v) : '';
      }),
    ]);
    downloadCsvFile(`node-metrics-${node}-${scope}-${srcTf}-${new Date().toISOString().slice(0, 10)}.csv`, header, rows);
  };

  /** Carte graphe (titre + source + export CSV du graphe + zone de rendu). */
  const chartCard = (title: string, ref: RefObject<HTMLDivElement>, showSource: boolean, onExport: (() => void) | undefined, id: string) => {
    const d = get(id);
    return (
    <Card>
      <CardHeader draggable={false} className="flex-row items-center justify-between gap-2">
        <CardTitle>{title}</CardTitle>
        <div className="flex items-center gap-1.5">
          {showSource && d && d.points.length > 0 && (
            <span className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${d.source === 'influx' ? 'bg-primary/15 text-primary' : 'bg-secondary text-muted-foreground'}`}>
              {t(`metrics.source.${d.source}`)}
            </span>
          )}
          {onExport && (
            <button
              onClick={onExport}
              disabled={!d || d.points.length === 0}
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
        {loading && !d ? (
          <Skeleton className="min-h-[260px] w-full flex-1" />
        ) : (
          <div ref={ref} className={`min-h-[260px] w-full flex-1 ${loading ? 'opacity-50' : ''}`} />
        )}
      </CardContent>
    </Card>
    );
  };

  return (
    <div className="flex flex-col gap-3">
      {/* Système — agent hôte (Telegraf 10 s) : load / iowait / swap / uptime du nœud affiché. */}
      <NodeSystemCard row={sysRow} loading={sysLoading} />

      {/* Pas de série PVE : InfluxDB indisponible (sans repli RRD) ou nœud trop récent /
       * hors ligne. Les sections agent hôte (ci-dessous) ont une source indépendante. */}
      {!loading && !hasData && (
        <div className="rounded-lg border px-3 py-6 text-center text-xs text-muted-foreground">
          {t('vm.node.insufficient')}
        </div>
      )}

      {/* Un graphe PVE par ligne (pleine largeur, plus de profondeur) + export CSV par
       * graphe, entrecoupé des sections agent hôte (groupées par thème). */}
      <div className="flex flex-col gap-3">
        {showCharts && chartCard(t('metrics.cpu'), cpuRef, true, () => downloadCsv('cpu', ALL_COLS.slice(0, 1), cpuD, cpuTf), 'cpu')}
        <CpuCoresCard row={sysRow} loading={sysLoading} />
        {showCharts && chartCard(t('metrics.ram'), ramRef, false, () => downloadCsv('ram', ALL_COLS.slice(1, 2), ramD, ramTf), 'ram')}
        {showCharts && chartCard(t('node.kpi.rootfs'), diskRef, false, () => downloadCsv('disk', ALL_COLS.slice(2, 3), rootfsD, rootfsTf), 'rootfs')}
        <NodeDiskioCard node={node} timeframe={tfOf('diskio')} onTf={(r) => setTfOf('diskio', r)} />
        {showCharts && chartCard(t('vm.mon.net'), netRef, false, () => downloadCsv('net', ALL_COLS.slice(3), netD, netTf), 'net')}
        {/* Réseau PAR INTERFACE hôte (agent Telegraf, tap des VMs exclus). */}
        <NodeNetCard node={node} timeframe={tfOf('netif')} onTf={(r) => setTfOf('netif', r)} />
      </div>
    </div>
  );
}
