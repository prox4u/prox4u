import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { groupPluginFamilies, type ModuleDef } from '@prox4u/shared';
import { VersionBadge } from '../ui/version-badge';
import { useAuth } from '../../store/auth';

interface RowProps {
  mod: ModuleDef;
  checked: boolean;
  /** true = la famille a plusieurs versions → badge vN sur la ligne. */
  multi: boolean;
  /** true = ligne d'un accordéon famille → indentée de 40 px sous l'en-tête. */
  indented?: boolean;
  onToggle: (id: string) => void;
}

/** Ligne d'une version : case à cocher + nom + badge vN + description. */
function VersionRow({ mod, checked, multi, indented = false, onToggle }: RowProps) {
  return (
    // pl-10 (40 px) : décalage des versions dépliées vers la droite pour la
    // lisibilité (enfants de la famille — indentées sous l'en-tête de l'accordéon).
    <label className={`flex cursor-pointer items-start gap-3 py-3 pr-4 transition-colors hover:bg-secondary/50 ${indented ? 'pl-10' : 'px-4'}`}>
      <input
        type="checkbox"
        className="mt-0.5 h-4 w-4 accent-(--color-primary)"
        checked={checked}
        onChange={() => onToggle(mod.id)}
      />
      <span className="flex flex-col gap-0.5">
        <span className="flex items-center gap-2 text-sm font-medium">
          {mod.name}
          {multi && <VersionBadge pluginId={mod.id} />}
        </span>
        <span className="text-xs text-muted-foreground">{mod.description}</span>
      </span>
    </label>
  );
}

/**
 * Colonne des modules : l'utilisateur ne peut cocher QUE les modules autorisés
 * (globaux ∪ groupes) — la liste est servie par /me, pas calculée ici. Une case
 * par VERSION du catalogue (le badge vN n'apparaît que si la famille a plusieurs
 * versions) : cocher v1 et/ou v2 choisit les entrées du menu de gauche. Chaque
 * bascule met à jour les préférences côté serveur.
 *
 * Affichage : REGROUPÉ PAR FAMILLE (familles triées A→Z), idem catalogue admin —
 * une famille multi-versions est un ACCORDÉON repliable (replié par défaut),
 * une famille mono-version une carte simple. Cases à cocher PAR VERSION
 * (inchangées).
 */
export function ModuleSelector() {
  const { t } = useTranslation();
  const user = useAuth((s) => s.user);
  const authorizedModules = useAuth((s) => s.authorizedModules);
  const toggleModule = useAuth((s) => s.toggleModule);
  const refresh = useAuth((s) => s.refresh);

  // À chaque ouverture de la rubrique, ré-hydrate le catalogue depuis le serveur :
  // un module activé/désactivé dans le catalogue admin est visible immédiatement,
  // sans action préalable sur un module existant. (refresh = référence stable du
  // store — pas de risque de boucle d'effet.)
  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Familles A→Z ; versions dans l'ordre croissant (groupPluginFamilies).
  const byId = new Map(authorizedModules.map((m) => [m.id, m]));
  const families: Array<[string, ModuleDef[]]> = groupPluginFamilies(authorizedModules.map((m) => m.id))
    .map(([family, ids]) => [family, ids.map((id) => byId.get(id)!).filter(Boolean)] as [string, ModuleDef[]])
    .sort(([a], [b]) => a.localeCompare(b));

  // Familles multi-versions REPLIÉES par défaut ; mono-version toujours visibles.
  const [openFamilies, setOpenFamilies] = useState<Set<string>>(
    () => new Set(families.filter(([, entries]) => entries.length === 1).map(([family]) => family)),
  );

  function toggleFamily(family: string) {
    setOpenFamilies((prev) => {
      const next = new Set(prev);
      if (next.has(family)) next.delete(family);
      else next.add(family);
      return next;
    });
  }

  if (!user) return null;

  return (
    <div className="flex flex-col gap-3">
      <p className="text-xs text-muted-foreground">{t('profile.modules.hint')}</p>
      {families.length === 0 ? (
        <p className="rounded-lg border border-dashed px-4 py-6 text-center text-xs text-muted-foreground">
          {t('profile.modules.empty')}
        </p>
      ) : (
        <div className="flex flex-col gap-3">
          {families.map(([family, entries]) => {
            const multi = entries.length > 1;
            if (!multi) {
              const m = entries[0];
              return (
                <div key={family} className="divide-y rounded-xl border">
                  <VersionRow
                    mod={m}
                    checked={user.selectedModuleIds.includes(m.id)}
                    multi={false}
                    onToggle={(id) => void toggleModule(id)}
                  />
                </div>
              );
            }
            const open = openFamilies.has(family);
            return (
              <div key={family} className="rounded-xl border">
                <button
                  type="button"
                  onClick={() => toggleFamily(family)}
                  aria-expanded={open}
                  className="flex w-full items-center gap-2 px-4 py-3 text-left transition-colors hover:bg-secondary/50"
                >
                  {open ? (
                    <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" />
                  ) : (
                    <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
                  )}
                  <span className="text-sm font-medium">{entries[0].name}</span>
                  <span className="text-xs text-muted-foreground">
                    {t('admin.catalog.versionsCount', { n: entries.length })}
                  </span>
                  <span className="ml-auto hidden text-[10px] uppercase tracking-wide text-muted-foreground sm:block">
                    {family}
                  </span>
                </button>
                {open && (
                  <div className="divide-y border-t">
                    {entries.map((m) => (
                      <VersionRow
                        key={m.id}
                        mod={m}
                        checked={user.selectedModuleIds.includes(m.id)}
                        multi
                        indented
                        onToggle={(id) => void toggleModule(id)}
                      />
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
