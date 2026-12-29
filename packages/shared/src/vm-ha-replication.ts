/**
 * 63 lot 0 — collecte transverse HA + réplication PAR VM (pré-requis lots 1/2).
 * PUR : parsing défensif de `/cluster/ha/resources`, jointure vmid ↔ job de
 * réplication (premier job du vmid), prédicat W4 « réplication sans HA »
 * (consommé par le modèle what-if au lot 2). Rien n'est inventé : inconnu =
 * null/undefined, jamais un état supposé.
 */

import type { VmReplicationInfo } from './types.js';

/** État HA d'une ressource gérée par le cluster HA. */
export type HaVmState = 'started' | 'stopped' | 'unknown';

/**
 * Parse la liste PVE `/cluster/ha/resources` (entrées `{sid: 'vm:<vmid>', state}`
 * — PVE 9 nomme l'identifiant de ressource **`sid`** ; `id` accepté en repli)
 * en map vmid → état. Ids non parsables ignorés ; état inattendu → 'unknown'
 * (jamais supposé_started). Liste absente/invalide → {}.
 */
export function parseHaResources(raw: unknown): Record<number, HaVmState> {
  const out: Record<number, HaVmState> = {};
  if (!Array.isArray(raw)) return out;
  for (const entry of raw) {
    if (entry == null || typeof entry !== 'object') continue;
    const e = entry as { id?: unknown; sid?: unknown; state?: unknown };
    const rawId = typeof e.sid === 'string' ? e.sid : e.id;
    if (typeof rawId !== 'string') continue;
    const m = /^vm:(\d+)$/.exec(rawId);
    if (m == null) continue;
    const state = e.state === 'started' || e.state === 'stopped' ? e.state : 'unknown';
    out[Number(m[1])] = state;
  }
  return out;
}

/** Shape minimale d'un job de réplication pour la jointure (structurelle). */
export interface ReplicationJobLike {
  id?: string;
  vmid: number;
  lastResult: string | null;
  lastEndTime: number | null;
}

/** Premier job de réplication du vmid (null si aucun — jamais inventé). */
export function matchReplicationJob(vmid: number, jobs: ReplicationJobLike[]): VmReplicationInfo | null {
  const j = jobs.find((x) => x.vmid === vmid);
  if (j == null) return null;
  return { jobId: j.id ?? '', lastSync: j.lastEndTime, lastResult: j.lastResult };
}

/**
 * Prédicat W4 (plan 63 lot 2) : VM répliquée SANS HA actif = bascule manuelle
 * en cas de perte du nœud source (`manual-recovery`). HA started → false ;
 * pas de job → false (rien à prédire).
 */
export function replicationWithoutHa(haState: HaVmState | null | undefined, replication: VmReplicationInfo | null): boolean {
  if (replication == null) return false;
  return haState !== 'started';
}