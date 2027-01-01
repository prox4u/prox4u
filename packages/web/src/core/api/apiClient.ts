import type {
  BackupsResponse,
  DatastoreHistoryResponse,
  DriftCategory,
  DriftDiff,
  DriftEvent,
  MaintenanceWindow,
  TimelineResponse,
  MetricsTimeframe,
  NodeDiskioResponse,
  NodeHardwareResponse,
  NodeHostHistoryResponse,
  NodeNetResponse,
  NodeSensorsResponse,
  NodeSystemResponse,
  NodeTempsResponse,
  PbsResponse,
  ProxmoxInventoryResponse,
  SensorHistoryResponse,
  SmartHistoryResponse,
  SmartTempsResponse,
  VmCost,
  VmDiskioResponse,
  VmFsResponse,
  VmNetResponse,
  ZfsArcResponse,
} from '@prox4u/shared';
import type { InfluxExplorePreviewResponse, InfluxExploreResponse, InfluxFreshnessResponse, InfluxHistoryRange, InfluxHistoryResponse, InfluxLossesResponse, InfluxResourcesResponse, InvHistorySnapshot } from '@prox4u/shared';
import type { TopologyChange } from '@prox4u/shared';
import type { CephPayload, CephPayloadV2, CephHistoryResponse, CephHistoryResponseV2 } from '@prox4u/shared';
import type {
  WhatIfScenario,
  WhatIfElement,
  WhatIfOutcome,
  WhatIfResult,
  WhatIfSpofCandidate,
  WhatIfCriticalityConfig,
  WhatIfHypothesis,
  WhatIfHypothesisPatch,
  WhatIfHistoryPoint,
  WhatIfSynthesisRow,
  NodeAbsorptionResult,
  BackupFailureSummary,
  ResilienceResponse,
} from '@prox4u/shared';
import type {
  ApiLatencyResponse,
  NodeCvesResponse,
  NodeTrendsResponse,
  CapacityResponse,
  InfluxDbResponse,
  InfluxSizingResponse,
  InfluxTaskRow,
  InfluxRepairStatus,
  InfluxRestartReport,
  InfluxRepairReport,
  MetricsResponse,
  NetworkTopologyResponse,
  OvercommitRiskResponse,
  StorageInventoryResponse,
  TrendsResponse,
  VmDetailResponse,
  VmMetricsResponse,
} from './types';

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(path, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`${path} → HTTP ${res.status}`);
  return (await res.json()) as T;
}

function withEndpoint(path: string, endpoint?: string): string {
  if (!endpoint) return path;
  const sep = path.includes('?') ? '&' : '?';
  return `${path}${sep}endpoint=${encodeURIComponent(endpoint)}`;
}

export function fetchCapacity(endpoint?: string): Promise<CapacityResponse> {
  return getJson<CapacityResponse>(withEndpoint('/api/capacity', endpoint));
}

/** Capacity planning au NIVEAU NŒUD (disk = rootfs du nœud) — /api/node-capacity. */
export function fetchNodeCapacity(endpoint: string, node: string): Promise<CapacityResponse> {
  const path = `/api/node-capacity?node=${encodeURIComponent(node)}`;
  return getJson<CapacityResponse>(withEndpoint(path, endpoint));
}

export function fetchTrends(endpoint?: string): Promise<TrendsResponse> {
  return getJson<TrendsResponse>(withEndpoint('/api/trends', endpoint));
}

export function fetchMetrics(timeframe: MetricsTimeframe, endpoint?: string, node?: string, compare = false): Promise<MetricsResponse> {
  const path = `/api/metrics?timeframe=${timeframe}${node ? `&node=${encodeURIComponent(node)}` : ''}${compare ? '&compare=prev' : ''}`;
  return getJson<MetricsResponse>(withEndpoint(path, endpoint));
}

export function fetchOvercommitRisk(endpoint?: string): Promise<OvercommitRiskResponse> {
  return getJson<OvercommitRiskResponse>(withEndpoint('/api/overcommit-risk', endpoint));
}

/** OVW-D (plan 49 D6) — réponse du mode groupé `?endpoints=` (un appel pour tout le parc). */
export interface OvercommitRiskMultiResponse {
  results: { endpointId: string; risk: OvercommitRiskResponse | null }[];
}

/**
 * OVW-D (plan 49 D6, spec 02 §D.3) — risque de surallocation de TOUT le parc en
 * UN appel (`?endpoints=a,b,c`) : le nb d'appels/5 min est constant quel que soit
 * le nombre de clusters. REPLI : en cas d'échec (ex. service pas encore relancé
 * avec la route groupée), appels par endpoint (allSettled — échecs silencieux).
 */
export async function fetchOvercommitRisks(ids: string[]): Promise<Record<string, OvercommitRiskResponse>> {
  try {
    const res = await getJson<OvercommitRiskMultiResponse>(
      `/api/overcommit-risk?endpoints=${encodeURIComponent(ids.join(','))}`,
    );
    // Garde AVANT redémarrage du service : l'ancien dist ignore `endpoints=` et
    // renvoie la shape LEGACY (objet risque, pas `results`) → on traite comme un
    // échec et on replie sur les appels par endpoint (jamais de risque vide).
    if (!Array.isArray(res?.results)) throw new Error('mode groupé indisponible (shape legacy)');
    const out: Record<string, OvercommitRiskResponse> = {};
    for (const r of res.results) {
      if (r.risk) out[r.endpointId] = r.risk;
    }
    return out;
  } catch {
    const settled = await Promise.allSettled(ids.map((id) => fetchOvercommitRisk(id)));
    const out: Record<string, OvercommitRiskResponse> = {};
    settled.forEach((s, i) => {
      if (s.status === 'fulfilled') out[ids[i]!] = s.value;
    });
    return out;
  }
}

/** Topologie réseau de tous les endpoints (cache serveur 5 min). */
export function fetchNetworkTopology(): Promise<NetworkTopologyResponse> {
  return getJson<NetworkTopologyResponse>('/api/network-topology');
}

/** 61 TOP-F5 (plan 61) — diff de topologie (dernier point vs veille, keep 30 j). */
export interface TopologyDiffResponse {
  endpointId: string;
  before: number;
  after: number;
  changes: TopologyChange[];
  fetchedAt: number;
}

export function fetchTopologyDiff(endpoint: string): Promise<TopologyDiffResponse> {
  return getJson<TopologyDiffResponse>(`/api/topology-history/diff?endpoint=${encodeURIComponent(endpoint)}`);
}

/** Inventaire stockage de tous les endpoints (cache serveur 5 min). */
export function fetchStorageInventory(): Promise<StorageInventoryResponse> {
  return getJson<StorageInventoryResponse>('/api/storage-inventory');
}

