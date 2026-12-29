import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { WhatIfSynthesisRow } from '@prox4u/shared';
import { fetchWhatIfSynthesis } from '../../../core/api/apiClient';
import { Badge } from '../../../components/ui/badge';
import { CollapsibleSection } from '../../../components/ui/collapsible-section';
import { RTO_TONE, fmtRpo } from './resilience-section';

/**
 * 61 WIF-F3 (plan 61) — vue « Synthèse » tous clusters : une ligne par
 * endpoint (top SPOF, VMs critiques exposées, pire verdict PRA, RTO/RPO max),
 * triée critiques desc (modèle pur shared `sortWhatIfSynthesis`). Zéro appel
 * PVE supplémentaire (caches serveurs). Clic ligne → drill-down du cluster.
 */
export function SynthesisSection({ onOpenCluster, labels }: { onOpenCluster: (epId: string) => void; labels: { expand: string; collapse: string } }) {
  const { t } = useTranslation();
  const [rows, setRows] = useState<WhatIfSynthesisRow[]>([]);

  const load = useCallback(async () => {
    try {
      setRows((await fetchWhatIfSynthesis('all')).rows);
    } catch {
      setRows([]);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <CollapsibleSection title={t('whatif.synthesis.title')} count={rows.length} labels={labels} defaultOpen={true}>
      {rows.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t('whatif.synthesis.empty')}</p>
      ) : (
        <table className="mt-1 w-full text-xs">
          <thead>
            <tr className="text-left text-[11px] text-muted-foreground">
              <th className="py-1 pr-2 font-medium">{t('whatif.synthesis.col.cluster')}</th>
              <th className="py-1 pr-2 font-medium">{t('whatif.synthesis.col.spof')}</th>
              <th className="py-1 pr-2 font-medium">{t('whatif.synthesis.col.critical')}</th>
              <th className="py-1 pr-2 font-medium">{t('whatif.synthesis.col.verdict')}</th>
              <th className="py-1 font-medium">{t('whatif.synthesis.col.rto')}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.endpointId} className="cursor-pointer border-t hover:bg-accent/50" onClick={() => onOpenCluster(r.endpointId)}>
                <td className="py-1.5 pr-2 font-medium">{r.endpointId}</td>
                <td className="py-1.5 pr-2 text-[11px] text-muted-foreground">
                  {r.topSpof.length === 0
                    ? '—'
                    : r.topSpof.map((s) => `${s.element} (${s.spofScore.toFixed(1)})`).join(' · ')}
                </td>
                <td className="py-1.5 pr-2">
                  {r.criticalExposed > 0 ? <Badge tone="crit">{r.criticalExposed}</Badge> : <span className="text-muted-foreground">0</span>}
                </td>
                <td className="py-1.5 pr-2">
                  <Badge tone={r.verdict === 'no' ? 'crit' : r.verdict === 'partial' ? 'warn' : r.verdict === 'absorbed' ? 'ok' : 'default'}>
                    {t(`whatif.absorption.verdict.${r.verdict}`)}
                  </Badge>
                </td>
                <td className="py-1.5">
                  <span className="text-[11px] text-muted-foreground">
                    RTO <Badge tone={RTO_TONE[r.rtoMax]}>{t(`whatif.resilience.rto.${r.rtoMax}`)}</Badge> · RPO {fmtRpo(r.rpoMaxHours, t)}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </CollapsibleSection>
  );
}