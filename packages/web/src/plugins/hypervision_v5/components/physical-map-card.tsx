import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { SituationHealth, SituationModel, SituationNode } from '@prox4u/shared';

/**
 * Carte de situation PHYSIQUE par cluster (plan 21 21.4) : site → bâtiment →
 * salle → nœuds, dérivée de la topologie déclarée (clusters.json →
 * `topology.nodes[]`) croisée avec l'état des nœuds du snapshot WS
 * (`topologySituation`, modèle pur shared).
 *
 * Volontairement SANS géographie (comme sites-map) : grille déterministe,
 * groupes repliables (<details> par bâtiment), lisible à 100+ nœuds. Clic
 * nœud → page nœud. Scoping au périmètre global porté par l'appelant.
 */

const TONE: Record<SituationHealth, string> = { ok: 'bg-ok', warn: 'bg-warn', crit: 'bg-crit' };

function toneOf(n: SituationNode): SituationHealth {
  if (n.online === false || n.severity === 'crit') return 'crit';
  if (n.online === null || n.severity === 'warn') return 'warn';
  return 'ok';
}

function NodeTile({ epId, node }: { epId: string; node: SituationNode }) {
  const tone = toneOf(node);
  const state = node.online === null ? 'inconnu' : node.online ? 'en ligne' : 'hors ligne';
  return (
    <Link
      to={`/e/${encodeURIComponent(epId)}/n/${encodeURIComponent(node.name)}`}
      title={`${node.name} — ${state}${node.severity ? ` · ${node.severity}` : ''}`}
      className={`flex items-center gap-1.5 rounded border px-1.5 py-1 text-[11px] transition-colors hover:bg-secondary ${
        tone === 'crit' ? 'border-crit/40' : tone === 'warn' ? 'border-warn/40' : 'border-border'
      }`}
    >
      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${TONE[tone]}`} />
      <span className="truncate">{node.name}</span>
    </Link>
  );
}

export function PhysicalMapBody({ model }: { model: SituationModel }) {
  const { t } = useTranslation();
  const any = model.endpoints.some((e) => e.sites.length > 0 || e.unmappedNodes.length > 0);
  if (!any) {
    return <p className="p-3 text-sm text-muted-foreground">{t('overview.physicalMap.empty')}</p>;
  }
  return (
    <div className="space-y-3 p-3">
      {model.endpoints.map((ep) => (
        <div key={ep.endpointId} className="space-y-1.5">
          {model.endpoints.length > 1 && <p className="text-xs font-semibold">{ep.endpointName}</p>}
          {/* Sites — indentés + guide vertical sous l'en-tête endpoint (niveau 1). */}
          <div className="ml-3 space-y-2 border-l border-border/60 pl-3">
            {ep.sites.map((site) => (
              <div key={site.site}>
                <div className="mb-1 flex items-center gap-2 text-xs font-medium">
                  <span className={`h-2 w-2 shrink-0 rounded-full ${TONE[site.health]}`} />
                  <span className="truncate">{site.site}</span>
                  <span className="shrink-0 text-muted-foreground">
                    {site.onlineCount}/{site.knownCount}
                  </span>
                </div>
                {/* Bâtiments — indentés + guide (niveau 2), empilés (plus de flex côte à
                    côte) pour que la hiérarchie se lise par décalage vers la droite. */}
                <div className="ml-3 space-y-1.5 border-l border-border/60 pl-3">
                  {site.buildings.map((b) => (
                    <details key={b.batiment} open className="group">
                      <summary className="flex cursor-pointer list-none items-center gap-1.5 text-[11px] font-medium [&::-webkit-details-marker]:hidden">
                        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${TONE[b.health]}`} />
                        <span className="truncate">{b.batiment}</span>
                        <span className="shrink-0 text-muted-foreground">
                          {b.onlineCount}/{b.knownCount}
                        </span>
                      </summary>
                      {/* Salles + nœuds — indentés + guide (niveau 3). */}
                      <div className="ml-3 space-y-1 border-l border-border/60 pl-3">
                        {b.rooms.map((r) => (
                          <div key={r.salle} className="flex flex-wrap items-center gap-1.5">
                            <span className="text-[10px] text-muted-foreground">{r.salle || '—'}</span>
                            {r.nodes.map((n) => (
                              <NodeTile key={n.name} epId={ep.endpointId} node={n} />
                            ))}
                          </div>
                        ))}
                      </div>
                    </details>
                  ))}
                </div>
              </div>
            ))}
          </div>
          {ep.unmappedNodes.length > 0 && (
            <div className="ml-3 rounded-lg border border-dashed p-2">
              <p className="mb-1 text-[11px] font-medium text-muted-foreground">{t('overview.physicalMap.unmapped')}</p>
              <div className="flex flex-wrap gap-1.5">
                {ep.unmappedNodes.map((n) => (
                  <NodeTile key={n.name} epId={ep.endpointId} node={n} />
                ))}
              </div>
            </div>
          )}
        </div>
      ))}
    </div>
  );
}