/** Historique d'occupation + capacity planning par datastore d'un endpoint. */
export function fetchStorageDatastoreHistory(endpoint: string, range: 'year' | 'month' = 'year'): Promise<DatastoreHistoryResponse> {
  return getJson<DatastoreHistoryResponse>(`/api/storage-datastore-history?endpoint=${encodeURIComponent(endpoint)}&range=${range}`);
}

/**
 * Historique des valeurs d'un capteur (température, °C) — fenêtre « historique »
 * de la page Capteurs. Les trous de la série = nœud sans mesure (éteint).
 */
export function fetchSensorHistory(node: string, chip: string, feature: string, range: 'year' | 'month' = 'month'): Promise<SensorHistoryResponse> {
  return getJson<SensorHistoryResponse>(
    `/api/node-sensors-history?node=${encodeURIComponent(node)}&chip=${encodeURIComponent(chip)}&feature=${encodeURIComponent(feature)}&range=${range}`,
  );
}

/**
 * Historique de température d'un DISQUE SMART (table smart_device). Pas de
 * seuil firmware (les disques n'ont pas de `temp_crit`) — le front trace la
 * référence fixe de la table. 0 °C (pas de capteur) = exclu de la série.
 */
export function fetchSmartHistory(node: string, device: string, range: 'year' | 'month' = 'month'): Promise<SmartHistoryResponse> {
  return getJson<SmartHistoryResponse>(
    `/api/smart-device-history?node=${encodeURIComponent(node)}&device=${encodeURIComponent(device)}&range=${range}`,
  );
}

/** Détail d'une VM (live + config + snapshots) — plugin vm-view. */
export function fetchVmDetail(endpoint: string, vmid: number): Promise<VmDetailResponse> {
  return getJson<VmDetailResponse>(`/api/vm-config?endpoint=${encodeURIComponent(endpoint)}&vmid=${vmid}`);
}

/** Métriques historiques d'une VM (InfluxDB vm_metrics) — onglet Monitor. */
export function fetchVmMetrics(endpoint: string, vmid: number, timeframe: MetricsTimeframe, compare = false): Promise<VmMetricsResponse> {
  return getJson<VmMetricsResponse>(
    `/api/vm-metrics?endpoint=${encodeURIComponent(endpoint)}&vmid=${vmid}&timeframe=${timeframe}${compare ? '&compare=prev' : ''}`,
  );
}

/** Occupation disque PAR FILESYSTEM d'une VM (InfluxDB vm_fs) — onglet Monitor, un graphe par partition. */
export function fetchVmFs(endpoint: string, vmid: number, timeframe: MetricsTimeframe): Promise<VmFsResponse> {
  return getJson<VmFsResponse>(
    `/api/vm-fs?endpoint=${encodeURIComponent(endpoint)}&vmid=${vmid}&timeframe=${timeframe}`,
  );
}

/** Inventaire Proxmox consolidé de tous les endpoints (cache serveur 5 min) — plugin proxmox-inventory. `refresh` = force un recompute serveur (bouton « Rafraîchir », throttle serveur 30 s — INV-B F2). */
export function fetchProxmoxInventory(refresh = false): Promise<ProxmoxInventoryResponse> {
  return getJson<ProxmoxInventoryResponse>(refresh ? '/api/proxmox-inventory?refresh=1' : '/api/proxmox-inventory');
}

/** Backups PVE natifs (jobs vzdump + état par guest + résumé) — tous les endpoints, cache poller 15 min — plugin backups. `refresh` = force une re-collecte serveur (bouton « Rafraîchir »). */
export function fetchBackups(refresh = false): Promise<BackupsResponse> {
  return getJson<BackupsResponse>(refresh ? '/api/backups?refresh=1' : '/api/backups');
}

/** Supervision PBS (datastores/capacity/âge par guest/jobs/forecast) — serveurs PBS configurés, cache poller 15 min — piste B2 GitHub #70. `refresh` = force une re-collecte serveur. */
export function fetchPbs(refresh = false): Promise<PbsResponse> {
  return getJson<PbsResponse>(refresh ? '/api/pbs?refresh=1' : '/api/pbs');
}

/** Coûts fenêtrés d'un endpoint (lot 3 GitHub #51 — E1+E2+E3) — plugin costs. */
export interface CostsResponse {
  endpointId: string;
  range: string;
  windowMs: number;
  /** G6 #59 — shape shared `VmCost` (incl. avgCpuPct/avgMemPct pour la dispersion). */
  vms: VmCost[];
  nodes: Array<{ endpointId: string; node: string; avgWatts: number; kwh: number; co2Kg: number; eur: number; allocatedWatts: number }>;
  totals: { eur: number; monthEur: number | null; kwh: number; co2Kg: number; lowDataCount: number };
  topSpenders: Array<{ vmid: string; name: string; node: string; totalEur: number }>;
  fetchedAt: number;
}

export function fetchCosts(endpoint: string, range: string): Promise<CostsResponse> {
  return getJson<CostsResponse>(`/api/costs?endpoint=${encodeURIComponent(endpoint)}&range=${encodeURIComponent(range)}`);
}

/** Shape éditable de chargeback.json (onglet admin). */
export interface ChargebackAdminResponse {
  file: { default?: Record<string, number>; endpoints?: Record<string, Record<string, number>>; nodes?: Record<string, Record<string, number>> };
  defaults: Record<string, number>;
  rateKeys: string[];
}

export function fetchChargebackAdmin(): Promise<ChargebackAdminResponse> {
  return getJson<ChargebackAdminResponse>('/api/admin/chargeback');
}

