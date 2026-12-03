import { useEffect, useRef } from 'react';
import type { MultiDashboardSnapshot } from '@prox4u/shared';
import { useDashboard } from './dashboard';

/**
 * Connexion WebSocket avec reconnexion exponentielle (1 s → 30 s max).
 * Le serveur pousse un snapshot multi-endpoints toutes les 5 s + un au connect.
 */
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
          const msg = JSON.parse(ev.data as string) as { type: string; data: MultiDashboardSnapshot };
          if (msg.type === 'snapshot') setMulti(msg.data);
        } catch {
          // message invalide : ignoré
        }
      };
      ws.onclose = () => {
        setWsConnected(false);
        if (stopped) return;
        const delay = Math.min(30_000, 1000 * 2 ** retryRef.current++);
        timer = setTimeout(connect, delay);
      };
      ws.onerror = () => ws?.close();
    };

    connect();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      ws?.close();
    };
  }, [setMulti, setWsConnected]);
}
