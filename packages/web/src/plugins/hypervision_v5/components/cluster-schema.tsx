import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { buildSitesMapAligned } from '@prox4u/shared';
import type { EndpointMeta, EndpointSnapshot, SitesMapHealth, SitesMapNode } from '@prox4u/shared';

/**
 * Plan 22 (22.3) — SCHÉMA DU CLUSTER (option 3 : diagramme SVG arborescent)
 * pour la page détail cluster : cluster → site → bâtiment → salle → nœud avec
 * connecteurs explicites, enrichi des MÉTRIQUES de l'option 1 (pastille santé,
 * comptes en ligne, absorption PRA). Sur cette page il n'y a qu'UN cluster →
 * la limite de densité de l'option 3 (~30 nœuds) n'est pas critique.
 *
 * Layout SVG MAISON déterministe (colonnes = niveaux, lignes = feuilles,
 * parents centrés sur leurs enfants) — zéro dépendance. Add-only : nouveau
 * widget du catalogue `endpointViewV5`, aucun widget existant retiré.
 */

const COL_W = 168;
const BOX_W = 150;
const BOX_H = 26;
const ROW_H = 34;
const PAD = 10;

/** Largeurs de caractère estimées (police système) pour la troncature adaptative. */
const CHAR_W_LABEL = 6.0; // fontSize 10.5
const CHAR_W_METRIC = 5.2; // fontSize 9

/** Classes Tailwind STATIQUES (le JIT ne génère pas les classes dynamiques). */
const HEALTH_FILL: Record<SitesMapHealth, string> = { ok: 'fill-ok', warn: 'fill-warn', crit: 'fill-crit' };
const HEALTH_BG: Record<SitesMapHealth, string> = { ok: 'bg-ok', warn: 'bg-warn', crit: 'bg-crit' };

/** Nœud d'arbre du schéma (donnée intermédiaire de mise en page). */
interface SchemaNode {
  key: string;
  label: string;
  health: SitesMapHealth;
  /** texte d'indicateur aligné à droite (comptes / PRA) */
  metric?: string;
  children: SchemaNode[];
  /** lien page nœud (feuilles) — clic → navigation SPA */
  link?: string;
}

interface PlacedNode {
  node: SchemaNode;
  x: number;
  y: number;
}

function nodeHealth(n: SitesMapNode): SitesMapHealth {
  return n.online === true ? 'ok' : n.online === false ? 'crit' : 'warn';
}

function trunc(s: string, max = 16): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/**
 * Troncature ADAPTATIVE du nom selon la largeur de l'indicateur (aligné à droite) :
 * évite le chevauchement nom/indicateur dans la boîte (ex. « ClusterProxmox » +
 * « PRA 75 % »). Le nom complet reste disponible via le `<title>` (infobulle).
 */
function fitLabel(label: string, metric?: string): string {
  if (!metric) return trunc(label, 17);
  const metricPx = metric.length * CHAR_W_METRIC + 12; // + gouttière
  const avail = BOX_W - 21 - metricPx - 6; // 21 = offset pastille, 6 = marge droite
  const maxChars = Math.max(4, Math.floor(avail / CHAR_W_LABEL));
  return trunc(label, maxChars);
}

/** Construit l'arbre du schéma depuis le modèle aligned (un seul endpoint). */
function buildSchema(ep: EndpointSnapshot, model: ReturnType<typeof buildSitesMapAligned>): SchemaNode | null {
  const sites = model.sites;
  const clusterHealth: SitesMapHealth = sites.some((s) => s.health === 'crit')
    ? 'crit'
    : sites.some((s) => s.health === 'warn')
      ? 'warn'
      : sites.length > 0
        ? 'ok'
        : 'warn';
  // Absorption indicative du cluster = pire bâtiment (agrégat conservateur).
  const worst = Math.max(
    ...sites.flatMap((s) => s.buildings.map((b) => b.absorptionPct ?? -1)),
    ...sites.map((s) => s.absorptionPct ?? -1),
    -1,
  );
  const root: SchemaNode = {
    key: 'root',
    label: ep.name,
    health: ep.ok ? clusterHealth : 'crit',
    metric: worst >= 0 ? `PRA ${Math.round(worst)} %` : '',
    children: [],
  };

  const leaf = (epId: string, n: SitesMapNode): SchemaNode => ({
    key: `${epId}/${n.name}`,
    label: n.name,
    health: nodeHealth(n),
    children: [],
    link: `/e/${encodeURIComponent(epId)}/n/${encodeURIComponent(n.name)}`,
  });

  for (const s of sites) {
    const epId = s.endpointId ?? ep.id;
    const siteNode: SchemaNode = {
      key: s.siteId,
      label: s.siteName,
      health: s.health,
      metric: `${s.onlineCount}/${s.knownCount}`,
      children: [],
    };
    if (s.buildings.length > 0) {
      for (const b of s.buildings) {
        const batNode: SchemaNode = {
          key: `${s.siteId}/${b.batiment}`,
          label: b.batiment,
          health: b.health,
          metric: `${b.onlineCount}/${b.nodes.length}`,
          children: [],
        };
        for (const r of b.rooms) {
          batNode.children.push({
            key: `${s.siteId}/${b.batiment}/${r.salle}`,
            label: r.salle || '—',
            health: r.health,
            metric: `${r.onlineCount}/${r.nodes.length}`,
            children: r.nodes.map((n) => leaf(epId, n)),
          });
        }
        siteNode.children.push(batNode);
      }
    } else {
      // Repli sans topologie (sites.json) : nœuds directement sous le site.
      siteNode.children = s.nodes.map((n) => leaf(epId, n));
    }
    root.children.push(siteNode);
  }

  if (root.children.length === 0 && model.unmappedNodes.length === 0) return null;
  return root;
}

