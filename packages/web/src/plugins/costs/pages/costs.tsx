import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchCosts, type CostsResponse } from '../../../core/api/apiClient';
import { useMulti } from '../../../core/data/use-endpoint';
import { Button } from '../../../components/ui/button';
import { Card, CardContent } from '../../../components/ui/card';
import { VersionBadge } from '../../../components/ui/version-badge';
import { AlertTriangle, Coins, Download, RefreshCw, Zap } from 'lucide-react';

const RANGES = ['7d', '30d', '90d'] as const;

const VERDICT_CLASS: Record<string, string> = {
  ok: 'text-ok border-ok/40 bg-ok/10',
  idle: 'text-warn border-warn/40 bg-warn/10',
  oversized_cpu: 'text-warn border-warn/40 bg-warn/10',
  oversized_mem: 'text-warn border-warn/40 bg-warn/10',
  undersized_cpu: 'text-crit border-crit/40 bg-crit/10',
  undersized_mem: 'text-crit border-crit/40 bg-crit/10',
  unknown: 'text-muted-foreground border-border bg-muted/20',
};

function eur(n: number): string {
  return `${n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €`;
}

/**
 * Analytics coûts & énergie (lot 3, GitHub #51) — KPIs (total fenêtre,
 * extrapolation mensuelle, kWh, CO₂), top 10 spenders, table par VM avec
 * ventilation € + verdict right-sizing + suggestion, section énergie par nœud,
 * export CSV. Fenêtre réglable 7 j / 30 j / 90 j.
 */
