import type { NetworkTopology } from '@prox4u/shared';

export interface NetworkTopologyV2Error {
  endpointId: string;
  error: string;
  cached: boolean;
}

export interface NetworkTopologyV2Response {
  topologies: NetworkTopology[];
  errors?: NetworkTopologyV2Error[];
}

/** Appel exclusivement v2 ; la route legacy reste celle de network v1. */
export async function fetchNetworkTopologyV2(): Promise<NetworkTopologyV2Response> {
  const response = await fetch('/api/network-topology/v2', { headers: { Accept: 'application/json' } });
  if (!response.ok) throw new Error(`/api/network-topology/v2 → HTTP ${response.status}`);
  return (await response.json()) as NetworkTopologyV2Response;
}
