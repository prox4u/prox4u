import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { vmLink, type ResilienceResponse, type ResilienceRtoCategory, type VmResilienceRow } from '@prox4u/shared';
import { fetchWhatIfResilience } from '../../../core/api/apiClient';
import { Badge } from '../../../components/ui/badge';
import { CollapsibleSection } from '../../../components/ui/collapsible-section';
import { SortableHead, toggleSort, type SortState } from '../../../components/ui/sortable-head';

/**
 * WIF-C (plan 45, Phase 5) — section « Résilience RTO/RPO » de la page What-if.
 *
 * Lecture seule : joint côté serveur (GET /api/whatif/resilience) l'état de
 * backup (cache 15 min), la collecte whatif (HA + interfaces, cache 5 min), la
 * réplication et les sites de l'endpoint — ZÉRO nouvel appel PVE. Affiche :
 * - un bandeau AGRÉGAT PAR SITE (D4) : VMs, RPO fini max, VMs sans RPO finie,
 *   VMs à risque, comptages par catégorie RTO ;
 * - une table PAR VM triable : RPO (heures + source), RTO (catégorie de
 *   mécanisme — pas de minutes inventées) et drapeaux de protection manquante.
 *
 * Rationale RPO/RTO : voir `packages/shared/src/resilience.ts` (modèle pur).
 */

type ResSortKey = 'vm' | 'node' | 'site' | 'rpo' | 'rto' | 'flags';

/** Ordre de gravité des catégories RTO (pour le tri). */
const RTO_ORDER: Record<ResilienceRtoCategory, number> = { relocate: 0, restart: 1, restore: 2, unknown: 3 };
/** Exporté (OVW-D plan 49) : réutilisé par la carte « Résilience » (même tonalité). */
export const RTO_TONE: Record<ResilienceRtoCategory, 'ok' | 'warn' | 'crit' | 'default'> = {
  relocate: 'ok',
  restart: 'warn',
  restore: 'crit',
  unknown: 'default',
};

/** Formatage lisible d'un RPO en heures (null = sentinelle ∞ « jamais »).
 *  Exporté (OVW-D plan 49) : réutilisé par la carte « Résilience » de la Vue
 *  d'ensemble — même formatage que la section What-if (source unique). */
export function fmtRpo(h: number | null, t: (k: string) => string): string {
  if (h == null) return t('whatif.resilience.rpoNever');
  if (h < 1) return `${Math.max(1, Math.round(h * 60))} min`;
  if (h < 48) return `${h < 10 ? h.toFixed(1) : Math.round(h)} h`;
  return `${(h / 24).toFixed(1)} j`;
}

