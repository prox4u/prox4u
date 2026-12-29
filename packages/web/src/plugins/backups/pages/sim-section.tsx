import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { EChartsOption } from 'echarts';
import type { PbsServerData } from '@prox4u/shared';
import { EMPTY_PRUNE_POLICY, simulateRetentionFootprint, backupWindowDays, marginalCostBreakdown, diffScenarioMetrics, toSpreadsheetML, toPdfDocument, vmExportToCsv, type PrunePolicy } from '@prox4u/shared';
import { CollapsibleSection } from '../../../components/ui/collapsible-section';
import { Badge } from '../../../components/ui/badge';
import { useEChart } from '../../../hooks/use-echart';
import { formatBytes } from '../../../lib/utils';
import { datedFilename, downloadText } from '../../../lib/download';

/**
 * SIM MVP (plan 43, Phase 5) — simulateur de rétention backup PBS, LECTURE SEULE.
 *
 * Question simulée : « si la rétention (keep-*) du datastore était telle quelle,
 * l'empreinte en régime stable dépasserait-elle la capacité ? » — socle shared
 * `retention.ts` (BKP-F) : `simulatePrune` sur l'historique réel étendu d'un pas
 * de cadence, `retainedCount` / `steadyStateFootprintBytes` pour le plateau,
 * verdict capacitaire + ETA de saturation linéaire.
 *
 * Données : `PbsResponse` déjà chargé par la page (cache 15 min) — snapshots
 * (times + tailles), capacité/utilisée du datastore. Aucun appel serveur neuf.
 * Politique = hypothèse utilisateur (6 buckets + presets) ; la politique actuelle
 * des jobs n'est pas mappée stockage PVE → datastore PBS (V2).
 * Cadence = médiane des intervalles de l'historique ; taille marginale =
 * utilisée / nb snapshots (dédup PBS ignorée — borne conservatrice) : grossières
 * avec peu de snapshots, documenté dans la notice.
 */

const GB = 1024 ** 3;
const BUCKETS: Array<keyof PrunePolicy> = ['last', 'hourly', 'daily', 'weekly', 'monthly', 'yearly'];

const PRESETS: Array<{ key: string; policy: PrunePolicy }> = [
  { key: 'backups.sim.preset.typical', policy: { last: 7, hourly: 0, daily: 4, weekly: 4, monthly: 6, yearly: 2 } },
  { key: 'backups.sim.preset.last7', policy: { last: 7, hourly: 0, daily: 0, weekly: 0, monthly: 0, yearly: 0 } },
  { key: 'backups.sim.preset.keepall', policy: EMPTY_PRUNE_POLICY },
];

