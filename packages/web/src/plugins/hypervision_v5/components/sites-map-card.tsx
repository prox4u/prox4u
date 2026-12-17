import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { buildSitesMap } from '@prox4u/shared';
import type { MultiDashboardSnapshot, SitesMapHealth, SitesMapSite } from '@prox4u/shared';
import { Badge } from '../../../components/ui/badge';

/** Classes de teinte par santé de site (bordure + fond — pattern pra-panel). */
const HEALTH_BOX: Record<SitesMapHealth, string> = {
  ok: 'border-ok/40 bg-ok/5',
  warn: 'border-warn/40 bg-warn/5',
  crit: 'border-crit/40 bg-crit/5',
};

/** Couleur du point d'état par santé (légende + dots nœuds). */
const HEALTH_DOT: Record<SitesMapHealth, string> = {
  ok: 'bg-ok',
  warn: 'bg-warn',
  crit: 'bg-crit',
};

const PRA_SEV_TONE = { ok: 'ok', warn: 'warn', crit: 'crit', na: 'default' } as const;

/**
 * G10 (GitHub #67) — CARTE DES SITES, option (a) SCHÉMATIQUE :
 * fond SVG (trame de points) + blocs sites en grille déterministe (ordre du
 * modèle = tri siteId). Zéro géocodage/GPS — positions fixes.
 *
 * Couleur du bloc = santé des nœuds (buildSitesMap) ; badge = absorption PRA ;
 * clic (si endpoint d'origine connu) → détail endpoint `/e/:endpointId`.
 * Données 100 % snapshot WS (`multi.globalPra` + `multi.endpoints`) — zéro API.
 */
export function SitesMapBody({ multi }: { multi: MultiDashboardSnapshot | null }) {
  const { t } = useTranslation();
  const model = useMemo(
    () => buildSitesMap(multi?.globalPra ?? null, multi?.endpoints ?? null),
    [multi],
  );

  if (model.sites.length === 0) {
    return (
      <div className="flex h-full items-center justify-center p-3">
        <p className="max-w-md text-center text-sm text-muted-foreground">{t('overview.sitesMap.empty')}</p>
      </div>
    );
  }

  return (
    <div className="relative h-full overflow-y-auto">
      {/* Fond schématique : trame de points (décoratif — pas de géographie). */}
      <svg className="pointer-events-none absolute inset-0 h-full w-full" aria-hidden="true">
        <defs>
          <pattern id="sites-map-dots" width="22" height="22" patternUnits="userSpaceOnUse">
            <circle cx="1.5" cy="1.5" r="1.1" className="fill-muted-foreground/15" />
          </pattern>
        </defs>
        <rect width="100%" height="100%" fill="url(#sites-map-dots)" />
      </svg>

      <div className="relative space-y-3 p-3">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
          {model.sites.map((s) => (
            <SiteBlock key={s.siteId} site={s} />
          ))}
        </div>

        {/* Légende */}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-muted-foreground">
          <span className="font-medium">{t('overview.sitesMap.legend')}</span>
          {(['ok', 'warn', 'crit'] as const).map((h) => (
            <span key={h} className="inline-flex items-center gap-1.5">
              <span className={`h-2 w-2 rounded-full ${HEALTH_DOT[h]}`} />
              {h === 'ok' ? t('overview.sitesMap.legendOk') : h === 'warn' ? t('overview.sitesMap.legendWarn') : t('overview.sitesMap.legendCrit')}
            </span>
          ))}
        </div>

        {/* Filet de sécurité : nœuds non mappés dans un site. */}
        {model.unmappedNodes.length > 0 && (
          <div className="rounded-lg border border-warn/30 bg-warn/10 p-2 text-xs text-warn">
            {t('overview.sitesMap.unmapped', { nodes: model.unmappedNodes.join(', ') })}
          </div>
        )}
      </div>
    </div>
  );
}

/** Bloc d'un site : santé (couleur), nœuds (dots), absorption PRA, clic → endpoint. */
function SiteBlock({ site }: { site: SitesMapSite }) {
  const { t } = useTranslation();
  const inner = (
    <>
      {/* Ligne 1 : point de santé + nom (retour à la ligne) + badge absorption. */}
      <div className="mb-1 flex items-start justify-between gap-2">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className={`mt-0.5 h-2.5 w-2.5 shrink-0 rounded-full ${HEALTH_DOT[site.health]}`} />
          <span className="min-w-0 break-words text-sm font-semibold leading-tight" title={site.siteName}>
            {site.siteName}
          </span>
        </span>
        <span className="shrink-0">
          <Badge tone={PRA_SEV_TONE[site.praSeverity]} title={t('pra.pctLabel')}>
            {site.absorptionPct === null
              ? '—'
              : site.absorptionPct >= 999
                ? t('pra.impossible')
                : `${Math.round(site.absorptionPct)} %`}
          </Badge>
        </span>
      </div>
      {/* Ligne 2 : puce endpoint + dots nœuds + comptage en ligne. */}
      <div className="flex flex-wrap items-center gap-1.5">
        {site.endpointId && (
          <span className="rounded bg-secondary px-1 py-0.5 text-[10px] font-medium text-muted-foreground">
            {site.endpointId}
          </span>
        )}
        {site.nodes.map((n) => (
          <span
            key={`${n.endpointId ?? ''}/${n.name}`}
            className={`h-2 w-2 rounded-full ${
              n.online === true ? 'bg-ok' : n.online === false ? 'bg-crit' : 'bg-muted-foreground/40'
            }`}
            title={`${n.name} — ${n.online === true ? t('overview.sitesMap.legendOk') : n.online === false ? t('overview.sitesMap.legendCrit') : t('overview.sitesMap.unknownNode')}`}
          />
        ))}
        <span className="text-[11px] text-muted-foreground">
          {t('overview.sitesMap.nodesOnline', { online: site.onlineCount, total: site.nodes.length })}
        </span>
      </div>
      {site.knownCount < site.nodes.length && (
        <div className="mt-0.5 text-[10px] text-muted-foreground">{t('overview.sitesMap.unknownNode')}</div>
      )}
    </>
  );

  const cls = `block rounded-lg border p-2.5 transition-colors ${HEALTH_BOX[site.health]}${
    site.endpointId ? ' hover:brightness-110' : ''
  }`;

  return site.endpointId ? (
    <Link to={`/e/${site.endpointId}`} className={cls} title={t('overview.sitesMap.openEndpoint')} aria-label={`${site.siteName} — ${t('overview.sitesMap.openEndpoint')}`}>
      {inner}
    </Link>
  ) : (
    <div className={cls}>{inner}</div>
  );
}

/**
 * Résumé pour le badge `extra` du widget (overview) : sites hors ligne /
 * partiels / tous opérationnels. Pur — réutilisé par la grille v4.
 */
export function sitesMapSummary(
  multi: MultiDashboardSnapshot | null | undefined,
): { total: number; warn: number; crit: number } {
  const model = buildSitesMap(multi?.globalPra ?? null, multi?.endpoints ?? null);
  return {
    total: model.sites.length,
    warn: model.sites.filter((s) => s.health === 'warn').length,
    crit: model.sites.filter((s) => s.health === 'crit').length,
  };
}