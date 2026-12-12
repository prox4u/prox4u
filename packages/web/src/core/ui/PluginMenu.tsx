import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import { ChevronDown, ChevronRight, GripVertical, MoreVertical, Star } from 'lucide-react';
import { NavLink, useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { applyMenuOrder, favoriteKey, parsePluginVersion } from '@prox4u/shared';
import { registry } from '../plugin/registry';
import { useAuth } from '../../store/auth';
import { useLayout } from '../../store/layout';
import { useUserConfig } from '../../store/user-config';
import { VersionBadge } from '../../components/ui/version-badge';

/** Même style que les liens du sidebar (cohérence visuelle). `withChevron` :
 *  coin droit arrondi (le chevron fait la seconde moitié de la pilule). */
const linkClass = ({ isActive, withChevron = false }: { isActive: boolean; withChevron?: boolean }) =>
  `flex flex-1 items-center gap-2.5 px-2.5 py-2 text-sm font-medium transition-colors ${
    withChevron ? 'rounded-l-lg' : 'rounded-lg'
  } ${isActive ? 'bg-primary/10 text-primary' : 'text-muted-foreground hover:bg-secondary hover:text-foreground'}`;

/**
 * Entrées de menu construites depuis le registry : UNE entrée par version
 * VISIBLE pour l'utilisateur (autorisée ET sélectionnée dans Mon profil →
 * Modules), triées par `order` PUIS par l'ordre personnalisé de l'utilisateur
 * (#60 — `UserConfig.menu`, clés composées `pluginId:menuId` car les ids de
 * menu ne sont pas uniques entre versions). Les entrées inconnues du menu
 * sauvegardé (plugins/versions apparus depuis) sont ajoutées en fin (décision
 * utilisateur 2026-12-12).
 *
 * Réordonnancement par glisser-déposer HTML5 NATIF (zéro dépendance) : la ligne
 * est `draggable`, le lien interne `draggable={false}` (sinon le navigateur
 * démarre un drag de LIEN et la ligne n'est jamais la source). La poignée
 * ⋮⋮ n'est qu'un affichage (visible au survol) — le drag part de toute la
 * ligne. L'indicateur d'insertion (bordure haut/bas selon le point milieu) se
 * calcule au dragover ; le drop réordonne les entrées RENDUES et sauvegarde
 * la liste complète de leurs clés (débounce 800 ms dans le store).
 *
 * Entrées avec `submenu` (ex. « Vue d'ensemble » → arbre endpoints/nœuds) :
 * un chevron dédié bascule le sous-menu (état persisté, replié par défaut) —
 * le clic sur le label navigue toujours, sans basculer. Le sous-menu reste
 * attaché à son entrée quand celle-ci est réordonnée.
 */
export function PluginMenu() {
  const { t } = useTranslation();
  // Ids de versions EXACTS visibles (autorisées ∩ sélection profil) : une entrée
  // de menu par version visible.
  const visibleVersionIds = useAuth((s) => s.visibleVersionIds);
  const location = useLocation();
  const navTreeExpanded = useLayout((s) => s.navTreeExpanded);
  const toggleNavTree = useLayout((s) => s.toggleNavTree);
  // #60 — ordre personnalisé du menu (null/absent = ordre par défaut).
  const menuOrder = useUserConfig((s) => s.config?.menu);
  const setMenu = useUserConfig((s) => s.setMenu);
  // #64 — favoris de PAGES (menu ⋮) : même clé `favorites` que l'arbre /vms.
  const favorites = useUserConfig((s) => s.config?.favorites);
  const toggleFavorite = useUserConfig((s) => s.toggleFavorite);
  const favKeys = useMemo(() => new Set((favorites ?? []).map(favoriteKey)), [favorites]);

  // #64 — dropdown ⋮ ouvert (une entrée à la fois) ; fermeture clic-hors/Échap.
  const [openKey, setOpenKey] = useState<string | null>(null);
  const openWrapRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!openKey) return;
    const onDown = (e: MouseEvent) => {
      if (openWrapRef.current && !openWrapRef.current.contains(e.target as Node)) setOpenKey(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpenKey(null);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [openKey]);

  // État du drag en cours : clé de l'entrée saisie + cible survolée (avec le
  // côté d'insertion — haut/bas du point milieu).
  const [dragKey, setDragKey] = useState<string | null>(null);
  const [over, setOver] = useState<{ key: string; after: boolean } | null>(null);

  // Familles ayant plusieurs versions initialisées → seules elles affichent le badge.
  const versionCounts = new Map<string, number>();
  for (const p of registry.initialized()) {
    const family = parsePluginVersion(p.manifest.id).family;
    versionCounts.set(family, (versionCounts.get(family) ?? 0) + 1);
  }

  const activeIds = new Set(registry.active().map((p) => p.manifest.id));
  const items = useMemo(() => {
    const base = registry
      .initialized()
      .filter((p) => visibleVersionIds.includes(p.manifest.id))
      .flatMap((p) => (p.manifest.menu ?? []).map((item) => ({ ...item, pluginId: p.manifest.id })))
      .sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
    return applyMenuOrder(base, menuOrder, menuKeyOf, (i) => i.order ?? 100);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visibleVersionIds, menuOrder]);

  const clearDrag = () => {
    setDragKey(null);
    setOver(null);
  };

  /** Drop : déplace `fromKey` avant/après `toKey` dans la liste RENDUE et
   *  sauvegarde l'ordre complet des clés visibles. */
  const commitOrder = (fromKey: string, toKey: string, after: boolean) => {
    if (fromKey === toKey) return;
    const keys = items.map(menuKeyOf);
    const from = keys.indexOf(fromKey);
    if (from < 0) return;
    keys.splice(from, 1);
    let to = keys.indexOf(toKey);
    if (to < 0) return;
    if (after) to += 1;
    keys.splice(to, 0, fromKey);
    setMenu(keys);
  };

  const dragOverProps = (key: string) => ({
    onDragOver: (e: DragEvent<HTMLDivElement>) => {
      if (!dragKey) return;
      if (dragKey === key) {
        setOver((o) => (o ? null : o)); // curseur revenu sur la ligne source → pas d'indicateur
        return;
      }
      e.preventDefault(); // cible de drop valide
      e.dataTransfer.dropEffect = 'move';
      const rect = e.currentTarget.getBoundingClientRect();
      const after = e.clientY > rect.top + rect.height / 2;
      setOver((o) => (o && o.key === key && o.after === after ? o : { key, after }));
    },
    onDrop: (e: DragEvent<HTMLDivElement>) => {
      if (!dragKey || dragKey === key) return;
      e.preventDefault();
      const rect = e.currentTarget.getBoundingClientRect();
      const after = e.clientY > rect.top + rect.height / 2;
      commitOrder(dragKey, key, after);
      clearDrag();
    },
  });

  return (
    <>
      {items.map((item) => {
        const family = parsePluginVersion(item.pluginId).family;
        const isActiveVersion = activeIds.has(item.pluginId);
        const to = isActiveVersion ? item.to : `${item.to}${item.to.includes('?') ? '&' : '?'}v=${item.pluginId}`;
        // NavLink ne compare que le pathname → on gère l'active sur pathname + search.
        const [path, search] = to.split('?');
        const isActive = location.pathname === path && (search ? location.search === `?${search}` : location.search === '');
        const key = menuKeyOf(item);
        const isDragging = dragKey === key;
        const indicator = over && over.key === key && dragKey && dragKey !== key ? (over.after ? 'bottom' : 'top') : null;
        // #64 — favori PAGE (clé composée `pluginId:menuId`, même convention que
        // l'ordre de menu #60). Le ⋮ vit DANS la ligne draggable mais n'est pas
        // une cible de drag (clic = dropdown) ; la section Favoris du sidebar
        // est rendue HORS de cette liste → DnD des modules jamais impacté.
        const pageRef = { kind: 'page' as const, page: key };
        const isFavPage = favKeys.has(favoriteKey(pageRef));
        const isMenuOpen = openKey === key;
        const moreControl = (
          <div
            className="relative flex shrink-0 items-center"
            ref={isMenuOpen ? openWrapRef : undefined}
          >
            {isFavPage && <Star className="mr-0.5 h-3 w-3 shrink-0 fill-amber-400 text-amber-400" aria-hidden />}
            <button
              type="button"
              onClick={() => setOpenKey((o) => (o === key ? null : key))}
              aria-haspopup="menu"
              aria-expanded={isMenuOpen}
              aria-label={t('nav.menu.more')}
              title={t('nav.menu.more')}
              className={`cursor-pointer rounded p-1 text-muted-foreground transition-opacity hover:bg-secondary hover:text-foreground focus:opacity-100 group-hover:opacity-100 ${
                isMenuOpen ? 'opacity-100' : 'opacity-0'
              }`}
            >
              <MoreVertical className="h-3.5 w-3.5" />
            </button>
            {isMenuOpen && (
              <div role="menu" className="absolute right-0 top-full z-50 mt-1 w-48 rounded-lg border bg-card p-1 shadow-lg">
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    toggleFavorite(pageRef);
                    setOpenKey(null);
                  }}
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-muted"
                >
                  <Star className="h-3 w-3 shrink-0" fill={isFavPage ? 'currentColor' : 'none'} />
                  {isFavPage ? t('nav.favorite.remove') : t('nav.favorite.add')}
                </button>
              </div>
            )}
          </div>
        );
        const label = (
          <NavLink
            to={to}
            draggable={false}
            className={linkClass({ isActive, withChevron: !!item.submenu })}
          >
            {/* #60 — poignée visuelle (au survol uniquement) : le drag part de la ligne entière. */}
            <GripVertical className="h-3.5 w-3.5 shrink-0 cursor-grab text-muted-foreground/60 opacity-0 transition-opacity group-hover:opacity-100" aria-hidden />
            {item.statusDot && <item.statusDot />}
            {item.icon && <item.icon className="h-4 w-4 shrink-0" />}
            {t(item.labelKey)}
            {(versionCounts.get(family) ?? 0) > 1 && <VersionBadge pluginId={item.pluginId} />}
          </NavLink>
        );
        const row = (
          <div
            draggable
            onDragStart={(e) => {
              setDragKey(key);
              e.dataTransfer.effectAllowed = 'move';
              e.dataTransfer.setData('text/plain', key);
            }}
            onDragEnd={clearDrag}
            {...dragOverProps(key)}
            className={`group relative flex items-center ${isDragging ? 'opacity-40' : ''} ${
              indicator === 'top' ? 'before:absolute before:inset-x-1 before:-top-px before:h-0.5 before:rounded before:bg-primary' : ''
            } ${indicator === 'bottom' ? 'after:absolute after:inset-x-1 after:-bottom-px after:h-0.5 after:rounded after:bg-primary' : ''}`}
            title={t('nav.menu.dragHint')}
          >
            {label}
            {moreControl}
          </div>
        );
        if (!item.submenu) return <div key={key}>{row}</div>;
        return (
          <div key={key}>
            <div className="flex items-center">
              {row}
              <button
                type="button"
                onClick={toggleNavTree}
                aria-expanded={navTreeExpanded}
                aria-label={navTreeExpanded ? t('nav.tree.collapse') : t('nav.tree.expand')}
                className="rounded-r-lg p-2 text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
              >
                {navTreeExpanded ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
              </button>
            </div>
            {navTreeExpanded && (
              <div className="ml-3 mt-1 border-l border-border pl-2">{item.submenu}</div>
            )}
          </div>
        );
      })}

      {/* #60 — réinitialisation de l'ordre (visible seulement si personnalisé). */}
      {menuOrder && menuOrder.length > 0 && (
        <div className="mt-2 flex justify-center">
          <button
            type="button"
            onClick={() => setMenu(null)}
            className="rounded-md px-2 py-1 text-[10px] text-muted-foreground/70 transition-colors hover:bg-secondary hover:text-foreground"
            title={t('nav.menu.resetOrder')}
          >
            {t('nav.menu.resetOrder')}
          </button>
        </div>
      )}
    </>
  );
}

/** Clé stable d'une entrée de menu — composite `pluginId:menuId` (les ids de
 *  menu ne sont PAS uniques entre versions : hypervision v1-v4 partagent
 *  `hypervision-overview`, vm-view v1-v3 `vm-view`). */
function menuKeyOf(item: { pluginId: string; id: string }): string {
  return `${item.pluginId}:${item.id}`;
}