/** Mise en page déterministe : feuilles empilées, parents centrés, x = profondeur. */
function layout(root: SchemaNode): { placed: PlacedNode[]; edges: { x1: number; y1: number; x2: number; y2: number }[] } {
  const placed: PlacedNode[] = [];
  const edges: { x1: number; y1: number; x2: number; y2: number }[] = [];
  let leafIndex = 0;
  const place = (node: SchemaNode, depth: number): number => {
    const x = depth * COL_W + PAD;
    if (node.children.length === 0) {
      const y = leafIndex * ROW_H + ROW_H / 2 + PAD;
      leafIndex += 1;
      placed.push({ node, x, y });
      return y;
    }
    // Les enfants sont placés d'abord (post-ordre) ; on retient leurs y pour
    // centrer le parent et tracer les connecteurs (x enfant = profondeur+1).
    const childYs: number[] = node.children.map((c) => place(c, depth + 1));
    const y = (childYs[0]! + childYs[childYs.length - 1]!) / 2;
    placed.push({ node, x, y });
    for (let i = 0; i < node.children.length; i++) {
      edges.push({ x1: x + BOX_W, y1: y, x2: (depth + 1) * COL_W + PAD, y2: childYs[i]! });
    }
    return y;
  };
  place(root, 0);
  return { placed, edges };
}

export function ClusterSchemaBody({ ep, meta }: { ep: EndpointSnapshot; meta?: EndpointMeta | null }) {
  const { t } = useTranslation();
  const navigate = useNavigate();

  const model = useMemo(
    () => buildSitesMapAligned([ep], meta ? { [ep.id]: meta } : undefined, ep.snapshot?.pra ?? null),
    [ep, meta],
  );
  const root = useMemo(() => buildSchema(ep, model), [ep, model]);
  const { placed, edges } = useMemo(() => (root ? layout(root) : { placed: [], edges: [] }), [root]);

  const maxDepth = placed.reduce((m, p) => Math.max(m, Math.round((p.x - PAD) / COL_W)), 0);
  const width = maxDepth * COL_W + BOX_W + PAD * 2;
  const height = Math.max(placed.length ? Math.round((placed.reduce((m, p) => Math.max(m, p.y), 0) + ROW_H / 2 + PAD)) : 0, 60);

  if (!root) {
    return (
      <div className="flex h-full items-center justify-center p-3">
        <p className="max-w-md text-center text-sm text-muted-foreground">{t('endpoint.clusterSchema.empty')}</p>
      </div>
    );
  }

  return (
    <div className="h-full overflow-auto p-2">
      <svg viewBox={`0 0 ${width} ${height}`} width={width} height={height} className="max-w-none" role="img" aria-label={t('endpoint.clusterSchema.title')}>
        {/* Connecteurs (courbes Bézier comme la maquette) — derrière les boîtes. */}
        {edges.map((e, i) => (
          <path
            key={`e${i}`}
            d={`M ${e.x1} ${e.y1} C ${e.x1 + 30} ${e.y1}, ${e.x2 - 30} ${e.y2}, ${e.x2} ${e.y2}`}
            fill="none"
            className="stroke-muted-foreground/40"
            strokeWidth={1.2}
          />
        ))}
        {/* Boîtes : santé (pastille) + nom + indicateur. */}
        {placed.map(({ node, x, y }) => {
          const clickable = Boolean(node.link);
          return (
            <g
              key={node.key}
              className={clickable ? 'cursor-pointer' : undefined}
              onClick={clickable ? () => navigate(node.link!) : undefined}
            >
              <title>{node.label}</title>
              <rect x={x} y={y - BOX_H / 2} width={BOX_W} height={BOX_H} rx={6} className="fill-card stroke-border" strokeWidth={1} />
              <circle cx={x + 11} cy={y} r={4} className={HEALTH_FILL[node.health]} />
              <text x={x + 21} y={y + 3.5} fontSize={10.5} className="fill-foreground">
                {fitLabel(node.label, node.metric)}
              </text>
              {node.metric ? (
                <text x={x + BOX_W - 6} y={y + 3.5} fontSize={9} textAnchor="end" className="fill-muted-foreground">
                  {node.metric}
                </text>
              ) : null}
            </g>
          );
        })}
      </svg>

      {/* Filet de sécurité : nœuds non mappés (hors arbre). */}
      {model.unmappedNodes.length > 0 && (
        <div className="mt-2 rounded-lg border border-warn/30 bg-warn/10 p-2 text-xs text-warn">
          {t('overview.sitesMap.unmapped', { nodes: model.unmappedNodes.join(', ') })}
        </div>
      )}

      {/* Légende niveaux + santé. */}
      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-muted-foreground">
        <span>{t('endpoint.clusterSchema.levels')}</span>
        {(['ok', 'warn', 'crit'] as const).map((h) => (
          <span key={h} className="inline-flex items-center gap-1.5">
            <span className={`h-2 w-2 rounded-full ${HEALTH_BG[h]}`} />
            {h === 'ok' ? t('overview.sitesMap.legendOk') : h === 'warn' ? t('overview.sitesMap.legendWarn') : t('overview.sitesMap.legendCrit')}
          </span>
        ))}
      </div>
    </div>
  );
}