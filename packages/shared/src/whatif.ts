/**
 * E5 — Simulateur What-if / SPOF (piste « reprise PegaProx », clean-room).
 *
 * Moteur PUR (aucun I/O) : à partir d'un TOPOLoGE (VMs + datastores + règles
 * HA + réplications + config de criticité), simule la panne d'un élément
 * (datastore, PBS, bridge réseau) et prédit l'outcome par VM affectée.
 *
 * Outcomes typés :
 *   - `down`      : la VM restera éteinte / coupée (aucune protection)
 *   - `restarted` : la VM redémarrera (règle HA lue dans PVE) — mais sur un
 *                   datastore non partagé le démarrage peut échouer (raison)
 *   - `moved`     : la VM basculera sur un autre nœud (réplication ok ou
 *                   HA + datastore partagé)
 *   - `degraded`  : la VM survit avec perte partielle (2ᵉ carte réseau sur un
 *                   autre réseau pour le scénario réseau)
 *   - `unknown`   : données insuffisantes pour trancher (jamais émis par le
 *                   moteur actuel — réservé à une évolution)
 *
 * Chaque outcome porte une AFFIRMATION, pour ne jamais survendre la prédiction :
 *   - `known`      : règle HA lue dans PVE (`/cluster/ha/resources`)
 *   - `calculated` : déduit des mappings (disques, cartes, réplication)
 *   - `assumed`    : hypothèse déclarée (ex. pas de HA ni réplication → down)
 *
 * Criticité hybride (décision utilisateur 2026-12-11) : priorité
 * OVERRIDE JSON admin > TAG PVE (poids réglables, défauts critical ×3 /
 * important ×2) > défaut ×1.
 *
 * Score SPOF d'un élément = Σ gravité(outcome) × criticité(VM). Échelle
 * « gravité de l'impact » (W1, plan 29 — remplace l'ancienne échelle
 * down=3/moved=2/degraded=1/restarted=0.5/unknown=1 qui classait une VM
 * PROTÉGÉE (moved) au-dessus d'une VM dégradée) :
 * down=1,0 · degraded=0,4 · restarted=0,3 · unknown=0,8 · moved=0,05.
 * Poids RÉGLABLES via `outcomeWeights` dans whatif-criticality.json
 * (défauts = l'échelle ci-dessus ; fusion partielle avec les défauts).
 *
 * `node_failure` n'est PAS simulé ici : il est déjà couvert par le PRA N-1
 * existant (computePra). E5 généralise aux pannes storage / réseau / PBS.
 */

// --- Types ------------------------------------------------------------------

export type WhatIfScenario = 'storage_failure' | 'network_failure' | 'pbs_failure';

export type WhatIfOutcomeKind = 'down' | 'degraded' | 'moved' | 'restarted' | 'unknown';

export type WhatIfAssertion = 'known' | 'calculated' | 'assumed';

/** Code de raison (traduit côté web via `whatif.reason.<code>`). */
export type WhatIfReasonCode =
  /** Job de réplication actif (dernier résultat ok) — la VM bascule. */
  | 'ha-replicated'
  /** Règle HA + datastore partagé — bascule automatique sur un autre nœud. */
  | 'ha-shared-moved'
  /** Règle HA mais datastore non partagé — redémarrage auto, démarrage incertain. */
  | 'ha-restart'
  /** Ni règle HA ni réplication — la VM restera éteinte. */
  | 'no-ha-down'
  /** 2ᵉ carte réseau sur un autre réseau — perte partielle de connectivité. */
  | 'net-degraded'
  /** Carte réseau unique sur l'élément en panne — connectivité perdue. */
  | 'net-down';

/** Carte réseau d'une VM (vue plate de ParsedVmNet — bridge + VLAN taguée). */
export interface WhatIfNetIf {
  /** valeur de `bridge=` (vmbr0, …). */
  bridge: string;
  /** ID VLAN tagué (`tag=`) — null = VLAN natif. */
  tag: number | null;
}

/** VM participant au simulateur (mappings joints par le collecteur serveur). */
export interface WhatIfVm {
  vmid: number;
  name: string;
  node: string;
  tags?: string[];
  /** autostart PVE (config `autostart`) — informatif (le HA seul redémarre). */
  autostart?: boolean;
  /** datastores hébergeant au moins un disque de la VM. */
  diskStorages: string[];
  /** interfaces réseau branchées (bridge + tag VLAN). */
  nets: WhatIfNetIf[];
}

/** Datastore (vue plate de PveStorage — type + partage). */
export interface WhatIfStorage {
  storage: string;
  /** type PVE (`dir`, `zfs`, `pbs`, …) — `pbs` déclenche le scénario pbs_failure. */
  type: string;
  /** stockage partagé (Ceph/NFS…) — null si inconnu (hypothèse prudente : non). */
  shared?: boolean | null;
}

/** Élément simulable (panne). */
export interface WhatIfElement {
  kind: 'storage' | 'pbs' | 'bridge';
  /** nom du datastore / du bridge. */
  id: string;
}

