import { useEffect, useRef } from 'react';
import { getScopePage, type UserConfigPage } from '@prox4u/shared';
import { useUserConfig } from '../../../store/user-config';

/**
 * Seed local v6 : `overviewV6` / `endpointViewV6` / `nodePageV6` sont initialisés
 * une fois depuis les clés v5 correspondantes, puis restent indépendants. Le
 * hook core v5 n'est pas modifié. Un marqueur localStorage évite de réécrire une
 * disposition après un reset v6 ; la config attend `status === 'ready'`.
 *
 * Les pages scopées seedent scope par scope (un marqueur par cluster/nœud).
 */
export function useLegacyConfigSeed(opts: {
  /** Clé PROPRE v6 ('overviewV6' / 'endpointViewV6' / 'nodePageV6'). */
  page: UserConfigPage;
  /** Clé legacy lue par les versions gelées ('overview' / 'endpointView' / 'nodePage'). */
  legacyPage: UserConfigPage;
  /** Scope pour les pages scopées (undefined pour les pages à layout unique). */
  scope?: string;
  /** Marqueur localStorage (une entrée par page + par scope). */
  marker: string;
}): void {
  const { page, legacyPage, scope, marker } = opts;
  const updatePage = useUserConfig((s) => s.updatePage);
  const status = useUserConfig((s) => s.status);
  const done = useRef(false);

  useEffect(() => {
    if (done.current || status !== 'ready') return;
    try {
      if (localStorage.getItem(marker)) {
        done.current = true;
        return;
      }
    } catch {
      // localStorage indisponible (navigation privée…) → seed quand même (au pire une fois par session)
    }
    const cfg = useUserConfig.getState().config;
    if (!cfg) {
      done.current = true;
      return;
    }
    const legacy = getScopePage(cfg, legacyPage, scope);
    const current = getScopePage(cfg, page, scope);
    if (!legacy || current) {
      done.current = true;
      return;
    }
    updatePage(page, scope, { ...legacy });
    try {
      localStorage.setItem(marker, '1');
    } catch {
      // silencieux — le seed rejouera au prochain mount (sans risque : current existera alors)
    }
    done.current = true;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, updatePage, page, legacyPage, scope, marker]);
}