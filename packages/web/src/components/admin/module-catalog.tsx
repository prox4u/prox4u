import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, ChevronDown, ChevronRight, X } from 'lucide-react';
import { groupPluginFamilies, parsePluginVersion, type ModuleDef } from '@prox4u/shared';
import type { Plugin } from '../../core/plugin/types';
import { adminApi } from '../../lib/auth-api';
import { useAuth } from '../../store/auth';
import { VersionBadge } from '../ui/version-badge';

interface Props {
  /** Catalogue du serveur — UNE ENTRÉE PAR VERSION, chacune avec SON état global. */
  modules: ModuleDef[];
  /** TOUS les plugins enregistrés (toutes versions) — pour le semver affiché. */
  plugins: Plugin[];
  onDone: () => void;
}

interface RowProps {
  mod: ModuleDef;
  manifest: Plugin['manifest'] | undefined;
  /** true = la famille a plusieurs versions → badge vN sur la ligne. */
  multi: boolean;
  /** true = ligne d'un accordéon famille → indentée de 40 px sous l'en-tête. */
  indented?: boolean;
  busy: boolean;
  onToggle: (m: ModuleDef) => void;
}

/** Ligne d'une version : nom + badge vN, description + semver, id, toggle « pour tout le monde ». */
function VersionRow({ mod, manifest, multi, indented = false, busy, onToggle }: RowProps) {
  const { t } = useTranslation();
  return (
    // pl-10 (40 px) : décalage des versions dépliées vers la droite pour la
    // lisibilité (enfants de la famille — indentées sous l'en-tête de l'accordéon).
    <div className={`flex flex-wrap items-center gap-3 py-3 pr-4 ${indented ? 'pl-10' : 'px-4'}`}>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
          {mod.name}
          {/* Badge seulement si la famille a plusieurs versions (sinon c'est du bruit). */}
          {multi && <VersionBadge pluginId={mod.id} />}
        </div>
        <div className="truncate text-xs text-muted-foreground">
          {mod.description}
          {manifest && <span className="text-muted-foreground/60"> · {manifest.version}</span>}
        </div>
      </div>
      <span className="hidden text-[10px] uppercase tracking-wide text-muted-foreground sm:block">{mod.id}</span>
      <button
        type="button"
        onClick={() => onToggle(mod)}
        disabled={busy}
        title={t('admin.catalog.global')}
        className={`flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition-colors disabled:opacity-50 ${
          mod.globallyEnabled ? 'bg-primary' : 'bg-muted-foreground/30'
        }`}
      >
        <span
          className={`flex h-4 w-4 items-center justify-center rounded-full bg-white shadow transition-transform ${
            mod.globallyEnabled ? 'translate-x-4' : ''
          }`}
        >
          {mod.globallyEnabled ? (
            <Check className="h-3 w-3 text-primary" />
          ) : (
            <X className="h-3 w-3 text-muted-foreground/60" />
          )}
        </span>
      </button>
    </div>
  );
}

/**
 * Catalogue global des modules : le serveur tient UNE ENTRÉE PAR VERSION
 * (v1 = id de famille, vN = `<famille>_vN`), chacune avec SON propre toggle
 * « pour tout le monde » — cliquer sur v1 n'a AUCUN effet sur v2 et réciproque.
 * TOUTES les versions sont disponibles (menu, profil, ?v=<id>) ; la plus récente
 * sert de version canonique sur l'URL partagée. Badges vN seulement en famille
 * multi-versions. Les autorisations par groupe se gèrent dans l'onglet Groupes
 * (au niveau famille).
 *
 * Affichage : REGROUPÉ PAR FAMILLE (familles triées A→Z) — une famille
 * multi-versions est un ACCORDÉON repliable (replié par défaut, pour ne pas
 * noyer la liste), une famille mono-version une carte simple. Les toggles
 * restent PAR VERSION (inchangés).
 */
export function ModuleCatalog({ modules, plugins, onDone }: Props) {
  const { t } = useTranslation();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const manifestById = new Map(plugins.map((p) => [p.manifest.id, p.manifest]));
  const byId = new Map(modules.map((m) => [m.id, m]));

  // Masque les entrées « fantôme » : une entrée catalogue SANS plugin enregistré
  // (id exact absent) est cachée quand une AUTRE version de sa famille en a un —
  // ex. la famille `wall` (re-créée par reconcileModules depuis DEFAULT_MODULES)
  // face au vrai plugin `wall_v1` : sans ce filtre, les deux s'affichent « v1 »
  // (doublon). Le fantôme reste inerte en base (aucun plugin ne le porte) ; une
  // famille SANS aucun plugin enregistré (versions gelées non enregistrées) est
  // laissée intacte (aucune entrée cachée).
  const pluginIds = new Set(plugins.map((p) => p.manifest.id));
  const familyHasPlugin = new Set<string>();
  for (const m of modules) {
    if (pluginIds.has(m.id)) familyHasPlugin.add(parsePluginVersion(m.id).family);
  }
  const visibleModules = modules.filter(
    (m) => pluginIds.has(m.id) || !familyHasPlugin.has(parsePluginVersion(m.id).family),
  );

  // Familles A→Z ; versions dans l'ordre croissant (groupPluginFamilies).
  const families: Array<[string, ModuleDef[]]> = groupPluginFamilies(visibleModules.map((m) => m.id))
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

  async function toggle(mod: ModuleDef) {
    if (busyId) return;
    setBusyId(mod.id);
    setError(null);
    try {
      // Bascule l'entrée de CETTE version seulement (id exact, pas la famille).
      await adminApi.setModuleGlobal(mod.id, !mod.globallyEnabled);
      onDone();
      // Re-hydrate /me : le menu du sidebar de l'admin se met à jour aussitôt.
      void useAuth.getState().refresh();
    } catch {
      setError(t('admin.error.generic'));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <p className="text-xs text-muted-foreground">{t('admin.catalog.hint')}</p>
      {error && (
        <p role="alert" className="rounded-lg border border-crit/30 bg-crit/10 px-3 py-2 text-xs text-crit">
          {error}
        </p>
      )}
      {/* UNE CARTE PAR FAMILLE : accordéon si multi-versions, carte simple sinon. */}
      <div className="flex flex-col gap-3">
        {families.map(([family, entries]) => {
          const multi = entries.length > 1;
          if (!multi) {
            const m = entries[0];
            return (
              <div key={family} className="rounded-xl border">
                <VersionRow
                  mod={m}
                  manifest={manifestById.get(m.id)}
                  multi={false}
                  busy={busyId !== null}
                  onToggle={(mod) => void toggle(mod)}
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
                      manifest={manifestById.get(m.id)}
                      multi
                      indented
                      busy={busyId !== null}
                      onToggle={(mod) => void toggle(mod)}
                    />
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