export async function putChargebackAdmin(body: Record<string, unknown>): Promise<{ ok: boolean }> {
  const res = await fetch('/api/admin/chargeback', {
    method: 'PUT',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string; error?: string };
  if (!res.ok) throw new Error(data.message ?? data.error ?? `HTTP ${res.status}`);
  return { ok: data.ok ?? true };
}

// --- What-if / SPOF (E5, GitHub #52) ------------------------------------------

/** Simulation d'une panne (un élément) — outcomes typés par VM + score SPOF. */
export interface WhatIfSimResponse {
  endpointId: string;
  scenario: WhatIfScenario;
  element: WhatIfElement;
  outcomes: WhatIfOutcome[];
  spofScore: number;
  affectedCount: number;
  thresholds: { cpuPct: number | null; ramPct: number | null };
  /** WIF-E1 (plan 45) — verdict PRA de la panne de nœud (scénario node_failure uniquement). */
  absorption?: NodeAbsorptionResult | null;
  /** WIF-D (plan 46) — verdict de perte de protection (scénario backup_failure uniquement). */
  protection?: BackupFailureSummary | null;
  /** W8.4 (plan 10) — instant de la COLLECTE de topologie (stable en cache 5 min). */
  collectedAt?: number;
  fetchedAt: number;
}

/** Classement SPOF par élément (datastores / bridges). */
export interface WhatIfSpofResponse {
  endpointId: string;
  scenario: WhatIfScenario;
  results: WhatIfResult[];
  /** W8.3 (plan 10) — `?endpoint=all` : seuils par endpoint ≠ un seul seuil → null. */
  thresholds: { cpuPct: number | null; ramPct: number | null } | null;
  /** W8.4 (plan 10) — instant de la COLLECTE (max des clusters en vue all). */
  collectedAt?: number | null;
  fetchedAt: number;
}

/** Éléments candidates (sélecteur UI) + compteurs d'aide. */
export interface WhatIfElementsResponse {
  endpointId: string;
  scenario: WhatIfScenario;
  elements: WhatIfSpofCandidate[];
  vmCount: number;
  haCount: number;
  /** W6 (plan 29) — VMs dont la config PVE était illisible à la collecte. */
  mappingUnknownCount?: number;
  thresholds: { cpuPct: number | null; ramPct: number | null };
  /** W8.4 (plan 10) — instant de la COLLECTE de topologie (stable en cache 5 min). */
  collectedAt?: number;
  fetchedAt: number;
}

/** Shape éditable de whatif-criticality.json (onglet admin). */
export interface WhatIfCriticalityAdminResponse {
  file: {
    tagWeights?: Record<string, number>;
    /** W8.1 (plan 10) — surcharge de poids de tag PAR cluster. */
    clusterTagWeights?: Record<string, Record<string, number>>;
    /** W8.1 (plan 10) — poids par pool PVE. */
    poolWeights?: Record<string, number>;
    vms?: Record<string, number>;
    outcomeWeights?: Record<string, number>;
  };
  defaults: WhatIfCriticalityConfig;
}

export function fetchWhatIf(endpoint: string, scenario: WhatIfScenario, element: string, vlan?: number | null, refresh = false): Promise<WhatIfSimResponse> {
  const vlanQ = vlan != null ? `&vlan=${encodeURIComponent(String(vlan))}` : '';
  const refreshQ = refresh ? '&refresh=1' : '';
  return getJson<WhatIfSimResponse>(
    `/api/whatif?endpoint=${encodeURIComponent(endpoint)}&scenario=${encodeURIComponent(scenario)}&element=${encodeURIComponent(element)}${vlanQ}${refreshQ}`,
  );
}

export function fetchWhatIfSpof(
  endpoint: string,
  scenario: WhatIfScenario,
  opts?: { vlan?: number | null; refresh?: boolean },
): Promise<WhatIfSpofResponse> {
  const vlanQ = opts?.vlan != null ? `&vlan=${encodeURIComponent(String(opts.vlan))}` : '';
  const refreshQ = opts?.refresh ? '&refresh=1' : '';
  return getJson<WhatIfSpofResponse>(
    `/api/whatif/spof?endpoint=${encodeURIComponent(endpoint)}&scenario=${encodeURIComponent(scenario)}${vlanQ}${refreshQ}`,
  );
}

export function fetchWhatIfElements(endpoint: string, scenario: WhatIfScenario, refresh = false): Promise<WhatIfElementsResponse> {
  const refreshQ = refresh ? '&refresh=1' : '';
  return getJson<WhatIfElementsResponse>(`/api/whatif/elements?endpoint=${encodeURIComponent(endpoint)}&scenario=${encodeURIComponent(scenario)}${refreshQ}`);
}

/** WIF-C (plan 45) — RTO/RPO par VM + recommandations (joint backup/HA/réplication/sites). */
export function fetchWhatIfResilience(endpoint: string, refresh = false): Promise<ResilienceResponse> {
  const refreshQ = refresh ? '&refresh=1' : '';
  return getJson<ResilienceResponse>(`/api/whatif/resilience?endpoint=${encodeURIComponent(endpoint)}${refreshQ}`);
}

// =========================================================================
// 61 WIF-F1 (plan 61) — HYPOTHÈSES nommées (avant/après sans toucher PVE).
// =========================================================================

/** Counts d'outcomes (partagés — mêmes champs que `whatIfOutcomeCounts`). */
export interface WhatIfOutcomeCountsBody {
  down: number;
  protectionLost: number;
  moved: number;
  restarted: number;
  degraded: number;
  unknown: number;
  criticalExposed: number;
}

export interface WhatIfHypothesesResponse {
  hypotheses: WhatIfHypothesis[];
}

export interface WhatIfHypothesisRunResponse {
  hypothesis: WhatIfHypothesis;
  endpointId: string;
  scenario: WhatIfScenario;
  element: string;
  before: WhatIfSimResponse;
  after: WhatIfSimResponse;
  countsBefore: WhatIfOutcomeCountsBody;
  countsAfter: WhatIfOutcomeCountsBody;
  /** delta après − avant (négatif = gain). */
  gain: WhatIfOutcomeCountsBody & { spofScore: number };
}

export function fetchWhatIfHypotheses(): Promise<WhatIfHypothesesResponse> {
  return getJson<WhatIfHypothesesResponse>('/api/whatif/hypotheses');
}

export function createWhatIfHypothesis(name: string, patch: WhatIfHypothesisPatch): Promise<{ hypothesis: WhatIfHypothesis }> {
  return fetch('/api/whatif/hypotheses', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, patch }),
  }).then(async (res) => {
    const body = (await res.json().catch(() => ({}))) as { hypothesis?: WhatIfHypothesis; message?: string; error?: string };
    if (!res.ok) throw new Error(body.message ?? body.error ?? `HTTP ${res.status}`);
    return body as { hypothesis: WhatIfHypothesis };
  });
}

export function deleteWhatIfHypothesis(id: string): Promise<{ ok: boolean }> {
  return fetch(`/api/whatif/hypotheses/${encodeURIComponent(id)}`, { method: 'DELETE' }).then(async (res) => {
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as { ok: boolean };
  });
}

export function runWhatIfHypothesis(
  id: string,
  body: { endpoint: string; scenario: WhatIfScenario; element: string; vlan?: number | null },
): Promise<WhatIfHypothesisRunResponse> {
  return fetch(`/api/whatif/hypotheses/${encodeURIComponent(id)}/run`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).then(async (res) => {
    const out = (await res.json().catch(() => ({}))) as WhatIfHypothesisRunResponse & { message?: string; error?: string };
    if (!res.ok) throw new Error(out.message ?? out.error ?? `HTTP ${res.status}`);
    return out;
  });
}

/** 61 WIF-F2 (plan 61) — historique quotidien de résilience (keep 90 j). */
export function fetchWhatIfHistory(endpoint: string): Promise<{ endpointId: string; points: WhatIfHistoryPoint[]; fetchedAt: number }> {
  return getJson<{ endpointId: string; points: WhatIfHistoryPoint[]; fetchedAt: number }>(
    `/api/whatif/history?endpoint=${encodeURIComponent(endpoint)}`,
  );
}

