import { useEffect, useRef } from 'react';
import type { AlarmsLivePayload, MultiDashboardSnapshot } from '@prox4u/shared';
import { useAlarmsLive } from './alarms-live';
import { useDashboard } from './dashboard';
import { useAuth } from '../../store/auth';

/**
 * Connexion WebSocket avec reconnexion exponentielle (1 s → 5 s max) + retry
 * IMMÉDIAT quand le réseau revient ou que l'onglet redevient visible.
 * Le serveur pousse un snapshot multi-endpoints toutes les 5 s + un au connect.
 *
 * Plafond 5 s (et non 30 s) : une supervision doit savoir VITE ; la rampe
 * 1/2/4/5 évite de marteler un serveur réellement en panne. Sans plafond bas,
 * un restart serveur (~25 s down) laissait l'indicateur « Reconnecting… »
 * traîner ~31-45 s (backoff déjà monté quand le serveur repoussait). GitHub #68.
 */
const MAX_WS_RETRY_MS = 5_000;

export function useSnapshotStream(): void {
  const setMulti = useDashboard((s) => s.setMulti);
  const setWsConnected = useDashboard((s) => s.setWsConnected);
  const retryRef = useRef(0);

  useEffect(() => {
    let ws: WebSocket | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;

    const connect = () => {
      if (stopped) return;
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      ws = new WebSocket(`${proto}://${location.host}/ws`);
      ws.onopen = () => {
        retryRef.current = 0;
        setWsConnected(true);
      };
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data as string) as { type: string; data: unknown };
          if (msg.type === 'snapshot') setMulti(msg.data as MultiDashboardSnapshot);
          // ALM-D (plan 32 vague 2, K5) — overlay vivant des alarmes (canal bus
          // « alarms » publié par l'engine en fin de tick, relayé par le hub).
          // Validation minimaliste (tableau) — données same-origin de confiance.
          if (msg.type === 'alarms') {
            const d = msg.data as { generatedAt?: unknown; rules?: unknown } | null;
            if (d && Array.isArray(d.rules)) {
              useAlarmsLive.getState().setLive({
                generatedAt: typeof d.generatedAt === 'number' ? d.generatedAt : Date.now(),
                rules: d.rules as AlarmsLivePayload['rules'],
              });
            }
          }
        } catch {
          // message invalide : ignoré
        }
      };
      ws.onclose = () => {
        setWsConnected(false);
        if (stopped) return;
        void onConnectionLost();
      };
      ws.onerror = () => ws?.close();
    };

    /**
     * Perte de connexion — distinguer la CAUSE (GitHub #68) :
     * - `401` sur /api/auth/me = session expirée/invalidée (restart serveur →
     *   sessions en mémoire) : le handshake WS ne repassera JAMAIS (cookie
     *   morte) → on délègue au store auth (refresh → UNAUTHED → AppShell
     *   démonté → ProtectedRoute → /login) au lieu de boucler sur
     *   « Reconnecting… » à l'infini ;
     * - sinon (serveur injoignable, réseau coupé) = panne transitoire →
     *   retry backoff plafonné ≤ 5 s.
     */
    const onConnectionLost = async () => {
      let sessionDead = false;
      try {
        const res = await fetch('/api/auth/me', { credentials: 'same-origin', cache: 'no-store' });
        sessionDead = res.status === 401;
      } catch {
        sessionDead = false; // serveur injoignable → transitoire
      }
      if (stopped) return;
      if (sessionDead) {
        void useAuth.getState().refresh(); // 401 → UNAUTHED → /login
        return;
      }
      const delay = Math.min(MAX_WS_RETRY_MS, 1000 * 2 ** retryRef.current++);
      timer = setTimeout(connect, delay);
    };

    /**
     * Retry immédiat : remise à zéro du backoff + connexion sans attendre le
     * timer en cours si le WS est mort. Déclenché par `online` (réseau revient)
     * et `visibilitychange` → visible (retour sur l'onglet / réveil du laptop)
     * — sinon le backoff plafonné laisserait l'utilisateur sur « Reconnecting… »
     * plusieurs secondes alors que le lien est disponible (GitHub #68).
     */
    const kick = () => {
      if (stopped) return;
      retryRef.current = 0;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) connect();
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') kick();
    };
    window.addEventListener('online', kick);
    document.addEventListener('visibilitychange', onVisible);

    connect();
    return () => {
      stopped = true;
      window.removeEventListener('online', kick);
      document.removeEventListener('visibilitychange', onVisible);
      if (timer) clearTimeout(timer);
      ws?.close();
    };
  }, [setMulti, setWsConnected]);
}