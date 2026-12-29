import { createHash } from 'node:crypto';
import {
  driftDiffSnapshots,
  driftNormalizeSnapshot,
  type DriftCategory,
  type DriftSnapshot,
} from '@prox4u/shared';
import { AGENT_CONCURRENCY, mapLimit, parseBackupJobs, parseStorageDefs } from '../../core/prox4u-client.js';
import type { DataSource } from '../../core/data-source.js';

/**
 * Collecte de la dérive de configuration (piste D1, GitHub #50) — snapshot
 * des 8 catégories PVE (endpoints vérifiés au labo PVE 9.1) :
 *
 * | catégorie | source |
 * |---|---|
 * | `vm` | `getVmConfig(node, vmid, qemu\|lxc)` par guest (`st.lastVms`) |
 * | `storage` | `getPveJson('/storage')` + `parseStorageDefs` |
 * | `network` | `/cluster/sdn/zones` + `/cluster/sdn/controllers` (SDN ; bridges classiques hors API — limite documentée) |
 * | `dc` | `/cluster/options` |
 * | `firewall` | `/cluster/firewall/rules` + `/cluster/firewall/options` |
 * | `ha` | `/cluster/ha/resources` |
 * | `backup` | `getPveJson('/cluster/backup')` + `parseBackupJobs` |
 * | `acl` | `/access/acl` |
 *
 * **D1 (plan 29) — échec ≠ vide** : une catégorie dont la lecture échoue
 * (`null`) est marquée `partial` et REPRISE du snapshot précédent (`prev`) —
 * jamais un tableau vide ni une omission qui parseraient en « tout supprimé »
 * sur une panne passagère d'API. Une VM dont la config échoue : idem par vmid
 * (`partial.vmids`). Une VM réellement SUPPRIMÉE (disparue de `st.lastVms`)
 * n'est pas demandée → son absence du snapshot reste une vraie détection.
 * Un snapshot entièrement vide ET rien à reprendre (endpoint down) → `null`
 * → pas d'écrasement de l'état.
 *
 * `storage`/`backup` lisent le JSON BRUT via `getPveJson` (null = échec,
 * `[]` = vide réel — `getStorageDefs()`/`getBackupJobs()` confondaient les
 * deux) puis appliquent les MÊMES parsers que le poller (shapes identiques,
 * zéro bruit de migration).
 *
 * **D7 (plan 29)** : les lectures des catégories partent en parallèle
 * (`Promise.all`) ; les configs VM sont lues par `mapLimit` borné à
 * `AGENT_CONCURRENCY` (1000 VMs ≠ 1000 appels en série toutes les 6 h).
 *
 * **Sécrets hachés** : `driftRedactSecrets` remplace les valeurs des clés
 * sensibles (SHA-256) AVANT normalisation/persistance — jamais de clair au
 * repos (spec PegaProx clean-room). Les valeurs REPRISES de `prev` sont déjà
 * hachées/normalisées : JAMAIS re-hachées (le double hachage divergerait de
 * la baseline).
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
  /**
   * 61 DRF-F1 (plan 61) — catégories DÉSACTIVÉES dans `drift.json`
   * (`disabledCategories`) : ni lues ni rapportées en partial (défaut [] =
   * toutes actives — comportement pré-61 pour les catégories historiques).
   */
  disabledCategories?: string[];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Liste JSON brute PVE si tableau d'objets, sinon `null` (échec/pas de liste). */
function asJsonList(v: unknown): Array<Record<string, unknown>> | null {
  return Array.isArray(v) && v.every((x) => isRecord(x)) ? (v as Array<Record<string, unknown>>) : null;
}

/**
 * Snapshot normalisé des catégories disponibles — `null` si RIEN ne répond
 * et rien à reprendre (endpoint down : pas d'écrasement de l'état).
 *
 * `prev` (D1, plan 29) : dernier snapshot (ou baseline) — les éléments non
 * lus de ce passage sont repris de `prev` et marqués `partial` (la
 * comparaison les excus : aucun faux écart).
 */
