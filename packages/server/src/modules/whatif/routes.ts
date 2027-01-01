import type { FastifyInstance } from 'fastify';
import {
  WHATIF_DEFAULT_CRITICALITY,
  buildResilienceRows,
  migrateWhatIfVmsKeys,
  nodeFailureAbsorption,
  parseNetworkFailureKey,
  parseWhatIfElementId,
  rankWhatIfSpof,
  resilienceSiteSummary,
  simulateWhatIf,
  sortWhatIfSynthesis,
  whatIfElementId,
  whatIfSynthesisRow,
  type ResilienceResponse,
  type WhatIfElement,
  type WhatIfInput,
  type WhatIfResult,
  type WhatIfScenario,
} from '@prox4u/shared';
import {
  applyWhatIfPatch,
  whatIfOutcomeCounts,
  type WhatIfHypothesisPatch,
} from '@prox4u/shared';
import type { AppContext } from '../../core/poller.js';
import type { CollectedData } from '../../core/collected-data.js';
import type { WhatIfCriticalityStore } from '../../core/whatif-criticality.js';
// WIF-E3 (plan 45) — topologie physique exportée par supervision (caches PVE chauds).
import { computeTopology } from '../supervision/routes.js';
import { buildWhatIfTopology, type WhatIfTopology } from './collect.js';
import type { WhatIfHypothesisStore } from './hypotheses.js';
import { parseHypothesisPatch } from './hypotheses.js';
import type { WhatIfHistoryStore } from './history.js';

function parseScenario(raw: unknown): WhatIfScenario {
  return raw === 'network_failure' || raw === 'pbs_failure' || raw === 'node_failure' || raw === 'physical_network' || raw === 'backup_failure'
    ? raw
    : 'storage_failure';
}

/** W1 (plan 29) — kinds d'outcome acceptés dans `outcomeWeights` (contrat closed). */
const OUTCOME_KINDS: readonly string[] = ['down', 'restarted', 'degraded', 'moved', 'unknown'];

/**
 * W8.3 (plan 10) — tamponne `endpointId` sur un résultat ET ses outcomes
 * (le moteur est pur, il ne connaît pas l'endpoint) : liens VM + colonne
 * cluster de la vue tous-clusters. Additif (D6) — la v1 l'ignore.
 */
function stampResult(r: WhatIfResult, endpointId: string): WhatIfResult {
  return { ...r, endpointId, outcomes: r.outcomes.map((o) => ({ ...o, endpointId })) };
}

/**
 * Module What-if / SPOF (E5, GitHub #52) — simulateur de panne 100 % lecture
 * seule PVE :
 * - GET /api/whatif?endpoint=&scenario=&element=[&vlan=]  (session) — outcomes
 *   typés par VM (down/degraded/moved/restarted) + affirmation + criticité ;
 * - GET /api/whatif/spof?endpoint=[&scenario=]  (session) — classement SPOF
 *   par élément (datastores / bridges) ;
 * - GET /api/whatif/elements?endpoint=  (session) — éléments candidates ;
 * - GET /api/admin/whatif-criticality  (ADMIN) — shape éditée + défauts ;
 * - PUT /api/admin/whatif-criticality  (ADMIN, audit HMAC `whatif.criticality`).
 *
 * Topologie assemblée + cachée 5 min (collect.ts) ; réemploi du cache
 * réplication du poller et des règles d'alarme actives (seuils).
 */
