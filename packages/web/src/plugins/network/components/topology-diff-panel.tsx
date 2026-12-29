import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { GitCompareArrows } from 'lucide-react';
import { fetchTopologyDiff, type TopologyDiffResponse } from '../../../core/api/apiClient';
import { Badge } from '../../../components/ui/badge';

/**
 * 61 TOP-F5 (plan 61) — panneau « Ce qui a changé depuis hier » : diff PUR
 * (`diffTopology` shared) entre le dernier point quotidien et la veille.
 * Silencieux si moins de 2 jours d'historique (404) ou aucun changement.
 */
export function TopologyDiffPanel({ endpointId }: { endpointId: string }) {
  const { t } = useTranslation();
  const [data, setData] = useState<TopologyDiffResponse | null>(null);

  useEffect(() => {
    let alive = true;
    fetchTopologyDiff(endpointId)
      .then((d) => {
        if (alive) setData(d);
      })
      .catch(() => {
        if (alive) setData(null);
      });
    return () => {
      alive = false;
    };
  }, [endpointId]);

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