import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, OctagonAlert } from 'lucide-react';
import type { AlertSeverityFilter, EndpointSnapshot } from '@prox4u/shared';
import { buildAlertGroups } from '@prox4u/shared';
import { Badge } from '../../../components/ui/badge';
import { Select } from '../../../components/ui/input';
import { useWidgetSetting } from '../../../core/widgets/use-widget-setting';

/**
 * Corps d'alertes de la Vue d'ensemble (plan 25 — OVW-C C4) : GROUPES par
 * cluster REPLIABLES avec compteurs (badges crit/warn dans l'en-tête), filtre
 * sévérité (segment Toutes/Crit/Warn avec compteurs globaux) + filtre cluster
 * (sélecteur dans le périmètre global), limite de 5 alertes par groupe avec
 * « Voir tout (N) » vers la page timeline, tri crit > warn puis id (l'alerte ne
 * porte pas d'horodatage — D1 plan 25). Filtres + état replié PERSISTÉS
 * (useWidgetSetting, G1 ; CSV ≤ 128 car. — dégradation gracieuse comme C2).
 *
 * Widget ADD-ONLY : même spec catalogue `alerts`, v1–v4 gelées (la v4 a sa
 * propre copie du corps, intacte). Modèle pur : shared `buildAlertGroups`.
 */

const SEV_FILTERS: AlertSeverityFilter[] = ['all', 'crit', 'warn'];
/** Limite d'affichage par groupe (D2) — au-delà, « voir tout » mène à la timeline. */
const MAX_PER_GROUP = 5;

const HEALTH_DOT = { crit: 'bg-crit', warn: 'bg-warn', ok: 'bg-ok' } as const;

export function AlertsGroupsBody({ eps }: { eps: EndpointSnapshot[] }) {
  const { t } = useTranslation();

  // Réglages persistés par carte (G1) ; valeurs inconnues/corrompues → défauts.
  const [sevRaw, setSev] = useWidgetSetting<string>('overviewV5', 'alerts', 'severity', 'all');
  const [clusterRaw, setCluster] = useWidgetSetting<string>('overviewV5', 'alerts', 'cluster', '');
  const [collapsedRaw, setCollapsedRaw] = useWidgetSetting<string>('overviewV5', 'alerts', 'collapsed', '');
  const severity: AlertSeverityFilter = SEV_FILTERS.includes(sevRaw as AlertSeverityFilter) ? (sevRaw as AlertSeverityFilter) : 'all';
  // Cluster persisté hors périmètre courant (changement de scope) → « tous ».
  const cluster = eps.some((e) => e.id === clusterRaw) ? clusterRaw : '';

  const model = useMemo(
    () => buildAlertGroups(eps, { severity, endpointId: cluster || null }),
    [eps, severity, cluster],
  );

  const collapsed = useMemo(
    () => new Set(collapsedRaw.split(',').map((s) => s.trim()).filter(Boolean)),
    [collapsedRaw],
  );
  const toggle = (epId: string) => {
    const next = new Set(collapsed);
    if (next.has(epId)) next.delete(epId);
    else next.add(epId);
    setCollapsedRaw([...next].join(','));
  };

  const scopeTotal = eps.reduce((s, ep) => s + (ep.snapshot?.alerts?.length ?? 0), 0);
  const allCount = model.groups.reduce((s, g) => s + g.totalCount, 0);

  if (scopeTotal === 0) {
    return (
      <div className="flex h-full items-center justify-center p-3">
        <div className="flex items-center gap-2 rounded-lg bg-ok/10 p-3 text-sm text-ok">
          <CheckCircle2 className="h-4 w-4" /> {t('alerts.none')}
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col">
      {/* Barre d'outils : segment sévérité (compteurs globaux) + filtre cluster. */}
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b px-3 py-2">
        {SEV_FILTERS.map((f) => {
          const count = f === 'all' ? allCount : f === 'crit' ? model.critCount : model.warnCount;
          return (
            <button
              key={f}
              type="button"
              aria-pressed={severity === f}
              onClick={() => setSev(f)}
              className={`h-6 rounded-md border px-2 text-[11px] font-medium transition-colors ${
                severity === f
                  ? 'border-primary/40 bg-primary/10 text-primary'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {f === 'all' ? t('overview.alerts.v2.all') : f === 'crit' ? t('overview.alerts.v2.crit') : t('overview.alerts.v2.warn')}
              <span className="ml-1 tabular-nums opacity-70">({count})</span>
            </button>
          );
        })}
        <Select
          value={cluster}
          onChange={(e) => setCluster(e.target.value)}
          aria-label={t('overview.alerts.v2.clusterAll')}
          className="ml-auto h-6 w-36 text-[11px]"
        >
          <option value="">{t('overview.alerts.v2.clusterAll')}</option>
          {eps.map((ep) => (
            <option key={ep.id} value={ep.id}>
              {ep.name}
            </option>
          ))}
        </Select>
      </div>

      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3">
        {model.groups.length === 0 ? (
          <p className="px-1 text-center text-xs text-muted-foreground">{t('overview.alerts.v2.noMatch')}</p>
        ) : (
          model.groups.map((group) => {
            const isCollapsed = collapsed.has(group.endpointId);
            const shown = group.alerts.slice(0, MAX_PER_GROUP);
            const hidden = group.alerts.length - shown.length;
            return (
              <div key={group.endpointId} className="rounded-lg border">
                <button
                  type="button"
                  onClick={() => toggle(group.endpointId)}
                  aria-expanded={!isCollapsed}
                  aria-label={t('overview.alerts.v2.collapse', { name: group.endpointName })}
                  className="flex w-full items-center gap-2 overflow-hidden px-2.5 py-1.5 text-left text-xs font-medium hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  {isCollapsed ? (
                    <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
                  ) : (
                    <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
                  )}
                  <span className={`h-2 w-2 shrink-0 rounded-full ${HEALTH_DOT[group.health]}`} aria-hidden />
                  <span className="min-w-0 flex-1 truncate">{group.endpointName}</span>
                  {group.critCount > 0 && (
                    <Badge tone="crit" className="shrink-0" title={t('overview.alerts.v2.critBadge', { count: group.critCount })}>
                      {group.critCount}
                    </Badge>
                  )}
                  {group.warnCount > 0 && (
                    <Badge tone="warn" className="shrink-0" title={t('overview.alerts.v2.warnBadge', { count: group.warnCount })}>
                      {group.warnCount}
                    </Badge>
                  )}
                </button>
                {!isCollapsed && (
                  <ul className="space-y-1.5 px-2.5 pb-2">
                    {shown.map((a) => (
                      <li
                        key={a.id}
                        className={`flex items-start gap-2 rounded-lg border p-2 text-xs ${
                          a.severity === 'crit' ? 'border-crit/30 bg-crit/10 text-crit' : 'border-warn/30 bg-warn/10 text-warn'
                        }`}
                      >
                        {a.severity === 'crit' ? (
                          <OctagonAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
                        ) : (
                          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
                        )}
                        <span>{t(a.messageKey, a.params)}</span>
                      </li>
                    ))}
                    {hidden > 0 && (
                      <li>
                        <Link
                          to="/timeline"
                          className="inline-flex items-center gap-1 px-1 text-[11px] font-medium text-primary hover:underline"
                        >
                          {t('overview.alerts.v2.showAll', { count: group.alerts.length })}
                        </Link>
                      </li>
                    )}
                  </ul>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}