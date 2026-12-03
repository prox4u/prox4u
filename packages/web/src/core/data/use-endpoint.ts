import { useMemo } from 'react';
import type { EndpointSnapshot, MultiDashboardSnapshot, OvercommitConfig } from '@prox4u/shared';
import { DEFAULT_OVERCOMMIT_CONFIG } from '@prox4u/shared';
import { useDashboard } from './dashboard';

/** Snapshot multi-endpoints courant (null avant le 1er push WS). */
export function useMulti(): MultiDashboardSnapshot | null {
  return useDashboard((s) => s.multi);
}

/** Politique de surallocation (overcommit.json, poussée en WS) — defaults avant le 1er push. */
export function useOvercommitConfig(): OvercommitConfig {
  return useDashboard((s) => s.multi?.overcommit ?? DEFAULT_OVERCOMMIT_CONFIG);
}

/** Endpoint sélectionné par id (défaut : endpoint par défaut). */
export function useEndpoint(id?: string): EndpointSnapshot | undefined {
  const multi = useMulti();
  return useMemo(() => {
    if (!multi) return undefined;
    return multi.endpoints.find((e) => e.id === (id ?? multi.defaultEndpointId));
  }, [multi, id]);
}
