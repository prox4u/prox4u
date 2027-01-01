/** Lien Storage qualifié par endpoint pour éviter toute ambiguïté multi-clusters. */
export function storageDeepLink(endpointId: string, datastore: string): string {
  const view = encodeURIComponent(endpointId);
  const sel = encodeURIComponent(`${endpointId}/${datastore}`);
  return `/storage?view=${view}&sel=${sel}`;
}
