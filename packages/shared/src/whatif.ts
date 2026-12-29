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
 * `node_failure` est simulé ici depuis WIF-E1 (plan 45) avec verdict PRA
 * d'absorption ; `backup_failure` (WIF-D, plan 46) simule la PERTE DE
 * PROTECTION (RPO/RTO) d'un datastore PBS. E5 généralise aux pannes
 * storage / réseau / PBS.
 */

// WIF-E3 (plan 45) — panne réseau PHYSIQUE : le moteur réutilise le modèle
// d'impact de la topologie (`impactAnalysis`, TOP-A→L) via `input.physical`.
import type { NetworkFailure, NetworkTopology } from './network.js';
import { impactAnalysis } from './network.js';
// WIF-D (plan 46) — scénario `backup_failure` : état de backup PVE par guest.
import type { BackupGuestState } from './backups.js';

// --- Types ------------------------------------------------------------------

export type WhatIfScenario =
  | 'storage_failure'
  | 'network_failure'
  | 'pbs_failure'
  | 'node_failure'
  | 'physical_network'
  // WIF-D (plan 46) — panne PBS = PERTE DE PROTECTION (RPO/RTO), réécriture
  // annoncée par W2. `pbs_failure` LEGACY reste dormant (simulé comme datastore
  // de disques → « aucun impact » permanent — conservé pour compatibilité API).
  | 'backup_failure';

export type WhatIfOutcomeKind = 'down' | 'degraded' | 'moved' | 'restarted' | 'unknown' | 'protection-lost' | 'manual-recovery';

export type WhatIfAssertion = 'known' | 'calculated' | 'assumed';

/** Code de raison (traduit côté web via `whatif.reason.<code>`). */
export type WhatIfReasonCode =
  /** Job de réplication actif (dernier résultat ok) — la VM bascule. */
  | 'ha-replicated'
  /** W4 (plan 63 lot 2) — répliquée SANS règle HA : promotion manuelle du réplica. */
  | 'replicated-no-ha'
  /**
   * W5.3 (plan 29) — panne d'élément LOCAL au nœud + disques sur stockage
   * partagé : la HA relance la VM ailleurs, disques accessibles → bascule.
   * (L'ancienne logique « HA + panne du stockage partagé lui-même → moved »
   * faisait l'INVERSE — cf. `ha-shared-down`.)
   */
  | 'ha-shared-moved'
  /** Règle HA mais datastore non partagé — redémarrage auto, démarrage incertain. */
  | 'ha-restart'
  /** Ni règle HA ni réplication — la VM restera éteinte. */
  | 'no-ha-down'
  /**
   * W5.2 (plan 29) — règle HA + stockage LOCAL en panne sans réplication : la
   * HA relancera la VM mais ses disques sont perdus → éteinte.
   */
  | 'ha-no-storage'
  /**
   * W5.3 (plan 29) — panne du stockage PARTAGÉ lui-même : les disques sont
   * indisponibles pour TOUS les nœuds, la HA ne compense pas → éteinte.
   */
  | 'ha-shared-down'
  /**
   * W5.4 (plan 29) — groupe HA restreint à des nœuds tous touchés par la panne
   * → aucune bascule possible.
   */
  | 'ha-no-failover'
  /**
   * W6 (plan 29) — config VM illisible (mapping inconnu) : la panne POURRAIT
   * la concerner → incertain (affirmation `assumed`).
   */
  | 'config-unreadable'
  /** 2ᵉ carte réseau sur un autre réseau — perte partielle de connectivité. */
  | 'net-degraded'
  /** Carte réseau unique sur l'élément en panne — connectivité perdue. */
  | 'net-down'
  /**
   * WIF-D (plan 46) — datastore PBS en panne : PLUS AUCUNE source de reprise
   * (ni réplication fraîche, ni autre backup) → RPO ∞ + RTO `none`.
   */
  | 'backup-lost-no-source'
  /**
   * WIF-D (plan 46) — datastore PBS en panne : la RÉPLICATION fraîche reste
   * (RPO après panne = âge de la réplication).
   */
  | 'backup-lost-replication'
  /**
   * WIF-D (plan 46) — datastore PBS en panne : un AUTRE backup (plus vieux)
   * reste sur un autre datastore (RPO après panne = son âge).
   */
  | 'backup-lost-older';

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
  /**
   * W8.1 (plan 10) — pool PVE de la VM (config `pool`) — sert aux
   * `poolWeights` de la config de criticité. null/absent = sans pool.
   */
  pool?: string | null;
  /**
   * W6 (plan 29) — config PVE ILLISIBLE au moment de la collecte : disques/réseaux
   * inconnus. Toute panne qui POURRAIT la concerner (même nœud pour un élément
   * local ; tout élément partagé) produit un outcome `unknown`
   * (`config-unreadable`, affirmation `assumed`) au lieu de l'ignorer.
   */
  mappingUnknown?: boolean;
}

/** Datastore (vue plate de PveStorage — type + partage). */
export interface WhatIfStorage {
  storage: string;
  /** type PVE (`dir`, `zfs`, `pbs`, …) — `pbs` déclenche le scénario pbs_failure. */
  type: string;
  /** stockage partagé (Ceph/NFS…) — null si inconnu (hypothèse prudente : non). */
  shared?: boolean | null;
  /**
   * W3 (plan 29) — nœuds qui EXPOSENT ce datastore (champ `nodes` de
   * /cluster/storage) — vide/absent = inconnu. Un stockage partagé reste un
   * élément unique limité à ces nœuds.
   */
  nodes?: string[];
}

