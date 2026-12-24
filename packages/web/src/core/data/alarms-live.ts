import { create } from 'zustand';
import type { AlarmsLivePayload } from '@prox4u/shared';

/**
 * ALM-D (plan 32 vague 2, règle K5) — OVERLAY VIVANT des règles d'alarme.
 *
 * Alimenté par le message WS « alarms » (publié par l'engine sur le canal bus
 * `alarms` à la fin de chaque tick, relayé par le hub WS). La page v2
 * (`centreon-nsca_v2/pages/rules.tsx`) le fusionne par `id` sur le GET
 * /api/alarms — état, valeur, dernier envoi, ack et sourdine suivent le
 * moteur en direct, sans rechargement.
 *
 * `live = null` → jamais reçu (démarrage, serveur sans engine, message perdu) :
 * la page reste sur les données du GET et retombe sur son polling de repli
 * (30 s, suspendu onglet caché). Pas de persistance : donnée vivante éphémère
 * (le store serveur `alarm-runtime.json` fait foi au rechargement).
 */
interface AlarmsLiveState {
  live: AlarmsLivePayload | null;
  setLive: (payload: AlarmsLivePayload) => void;
}

export const useAlarmsLive = create<AlarmsLiveState>((set) => ({
  live: null,
  setLive: (payload) => set({ live: payload }),
}));