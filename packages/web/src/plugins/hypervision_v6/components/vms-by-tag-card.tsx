import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { ProxmoxInventoryResponse } from '@prox4u/shared';

/**
 * VMs par tag (plan 21 21.5, décision utilisateur D2 « option 1 ») : la facet
 * tag est servie AU NIVEAU VM (les tags n'existent qu'au niveau VM dans PVE —
 * vérifié live 2026-12-18, aucun tag cluster/endpoint ; `VmSummary` du snapshot
 * WS ne porte pas les tags, la source est l'INVENTAIRE consolidé
 * `GET /api/proxmox-inventory`, cache serveur 5 min).
 *
 * Compteurs par tag sur le périmètre scopé ; la vue filtrante complète reste
 * l'Inventaire (`/proxmox-inventory`, filtres colonnes dont tags).
 */

interface TagRow {
  tag: string;
  total: number;
  running: number;
}

export function VmsByTagBody({
  data,
  scopeIds,
}: {
  data: ProxmoxInventoryResponse | null;
  scopeIds: Set<string>;
}) {
  const { t } = useTranslation();

  const rows = useMemo(() => {
    if (!data) return null;
    const map = new Map<string, TagRow>();
    let untagged = 0;
    let untaggedRunning = 0;
    for (const ep of data.endpoints) {
      if (!scopeIds.has(ep.endpointId)) continue;
      for (const vm of ep.vms ?? []) {
        if (vm.template) continue; // les templates ne sont pas des machines
        const running = vm.status === 'running';
        const tags = [...new Set(vm.tags ?? [])].filter((x) => x.length > 0);
        if (tags.length === 0) {
          untagged += 1;
          if (running) untaggedRunning += 1;
          continue;
        }
        for (const tag of tags) {
          const row = map.get(tag) ?? { tag, total: 0, running: 0 };
          row.total += 1;
          if (running) row.running += 1;
          map.set(tag, row);
        }
      }
    }
    const out = [...map.values()].sort((a, b) => a.tag.localeCompare(b.tag));
    if (untagged > 0) out.push({ tag: '', total: untagged, running: untaggedRunning });
    return out;
  }, [data, scopeIds]);

  if (rows === null) return <p className="p-3 text-sm text-muted-foreground">…</p>;
  if (rows.length === 0) {
    return <p className="p-3 text-sm text-muted-foreground">{t('overview.vmsByTag.empty')}</p>;
  }
  return (
    <div className="p-3">
      <table className="w-full text-xs">
        <thead>
          <tr className="text-left text-[10px] uppercase tracking-wide text-muted-foreground">
            <th className="pb-1 pr-2 font-medium">{t('overview.vmsByTag.colTag')}</th>
            <th className="pb-1 pr-2 text-right font-medium">{t('overview.vmsByTag.colRunning')}</th>
            <th className="pb-1 text-right font-medium">{t('overview.vmsByTag.colTotal')}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.tag || '__untagged'} className="border-t border-border/60">
              <td className="py-1 pr-2">
                {r.tag ? (
                  <span className="rounded bg-secondary px-1.5 py-0.5 font-medium">{r.tag}</span>
                ) : (
                  <span className="text-muted-foreground">{t('overview.vmsByTag.untagged')}</span>
                )}
              </td>
              <td className="py-1 pr-2 text-right tabular-nums text-ok">{r.running}</td>
              <td className="py-1 text-right tabular-nums">{r.total}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}