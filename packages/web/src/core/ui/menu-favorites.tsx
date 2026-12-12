import { useMemo } from 'react';
import { NavLink, useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Star } from 'lucide-react';
import { favoriteKey } from '@prox4u/shared';
import { registry } from '../plugin/registry';
import { useAuth } from '../../store/auth';
import { useUserConfig } from '../../store/user-config';

/**
 * #64 — Favoris du MENU général : pages épinglées via l'ÉTOILE directe des
 * lignes du menu (PluginMenu — #64 bis : le dropdown ⋮ a été supprimé à la
 * demande utilisateur). Section « Favoris » en tête du sidebar — rendue HORS
 * de la liste draggable de PluginMenu → la réorganisation des modules par
 * glisser-déposer (#60) n'est JAMAIS affectée par les favoris.
 *
 * Résolution depuis le registry ∩ versions visibles de l'user (même source que
 * PluginMenu et la recherche globale #62) ; une référence inconnue (plugin
 * retiré, version masquée depuis la sauvegarde) est ignorée à l'affichage mais
 * conservée dans la config (elle réapparaît si la version redevient visible).
 */
export function MenuFavorites() {
  const { t } = useTranslation();
  const visibleVersionIds = useAuth((s) => s.visibleVersionIds);
  const favorites = useUserConfig((s) => s.config?.favorites);
  const location = useLocation();

  const entries = useMemo(() => {
    if (!favorites || favorites.length === 0) return [];
    const activeIds = new Set(registry.active().map((p) => p.manifest.id));
    const byKey = new Map<string, { label: string; to: string }>();
    for (const p of registry.initialized()) {
      if (!visibleVersionIds.includes(p.manifest.id)) continue;
      for (const item of p.manifest.menu ?? []) {
        const isActiveVersion = activeIds.has(p.manifest.id);
        byKey.set(`${p.manifest.id}:${item.id}`, {
          label: t(item.labelKey),
          to: isActiveVersion ? item.to : `${item.to}${item.to.includes('?') ? '&' : '?'}v=${p.manifest.id}`,
        });
      }
    }
    const out: { key: string; label: string; to: string }[] = [];
    const seen = new Set<string>();
    for (const ref of favorites) {
      if (ref.kind !== 'page' || seen.has(ref.page)) continue;
      const e = byKey.get(ref.page);
      if (!e) continue; // référence inconnue → ignorée (config conservée)
      seen.add(ref.page);
      out.push({ key: favoriteKey(ref), label: e.label, to: e.to });
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [favorites, visibleVersionIds, t]);

  if (entries.length === 0) return null;

  return (
    <div className="mb-2 border-b border-border pb-2">
      <div className="flex items-center gap-1.5 px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
        <Star className="h-3 w-3 shrink-0 fill-amber-400 text-amber-400" aria-hidden />
        <span className="min-w-0 flex-1 truncate">{t('nav.favorites')}</span>
      </div>
      {entries.map((e) => {
        const [path, search] = e.to.split('?');
        const isActive =
          location.pathname === path && (search ? location.search === `?${search}` : location.search === '');
        return (
          <NavLink
            key={e.key}
            to={e.to}
            className={`flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-sm font-medium transition-colors ${
              isActive ? 'bg-primary/10 text-primary' : 'text-muted-foreground hover:bg-secondary hover:text-foreground'
            }`}
          >
            <Star className="h-3.5 w-3.5 shrink-0 fill-amber-400 text-amber-400" aria-hidden />
            <span className="min-w-0 flex-1 truncate">{e.label}</span>
          </NavLink>
        );
      })}
    </div>
  );
}