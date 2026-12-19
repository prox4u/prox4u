import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Wrench } from 'lucide-react';
import type { EndpointSnapshot, NodeHealth, Severity } from '@prox4u/shared';
import type { OvercommitConfig } from '@prox4u/shared';
import { buildNodeMatrixModel, isNodeInMaintenance, usageSeverity } from '@prox4u/shared';
import { useOvercommitConfig } from '../../../core/data/use-endpoint';
import { useWidgetSetting } from '../../../core/widgets/use-widget-setting';

/**
 * Carte de chaleur des nœuds (plan 24 — OVW-C C3) : une TUILE par nœud, groupée
 * par cluster (sections avec en-tête : pastille santé + nom + n/total), teinte =
 * PIRE sévérité tous facteurs (D1 : hors ligne crit, maintenance warn D3, sinon
 * pire des sévérités d'usage CPU/RAM/disque via usageSeverity/overcommit.json),
 * métrique affichée au choix de l'utilisateur (CPU/RAM/disque — PERSISTÉE via
 * useWidgetSetting), survol = détail complet, clic = page nœud. Lisible à 100+
 * nœuds : tuiles fixes en flex-wrap + conteneur scrollable (aucune géographie).
 *
 * Widget NOUVEAU add-only (D2) : la matrice et les cartes ep-<id> gardent leur
 * comportement actuel (G3 inclus) — aucun remplacement codé. Réemploie le
 * regroupement shared `buildNodeMatrixModel` (plan 23) — zéro nouveau module.
 */

export type HeatmapMetric = 'cpu' | 'ram' | 'disk';

const TONE_RANK: Record<Severity, number> = { ok: 0, warn: 1, crit: 2 };

/**
 * Teinte d'une tuile (helper PUR, testé) : hors ligne → crit ; maintenance →
 * warn (état volontaire, D3) ; sinon pire sévérité d'usage CPU/RAM/disque.
 */
export function heatmapTone(node: NodeHealth, config: OvercommitConfig): Severity {
  if (!node.online) return 'crit';
  if (isNodeInMaintenance(node)) return 'warn';
  const sevs: Severity[] = [
    usageSeverity(node.cpuPct, config),
    usageSeverity(node.ramPct, config),
    usageSeverity(node.diskPct, config),
  ];
  return sevs.reduce((worst, s) => (TONE_RANK[s] > TONE_RANK[worst] ? s : worst), 'ok' as Severity);
}

/** Classes Tailwind STATIQUES (le JIT ne génère pas les classes dynamiques). */
const TILE_BG: Record<Severity, string> = {
  ok: 'border-ok/30 bg-ok/10',
  warn: 'border-warn/40 bg-warn/15',
  crit: 'border-crit/50 bg-crit/15',
};
const VALUE_CLS: Record<Severity, string> = { ok: 'text-ok', warn: 'text-warn', crit: 'text-crit' };
const HEALTH_DOT: Record<Severity, string> = { ok: 'bg-ok', warn: 'bg-warn', crit: 'bg-crit' };

export function NodesHeatmapBody({ eps }: { eps: EndpointSnapshot[] }) {
  const { t } = useTranslation();
  const config = useOvercommitConfig();

  // Métrique affichée : persistée par carte (G1) ; valeur inconnue/corrompue → cpu.
  const [metricRaw, setMetric] = useWidgetSetting<HeatmapMetric>('overviewV5', 'nodes-heatmap', 'metric', 'cpu');
  const metric: HeatmapMetric = metricRaw === 'ram' || metricRaw === 'disk' ? metricRaw : 'cpu';

  // Regroupement/agrégats réemployés du plan 23 (sans filtre ni tri : vue complète).
  const model = useMemo(() => buildNodeMatrixModel(eps), [eps]);

  const metricValue = (node: NodeHealth) =>
    metric === 'cpu' ? node.cpuPct : metric === 'ram' ? node.ramPct : node.diskPct;

  if (model.groups.length === 0) {
    return (
      <div className="flex h-full items-center justify-center px-4 text-center text-xs text-muted-foreground">
        {t('overview.nodesMatrix.none')}
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col">
      {/* Sélecteur de métrique affichée (persisté). */}
      <div className="flex shrink-0 items-center gap-1.5 border-b px-3 py-2">
        <span className="mr-1 text-[11px] text-muted-foreground">{t('overview.nodesHeatmap.metric')}</span>
        {(['cpu', 'ram', 'disk'] as const).map((k) => (
          <button
            key={k}
            type="button"
            aria-pressed={metric === k}
            onClick={() => setMetric(k)}
            className={`h-6 rounded-md border px-2 text-[11px] font-medium transition-colors ${
              metric === k
                ? 'border-primary/40 bg-primary/10 text-primary'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            {k === 'cpu' ? 'CPU' : k === 'ram' ? 'RAM' : t('metrics.disk')}
          </button>
        ))}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {model.groups.map((group) => (
          <div key={group.endpointId} className="mb-3 last:mb-0">
            {/* En-tête de section cluster (allégé — pas de repli : c'est le rôle de la matrice). */}
            <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-medium">
              <span className={`h-2 w-2 shrink-0 rounded-full ${HEALTH_DOT[group.health]}`} aria-hidden />
              <span className="truncate">{group.endpointName}</span>
              <span className="shrink-0 tabular-nums text-muted-foreground">
                {group.onlineCount}/{group.totalCount}
              </span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {group.rows.map(({ node, vmsRunning, vmsTotal }) => {
                const tone = heatmapTone(node, config);
                const maint = isNodeInMaintenance(node);
                const pct = metricValue(node);
                const fmt = (v: number) => (node.online ? `${v.toFixed(0)} %` : '—');
                const detail = [
                  node.node,
                  node.online ? t('nodes.online') : t('nodes.offline'),
                  maint ? t('nodes.maintenance') : null,
                  `CPU ${fmt(node.cpuPct)}`,
                  `RAM ${fmt(node.ramPct)}`,
                  `${t('metrics.disk')} ${fmt(node.diskPct)}`,
                  `VMs ${vmsRunning}/${vmsTotal}`,
                ]
                  .filter(Boolean)
                  .join(' · ');
                return (
                  <Link
                    key={node.node}
                    to={`/e/${encodeURIComponent(group.endpointId)}/n/${encodeURIComponent(node.node)}`}
                    title={detail}
                    aria-label={detail}
                    className={`w-[76px] shrink-0 rounded-md border px-1.5 py-1 transition hover:brightness-125 ${TILE_BG[tone]}`}
                  >
                    <span className="flex items-center gap-1 text-[10px] font-medium text-foreground">
                      <span className="truncate">{node.node}</span>
                      {maint && <Wrench className="h-2.5 w-2.5 shrink-0 text-warn" aria-hidden />}
                    </span>
                    <span className={`block text-[11px] tabular-nums ${VALUE_CLS[tone]}`}>
                      {node.online ? `${pct.toFixed(0)} %` : '—'}
                    </span>
                  </Link>
                );
              })}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}