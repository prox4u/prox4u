import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { buildSitesMapAligned } from '@prox4u/shared';
import type {
  EndpointMeta,
  EndpointSnapshot,
  PraReport,
  SeverityOrNa,
  SitesMapBuilding,
  SitesMapHealth,
  SitesMapModelAligned,
  SitesMapNode,
  SitesMapRoom,
  SitesMapSiteAligned,
} from '@prox4u/shared';
import { Badge } from '../../../components/ui/badge';

/**
 * Plan 22 (22.2) — CARTE DES SITES alignée sur le modèle plan 21 :
 * hiérarchie **cluster → site → bâtiment → salle → nœud** (option 1 : blocs
 * imbriqués étiquetés), avec UN BLOC SÉPARÉ PAR CLUSTER, une BOX PAR SALLE
 * contenant le(s) nœud(s), les badges PRA (cluster / site / bâtiment) et le
 * risque corrélé (site/bâtiment partagés entre clusters — décision D2 : badge
 * + ligne de synthèse).
 *
 * Add-only : la carte conserve son fond schématique (trame de points), sa
 * légende et ses chips « non mappés ». La v4 gelée a sa PROPRE copie de ce
 * composant (elle continue d'utiliser `buildSitesMap`) — celle-ci consomme
 * `buildSitesMapAligned` et suit le périmètre global (D1 : `scopedEps`).
 * Données 100 % snapshot WS (topologie `endpointMeta` + `globalPra`) — zéro API.
 */

/** Classes de teinte par santé (bordure + fond — pattern pra-panel). */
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

/** Point d'état d'un nœud (online résolu). */
function nodeDot(n: SitesMapNode): string {
  return n.online === true ? 'bg-ok' : n.online === false ? 'bg-crit' : 'bg-muted-foreground/40';
}

/** Badge d'absorption PRA (% ou sentinelles), ton = sévérité. */
function PraBadge({ pct, severity, label }: { pct: number | null; severity: SeverityOrNa; label?: string }) {
  const { t } = useTranslation();
  return (
    <Badge tone={PRA_SEV_TONE[severity]} title={label ?? t('pra.pctLabel')}>
      {pct === null ? '—' : pct >= 999 ? t('pra.impossible') : `${Math.round(pct)} %`}
    </Badge>
  );
}

/** Badge « partagé » (risque corrélé) — infobulle listant les autres endpoints. */
function SharedBadge({ sharedWith }: { sharedWith: string[] }) {
  const { t } = useTranslation();
  if (sharedWith.length === 0) return null;
  return (
    <Badge tone="warn" title={t('overview.sitesMap.v2.sharedWith', { ids: sharedWith.join(', ') })}>
      {t('overview.sitesMap.v2.shared')}
    </Badge>
  );
}

/** Tuile nœud : pastille santé + nom, clic → page nœud. */
function NodeTile({ endpointId, node }: { endpointId: string; node: SitesMapNode }) {
  const { t } = useTranslation();
  const state = node.online === true ? t('overview.sitesMap.legendOk') : node.online === false ? t('overview.sitesMap.legendCrit') : t('overview.sitesMap.unknownNode');
  const inner = (
    <>
      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${nodeDot(node)}`} />
      <span className="truncate">{node.name}</span>
    </>
  );
  const cls = 'flex items-center gap-1.5 rounded border border-border px-1.5 py-1 text-[11px] transition-colors hover:bg-secondary';
  return endpointId ? (
    <Link to={`/e/${encodeURIComponent(endpointId)}/n/${encodeURIComponent(node.name)}`} title={`${node.name} — ${state}`} className={cls}>
      {inner}
    </Link>
  ) : (
    <span className={cls} title={`${node.name} — ${state}`}>
      {inner}
    </span>
  );
}

/** Box SALLE : libellé salle + le(s) nœud(s) à l'intérieur (exigence utilisateur). */
function RoomBox({ endpointId, room }: { endpointId: string; room: SitesMapRoom }) {
  return (
    <div className={`rounded border p-1.5 ${HEALTH_BOX[room.health]}`}>
      <div className="mb-1 flex items-center gap-1.5 text-[10px] font-medium text-muted-foreground">
        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${HEALTH_DOT[room.health]}`} />
        <span className="truncate">{room.salle || '—'}</span>
        <span className="shrink-0 tabular-nums">
          {room.onlineCount}/{room.nodes.length}
        </span>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {room.nodes.map((n) => (
          <NodeTile key={`${endpointId}/${n.name}`} endpointId={endpointId} node={n} />
        ))}
      </div>
    </div>
  );
}

