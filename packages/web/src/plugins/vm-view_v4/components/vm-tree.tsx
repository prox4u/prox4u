import { useMemo, useState } from 'react';
import { Building2, ChevronDown, ChevronRight, Container, Cpu, MonitorSmartphone, Server, Star } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { FavoriteEntry, FavoriteRef, VmTreeNode } from '@prox4u/shared';
import { favoriteKey, resolveFavorites } from '@prox4u/shared';
import { cn } from '../../../lib/utils';

interface Props {
  tree: VmTreeNode;
  selectedId: string;
  onSelect: (id: string) => void;
  /** #61 (G9) — favoris de l'user (clé `favorites` de /api/user-config). */
  favorites?: FavoriteRef[];
  /** #61 — épingle / désépingle (store user-config, sauvegarde débridée). */
  onToggleFavorite?: (ref: FavoriteRef) => void;
}

const KIND_ICON = {
  datacenter: Building2,
  endpoint: Server,
  node: Cpu,
} as const;

/** Clé d'unicité d'un favori (dédoublonnage / comparaison étoile) — #64 : déléguée au shared. */
function favKey(ref: FavoriteRef): string {
  return favoriteKey(ref);
}

/**
 * Référence de favori d'une ligne d'arbre (VM ou nœud) — null pour les lignes
 * non épinglables (datacenter / endpoint). Ids au format buildVmTree :
 * feuille VM `<endpointId>/<node>/<vmid>`, nœud `<endpointId>/<node>`.
 */
function refOf(node: VmTreeNode): FavoriteRef | null {
  const sep = node.id.indexOf('/');
  if (sep <= 0) return null;
  const endpoint = node.id.slice(0, sep);
  if (node.kind === 'vm') return node.vmid !== undefined ? { kind: 'vm', endpoint, vmid: node.vmid } : null;
  if (node.kind === 'node') return { kind: 'node', endpoint, node: node.id.slice(sep + 1) };
  return null;
}

/**
 * Arborescence vCenter : **Favoris** (#61, section épinglée en tête) →
 * Datacenter → endpoints (clusters) → nœuds → VMs.
 * Clic sur un nœud = sélection (le tableau affiche son parc) + bascule d'expansion.
 * Clic sur une feuille VM = ouverture du détail de la VM (page complète).
 * Le compteur à droite des nœuds est « en marche / total » ; les feuilles VM
 * portent une pastille d'état. Conteneur scrollable (parcs à centaines de VMs).
 *
 * #61 (G9) — favoris par user : étoile sur les lignes VM/nœud (visible au
 * survol, remplie ambre si épinglée — clic sans déclencher la sélection,
 * `stopPropagation`) ; la section « Favoris » en tête liste les entrées
 * RÉSOLUES contre l'arbre live (un favori suit sa VM après migration ; une
 * référence inconnue est masquée). Clic sur un favori = même sélection qu'un
 * clic dans l'arbre (ids résolus à l'affichage).
 */