export function registerWhatIf(
  app: FastifyInstance,
  ctx: AppContext,
  collected: CollectedData,
  config: WhatIfCriticalityStore,
  hypotheses: WhatIfHypothesisStore,
  history: WhatIfHistoryStore,
): void {
  /** Topologie d'un endpoint (snapshot courant + collecteur caché). null si endpoint inconnu. */
  async function topologyFor(endpointId: string, force = false): Promise<{ ep: (typeof ctx.endpoints)[number]; topo: WhatIfTopology } | null> {
    const ep = ctx.endpoints.find((e) => e.id === endpointId);
    if (!ep) return null;
    const multi = collected.getMulti();
    const snap = multi?.endpoints.find((e) => e.id === endpointId)?.snapshot ?? null;
    const vms = snap?.vms ?? [];
    // WIF-E3 (plan 45) — topologie réseau physique (caches PVE chauds + cache
    // 5 min interne supervision) ; échec → null (scénario physique sans outcomes).
    const physical = await computeTopology(ep, ctx.pveLimiter).catch(() => null);
    const topo = await buildWhatIfTopology({
      endpointId,
      source: ep.source,
      collected,
      nsca: ctx.nsca,
      vms,
      // WIF-E1 (plan 45) — capacités des nœuds (verdict PRA panne de nœud).
      nodes: (snap?.nodes ?? []).map((n) => ({ node: n.node, cpus: n.cpus, memTotal: n.memTotalBytes })),
      physical,
      // W8.4 (plan 10) — `?refresh=1` : force la collecte (sinon cache 5 min).
      force,
    });
    return { ep, topo };
  }

  /**
   * Élément candidates selon le scénario.
   *
   * W2 (plan 29) : les datastores de TYPE `pbs` ne sont PLUS candidats — le
   * moteur les simulait comme des datastores de disques (impossible : un PBS
   * porte des sauvegardes, pas les disques des VM) → « aucun impact » permanent.
   * Le scénario sera réécrit au chantier D (perte des sauvegardes) ; `pbs_failure`
   * reste exploitable en API directe (compatibilité) mais n'est plus proposé.
   *
   * W3 (plan 29) — éléments PAR NŒUD : un bridge et un stockage non partagé (ou
   * `shared` inconnu) existent sur chaque nœud → un élément par nœud
   * (`{ id, node }`) ; un stockage partagé reste un élément unique (le moteur le
   * limite aux nœuds de `PveStorage.nodes`).
   */
  function candidates(
    topo: WhatIfTopology,
    scenario: WhatIfScenario,
    backup?: WhatIfInput['backup'],
  ): Array<{ kind: 'storage' | 'pbs' | 'bridge' | 'node' | 'network' | 'backup'; id: string; node?: string; label?: string; group?: string; failure?: WhatIfElement['failure']; server?: string }> {
    if (scenario === 'backup_failure') {
      // WIF-D (plan 46) — datastores PBS groupés PAR SERVEUR (optgroup du
      // sélecteur, motif WIF-E3). Encodage `backup:<serveur>/<datastore>`.
      if (backup == null) return [];
      return backup.datastores.map((d) => ({
        kind: 'backup' as const,
        id: d.store,
        server: d.server,
        label: `${d.serverName ?? d.server} · ${d.store}`,
        group: d.serverName ?? d.server,
      }));
    }
    if (scenario === 'node_failure') {
      // WIF-E1 (plan 45) — un élément candidate PAR NŒUD du cluster.
      return topo.nodes.map((n) => ({ kind: 'node' as const, id: n.node }));
    }
    if (scenario === 'physical_network') {
      // WIF-E3 (plan 45) — éléments PHYSIQUES groupés comme le sélecteur
      // d'incident de /topology : switchs inférés, switchs internes (ponts sans
      // switch), bonds, NICs. Clés = MÊME encodage que /topology (`sw:`, `br:`,
      // `bond:`, `nic:`) pour les deep-links croisés (D3).
      const phys = topo.physical;
      if (phys == null) return [];
      const hasSwitch = (bridgeName: string, subnet: string | null) =>
        phys.switches.some((s) => s.bridgeName === bridgeName && s.subnet === subnet);
      const out: Array<{ kind: 'network'; id: string; label: string; group: string; failure: WhatIfElement['failure'] }> = [];
      for (const s of phys.switches) {
        out.push({ kind: 'network', id: `sw:${s.id}`, label: s.name, group: 'sw', failure: { kind: 'switch', id: s.id } });
      }
      for (const n of phys.nodes) {
        for (const b of n.bridges) {
          if (hasSwitch(b.name, b.subnet)) continue; // switch externe — déjà listé
          out.push({ kind: 'network', id: `br:${n.node}:${b.name}`, label: `${n.node} · ${b.name}`, group: 'iswitch', failure: { kind: 'bridge', node: n.node, bridge: b.name } });
        }
      }
      for (const n of phys.nodes) {
        for (const x of n.bonds ?? []) {
          out.push({ kind: 'network', id: `bond:${n.node}:${x.name}`, label: `${n.node} · ${x.name}`, group: 'bond', failure: { kind: 'bond', node: n.node, bond: x.name } });
        }
      }
      for (const n of phys.nodes) {
        for (const x of n.nics) {
          out.push({ kind: 'network', id: `nic:${n.node}:${x.name}`, label: `${n.node} · ${x.name}`, group: 'nic', failure: { kind: 'nic', node: n.node, nic: x.name } });
        }
      }
      return out;
    }
    if (scenario === 'network_failure') {
      const bridges = new Map<string, { id: string; node: string }>();
      for (const vm of topo.vms) {
        for (const n of vm.nets) {
          const key = `${n.bridge}@${vm.node}`;
          if (!bridges.has(key)) bridges.set(key, { id: n.bridge, node: vm.node });
        }
      }
      return [...bridges.values()]
        .sort((a, b) => `${a.id}@${a.node}`.localeCompare(`${b.id}@${b.node}`))
        .map((b) => ({ kind: 'bridge' as const, id: b.id, node: b.node }));
    }
    const out: Array<{ kind: 'storage'; id: string; node?: string }> = [];
    for (const s of topo.storages) {
      if (s.type === 'pbs') continue; // W2 — chantier D
      if (s.shared === true) {
        out.push({ kind: 'storage', id: s.storage }); // élément unique (moteur : limité à s.nodes)
        continue;
      }
      // Élément LOCAL : nœuds = PveStorage.nodes (quand connus), sinon déduits
      // des VMs portant un disque sur ce stockage. Liste vide → élément legacy
      // sans nœud (aucune VM affectée si aucune VM ne l'utilise).
      const nodes =
        s.nodes != null && s.nodes.length > 0
          ? [...s.nodes].sort()
          : [...new Set(topo.vms.filter((v) => v.diskStorages.includes(s.storage)).map((v) => v.node))].sort();
      if (nodes.length === 0) {
        out.push({ kind: 'storage', id: s.storage });
        continue;
      }
      for (const node of nodes) out.push({ kind: 'storage', id: s.storage, node });
    }
    return out;
  }

  /**
   * WIF-D (plan 46) — données de backup pour le scénario `backup_failure` :
   * datastores PBS (cache 15 min) ⊕ état de backup PVE (cache 15 min) ⊕
   * réplications fraîches avec âge (cache poller). `null` si les backups sont
   * indisponibles (moteur → outcomes vides, dégradation propre).
   */
  async function backupInputFor(endpointId: string, force: boolean): Promise<WhatIfInput['backup']> {
    const [pbsServers, backups, replications] = await Promise.all([
      collected.getPbsServers(force).catch(() => []),
      collected.getEndpointBackups(endpointId, force).catch(() => null),
      collected.getEndpointReplications(endpointId).catch(() => []),
    ]);
    const nameByServer = new Map(pbsServers.map((s) => [s.id, s.name]));
    return {
      datastores: pbsServers.flatMap((s) =>
        s.datastores
          .filter((d) => d.error == null)
          .map((d) => ({
            server: s.id,
            store: d.name,
            serverName: nameByServer.get(s.id),
            guests: d.guests
              .map((g) => ({ vmid: Number(g.backupId), lastBackupAtSec: g.lastBackupAtSec }))
              // backupType 'host' → backupId = nom de nœud (non numérique) → exclu.
              .filter((g) => Number.isFinite(g.vmid)),
          })),
      ),
      // Backups indisponibles → états vides : le moteur ne peut pas conclure
      // (0 affectée — dégradation propre documentée, pas de 503 ici : la liste
      // des candidates datastore doit rester disponible).
      states: backups?.states ?? [],
      // Répliations FRAÎCHES avec âge vérifiable (null = jamais exécutée → ignorée).
      replications: replications
        .filter((r) => r.lastResult === 'ok' && r.lastEndAgeHours != null)
        .map((r) => ({ vmid: r.vmid, lastEndAgeHours: r.lastEndAgeHours as number })),
    };
  }

  /**
   * 61 WIF-F1 (plan 61) — CŒUR de calcul réutilisable (choix A validé : on mute
   * `WhatIfInput` et on REJOUER le pipeline partagé — une seule source de
   * vérité). Extrait du GET /api/whatif : mêmes validations, même input, même
   * sortie. `patch` absent = simulation AVANT (comportement historique) ;
   * patch présent = simulation APRÈS hypothèse (mutation pure via
   * `applyWhatIfPatch`). En cas d'erreur : `{ ok: false, status }` que
   * l'appelant applique comme statut de réponse.
   */
  async function computeWhatIf(
    endpointId: string,
    scenario: WhatIfScenario,
    elementId: string,
    vlan: number | null,
    force: boolean,
    patch?: WhatIfHypothesisPatch,
  ): Promise<
    | { ok: true; body: Record<string, unknown> }
    | { ok: false; status: number; error: string; message?: string }
  > {
    // W8.4 (plan 10) — `?refresh=1` : invalide le cache de topologie (collecte fraîche).
    const built = await topologyFor(endpointId, force);
    if (!built) return { ok: false, status: 404, error: 'endpoint-inconnu', message: `endpoint « ${endpointId} » inconnu` };
    // W3.3 (plan 29) — identifiant composé `kind:id@node` (éléments locaux par
    // nœud) ; forme legacy (`element=local-lvm`) → repli sans nœud.
    const parsed = parseWhatIfElementId(elementId);
    const kind =
      scenario === 'network_failure'
        ? ('bridge' as const)
        : scenario === 'pbs_failure'
          ? ('pbs' as const)
          : scenario === 'node_failure'
            ? ('node' as const)
            : scenario === 'physical_network'
              ? ('network' as const)
              : scenario === 'backup_failure'
                ? ('backup' as const)
                : ('storage' as const);
    // WIF-E3 (plan 45) — élément réseau physique : `element` = la clé d'encodage
    // partagée avec /topology ; forme inconnue → 400 (pas de simulation muette).
    const physicalFailure = scenario === 'physical_network' ? parseNetworkFailureKey(elementId) : null;
    if (scenario === 'physical_network' && physicalFailure == null) {
      return { ok: false, status: 400, error: 'element-invalide', message: `élément réseau « ${elementId} » non reconnu (formes : sw:/br:/bond:/nic:)` };
    }
    // WIF-D (plan 46) — datastore PBS : `backup:<serveur>/<datastore>` ; forme
    // inconnue → 400 (pas de simulation muette).
    let backupEl: { server: string; store: string } | null = null;
    if (scenario === 'backup_failure') {
      const parsedBackup = parseWhatIfElementId(elementId);
      const parts = parsedBackup?.kind === 'backup' ? parsedBackup.id.split('/') : null;
      if (parts == null || parts.length !== 2 || parts[0] === '' || parts[1] === '') {
        return { ok: false, status: 400, error: 'element-invalide', message: `élément PBS « ${elementId} » non reconnu (forme : backup:<serveur>/<datastore>)` };
      }
      backupEl = { server: parts[0]!, store: parts[1]! };
    }
    const element: WhatIfElement =
      scenario === 'physical_network'
        ? { kind: 'network', id: elementId, failure: physicalFailure ?? undefined }
        : scenario === 'backup_failure' && backupEl != null
          ? { kind: 'backup', id: backupEl.store, server: backupEl.server }
          : parsed ?? { kind, id: elementId };
    // WIF-E1 (plan 45) — verdict PRA de la panne de nœud : la demande du nœud
    // face à la capacité libre des AUTRES nœuds (moteur D3, seuils health.json).
    const absorption =
      scenario === 'node_failure'
        ? nodeFailureAbsorption({
            nodes: built.topo.nodes,
            failedNode: element.id,
            allocs: built.topo.vmAllocs,
            thresholds: ctx.config.health?.thresholds,
          })
        : null;
    const baseInput: WhatIfInput = {
      scenario,
      element,
      // W8.1 (plan 10) — endpointId au moteur : surcharges `endpoint/vmid` et
      // `clusterTagWeights` de la config de criticité.
      endpointId,
      vlanTag: vlan,
      vms: built.topo.vms,
      storages: built.topo.storages,
      haSids: built.topo.haSids,
      haRules: built.topo.haRules,
      replicatedVmids: built.topo.replicatedVmids,
      // WIF-E3 (plan 45) — topologie physique pour le scénario réseau physique.
      physical: built.topo.physical,
      // WIF-D (plan 46) — données de backup pour le scénario panne PBS.
      backup: scenario === 'backup_failure' ? await backupInputFor(endpointId, force) : undefined,
      criticality: config.getConfig(),
    };
    // 61 WIF-F1 — patch hypothèse : mutation PURE de l'entrée, même pipeline.
    const result = simulateWhatIf(patch == null ? baseInput : applyWhatIfPatch(baseInput, patch));
    return {
      ok: true,
      body: {
        endpointId,
        scenario,
        ...result,
        thresholds: built.topo.thresholds,
        // WIF-E1 (plan 45) — verdict PRA (scénario panne de nœud uniquement).
        absorption,
        // W8.4 (plan 10) — instant de la COLLECTE (stable en cache) + requête.
        collectedAt: built.topo.collectedAt,
        fetchedAt: Date.now(),
      },
    };
  }

  app.get('/api/whatif', async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const endpointId = typeof q.endpoint === 'string' && q.endpoint !== '' ? q.endpoint : undefined;
    if (!endpointId) return reply.code(400).send({ error: 'endpoint requis' });
    const scenario = parseScenario(q.scenario);
    const elementId = typeof q.element === 'string' && q.element !== '' ? q.element : undefined;
    if (!elementId) return reply.code(400).send({ error: 'element requis' });
    const vlanRaw = q.vlan;
    const vlan = vlanRaw != null && vlanRaw !== '' && Number.isFinite(Number(vlanRaw)) ? Number(vlanRaw) : null;
    const out = await computeWhatIf(endpointId, scenario, elementId, vlan, q.refresh === '1');
    if (!out.ok) return reply.code(out.status).send({ error: out.error, ...(out.message != null ? { message: out.message } : {}) });
    reply.send(out.body);
  });

  // 6.5 WIF (plan 57) — provider `whatif_critical_exposed` (métrique d'alarme
  // consommée par le moteur centreonnsca via ctx) : VMs CRITIQUES (facteur ≥ 3
  // : tag critical / override) exposées down ou protection-lost au scénario
  // panne de nœud — UNION par vmid sur tous les nœuds en panne. null =
  // topologie indisponible (noData — jamais de faux 0).
  ctx.whatIfCriticalExposed = async (endpointId: string): Promise<number | null> => {
    const built = await topologyFor(endpointId, false);
    if (!built) return null;
    const results = rankWhatIfSpof(
      {
        scenario: 'node_failure',
        endpointId,
        vms: built.topo.vms,
        storages: built.topo.storages,
        haSids: built.topo.haSids,
        haRules: built.topo.haRules,
        replicatedVmids: built.topo.replicatedVmids,
        physical: built.topo.physical,
        criticality: config.getConfig(),
      },
      candidates(built.topo, 'node_failure'),
    );
    const exposed = new Set<number>();
    for (const r of results) {
      for (const o of r.outcomes) {
        if ((o.kind === 'down' || o.kind === 'protection-lost') && o.criticality >= 3) exposed.add(o.vmid);
      }
    }
    return exposed.size;
  };

  app.get('/api/whatif/spof', async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const endpointId = typeof q.endpoint === 'string' && q.endpoint !== '' ? q.endpoint : undefined;
    if (!endpointId) return reply.code(400).send({ error: 'endpoint requis' });
    const scenario = parseScenario(q.scenario);
    // W8.4 (plan 10) — `?refresh=1` : collecte fraîche (invalide le cache 5 min).
    const force = q.refresh === '1';
    // W9.5 (plan 10) — VLAN taguée pris en compte par le CLASSEMENT réseau
    // (sinon le classement simulait tout le bridge pendant que la simulation
    // détaillée ne regardait qu'une VLAN).
    const vlanRaw = q.vlan;
    const vlan = vlanRaw != null && vlanRaw !== '' && Number.isFinite(Number(vlanRaw)) ? Number(vlanRaw) : null;

    /** Classement d'UN endpoint (outcomes tamponnés `endpointId` — vue all). */
    async function rankOne(epId: string) {
      const built = await topologyFor(epId, force);
      if (!built) return null;
      // WIF-D (plan 46) — données de backup pour le classement panne PBS.
      const backup = scenario === 'backup_failure' ? await backupInputFor(epId, force) : null;
      const results = rankWhatIfSpof(
        {
          scenario,
          endpointId: epId,
          ...(scenario === 'network_failure' && vlan != null ? { vlanTag: vlan } : {}),
          vms: built.topo.vms,
          storages: built.topo.storages,
          haSids: built.topo.haSids,
          haRules: built.topo.haRules,
          replicatedVmids: built.topo.replicatedVmids,
          // WIF-E3 (plan 45) — topologie physique (classement SPOF réseau physique).
          physical: built.topo.physical,
          backup,
          criticality: config.getConfig(),
        },
        candidates(built.topo, scenario, backup),
      );
      return { topo: built.topo, results: results.map((r) => stampResult(r, epId)) };
    }

    // W8.3 (plan 10) — `?endpoint=all` : fusion des classements PAR CLUSTER
    // (colonne cluster côté page). Les endpoints sont peu nombreux ; chaque
    // collecte est déjà bornée en interne (mapLimit).
    if (endpointId === 'all') {
      const perEp = await Promise.all(ctx.endpoints.map((ep) => rankOne(ep.id)));
      const ok = perEp.filter((x): x is NonNullable<typeof x> => x != null);
      const results = ok
        .flatMap((x) => x.results)
        .sort((a, b) => b.spofScore - a.spofScore || whatIfElementId(a.element).localeCompare(whatIfElementId(b.element)));
      reply.send({
        endpointId: 'all',
        scenario,
        results,
        // Seuils par endpoint ≠ un seul seuil : pas de fusion sémantique → null.
        thresholds: null,
        collectedAt: ok.length > 0 ? Math.max(...ok.map((x) => x.topo.collectedAt)) : null,
        fetchedAt: Date.now(),
      });
      return;
    }

    const one = await rankOne(endpointId);
    if (!one) return reply.code(404).send({ error: 'endpoint-inconnu' });
    reply.send({
      endpointId,
      scenario,
      results: one.results,
      thresholds: one.topo.thresholds,
      collectedAt: one.topo.collectedAt,
      fetchedAt: Date.now(),
    });
  });

  app.get('/api/whatif/elements', async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const endpointId = typeof q.endpoint === 'string' && q.endpoint !== '' ? q.endpoint : undefined;
    if (!endpointId) return reply.code(400).send({ error: 'endpoint requis' });
    const scenario = parseScenario(q.scenario);
    // W8.4 (plan 10) — `?refresh=1` : collecte fraîche (invalide le cache 5 min).
    const built = await topologyFor(endpointId, q.refresh === '1');
    if (!built) return reply.code(404).send({ error: 'endpoint-inconnu' });
    reply.send({
      endpointId,
      scenario,
      elements: candidates(built.topo, scenario, scenario === 'backup_failure' ? await backupInputFor(endpointId, q.refresh === '1') : null),
      /** VMs connues (compteur d'aide UI). */
      vmCount: built.topo.vms.length,
      haCount: built.topo.haSids.length,
      /** W6 (plan 29) — VMs dont la config PVE était illisible à la collecte. */
      mappingUnknownCount: built.topo.vms.filter((v) => v.mappingUnknown).length,
      thresholds: built.topo.thresholds,
      // W8.4 (plan 10) — instant de la COLLECTE (stable en cache).
      collectedAt: built.topo.collectedAt,
      fetchedAt: Date.now(),
    });
  });

  /**
   * WIF-C (plan 45) — RTO/RPO par VM + recommandations (LECTURE SEULE).
   * Joint : état de backup (cache poller 15 min), collecte whatif (HA +
   * interfaces + mapping, cache 5 min), réplications (cache poller), sites de
   * l'endpoint (config). ZÉRO nouvel appel PVE — toutes les données sont
   * déjà collectées ; `?refresh=1` force la collecte whatif (comme /elements).
   */
  // =========================================================================
  // 61 WIF-F1 (plan 61) — HYPOTHÈSES nommées : scénarios de modification
  // simulés AVANT/APRÈS sans toucher PVE (choix A validé : mutation PURE de
  // l'entrée du moteur via applyWhatIfPatch + rejeu du pipeline partagé).
  // Partagées entre utilisateurs (création authentifiée), suppression ADMIN.
  // =========================================================================

  app.get('/api/whatif/hypotheses', async (_req, reply) => {
    reply.send({ hypotheses: hypotheses.all() });
  });

  app.post('/api/whatif/hypotheses', async (req, reply) => {
    const user = req.authUser;
    if (!user) return reply.code(401).send({ error: 'auth-requis' });
    const body = (req.body ?? {}) as { name?: unknown; patch?: unknown };
    if (typeof body.name !== 'string' || body.name.trim() === '' || body.name.length > 80) {
      return reply.code(400).send({ error: 'nom-invalide', message: 'nom requis (1–80 caractères)' });
    }
    const patch = parseHypothesisPatch(body.patch);
    if (patch == null) return reply.code(400).send({ error: 'patch-invalide', message: 'patch attendu : objet { addHaVmids?, removeHaVmids?, addReplicatedVmids?, sharedStorages? }' });
    reply.code(201).send({ hypothesis: hypotheses.create(body.name.trim(), user.username, patch) });
  });

  app.delete('/api/whatif/hypotheses/:id', async (req, reply) => {
    const user = req.authUser;
    if (!user || user.role !== 'admin') return reply.code(403).send({ error: 'admin-only' });
    const { id } = req.params as { id: string };
    if (!hypotheses.remove(id)) return reply.code(404).send({ error: 'inconnue' });
    reply.send({ ok: true });
  });

  /**
   * Simulation AVANT/APRÈS d'une hypothèse : le même élément/scénario est
   * rejoué SANS patch (avant) puis AVEC le patch (après) ; gain = deltas des
   * counts d'outcomes + du score SPOF. Zéro nouvel appel PVE (caches topologie).
   */
  app.post('/api/whatif/hypotheses/:id/run', async (req, reply) => {
    const h = hypotheses.get((req.params as { id: string }).id);
    if (h == null) return reply.code(404).send({ error: 'inconnue' });
    const body = (req.body ?? {}) as { endpoint?: unknown; scenario?: unknown; element?: unknown; vlan?: unknown };
    const endpointId = typeof body.endpoint === 'string' && body.endpoint !== '' ? body.endpoint : undefined;
    const elementId = typeof body.element === 'string' && body.element !== '' ? body.element : undefined;
    if (!endpointId) return reply.code(400).send({ error: 'endpoint requis' });
    if (!elementId) return reply.code(400).send({ error: 'element requis' });
    const scenario = parseScenario(body.scenario);
    const vlan = typeof body.vlan === 'number' && Number.isFinite(body.vlan) ? body.vlan : null;
    const before = await computeWhatIf(endpointId, scenario, elementId, vlan, false, undefined);
    if (!before.ok) return reply.code(before.status).send({ error: before.error, ...(before.message != null ? { message: before.message } : {}) });
    const after = await computeWhatIf(endpointId, scenario, elementId, vlan, false, h.patch);
    if (!after.ok) return reply.code(after.status).send({ error: after.error, ...(after.message != null ? { message: after.message } : {}) });
    const countsBefore = whatIfOutcomeCounts(before.body as unknown as { outcomes: Array<{ kind: string; criticality: number }> });
    const countsAfter = whatIfOutcomeCounts(after.body as unknown as { outcomes: Array<{ kind: string; criticality: number }> });
    const gain = {
      down: countsAfter.down - countsBefore.down,
      protectionLost: countsAfter.protectionLost - countsBefore.protectionLost,
      moved: countsAfter.moved - countsBefore.moved,
      restarted: countsAfter.restarted - countsBefore.restarted,
      degraded: countsAfter.degraded - countsBefore.degraded,
      unknown: countsAfter.unknown - countsBefore.unknown,
      // W4 (plan 63 lot 2) — delta des bascules manuelles du réplica.
      manualRecovery: countsAfter.manualRecovery - countsBefore.manualRecovery,
      criticalExposed: countsAfter.criticalExposed - countsBefore.criticalExposed,
      spofScore:
        Number(after.body.spofScore ?? 0) - Number(before.body.spofScore ?? 0),
    };
    reply.send({
      hypothesis: h,
      endpointId,
      scenario,
      element: elementId,
      before: before.body,
      after: after.body,
      countsBefore,
      countsAfter,
      gain,
    });
  });

  /**
   * 61 WIF-F2 (plan 61) — historique quotidien de résilience (keep 90 j) :
   * `?endpoint=` (défaut) ou `?endpoint=all` (fusion par endpoint, tri at ASC
   * pour les graphiques d'évolution).
   */
  app.get('/api/whatif/history', async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const endpointId = typeof q.endpoint === 'string' && q.endpoint !== '' ? q.endpoint : undefined;
    if (!endpointId) return reply.code(400).send({ error: 'endpoint requis' });
    const ids = endpointId === 'all' ? ctx.endpoints.map((e) => e.id) : [endpointId];
    const points = ids
      .flatMap((id) => history.read(id))
      .sort((a, b) => a.at - b.at);
    reply.send({ endpointId, points, fetchedAt: Date.now() });
  });

  /**
   * 61 WIF-F3 (plan 61) — vue « Synthèse » : UNE ligne par endpoint (top SPOF,
   * VMs critiques exposées, pire verdict PRA, RTO/RPO max). Zéro nouvel appel
   * PVE : caches topologie + backups/réplications du poller. `?endpoint=all`
   * (défaut) ou un id ; échec de résilience d'un endpoint → lignes partielles
   * (rows vides → verdict « na », RTO « unknown »).
   */
  app.get('/api/whatif/synthesis', async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const requested = typeof q.endpoint === 'string' && q.endpoint !== '' ? q.endpoint : 'all';
    const ids = requested === 'all' ? ctx.endpoints.map((e) => e.id) : [requested];
    const rows = await Promise.all(
      ids.map(async (epId) => {
        const built = await topologyFor(epId, false);
        if (!built) return null;
        const spofResults = rankWhatIfSpof(
          {
            scenario: 'node_failure',
            endpointId: epId,
            vms: built.topo.vms,
            storages: built.topo.storages,
            haSids: built.topo.haSids,
            haRules: built.topo.haRules,
            replicatedVmids: built.topo.replicatedVmids,
            physical: built.topo.physical,
            criticality: config.getConfig(),
          },
          built.topo.nodes.map((n) => ({ kind: 'node' as const, id: n.node })),
        );
        const exposed = new Set<number>();
        for (const r of spofResults) {
          for (const o of r.outcomes) {
            if ((o.kind === 'down' || o.kind === 'protection-lost') && o.criticality >= 3) exposed.add(o.vmid);
          }
        }
        const absorptions = built.topo.nodes.map((n) =>
          nodeFailureAbsorption({
            nodes: built.topo.nodes,
            failedNode: n.node,
            allocs: built.topo.vmAllocs,
            thresholds: ctx.config.health?.thresholds,
          }),
        );
        // Résilience (RTO/RPO) — best-effort : backups indisponibles → rows vides.
        const [backups, replications] = await Promise.all([
          collected.getEndpointBackups(epId, false).catch(() => null),
          collected.getEndpointReplications(epId).catch(() => []),
        ]);
        const resilienceRows =
          backups == null
            ? []
            : buildResilienceRows({
                states: backups.states,
                whatIfVms: built.topo.vms,
                haRules: built.topo.haRules,
                replications,
                sites: built.ep.sites,
                nowSec: Math.floor(Date.now() / 1000),
              });
        return whatIfSynthesisRow({
          endpointId: epId,
          spof: spofResults.map((r) => ({ element: whatIfElementId(r.element), spofScore: r.spofScore, affectedCount: r.affectedCount })),
          criticalExposed: exposed.size,
          absorptions,
          resilienceRows,
        });
      }),
    );
    reply.send({ endpointId: requested, rows: sortWhatIfSynthesis(rows.filter((r): r is NonNullable<typeof r> => r != null)), fetchedAt: Date.now() });
  });

  app.get('/api/whatif/resilience', async (req, reply) => {
    const q = req.query as { endpoint?: string; refresh?: string } | undefined;
    const endpointId = typeof q?.endpoint === 'string' && q.endpoint !== '' ? q.endpoint : undefined;
    if (!endpointId) return reply.code(400).send({ error: 'endpoint requis' });
    const force = q?.refresh === '1';
    const built = await topologyFor(endpointId, force);
    if (!built) return reply.code(404).send({ error: 'endpoint-inconnu', message: `endpoint « ${endpointId} » inconnu` });
    const [backups, replications] = await Promise.all([
      collected.getEndpointBackups(endpointId, force).catch(() => null),
      collected.getEndpointReplications(endpointId).catch(() => []),
    ]);
    if (!backups) return reply.code(503).send({ error: 'backups-indisponibles' });
    const rows = buildResilienceRows({
      states: backups.states,
      whatIfVms: built.topo.vms,
      haRules: built.topo.haRules,
      replications,
      sites: built.ep.sites,
      nowSec: Math.floor(Date.now() / 1000),
    });
    const body: ResilienceResponse = {
      endpointId,
      collectedAt: built.topo.collectedAt,
      fetchedAt: Date.now(),
      rows,
      sites: resilienceSiteSummary(rows),
    };
    reply.send(body);
  });

  app.get('/api/admin/whatif-criticality', async (req, reply) => {
    const user = req.authUser;
    if (!user || user.role !== 'admin') return reply.code(403).send({ error: 'admin-only' });
    reply.send({
      file: config.getFile(),
      defaults: WHATIF_DEFAULT_CRITICALITY,
    });
  });

  app.put('/api/admin/whatif-criticality', async (req, reply) => {
    const user = req.authUser;
    if (!user || user.role !== 'admin') return reply.code(403).send({ error: 'admin-only' });
    const body = (req.body ?? {}) as {
      tagWeights?: unknown;
      clusterTagWeights?: unknown;
      poolWeights?: unknown;
      vms?: unknown;
      outcomeWeights?: unknown;
    };
    const next: {
      tagWeights?: Record<string, number>;
      clusterTagWeights?: Record<string, Record<string, number>>;
      poolWeights?: Record<string, number>;
      vms?: Record<string, number>;
      outcomeWeights?: Record<string, number>;
    } = {};
    if (body.tagWeights !== undefined) {
      if (typeof body.tagWeights !== 'object' || body.tagWeights === null || Array.isArray(body.tagWeights)) {
        return reply.code(400).send({ error: 'bad-tag-weights' });
      }
      const out: Record<string, number> = {};
      for (const [k, v] of Object.entries(body.tagWeights as Record<string, unknown>)) {
        if (k === '' || k.length > 64) return reply.code(400).send({ error: 'bad-tag-weight', message: `tag « ${k} » invalide` });
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1000) {
          return reply.code(400).send({ error: 'bad-tag-weight', message: `poids « ${k} » invalide (nombre 0–1000)` });
        }
        out[k] = v;
      }
      next.tagWeights = out;
    }
    if (body.vms !== undefined) {
      if (typeof body.vms !== 'object' || body.vms === null || Array.isArray(body.vms)) {
        return reply.code(400).send({ error: 'bad-vms' });
      }
      const out: Record<string, number> = {};
      for (const [k, v] of Object.entries(body.vms as Record<string, unknown>)) {
        // W8.1 (plan 10) — clés : `endpoint/vmid`, joker `*/vmid` ou legacy
        // `vmid` nu (= toutes clusters — ACCEPTÉ, migré en `*/vmid` ci-dessous).
        if (!/^(\d+|[A-Za-z0-9._-]+\/\d+|\*\/\d+)$/.test(k)) {
          return reply.code(400).send({ error: 'bad-vmid', message: `clé « ${k} » invalide (attendu : endpoint/vmid, */vmid ou vmid)` });
        }
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1000) {
          return reply.code(400).send({ error: 'bad-vm-weight', message: `poids de la VM ${k} invalide (nombre 0–1000)` });
        }
        out[k] = v;
      }
      // W8.1 — MIGRATION à l'écriture : les clés legacy `vmid` nu deviennent
      // la forme joker `*/vmid` (la lecture accepte les deux formes).
      next.vms = migrateWhatIfVmsKeys(out);
    }
    // W8.1 (plan 10) — surcharges de poids de tag PAR CLUSTER (clé = endpointId).
    if (body.clusterTagWeights !== undefined) {
      if (typeof body.clusterTagWeights !== 'object' || body.clusterTagWeights === null || Array.isArray(body.clusterTagWeights)) {
        return reply.code(400).send({ error: 'bad-cluster-tag-weights' });
      }
      const out: Record<string, Record<string, number>> = {};
      for (const [ep, weights] of Object.entries(body.clusterTagWeights as Record<string, unknown>)) {
        if (ep === '' || ep.length > 64) return reply.code(400).send({ error: 'bad-cluster-tag-weight', message: `endpoint « ${ep} » invalide` });
        if (typeof weights !== 'object' || weights === null || Array.isArray(weights)) {
          return reply.code(400).send({ error: 'bad-cluster-tag-weight', message: `poids de « ${ep} » invalide (objet tag → nombre)` });
        }
        const perTag: Record<string, number> = {};
        for (const [tag, v] of Object.entries(weights as Record<string, unknown>)) {
          if (tag === '' || tag.length > 64) return reply.code(400).send({ error: 'bad-cluster-tag-weight', message: `tag « ${tag} » invalide` });
          if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1000) {
            return reply.code(400).send({ error: 'bad-cluster-tag-weight', message: `poids du tag « ${tag} » invalide (nombre 0–1000)` });
          }
          perTag[tag] = v;
        }
        out[ep] = perTag;
      }
      next.clusterTagWeights = out;
    }
    // W8.1 (plan 10) — poids par POOL PVE (clé = nom du pool).
    if (body.poolWeights !== undefined) {
      if (typeof body.poolWeights !== 'object' || body.poolWeights === null || Array.isArray(body.poolWeights)) {
        return reply.code(400).send({ error: 'bad-pool-weights' });
      }
      const out: Record<string, number> = {};
      for (const [pool, v] of Object.entries(body.poolWeights as Record<string, unknown>)) {
        if (pool === '' || pool.length > 64) return reply.code(400).send({ error: 'bad-pool-weight', message: `pool « ${pool} » invalide` });
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1000) {
          return reply.code(400).send({ error: 'bad-pool-weight', message: `poids du pool « ${pool} » invalide (nombre 0–1000)` });
        }
        out[pool] = v;
      }
      next.poolWeights = out;
    }
    // W1 (plan 29) — gravité par outcome : clés bornées aux 5 kinds, poids 0–1000.
    if (body.outcomeWeights !== undefined) {
      if (typeof body.outcomeWeights !== 'object' || body.outcomeWeights === null || Array.isArray(body.outcomeWeights)) {
        return reply.code(400).send({ error: 'bad-outcome-weights' });
      }
      const out: Record<string, number> = {};
      for (const [k, v] of Object.entries(body.outcomeWeights as Record<string, unknown>)) {
        if (!OUTCOME_KINDS.includes(k)) return reply.code(400).send({ error: 'bad-outcome-weight', message: `outcome « ${k} » invalide` });
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1000) {
          return reply.code(400).send({ error: 'bad-outcome-weight', message: `poids de « ${k} » invalide (nombre 0–1000)` });
        }
        out[k] = v;
      }
      next.outcomeWeights = out;
    }
    // W8.1 (plan 10) — fusion AU NIVEAU DES CLÉS : un PUT partiel ne doit pas
    // effacer les champs non envoyés (ex. clusterTagWeights/poolWeights édités
    // depuis la page v2 pendant qu'un autre onglet admin enregistre). L'onglet
    // admin envoie la shape complète → comportement inchangé pour lui.
    const merged = { ...config.getFile(), ...next };
    if (!config.save(merged)) return reply.code(500).send({ error: 'save-failed' });
    ctx.auth.audit.append({ id: user.id, username: user.username }, 'whatif.criticality', 'whatif-criticality.json');
    reply.send({ ok: true, file: merged });
  });
}