export function ResilienceSection({ endpoint, refreshSignal = 0, labels }: { endpoint: string | null; refreshSignal?: number; labels: { expand: string; collapse: string } }) {
  const { t } = useTranslation();
  const [data, setData] = useState<ResilienceResponse | null>(null);
  const [sort, setSort] = useState<SortState<ResSortKey> | null>(null);

  const load = useCallback(
    async (refresh = false) => {
      if (!endpoint) {
        setData(null);
        return;
      }
      try {
        setData(await fetchWhatIfResilience(endpoint, refresh));
      } catch {
        // Échec silencieux (pattern backups-overview) : la section reste vide.
        setData(null);
      }
    },
    [endpoint],
  );

  // Chargement au montage / changement d'endpoint (sans refresh forcé).
  useEffect(() => {
    void load();
  }, [load]);

  // Signal de refresh global de la page (`refreshAll`) → rechargement refresh=1.
  const prevSignal = useRef(refreshSignal);
  useEffect(() => {
    if (prevSignal.current !== refreshSignal) {
      prevSignal.current = refreshSignal;
      void load(true);
    }
  }, [refreshSignal, load]);

  const sorted = useMemo(() => {
    if (data == null) return [];
    const rows = [...data.rows];
    if (sort == null) return rows;
    const cmp = (a: VmResilienceRow, b: VmResilienceRow): number => {
      if (sort.key === 'vm') return a.name.localeCompare(b.name) || a.vmid - b.vmid;
      if (sort.key === 'node') return a.node.localeCompare(b.node) || a.vmid - b.vmid;
      if (sort.key === 'site') return (a.site ?? '').localeCompare(b.site ?? '') || a.vmid - b.vmid;
      if (sort.key === 'rpo') {
        // null (∞) = pire : en ascendant il finit toujours en dernier.
        const av = a.rpoHours ?? Number.POSITIVE_INFINITY;
        const bv = b.rpoHours ?? Number.POSITIVE_INFINITY;
        return av - bv || a.vmid - b.vmid;
      }
      if (sort.key === 'rto') return RTO_ORDER[a.rto] - RTO_ORDER[b.rto] || a.vmid - b.vmid;
      return a.flags.length - b.flags.length || a.vmid - b.vmid;
    };
    const r = rows.sort(cmp);
    return sort.dir === 'asc' ? r : r.reverse();
  }, [data, sort]);

  if (endpoint == null) return null;

  const onSort = (key: ResSortKey) => setSort((s) => toggleSort(s ?? { key: 'vm', dir: 'asc' }, key, 'asc'));

  return (
    <CollapsibleSection
      title={t('whatif.resilience.title')}
      count={data?.rows.length ?? 0}
      labels={labels}
      defaultOpen={false}
    >
      <p className="mb-3 max-w-3xl text-xs leading-relaxed text-muted-foreground">{t('whatif.resilience.hint')}</p>

      {/* --- Bandeau agrégat par site (D4) ------------------------------------ */}
      {data != null && data.sites.length > 0 && (
        <div className="mb-3 flex flex-wrap gap-2">
          {data.sites.map((s) => (
            <div key={s.site ?? '__none'} className="min-w-[220px] rounded-lg border bg-muted/20 px-3 py-2 text-xs">
              <div className="font-semibold">{s.site ?? t('whatif.resilience.noSite')}</div>
              <div className="mt-1 grid grid-cols-2 gap-x-4 gap-y-0.5 text-muted-foreground">
                <span>
                  {t('whatif.resilience.summary.vms')}: <span className="font-medium text-foreground">{s.vmCount}</span>
                </span>
                <span>
                  {t('whatif.resilience.summary.maxRpo')}: <span className="font-medium text-foreground">{fmtRpo(s.maxRpoHours, t)}</span>
                </span>
                <span>
                  {t('whatif.resilience.summary.noRpo')}: <span className={`font-medium ${s.noRpoCount > 0 ? 'text-crit' : 'text-foreground'}`}>{s.noRpoCount}</span>
                </span>
                <span>
                  {t('whatif.resilience.summary.atRisk')}: <span className={`font-medium ${s.atRiskCount > 0 ? 'text-warn' : 'text-foreground'}`}>{s.atRiskCount}</span>
                </span>
              </div>
              <div className="mt-1.5 flex flex-wrap gap-1">
                {(['relocate', 'restart', 'restore', 'unknown'] as const).map(
                  (k) =>
                    s.rtoCounts[k] > 0 && (
                      <Badge key={k} tone={RTO_TONE[k]}>
                        {t(`whatif.resilience.rto.${k}`)} · {s.rtoCounts[k]}
                      </Badge>
                    ),
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* --- Table par VM (triable) -------------------------------------------- */}
      {sorted.length > 0 && (
        <div className="overflow-x-auto rounded-xl border">
          <table className="w-full text-xs">
            <thead className="border-b bg-muted/30 text-left">
              <tr>
                <SortableHead scope="col" label={t('whatif.resilience.col.vm')} sortKey="vm" sort={sort} onSort={onSort} />
                <SortableHead scope="col" label={t('whatif.resilience.col.node')} sortKey="node" sort={sort} onSort={onSort} />
                <SortableHead scope="col" label={t('whatif.resilience.col.site')} sortKey="site" sort={sort} onSort={onSort} />
                <SortableHead scope="col" label={t('whatif.resilience.col.rpo')} sortKey="rpo" sort={sort} onSort={onSort} />
                <SortableHead scope="col" label={t('whatif.resilience.col.rto')} sortKey="rto" sort={sort} onSort={onSort} />
                <SortableHead scope="col" label={t('whatif.resilience.col.flags')} sortKey="flags" sort={sort} onSort={onSort} />
              </tr>
            </thead>
            <tbody>
              {sorted.map((r) => (
                <tr key={r.vmid} className="border-b last:border-0 hover:bg-muted/20">
                  <td className="px-3 py-1.5 font-medium">
                    <a
                      href={vmLink({ endpointId: endpoint, vmid: r.vmid })}
                      className="text-primary hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    >
                      {r.name} <span className="text-muted-foreground">({r.vmid})</span>
                    </a>
                  </td>
                  <td className="px-3 py-1.5 text-muted-foreground">{r.node}</td>
                  <td className="px-3 py-1.5 text-muted-foreground">{r.site ?? t('whatif.resilience.noSite')}</td>
                  <td className="px-3 py-1.5 tabular-nums">
                    <span className={r.rpoHours == null ? 'font-medium text-crit' : ''}>{fmtRpo(r.rpoHours, t)}</span>
                    {r.rpoSource !== 'none' && (
                      <span className="ml-1 text-[10px] text-muted-foreground">({t(`whatif.resilience.source.${r.rpoSource}`)})</span>
                    )}
                  </td>
                  <td className="px-3 py-1.5">
                    <Badge tone={RTO_TONE[r.rto]}>{t(`whatif.resilience.rto.${r.rto}`)}</Badge>
                  </td>
                  <td className="px-3 py-1.5">
                    <span className="flex flex-wrap gap-1">
                      {r.flags.map((f) => (
                        <Badge key={f} tone={f === 'no-backup' ? 'crit' : 'warn'}>
                          {t(`whatif.resilience.flag.${f}`)}
                        </Badge>
                      ))}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {data != null && data.rows.length === 0 && (
        <div className="rounded-xl border border-dashed p-4 text-center text-xs text-muted-foreground">{t('whatif.resilience.empty')}</div>
      )}
    </CollapsibleSection>
  );
}