/** 61 WIF-F3 (plan 61) — vue Synthèse tous clusters (une ligne par endpoint). */
export function fetchWhatIfSynthesis(endpoint = 'all'): Promise<{ endpointId: string; rows: WhatIfSynthesisRow[]; fetchedAt: number }> {
  return getJson<{ endpointId: string; rows: WhatIfSynthesisRow[]; fetchedAt: number }>(
    `/api/whatif/synthesis?endpoint=${encodeURIComponent(endpoint)}`,
  );
}

export function fetchWhatIfCriticalityAdmin(): Promise<WhatIfCriticalityAdminResponse> {
  return getJson<WhatIfCriticalityAdminResponse>('/api/admin/whatif-criticality');
}

export async function putWhatIfCriticalityAdmin(body: Record<string, unknown>): Promise<{ ok: boolean }> {
  const res = await fetch('/api/admin/whatif-criticality', {
    method: 'PUT',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string; error?: string };
  if (!res.ok) throw new Error(data.message ?? data.error ?? `HTTP ${res.status}`);
  return { ok: data.ok ?? true };
}

// --- Task center PVE (C2, GitHub #53) -----------------------------------------

/** Tâche PVE enrichie (jointure VM depuis le snapshot). */
export interface TaskRow {
  upid: string;
  endpointId: string;
  node: string;
  type: string;
  /** champ PVE `id` : vmid (CHAÎNE) pour les tâches guest, '' sinon. */
  id: string;
  vmid: number | null;
  vmName: string | null;
  /** 'OK' si succès ; sinon message d'erreur brut PVE 9.1. */
  status: string;
  starttime: number;
  endtime: number | null;
}

export interface TasksResponse {
  endpoints: string[];
  window: string;
  windowMs: number;
  summary: { total: number; running: number; failed24h: number; migrations: number };
  tasks: TaskRow[];
  fetchedAt: number;
}

export function fetchTasks(endpoint?: string, window?: string): Promise<TasksResponse> {
  const qs = new URLSearchParams();
  if (endpoint) qs.set('endpoint', endpoint);
  if (window) qs.set('window', window);
  const suffix = qs.toString() !== '' ? `?${qs.toString()}` : '';
  return getJson<TasksResponse>(`/api/tasks${suffix}`);
}

// 58c INV-F6 (plan 58) — exports d'inventaire programmés (config + artefacts).
export interface InvExportSchedule {
  enabled: boolean;
  intervalHours: number;
  format: 'csv' | 'json' | 'xls';
}
export interface InvExportArtifact {
  name: string;
  size: number;
  mtimeMs: number;
}

export function fetchInvExportSchedule(): Promise<InvExportSchedule> {
  return getJson<InvExportSchedule>('/api/inventory-exports/schedule');
}

export function listInvExportArtifacts(): Promise<{ artifacts: InvExportArtifact[]; keep: number }> {
  return getJson('/api/inventory-exports');
}

export async function putInvExportSchedule(body: Partial<InvExportSchedule>): Promise<InvExportSchedule> {
  const res = await fetch('/api/inventory-exports/schedule', {
    method: 'PUT',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`schedule → HTTP ${res.status}`);
  return (await res.json()) as InvExportSchedule;
}

export async function runInvExportNow(): Promise<{ ok: boolean; taskId: string }> {
  const res = await fetch('/api/inventory-exports/run', { method: 'POST' });
  if (!res.ok) throw new Error(`run → HTTP ${res.status}`);
  return (await res.json()) as { ok: boolean; taskId: string };
}

/** Tâches K3 `inventory.export` récentes (module jobs — mêmes champs qu'InfluxDB). */
export interface InvExportJob {
  id: string;
  status: string;
  actor?: string;
  finishedAt?: string;
  result?: { rows?: number; file?: string };
}
export function listInvExportJobs(): Promise<{ jobs: InvExportJob[] }> {
  return getJson('/api/jobs?kind=inventory.export&limit=5');
}

// 58d INV-F5 (plan 58) — historique d'inventaire (méta par jour + snapshot).
export interface InvHistoryMeta {
  at: number;
  day: string;
  total: number;
  qemu: number;
  lxc: number;
}
export function fetchInvHistoryMeta(): Promise<{ snapshots: InvHistoryMeta[] }> {
  return getJson('/api/inventory-history');
}
export function fetchInvHistorySnapshot(day: string): Promise<{ snapshot: InvHistorySnapshot | null }> {
  return getJson(`/api/inventory-history/snapshot?day=${encodeURIComponent(day)}`);
}

/**
 * CVE par nœud via debsecan (F2, GitHub #56) — tables Telegraf node_cve +
 * cve_packages (script exec prox4u-telegraf-cve.sh, throttle 6 h côté nœud).
 * endpoint omis → endpoint par défaut.
 */
export function fetchNodeCves(endpoint?: string): Promise<NodeCvesResponse> {
  const suffix = endpoint ? `?endpoint=${encodeURIComponent(endpoint)}` : '';
  return getJson<NodeCvesResponse>(`/api/node-cves${suffix}`);
}

/**
 * Latences API PVE mesurées par le poller (G5, GitHub #55) — table Influx
 * pve_api_latency, 1 ligne/tick. range : '1h' | '24h' | '7d' | '30d' (défaut 24h).
 */
export function fetchApiLatency(endpoint?: string, range?: string): Promise<ApiLatencyResponse> {
  const qs = new URLSearchParams();
  if (endpoint) qs.set('endpoint', endpoint);
  if (range) qs.set('range', range);
  const suffix = qs.toString() !== '' ? `?${qs.toString()}` : '';
  return getJson<ApiLatencyResponse>(`/api/api-latency${suffix}`);
}

/** Tendances CPU/RAM par nœud (piste G4, GitHub #63) — sparklines matrice nœuds. */
export function fetchNodeTrends(endpoint?: string, days?: number): Promise<NodeTrendsResponse> {
  const qs = new URLSearchParams();
  if (endpoint) qs.set('endpoint', endpoint);
  if (days) qs.set('days', String(days));
  const suffix = qs.toString() !== '' ? `?${qs.toString()}` : '';
  return getJson<NodeTrendsResponse>(`/api/node-trends${suffix}`);
}

/** Résumé dérive de configuration par endpoint (piste D1, GitHub #50) — plugin drift. */
export interface ConfigDriftSummary {
  endpoints: Array<{
    endpointId: string;
    hasBaseline: boolean;
    baselineAt: number | null;
    lastSnapshotAt: number | null;
    diffCount: number;
    /**
     * DRF-D1 (plan 52) — enrichissements ADD-ONLY (serveur ≥ dist 2026-12-27) :
     * OPTIONNELS côté web — avant relance du service, résumé legacy → « — ».
     */
    /** Compteurs par gravité (driftSeverity) — sur le journal borné (500). */
    severityCounts?: { crit: number; medium: number; low: number };
    /** Total réel pré-troncature (≥ diffs.length du détail). */
    diffTotal?: number;
    /** Éléments non lus du dernier snapshot (null = complet). */
    partial?: { categories: DriftCategory[]; vmids: number[] } | null;
    /** Âge de la référence (secondes) — null sans baseline. */
    baselineAgeSec?: number | null;
    /** Instant du dernier événement (max firstSeen/lastSeen des diffs) — null si aucun. */
    lastEventAt?: number | null;
  }>;
  categories: DriftCategory[];
  /** DRF-C/C2 (plan 33) — motifs d'exclusion actifs (drift.json, hot-reload). */
  exclusions?: string[];
  fetchedAt: number;
}

/** État complet dérive d'un endpoint (diffs bornés + counts par catégorie). */
export interface ConfigDriftDetail {
  endpointId: string;
  hasBaseline: boolean;
  baselineAt: number | null;
  lastSnapshotAt: number | null;
  diffs: DriftDiff[];
  /** D6-lite (plan 29) — total des écarts AVANT troncature (≥ diffs.length). */
  diffTotal?: number;
  counts: Partial<Record<DriftCategory, number>>;
  /** D1 (plan 29) — éléments non lus du dernier snapshot (null = snapshot complet). */
  partial?: { categories: DriftCategory[]; vmids: number[] } | null;
  categories: DriftCategory[];
  /** DRF-C/C2 (plan 33) — motifs d'exclusion actifs (drift.json, hot-reload). */
  exclusions?: string[];
  fetchedAt: number;
}

export function fetchConfigDriftSummary(): Promise<ConfigDriftSummary> {
  return getJson<ConfigDriftSummary>('/api/config-drift');
}

export function fetchConfigDriftDetail(endpoint: string): Promise<ConfigDriftDetail> {
  return getJson<ConfigDriftDetail>(`/api/config-drift?endpoint=${encodeURIComponent(endpoint)}`);
}

// --- Plan 71 (DRF-V2/E1) : historique borné N=30 + comparaison deux dates

/** Métadonnées de l'historique (sélecteur UI — les catégories ne sortent jamais). */
export interface DriftSnapshotMeta {
  takenAt: number;
}

export interface DriftSnapshotsResponse {
  endpointId: string;
  snapshots: DriftSnapshotMeta[];
  max: number;
}

export interface DriftHistoryDiffResponse {
  endpointId: string;
  from: number;
  to: number;
  diffs: DriftDiff[];
  counts: Partial<Record<DriftCategory, number>>;
  fetchedAt: number;
}

export function fetchDriftSnapshots(endpoint: string): Promise<DriftSnapshotsResponse> {
  return getJson<DriftSnapshotsResponse>(`/api/config-drift/snapshots?endpoint=${encodeURIComponent(endpoint)}`);
}

export function fetchDriftHistoryDiff(endpoint: string, from: number, to: number): Promise<DriftHistoryDiffResponse> {
  return getJson<DriftHistoryDiffResponse>(
    `/api/config-drift/history-diff?endpoint=${encodeURIComponent(endpoint)}&from=${from}&to=${to}`,
  );
}

// --- DRF-D3 (plan 52 — spec 11 §D-3) : cohérence inter-clusters

/** Modèle de cohérence — MÉTADONNÉES (le snapshot ne sort jamais de l'API). */
export interface ConfigDriftTemplate {
  name: string;
  /** Endpoint d'origine (information — le modèle survit à sa suppression). */
  endpointId: string;
  createdAt: number;
  /** Instant du snapshot capturé dans le modèle. */
  collectedAt: number;
}

/** Résultat d'une comparaison inter-clusters (calculée côté SERVEUR). */
export interface ConfigDriftCompareResult {
  /** Echo du paramètre `model` (endpoint id OU `tpl:<nom>`). */
  model: string;
  /** Echo du paramètre `other` (endpoint id). */
  other: string;
  /** Liste blanche D4 — dc/firewall/backup/acl/storage (vm/network/ha exclus). */
  categories: DriftCategory[];
  diffs: DriftDiff[];
  /** Catégories NON LUES à la collecte — UI : cellule « — » plutôt que « conforme ». */
  partial: { model: DriftCategory[]; other: DriftCategory[] };
  fetchedAt: number;
}

/** Liste des modèles de cohérence (session — métadonnées seules). */
export function fetchConfigDriftTemplates(): Promise<{ templates: ConfigDriftTemplate[]; fetchedAt: number }> {
  return getJson<{ templates: ConfigDriftTemplate[]; fetchedAt: number }>('/api/config-drift/templates');
}

/**
 * Comparaison inter-clusters (session) — calculée côté serveur (liste blanche
 * D4 imposée ; `ignore` cumulé aux motifs par défaut). `ignore` : motifs regex
 * (noms de nœuds, identifiants…) — paramètre répété côté serveur.
 */
export function fetchConfigDriftCompare(model: string, other: string, ignore?: string[]): Promise<ConfigDriftCompareResult> {
  const qs = new URLSearchParams({ model, other });
  for (const p of ignore ?? []) qs.append('ignore', p);
  return getJson<ConfigDriftCompareResult>(`/api/config-drift/compare?${qs.toString()}`);
}

/** Création d'un modèle depuis le snapshot courant d'un endpoint (admin — audit). */
export async function postConfigDriftTemplate(name: string, endpoint: string): Promise<{ ok: boolean; message: string }> {
  const res = await fetch('/api/admin/config-drift/templates', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, endpoint }),
  });
  const body = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string; error?: string };
  if (!res.ok) throw new Error(body.message ?? body.error ?? `HTTP ${res.status}`);
  return { ok: body.ok ?? true, message: body.message ?? '' };
}

