import { useTranslation } from 'react-i18next';
import type { NodeHealth } from '@prox4u/shared';
import { pveVersionSummary } from '@prox4u/shared';
import { Badge } from '../../../components/ui/badge';

/**
 * 62 OVW-E (plan 62) — lot ⑤ : homogénéité des versions PVE par cluster du
 * périmètre (snapshot WS `nodes[].version` — zéro API). Badge « homogène » /
 * liste des versions hétérogènes + nœuds sans version connue (jamais supposés).
 */
export function PveVersionsBody({ eps }: { eps: Array<{ id: string; name: string; nodes: NodeHealth[] }> }) {
  const { t } = useTranslation();
  if (eps.length === 0) return <p className="p-3 text-sm text-muted-foreground">—</p>;
  return (
    <div className="space-y-1.5 p-1">
      {eps.map((ep) => {
        const s = pveVersionSummary(ep.nodes.map((n) => ({ node: n.node, online: n.online, version: n.version })));
        return (
          <div key={ep.id} className="flex items-center gap-2 rounded-lg border px-2.5 py-1.5">
            <span className="min-w-0 flex-1 truncate text-xs font-medium">{ep.name}</span>
            {s.totalNodes === 0 ? (
              <span className="text-[11px] text-muted-foreground">—</span>
            ) : s.homogeneous ? (
              <Badge tone="ok" className="shrink-0">
                {s.versions[0]?.version ?? '—'} · {t('pve.versions.homogeneous')}
              </Badge>
            ) : (
              <>
                <Badge tone="warn" className="shrink-0">
                  {s.versions.map((v) => `${v.version} ×${v.nodes}`).join(' · ')}
                </Badge>
                <span className="shrink-0 text-[11px] text-crit">{t('pve.versions.mixed')}</span>
              </>
            )}
            {s.unknownNodes > 0 && (
              <span className="shrink-0 text-[11px] text-muted-foreground" title={t('pve.versions.unknownHint')}>
                {s.unknownNodes}× ?
              </span>
            )}
          </div>
        );
      })}
      <p className="px-1 text-[11px] text-muted-foreground">{t('pve.versions.hint')}</p>
    </div>
  );
}