export function CostsPage() {
  const { t } = useTranslation();
  // useMulti() + useMemo : la dérivation `?? []` DOIT vivre hors du sélecteur
  // zustand (nouvelle référence = boucle de rendu infinie — React #185).
  const multi = useMulti();
  const endpoints = useMemo(() => multi?.endpoints ?? [], [multi]);
  const [endpointId, setEndpointId] = useState('');
  const [range, setRange] = useState<string>('30d');
  const [data, setData] = useState<CostsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const target = endpointId || endpoints[0]?.id || '';

  const load = useCallback(async () => {
    if (!target) return;
    setLoading(true);
    setError(null);
    try {
      setData(await fetchCosts(target, range));
    } catch (e) {
      setError((e as Error).message);
      setData(null);
    } finally {
      setLoading(false);
    }
  }, [target, range]);

  useEffect(() => {
    void load();
  }, [load]);

  const exportCsv = useCallback(() => {
    if (!target) return;
    window.open(`/api/costs/export?endpoint=${encodeURIComponent(target)}&range=${encodeURIComponent(range)}`, '_blank');
  }, [target, range]);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-lg font-semibold tracking-tight">
            <Coins className="h-5 w-5" />
            {t('costs.title')}
            <VersionBadge pluginId="costs" />
          </h1>
          <p className="mt-1 max-w-3xl text-xs leading-relaxed text-muted-foreground">{t('costs.hint')}</p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="md" onClick={exportCsv} disabled={loading || !target}>
            <Download className="h-3.5 w-3.5" />
            {t('costs.export')}
          </Button>
          <Button variant="outline" size="md" onClick={() => void load()} disabled={loading || !target}>
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            {t('costs.refresh')}
          </Button>
        </div>
      </div>

      <Card>
        <CardContent className="grid grid-cols-1 gap-3 pt-4 sm:grid-cols-2">
          <div>
            <span className="text-xs text-muted-foreground">{t('costs.endpoint')}</span>
            <select
              value={target}
              onChange={(e) => setEndpointId(e.target.value)}
              className="mt-1 h-8 w-full rounded-lg border bg-background px-2 text-xs"
              aria-label={t('costs.endpoint')}
            >
              {endpoints.map((ep) => (
                <option key={ep.id} value={ep.id}>
                  {ep.name}
                </option>
              ))}
            </select>
          </div>
          <div>
            <span className="text-xs text-muted-foreground">{t('costs.range')}</span>
            <div className="mt-1 flex gap-1">
              {RANGES.map((r) => (
                <button
                  key={r}
                  onClick={() => setRange(r)}
                  className={`h-8 rounded-lg border px-3 text-xs ${range === r ? 'border-primary/40 bg-primary/10' : 'bg-background'}`}
                >
                  {t(`costs.range.${r}`)}
                </button>
              ))}
            </div>
          </div>
        </CardContent>
      </Card>

      {error && <div className="rounded-xl border border-crit/40 bg-crit/10 p-3 text-sm text-crit">{t('costs.error', { msg: error })}</div>}

      {data && (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Kpi label={t('costs.total', { range: t(`costs.range.${range}`) })} value={eur(data.totals.eur)} icon={<Coins className="h-4 w-4 text-muted-foreground" />} />
            <Kpi
              label={t('costs.month')}
              value={data.totals.monthEur != null ? eur(data.totals.monthEur) : '—'}
              icon={<Coins className="h-4 w-4 text-muted-foreground" />}
            />
            <Kpi label={t('costs.kwh')} value={data.totals.kwh.toLocaleString(undefined, { maximumFractionDigits: 1 }) + ' kWh'} icon={<Zap className="h-4 w-4 text-muted-foreground" />} />
            <Kpi label={t('costs.co2')} value={data.totals.co2Kg.toLocaleString(undefined, { maximumFractionDigits: 1 }) + ' kg'} icon={<Zap className="h-4 w-4 text-muted-foreground" />} />
          </div>

          {data.totals.lowDataCount > 0 && (
            <div className="flex items-center gap-2 rounded-xl border border-warn/40 bg-warn/10 p-3 text-xs text-warn">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              {t('costs.lowData', { n: data.totals.lowDataCount })}
            </div>
          )}

          <div className="overflow-x-auto rounded-xl border bg-card">
            <table className="w-full text-left text-xs">
              <thead className="border-b text-muted-foreground">
                <tr>
                  <th className="px-3 py-2 font-medium">VM</th>
                  <th className="px-3 py-2 font-medium">{t('costs.col.node')}</th>
                  <th className="px-3 py-2 text-right font-medium">CPU €</th>
                  <th className="px-3 py-2 text-right font-medium">RAM €</th>
                  <th className="px-3 py-2 text-right font-medium">{t('costs.col.storage')}</th>
                  <th className="px-3 py-2 text-right font-medium">{t('costs.col.total')}</th>
                  <th className="px-3 py-2 font-medium">{t('costs.col.verdict')}</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {data.vms.map((v) => (
                  <tr key={v.vmid}>
                    <td className="px-3 py-1.5 font-medium">
                      {v.name} <span className="text-muted-foreground">({v.vmid})</span>
                      {v.lowData && (
                        <span className="ml-1 rounded border border-warn/40 px-1 text-[10px] text-warn" title={t('costs.lowDataTip')}>
                          {t('costs.lowDataShort')}
                        </span>
                      )}
                    </td>
                    <td className="px-3 py-1.5 text-muted-foreground">{v.node}</td>
                    <td className="px-3 py-1.5 text-right tabular-nums">{eur(v.cpuEur)}</td>
                    <td className="px-3 py-1.5 text-right tabular-nums">{eur(v.ramEur)}</td>
                    <td className="px-3 py-1.5 text-right tabular-nums">{eur(v.storageEur)}</td>
                    <td className="px-3 py-1.5 text-right font-medium tabular-nums">{eur(v.totalEur)}</td>
                    <td className="px-3 py-1.5">
                      <span className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[10px] ${VERDICT_CLASS[v.verdict.kind] ?? VERDICT_CLASS.unknown}`} title={v.verdict.suggestion ?? undefined}>
                        {t(`costs.verdict.${v.verdict.kind}`)}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="rounded-xl border bg-card p-3">
            <h2 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('costs.energy')}</h2>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {data.nodes.map((n) => (
                <div key={n.node} className="rounded-lg border p-2 text-xs">
                  <div className="font-medium">{n.node}</div>
                  <div className="mt-1 text-muted-foreground">
                    {n.avgWatts.toLocaleString(undefined, { maximumFractionDigits: 0 })} W ·{' '}
                    {n.kwh.toLocaleString(undefined, { maximumFractionDigits: 1 })} kWh · {eur(n.eur)}
                  </div>
                  <div className="text-muted-foreground">
                    {t('costs.unallocated', { pct: n.avgWatts > 0 ? Math.round(((n.avgWatts - n.allocatedWatts) / n.avgWatts) * 100) : 0 })}
                  </div>
                </div>
              ))}
              {data.nodes.length === 0 && <div className="text-xs text-muted-foreground">{t('costs.noNodes')}</div>}
            </div>
          </div>

          {data.topSpenders.length > 0 && (
            <div className="rounded-xl border bg-card p-3">
              <h2 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('costs.top')}</h2>
              <ol className="space-y-1 text-xs">
                {data.topSpenders.map((s, i) => (
                  <li key={s.vmid} className="flex items-center justify-between gap-2">
                    <span className="truncate">
                      {i + 1}. {s.name} <span className="text-muted-foreground">({s.node})</span>
                    </span>
                    <span className="font-medium tabular-nums">{eur(s.totalEur)}</span>
                  </li>
                ))}
              </ol>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function Kpi({ label, value, icon }: { label: string; value: string; icon: ReactNode }) {
  return (
    <div className="rounded-xl border bg-card p-3">
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
        {icon}
        {label}
      </div>
      <div className="mt-1 text-lg font-semibold tabular-nums">{value}</div>
    </div>
  );
}