import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { Boxes, Check, HardDrive, LayoutGrid, Monitor, Router, Search, Server, X } from 'lucide-react';
// (CAT_ICON utilise Boxes/Check/HardDrive/LayoutGrid/Monitor/Router/Server ; Search + X : champ et pastilles)
import {
  SEARCH_CATEGORIES,
  buildSearchIndex,
  normalizeSearch,
  parsePluginVersion,
  searchGlobal,
  type NetworkTopology,
  type SearchCategory,
  type SearchItem,
} from '@prox4u/shared';
import { useMulti } from '../../core/data/use-endpoint';
import { useAuth } from '../../store/auth';
import { registry } from '../../core/plugin/registry';

/**
 * Recherche globale (centre de la topbar) — index construit depuis les snapshots
 * WS déjà en mémoire (zéro API) + ponts réseau via GET /api/network-topology
 * (fetch paresseux au premier focus, repli silencieux : catégorie vide en cas d'échec).
 *
 * Préfiltre multi-sélection (5 catégories max) : rien de coché = recherche sur tout.
 * Raccourci Ctrl+K / ⌘K ; ↑/↓ naviguent, Entrée ouvre, Échap ferme.
 */

const CAT_ICON: Record<SearchCategory, typeof Monitor> = {
  vm: Monitor,
  node: Server,
  cluster: Boxes,
  storage: HardDrive,
  network: Router,
  page: LayoutGrid,
};

const STATE_TONE: Record<NonNullable<SearchItem['state']>, 'ok' | 'warn' | 'crit' | 'default'> = {
  running: 'ok',
  online: 'ok',
  stopped: 'default',
  paused: 'warn',
  unknown: 'warn',
  offline: 'crit',
};

/**
 * Famille de plugin requise pour que la destination d'une catégorie soit accessible.
 * Un deep-link vers un module désactivé tomberait sur « ModuleDisabled » : la catégorie
 * est donc masquée du préfiltre ET des résultats tant que le module ne l'est pas
 * (même source que la sidebar : `visibleModuleIds` = autorisé ∩ préférences).
 */
const CAT_FAMILY: Record<SearchCategory, string> = {
  vm: 'vm-view',
  node: 'hypervision',
  cluster: 'hypervision',
  storage: 'storage',
  network: 'network',
  // #62 — les pages ne dépendent PAS d'une famille unique : chaque entrée est
  // déjà restreinte aux versions VISIBLES de l'user à sa construction (ci-dessous)
  // → la catégorie est toujours visible (chaîne vide = jamais dans `fams`).
  page: '',
};