/** Élément simulable (panne). */
export interface WhatIfElement {
  kind: 'storage' | 'pbs' | 'bridge' | 'node' | 'network' | 'backup';
  /** nom du datastore / du bridge / du nœud / clé réseau encodée (voir `networkFailureKey`) / datastore PBS. */
  id: string;
  /**
   * W3 (plan 29) — nœud d'un élément LOCAL (stockage non partagé ou `shared`
   * inconnu, bridge) : seules les VMs de CE nœud sont touchées. Absent =
   * élément global (stockage partagé — limité aux nœuds le portant).
   */
  node?: string;
  /**
   * WIF-E3 (plan 45) — défaillance réseau physique résolue (scénario
   * `physical_network` uniquement) ; absente pour les autres scénarios.
   */
  failure?: NetworkFailure;
  /**
   * WIF-D (plan 46) — id du serveur PBS propriétaire (scénario `backup_failure`
   * uniquement) : disambiguë les homonymies de datastores entre serveurs.
   */
  server?: string;
}

/** Config de criticité (data/whatif-criticality.json, défauts intégrés). */
export interface WhatIfCriticalityConfig {
  /** poids par tag PVE (ex. { critical: 3, important: 2 }) — GLOBAUX (tous clusters). */
  tagWeights: Record<string, number>;
  /**
   * W8.1 (plan 10) — surcharge de `tagWeights` PAR CLUSTER (clé = endpointId) :
   * les tags d'un cluster peuvent peser différemment des poids globaux.
   */
  clusterTagWeights?: Record<string, Record<string, number>>;
  /**
   * W8.1 (plan 10) — poids par POOL PVE (clé = nom du pool) : appliqué après
   * les tags (l'ordre de résolution est documenté sur `whatIfCriticality`).
   */
  poolWeights?: Record<string, number>;
  /**
   * Surcharges admin par VM — PRIORITAIRES sur les tags. Clés (W8.1, plan 10) :
   * `endpoint/vmid` (cluster précis), la forme joker (`*` + `/vmid`, tous
   * clusters) ou l'ancien format `vmid` (= tous clusters — ACCEPTÉ, migré vers
   * la forme joker à la prochaine écriture admin).
   */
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
  outcomeWeights: { down: 1, restarted: 0.3, degraded: 0.4, moved: 0.05, unknown: 0.8, 'protection-lost': 0.6, 'manual-recovery': 0.7 },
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
  // W4 (plan 63 lot 2) — réplication sans HA : bascule MANUELLE (promotion du
  // réplica) entre `unknown` et `degraded` (plan 10 : 0,7).
  'manual-recovery': 0.7,
  moved: 0.05,
  degraded: 0.4,
  restarted: 0.3,
  unknown: 0.8,
  // WIF-D (plan 46) — perte de protection SANS perte de disponibilité : entre
  // `degraded` (0,4 — perte partielle) et `unknown` (0,8 — prudence).
  'protection-lost': 0.6,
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
  /** source du facteur : surcharge JSON admin / tag PVE / pool / défaut. */
  criticalitySource: 'override' | 'tag' | 'pool' | 'default';
  /**
   * W8.3 (plan 10) — endpoint d'origine, TAMPOSÉ par les routes serveur
   * (le moteur est pur, il ne connaît pas l'endpoint) — sert aux liens VM
   * et à la colonne cluster de la vue tous-clusters. Optionnel (D6).
   */
  endpointId?: string;
  /**
   * WIF-D (plan 46) — détail de la protection APRÈS la panne du datastore PBS
   * (scénario `backup_failure` uniquement) : RPO fini restant (null = ∞) et
   * catégorie de reprise. Optionnel (D6).
   */
  backup?: { rpoAfterHours: number | null; rtoAfter: WhatIfRtoAfter };
}

/** Résultat d'une simulation (un élément en panne). */
export interface WhatIfResult {
  element: WhatIfElement;
  outcomes: WhatIfOutcome[];
  /** Σ poids(outcome) × criticité — classement SPOF. */
  spofScore: number;
  /** VMs au moins dégradées (down + moved + restarted + degraded). */
  affectedCount: number;
  /**
   * W8.3 (plan 10) — endpoint d'origine, TAMPOSÉ par la route serveur dans la
   * vue tous-clusters (`?endpoint=all`) — colonne cluster du classement.
   * Optionnel (D6).
   */
  endpointId?: string;
  /**
   * WIF-D (plan 46) — verdict agrégé de la perte de protection (scénario
   * `backup_failure` uniquement) — bandeau web. Optionnel (D6).
   */
  protection?: BackupFailureSummary | null;
}

/**
 * WIF-D (plan 46) — catégorie de mécanisme de reprise APRÈS la perte d'un
 * datastore PBS (D4) : `none` = AUCUNE source de reprise (RPO ∞). Union locale
 * au simulateur — `ResilienceRtoCategory` (resilience.ts) conserve ses 4
 * catégories (ses drapeaux couvrent déjà « sans source »).
 */
export type WhatIfRtoAfter = 'relocate' | 'restart' | 'restore' | 'none';

