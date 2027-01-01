import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchCosts, type CostsResponse } from '../../../core/api/apiClient';
import { Badge } from '../../../components/ui/badge';

/**
 * 62 OVW-E (plan 62) — lot ③ : carte « Coûts & énergie » de la Vue d'ensemble
 * — coût du mois (30 j glissants) + kWh/€ par cluster du périmètre
 * (`/api/costs` — fetch 5 min interne, échec silencieux) + lien `/costs`.
 * Gâtée par le module `costs` (spec `module: 'costs'`).
 */
export function CostsSummaryBody({ eps }: { eps: Array<{ id: string; name: string }> }) {
  const { t } = useTranslation();
  const [rows, setRows] = useState<Record<string, CostsResponse>>({});
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    void Promise.allSettled(eps.map((ep) => fetchCosts(ep.id, '30d').catch(() => null))).then((res) => {
      if (!alive) return;
      const out: Record<string, CostsResponse> = {};
      res.forEach((r, i) => {
        if (r.status === 'fulfilled' && r.value != null) out[eps[i]!.id] = r.value;
      });
      setRows(out);
      setLoading(false);
    });
    return () => {
      alive = false;
    };
  }, [eps]);

  if (loading && Object.keys(rows).length === 0) return <p className="p-3 text-sm text-muted-foreground">…</p>;

  return (
    <div className="space-y-1.5 p-1">
      {eps.map((ep) => {
        const c = rows[ep.id];
        return (
          <div key={ep.id} className="flex items-center gap-2 rounded-lg border px-2.5 py-1.5">
            <a href={`/costs?ep=${encodeURIComponent(ep.id)}`} className="min-w-0 flex-1 truncate text-xs font-medium hover:underline">
              {ep.name}
            </a>
            {c == null ? (
              <span className="text-[11px] text-muted-foreground">—</span>
            ) : (
              <>
                <Badge tone={c.totals.monthEur != null && c.totals.monthEur > 50 ? 'warn' : 'default'} className="shrink-0">
                  {c.totals.monthEur != null ? `${c.totals.monthEur.toFixed(0)} €` : '—'}
                </Badge>
                <span className="shrink-0 text-[11px] text-muted-foreground">
                  {c.totals.kwh.toFixed(0)} kWh · {c.totals.co2Kg.toFixed(1)} kg CO₂
                </span>
                {c.totals.lowDataCount > 0 && (
                  <Badge tone="default" className="shrink-0" title={t('costs.summary.lowData')}>
                    {c.totals.lowDataCount}× {t('costs.summary.lowDataShort')}
                  </Badge>
                )}
              </>
            )}
          </div>
        );
      })}
      <p className="px-1 text-[11px] text-muted-foreground">{t('costs.summary.hint')}</p>
    </div>
  );
}