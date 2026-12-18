import { useCallback } from 'react';
import type { PageConfig, WidgetSettingValue } from '@prox4u/shared';
import { useUserConfig } from '../../store/user-config';

/**
 * S6.3 (OVW-G, plan 15) — Réglage par carte PERSISTÉ.
 *
 * Lit / écrit `config.pages[page].settings[widgetId][key]` (PageConfig schéma 2,
 * S6.2) via le store user-config (PUT débridé 800 ms — même canal que les
 * drag/resize). Valeur par défaut si absente OU de type inattendu (donnée
 * corrompue / schéma futur → jamais de crash, jamais de valeur inventée).
 *
 * Écriture « settings-seule » : si la page n'a JAMAIS été personnalisée, un
 * PageConfig minimal `{ layout: [], library: [], settings }` est posé —
 * mergePageConfig reconnaît ce cas (layout vide + bibliothèque vide) et retombe
 * sur le layout par défaut design : la grille ne devient pas une pile verticale.
 *
 * Portée : pages À SCOPE UNIQUE (Vue d'ensemble — `overview` pour v2/v3/v4,
 * `overviewV5` pour v5 : clés PROPREMENT v5, indépendance des dispositions
 * v5 ↔ versions gelées — plan 02 G.4 option b). Les pages scopées
 * (endpointView/nodePage…) passeront par une surcharge avec `scope` quand un
 * réglage par carte en aura besoin.
 *
 * @param page     page à scope unique ('overview' | 'overviewV5')
 * @param widgetId id du widget dans le catalogue de la page (ex. 'res-cpu')
 * @param key      clé du réglage (ex. 'timeframe', 'endpoint')
 * @param defaut   valeur par défaut (détermine aussi le type attendu)
 */
export function useWidgetSetting<T extends WidgetSettingValue>(
  page: 'overview' | 'overviewV5',
  widgetId: string,
  key: string,
  defaut: T,
): [T, (v: T) => void] {
  const stored = useUserConfig((s) => (page === 'overviewV5' ? s.config?.pages.overviewV5 : s.config?.pages.overview));
  const updatePage = useUserConfig((s) => s.updatePage);
  const raw: unknown = stored?.settings?.[widgetId]?.[key];
  // Type inattendu (corruption / ancien schéma) → défaut (jamais de valeur fausse).
  const value = (typeof raw === typeof defaut ? raw : defaut) as T;
  const set = useCallback(
    (v: T) => {
      // Lecture de l'état COURANT du store (pas le `stored` capturé) : des
      // écritures consécutives dans le même tick (ex. le sélecteur d'en-tête
      // écrit les 3 graphiques res d'un coup) doivent CUMULER, pas s'écraser
      // mutuellement (zustand `set` est synchrone → getState() est à jour).
      const cfg = useUserConfig.getState().config;
      const storedNow = page === 'overviewV5' ? cfg?.pages.overviewV5 : cfg?.pages.overview;
      const base: PageConfig = storedNow ?? { layout: [], library: [] };
      const settings: NonNullable<PageConfig['settings']> = { ...(base.settings ?? {}) };
      settings[widgetId] = { ...(settings[widgetId] ?? {}), [key]: v };
      updatePage(page, undefined, { ...base, settings });
    },
    [updatePage, page, widgetId, key],
  );
  return [value, set];
}
