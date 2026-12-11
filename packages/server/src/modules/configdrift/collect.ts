import { createHash } from 'node:crypto';
import {
  driftDiffSnapshots,
  driftNormalizeSnapshot,
  type DriftCategory,
  type DriftSnapshot,
} from '@prox4u/shared';
import type { DataSource } from '../../core/data-source.js';

/**
 * Collecte de la dérive de configuration (piste D1, GitHub #50) — snapshot
 * des 8 catégories PVE (endpoints vérifiés au labo PVE 9.1) :
 *
 * | catégorie | source |
 * |---|---|
 * | `vm` | `getVmConfig(node, vmid, qemu\|lxc)` par guest (`st.lastVms`) |
 * | `storage` | `getStorageDefs()` (`/storage`, définitions allégées) |
 * | `network` | `/cluster/sdn/zones` + `/cluster/sdn/controllers` (SDN ; bridges classiques hors API — limite documentée) |
 * | `dc` | `/cluster/options` |
 * | `firewall` | `/cluster/firewall/rules` + `/cluster/firewall/options` |
 * | `ha` | `/cluster/ha/resources` |
 * | `backup` | `getBackupJobs()` (`/cluster/backup`) |
 * | `acl` | `/access/acl` |
 *
 * **Posture conservatrice** : une catégorie dont la lecture échoue (`null`) est
 * OMITTE du snapshot (jamais un tableau vide qui parserait en « tout supprimé »).
 * Un snapshot entièrement vide (endpoint down) → `null` → pas d'écrasement.
 *
 * **Sécrets hachés** : `driftRedactSecrets` remplace les valeurs des clés
 * sensibles (SHA-256) AVANT normalisation/persistance — jamais de clair au
 * repos (spec PegaProx clean-room).
 */

/** Clés de valeurs sensibles — hachées, jamais stockées en clair. */
const SENSITIVE_KEY_RE = /pass|secret|crypt|token|private|^keys?$|_key$|key$/i;

/** Hachage SHA-256 d'une valeur sensible (préfixe pour lecture UI). */
export function driftHash(value: string): string {
  return 'sha256:' + createHash('sha256').update(value, 'utf8').digest('hex');
}

/**
 * Recursion de redaction : clés matchant SENSITIVE_KEY_RE → hash de la valeur
 * chaîne ; objets/tableaux recursés. Les autres valeurs sont transmises telles
 * quelles (structural clone léger — pas de mutation de l'entrée).
 */
export function driftRedactSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((v) => driftRedactSecrets(v));
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE_KEY_RE.test(k) && typeof v === 'string' ? driftHash(v) : driftRedactSecrets(v);
    }
    return out;
  }
  return value;
}

/** Guest dont la config VM est snapshottée (joint depuis `st.lastVms`). */
export interface DriftGuest {
  vmid: number;
  node: string;
  type: 'qemu' | 'lxc';
}

export interface DriftCollectDeps {
  source: DataSource;
  guests: DriftGuest[];
}

/**
 * Snapshot normalisé des catégories disponibles — `null` si RIEN ne répond
 * (endpoint down / toutes lectures échouées : pas d'écrasement de l'état).
 */
export async function collectDriftSnapshot(deps: DriftCollectDeps, now: number): Promise<DriftSnapshot | null> {
  const raw: Partial<Record<DriftCategory, unknown>> = {};

  // Config VM par guest (qm + pct config).
  const vmConfigs: Record<string, unknown> = {};
  for (const g of deps.guests) {
    const cfg = await deps.source.getVmConfig(g.node, g.vmid, g.type);
    if (cfg != null) vmConfigs[String(g.vmid)] = cfg;
  }
  if (Object.keys(vmConfigs).length > 0) raw.vm = vmConfigs;

  // Stockages (définitions allégées — cache B1 non requis : lecture fraîche).
  const storageDefs = await deps.source.getStorageDefs();
  if (storageDefs.length > 0) raw.storage = storageDefs;

  // Réseau SDN (zones + controllers). Bridges classiques hors API PVE.
  const zones = await deps.source.getPveJson('/cluster/sdn/zones');
  const controllers = await deps.source.getPveJson('/cluster/sdn/controllers');
  if (zones != null || controllers != null) raw.network = { zones: zones ?? [], controllers: controllers ?? [] };

  // Options datacenter.
  const dc = await deps.source.getPveJson('/cluster/options');
  if (dc != null) raw.dc = dc;

  // Firewall (règles + options).
  const fwRules = await deps.source.getPveJson('/cluster/firewall/rules');
  const fwOptions = await deps.source.getPveJson('/cluster/firewall/options');
  if (fwRules != null || fwOptions != null) raw.firewall = { rules: fwRules ?? [], options: fwOptions ?? {} };

  // Règles HA.
  const ha = await deps.source.getPveJson('/cluster/ha/resources');
  if (ha != null) raw.ha = ha;

  // Jobs de backup.
  const jobs = await deps.source.getBackupJobs();
  if (jobs.length > 0) raw.backup = jobs;

  // Accès / ACL.
  const acl = await deps.source.getPveJson('/access/acl');
  if (acl != null) raw.acl = acl;

  if (Object.keys(raw).length === 0) return null; // rien ne répond → pas d'écrasement

  // Sécrets hachés PUIS normalisation (volatiles retirés, listes triées).
  const redacted: Partial<Record<DriftCategory, unknown>> = {};
  for (const [k, v] of Object.entries(raw) as Array<[DriftCategory, unknown]>) {
    redacted[k] = driftRedactSecrets(v);
  }
  return driftNormalizeSnapshot(redacted, now);
}

/** Diff baseline → snapshot avec attribution nœud des diffs de config VM. */
export function driftDiffWithNodeAttribution(
  baseline: DriftSnapshot,
  current: DriftSnapshot,
  guests: DriftGuest[],
) {
  const vmNode: Record<string, string> = {};
  for (const g of guests) vmNode[String(g.vmid)] = g.node;
  return driftDiffSnapshots(baseline, current, vmNode);
}