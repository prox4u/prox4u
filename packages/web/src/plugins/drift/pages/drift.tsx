import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { EChartsOption } from 'echarts';
import { driftCategoryChartData, type DriftCategory, type DriftDiff } from '@prox4u/shared';
import { fetchConfigDriftDetail, fetchConfigDriftSummary, postConfigDriftBaseline, type ConfigDriftDetail } from '../../../core/api/apiClient';
import { useMulti } from '../../../core/data/use-endpoint';
import { useAuth } from '../../../store/auth';
import { Button } from '../../../components/ui/button';
import { Card, CardContent } from '../../../components/ui/card';
import { VersionBadge } from '../../../components/ui/version-badge';
import { ReportChart } from '../../../components/report/report-chart';
import { PrintHeader } from '../../../components/report/print-header';
import { AlertTriangle, FileDiff, Printer, RefreshCw, ShieldCheck } from 'lucide-react';

const OP_CLASS: Record<DriftDiff['op'], string> = {
  added: 'text-ok border-ok/40 bg-ok/10',
  removed: 'text-crit border-crit/40 bg-crit/10',
  changed: 'text-warn border-warn/40 bg-warn/10',
  // D4 (plan 29) : règle firewall réordonnée — changement de sécurité réel.
  moved: 'text-primary border-primary/40 bg-primary/10',
};
const OP_GLYPH: Record<DriftDiff['op'], string> = { added: '+', removed: '−', changed: '~', moved: '⇄' };

