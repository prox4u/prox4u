import { create } from 'zustand';
import type { MultiDashboardSnapshot, OvercommitRiskResponse } from '@prox4u/shared';
import { fetchCapacity, fetchOvercommitRisk, fetchOvercommitRisks, fetchTrends } from '../api/apiClient';
import type { CapacityResponse, TrendsResponse } from '../api/types';

/** Échantillon de sparkline (1 point par snapshot WS ≈ 5 s, 60 pts = 5 min). */
export interface SparkPoint {
  time: number;
  cpuPct: number;
  ramPct: number;
  storagePct: number;
  vmsRunning: number;
  rxBps: number;
  txBps: number;
}

const SPARK_MAX = 60;

interface DashboardState {
  /** snapshot multi-endpoints (WS + /api/dashboard) */
  multi: MultiDashboardSnapshot | null;
  wsConnected: boolean;
  /** données lourdes par endpoint (capacity planning, tendances 7 j) */
  capacity: Record<string, CapacityResponse>;
  trends: Record<string, TrendsResponse>;
  /** risque de surallocation dynamique par endpoint (pire cas p95 7 j) */
  risk: Record<string, OvercommitRiskResponse>;
  /** ring buffer des derniers snapshots par endpoint (sparklines) */
  spark: Record<string, SparkPoint[]>;
  error: string | null;
  setMulti: (m: MultiDashboardSnapshot) => void;
  setWsConnected: (v: boolean) => void;
  loadHeavy: (endpointId: string) => Promise<void>;
  loadRisk: (endpointId: string) => Promise<void>;
  /** OVW-D (plan 49 D6) — risque groupé TOUT PARC (un seul appel `?endpoints=`). */
  loadRisks: (endpointIds: string[]) => Promise<void>;
}

export const useDashboard = create<DashboardState>((set, get) => ({
  multi: null,
  wsConnected: false,
  capacity: {},
  trends: {},
  risk: {},
  spark: {},
  error: null,
  setMulti: (multi) => {
    const spark = { ...get().spark };
    for (const ep of multi.endpoints) {
      if (!ep.snapshot) continue;
      const point: SparkPoint = {
        time: multi.generatedAt,
        cpuPct: ep.snapshot.kpis.cpuPct,
        ramPct: ep.snapshot.kpis.ramPct,
        storagePct: ep.snapshot.kpis.storagePct,
        vmsRunning: ep.snapshot.kpis.vmsRunning,
        rxBps: ep.snapshot.network.rxBps,
        txBps: ep.snapshot.network.txBps,
      };
      spark[ep.id] = [...(spark[ep.id] ?? []), point].slice(-SPARK_MAX);
    }
    set({ multi, spark, error: null });
  },
  setWsConnected: (wsConnected) => set({ wsConnected }),
  // Pas de garde « multi chargé » : le fetch peut résoudre avant le 1er push WS
  // (course au montage). Les données sont indexées par endpoint id et ne sont lues
  // que quand l'endpoint est affiché → stocker inconditionnellement est sans risque.
  loadHeavy: async (endpointId) => {
    try {
      const [capacity, trends] = await Promise.all([fetchCapacity(endpointId), fetchTrends(endpointId)]);
      set((s) => ({ capacity: { ...s.capacity, [endpointId]: capacity }, trends: { ...s.trends, [endpointId]: trends } }));
    } catch (err) {
      // les données lourdes sont secondaires : on ne casse pas le dashboard
      console.warn('chargement capacity/trends en échec', err);
    }
  },
  loadRisk: async (endpointId) => {
    try {
      const risk = await fetchOvercommitRisk(endpointId);
      set((s) => ({ risk: { ...s.risk, [endpointId]: risk } }));
    } catch (err) {
      console.warn('chargement overcommit-risk en échec', err);
    }
  },
  // OVW-D (plan 49 D6) — mode groupé : UN appel pour tout le parc (le repli
  // par endpoint est dans fetchOvercommitRisks).
  loadRisks: async (endpointIds) => {
    try {
      const risks = await fetchOvercommitRisks(endpointIds);
      set((s) => ({ risk: { ...s.risk, ...risks } }));
    } catch (err) {
      console.warn('chargement overcommit-risk (groupé) en échec', err);
    }
  },
}));