/** Suppression d'un modèle (admin — audit). */
export async function deleteConfigDriftTemplate(name: string): Promise<{ ok: boolean; message: string }> {
  const res = await fetch(`/api/admin/config-drift/templates/${encodeURIComponent(name)}`, {
    method: 'DELETE',
    headers: { Accept: 'application/json' },
  });
  const body = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string; error?: string };
  if (!res.ok) throw new Error(body.message ?? body.error ?? `HTTP ${res.status}`);
  return { ok: body.ok ?? true, message: body.message ?? '' };
}

/** Réponse du journal d'événements de dérive (DRF-E1). */
export interface ConfigDriftEventsResponse {
  events: DriftEvent[];
  fetchedAt: number;
}

/**
 * Journal des événements de dérive (session — DRF-E1, plan 52 — onglet
 * « Historique ») : `appeared`/`resolved` (tick poller) + `accepted` (route
 * d'acceptation). Requête bornée, tri DESC (plus récent d'abord).
 */
export function fetchConfigDriftEvents(params: {
  endpoint?: string;
  type?: 'appeared' | 'resolved' | 'accepted';
  from?: number;
  to?: number;
  q?: string;
  limit?: number;
}): Promise<ConfigDriftEventsResponse> {
  const qs = new URLSearchParams();
  if (params.endpoint) qs.set('endpoint', params.endpoint);
  if (params.type) qs.set('type', params.type);
  if (params.from != null) qs.set('from', String(params.from));
  if (params.to != null) qs.set('to', String(params.to));
  if (params.q) qs.set('q', params.q);
  if (params.limit != null) qs.set('limit', String(params.limit));
  const suffix = qs.toString() !== '' ? `?${qs.toString()}` : '';
  return getJson<ConfigDriftEventsResponse>(`/api/config-drift/events${suffix}`);
}