/** Config de criticité (data/whatif-criticality.json, défauts intégrés). */
export interface WhatIfCriticalityConfig {
  /** poids par tag PVE (ex. { critical: 3, important: 2 }). */
  tagWeights: Record<string, number>;
  /** surcharges admin par VMID (clé = String(vmid)) — PRIORITAIRE sur les tags. */
  vms: Record<string, number>;
  /**
   * W1 (plan 29) — gravité par outcome pour le score SPOF (réglable). Absent
   * par clé → défaut de `SPOF_WEIGHTS` (échelle « gravité de l'impact »).
   */
  outcomeWeights?: Partial<Record<WhatIfOutcomeKind, number>>;
}

/** Défauts intégrés (appliqués quand la config JSON est absente/incomplète). */
export const WHATIF_DEFAULT_CRITICALITY: WhatIfCriticalityConfig = {
  tagWeights: { critical: 3, important: 2 },
  vms: {},
  outcomeWeights: { down: 1, restarted: 0.3, degraded: 0.4, moved: 0.05, unknown: 0.8 },
};

/**
 * Poids d'un outcome dans le score SPOF — échelle « gravité de l'impact »
 * (W1, plan 29) : `down` 1,0 · `unknown` 0,8 (prudence) · `degraded` 0,4 ·
 * `restarted` 0,3 (interruption courte, stockage partagé) · `moved` 0,05
 * (bascule sans interruption). Sert de REPLI quand la config n'a pas de
 * poids pour un outcome ; la source réglable est
 * `WhatIfCriticalityConfig.outcomeWeights`.
 */
export const SPOF_WEIGHTS: Record<WhatIfOutcomeKind, number> = {
  down: 1,
  moved: 0.05,
  degraded: 0.4,
  restarted: 0.3,
  unknown: 0.8,
};

/** Outcome prédit pour une VM. */
export interface WhatIfOutcome {
  vmid: number;
  name: string;
  node: string;
  kind: WhatIfOutcomeKind;
  reason: WhatIfReasonCode;
  assertion: WhatIfAssertion;
  /** facteur de criticité appliqué (≥ 1). */
  criticality: number;
  /** source du facteur : surcharge JSON admin / tag PVE / défaut. */
  criticalitySource: 'override' | 'tag' | 'default';
}

/** Résultat d'une simulation (un élément en panne). */
export interface WhatIfResult {
  element: WhatIfElement;
  outcomes: WhatIfOutcome[];
  /** Σ poids(outcome) × criticité — classement SPOF. */
  spofScore: number;
  /** VMs au moins dégradées (down + moved + restarted + degraded). */
  affectedCount: number;
}

/** Entrée du moteur (topologie complète, assemblée par le collecteur). */
export interface WhatIfInput {
  scenario: WhatIfScenario;
  element: WhatIfElement;
  /** Tag VLAN filter (scénario réseau uniquement) — null = tout le bridge. */
  vlanTag?: number | null;
  vms: WhatIfVm[];
  storages: WhatIfStorage[];
  /** sids PVE des règles HA (`vm:<vmid>`, `ct:<vmid>`…). */
  haSids: string[];
  /** VMIDs avec job de réplication frais (dernier résultat ok) — `moved`. */
  replicatedVmids: number[];
  criticality: WhatIfCriticalityConfig;
}

// --- Criticité ---------------------------------------------------------------

/** Facteur de criticité d'une VM — priorité override JSON > tag > défaut ×1. */
export function whatIfCriticality(
  vmid: number,
  tags: string[] | undefined,
  cfg: WhatIfCriticalityConfig,
): { factor: number; source: 'override' | 'tag' | 'default'; tag?: string } {
  const override = cfg.vms[String(vmid)];
  if (typeof override === 'number' && Number.isFinite(override) && override > 0) {
    return { factor: override, source: 'override' };
  }
  let best: { factor: number; tag: string } | null = null;
  for (const tag of tags ?? []) {
    const w = cfg.tagWeights[tag];
    if (typeof w === 'number' && Number.isFinite(w) && (best == null || w > best.factor)) {
      best = { factor: w, tag };
    }
  }
  if (best != null) return { factor: best.factor, source: 'tag', tag: best.tag };
  return { factor: 1, source: 'default' };
}

/** Fusionne une config partiellement fournie avec les défauts intégrés. */
export function mergeWhatIfCriticality(
  partial: Partial<WhatIfCriticalityConfig> | null | undefined,
): WhatIfCriticalityConfig {
  return {
    tagWeights: { ...WHATIF_DEFAULT_CRITICALITY.tagWeights, ...(partial?.tagWeights ?? {}) },
    vms: { ...(partial?.vms ?? {}) },
    // W1 (plan 29) : fusion PARTIELLE des poids d'outcome — une clé absente
    // de la config garde sa gravité par défaut.
    outcomeWeights: { ...WHATIF_DEFAULT_CRITICALITY.outcomeWeights, ...(partial?.outcomeWeights ?? {}) },
  };
}

// --- Moteur ------------------------------------------------------------------

/**
 * Gravité d'un outcome pour le score (W1, plan 29) : poids RÉGLABLE de la
 * config (`outcomeWeights`) avec repli sur l'échelle par défaut
 * `SPOF_WEIGHTS` (config brute hors store — mocks/tests).
 */
