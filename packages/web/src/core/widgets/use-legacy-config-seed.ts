import { useEffect, useRef } from 'react';
import { getScopePage, type UserConfigPage } from '@prox4u/shared';
import { useUserConfig } from '../../store/user-config';

/**
 * Plan 02 G.4 « option b » (décision 2026-12-18 — indépendance v5 ↔ versions
 * gelées) : une clé user-config PROPRE à v5 (`overviewV5` / `endpointViewV5` /
 * `nodePageV5`) est **initialisée depuis la clé legacy** (`overview` /
 * `endpointView` / `nodePage`, lues par v2/v3/v4) au **premier accès v5** —
 * continuité des dispositions une fois, puis indépendance totale : tout
 * réglage v5 écrit sa clé propre et ne modifie PLUS la disposition des
 * versions gelées (et réciproquement).
 *
 * Garde-fous :
 * - **une seule fois par navigateur** (marqueur `localStorage`) : après un
 *   « Réinitialiser la disposition » v5 (qui supprime la clé propre), le seed
 *   ne se relance PAS — le reset doit donner les défauts, pas la clé legacy ;
 * - n'écrit QUE si la clé propre est absente ET la clé legacy présente
 *   (nouvel utilisateur sans historique → rien ; layout déjà seedé → rien) ;
 * - attend `status === 'ready'` (la config arrive de façon asynchrone après
 *   l'auth — seeder sur `null` écraserait le travail de l'utilisateur) ;
 * - copie défensive `{ ...legacy }` (jamais de référence partagée entre les
 *   deux clés — un PUT v5 ne mute pas l'objet legacy en mémoire).
 *
 * Les pages à scope (endpointView/nodePage) seedent **scope par scope**
 * (marqueur par scope) : chaque cluster / nœud visité en v5 récupère sa
 * disposition v4 le premier fois uniquement.
 */
export function useLegacyConfigSeed(opts: {
  /** Clé PROPRE v5 ('overviewV5' / 'endpointViewV5' / 'nodePageV5'). */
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