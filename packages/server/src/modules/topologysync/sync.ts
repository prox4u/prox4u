import type { AppContext, Poller } from '../../core/poller.js';
import {
  mergeProbedTopology,
  obsoleteTopologyNames,
  splitComment,
  type ProbedNode,
} from '../endpointsadmin/mutations.js';
import { hotReloadEndpoints } from '../endpointsadmin/hot-reload.js';
import { readClusters, writeClusters } from '../endpointsadmin/write.js';

/**
 * Sync AUTO de la topologie clusters.json (suite plan 73) — quand un nœud
 * rejoint le cluster PVE d'un endpoint, il est AJOUTÉ automatiquement à
 * `topology.nodes[]` de clusters.json (url + localisation dérivée du comment
 * PVE via splitComment, sinon mots-clés A_CHANGER), puis rechargé à chaud —
 * sans restart ni action admin.
 *
 * Politique :
 * - SEULS les endpoints AYANT déjà une `topology` déclarée sont synchronisés
 *   (pas de création de topologie surprise — les endpoints en repli sites.json
 *   sont ignorés) ;
 * - les nœuds ABSENTS du cluster réel ne sont JAMAIS supprimés automatiquement
 *   (un nœud en maintenance/pending peut revenir) — seulement SIGNALÉS
 *   (`getObsoleteNodes`, badge « obsolète » sur la page admin) ;
 * - mode mock → inerte ; rôle edge → non démarré (côté index.ts) ;
 * - chaque écriture auto est tracée dans le journal d'audit admin
 *   (acteur `system`, action `endpoints.topology_sync`).
 */

/** Acteur d'audit des écritures automatiques (pas d'admin humain à l'origine). */
export const SYNC_ACTOR = { id: 'system', username: 'system' } as const;

export interface EndpointSyncResult {
  endpointId: string;
  /** nœuds réellement AJOUTÉS à clusters.json lors de ce passage */
  added: string[];
  /** nœuds déclarés mais absents du cluster réel (signalés, jamais supprimés) */
  obsolete: string[];
  /** raison de skip (endpoint ignoré : pas de topologie, API injoignable…) */
  skipped?: string;
  error?: string;
}

/** Nœuds réels d'un endpoint via l'API PVE (GET uniquement). */
async function fetchRealNodes(
  source: { getPveJson(path: string): Promise<unknown | null> },
): Promise<Array<{ name: string; url?: string; comment?: string }> | null> {
  // getPveJson : null en échec réseau (failover épuisé), PEUT LEVER si le
  // serveur répond KO (PveError) → /cluster/resources en échec isolé = IPs
  // inconnues (nœuds ajoutés sans url), jamais tout le sync en échec.
  const [nodesRes, resources] = (await Promise.all([
    (source.getPveJson('/nodes') as Promise<Array<{ node?: string }> | null>).catch(() => null),
    (source.getPveJson('/cluster/resources') as Promise<Array<{ type?: string; node?: string; ip?: string }> | null>).catch(
      () => null,
    ),
  ])) as [Array<{ node?: string }> | null, Array<{ type?: string; node?: string; ip?: string }> | null];
  if (nodesRes == null) return null; // endpoint injoignable → on saute (pas de faux « obsolète »)
  const names = nodesRes.map((n) => n.node ?? '').filter((n) => n !== '');
  const ipByNode = new Map((resources ?? []).filter((r) => r.type === 'node').map((r) => [r.node ?? '', r.ip ?? '']));
  return names.map((name) => {
    const ip = ipByNode.get(name) ?? '';
    return { name, ...(ip ? { url: `https://${ip}:8006` } : {}) };
  });
}

/**
 * UN passage de synchronisation (testable sans timer) : pour chaque endpoint
 * runtime, compare les nœuds réels à `topology.nodes[]` et, s'il y a des
 * nœuds nouveaux, les ajoute à clusters.json (lecture → mutation → écriture
 * atomique validée) + rechargement à chaud. Best-effort par endpoint : une
 * erreur n'interrompt pas les autres.
 */