function fmtDateTime(t: number | null): string {
  if (t == null) return '—';
  return new Date(t).toLocaleString(undefined, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function trunc(s: string, max = 60): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/**
 * Dérive de configuration (piste D1, GitHub #50) — écarts entre le dernier
 * snapshot (6 h) et la baseline admin. KPIs baseline/snapshot/écarts, filtres
 * catégorie, table des diffs {path, op, before, after}, reset baseline admin.
 */
export function DriftPage() {
  const { t } = useTranslation();
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  // useMulti() + useMemo : la dérivation `?? []` DOIT vivre hors du sélecteur
  // zustand (nouvelle référence à chaque appel = boucle de rendu infinie —
  // React #185), cf. pattern topbar.tsx.
  const multi = useMulti();
  const endpoints = useMemo(() => multi?.endpoints ?? [], [multi]);
  const [endpointId, setEndpointId] = useState('');
  const [detail, setDetail] = useState<ConfigDriftDetail | null>(null);
  const [summaryCounts, setSummaryCounts] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [catFilter, setCatFilter] = useState<DriftCategory | ''>('');
  const [baselineMsg, setBaselineMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const target = endpointId || endpoints[0]?.id || '';

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [sum, det] = await Promise.all([
        fetchConfigDriftSummary(),
        target ? fetchConfigDriftDetail(target) : Promise.resolve(null),
      ]);
      setSummaryCounts(Object.fromEntries(sum.endpoints.map((e) => [e.endpointId, e.diffCount])));
      setDetail(det);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [target]);

  useEffect(() => {
    void load();
  }, [load]);

  const setBaseline = async () => {
    if (!target) return;
    if (!window.confirm(t('drift.setBaselineConfirm', { endpoint: target }))) return;
    setBaselineMsg(null);
    try {
      const res = await postConfigDriftBaseline(target);
      setBaselineMsg({ ok: res.ok, text: res.message });
      void load();
    } catch (e) {
      setBaselineMsg({ ok: false, text: (e as Error).message });
    }
  };

  const diffs = useMemo(() => (detail?.diffs ?? []).filter((d) => catFilter === '' || d.category === catFilter), [detail, catFilter]);
  const catsWithCounts: DriftCategory[] = useMemo(() => {
    const counts = detail?.counts ?? {};
    return (detail?.categories ?? []).filter((c) => (counts[c] ?? 0) > 0);
  }, [detail]);

  // --- Graphique du rapport (G6 #59) — diffs par catégorie ---------------------
  const driftChartOption = useMemo<EChartsOption | null>(() => {
    if (!detail || !detail.hasBaseline || detail.diffs.length === 0) return null;
    const d = driftCategoryChartData(detail.diffs);
    return {
      tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
      grid: { left: 8, right: 16, top: 24, bottom: 8, containLabel: true },
      xAxis: { type: 'category', data: d.labels.map((l) => t(`drift.cat.${l}`)), axisLabel: { fontSize: 10 } },
      yAxis: { type: 'value', minInterval: 1, axisLabel: { fontSize: 10 } },
      series: [{ type: 'bar', data: d.counts, itemStyle: { color: '#3b82f6' }, barMaxWidth: 40 }],
    };
  }, [detail, t]);

  const endpointName = endpoints.find((e) => e.id === target)?.name ?? target;

  return (
    <div className="space-y-4">
      {/* En-tête de rapport IMPRIMABLE (PDF navigateur — G6 #59) */}
      <PrintHeader
        title={t('drift.title')}
        meta={`${endpointName} — ${t('drift.baselineAt')} : ${fmtDateTime(detail?.baselineAt ?? null)} · ${t('drift.lastSnapshot')} : ${fmtDateTime(detail?.lastSnapshotAt ?? null)}`}
      />
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-lg font-semibold tracking-tight">
            <FileDiff className="h-5 w-5" />
            {t('drift.title')}
            <VersionBadge pluginId="drift" />
          </h1>
          <p className="mt-1 max-w-3xl text-xs leading-relaxed text-muted-foreground">{t('drift.hint')}</p>
        </div>
        <div className="no-print flex items-center gap-2">
          <Button variant="outline" size="md" onClick={() => window.print()} disabled={loading || !target}>
            <Printer className="h-3.5 w-3.5" />
            {t('report.pdf')}
          </Button>
          {isAdmin && (
            <Button variant="outline" size="md" onClick={() => void setBaseline()} disabled={loading || !target}>
              <ShieldCheck className="h-3.5 w-3.5" />
              {t('drift.setBaseline')}
            </Button>
          )}
          <Button variant="outline" size="md" onClick={() => void load()} disabled={loading}>
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            {t('drift.refresh')}
          </Button>
        </div>
      </div>

      {baselineMsg && (
        <div className={`rounded-xl border p-3 text-xs ${baselineMsg.ok ? 'border-ok/40 bg-ok/10 text-ok' : 'border-crit/40 bg-crit/10 text-crit'}`}>
          {baselineMsg.text}
        </div>
      )}

      <Card className="no-print">
        <CardContent className="grid grid-cols-1 gap-3 pt-4 sm:grid-cols-3">
          <div>
            <span className="text-xs text-muted-foreground">{t('drift.endpoint')}</span>
            <select
              value={target}
              onChange={(e) => setEndpointId(e.target.value)}
              className="mt-1 h-8 w-full rounded-lg border bg-background px-2 text-xs"
              aria-label={t('drift.endpoint')}
            >
              {endpoints.map((ep) => (
                <option key={ep.id} value={ep.id}>
                  {ep.name} ({summaryCounts[ep.id] ?? 0} {t('drift.diffs')})
                </option>
              ))}
            </select>
          </div>
          <div>
            <span className="text-xs text-muted-foreground">{t('drift.baselineAt')}</span>
            <div className="mt-1 text-sm font-medium tabular-nums">{fmtDateTime(detail?.baselineAt ?? null)}</div>
          </div>
          <div>
            <span className="text-xs text-muted-foreground">{t('drift.lastSnapshot')}</span>
            <div className="mt-1 text-sm font-medium tabular-nums">{fmtDateTime(detail?.lastSnapshotAt ?? null)}</div>
          </div>
        </CardContent>
      </Card>

      {error && <div className="rounded-xl border border-crit/40 bg-crit/10 p-3 text-sm text-crit">{t('drift.error', { msg: error })}</div>}

      {/* D1 (plan 29) — instantané partiel : éléments non lus repris du snapshot
          précédent, EXCUS de la comparaison (aucun faux « tout supprimé »). */}
      {detail?.partial && (detail.partial.categories.length > 0 || detail.partial.vmids.length > 0) && (
        <div className="no-print flex items-start gap-2 rounded-xl border border-warn/40 bg-warn/10 p-3 text-xs text-warn">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>
            {t('drift.partial', {
              cats: detail.partial.categories.map((c) => t(`drift.cat.${c}`)).join(', ') || '—',
              n: detail.partial.vmids.length,
            })}
          </span>
        </div>
      )}

      {detail && !detail.hasBaseline && (
        <div className="rounded-xl border p-4 text-xs text-muted-foreground">{t('drift.emptyNoBaseline')}</div>
      )}

      {detail && detail.hasBaseline && (
        <>
          <div className="no-print flex flex-wrap items-center gap-2">
            {/* D6-lite (plan 29) — journal borné : « N affichés sur M » quand la
                troncature au plafond a masqué des écarts. */}
            <span className="text-xs text-muted-foreground">
              {detail.diffTotal != null && detail.diffTotal > detail.diffs.length
                ? t('drift.countOf', { n: detail.diffs.length, m: detail.diffTotal })
                : t('drift.count', { n: detail.diffs.length })}
            </span>
            {catsWithCounts.map((c) => (
              <button
                key={c}
                onClick={() => setCatFilter(catFilter === c ? '' : c)}
                className={`h-7 rounded-full border px-2 text-xs ${catFilter === c || catFilter === '' ? 'border-primary/40 bg-primary/10' : 'bg-background opacity-50'}`}
              >
                {t(`drift.cat.${c}`)} ({detail.counts[c] ?? 0})
              </button>
            ))}
          </div>

          {/* Graphique du rapport (G6 #59) — diffs par catégorie, imprimé dans le PDF */}
          {driftChartOption && <ReportChart title={t('drift.chart.categories')} option={driftChartOption} height={220} />}

          {diffs.length === 0 ? (
            <div className="rounded-xl border p-4 text-xs text-muted-foreground">{t('drift.empty')}</div>
          ) : (
            <div className="overflow-x-auto rounded-xl border bg-card">
              <table className="w-full text-left text-xs">
                <thead className="border-b text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2 font-medium">{t('drift.col.op')}</th>
                    <th className="px-3 py-2 font-medium">{t('drift.col.category')}</th>
                    <th className="px-3 py-2 font-medium">{t('drift.col.path')}</th>
                    <th className="px-3 py-2 font-medium">{t('drift.col.before')}</th>
                    <th className="px-3 py-2 font-medium">{t('drift.col.after')}</th>
                    <th className="px-3 py-2 font-medium">{t('drift.col.node')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {diffs.map((d, i) => (
                    <tr key={`${d.path}-${i}`}>
                      <td className="px-3 py-1.5">
                        <span className={`inline-flex h-5 w-5 items-center justify-center rounded border font-mono ${OP_CLASS[d.op]}`} title={t(`drift.op.${d.op}`)}>
                          {OP_GLYPH[d.op]}
                        </span>
                      </td>
                      <td className="px-3 py-1.5 text-muted-foreground">{t(`drift.cat.${d.category}`)}</td>
                      <td className="max-w-[260px] truncate px-3 py-1.5 font-mono" title={d.path}>
                        {d.path}
                      </td>
                      <td className="max-w-[180px] truncate px-3 py-1.5 font-mono text-muted-foreground" title={d.before}>
                        {trunc(d.before)}
                      </td>
                      <td className="max-w-[180px] truncate px-3 py-1.5 font-mono" title={d.after}>
                        {trunc(d.after)}
                      </td>
                      <td className="px-3 py-1.5 text-muted-foreground">{d.node ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
}