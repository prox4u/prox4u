import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Route } from 'lucide-react';
import type { NetworkTopology } from '@prox4u/shared';
import { vmPathVerdict } from '@prox4u/shared';
import { Badge } from '../../../components/ui/badge';

/**
 * 61 TOP-F6 (plan 61) — « ces deux VMs peuvent-elles se parler ? » : verdict
 * L2 DÉFINITIF (même pont+VLAN+nœud) ou L3 `assumed` (même sous-réseau —
 * routage supposé, l'infra externe n'est pas visible). Pur shared, zéro appel.
 */
export function TopologyPathPanel({ topology }: { topology: NetworkTopology }) {
  const { t } = useTranslation();
  const [a, setA] = useState('');
  const [b, setB] = useState('');

  const vms = useMemo(() => [...topology.vms].sort((x, y) => x.vmid - y.vmid), [topology]);
  const result = useMemo(() => (a !== '' && b !== '' ? vmPathVerdict(topology, Number(a), Number(b)) : null), [topology, a, b]);

  const sel = (value: string, onChange: (v: string) => void, label: string) => (
    <label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
      {label}
      <select value={value} onChange={(e) => onChange(e.target.value)} className="max-w-[200px] rounded-md border bg-card px-2 py-1 text-xs font-medium text-foreground">
        <option value="">—</option>
        {vms.map((v) => (
          <option key={v.vmid} value={v.vmid}>
            {v.vmid} · {v.name}
          </option>
        ))}
      </select>
    </label>
  );

  return (
    <div className="rounded-xl border p-3">
      <div className="flex flex-wrap items-center gap-3">
        <span className="flex items-center gap-1.5 text-xs font-semibold">
          <Route className="h-3.5 w-3.5" />
          {t('topo.path.title')}
        </span>
        {sel(a, setA, t('topo.path.vmA'))}
        {sel(b, setB, t('topo.path.vmB'))}
        {result != null && (
          <Badge tone={result.level === 'l2' ? 'ok' : result.level === 'assumed' ? 'warn' : 'default'}>
            {t(`topo.path.level.${result.level}`)}
          </Badge>
        )}
      </div>
      {result != null && result.hops.length > 0 && (
        <p className="mt-2 font-mono text-[11px] text-muted-foreground">
          {result.hops.join(' → ')} · {result.detail}
        </p>
      )}
      <p className="mt-1.5 text-[11px] text-muted-foreground">{t('topo.path.hint')}</p>
    </div>
  );
}