// --- DRF-E2 (plan 52 — spec 11 §E-2) : fenêtres de maintenance « planifié »

/** Réponse GET /api/maintenance (socle S7 — store partagé alarmes/dérive/statut). */
export interface MaintenanceResponse {
  windows: MaintenanceWindow[];
}

/** Liste des fenêtres de maintenance (session — tous rôles). */
export function fetchMaintenance(): Promise<MaintenanceResponse> {
  return getJson<MaintenanceResponse>('/api/maintenance');
}

/**
 * Création d'une fenêtre de maintenance (ADMIN — audit HMAC). `start`/`end`
 * en epoch ms. 400 = fenêtre invalide (validation STRICTE côté store — ex.
 * end ≤ start, scope sans champ).
 */
export async function postMaintenanceWindow(input: {
  scope: MaintenanceWindow['scope'];
  endpointId: string;
  start: number;
  end: number;
  motif: string;
  ticket?: string;
}): Promise<MaintenanceWindow> {
  const res = await fetch('/api/admin/maintenance', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  const body = (await res.json().catch(() => ({}))) as { window?: MaintenanceWindow; error?: string };
  if (!res.ok || body.window == null) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body.window;
}

/** Pose la baseline fraîche d'un endpoint (admin uniquement — audit HMAC). */
export async function postConfigDriftBaseline(endpoint: string): Promise<{ ok: boolean; message: string }> {
  const res = await fetch('/api/admin/config-drift/baseline', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ endpoint }),
  });
  const body = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string; error?: string };
  if (!res.ok) throw new Error(body.message ?? body.error ?? `HTTP ${res.status}`);
  return { ok: body.ok ?? true, message: body.message ?? '' };
}

/**
 * DRF-C/C1 (plan 33) — acceptation À L'UNITÉ d'écarts dans la référence
 * (admin uniquement — audit HMAC + journal « accepté »). `comment` optionnel
 * (tracé avec l'auteur). Réponse : chemins appliqués / ignorés (+ raison).
 */
export async function postConfigDriftAccept(
  endpoint: string,
  paths: string[],
  comment?: string,
): Promise<{ ok: boolean; message: string; applied: string[]; skipped: Array<{ path: string; reason: string }> }> {
  const res = await fetch('/api/admin/config-drift/accept', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ endpoint, paths, ...(comment ? { comment } : {}) }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    message?: string;
    error?: string;
    applied?: string[];
    skipped?: Array<{ path: string; reason: string }>;
  };
  if (!res.ok) throw new Error(body.message ?? body.error ?? `HTTP ${res.status}`);
  return { ok: body.ok ?? true, message: body.message ?? '', applied: body.applied ?? [], skipped: body.skipped ?? [] };
}

/** Timeline unifiée (tâches PVE + alarmes + nœuds + audit admin) — plugin timeline. */
export function fetchTimeline(params: { endpoint?: string; node?: string; vmid?: string; kinds?: string; from?: number; to?: number; limit?: number; offset?: number }): Promise<TimelineResponse> {
  const qs = new URLSearchParams();
  if (params.endpoint) qs.set('endpoint', params.endpoint);
  if (params.node) qs.set('node', params.node);
  if (params.vmid) qs.set('vmid', params.vmid);
  if (params.kinds) qs.set('kinds', params.kinds);
  if (params.from != null) qs.set('from', String(params.from));
  if (params.to != null) qs.set('to', String(params.to));
  if (params.limit != null) qs.set('limit', String(params.limit));
  if (params.offset != null) qs.set('offset', String(params.offset));
  return getJson<TimelineResponse>(`/api/timeline?${qs.toString()}`);
}

/** Métriques locales Telegraf (SMART, capteurs, ZFS, unités systemd) — plugin node-sensors. */
export function fetchNodeSensors(): Promise<NodeSensorsResponse> {
  return getJson<NodeSensorsResponse>('/api/node-sensors');
}

/** Santé du cluster Ceph (HEALTH/checks, monitors, OSDs, PGs, pools, I/O, réseaux, versions) — issue GitHub #8. */
export function fetchCeph(endpoint: string): Promise<CephPayload> {
  return getJson<CephPayload>(`/api/ceph?endpoint=${encodeURIComponent(endpoint)}`);
}

/** Historique d'usage Ceph (point C) — usage cluster + par pool, bins 1 h/3 h/1 j. */
export function fetchCephHistory(endpoint: string, days: number): Promise<CephHistoryResponse> {
  return getJson<CephHistoryResponse>(`/api/ceph-history?endpoint=${encodeURIComponent(endpoint)}&days=${days}`);
}

/** Santé Ceph multi-FSID — chaque cluster est fourni dans `clusters[]`. */
export function fetchCephV2(endpoint: string): Promise<CephPayloadV2> {
  return getJson<CephPayloadV2>(`/api/ceph/v2?endpoint=${encodeURIComponent(endpoint)}`);
}

/** Historique Ceph isolé par FSID — `cluster` empêche tout mélange inter-clusters. */
export function fetchCephHistoryV2(endpoint: string, days: number, cluster?: string): Promise<CephHistoryResponseV2> {
  const qs = new URLSearchParams({ endpoint, days: String(days) });
  if (cluster) qs.set('cluster', cluster);
  return getJson<CephHistoryResponseV2>(`/api/ceph-history/v2?${qs.toString()}`);
}

/** Métriques système hôte (load / iowait / swap / usage par cœur) — dernier point par nœud, Vue d'ensemble. */
export function fetchNodeSystem(): Promise<NodeSystemResponse> {
  return getJson<NodeSystemResponse>('/api/node-system');
}

/** Empreinte matérielle par nœud (modèle CPU + DMI) — quasi-statique, page nœud v4. */
export function fetchNodeHardware(): Promise<NodeHardwareResponse> {
  return getJson<NodeHardwareResponse>('/api/node-hardware');
}

/**
 * I/O disque par device PHYSIQUE d'un nœud (counters diskio → débits, buckets) — Vue d'ensemble.
 * `endpoint` (19.4/V4, optionnel) : périmètre du nœud — si l'endpoint possède son
 * shard InfluxDB, la requête est bornée à ce shard ; sinon l'ambiguïté éventuelle
 * d'un nom de nœud homonyme entre clusters est signalée (`ambiguous` dans la réponse).
 */