/** Données de backup jointes au moteur (scénario `backup_failure` uniquement). */
export interface WhatIfBackupInput {
  /**
   * TOUS les datastores PBS (tous serveurs) avec l'âge du dernier backup par
   * guest — jointure `backupId` ↔ vmid. LIMITE documentée : PBS ne remonte ni
   * nœud ni cluster → collision vmid inter-endpoints possible (config PBS en
   * pratique rattachée à un cluster).
   */
  datastores: Array<{
    /** id du serveur PBS (clusters.json). */
    server: string;
    /** nom du datastore. */
    store: string;
    /**
     * WIF-D (plan 46) — nom AFFICHEUR du serveur (libellé des candidates web) ;
     * le moteur l'ignore (affichage seul).
     */
    serverName?: string;
    /** guests du datastore — âge du dernier backup (unix s, champ PBS `last-backup`). */
    guests: Array<{ vmid: number; lastBackupAtSec: number }>;
  }>;
  /** État de backup PVE par guest (dernier fichier : volid + âge) — « autres sources ». */
  states: BackupGuestState[];
  /** Répliations FRAÎCHES (dernier résultat ok) avec âge en heures — repli RPO. */
  replications: Array<{ vmid: number; lastEndAgeHours: number }>;
}

/** Verdict agrégé d'une panne de datastore PBS (bandeau web — D3). */
export interface BackupFailureSummary {
  /** VMs affectées (protection perdue — voir `outcomes`). */
  affectedCount: number;
  /** VMs SANS aucune source de reprise (RPO ∞ + RTO `none`). */
  noSourceCount: number;
  /** VMs avec repli sur la réplication fraîche. */
  replicationCount: number;
  /** VMs avec un autre backup (plus vieux) restant. */
  olderCount: number;
  /** RPO FINI maximal après panne (heures) — null si toutes les RPO sont ∞. */
  maxRpoAfterHours: number | null;
}

/** Entrée du moteur (topologie complète, assemblée par le collecteur). */
export interface WhatIfInput {
  scenario: WhatIfScenario;
  element: WhatIfElement;
  /**
   * W8.1 (plan 10) — endpointId de la simulation (résolution des surcharges
   * de criticité `endpoint/vmid` et des `clusterTagWeights`). Optionnel :
   * absent → seule la forme joker (`*` + `/vmid`) et le legacy `vmid`
   * s'appliquent.
   */
  endpointId?: string;
  /** Tag VLAN filter (scénario réseau uniquement) — null = tout le bridge. */
  vlanTag?: number | null;
  vms: WhatIfVm[];
  storages: WhatIfStorage[];
  /** sids PVE des règles HA (`vm:<vmid>`, `ct:<vmid>`…). */
  haSids: string[];
  /**
   * W5 (plan 29) — règles HA DÉTAILLÉES (état + groupe) : `state`
   * `disabled`/`ignored` = PAS de HA ; `groupNodes` restreint à des nœuds tous
   * touchés = pas de bascule. Optionnel : absent → dérivé de `haSids` (chaque
   * sid = HA valide, comportement historique).
   */
  haRules?: WhatIfHaRule[];
  /** VMIDs avec job de réplication frais (dernier résultat ok) — `moved`. */
  replicatedVmids: number[];
  /**
   * WIF-E3 (plan 45) — topologie réseau PHYSIQUE (scénario `physical_network`) :
   * le moteur résout la défaillance via `impactAnalysis` (même modèle que
   * /topology). null/absent = scénario indisponible (outcomes vides).
   */
  physical?: NetworkTopology | null;
  /**
   * WIF-D (plan 46) — données de backup (scénario `backup_failure`) : datastores
   * PBS + états PVE + réplications fraîches. null/absent = scénario indisponible
   * (outcomes vides — dégradation propre).
   */
  backup?: WhatIfBackupInput | null;
  criticality: WhatIfCriticalityConfig;
}

/**
 * W5 (plan 29) — règle HA détaillée (parsing LARGE de `/cluster/ha/resources`
 * ⊕ `/cluster/ha/groups` — champs PVE 9 « à confirmer au labo », absents =
 * inconnus). `maxRelocate`/`maxRestart` sont lus (W5.1) pour les futures
 * règles d'affinité PVE 9 — non consommés par le moteur actuel.
 */
export interface WhatIfHaRule {
  /** sid PVE (`vm:<vmid>`, `ct:<vmid>`…). */
  sid: string;
  /** état PVE — `disabled`/`ignored` = PAS de HA. Absent = inconnu (HA supposée valide). */
  state?: string;
  /** groupe HA (quand PVE le rapporte sur la ressource). */
  group?: string;
  /** nœuds du groupe — `null` = « all »/inconnu (pas de restriction). */
  groupNodes?: string[] | null;
  maxRelocate?: number | null;
  maxRestart?: number | null;
}

// --- Criticité ---------------------------------------------------------------

/**
 * Facteur de criticité d'une VM — ordre de résolution (W8.1, plan 10) :
 * 1. surcharge admin EXACTE `endpoint/vmid` ;
 * 2. surcharge admin TOUTES CLUSTERS (forme joker `*` + `/vmid`) ;
 * 3. surcharge admin LEGACY `vmid` (= toutes clusters — acceptée, migrée vers
 *    la forme joker à la prochaine écriture admin) ;
 * 4. tag PVE via `clusterTagWeights[endpoint]` (le plus élevé si plusieurs) ;
 * 5. tag PVE via `tagWeights` globaux (le plus élevé si plusieurs) ;
 * 6. pool PVE via `poolWeights[pool]` ;
 * 7. défaut ×1.
 */