export function SimSection({ servers, labels }: { servers: PbsServerData[]; labels: { expand: string; collapse: string } }) {
  const { t } = useTranslation();
  const flat = useMemo(() => servers.flatMap((s) => s.datastores.map((ds) => ({ server: s, ds }))), [servers]);
  const [sel, setSel] = useState<string | null>(null);
  const [policy, setPolicy] = useState<PrunePolicy>({ last: 7, hourly: 0, daily: 14, weekly: 4, monthly: 6, yearly: 2 });
  // 60 SIM V2 (plan 60) — fenêtre de sauvegarde (créneau h/jour) + coût marginal.
  const [windowHours, setWindowHours] = useState(8);
  const [priceGb, setPriceGb] = useState(0);
  const curKey = sel ?? (flat.length > 0 ? `${flat[0].server.id}\u0000${flat[0].ds.name}` : '');
  const cur = flat.find((f) => `${f.server.id}\u0000${f.ds.name}` === curKey) ?? flat[0];

  const sim = useMemo(() => {
    if (!cur) return null;
    const snaps = cur.ds.snapshots;
    const sizes = snaps.map((s) => s.sizeBytes).filter((x): x is number => x != null);
    const marginal =
      cur.ds.usedBytes != null && snaps.length > 0
        ? cur.ds.usedBytes / snaps.length
        : sizes.length > 0
          ? sizes.reduce((a, b) => a + b, 0) / sizes.length
          : 0;
    return simulateRetentionFootprint({
      snapshotTimesSec: snaps.map((s) => s.backupTimeSec),
      marginalBytesPerSnapshot: marginal,
      policy,
      nowSec: Math.floor(Date.now() / 1000),
      capacityBytes: cur.ds.totalBytes,
      usedBytes: cur.ds.usedBytes,
    });
  }, [cur, policy]);

  const option = useMemo<EChartsOption | null>(() => {
    if (!sim || !cur) return null;
    const capGB = cur.ds.totalBytes != null ? cur.ds.totalBytes / GB : null;
    const steadyGB = sim.steadyFootprint / GB;
    const markLines: Array<Record<string, unknown>> = [{ yAxis: +steadyGB.toFixed(2), label: { formatter: t('backups.sim.chart.plateau'), fontSize: 10 }, lineStyle: { color: '#6366f1' } }];
    if (capGB != null) markLines.unshift({ yAxis: +capGB.toFixed(2), label: { formatter: t('backups.sim.chart.capacity'), fontSize: 10 }, lineStyle: { color: '#ef4444' } });
    return {
      grid: { left: 48, right: 16, top: 28, bottom: 28 },
      xAxis: { type: 'category', data: sim.points.map((p) => new Date(p.tSec * 1000).toLocaleDateString()), axisLabel: { fontSize: 10 } },
      yAxis: { type: 'value', name: 'Go', axisLabel: { fontSize: 10 } },
      tooltip: { trigger: 'axis' },
      series: [
        {
          name: t('backups.sim.chart.footprint'),
          type: 'line',
          smooth: true,
          showSymbol: false,
          data: sim.points.map((p) => +(p.footprintBytes / GB).toFixed(2)),
          markLine: { symbol: 'none', data: markLines },
        },
      ],
    };
  }, [sim, cur, t]);

  const chartRef = useEChart(option);

  // 60 SIM V2 V1+V4 — jours civils cumulant les tâches PBS terminées +
  // débordement du créneau ; coût marginal 1er backup (plein) vs deltas.
  const windowDays = useMemo(() => (cur ? backupWindowDays(cur.server.tasks, windowHours) : []), [cur, windowHours]);
  const cost = useMemo(() => {
    if (!cur) return { fullCost: 0, deltaCost: 0, totalCost: 0 };
    const sizes = [...cur.ds.snapshots]
      .sort((a, b) => a.backupTimeSec - b.backupTimeSec)
      .map((s) => s.sizeBytes ?? 0);
    return marginalCostBreakdown({
      fullBytes: sizes[0] ?? 0,
      deltaBytes: sizes.slice(1).reduce((a, b) => a + b, 0),
      pricePerGbMonth: priceGb,
    });
  }, [cur, priceGb]);

  // 60 SIM V2 V2+V3 — scénario B (2ᵉ jeu de leviers) + baseline « tout garder »
  // + tableau comparatif (lignes divergentes surlignées) + exports 3 formats.
  const [policyB, setPolicyB] = useState<PrunePolicy>({ last: 30, hourly: 0, daily: 30, weekly: 8, monthly: 12, yearly: 5 });
  const simArgs = useMemo(() => {
    if (!cur) return null;
    const snaps = cur.ds.snapshots;
    const sizes = snaps.map((s) => s.sizeBytes).filter((x): x is number => x != null);
    const marginal =
      cur.ds.usedBytes != null && snaps.length > 0
        ? cur.ds.usedBytes / snaps.length
        : sizes.length > 0
          ? sizes.reduce((a, b) => a + b, 0) / sizes.length
          : 0;
    return {
      snapshotTimesSec: snaps.map((s) => s.backupTimeSec),
      marginalBytesPerSnapshot: marginal,
      nowSec: Math.floor(Date.now() / 1000),
      capacityBytes: cur.ds.totalBytes,
      usedBytes: cur.ds.usedBytes,
    };
  }, [cur]);
  const simB = useMemo(() => (simArgs ? simulateRetentionFootprint({ ...simArgs, policy: policyB }) : null), [simArgs, policyB]);
  const simBase = useMemo(
    () =>
      simArgs
        ? simulateRetentionFootprint({ ...simArgs, policy: { last: 100000, hourly: 100000, daily: 100000, weekly: 100000, monthly: 100000, yearly: 100000 } })
        : null,
    [simArgs],
  );
  const cmpRows = useMemo(() => {
    if (!sim || !simB || !simBase) return [];
    const fmtEta = (s: number | null) => (s != null ? new Date(s * 1000).toLocaleDateString() : '—');
    const rows: Array<{ key: string; label: string; a: string; b: string; base: string; differs: boolean }> = [
      { key: 'steadyFootprint', label: t('backups.sim.out.steady'), a: formatBytes(sim.steadyFootprint), b: formatBytes(simB.steadyFootprint), base: formatBytes(simBase.steadyFootprint), differs: false },
      { key: 'retainedNow', label: t('backups.sim.out.retained'), a: `${sim.retainedNow} → ${sim.steadyRetained}`, b: `${simB.retainedNow} → ${simB.steadyRetained}`, base: `${simBase.retainedNow} → ${simBase.steadyRetained}`, differs: false },
      { key: 'etaSaturationSec', label: t('backups.sim.eta'), a: fmtEta(sim.etaSaturationSec), b: fmtEta(simB.etaSaturationSec), base: fmtEta(simBase.etaSaturationSec), differs: false },
      { key: 'cadencePerDay', label: t('backups.sim.kpi.cadence'), a: sim.cadencePerDay.toFixed(2), b: simB.cadencePerDay.toFixed(2), base: simBase.cadencePerDay.toFixed(2), differs: false },
    ];
    const diffs = diffScenarioMetrics(sim, simB);
    for (const r of rows) r.differs = diffs.find((d) => d.key === r.key)?.differs ?? false;
    return rows;
  }, [sim, simB, simBase, t]);
  const doExport = (fmt: 'csv' | 'xls' | 'pdf') => {
    if (!cur || cmpRows.length === 0) return;
    const header = ['', t('backups.sim.colA'), t('backups.sim.colB'), t('backups.sim.colBase')];
    const body = cmpRows.map((r) => [r.label, r.a, r.b, r.base]);
    const title = `Simulateur de rétention — ${cur.server.name} · ${cur.ds.name}`;
    if (fmt === 'csv') {
      downloadText(vmExportToCsv(header, body, 'fr'), datedFilename('backup-sim', 'csv'), 'text/csv;charset=utf-8');
    } else if (fmt === 'xls') {
      downloadText(toSpreadsheetML(header, body, 'Simulation'), datedFilename('backup-sim', 'xls'), 'application/vnd.ms-excel;charset=utf-8');
    } else {
      const lines = [`${header.join('\t')}`, ...body.map((r) => r.join('\t'))];
      downloadText(toPdfDocument(title, lines), datedFilename('backup-sim', 'pdf'), 'application/pdf');
    }
  };

  if (!cur) return null;
  const usedPct = cur.ds.totalBytes != null && cur.ds.usedBytes != null ? Math.round((cur.ds.usedBytes / cur.ds.totalBytes) * 100) : null;

  return (
    <CollapsibleSection title={t('backups.sim.title')} count={flat.length} labels={labels} defaultOpen={false}>
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
          {t('backups.sim.datastore')}
          <select
            value={curKey}
            onChange={(e) => setSel(e.target.value)}
            className="max-w-[280px] rounded-md border bg-card px-2 py-1 text-xs font-medium text-foreground"
          >
            {flat.map((f) => {
              const key = `${f.server.id}\u0000${f.ds.name}`;
              return (
                <option key={key} value={key}>
                  {f.server.name} · {f.ds.name}
                </option>
              );
            })}
          </select>
        </label>
        <span className="text-xs text-muted-foreground">{t('backups.sim.policy')}</span>
        {BUCKETS.map((b) => (
          <label key={b} className="flex items-center gap-1 text-[11px] text-muted-foreground">
            keep-{b}
            <input
              type="number"
              min={0}
              value={policy[b]}
              onChange={(e) => setPolicy({ ...policy, [b]: Math.max(0, Math.floor(Number(e.target.value) || 0)) })}
              className="w-14 rounded-md border bg-card px-1.5 py-0.5 text-xs text-foreground"
            />
          </label>
        ))}
        <span className="text-xs text-muted-foreground">{t('backups.sim.preset')}</span>
        {PRESETS.map((p) => (
          <button
            key={p.key}
            type="button"
            onClick={() => setPolicy(p.policy)}
            className="rounded-md border px-2 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground"
          >
            {t(p.key)}
          </button>
        ))}
      </div>

      <div className="mt-3 flex flex-wrap gap-x-6 gap-y-2 text-xs">
        <span className="text-muted-foreground">
          {t('backups.sim.kpi.used')}: <span className="font-medium text-foreground">{cur.ds.usedBytes != null ? formatBytes(cur.ds.usedBytes) : '—'}{usedPct != null ? ` / ${formatBytes(cur.ds.totalBytes)} (${usedPct} %)` : ''}</span>
        </span>
        <span className="text-muted-foreground">
          {t('backups.sim.kpi.snapshots')}: <span className="font-medium text-foreground">{cur.ds.snapshots.length}</span>
        </span>
        <span className="text-muted-foreground">
          {t('backups.sim.kpi.cadence')}: <span className="font-medium text-foreground">{sim ? `${sim.cadencePerDay.toFixed(2)} ${t('backups.sim.kpi.cadence.unit')}${sim.cadenceEstimated ? ` ${t('backups.sim.kpi.cadence.estimated')}` : ''}` : '—'}</span>
        </span>
        <span className="text-muted-foreground">
          {t('backups.sim.out.retained')}: <span className="font-medium text-foreground">{sim ? `${sim.retainedNow} → ${sim.steadyRetained}` : '—'}</span>
        </span>
        <span className="text-muted-foreground">
          {t('backups.sim.out.steady')}: <span className="font-medium text-foreground">{sim ? formatBytes(sim.steadyFootprint) : '—'}</span>
        </span>
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-2">
        {sim?.verdict === 'capped' && <Badge tone="ok">{t('backups.sim.verdict.capped')}</Badge>}
        {sim?.verdict === 'saturates' && (
          <Badge tone="crit">
            {t('backups.sim.verdict.saturates')}
            {sim.etaSaturationSec != null ? ` — ${t('backups.sim.eta')} ${new Date(sim.etaSaturationSec * 1000).toLocaleDateString()}` : ''}
          </Badge>
        )}
        {sim?.verdict === 'unknown' && <Badge>{t('backups.sim.verdict.unknown')}</Badge>}
      </div>

      {/* 60 SIM V2 (plan 60) — fenêtre de sauvegarde + coût marginal. */}
      <div className="mt-3 rounded-lg border p-2">
        <div className="flex flex-wrap items-center gap-3 text-xs">
          <span className="font-medium">{t('backups.sim.window')}</span>
          <label className="flex items-center gap-1 text-[11px] text-muted-foreground">
            {t('backups.sim.hours')}
            <input
              type="number"
              min={1}
              max={24}
              value={windowHours}
              onChange={(e) => setWindowHours(Math.min(24, Math.max(1, Math.floor(Number(e.target.value) || 1))))}
              className="w-14 rounded-md border bg-card px-1.5 py-0.5 text-xs text-foreground"
            />
          </label>
          <label className="flex items-center gap-1 text-[11px] text-muted-foreground">
            {t('backups.sim.price')}
            <input
              type="number"
              min={0}
              step={0.01}
              value={priceGb}
              onChange={(e) => setPriceGb(Math.max(0, Number(e.target.value) || 0))}
              className="w-16 rounded-md border bg-card px-1.5 py-0.5 text-xs text-foreground"
            />
          </label>
        </div>
        <div className="mt-1.5 space-y-0.5 text-[11px]">
          {windowDays.slice(0, 7).map((d) => (
            <div key={d.day} className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground">{d.day}</span>
              <span className={`tabular-nums ${d.overflow ? 'font-medium text-crit' : 'text-foreground'}`}>
                {Math.floor(d.busySec / 3600)} h {Math.round((d.busySec % 3600) / 60)} m · {d.tasks} {t('backups.sim.window.tasks')}
                {d.overflow ? ` · ${t('backups.sim.window.overflow')}` : ''}
              </span>
            </div>
          ))}
          {windowDays.length === 0 && <div className="text-muted-foreground">{t('backups.sim.window.empty')}</div>}
        </div>
        {priceGb > 0 && (
          <div className="mt-1.5 text-[11px] text-muted-foreground">
            {t('backups.sim.cost.full')}: <span className="font-medium text-foreground">{cost.fullCost.toFixed(2)} €</span> ·{' '}
            {t('backups.sim.cost.delta')}: <span className="font-medium text-foreground">{cost.deltaCost.toFixed(2)} €</span> ·{' '}
            {t('backups.sim.cost.total')}: <span className="font-medium text-foreground">{cost.totalCost.toFixed(2)} €</span>
          </div>
        )}
      </div>

      {/* 60 SIM V2 V2+V3 (plan 60) — comparaison A vs B vs baseline + exports. */}
      <div className="mt-3 rounded-lg border p-2">
        <div className="flex flex-wrap items-center gap-3 text-xs">
          <span className="font-medium">{t('backups.sim.cmp')}</span>
          {BUCKETS.map((b) => (
            <label key={b} className="flex items-center gap-1 text-[11px] text-muted-foreground">
              B keep-{b}
              <input
                type="number"
                min={0}
                value={policyB[b]}
                onChange={(e) => setPolicyB({ ...policyB, [b]: Math.max(0, Math.floor(Number(e.target.value) || 0)) })}
                className="w-12 rounded-md border bg-card px-1 py-0.5 text-[11px] text-foreground"
              />
            </label>
          ))}
          <span className="flex-1" />
          <button type="button" onClick={() => doExport('csv')} className="rounded-md border px-2 py-1 text-[11px] font-medium hover:bg-accent">
            CSV
          </button>
          <button type="button" onClick={() => doExport('xls')} className="rounded-md border px-2 py-1 text-[11px] font-medium hover:bg-accent">
            XLS
          </button>
          <button type="button" onClick={() => doExport('pdf')} className="rounded-md border px-2 py-1 text-[11px] font-medium hover:bg-accent">
            PDF
          </button>
        </div>
        {simB && sim && (
          <table className="mt-2 w-full text-[11px]">
            <thead>
              <tr className="text-muted-foreground">
                <th className="py-0.5 text-left font-medium" />
                <th className="py-0.5 text-left font-medium">{t('backups.sim.colA')}</th>
                <th className="py-0.5 text-left font-medium">{t('backups.sim.colB')}</th>
                <th className="py-0.5 text-left font-medium">{t('backups.sim.colBase')}</th>
              </tr>
            </thead>
            <tbody>
              {cmpRows.map((r) => (
                <tr key={r.key} className={r.differs ? 'bg-warn/10' : ''}>
                  <td className="py-0.5 pr-2 text-muted-foreground">{r.label}</td>
                  <td className="py-0.5 pr-2 tabular-nums">{r.a}</td>
                  <td className="py-0.5 pr-2 tabular-nums">{r.b}</td>
                  <td className="py-0.5 tabular-nums text-muted-foreground">{r.base}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div ref={chartRef} className="mt-3 h-[260px] w-full" />
      <p className="mt-2 text-[11px] text-muted-foreground">{t('backups.sim.hint')}</p>
    </CollapsibleSection>
  );
}