export function fetchNodeDiskio(node: string, timeframe: MetricsTimeframe, endpoint?: string): Promise<NodeDiskioResponse> {
  return getJson<NodeDiskioResponse>(
    `/api/node-diskio?node=${encodeURIComponent(node)}&timeframe=${timeframe}${endpoint ? `&endpoint=${encodeURIComponent(endpoint)}` : ''}`,
  );
}

/** I/O disque PAR DISQUE d'une VM (agent hôte + mapping device-mapper) — Monitor VM. */
export function fetchVmDiskio(endpoint: string, vmid: number, timeframe: MetricsTimeframe): Promise<VmDiskioResponse> {
  return getJson<VmDiskioResponse>(
    `/api/vm-diskio?endpoint=${encodeURIComponent(endpoint)}&vmid=${vmid}&timeframe=${timeframe}`,
  );
}

/** Trafic réseau PAR INTERFACE d'un nœud hôte (Telegraf net, tap des VMs exclus) — Monitor nœud. */
export function fetchNodeNet(node: string, timeframe: MetricsTimeframe, endpoint?: string): Promise<NodeNetResponse> {
  return getJson<NodeNetResponse>(
    `/api/node-net?node=${encodeURIComponent(node)}&timeframe=${timeframe}${endpoint ? `&endpoint=${encodeURIComponent(endpoint)}` : ''}`,
  );
}

/** Températures PAR CHIP (Telegraf sensors, max du chip par bucket) — Monitor nœud v4. */
export function fetchNodeTemps(node: string, timeframe: MetricsTimeframe, endpoint?: string): Promise<NodeTempsResponse> {
  return getJson<NodeTempsResponse>(
    `/api/node-temps?node=${encodeURIComponent(node)}&timeframe=${timeframe}${endpoint ? `&endpoint=${encodeURIComponent(endpoint)}` : ''}`,
  );
}

/** Températures PAR DISQUE (Telegraf smart_device, temp_c > 0) — Monitor nœud v4. */
export function fetchSmartTemps(node: string, timeframe: MetricsTimeframe, endpoint?: string): Promise<SmartTempsResponse> {
  return getJson<SmartTempsResponse>(
    `/api/smart-temps?node=${encodeURIComponent(node)}&timeframe=${timeframe}${endpoint ? `&endpoint=${encodeURIComponent(endpoint)}` : ''}`,
  );
}

/** ZFS ARC (taille + max + hit rate) — Monitor nœud v4. */
export function fetchZfsArc(node: string, timeframe: MetricsTimeframe, endpoint?: string): Promise<ZfsArcResponse> {
  return getJson<ZfsArcResponse>(
    `/api/zfs-arc?node=${encodeURIComponent(node)}&timeframe=${timeframe}${endpoint ? `&endpoint=${encodeURIComponent(endpoint)}` : ''}`,
  );
}

/** Charge 1/5/15 + swap (Telegraf system + mem) — Monitor nœud v4 (widgets « Charge moyenne » et « Swap »). */
export function fetchNodeSystemHistory(
  node: string,
  timeframe: MetricsTimeframe,
  endpoint?: string,
): Promise<NodeHostHistoryResponse> {
  return getJson<NodeHostHistoryResponse>(
    `/api/node-system-history?node=${encodeURIComponent(node)}&timeframe=${timeframe}${endpoint ? `&endpoint=${encodeURIComponent(endpoint)}` : ''}`,
  );
}

/** Trafic réseau PAR INTERFACE d'une VM (agent hôte + joint MAC → tap) — Monitor VM. */
export function fetchVmNet(endpoint: string, vmid: number, timeframe: MetricsTimeframe): Promise<VmNetResponse> {
  return getJson<VmNetResponse>(
    `/api/vm-net?endpoint=${encodeURIComponent(endpoint)}&vmid=${vmid}&timeframe=${timeframe}`,
  );
}

// ---------- Module InfluxDB 3 Core (vision + action) ----------

/** État InfluxDB (ping/version/bases/compteurs/headroom/canAct) — page /influxdb. */
export function fetchInfluxDb(): Promise<InfluxDbResponse> {
  return getJson<InfluxDbResponse>('/api/influxdb');
}

/** Historique InfluxDB (file/abandons/latence/enfilement) — graphiques, cache serveur 5 min. */
export function fetchInfluxHistory(range: InfluxHistoryRange = 'day'): Promise<InfluxHistoryResponse> {
  return getJson<InfluxHistoryResponse>(`/api/influxdb/history?range=${range}`);
}

/** INF-B/B2 — pertes fenêtrées (24 h/7 j/30 j) depuis influxdb_self + compteurs depuis démarrage. */
export function fetchInfluxLosses(): Promise<InfluxLossesResponse> {
  return getJson<InfluxLossesResponse>('/api/influxdb/losses');
}

/** INF-B/B5 — explorateur : tables d'une base (schéma + stats, cache serveur 15 min). */
export function fetchInfluxExplore(db: string): Promise<InfluxExploreResponse> {
  return getJson<InfluxExploreResponse>(`/api/influxdb/explore?db=${encodeURIComponent(db)}`);
}

/** INF-B/B5 — explorateur : 50 dernières lignes d'une table (colonnes tronquées). */
export function fetchInfluxExplorePreview(db: string, table: string): Promise<InfluxExplorePreviewResponse> {
  return getJson<InfluxExplorePreviewResponse>(
    `/api/influxdb/explore/preview?db=${encodeURIComponent(db)}&table=${encodeURIComponent(table)}`,
  );
}

/** INF-B/B6 — ressources du serveur InfluxDB (/metrics Prometheus, cache serveur 60 s). */
export function fetchInfluxResources(): Promise<InfluxResourcesResponse> {
  return getJson<InfluxResourcesResponse>('/api/influxdb/resources');
}

/** INF-B/B4 — fraîcheur des sources de métriques par nœud (cache serveur 1 min). */
export function fetchInfluxFreshness(): Promise<InfluxFreshnessResponse> {
  return getJson<InfluxFreshnessResponse>('/api/influxdb/freshness');
}

/** Tables d'une base InfluxDB (défaut consolidated) — liste dynamique, cache serveur 5 min. */
export function fetchInfluxTables(db?: string): Promise<{ db: string; tables: string[] }> {
  return getJson<{ db: string; tables: string[] }>(`/api/influxdb/tables${db ? `?db=${encodeURIComponent(db)}` : ''}`);
}

/** Calculateur de dimensionnement (P3, GitHub #19) : parc réel → config recommandée. */
export function fetchInfluxSizing(): Promise<InfluxSizingResponse> {
  return getJson<InfluxSizingResponse>('/api/influxdb/sizing');
}