/** Sous-conteneur BÂTIMENT : repliable, absorption PRA + risque corrélé, salles dedans. */
function BuildingBox({ endpointId, building }: { endpointId: string; building: SitesMapBuilding }) {
  return (
    <details open className={`rounded border p-1.5 ${HEALTH_BOX[building.health]}`}>
      <summary className="flex cursor-pointer list-none items-center gap-1.5 text-[11px] font-medium [&::-webkit-details-marker]:hidden">
        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${HEALTH_DOT[building.health]}`} />
        <span className="min-w-0 truncate">{building.batiment}</span>
        <span className="shrink-0 tabular-nums text-muted-foreground">
          {building.onlineCount}/{building.nodes.length}
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-1">
          <SharedBadge sharedWith={building.sharedWith} />
          <PraBadge pct={building.absorptionPct} severity={building.praSeverity} />
        </span>
      </summary>
      <div className="mt-1.5 space-y-1.5">
        {building.rooms.map((r) => (
          <RoomBox key={`${endpointId}/${building.batiment}/${r.salle}`} endpointId={endpointId} room={r} />
        ))}
      </div>
    </details>
  );
}

/** Bloc SITE : sites en colonnes, bâtiments dedans (ou nœuds plats si pas de topologie). */
function SiteBox({ site }: { site: SitesMapSiteAligned }) {
  const { t } = useTranslation();
  const epId = site.endpointId ?? '';
  return (
    <div className={`rounded-lg border p-2 ${HEALTH_BOX[site.health]}`}>
      <div className="mb-1.5 flex items-center gap-1.5 text-xs font-medium">
        <span className={`h-2 w-2 shrink-0 rounded-full ${HEALTH_DOT[site.health]}`} />
        <span className="min-w-0 truncate" title={site.siteName}>
          {site.siteName}
        </span>
        <span className="shrink-0 tabular-nums text-muted-foreground">
          {site.onlineCount}/{site.knownCount}
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-1">
          <SharedBadge sharedWith={site.sharedWith} />
          <PraBadge pct={site.absorptionPct} severity={site.praSeverity} />
        </span>
      </div>
      {site.buildings.length > 0 ? (
        <div className="space-y-1.5">
          {site.buildings.map((b) => (
            <BuildingBox key={`${epId}/${site.siteName}/${b.batiment}`} endpointId={epId} building={b} />
          ))}
        </div>
      ) : (
        // Repli sans topologie (sites.json) : nœuds en dots + comptage (historique).
        <div className="flex flex-wrap items-center gap-1.5">
          {site.nodes.map((n) => (
            <span
              key={`${n.endpointId ?? ''}/${n.name}`}
              className={`h-2 w-2 rounded-full ${nodeDot(n)}`}
              title={`${n.name} — ${n.online === true ? t('overview.sitesMap.legendOk') : n.online === false ? t('overview.sitesMap.legendCrit') : t('overview.sitesMap.unknownNode')}`}
            />
          ))}
          <span className="text-[11px] text-muted-foreground">
            {t('overview.sitesMap.nodesOnline', { online: site.onlineCount, total: site.nodes.length })}
          </span>
        </div>
      )}
    </div>
  );
}

/** BLOC CLUSTER : conteneur par endpoint (nom, santé agrégée, PRA cluster, clic → détail). */
function ClusterBlock({ ep, sites }: { ep: EndpointSnapshot; sites: SitesMapSiteAligned[] }) {
  const { t } = useTranslation();
  const health: SitesMapHealth = sites.some((s) => s.health === 'crit') ? 'crit' : sites.some((s) => s.health === 'warn') ? 'warn' : 'ok';
  const online = sites.reduce((a, s) => a + s.onlineCount, 0);
  const total = sites.reduce((a, s) => a + s.nodes.length, 0);
  const clusterPra = sites[0]?.clusterPraSeverity ?? 'na';
  // Absorption indicative du cluster = pire bâtiment (agrégat conservateur,
  // cohérent avec l'agrégat site « pire bâtiment » du modèle).
  const worst = Math.max(
    ...sites.flatMap((s) => s.buildings.map((b) => b.absorptionPct ?? -1)),
    ...sites.map((s) => s.absorptionPct ?? -1),
    -1,
  );
  const worstPct = worst >= 0 ? worst : null;
  return (
    <div className={`rounded-xl border p-2.5 ${HEALTH_BOX[health]}`}>
      <Link
        to={`/e/${encodeURIComponent(ep.id)}`}
        className="mb-2 flex items-center gap-2 text-sm font-semibold transition-colors hover:underline"
        title={t('overview.sitesMap.openEndpoint')}
      >
        <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${HEALTH_DOT[health]}`} />
        <span className="min-w-0 truncate">{ep.name}</span>
        <span className="shrink-0 text-[11px] font-normal tabular-nums text-muted-foreground">
          {t('overview.sitesMap.nodesOnline', { online, total })}
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-1">
          <Badge tone={PRA_SEV_TONE[clusterPra]} title={t('pra.perCluster')}>
            {t('pra.perCluster')}
            {worstPct !== null ? ` ${Math.round(worstPct)} %` : ''}
          </Badge>
        </span>
      </Link>
      <div className="grid grid-cols-1 gap-2 md:grid-cols-2 xl:grid-cols-3">
        {sites.map((s) => (
          <SiteBox key={s.siteId} site={s} />
        ))}
      </div>
    </div>
  );
}

