import { useCallback, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactElement } from 'react';
import { Building2, ChevronDown, ChevronRight, Container, Cpu, KeyRound, MonitorSmartphone, Search, Server, Star } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { FavoriteEntry, FavoriteRef, VmTreeNode } from '@prox4u/shared';
import { favoriteKey, resolveFavorites, vmTreeMatches } from '@prox4u/shared';
import { cn } from '../../../lib/utils';

/** Indicateurs d'un nœud (VMS-B B4) — construits depuis les snapshots WS (NodeHealth). */
export interface TreeNodeInfo {
  online: boolean;
  maintenance: boolean;
  severity: 'ok' | 'warn' | 'crit';
}

interface Props {
  tree: VmTreeNode;
  selectedId: string;
  onSelect: (id: string) => void;
  /** #61 (G9) — favoris de l'user (clé `favorites` de /api/user-config). */
  favorites?: FavoriteRef[];
  /** #61 — épingle / désépingle (store user-config, sauvegarde débridée). */
  onToggleFavorite?: (ref: FavoriteRef) => void;
  /** VMS-B (B4) — branches ouvertes mémorisées (user-config `vmTree.expanded`). */
  expandedIds?: string[];
  /** VMS-B (B4) — remplace l'ensemble complet des branches ouvertes (store, débridé). */
  onSetExpanded?: (ids: string[]) => void;
  /** VMS-B (B4) — indicateurs par nœud (`ep/nœud` → état), depuis le snapshot WS. */
  nodeInfo?: Map<string, TreeNodeInfo>;
}

const KIND_ICON = {
  datacenter: Building2,
  endpoint: Server,
  node: Cpu,
} as const;

/** VMS-B (B2) — feuilles VM par branche avant « Afficher les N VMs suivantes ». */
const LEAF_PAGE = 100;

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
  if (node.kind === 'node' && !node.id.startsWith('pool:') && !node.id.startsWith('tag:')) {
    return { kind: 'node', endpoint, node: node.id.slice(sep + 1) };
  }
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
 *
 * VMS-B (plan 32, B2/B3/B4) :
 *  - recherche d'arbre (champ en tête, transitoire) : filtre les branches et
 *    déplie les correspondances (`vmTreeMatches` — shared) ;
 *  - feuilles VM limitées à 100 par branche + « Afficher les N VMs suivantes »
 *    (grands parcs — B2) ;
 *  - branches ouvertes MÉMORISÉES (user-config `vmTree`, set complet renvoyé à
 *    chaque bascule — seed par défaut racine+clusters au premier usage) ;
 *  - accessibilité : role=tree/treeitem/group, aria-expanded/selected/level,
 *    navigation clavier ↑ ↓ ← → Début/Fin avec roving tabindex ;
 *  - indicateurs nœud : hors ligne (rouge) / maintenance (clé ambre) / risque
 *    élevé (ambre) depuis NodeHealth des snapshots WS — zéro collecte additionnelle.
 */
