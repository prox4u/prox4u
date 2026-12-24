/**
 * Fraîcheur des sources de métriques InfluxDB (INF-B/B4, plan 33 vague 3 —
 * spec plan 07 §B4) : « la donnée est-elle encore produite, par nœud et par
 * source ? » — complément de la santé globale (file/abandons) qui ne dit pas
 * QUEL nœud/source s'est tu.
 *
 * Modèle PUR (aucun accès InfluxDB) : la route exécute les requêtes
 * `SELECT node, max(time)` (fenêtre 24 h, fan-out shards, cache 1 min) puis
 * délègue ici la mise en tableau cluster × nœud × source + l'état. Testable
 * sans instance. Add-only (aucun type existant modifié).
 */

/** État de fraîcheur d'une (nœud × source). */
export type FreshnessState =
  /** donné récemment (âge ≤ seuil = 3 × l'intervalle attendu). */
  | 'ok'
  /** donné mais périmé (âge > seuil) — la source tourne encore mais lentement. */
  | 'late'
  /** attendu (nœud du snapshot) mais AUCUNE donnée dans la fenêtre — muet (surprenant). */
  | 'silent'
  /** nœud attendu sans AUCUNE donnée sur AUCUNE source — jamais vu (le plus grave). */
  | 'never'
  /**
   * Silence ATTENDU / structurel (INF-B/B4 affinement) — ni panne ni anomalie :
   * la source n'a rien à produire pour CE nœud. Ex. `vm_metrics` sur un nœud sans
   * VM ; `sensors` sur une VM sans capteur de température (Télégraf tourne
   * ailleurs). Affichée neutre (gris), jamais en alerte.
   */
  | 'na';

/** Qui écrit la table (détermine l'attribution du cluster). */
export type FreshnessWriter = 'poller' | 'telegraf';

/** Une source supervisée = une table InfluxDB + son intervalle attendu. */
export interface FreshnessSource {
  /** identifiant stable (= nom de table). */
  id: string;
  /** table InfluxDB (base raw). */
  table: string;
  /** poller = écrit par Prox4u (tag `cluster` présent) · telegraf = écrit par l'agent des nœuds. */
  writer: FreshnessWriter;
  /** intervalle d'écriture ATTENDU (secondes) — le seuil = `thresholdFactor` × cette valeur. */
  expectedSec: number;
  /** clé i18n du libellé lisible. */
  labelKey: string;
}

/**
 * Sources supervisées (vérifiées au labo PVE 9.1 / InfluxDB 3 Core, 2026-12-24).
 * `expectedSec` : tick poller = 5 s (poller écrit toutes les ticks), agent
 * Telegraf = 10 s. Le seuil « en retard » = 3 × attendu (spec 07 §B4) — marge
 * suffisante pour le jitter sans masquer une vraie panne. Les tables réellement
 * absentes d'un déploiement (ex. `zfs` sans ZFS) simply muettes (état `silent`),
 * jamais une erreur.
 *
 * **Dimension NŒUD uniquement** : chaque source porte un tag `node` (vérifié au
 * labo). Les tables poller de NIVEAU CLUSTER sans tag `node`
 * (`storage_metrics`, `datastore_metrics` — occupation par datastore) sont
 * EXCLUES : sans dimension nœud, elles seraient perpétuellement « muettes »
 * (faux négatif) ; leur fraîcheur se lit sur la page Stockage.
 */
export const INFLUX_FRESHNESS_SOURCES: FreshnessSource[] = [
  { id: 'node_metrics', table: 'node_metrics', writer: 'poller', expectedSec: 5, labelKey: 'influxdb.freshness.src.nodeMetrics' },
  { id: 'vm_metrics', table: 'vm_metrics', writer: 'poller', expectedSec: 5, labelKey: 'influxdb.freshness.src.vmMetrics' },
  { id: 'node_net', table: 'node_net', writer: 'poller', expectedSec: 5, labelKey: 'influxdb.freshness.src.nodeNet' },
  { id: 'pve_api_latency', table: 'pve_api_latency', writer: 'poller', expectedSec: 5, labelKey: 'influxdb.freshness.src.pveApiLatency' },
  { id: 'sensors', table: 'sensors', writer: 'telegraf', expectedSec: 10, labelKey: 'influxdb.freshness.src.sensors' },
  { id: 'smart_device', table: 'smart_device', writer: 'telegraf', expectedSec: 10, labelKey: 'influxdb.freshness.src.smartDevice' },
  { id: 'zfs', table: 'zfs', writer: 'telegraf', expectedSec: 10, labelKey: 'influxdb.freshness.src.zfs' },
  { id: 'systemd_units', table: 'systemd_units', writer: 'telegraf', expectedSec: 10, labelKey: 'influxdb.freshness.src.systemdUnits' },
  { id: 'system', table: 'system', writer: 'telegraf', expectedSec: 10, labelKey: 'influxdb.freshness.src.system' },
  { id: 'diskio', table: 'diskio', writer: 'telegraf', expectedSec: 10, labelKey: 'influxdb.freshness.src.diskio' },
];