export function whatIfCriticality(
  vmid: number,
  tags: string[] | undefined,
  cfg: WhatIfCriticalityConfig,
  ctx?: { endpointId?: string; pool?: string | null },
): { factor: number; source: 'override' | 'tag' | 'pool' | 'default'; tag?: string } {
  const id = String(vmid);
  // 1–3. Surcharges admin : exacte → wildcard → legacy (VMID nu).
  if (ctx?.endpointId != null) {
    const exact = cfg.vms[`${ctx.endpointId}/${id}`];
    if (typeof exact === 'number' && Number.isFinite(exact) && exact > 0) return { factor: exact, source: 'override' };
  }
  const wildcard = cfg.vms[`*/${id}`];
  if (typeof wildcard === 'number' && Number.isFinite(wildcard) && wildcard > 0) return { factor: wildcard, source: 'override' };
  const legacy = cfg.vms[id];
  if (typeof legacy === 'number' && Number.isFinite(legacy) && legacy > 0) return { factor: legacy, source: 'override' };
  // 4–5. Tags PVE : surcharge par cluster d'abord, puis poids globaux.
  const tagScopes = [ctx?.endpointId != null ? cfg.clusterTagWeights?.[ctx.endpointId] : undefined, cfg.tagWeights];
  let best: { factor: number; tag: string } | null = null;
  for (const scope of tagScopes) {
    if (scope == null) continue;
    for (const tag of tags ?? []) {
      const w = scope[tag];
      if (typeof w === 'number' && Number.isFinite(w) && (best == null || w > best.factor)) {
        best = { factor: w, tag };
      }
    }
  }
  if (best != null) return { factor: best.factor, source: 'tag', tag: best.tag };
  // 6. Pool PVE (après les tags — cf. ordre de la config W8.1).
  if (ctx?.pool != null && ctx.pool !== '') {
    const w = cfg.poolWeights?.[ctx.pool];
    if (typeof w === 'number' && Number.isFinite(w) && w > 0) return { factor: w, source: 'pool' };
  }
  return { factor: 1, source: 'default' };
}

/**
 * W8.1 (plan 10) — migration des clés `vms` legacy : un VMID nu est réécrit
 * en forme joker (`*` + `/<vmid>`, toutes clusters, forme canonique). Les clés
 * `endpoint/vmid` et la forme joker sont laissées telles quelles. Pure —
 * appliquée par la route admin à CHAQUE écriture (l'ancien format reste
 * ACCEPTÉ en lecture).
 */
export function migrateWhatIfVmsKeys(vms: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(vms)) {
    out[/^\d+$/.test(k) ? `*/${k}` : k] = v;
  }
  return out;
}

