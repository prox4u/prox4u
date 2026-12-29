import { useEffect, useRef } from 'react';

/**
 * Minuteur périodique GATED par la visibilité de l'onglet — même hook que
 * centreon-nsca_v2/vm-view_v5 (copie par plugin — pattern établi) : tant que
 * l'onglet est caché, le minuteur est ARRÊTÉ (aucun fetch, aucun re-render) ;
 * au retour visible, rechargement immédiat puis reprise.
 *
 * INF-E (plan 54 — D7) : la carte « Sauvegardes » poll son état toutes les
 * 5 min — inutile de poller onglet caché. Le callback est conservé dans une
 * ref (« latest ref ») : l'effet ne relance pas le minuteur à chaque render.
 */
export function useVisibilityInterval(fn: () => void, ms: number): void {
  const fnRef = useRef(fn);
  fnRef.current = fn;

  useEffect(() => {
    let id: ReturnType<typeof setInterval> | null = null;
    const stop = () => {
      if (id !== null) {
        clearInterval(id);
        id = null;
      }
    };
    const start = () => {
      if (id === null && document.visibilityState === 'visible') {
        id = setInterval(() => fnRef.current(), ms);
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        stop();
        fnRef.current(); // rechargement immédiat au retour sur l'onglet
        start();
      } else {
        stop();
      }
    };
    start();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [ms]);
}