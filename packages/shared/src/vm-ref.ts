/**
 * Identité des VM et format des liens (règle **D5**, `01-chevauchements-transverses.md`).
 *
 * Un seul format canonique : `"<endpointId>/<vmid>"` — aligné sur les clés de
 * criticité What-if existantes (`data/whatif-criticality.json`). `vmLink` est
 * le SEUL générateur de lien vers une VM (D5) ; les pages v4/v5 devront
 * accepter l'ancien format `?vm=<vmid>` (lecture, travail de VMS-A — pas S3).
 *
 * `parseVmRef` refuse le vmid SEUL : sans endpoint, l'identité est ambiguë —
 * c'est exactement le bug V1 (lien `?vm=101` résolu sur le mauvais endpoint).
 * La résolution du format legacy se fait côté CONSOMMATEUR (contexte d'endpoint
 * connu), jamais ici.
 */
export interface VmRef {
  endpointId: string;
  vmid: number;
}

/** Clé canonique `"<endpointId>/<vmid>"`. */
export function vmKey(endpointId: string, vmid: number): string {
  return `${endpointId}/${vmid}`;
}

/**
 * Parse une clé canonique. STRICT : exactement un `/`, endpointId non vide,
 * vmid entier positif. `null` sur toute entrée malformée (jamais de throw).
 */
export function parseVmRef(ref: string): VmRef | null {
  const i = ref.indexOf('/');
  if (i <= 0 || i !== ref.lastIndexOf('/')) return null; // pas de `/`, vide, ou plusieurs
  const endpointId = ref.slice(0, i);
  const vmidStr = ref.slice(i + 1);
  if (!/^\d+$/.test(vmidStr)) return null; // décimal, signe, vide, espaces…
  const vmid = Number(vmidStr);
  if (!Number.isSafeInteger(vmid) || vmid <= 0) return null;
  return { endpointId, vmid };
}

/**
 * Lien SPA vers le détail d'une VM — SEUL générateur (D5). Format :
 * `/vms?vm=<endpointId>/<vmid>` (endpointId encodé).
 */
export function vmLink(ref: VmRef): string {
  return `/vms?vm=${encodeURIComponent(ref.endpointId)}/${ref.vmid}`;
}