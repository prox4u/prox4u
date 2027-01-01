import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { GitCompareArrows } from 'lucide-react';
import { fetchTopologyDiff, type TopologyDiffResponse } from '../../../core/api/apiClient';
import { Badge } from '../../../components/ui/badge';

/**
 * 61 TOP-F5 (plan 61) — panneau « Ce qui a changé depuis hier » : diff PUR
 * (`diffTopology` shared) entre le dernier point quotidien et la veille.
 * Silencieux si moins de 2 jours d'historique (404) ou aucun changement ;
 * les autres échecs sont affichés et les anciennes données sont purgées au changement d'endpoint.
 */
export function TopologyDiffPanel({ endpointId }: { endpointId: string }) {
  const { t } = useTranslation();
  const [data, setData] = useState<TopologyDiffResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setData(null);
    setError(null);
    fetchTopologyDiff(endpointId)
      .then((d) => {
        if (alive) {
          setData(d);
          setError(null);
        }
      })
      .catch((e: unknown) => {
        if (!alive) return;
        setData(null);
        // 404 = historique insuffisant, comportement legacy silencieux.
        if (e instanceof Error && /HTTP 404\b/.test(e.message)) setError(null);
        else setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      alive = false;
    };
  }, [endpointId]);

  if (error) {
    return (
      <div role="alert" className="rounded-xl border border-warn/40 bg-warn/5 p-3 text-xs text-warn">
        {t('topo.error', { error })}
      </div>
    );
  }
  if (data == null || data.changes.length === 0) return null;

  const KIND_TONE: Record<string, 'ok' | 'warn' | 'crit' | 'default'> = {
    'nic-down': 'crit',
    vlan: 'warn',
    bridge: 'warn',
    'vm-bridge': 'warn',
    'nic-up': 'ok',
  };

  return (
    <div className="rounded-xl border p-3">
      <div className="flex items-center gap-2 text-xs font-semibold">
        <GitCompareArrows className="h-3.5 w-3.5" />
        {t('topo.diff.title')}
        <span className="text-[11px] font-normal text-muted-foreground">
          {new Date(data.before).toLocaleDateString()} → {new Date(data.after).toLocaleDateString()}
        </span>
      </div>
      <ul className="mt-2 space-y-1">
        {data.changes.map((c, i) => (
          <li key={`${c.kind}-${c.target}-${i}`} className="flex items-center gap-2 text-[11px]">
            <Badge tone={KIND_TONE[c.kind] ?? 'default'}>{t(`topo.diff.kind.${c.kind}`)}</Badge>
            <span className="font-mono">{c.target}</span>
            <span className="text-muted-foreground">{c.detail}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}