export function VmTree({ tree, selectedId, onSelect, favorites, onToggleFavorite }: Props) {
  const { t } = useTranslation();
  // Ouvert par défaut : la racine et ses endpoints (les nœuds restent repliés).
  const [expanded, setExpanded] = useState<Set<string>>(
    () => new Set([tree.id, ...(tree.children?.map((c) => c.id) ?? [])]),
  );

  const toggle = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  // #61 — favoris résolus contre l'arbre courant (ordre = insertion).
  const favEntries: FavoriteEntry[] = useMemo(() => resolveFavorites(favorites ?? [], tree), [favorites, tree]);
  const favKeys = useMemo(() => new Set((favorites ?? []).map(favKey)), [favorites]);

  /** Étoile d'une ligne (VM/nœud) — absente si la ligne n'est pas épinglable.
   *  #64 — en FLUX NORMAL à droite du statut (pastille/compteur), place
   *  réservée en permanence (pas de superposition au survol, pas de saut de
   *  layout) : visible au survol de la ligne, persistante si épinglée. */
  const starButton = (node: VmTreeNode) => {
    const ref = refOf(node);
    if (!ref || !onToggleFavorite) return null;
    const isFav = favKeys.has(favKey(ref));
    return (
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation(); // ne déclenche pas la sélection de la ligne
          onToggleFavorite(ref);
        }}
        title={isFav ? t('vm.favorite.remove') : t('vm.favorite.add')}
        aria-label={isFav ? t('vm.favorite.remove') : t('vm.favorite.add')}
        aria-pressed={isFav}
        className={cn(
          'rounded p-0.5 transition-opacity hover:bg-accent',
          isFav ? 'text-amber-400 opacity-100' : 'text-muted-foreground opacity-0 focus:opacity-100 group-hover/row:opacity-100',
        )}
      >
        <Star className="h-3 w-3" fill={isFav ? 'currentColor' : 'none'} />
      </button>
    );
  };

  const renderNode = (node: VmTreeNode, depth: number) => {
    const isVm = node.kind === 'vm';
    // Le test inline (pas via `isVm`) est nécessaire au narrowing de `node.kind`.
    const Icon = node.kind === 'vm' ? (node.type === 'lxc' ? Container : MonitorSmartphone) : KIND_ICON[node.kind];
    const hasChildren = !isVm && (node.children?.length ?? 0) > 0;
    const isOpen = expanded.has(node.id);
    return (
      <div key={node.id}>
        {/* #64 — étoile en flux à droite du statut (pastille/compteur) : la
            place est TOUJOURS réservée (w-5) → pas de superposition ni de
            saut de layout au survol / épinglage. */}
        <div className="group/row flex items-center">
          <button
            onClick={() => {
              onSelect(node.id);
              if (hasChildren) toggle(node.id);
            }}
            style={{ paddingLeft: `${8 + depth * 14}px` }}
            className={cn(
              'flex min-w-0 flex-1 items-center gap-1.5 rounded-md py-1 pr-1 text-left text-xs transition-colors',
              selectedId === node.id
                ? 'bg-accent font-medium text-foreground'
                : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground',
            )}
          >
            {hasChildren ? (
              isOpen ? (
                <ChevronDown className="h-3 w-3 shrink-0" />
              ) : (
                <ChevronRight className="h-3 w-3 shrink-0" />
              )
            ) : (
              <span className="w-3 shrink-0" />
            )}
            <Icon className="h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 flex-1 truncate">{node.label}</span>
            {isVm ? (
              // Pastille d'état de la VM (running/paused/arrêté).
              <span
                className={cn(
                  'h-1.5 w-1.5 shrink-0 rounded-full',
                  node.status === 'running'
                    ? 'bg-ok'
                    : node.status === 'paused'
                      ? 'bg-warn'
                      : 'bg-muted-foreground/40',
                )}
              />
            ) : (
              <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">
                <span className="text-ok">{node.runningCount}</span>/{node.vmCount}
              </span>
            )}
          </button>
          <span className="flex w-5 shrink-0 justify-center">{starButton(node)}</span>
        </div>
        {isOpen && node.children?.map((c) => renderNode(c, depth + 1))}
      </div>
    );
  };

  return (
    <div className="max-h-[calc(100vh-240px)] min-h-[200px] space-y-0.5 overflow-y-auto pr-1">
      {/* #61 — section « Favoris » (VMs / nœuds épinglés par l'user). */}
      {favEntries.length > 0 && (
        <div className="mb-1 border-b border-border pb-1">
          <div className="flex items-center gap-1.5 px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
            <Star className="h-3 w-3 shrink-0 fill-amber-400 text-amber-400" aria-hidden />
            <span className="min-w-0 flex-1 truncate">{t('vm.favorites')}</span>
            <span className="tabular-nums">{favEntries.length}</span>
          </div>
          {favEntries.map(({ ref, node }) => (
            <div key={favKey(ref)} className="group/fav flex items-center" title={node.id}>
              <button
                onClick={() => onSelect(node.id)}
                className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md py-1 pl-2 pr-1 text-left text-xs transition-colors hover:bg-accent/60 hover:text-foreground"
              >
                <RowIcon node={node} />
                <span className="min-w-0 flex-1 truncate">{node.label}</span>
                {node.kind === 'vm' ? (
                  <span
                    className={cn(
                      'h-1.5 w-1.5 shrink-0 rounded-full',
                      node.status === 'running'
                        ? 'bg-ok'
                        : node.status === 'paused'
                          ? 'bg-warn'
                          : 'bg-muted-foreground/40',
                    )}
                  />
                ) : (
                  <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">
                    <span className="text-ok">{node.runningCount}</span>/{node.vmCount}
                  </span>
                )}
              </button>
              <span className="flex w-5 shrink-0 justify-center">
                <button
                  type="button"
                  onClick={() => onToggleFavorite?.(ref)}
                  title={t('vm.favorite.remove')}
                  aria-label={t('vm.favorite.remove')}
                  className="rounded p-0.5 text-amber-400 transition-opacity hover:bg-accent"
                >
                  <Star className="h-3 w-3" fill="currentColor" />
                </button>
              </span>
            </div>
          ))}
        </div>
      )}
      {renderNode(tree, 0)}
    </div>
  );
}

/** Icône d'une ligne de favori (VM qemu/lxc ou nœud). */
function RowIcon({ node }: { node: VmTreeNode }) {
  const Icon = node.kind === 'vm' ? (node.type === 'lxc' ? Container : MonitorSmartphone) : KIND_ICON[node.kind];
  return <Icon className="h-3.5 w-3.5 shrink-0" />;
}