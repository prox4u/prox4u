import type { FastifyInstance } from 'fastify';
import {
  WHATIF_DEFAULT_CRITICALITY,
  parseWhatIfElementId,
  rankWhatIfSpof,
  simulateWhatIf,
  type WhatIfElement,
  type WhatIfScenario,
} from '@prox4u/shared';
import type { AppContext } from '../../core/poller.js';
import type { CollectedData } from '../../core/collected-data.js';
import type { WhatIfCriticalityStore } from '../../core/whatif-criticality.js';
import { buildWhatIfTopology, type WhatIfTopology } from './collect.js';

function parseScenario(raw: unknown): WhatIfScenario {
  return raw === 'network_failure' || raw === 'pbs_failure' ? raw : 'storage_failure';
}

/** W1 (plan 29) — kinds d'outcome acceptés dans `outcomeWeights` (contrat closed). */
const OUTCOME_KINDS: readonly string[] = ['down', 'restarted', 'degraded', 'moved', 'unknown'];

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
export function registerWhatIf(app: FastifyInstance, ctx: AppContext, collected: CollectedData, config: WhatIfCriticalityStore): void {
  /** Topologie d'un endpoint (snapshot courant + collecteur caché). null si endpoint inconnu. */
  async function topologyFor(endpointId: string): Promise<{ ep: (typeof ctx.endpoints)[number]; topo: WhatIfTopology } | null> {
    const ep = ctx.endpoints.find((e) => e.id === endpointId);
    if (!ep) return null;
    const multi = collected.getMulti();
    const snap = multi?.endpoints.find((e) => e.id === endpointId)?.snapshot ?? null;
    const vms = snap?.vms ?? [];
    const topo = await buildWhatIfTopology({
      endpointId,
      source: ep.source,
      collected,
      nsca: ctx.nsca,
      vms,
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
  function candidates(topo: WhatIfTopology, scenario: WhatIfScenario): Array<{ kind: 'storage' | 'pbs' | 'bridge'; id: string; node?: string }> {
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

  app.get('/api/whatif', async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const endpointId = typeof q.endpoint === 'string' && q.endpoint !== '' ? q.endpoint : undefined;
    if (!endpointId) return reply.code(400).send({ error: 'endpoint requis' });
    const scenario = parseScenario(q.scenario);
    const elementId = typeof q.element === 'string' && q.element !== '' ? q.element : undefined;
    if (!elementId) return reply.code(400).send({ error: 'element requis' });
    const built = await topologyFor(endpointId);
    if (!built) return reply.code(404).send({ error: 'endpoint-inconnu', message: `endpoint « ${endpointId} » inconnu` });
    // W3.3 (plan 29) — identifiant composé `kind:id@node` (éléments locaux par
    // nœud) ; forme legacy (`element=local-lvm`) → repli sans nœud.
    const parsed = parseWhatIfElementId(elementId);
    const kind = scenario === 'network_failure' ? ('bridge' as const) : scenario === 'pbs_failure' ? ('pbs' as const) : ('storage' as const);
    const element: WhatIfElement = parsed ?? { kind, id: elementId };
    const vlanRaw = q.vlan;
    const vlan = vlanRaw != null && vlanRaw !== '' && Number.isFinite(Number(vlanRaw)) ? Number(vlanRaw) : null;
    const result = simulateWhatIf({
      scenario,
      element,
      vlanTag: vlan,
      vms: built.topo.vms,
      storages: built.topo.storages,
      haSids: built.topo.haSids,
      haRules: built.topo.haRules,
      replicatedVmids: built.topo.replicatedVmids,
      criticality: config.getConfig(),
    });
    reply.send({ endpointId, scenario, ...result, thresholds: built.topo.thresholds, fetchedAt: Date.now() });
  });

  app.get('/api/whatif/spof', async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const endpointId = typeof q.endpoint === 'string' && q.endpoint !== '' ? q.endpoint : undefined;
    if (!endpointId) return reply.code(400).send({ error: 'endpoint requis' });
    const scenario = parseScenario(q.scenario);
    const built = await topologyFor(endpointId);
    if (!built) return reply.code(404).send({ error: 'endpoint-inconnu' });
    const results = rankWhatIfSpof(
      {
        scenario,
        vms: built.topo.vms,
        storages: built.topo.storages,
        haSids: built.topo.haSids,
        haRules: built.topo.haRules,
        replicatedVmids: built.topo.replicatedVmids,
        criticality: config.getConfig(),
      },
      candidates(built.topo, scenario),
    );
    reply.send({ endpointId, scenario, results, thresholds: built.topo.thresholds, fetchedAt: Date.now() });
  });

  app.get('/api/whatif/elements', async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const endpointId = typeof q.endpoint === 'string' && q.endpoint !== '' ? q.endpoint : undefined;
    if (!endpointId) return reply.code(400).send({ error: 'endpoint requis' });
    const scenario = parseScenario(q.scenario);
    const built = await topologyFor(endpointId);
    if (!built) return reply.code(404).send({ error: 'endpoint-inconnu' });
    reply.send({
      endpointId,
      scenario,
      elements: candidates(built.topo, scenario),
      /** VMs connues (compteur d'aide UI). */
      vmCount: built.topo.vms.length,
      haCount: built.topo.haSids.length,
      /** W6 (plan 29) — VMs dont la config PVE était illisible à la collecte. */
      mappingUnknownCount: built.topo.vms.filter((v) => v.mappingUnknown).length,
      thresholds: built.topo.thresholds,
      fetchedAt: Date.now(),
    });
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
    const body = (req.body ?? {}) as { tagWeights?: unknown; vms?: unknown; outcomeWeights?: unknown };
    const next: { tagWeights?: Record<string, number>; vms?: Record<string, number>; outcomeWeights?: Record<string, number> } = {};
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
        if (!/^\d+$/.test(k)) return reply.code(400).send({ error: 'bad-vmid', message: `vmid « ${k} » invalide` });
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1000) {
          return reply.code(400).send({ error: 'bad-vm-weight', message: `poids de la VM ${k} invalide (nombre 0–1000)` });
        }
        out[k] = v;
      }
      next.vms = out;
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
    if (!config.save(next)) return reply.code(500).send({ error: 'save-failed' });
    ctx.auth.audit.append({ id: user.id, username: user.username }, 'whatif.criticality', 'whatif-criticality.json');
    reply.send({ ok: true, file: next });
  });
}