/** Ligne de synthèse du risque corrélé (sites/bâtiments partagés — décision D2). */
function SharedSummary({ model }: { model: SitesMapModelAligned }) {
  const { t } = useTranslation();
  if (model.sharedSites.length === 0) return null;
  const list = model.sharedSites.map((f) => `${f.site}/${f.batiment} (${f.endpointIds.join(', ')})`).join(' · ');
  return (
    <div className="rounded-lg border border-warn/30 bg-warn/10 p-2 text-xs text-warn">
      {t('overview.sitesMap.v2.sharedSites', { list })}
    </div>
  );
}

export interface SitesMapBodyProps {
  /** endpoints du PÉRIMÈTRE global (D1) — l'ordre préservé donne l'ordre des blocs cluster */
  eps: EndpointSnapshot[];
  /** métadonnées clusters.json (topologie physique) */
  meta?: Record<string, EndpointMeta> | null;
  /** PRA global cross-endpoints (absorption) */
  pra?: PraReport | null;
}

export function SitesMapBody({ eps, meta, pra }: SitesMapBodyProps) {
  const { t } = useTranslation();
  const model = useMemo(() => buildSitesMapAligned(eps, meta, pra), [eps, meta, pra]);

  if (model.sites.length === 0) {
    return (
      <div className="flex h-full items-center justify-center p-3">
        <p className="max-w-md text-center text-sm text-muted-foreground">{t('overview.sitesMap.empty')}</p>
      </div>
    );
  }

  // Groupement par cluster dans l'ordre `eps` ; sites orphelins (endpointId
  // inconnu) rendus après, sans en-tête cluster.
  const groups = eps
    .map((ep) => ({ ep, sites: model.sites.filter((s) => s.endpointId === ep.id) }))
    .filter((g) => g.sites.length > 0);
  const grouped = new Set(groups.flatMap((g) => g.sites.map((s) => s.siteId)));
  const leftover = model.sites.filter((s) => !grouped.has(s.siteId));

  return (
    <div className="relative h-full overflow-y-auto">
      {/* Fond schématique : trame de points (décoratif — pas de géographie). */}
      <svg className="pointer-events-none absolute inset-0 h-full w-full" aria-hidden="true">
        <defs>
          <pattern id="sites-map-dots-v2" width="22" height="22" patternUnits="userSpaceOnUse">
            <circle cx="1.5" cy="1.5" r="1.1" className="fill-muted-foreground/15" />
          </pattern>
        </defs>
        <rect width="100%" height="100%" fill="url(#sites-map-dots-v2)" />
      </svg>

      <div className="relative space-y-3 p-3">
        {groups.map((g) => (
          <ClusterBlock key={g.ep.id} ep={g.ep} sites={g.sites} />
        ))}
        {leftover.map((s) => (
          <SiteBox key={s.siteId} site={s} />
        ))}

        <SharedSummary model={model} />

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

/**
 * Résumé pour le badge `extra` du widget (overview) : sites hors ligne /
 * partiels / tous opérationnels — calculé sur le modèle ALIGNED (même périmètre
 * que le rendu, décision D1).
 */
export function sitesMapSummary(eps: EndpointSnapshot[], meta?: Record<string, EndpointMeta> | null, pra?: PraReport | null): { total: number; warn: number; crit: number } {
  const model = buildSitesMapAligned(eps, meta, pra);
  return {
    total: model.sites.length,
    warn: model.sites.filter((s) => s.health === 'warn').length,
    crit: model.sites.filter((s) => s.health === 'crit').length,
  };
}