export function VmTree({ tree, selectedId, onSelect, favorites, onToggleFavorite, expandedIds, onSetExpanded, nodeInfo }: Props) {
  const { t } = useTranslation();

  // VMS-B (B3) — recherche d'arbre (transitoire, locale) : filtre les branches
  // (keep) et déplie les correspondances (expand).
  const [treeQuery, setTreeQuery] = useState('');
  const filterActive = treeQuery.trim() !== '';
  const { keep, expand } = useMemo(() => vmTreeMatches(tree, treeQuery), [tree, treeQuery]);

  // VMS-B (B4) — état d'expansion mémorisé : source unique = le store (set COMPLET
  // renvoyé à chaque bascule). Seed par défaut (racine + clusters ouverts) tant
  // que rien n'est mémorisé — le repli d'un élément du seed persiste l'exclusion.
  const seed = useMemo(() => {
    if (expandedIds && expandedIds.length > 0) return new Set(expandedIds);
    return new Set([tree.id, ...(tree.children?.map((c) => c.id) ?? [])]);
  }, [expandedIds, tree]);
  const isOpen = useCallback((id: string) => seed.has(id) || (filterActive && expand.has(id)), [seed, filterActive, expand]);
  const toggle = useCallback(
    (id: string) => {
      const next = new Set(seed);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      onSetExpanded?.([...next]);
    },
    [seed, onSetExpanded],
  );

  // VMS-B (B2) — feuilles VM limitées par branche : liste brute (filtre de
  // recherche appliqué) puis plafond LEAF_PAGE (uniquement pour les listes de
  // feuilles VM — les comptages nœud/cluster/pool/tag restent petits).
  const [leafLimits, setLeafLimits] = useState<Record<string, number>>({});
  const rawKidsOf = useCallback(
    (n: VmTreeNode): VmTreeNode[] => (n.children ?? []).filter((c) => !filterActive || keep.has(c.id)),
    [filterActive, keep],
  );
  const kidsOf = useCallback(
    (n: VmTreeNode): VmTreeNode[] => {
      const raw = rawKidsOf(n);
      if (raw.length === 0 || raw[0].kind !== 'vm') return raw;
      return raw.slice(0, leafLimits[n.id] ?? LEAF_PAGE);
    },
    [rawKidsOf, leafLimits],
  );

  // Liste APLATIE (mêmes prédicats que le rendu) — navigation clavier au roving
  // tabindex. L'index dans `flat` EST l'index de focus (parcours préfixe identique).
  const flat = useMemo(() => {
    const out: { node: VmTreeNode; depth: number; hasChildren: boolean; open: boolean }[] = [];
    const walk = (n: VmTreeNode, depth: number) => {
      const hasChildren = n.kind !== 'vm' && (n.children?.length ?? 0) > 0;
      const open = hasChildren && isOpen(n.id);
      out.push({ node: n, depth, hasChildren, open });
      if (!open) return;
      for (const c of kidsOf(n)) walk(c, depth + 1);
    };
    walk(tree, 0);
    return out;
  }, [tree, isOpen, kidsOf]);

  const [focusIdx, setFocusIdx] = useState(0);
  const rowEls = useRef<(HTMLButtonElement | null)[]>([]);
  const curFocus = Math.min(focusIdx, Math.max(flat.length - 1, 0));

  const focusRow = useCallback(
    (idx: number) => {
      const clamped = Math.max(0, Math.min(idx, flat.length - 1));
      setFocusIdx(clamped);
      rowEls.current[clamped]?.focus();
    },
    [flat.length],
  );

  // Navigation clavier standard d'un tree (WAI-ARIA) : ↑ ↓ Début/Fin ;
  // → déplie (ou descend au 1er enfant si déjà déplié) ; ← replie (ou remonte
  // au parent si déjà replié) ; Entrée/Espace = clic natif du bouton.
  const onRowKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLButtonElement>, idx: number, row: { hasChildren: boolean; open: boolean; node: VmTreeNode; depth: number }) => {
      switch (e.key) {
        case 'ArrowDown':
          e.preventDefault();
          focusRow(idx + 1);
          break;
        case 'ArrowUp':
          e.preventDefault();
          focusRow(idx - 1);
          break;
        case 'Home':
          e.preventDefault();
          focusRow(0);
          break;
        case 'End':
          e.preventDefault();
          focusRow(flat.length - 1);
          break;
        case 'ArrowRight':
          e.preventDefault();
          if (row.hasChildren && !row.open) toggle(row.node.id);
          else focusRow(idx + 1);
          break;
        case 'ArrowLeft': {
          e.preventDefault();
          if (row.hasChildren && row.open) {
            toggle(row.node.id);
          } else {
            for (let i = idx - 1; i >= 0; i--) {
              if (flat[i].depth < row.depth) {
                focusRow(i);
                break;
              }
            }
          }
          break;
        }
        default:
          break; // Entrée / Espace → clic natif (sélection)
      }
    },
    [focusRow, toggle, flat],
  );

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

  /** Indicateur nœud (VMS-B B4) — hors ligne / maintenance / risque élevé. */
  const nodeIndicator = (node: VmTreeNode) => {
    if (node.kind !== 'node') return null;
    const info = nodeInfo?.get(node.id);
    if (!info || (info.online && !info.maintenance && info.severity === 'ok')) return null;
    const title = !info.online ? t('vm.tree.node.offline') : info.maintenance ? t('vm.tree.node.maintenance') : t('vm.tree.node.degraded');
    return (
      <span className="flex shrink-0 items-center" title={title}>
        {!info.online ? (
          <span className="h-1.5 w-1.5 rounded-full bg-crit" />
        ) : info.maintenance ? (
          <KeyRound className="h-3 w-3 text-amber-400" />
        ) : (
          <span className="h-1.5 w-1.5 rounded-full bg-warn" />
        )}
      </span>
    );
  };

  /**
   * Rendu récursif — retourne l'élément ET l'index suivant dans `flat` (le
   * parcours est identique : préfixe, mêmes prédicats d'ouverture et de
   * plafond) pour brancher tabIndex / refs / clavier sans map par id (les ids
   * de feuilles VM sont dupliqués en regroupement tag).
   */
  const renderNode = (node: VmTreeNode, depth: number, idxStart: number): { el: ReactElement; next: number } => {
    const idx = idxStart;
    const isVm = node.kind === 'vm';
    const hasChildren = !isVm && (node.children?.length ?? 0) > 0;
    const open = hasChildren && isOpen(node.id);
    const rawCount = rawKidsOf(node).length;
    const kids = open ? kidsOf(node) : [];
    const remaining = open ? rawCount - kids.length : 0;
    // Le test inline (pas via `isVm`) est nécessaire au narrowing de `node.kind`.
    const Icon = node.kind === 'vm' ? (node.type === 'lxc' ? Container : MonitorSmartphone) : KIND_ICON[node.kind];
    let next = idxStart + 1;
    const childEls: ReactElement[] = [];
    if (open) {
      for (const c of kids) {
        const r = renderNode(c, depth + 1, next);
        childEls.push(r.el);
        next = r.next;
      }
    }
    const el = (
      <div
        key={node.id}
        role="treeitem"
        aria-level={depth + 1}
        aria-expanded={hasChildren ? open : undefined}
        aria-selected={selectedId === node.id}
      >
        {/* #64 — étoile en flux à droite du statut (pastille/compteur) : la
            place est TOUJOURS réservée (w-5) → pas de superposition ni de
            saut de layout au survol / épinglage. */}
        <div className="group/row flex items-center">
          <button
            ref={(el2) => {
              rowEls.current[idx] = el2;
            }}
            tabIndex={idx === curFocus ? 0 : -1}
            onFocus={() => setFocusIdx(idx)}
            onKeyDown={(e) => onRowKeyDown(e, idx, flat[idx] ?? { node, depth, hasChildren, open })}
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
              open ? (
                <ChevronDown className="h-3 w-3 shrink-0" />
              ) : (
                <ChevronRight className="h-3 w-3 shrink-0" />
              )
            ) : (
              <span className="w-3 shrink-0" />
            )}
            <Icon className="h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 flex-1 truncate">{node.label}</span>
            {nodeIndicator(node)}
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
        {open && (
          <div role="group">
            {childEls}
            {remaining > 0 && (
              <button
                type="button"
                onClick={() => setLeafLimits((prev) => ({ ...prev, [node.id]: (prev[node.id] ?? LEAF_PAGE) + LEAF_PAGE }))}
                style={{ paddingLeft: `${8 + (depth + 1) * 14}px` }}
                className="flex w-full items-center gap-1.5 rounded-md py-1 pr-1 text-left text-[11px] text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground"
              >
                <ChevronDown className="h-3 w-3 shrink-0" />
                {t('vm.tree.showMore', { n: remaining })}
              </button>
            )}
          </div>
        )}
      </div>
    );
    return { el, next };
  };

  return (
    <div className="max-h-[calc(100vh-240px)] min-h-[200px] space-y-0.5 overflow-y-auto pr-1">
      {/* VMS-B (B3) — recherche d'arbre (transitoire) : filtre les branches et
          déplie les correspondances ; le tableau conserve sa propre recherche.
          STICKY : reste visible quand la liste défile (parcs à centaines de VMs). */}
      <div className="sticky top-0 z-10 mb-1 bg-card pb-1">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-muted-foreground" />
          <input
            value={treeQuery}
            onChange={(e) => setTreeQuery(e.target.value)}
            placeholder={t('vm.tree.search')}
            aria-label={t('vm.tree.search')}
            title={t('vm.search.help')}
            className="w-full rounded-md border bg-background py-1 pl-7 pr-2 text-[11px] text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
          />
        </div>
      </div>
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
      <div role="tree" aria-label={t('vm.tree.label')}>
        {renderNode(tree, 0, 0).el}
      </div>
    </div>
  );
}

/** Icône d'une ligne de favori (VM qemu/lxc ou nœud). */
function RowIcon({ node }: { node: VmTreeNode }) {
  const Icon = node.kind === 'vm' ? (node.type === 'lxc' ? Container : MonitorSmartphone) : KIND_ICON[node.kind];
  return <Icon className="h-3.5 w-3.5 shrink-0" />;
}