/** Fusionne une config partiellement fournie avec les défauts intégrés. */
export function mergeWhatIfCriticality(
  partial: Partial<WhatIfCriticalityConfig> | null | undefined,
): WhatIfCriticalityConfig {
  return {
    tagWeights: { ...WHATIF_DEFAULT_CRITICALITY.tagWeights, ...(partial?.tagWeights ?? {}) },
    // W8.1 : surcharges par cluster (fusion superficielle par cluster — les
    // défauts n'en définissent aucune).
    ...(partial?.clusterTagWeights != null ? { clusterTagWeights: { ...partial.clusterTagWeights } } : {}),
    vms: { ...(partial?.vms ?? {}) },
    // W8.1 : poids par pool (les défauts n'en définissent aucun).
    ...(partial?.poolWeights != null ? { poolWeights: { ...partial.poolWeights } } : {}),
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
 *     datastore. W3 (plan 29) : élément LOCAL → VMs du nœud uniquement ;
 *     stockage partagé → nœuds le portant. Ordre de résolution (W5, plan 29) :
 *     réplication fraîche → `moved` ; sinon PAS de HA (`disabled`/`ignored`) →
 *     `down` ; sinon panne du stockage partagé LUI-MÊME → `down`
 *     (`ha-shared-down` — la HA ne compense pas) ; sinon groupe HA restreint au
 *     nœud en panne → `down` (`ha-no-failover`) ; sinon disques sur stockage
 *     partagé → `moved` (`ha-shared-moved`) ; sinon → `down`
 *     (`ha-no-storage` — la HA relance mais les disques sont perdus).
 *     W6 : config illisible (`mappingUnknown`) → `unknown` (`config-unreadable`).
 *   - `network_failure` : les VM dont une CARTE est sur le bridge (et le tag
 *     VLAN si précisé), du nœud de l'élément (W3). Autre carte HORS du
 *     périmètre de la panne (W7) → `degraded` ; sinon carte unique → `down`
 *     (la VM tourne mais est injoignable). W6 : `unknown` si mapping inconnu.
 */
export function simulateWhatIf(input: WhatIfInput): WhatIfResult {
  const { scenario, element, vms, storages, replicatedVmids, criticality } = input;
  const replicated = new Set(replicatedVmids);
  const outcomes: WhatIfOutcome[] = [];
  // WIF-D (plan 46) — verdict agrégé de la perte de protection (backup_failure).
  let protection: BackupFailureSummary | null = null;

  const critOf = (vm: WhatIfVm) =>
    whatIfCriticality(vm.vmid, vm.tags, criticality, { endpointId: input.endpointId, pool: vm.pool });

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

  if (scenario === 'node_failure') {
    // WIF-E1 (plan 45) — panne de NŒUD : TOUTES les VMs du nœud en panne.
    // Sémantique identique au chemin « élément local » de la branche storage,
    // SANS le filtre par stockage (la panne du nœud emporte SES disques) :
    // réplication fraîche → bascule ; groupe HA restreint → down ; HA + disques
    // partagés → bascule ; HA + disques locaux seuls → down (disques perdus) ;
    // sans HA → down. `ha-shared-down` inapplicable (l'élément panne n'est pas
    // un stockage partagé).
    const haByVmid = new Map<number, WhatIfHaRule>();
    for (const r of input.haRules ?? input.haSids.map((sid): WhatIfHaRule => ({ sid }))) {
      if (r.state === 'disabled' || r.state === 'ignored') continue;
      const m = /^(?:vm|ct):(\d+)$/.exec(r.sid);
      if (m) haByVmid.set(Number(m[1]), r);
    }
    for (const vm of vms) {
      if (vm.node !== element.id) continue;
      if (vm.mappingUnknown) {
        push(vm, 'unknown', 'config-unreadable', 'assumed');
        continue;
      }
      const ha = haByVmid.get(vm.vmid) ?? null;
      if (replicated.has(vm.vmid)) {
        // W4 (plan 63 lot 2) — réplication fraîche : avec règle HA active →
        // bascule ; SANS règle HA → la copie existe mais la bascule est MANUELLE
        // (promotion du réplica) — jamais supposer une bascule automatique.
        if (ha != null) {
          push(vm, 'moved', 'ha-replicated', 'calculated');
        } else {
          push(vm, 'manual-recovery', 'replicated-no-ha', 'calculated');
        }
        continue;
      }
      if (ha == null) {
        push(vm, 'down', 'no-ha-down', 'assumed');
      } else if (ha.groupNodes != null && ha.groupNodes.length > 0 && ha.groupNodes.every((n) => n === element.id)) {
        // W5.4 — groupe HA restreint au seul nœud en panne → pas de bascule.
        push(vm, 'down', 'ha-no-failover', 'known');
      } else if (vm.diskStorages.some((d) => storages.find((s) => s.storage === d)?.shared === true)) {
        // Disques sur stockage partagé : la HA relance la VM ailleurs, disques
        // accessibles → bascule.
        push(vm, 'moved', 'ha-shared-moved', 'known');
      } else {
        // HA mais disques sur le stockage LOCAL du nœud en panne : la HA
        // relancera la VM mais ses disques sont perdus.
        push(vm, 'down', 'ha-no-storage', 'known');
      }
    }
  } else if (scenario === 'storage_failure' || scenario === 'pbs_failure') {
    const st = storages.find((s) => s.storage === element.id);
    const shared = st?.shared === true;
    // W5.1 (plan 29) — règles HA PAR VMID : `disabled`/`ignored` = PAS de HA.
    // Sans `haRules` (compatibilité) → chaque sid de `haSids` = HA valide.
    const haByVmid = new Map<number, WhatIfHaRule>();
    for (const r of input.haRules ?? input.haSids.map((sid): WhatIfHaRule => ({ sid }))) {
      if (r.state === 'disabled' || r.state === 'ignored') continue;
      const m = /^(?:vm|ct):(\d+)$/.exec(r.sid);
      if (m) haByVmid.set(Number(m[1]), r);
    }
    for (const vm of vms) {
      // W3 (plan 29) — éléments PAR NŒUD : élément LOCAL → seules les VMs du
      // nœud ; stockage partagé → élément unique limité aux nœuds qui le
      // portent (PveStorage.nodes quand connus).
      if (element.node != null) {
        if (vm.node !== element.node) continue;
      } else if (shared && st?.nodes != null && st.nodes.length > 0 && !st.nodes.includes(vm.node)) {
        continue;
      }
      // W6 (plan 29) — config illisible : mapping inconnu → toute panne qui
      // POURRAIT la concerner (élément local : même nœud — testé juste au-dessus ;
      // élément partagé : tous les nœuds) → `unknown` au lieu de l'ignorer.
      if (vm.mappingUnknown) {
        push(vm, 'unknown', 'config-unreadable', 'assumed');
        continue;
      }
      if (!vm.diskStorages.includes(element.id)) continue;
      if (replicated.has(vm.vmid)) {
        // W4 (plan 63 lot 2) — réplication fraîche : avec règle HA active →
        // bascule ; SANS règle HA → promotion MANUELLE du réplica.
        if ((haByVmid.get(vm.vmid) ?? null) != null) {
          push(vm, 'moved', 'ha-replicated', 'calculated');
        } else {
          push(vm, 'manual-recovery', 'replicated-no-ha', 'calculated');
        }
        continue;
      }
      const ha = haByVmid.get(vm.vmid) ?? null;
      if (ha == null) {
        push(vm, 'down', 'no-ha-down', 'assumed');
      } else if (shared) {
        // W5.3 — la HA ne compense PAS la panne du stockage partagé LUI-MÊME :
        // les disques sont indisponibles pour tous les nœuds → éteinte. (La HA
        // protège d'une panne de NŒUD — cf. le cas « élément local » plus bas.)
        push(vm, 'down', 'ha-shared-down', 'known');
      } else if (
        element.node != null &&
        ha.groupNodes != null &&
        ha.groupNodes.length > 0 &&
        ha.groupNodes.every((n) => n === element.node)
      ) {
        // W5.4 — groupe HA restreint au seul nœud en panne → pas de bascule.
        // (groupNodes null/vide = « all »/inconnu → bascule supposée possible.)
        push(vm, 'down', 'ha-no-failover', 'known');
      } else if (vm.diskStorages.some((d) => storages.find((s) => s.storage === d)?.shared === true)) {
        // W5.3 (cas VALIDE de `ha-shared-moved`) — panne d'élément LOCAL au
        // nœud + disques sur stockage partagé : la HA relance la VM sur un
        // autre nœud, disques accessibles → bascule.
        push(vm, 'moved', 'ha-shared-moved', 'known');
      } else {
        // W5.2 — HA mais disques sur le stockage LOCAL en panne (sans
        // réplication) : la HA relancera la VM mais ses disques sont perdus.
        push(vm, 'down', 'ha-no-storage', 'known');
      }
    }
  } else if (scenario === 'physical_network') {
    // WIF-E3 (plan 45) — panne réseau PHYSIQUE : résolution via `impactAnalysis`
    // (modèle TOP-A→L partagé avec /topology — bonds LACP, switchs internes,
    // NICs, VLANs) puis mapping des VMs impactées/dégradées vers les outcomes
    // EXISTANTS (`net-down` / `net-degraded`). La criticité est jointe depuis la
    // collecte whatif (tags/pool) quand la VM y figure ; VM absente de la
    // collecte (join impossible) → synthèse minimale (criticité ×1).
    const physical = input.physical ?? null;
    const failure = element.failure ?? null;
    if (physical != null && failure != null) {
      const impact = impactAnalysis(physical, failure);
      const byVmid = new Map(vms.map((v) => [v.vmid, v]));
      const synth = (vmid: number, name: string, node: string): WhatIfVm => ({ vmid, name, node, diskStorages: [], nets: [] });
      for (const vm of impact.impactedVms) {
        push(byVmid.get(vm.vmid) ?? synth(vm.vmid, vm.name, vm.node), 'down', 'net-down', 'calculated');
      }
      for (const vm of impact.degradedVms) {
        push(byVmid.get(vm.vmid) ?? synth(vm.vmid, vm.name, vm.node), 'degraded', 'net-degraded', 'calculated');
      }
    }
  } else if (scenario === 'backup_failure') {
    // WIF-D (plan 46) — panne PBS = PERTE DE PROTECTION (RPO/RTO), pas la
    // disponibilité. Règle : une VM est affectée ssi D détient un backup d'elle
    // ET sa protection la plus fraîche N'est PAS ailleurs (dernier fichier PVE
    // plus vieux que l'âge sur D + tolérance 1 h — le volid PVE porte l'ID du
    // stockage PVE, pas le nom du datastore PBS, la comparaison d'ÂGES fait foi)
    // ET aucun autre datastore PBS pas AUSSI FRAÎS (protection équivalente
    // restante → perte réelle nulle). Après perte : RPO = min(âge réplication
    // fraîche, âge autre backup restant) — null (∞) si rien ; RTO = relocate
    // (HA + réplication) / restart (HA) / restore (source restante) / none.
    const backup = input.backup ?? null;
    const storeKey = element.server != null ? `${element.server}/${element.id}` : null;
    const target =
      backup != null && storeKey != null
        ? (backup.datastores.find((d) => `${d.server}/${d.store}` === storeKey) ?? null)
        : null;
    if (backup != null && target != null) {
      const ageByVmid = new Map(target.guests.map((g) => [g.vmid, g.lastBackupAtSec]));
      // Autre source PBS : âge MAX par vmid sur les AUTRES datastores (le plus
      // frais fait foi — même raisonnement que le RPO).
      const otherPbsByVmid = new Map<number, number>();
      for (const d of backup.datastores) {
        if (`${d.server}/${d.store}` === `${target.server}/${target.store}`) continue;
        for (const g of d.guests) {
          const cur = otherPbsByVmid.get(g.vmid);
          if (cur == null || g.lastBackupAtSec > cur) otherPbsByVmid.set(g.vmid, g.lastBackupAtSec);
        }
      }
      const replByVmid = new Map(backup.replications.map((r) => [r.vmid, r.lastEndAgeHours]));
      const haByVmid = new Map<number, WhatIfHaRule>();
      for (const r of input.haRules ?? input.haSids.map((sid): WhatIfHaRule => ({ sid }))) {
        if (r.state === 'disabled' || r.state === 'ignored') continue;
        const m = /^(?:vm|ct):(\d+)$/.exec(r.sid);
        if (m) haByVmid.set(Number(m[1]), r);
      }
      const byVmid = new Map(vms.map((v) => [v.vmid, v]));
      const nowSec = Date.now() / 1000;
      let noSourceCount = 0;
      let replicationCount = 0;
      let olderCount = 0;
      let maxRpoAfterHours: number | null = null;
      for (const s of backup.states) {
        if (s.isTemplate) continue; // templates exclus (pas de workload)
        const ageD = ageByVmid.get(s.vmid);
        if (ageD == null) continue; // D ne détient pas de backup de cette VM
        // La protection la plus fraîche est-elle ailleurs ? Dernier fichier PVE
        // nettement plus récent que l'âge sur D (tolérance 1 h — écart ctime/PBS)
        // OU autre datastore PBS AUSSI FRAÎS → pas de perte réelle → exclue.
        if (s.lastBackupAtSec != null && s.lastBackupAtSec > ageD + 3600) continue;
        const otherPbsAge = otherPbsByVmid.get(s.vmid) ?? null;
        if (otherPbsAge != null && otherPbsAge >= ageD) continue;
        // --- AFFECTÉE : RPO/RTO après perte ---
        const replAge = replByVmid.get(s.vmid) ?? null; // heures
        const otherPbsHours = otherPbsAge != null ? Math.max(0, (nowSec - otherPbsAge) / 3600) : null;
        const restants = [replAge, otherPbsHours].filter((x): x is number => x != null);
        const rpoAfterHours = restants.length > 0 ? Math.min(...restants) : null;
        const ha = haByVmid.get(s.vmid) ?? null;
        const rtoAfter: WhatIfRtoAfter =
          ha != null ? (replAge != null ? 'relocate' : 'restart') : rpoAfterHours != null ? 'restore' : 'none';
        const reason: WhatIfReasonCode =
          rpoAfterHours == null ? 'backup-lost-no-source' : otherPbsHours != null ? 'backup-lost-older' : 'backup-lost-replication';
        if (reason === 'backup-lost-no-source') noSourceCount += 1;
        else if (reason === 'backup-lost-replication') replicationCount += 1;
        else olderCount += 1;
        if (rpoAfterHours != null && (maxRpoAfterHours == null || rpoAfterHours > maxRpoAfterHours)) {
          maxRpoAfterHours = rpoAfterHours;
        }
        const vm = byVmid.get(s.vmid) ?? { vmid: s.vmid, name: s.name, node: s.node, diskStorages: [], nets: [] };
        const c = critOf(vm);
        outcomes.push({
          vmid: s.vmid,
          name: s.name,
          node: s.node,
          kind: 'protection-lost',
          reason,
          assertion: 'calculated',
          criticality: c.factor,
          criticalitySource: c.source,
          backup: { rpoAfterHours, rtoAfter },
        });
      }
      // Verdict agrégé (D3) — voyage dans le résultat (champ add-only).
      protection = {
        affectedCount: outcomes.length,
        noSourceCount,
        replicationCount,
        olderCount,
        maxRpoAfterHours,
      };
    }
  } else {
    // network_failure
    const tag = input.vlanTag ?? null;
    for (const vm of vms) {
      // W3 (plan 29) — les bridges sont des éléments PAR NŒUD : seules les VMs
      // du nœud de l'élément (bridge sans nœud = URL legacy : toutes).
      if (element.node != null && vm.node !== element.node) continue;
      // W6 (plan 29) — config illisible : la panne pourrait la concerner →
      // `unknown` (élément local : même nœud — testé juste au-dessus).
      if (vm.mappingUnknown) {
        push(vm, 'unknown', 'config-unreadable', 'assumed');
        continue;
      }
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
  return {
    element,
    outcomes,
    spofScore: Math.round(spofScore * 100) / 100,
    affectedCount: outcomes.length,
    // WIF-D (plan 46) — verdict de perte de protection (scénario backup_failure).
    ...(protection != null ? { protection } : {}),
  };
}

/** Un élément candidate au classement SPOF (énuméré par le collecteur). */
export interface WhatIfSpofCandidate {
  kind: 'storage' | 'pbs' | 'bridge' | 'node' | 'network' | 'backup';
  id: string;
  /** W3 (plan 29) — nœud d'un élément local (voir `WhatIfElement.node`). */
  node?: string;
  /**
   * WIF-E3 (plan 45) — éléments réseau physiques : défaillance résolue +
   * libellé d'affichage + groupe de sélecteur (`sw`/`iswitch`/`bond`/`nic`).
   */
  failure?: NetworkFailure;
  label?: string;
  group?: string;
  /** WIF-D (plan 46) — id du serveur PBS propriétaire (scénario `backup_failure`). */
  server?: string;
}

/**
 * W3.3 (plan 29) — identifiant d'élément dans l'API :
 * `storage:local-zfs@pve1`, `bridge:vmbr0@pve2` (éléments locaux par nœud) ou
 * `storage:shared-nfs` (élément global). Sert de valeur au sélecteur UI et au
 * paramètre `?element=` des routes.
 */
export function whatIfElementId(el: { kind: string; id: string; node?: string; server?: string }): string {
  // WIF-E3 (plan 45) — élément réseau physique : `id` EST DÉJÀ la clé d'encodage
  // partagée avec /topology (`sw:`, `br:`, `bond:`, `nic:`) — pas de préfixe,
  // pour que les deep-links whatif ↔ topologie soient identiques des deux côtés.
  if (el.kind === 'network') return el.id;
  // WIF-D (plan 46) — datastore PBS : `backup:<serveur>/<datastore>` (le serveur
  // disambiguë les homonymies de datastores entre serveurs PBS).
  if (el.kind === 'backup' && el.server != null) return `backup:${el.server}/${el.id}`;
  return el.node ? `${el.kind}:${el.id}@${el.node}` : `${el.kind}:${el.id}`;
}

/** Parse l'identifiant d'élément de l'API — null si forme inconnue (appelant → repli legacy). */
export function parseWhatIfElementId(
  raw: string,
): { kind: 'storage' | 'pbs' | 'bridge' | 'node' | 'backup'; id: string; node?: string } | null {
  // WIF-D (plan 46) — `backup:<serveur>/<datastore>` : l'id capturé contient
  // `serveur/datastore` (le séparateur `/` ne casse pas le capture `[^@]+`).
  const m = /^(storage|pbs|bridge|node|backup):([^@]+)(?:@(.+))?$/.exec(raw);
  if (m == null || m[2] === '' || m[3] === '') return null;
  return {
    kind: m[1] as 'storage' | 'pbs' | 'bridge' | 'node' | 'backup',
    id: m[2],
    ...(m[3] != null ? { node: m[3] } : {}),
  };
}

/**
 * Classement SPOF : simule chaque élément candidate et trie par score décroissant.
 * Les éléments sans VM affectée (score 0) sont conservés (visibilité « aucun
 * impact ») mais en fin de liste.
 */
export function rankWhatIfSpof(input: Omit<WhatIfInput, 'element'>, candidates: WhatIfSpofCandidate[]): WhatIfResult[] {
  return candidates
    .map((c) =>
      simulateWhatIf({
        ...input,
        element: {
          kind: c.kind,
          id: c.id,
          ...(c.node != null ? { node: c.node } : {}),
          // WIF-E3 (plan 45) — la défaillance physique voyage avec le candidate.
          ...(c.failure != null ? { failure: c.failure } : {}),
          // WIF-D (plan 46) — le serveur PBS voyage avec le candidate (sans lui,
          // le moteur ne résout pas `serveur/datastore`).
          ...(c.server != null ? { server: c.server } : {}),
        },
      }),
    )
    .sort((a, b) => b.spofScore - a.spofScore || whatIfElementId(a.element).localeCompare(whatIfElementId(b.element)));
}
// --- « Pourquoi ce résultat » (W9.4, plan 10) ----------------------------------

/**
 * Règles vérifiées par le moteur, DANS L'ORDRE, pour chaque raison — la page
 * les affiche en chaîne (« pourquoi ce résultat »). Clés i18n `whatif.why.*`
 * (la conclusion reste la colonne outcome/raison). Pur et déterministe ;
 * raison inconnue → [] (défensif).
 *
 * Les étapes reflètent la chaîne de décision de `simulateWhatIf` : disques/cartes
 * sur l'élément → réplication fraîche → règle HA (état + groupe) → nature du
 * stockage (local vs partagé lui-même) → autres cartes réseau.
 */
const WHY_STEPS: Record<WhatIfReasonCode, string[]> = {
  'ha-replicated': ['whatif.why.disks-on-element', 'whatif.why.replication-fresh'],
  // W4 (plan 63 lot 2) — réplication fraîche SANS règle HA : promotion manuelle.
  'replicated-no-ha': ['whatif.why.disks-on-element', 'whatif.why.replication-fresh', 'whatif.why.ha-disabled'],
  'ha-shared-moved': [
    'whatif.why.disks-on-element',
    'whatif.why.replication-fresh',
    'whatif.why.ha-rule',
    'whatif.why.shared-disk-available',
  ],
  'ha-restart': ['whatif.why.disks-on-element', 'whatif.why.replication-fresh', 'whatif.why.ha-rule'],
  'no-ha-down': ['whatif.why.disks-on-element', 'whatif.why.replication-fresh', 'whatif.why.ha-disabled'],
  'ha-no-storage': [
    'whatif.why.disks-on-element',
    'whatif.why.replication-fresh',
    'whatif.why.ha-rule',
    'whatif.why.local-storage-lost',
  ],
  'ha-shared-down': [
    'whatif.why.disks-on-element',
    'whatif.why.replication-fresh',
    'whatif.why.ha-rule',
    'whatif.why.shared-storage-itself',
  ],
  'ha-no-failover': [
    'whatif.why.disks-on-element',
    'whatif.why.replication-fresh',
    'whatif.why.ha-rule',
    'whatif.why.ha-group-restricted',
  ],
  'config-unreadable': ['whatif.why.config-unreadable'],
  'net-degraded': ['whatif.why.nics-on-element', 'whatif.why.other-nic-survives'],
  'net-down': ['whatif.why.nics-on-element', 'whatif.why.no-other-nic'],
  // WIF-D (plan 46) — perte de protection (datastore PBS).
  'backup-lost-no-source': ['whatif.why.backup-on-element', 'whatif.why.no-other-source', 'whatif.why.rto-none'],
  'backup-lost-replication': ['whatif.why.backup-on-element', 'whatif.why.replication-fallback'],
  'backup-lost-older': ['whatif.why.backup-on-element', 'whatif.why.older-backup-remains'],
};

/** Étapes « pourquoi ce résultat » (clés i18n `whatif.why.*`, ordre du moteur). */
export function whatIfWhySteps(reason: WhatIfReasonCode): readonly string[] {
  return WHY_STEPS[reason] ?? [];
}