function outcomeWeightOf(cfg: WhatIfCriticalityConfig, kind: WhatIfOutcomeKind): number {
  const w = cfg.outcomeWeights?.[kind];
  return typeof w === 'number' && Number.isFinite(w) && w >= 0 ? w : SPOF_WEIGHTS[kind];
}

/**
 * Simule la panne d'un élément et prédit l'outcome par VM affectée.
 *
 * Scénarios :
 *   - `storage_failure` / `pbs_failure` : les VM dont un DISQUE est sur le
 *     datastore. Ordre de résolution : réplication fraîche → `moved` ; sinon
 *     règle HA + datastore partagé → `moved` ; sinon règle HA → `restarted`
 *     (averti : datastore non partagé) ; sinon → `down` (hypothèse).
 *   - `network_failure` : les VM dont une CARTE est sur le bridge (et le tag
 *     VLAN si précisé). Autre carte HORS du périmètre de la panne (W7) →
 *     `degraded` ; sinon carte unique → `down` (la VM tourne mais est
 *     injoignable).
 */
export function simulateWhatIf(input: WhatIfInput): WhatIfResult {
  const { scenario, element, vms, storages, haSids, replicatedVmids, criticality } = input;
  const haSet = new Set(haSids);
  const replicated = new Set(replicatedVmids);
  const outcomes: WhatIfOutcome[] = [];

  const critOf = (vm: WhatIfVm) => whatIfCriticality(vm.vmid, vm.tags, criticality);

  const push = (vm: WhatIfVm, kind: WhatIfOutcomeKind, reason: WhatIfReasonCode, assertion: WhatIfAssertion): void => {
    const c = critOf(vm);
    outcomes.push({
      vmid: vm.vmid,
      name: vm.name,
      node: vm.node,
      kind,
      reason,
      assertion,
      criticality: c.factor,
      criticalitySource: c.source,
    });
  };

  if (scenario === 'storage_failure' || scenario === 'pbs_failure') {
    const st = storages.find((s) => s.storage === element.id);
    const shared = st?.shared === true;
    for (const vm of vms) {
      if (!vm.diskStorages.includes(element.id)) continue;
      if (replicated.has(vm.vmid)) {
        // Réplication fraîche → la copie cible est joignable après la panne.
        push(vm, 'moved', 'ha-replicated', 'calculated');
      } else if (haSet.has(`vm:${vm.vmid}`) || haSet.has(`ct:${vm.vmid}`)) {
        if (shared) {
          push(vm, 'moved', 'ha-shared-moved', 'known');
        } else {
          // HA connu, mais sans stockage partagé le redémarrage sur un autre
          // nœud n'a pas accès aux disques → démarrage incertain (averti).
          push(vm, 'restarted', 'ha-restart', 'known');
        }
      } else {
        push(vm, 'down', 'no-ha-down', 'assumed');
      }
    }
  } else {
    // network_failure
    const tag = input.vlanTag ?? null;
    for (const vm of vms) {
      // W7 (plan 29) : le périmètre de la panne = cartes dont le couple
      // (bridge, tag) est touché ; « autre connectivité » = carte HORS de ce
      // périmètre (une autre VLAN taguée sur le MÊME bridge survit — l'ancien
      // test « bridge différent » la comptait à tort perdue).
      const isHit = (n: WhatIfNetIf) => n.bridge === element.id && (tag == null || n.tag === tag);
      const hit = vm.nets.filter(isHit);
      if (hit.length === 0) continue;
      const other = vm.nets.some((n) => !isHit(n));
      if (other) {
        push(vm, 'degraded', 'net-degraded', 'calculated');
      } else {
        push(vm, 'down', 'net-down', 'assumed');
      }
    }
  }

  // Ordre déterministe : score décroissant puis vmid.
  outcomes.sort((a, b) => {
    const w = outcomeWeightOf(criticality, b.kind) * b.criticality - outcomeWeightOf(criticality, a.kind) * a.criticality;
    return w !== 0 ? w : a.vmid - b.vmid;
  });

  const spofScore = outcomes.reduce((acc, o) => acc + outcomeWeightOf(criticality, o.kind) * o.criticality, 0);
  return { element, outcomes, spofScore: Math.round(spofScore * 100) / 100, affectedCount: outcomes.length };
}

/** Un élément candidate au classement SPOF (énuméré par le collecteur). */
export interface WhatIfSpofCandidate {
  kind: 'storage' | 'pbs' | 'bridge';
  id: string;
}

/**
 * Classement SPOF : simule chaque élément candidate et trie par score décroissant.
 * Les éléments sans VM affectée (score 0) sont conservés (visibilité « aucun
 * impact ») mais en fin de liste.
 */
export function rankWhatIfSpof(input: Omit<WhatIfInput, 'element'>, candidates: WhatIfSpofCandidate[]): WhatIfResult[] {
  return candidates
    .map((c) => simulateWhatIf({ ...input, element: { kind: c.kind, id: c.id } }))
    .sort((a, b) => b.spofScore - a.spofScore || a.element.id.localeCompare(b.element.id));
}