/** Facteur seuil par défaut (3 × l'intervalle attendu — spec 07 §B4). */
export const FRESHNESS_THRESHOLD_FACTOR = 3;

/** Une donnée fraîche par source : dernier point (unix s) + cluster (poller). */
export interface FreshnessDatum {
  node: string;
  lastTs: number;
  /** cluster (endpoint) — présent pour les tables poller (tag `cluster`). */
  cluster?: string;
}

/** Ligne du tableau cluster × nœud × source. */
export interface FreshnessRow {
  cluster: string;
  node: string;
  /** identifiant de source (= table). */
  source: string;
  /** dernière donnée (unix s) — null = aucune dans la fenêtre. */
  lastTs: number | null;
  /** âge (s) — null si pas de donnée. */
  ageSec: number | null;
  state: FreshnessState;
  expectedSec: number;
  /** seuil « en retard » (s) = thresholdFactor × expectedSec. */
  thresholdSec: number;
}

/** Entrée : un nœud attendu (snapshot WS) + son cluster. */
export interface ExpectedNode {
  cluster: string;
  node: string;
}

/** Modèle de fraîcheur construit (lignes + compteurs d'état). */
export interface FreshnessModel {
  rows: FreshnessRow[];
  counts: Record<FreshnessState, number>;
}

/** Résultat de GET /api/influxdb/freshness (add-only côté web). */
export interface InfluxFreshnessResponse {
  enabled: boolean;
  fetchedAt: number;
  /** fenêtre de requête (s) — 24 h (limite de fichiers InfluxDB 3 Core). */
  windowSec: number;
  /** sources supervisées (libellés/i18n côté client). */
  sources: Array<{ id: string; labelKey: string; writer: FreshnessWriter; expectedSec: number; thresholdSec: number }>;
  rows: FreshnessRow[];
  /** compteurs d'état (tous nœuds × sources confondus) — KPIs/cartes. */
  counts: Record<FreshnessState, number>;
}

/**
 * Construit le tableau cluster × nœud × source + l'état de chaque ligne.
 *
 * Règles (spec 07 §B4) :
 * - **nœuds attendus** = union des nœuds du snapshot WS et des nœuds vus dans
 *   les données (un nœud hors snapshot mais qui écrit reste affiché — donnée
 *   honnête ; cluster inconnu → '') ;
 * - état par (nœud × source) : donnée → `ok` (âge ≤ seuil) ou `late` (âge >
 *   seuil) ; pas de donnée → `silent` ; et si le nœud n'a AUCUNE donnée sur
 *   AUCUNE source → `never` (jamais vu) sur toutes ses lignes ;
 * - cluster : tag `cluster` des tables poller, sinon map issue du snapshot
 *   (nœud → cluster), sinon '' (orphelin telegraf sans rattachement) ;
 * - seuil = `thresholdFactor` (défaut 3) × intervalle attendu de la source.
 *
 * **Silences attendus → `na`** (affinement INF-B/B4, add-only) : après coup,
 * deux cas de silence structurel passent de `silent` à `na` (jamais depuis
 * `never` — un nœud mort reste `never`, alerte légitime) :
 * - **B1** : `vm_metrics` sur un nœud sans **VM en marche**
 *   (`runningVmCountByNode[node] === 0`) — une VM arrêtée ne produit aucune
 *   métrique runtime, rien à mesurer, ce n'est pas une panne ;
 * - **B2** *(heuristique)* : `sensors` muet alors que le nœud écrit **≥ 1 autre
 *   source Telegraf** — Télégraf tourne donc, l'absence de capteurs est bénigne
 *   (VM / matériel sans sonde). Labelisée heuristique (pas de certitude sur la
 *   config Télégraf).
 *
 * Déterministe : lignes triées par cluster, nœud, source.
 */