/** Sauvegardes InfluxDB (GET /api/influxdb/backups) — manifestes lus sur disque. */
export function fetchInfluxBackups(): Promise<{
  backups: Array<{
    file: string;
    db: string;
    createdAt: string;
    size: number;
    tables: number;
    rows: number;
    /** INF-D (plan 53) — noms + nb de lignes PAR table (cases à cocher du dialogue). */
    tableList?: Array<{ name: string; rows: number }>;
    /** Lot 4a — drapeau « sauvegarde automatique » (INF-E carte « Sauvegardes »). */
    auto?: boolean;
    /** Lot 4a — endpoint du shard (absent = instance globale). */
    endpointId?: string;
  }>;
}> {
  return getJson('/api/influxdb/backups');
}

/** URL de téléchargement d'un fichier InfluxDB (export ou sauvegarde). */
export function influxDownloadUrl(file: string): string {
  return `/api/influxdb/actions/download?file=${encodeURIComponent(file)}`;
}

/**
 * Liste les tâches InfluxDB (GET /api/influxdb/tasks — socle K3, préfixe
 * `influxdb.*`). GET ouvert à toute session (comme /backups) ; filtres
 * kind/status/limit (défaut 10, max serveur 500).
 */
export function fetchInfluxTasks(
  filter: { kind?: string; status?: string; limit?: number } = {},
): Promise<{ tasks: InfluxTaskRow[] }> {
  const q = new URLSearchParams();
  if (filter.kind) q.set('kind', filter.kind);
  if (filter.status) q.set('status', filter.status);
  q.set('limit', String(filter.limit ?? 10));
  return getJson(`/api/influxdb/tasks?${q.toString()}`);
}

/**
 * Annule une tâche InfluxDB active (POST /api/influxdb/tasks/:id/cancel —
 * annulation COOPÉRATIVE : le signal est vérifié entre les tables/tranches).
 * 409 `task-finished` si la tâche est déjà terminée — l'appelant rafraîchit.
 */
export async function cancelInfluxTask(id: string): Promise<void> {
  const res = await fetch(`/api/influxdb/tasks/${encodeURIComponent(id)}/cancel`, {
    method: 'POST',
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) {
    const json = (await res.json().catch(() => ({}))) as { code?: string };
    const err = new Error(`cancel → HTTP ${res.status}`) as Error & { code?: string; status: number };
    err.code = typeof json.code === 'string' ? json.code : undefined;
    err.status = res.status;
    throw err;
  }
}

/** URL de l'artefact d'une tâche (GET /api/jobs/:taskId/artifact — module jobs, lot 20.4). */
export function influxArtifactUrl(taskId: string): string {
  return `/api/jobs/${encodeURIComponent(taskId)}/artifact`;
}

/**
 * Export ad-hoc multi-tables en TÉLÉCHARGEMENT DIRECT (?download=1) : depuis le
 * lot 20.3 le serveur construit le ZIP sur DISQUE en flux (plus de zipSync en
 * mémoire), le streame puis supprime le temporaire à l'envoi — et depuis le lot
 * 20.4 la soumission passe par une tâche `influxdb.export` (artefact conservé
 * 7 j, cf. carte « Tâches système »). Cette fonction déclenche le téléchargement
 * navigateur. Renvoie le résumé (nb tables/lignes + nom de fichier) pour le
 * banner de résultat.
 */
export async function downloadInfluxExport(body: {
  tables: string[];
  from: number;
  to: number;
  format?: 'csv' | 'parquet';
}): Promise<{ tables: number; rows: number; format?: 'csv' | 'parquet'; file: string }> {
  const res = await fetch('/api/influxdb/actions/export?download=1', {
    method: 'POST',
    headers: { Accept: 'application/zip', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const json = (await res.json().catch(() => ({}))) as { code?: string };
    const err = new Error(`export → HTTP ${res.status}`) as Error & { code?: string; status: number };
    err.code = json.code;
    err.status = res.status;
    throw err;
  }
  const summary = JSON.parse(res.headers.get('X-Export-Summary') ?? '{}') as {
    tables: number;
    rows: number;
    format?: 'csv' | 'parquet';
    file: string;
  };
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = summary.file ?? 'export.zip';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return summary;
}

/**
 * Lance une action InfluxDB (POST /api/influxdb/actions/<action>).
 * `action` ∈ flush | archive/run | archive/reset | export | database/recreate |
 * database/drop | table/drop. Le guard (admin ou groupe) renvoie 403 sinon.
 */
export async function postInfluxAction(action: string, body?: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await fetch(`/api/influxdb/actions/${action}`, {
    method: 'POST',
    // Content-Type JSON seulement s'il y a un body : Fastify rejette un body
    // vide avec Content-Type application/json (FST_ERR_CTP_EMPTY_JSON_BODY).
    headers: {
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const err = new Error(`${action} → HTTP ${res.status}`) as Error & { code?: string; status: number };
    err.code = typeof json.code === 'string' ? json.code : undefined;
    err.status = res.status;
    throw err;
  }
  return json;
}

/**
 * Chantier 30 (module InfluxDB V2) — diagnostic « Réparation & redémarrage »
 * (GET /api/influxdb/repair-status, gate canAct). Lecture seule.
 */
export function fetchInfluxRepairStatus(): Promise<InfluxRepairStatus> {
  return getJson<InfluxRepairStatus>('/api/influxdb/repair-status');
}

/**
 * Chantier 30 — opération d'infra sur le conteneur InfluxDB (POST
 * /api/influxdb/actions/restart|repair — ADMIN STRICT). Le RAPPORT est renvoyé
 * même en 422 (`ok:false`) : il porte le message de diagnostic utile à l'écran.
 * Seuls les refus d'accès (403), le verrou « déjà en cours » (409) et les
 * indisponibilités (503/504) lèvent une erreur (avec `.code`/`.status`).
 */
async function postInfluxOps<T>(action: 'restart' | 'repair'): Promise<T> {
  const res = await fetch(`/api/influxdb/actions/${action}`, {
    method: 'POST',
    headers: { Accept: 'application/json' },
  });
  const json = (await res.json().catch(() => ({}))) as T & { code?: string };
  if (res.status === 422) return json; // ok:false — rapport diagnostic
  if (!res.ok) {
    const err = new Error(`${action} → HTTP ${res.status}`) as Error & { code?: string; status: number };
    err.code = typeof json.code === 'string' ? json.code : undefined;
    err.status = res.status;
    throw err;
  }
  return json;
}

/** Redémarre le conteneur InfluxDB + attend la santé (admin strict). */
export function postInfluxRestart(): Promise<InfluxRestartReport> {
  return postInfluxOps<InfluxRestartReport>('restart');
}

/** Répare les WAL corrompus (quarantaine réversible) + redémarre (admin strict). */
export function postInfluxRepair(): Promise<InfluxRepairReport> {
  return postInfluxOps<InfluxRepairReport>('repair');
}