export async function collectDriftSnapshot(
  deps: DriftCollectDeps,
  now: number,
  prev?: DriftSnapshot | null,
): Promise<DriftSnapshot | null> {
  const partial: { categories: DriftCategory[]; vmids: number[] } = { categories: [], vmids: [] };
  /** Catégories déjà hachées+normalisées (repris de `prev`) — non re-hachées. */
  const carried: Partial<Record<DriftCategory, unknown>> = {};
  /** Catégories lues à ce passage — à hacher + normaliser. */
  const fresh: Partial<Record<DriftCategory, unknown>> = {};
  const prevCats = prev?.categories;
  // 61 DRF-F1 (plan 61) — toggle par catégorie (drift.json `disabledCategories`).
  const disabled = new Set(deps.disabledCategories ?? []);

  /** D1 : lecture échouée (`null`) → partial + reprise de `prev` si présente. */
  const take = (cat: DriftCategory, value: unknown): void => {
    if (disabled.has(cat)) return; // désactivée : ni lue, ni partial, ni reprise
    if (value != null) {
      fresh[cat] = value;
      return;
    }
    partial.categories.push(cat);
    const old = prevCats?.[cat];
    if (old !== undefined) carried[cat] = old;
  };

  // D7 : lectures des catégories en parallèle (indépendantes entre elles).
  const [storageRaw, zones, controllers, dc, fwRules, fwOptions, ha, backupRaw, acl] = await Promise.all([
    deps.source.getPveJson('/storage'),
    deps.source.getPveJson('/cluster/sdn/zones'),
    deps.source.getPveJson('/cluster/sdn/controllers'),
    deps.source.getPveJson('/cluster/options'),
    deps.source.getPveJson('/cluster/firewall/rules'),
    deps.source.getPveJson('/cluster/firewall/options'),
    deps.source.getPveJson('/cluster/ha/resources'),
    deps.source.getPveJson('/cluster/backup'),
    deps.source.getPveJson('/access/acl'),
  ]);

  // D1 : `[]` (vide réel) ≠ `null` (échec) — mêmes parsers que le poller.
  const storageList = asJsonList(storageRaw);
  take('storage', storageList != null ? parseStorageDefs(storageList) : null);
  take('dc', dc);
  take('ha', ha);
  take('acl', acl);
  // Catégories composites : un sous-lecture en échec → catégorie entière partial.
  take('network', zones != null && controllers != null ? { zones, controllers } : null);
  take('firewall', fwRules != null && fwOptions != null ? { rules: fwRules, options: fwOptions } : null);
  const backupList = asJsonList(backupRaw);
  take('backup', backupList != null ? parseBackupJobs(backupList) : null);

  // ---------------------------------------------------------------------------
  // 61 DRF-F1 (plan 61) — sources légères (spec 11 §F). D1 s'applique :
  // échec (null) → partial + reprise de prev ; chaque catégorie est
  // désactivable via `drift.json` (disabledCategories). Les sous-listes par
  // identifiant (vnets→subnets, nœuds→dns/time/apt) sont lues en mapLimit.
  // ---------------------------------------------------------------------------
  const [vnetsRaw, poolsRaw, usersRaw, groupsRaw, rolesRaw, replicationRaw, notifyTargetsRaw, notifyMatchersRaw, metricsSrvRaw] =
    await Promise.all([
      deps.source.getPveJson('/cluster/sdn/vnets'),
      deps.source.getPveJson('/pools'),
      deps.source.getPveJson('/access/users'),
      deps.source.getPveJson('/access/groups'),
      deps.source.getPveJson('/access/roles'),
      deps.source.getPveJson('/cluster/replication'),
      deps.source.getPveJson('/cluster/notifications/targets'),
      deps.source.getPveJson('/cluster/notifications/matchers'),
      deps.source.getPveJson('/cluster/metrics/server'),
    ]);
  take('vnet', vnetsRaw);
  take('pool', poolsRaw);
  take('user', usersRaw != null && groupsRaw != null && rolesRaw != null ? { users: usersRaw, groups: groupsRaw, roles: rolesRaw } : null);
  take('replication', replicationRaw);
  take('notify', notifyTargetsRaw != null && notifyMatchersRaw != null ? { targets: notifyTargetsRaw, matchers: notifyMatchersRaw } : null);
  take('metrics-server', metricsSrvRaw);

  // Sous-réseaux par VNET (mapLimit borné — D7) ; VNET en échec → vnet partial.
  if (!disabled.has('vnet')) {
    const vnetList = asJsonList(vnetsRaw);
    if (vnetList != null) {
      const vnetNames = vnetList.map((v) => String(v.vnet ?? '')).filter((x) => x !== '');
      const subnetsByVnet: Record<string, unknown> = {};
      let anyFailed = false;
      await mapLimit(vnetNames, AGENT_CONCURRENCY, async (vnet) => {
        const subs = await deps.source.getPveJson(`/cluster/sdn/vnets/${encodeURIComponent(vnet)}/subnets`);
        if (subs == null) {
          anyFailed = true;
          return;
        }
        subnetsByVnet[vnet] = subs;
      });
      if (anyFailed) {
        // Sous-lecture en échec → catégorie ENTIÈRE partial (reprise entière).
        delete fresh.vnet;
        partial.categories.push('vnet');
        const old = prevCats?.vnet;
        if (old !== undefined) carried.vnet = old;
      } else {
        fresh.vnet = { vnets: vnetList, subnets: subnetsByVnet };
      }
    }
  }

  // Config par nœud (dns/time/apt) — nœuds déduits des guests ; mapLimit borné.
  // D1 : un nœud en échec → catégorie ENTIÈRE partial (reprise de prev), jamais
  // une carte partielle qui parserait en « tout supprimé » sur ce nœud.
  if (!disabled.has('nodeconfig')) {
    const nodes = [...new Set(deps.guests.map((g) => g.node))];
    const byNode: Record<string, unknown> = {};
    let anyFailed = false;
    await mapLimit(nodes, AGENT_CONCURRENCY, async (node) => {
      const [dns, time, apt] = await Promise.all([
        deps.source.getPveJson(`/nodes/${encodeURIComponent(node)}/dns`),
        deps.source.getPveJson(`/nodes/${encodeURIComponent(node)}/time`),
        deps.source.getPveJson(`/nodes/${encodeURIComponent(node)}/apt/repositories`),
      ]);
      if (dns == null || time == null || apt == null) {
        anyFailed = true;
        return;
      }
      byNode[node] = { dns, time, apt };
    });
    if (anyFailed) {
      partial.categories.push('nodeconfig');
      const old = prevCats?.nodeconfig;
      if (old !== undefined) carried.nodeconfig = old;
    } else {
      take('nodeconfig', byNode);
    }
  }

  // ---------------------------------------------------------------------------
  // 61 DRF-F2 (plan 61) — firewall par nœud + par VM (spec 11 §F). L'ordre des
  // règles EST la configuration (D4) : les listes ne sont PAS triées (pos
  // conservé). Volume d'appels : 2/nœud + 2/VM → mapLimit borné (D7) ; toggle
  // drift.json `disabledCategories` (nodefirewall/vmfirewall). D1 : un échec
  // sur UN élément → catégorie ENTIÈRE partial (reprise), jamais une carte
  // partielle qui parserait en « tout supprimé ».
  // ---------------------------------------------------------------------------
  if (!disabled.has('nodefirewall')) {
    const nodes = [...new Set(deps.guests.map((g) => g.node))];
    const byNode: Record<string, unknown> = {};
    let anyFailed = false;
    await mapLimit(nodes, AGENT_CONCURRENCY, async (node) => {
      const [rules, options] = await Promise.all([
        deps.source.getPveJson(`/nodes/${encodeURIComponent(node)}/firewall/rules`),
        deps.source.getPveJson(`/nodes/${encodeURIComponent(node)}/firewall/options`),
      ]);
      if (rules == null || options == null) {
        anyFailed = true;
        return;
      }
      byNode[node] = { rules, options };
    });
    if (anyFailed) {
      partial.categories.push('nodefirewall');
      const old = prevCats?.nodefirewall;
      if (old !== undefined) carried.nodefirewall = old;
    } else {
      take('nodefirewall', byNode);
    }
  }

  if (!disabled.has('vmfirewall')) {
    // Clé = `<node>/<type>/<vmid>` (stable, sans ambiguïté qemu/lxc).
    const byGuest: Record<string, unknown> = {};
    let anyFailed = false;
    await mapLimit(deps.guests, AGENT_CONCURRENCY, async (g) => {
      const base = `/nodes/${encodeURIComponent(g.node)}/${g.type === 'qemu' ? 'qemu' : 'lxc'}/${g.vmid}/firewall`;
      const [rules, options] = await Promise.all([
        deps.source.getPveJson(`${base}/rules`),
        deps.source.getPveJson(`${base}/options`),
      ]);
      if (rules == null || options == null) {
        anyFailed = true;
        return;
      }
      byGuest[`${g.node}/${g.type}/${g.vmid}`] = { rules, options };
    });
    if (anyFailed) {
      partial.categories.push('vmfirewall');
      const old = prevCats?.vmfirewall;
      if (old !== undefined) carried.vmfirewall = old;
    } else {
      take('vmfirewall', byGuest);
    }
  }

  // Config VM par guest — D7 : appels bornés (mapLimit), D1 : échec par vmid.
  const vmFresh: Record<string, unknown> = {};
  const vmCarried: Record<string, unknown> = {};
  const prevVms = isRecord(prevCats?.vm) ? prevCats.vm : null;
  await mapLimit(deps.guests, AGENT_CONCURRENCY, async (g) => {
    const cfg = await deps.source.getVmConfig(g.node, g.vmid, g.type);
    const k = String(g.vmid);
    if (cfg != null) {
      vmFresh[k] = cfg;
      return;
    }
    partial.vmids.push(g.vmid);
    const old = prevVms?.[k];
    if (old !== undefined) vmCarried[k] = old; // repris (déjà haché/normalisé)
  });
  if (Object.keys(vmFresh).length > 0 || Object.keys(vmCarried).length > 0) {
    const masked: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(vmFresh)) masked[k] = driftRedactSecrets(v);
    fresh.vm = { ...masked, ...vmCarried };
  }

  const redacted: Partial<Record<DriftCategory, unknown>> = { ...carried };
  for (const [k, v] of Object.entries(fresh) as Array<[DriftCategory, unknown]>) {
    redacted[k] = driftRedactSecrets(v);
  }
  if (Object.keys(redacted).length === 0) return null; // rien ne répond, rien à reprendre

  const hasPartial = partial.categories.length > 0 || partial.vmids.length > 0;
  return driftNormalizeSnapshot(redacted, now, hasPartial ? partial : undefined);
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