export function buildFreshnessModel(input: {
  now: number;
  windowSec: number;
  sources?: FreshnessSource[];
  /** données par identifiant de source. */
  data: Record<string, FreshnessDatum[]>;
  expected?: ExpectedNode[];
  thresholdFactor?: number;
  /**
   * B1 — nb de VM **en marche** par nœud (snapshot, `status === 'running'`).
   * `vm_metrics` muet + 0 VM running → `na` : une VM arrêtée ne produit aucune
   * métrique runtime, son absence n'est donc pas une panne.
   */
  runningVmCountByNode?: Record<string, number>;
}): FreshnessModel {
  const sources = input.sources ?? INFLUX_FRESHNESS_SOURCES;
  const factor = input.thresholdFactor ?? FRESHNESS_THRESHOLD_FACTOR;
  const now = input.now;

  // map node → cluster (snapshot) + ensemble des nœuds attendus.
  const clusterByNode = new Map<string, string>();
  const expectedNodes = new Set<string>();
  for (const e of input.expected ?? []) {
    clusterByNode.set(e.node, e.cluster);
    expectedNodes.add(e.node);
  }
  // données indexées : source → node → datum.
  const dataBySource = new Map<string, Map<string, FreshnessDatum>>();
  for (const s of sources) {
    const m = new Map<string, FreshnessDatum>();
    for (const d of input.data[s.id] ?? []) m.set(d.node, d);
    dataBySource.set(s.id, m);
    // un nœud qui écrit est attendu, même hors snapshot (donnée honnête).
    for (const node of m.keys()) expectedNodes.add(node);
  }

  // Un nœud est « jamais vu » s'il n'a AUCUNE donnée sur AUCUNE source.
  const nodesWithData = new Set<string>();
  for (const m of dataBySource.values()) for (const node of m.keys()) nodesWithData.add(node);

  const rows: FreshnessRow[] = [];
  for (const node of [...expectedNodes].sort()) {
    const nodeNeverSeen = !nodesWithData.has(node);
    for (const s of sources) {
      const thresholdSec = factor * s.expectedSec;
      const d = dataBySource.get(s.id)?.get(node);
      // cluster : tag `cluster` de la donnée (poller) PRIMAIRE, sinon map
      // snapshot (telegraf / orphelin), sinon '' (orphelin sans rattachement).
      const cluster = d?.cluster ?? clusterByNode.get(node) ?? '';
      let state: FreshnessState;
      let lastTs: number | null = null;
      let ageSec: number | null = null;
      if (d) {
        lastTs = d.lastTs;
        ageSec = Math.max(0, Math.round(now - d.lastTs));
        state = ageSec <= thresholdSec ? 'ok' : 'late';
      } else {
        state = nodeNeverSeen ? 'never' : 'silent';
      }
      rows.push({ cluster, node, source: s.id, lastTs, ageSec, state, expectedSec: s.expectedSec, thresholdSec });
    }
  }

  // --- Affinement : silences structurels `silent` → `na` (jamais depuis `never`). ---
  // B1 : vm_metrics muet sur un nœud sans VM en marche (VM arrêtées = pas de
  // métrique runtime, absence attendue).
  const runningVmCount = input.runningVmCountByNode;
  if (runningVmCount) {
    for (const r of rows) {
      if (r.source === 'vm_metrics' && r.state === 'silent' && runningVmCount[r.node] === 0) r.state = 'na';
    }
  }
  // B2 (heuristique) : sensors muet mais le nœud écrit ≥ 1 autre source Telegraf.
  const telegrafIds = new Set(sources.filter((s) => s.writer === 'telegraf').map((s) => s.id));
  const byNode = new Map<string, FreshnessRow[]>();
  for (const r of rows) {
    const list = byNode.get(r.node);
    if (list) list.push(r);
    else byNode.set(r.node, [r]);
  }
  for (const list of byNode.values()) {
    const sensors = list.find((r) => r.source === 'sensors');
    if (!sensors || sensors.state !== 'silent') continue;
    const otherTelegrafHasData = list.some((r) => r.source !== 'sensors' && telegrafIds.has(r.source) && (r.state === 'ok' || r.state === 'late'));
    if (otherTelegrafHasData) sensors.state = 'na';
  }

  const counts: Record<FreshnessState, number> = { ok: 0, late: 0, silent: 0, never: 0, na: 0 };
  for (const r of rows) counts[r.state]++;
  rows.sort((a, b) => a.cluster.localeCompare(b.cluster) || a.node.localeCompare(b.node) || a.source.localeCompare(b.source));
  return { rows, counts };
}