import { useEffect, useRef } from 'react';

/**
 * VMS-B (B5) — minuteur périodique GATED par la visibilité de l'onglet : tant
 * que l'onglet est caché (autre onglet, fenêtre minimisée), le minuteur est
 * ARRÊTÉ — aucun fetch, aucun re-render ; au retour visible, rechargement
 * immédiat puis reprise. Remplace le `setInterval(fn, ms)` brut des monitors /
 * cartes (la v4 pollait toutes les 60 s même onglet caché — appels inutile).
 *
 * Le callback est conservé dans une ref (« latest ref ») : l'effet ne relance
 * pas le minuteur à chaque render. Équivalent comportemental de `setInterval`
 * visible + un rechargement au retour sur l'onglet (données fraîches).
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