export async function syncTopologyOnce(ctx: AppContext, poller: Poller): Promise<EndpointSyncResult[]> {
  const results: EndpointSyncResult[] = [];
  // Copie : hotReloadEndpoints remplace le contenu de ctx.endpoints (swap).
  const rts = [...ctx.endpoints];
  for (const rt of rts) {
    const cfg = ctx.config.endpoints.find((e) => e.id === rt.id);
    const existing = cfg?.topology?.nodes ?? [];
    if (!cfg?.topology) {
      results.push({ endpointId: rt.id, added: [], obsolete: [], skipped: 'no-topology' });
      continue;
    }
    try {
      const real = await fetchRealNodes(rt.source);
      if (real == null) {
        results.push({ endpointId: rt.id, added: [], obsolete: [], skipped: 'api-down' });
        continue;
      }
      const realNames = real.map((n) => n.name);
      const obsolete = obsoleteTopologyNames(existing, realNames);
      const addedNodes: ProbedNode[] = [];
      for (const n of real) {
        if (existing.some((e) => e.name === n.name)) continue;
        // comment PVE lu SEULEMENT pour les nœuds nouveaux (pas de spam API).
        let comment = '';
        try {
          const detail = (await rt.source.getPveJson(`/nodes/${encodeURIComponent(n.name)}`)) as { comment?: string } | null;
          comment = detail?.comment ?? '';
        } catch {
          /* comment illisible → mots-clés A_CHANGER */
        }
        addedNodes.push({ name: n.name, ...(n.url ? { url: n.url } : {}), comment, ...splitComment(comment) });
      }
      if (addedNodes.length > 0) {
        const doc = readClusters();
        const ep = doc.endpoints.find((e) => e.id === rt.id);
        if (!ep) {
          results.push({ endpointId: rt.id, added: [], obsolete, skipped: 'not-in-file' });
          continue;
        }
        const merged = mergeProbedTopology(ep.topology?.nodes ?? [], addedNodes);
        ep.topology = { nodes: merged.nodes };
        writeClusters(doc); // atomique + backup .bak + chmod 600 + validation schéma
        ctx.auth.audit.append(SYNC_ACTOR, 'endpoints.topology_sync', rt.id, { added: merged.added });
        ctx.logger.info(`topologysync ${rt.id} : ${merged.added.length} nœud(s) ajouté(s) à clusters.json (${merged.added.join(', ')})`);
        hotReloadEndpoints(ctx, poller); // application immédiate (sites PRA + failover)
        results.push({ endpointId: rt.id, added: merged.added, obsolete });
      } else {
        results.push({ endpointId: rt.id, added: [], obsolete });
      }
    } catch (err) {
      results.push({ endpointId: rt.id, added: [], obsolete: [], error: (err as Error).message });
    }
  }
  return results;
}

/**
 * Service de fond : premier passage différé (démarrage) puis intervalle fixe.
 * L'état « obsolète » par endpoint est exposé à GET /api/admin/endpoints
 * (via ctx.topologySync) — un endpoint injoignable CONSERVE son dernier état
 * (pas de faux « tout obsolète »).
 */
export class TopologySyncChecker {
  private timer: ReturnType<typeof setInterval> | null = null;
  private firstRun: ReturnType<typeof setTimeout> | null = null;
  private obsolete = new Map<string, string[]>();

  constructor(
    private ctx: AppContext,
    private poller: Poller,
    private intervalMs = 15 * 60_000,
    private initialDelayMs = 60_000,
  ) {}

  start(): void {
    if (this.timer) return;
    this.firstRun = setTimeout(() => void this.run(), this.initialDelayMs);
    this.timer = setInterval(() => void this.run(), this.intervalMs);
  }

  stop(): void {
    if (this.firstRun) clearTimeout(this.firstRun);
    if (this.timer) clearInterval(this.timer);
    this.firstRun = null;
    this.timer = null;
  }

  /** Nœuds déclarés absents du cluster réel (dernier passage connu). */
  getObsoleteNodes(endpointId: string): string[] {
    return this.obsolete.get(endpointId) ?? [];
  }

  private async run(): Promise<void> {
    if (this.ctx.config.mock) return;
    try {
      const results = await syncTopologyOnce(this.ctx, this.poller);
      for (const r of results) {
        if (r.error) this.ctx.logger.warn(`topologysync ${r.endpointId} : échec — ${r.error}`);
        if (r.skipped === 'api-down') continue; // on garde le dernier état connu
        this.obsolete.set(r.endpointId, r.obsolete);
      }
    } catch (err) {
      this.ctx.logger.warn(`topologysync : passage échoué — ${(err as Error).message}`);
    }
  }
}