export function GlobalSearch() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const multi = useMulti();

  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [filterOpen, setFilterOpen] = useState(false);
  const [cats, setCats] = useState<SearchCategory[]>([]);
  const [activeIdx, setActiveIdx] = useState(0);
  const [topos, setTopos] = useState<NetworkTopology[] | null>(null);

  const wrapRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const topoFetched = useRef(false);

  // Fetch paresseux des ponts (premier focus) — best-effort, jamais bloquant.
  const fetchTopos = () => {
    if (topoFetched.current) return;
    topoFetched.current = true;
    void fetch('/api/network-topology')
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { topologies?: NetworkTopology[] } | null) => setTopos(d?.topologies ?? null))
      .catch(() => setTopos(null));
  };

  // #62 — entrées PAGES : même source que le menu latéral (PluginMenu) —
  // registry ∩ versions VISIBLES de l'user (autorisées ∩ préférences profil),
  // clé composée `pluginId:menuId` (ids de menu non uniques entre versions),
  // href `?v=<pluginId>` pour les versions inactives (comme le menu).
  const visibleVersionIds = useAuth((s) => s.visibleVersionIds);
  const pageItems = useMemo<SearchItem[]>(() => {
    const activeIds = new Set(registry.active().map((p) => p.manifest.id));
    return registry
      .initialized()
      .filter((p) => visibleVersionIds.includes(p.manifest.id))
      .flatMap((p) =>
        (p.manifest.menu ?? []).map((item) => {
          const family = parsePluginVersion(p.manifest.id).family;
          const href = activeIds.has(p.manifest.id)
            ? item.to
            : `${item.to}${item.to.includes('?') ? '&' : '?'}v=${p.manifest.id}`;
          const title = t(item.labelKey);
          return {
            id: `page:${p.manifest.id}:${item.id}`,
            category: 'page' as const,
            title,
            subtitle: family,
            href,
            state: null,
            haystack: normalizeSearch(`${title} ${item.labelKey} ${p.manifest.id} ${family}`),
          };
        }),
      );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visibleVersionIds, t]);

  const index = useMemo(() => [...buildSearchIndex(multi?.endpoints ?? [], topos), ...pageItems], [multi, topos, pageItems]);

  // Catégories visibles selon les modules de l'utilisateur (bug : un module retiré
  // continuait d'apparaître au préfiltre → deep-links vers « ModuleDisabled »).
  const visibleModuleIds = useAuth((s) => s.visibleModuleIds);
  const visibleCats = useMemo(() => {
    const fams = new Set(visibleModuleIds.map((id) => parsePluginVersion(id).family));
    // #62 — « page » jamais filtrée par famille (entrées déjà restreintes aux
    // versions visibles à la construction de l'index).
    return SEARCH_CATEGORIES.filter((c) => c === 'page' || fams.has(CAT_FAMILY[c]));
  }, [visibleModuleIds]);
  // Une chip dont la catégorie devient invisible (retrait module en direct) est retirée.
  useEffect(() => {
    setCats((prev) => {
      const next = prev.filter((c) => visibleCats.includes(c));
      return next.length === prev.length ? prev : next;
    });
  }, [visibleCats]);

  const results = useMemo(
    () => searchGlobal(index, query, cats).filter((r) => visibleCats.includes(r.category)),
    [index, query, cats, visibleCats],
  );

  // Groupés par catégorie, dans SEARCH_CATEGORIES (ordre d'affichage fixe).
  const groups = useMemo(
    () =>
      SEARCH_CATEGORIES.filter((c) => visibleCats.includes(c))
        .map((cat) => ({ cat, items: results.filter((r) => r.category === cat) }))
        .filter((g) => g.items.length > 0),
    [results, visibleCats],
  );

  // Clic extérieur → fermeture du dropdown + du popover de filtre.
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) {
        setOpen(false);
        setFilterOpen(false);
      }
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, []);

  // Raccourci global Ctrl+K / ⌘K.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        fetchTopos();
        inputRef.current?.focus();
        setOpen(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      setOpen(false);
      setFilterOpen(false);
      inputRef.current?.blur();
      return;
    }
    if (!open || groups.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIdx((i) => (i + 1) % results.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIdx((i) => (i - 1 + results.length) % results.length);
    } else if (e.key === 'Enter' && results[activeIdx]) {
      e.preventDefault();
      go(results[activeIdx]);
    }
  };

  const go = (item: SearchItem) => {
    setOpen(false);
    setFilterOpen(false);
    navigate(item.href);
  };

  const toggleCat = (cat: SearchCategory) => {
    setCats((prev) => (prev.includes(cat) ? prev.filter((c) => c !== cat) : [...prev, cat]));
    setActiveIdx(0);
  };

  return (
    <div ref={wrapRef} className="relative w-full">
      <div className="flex h-9 items-center gap-1 rounded-lg border bg-background pl-2.5 pr-1.5 focus-within:ring-1 focus-within:ring-ring">
        <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        <input
          ref={inputRef}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActiveIdx(0);
            setOpen(true);
          }}
          onFocus={() => {
            fetchTopos();
            setOpen(true);
          }}
          onKeyDown={onKeyDown}
          placeholder={t('search.placeholder')}
          className="h-full min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
          aria-label={t('search.placeholder')}
          role="combobox"
          aria-expanded={open && query.trim() !== ''}
          aria-controls="global-search-listbox"
          aria-autocomplete="list"
          aria-activedescendant={open && groups.length > 0 ? `gs-opt-${activeIdx}` : undefined}
        />
        {/* Pastilles des filtres actifs + bouton préfiltre */}
        {cats.map((c) => (
          <button
            key={c}
            type="button"
            onClick={() => toggleCat(c)}
            className="flex shrink-0 items-center gap-0.5 rounded-md bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary hover:bg-primary/20"
            title={t('search.removeFilter')}
          >
            {t(`search.cat.${c}`)}
            <X className="h-2.5 w-2.5" />
          </button>
        ))}
        <button
          type="button"
          onClick={() => {
            fetchTopos();
            setFilterOpen((v) => !v);
            setOpen(false);
          }}
          className={`flex shrink-0 items-center rounded-md p-1.5 hover:bg-muted ${cats.length > 0 ? 'text-primary' : 'text-muted-foreground'}`}
          title={t('search.filter')}
        >
          <FilterGlyph active={cats.length > 0} />
        </button>
      </div>

      {/* Popover préfiltre (multi-sélection) */}
      {filterOpen && (
        <div className="absolute right-0 top-full z-50 mt-1 w-56 rounded-lg border bg-card p-1 shadow-lg">
          <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
            {t('search.filter')}
          </div>
          {SEARCH_CATEGORIES.filter((c) => visibleCats.includes(c)).map((c) => {
            const Icon = CAT_ICON[c];
            const checked = cats.includes(c);
            return (
              <button
                key={c}
                type="button"
                onClick={() => toggleCat(c)}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-muted"
              >
                <span
                  className={`flex h-3.5 w-3.5 items-center justify-center rounded border ${checked ? 'border-primary bg-primary text-primary-foreground' : 'border-muted-foreground/40'}`}
                >
                  {checked && <Check className="h-2.5 w-2.5" />}
                </span>
                <Icon className="h-3.5 w-3.5 text-muted-foreground" />
                {t(`search.cat.${c}`)}
              </button>
            );
          })}
          <div className="border-t px-2 py-1 text-[10px] text-muted-foreground">{t('search.filterHint')}</div>
        </div>
      )}

      {/* Dropdown de résultats */}
      {open && query.trim() !== '' && (
        <div
          id="global-search-listbox"
          role="listbox"
          aria-label={t('search.placeholder')}
          className="absolute left-0 right-0 top-full z-50 mt-1 max-h-96 overflow-y-auto rounded-lg border bg-card shadow-lg"
        >
          {groups.length === 0 ? (
            <div className="px-3 py-4 text-center text-xs text-muted-foreground">{t('search.noResults')}</div>
          ) : (
            groups.map((g) => {
              const Icon = CAT_ICON[g.cat];
              return (
                <div key={g.cat} role="group" aria-label={t(`search.cat.${g.cat}`)}>
                  <div className="sticky top-0 flex items-center gap-1.5 border-b bg-muted/60 px-3 py-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground backdrop-blur">
                    <Icon className="h-3 w-3" />
                    {t(`search.cat.${g.cat}`)}
                    <span className="ml-auto rounded bg-muted px-1 font-mono">{g.items.length}</span>
                  </div>
                  {g.items.map((item) => {
                    const idx = results.indexOf(item);
                    const active = idx === activeIdx;
                    return (
                      <button
                        key={item.id}
                        id={`gs-opt-${idx}`}
                        type="button"
                        role="option"
                        aria-selected={active}
                        onClick={() => go(item)}
                        onMouseEnter={() => setActiveIdx(idx)}
                        className={`flex w-full items-center gap-2 py-1.5 pl-14 pr-3 text-left text-xs ${active ? 'bg-muted' : ''}`}
                      >
                        <Icon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        <span className="min-w-0 flex-1 truncate font-medium">{item.title}</span>
                        {item.state && (
                          <span
                            className={`shrink-0 rounded-full px-1.5 py-0.5 text-[9px] font-semibold ${STATE_TONE[item.state] === 'ok' ? 'bg-ok/15 text-ok' : STATE_TONE[item.state] === 'crit' ? 'bg-crit/15 text-crit' : STATE_TONE[item.state] === 'warn' ? 'bg-warn/15 text-warn' : 'bg-muted text-muted-foreground'}`}
                          >
                            {item.state === 'running'
                              ? t('vm.status.running')
                              : item.state === 'stopped'
                                ? t('vm.status.stopped')
                                : item.state === 'paused'
                                  ? t('vm.status.paused')
                                  : item.state === 'unknown'
                                    ? t('vm.status.unknown')
                                    : item.state === 'online'
                                      ? t('nodes.online')
                                      : t('nodes.offline')}
                          </span>
                        )}
                        <span className="hidden shrink-0 text-[10px] text-muted-foreground sm:block">{item.subtitle}</span>
                      </button>
                    );
                  })}
                </div>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}

/** Glyphe « entonnoir » du bouton préfiltre (accentué quand des filtres sont actifs). */
function FilterGlyph({ active }: { active: boolean }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={`h-3.5 w-3.5 ${active ? 'fill-primary/20' : ''}`}
    >
      <polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3" />
    </svg>
  );
}