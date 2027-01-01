import { isCephMetric } from '@prox4u/shared';
import type {
  AlarmTarget,
  AlarmGroup,
  AlarmRule,
  AlarmStats,
  CentreonConfig,
  CentreonPoller,
  FailedUnit,
  MetricId,
  SensorReading,
  SmartDevice,
  VmMapping,
  ZfsStatus,
} from '@prox4u/shared';

/**
 * Client API du module Alarmes & Checks NSCA (préfixe /api/alarms/*).
 * Cookies de session httpOnly envoyés automatiquement (same-origin).
 */

export interface AlarmApiError extends Error {
  status: number;
  fields?: string[];
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: {
      Accept: 'application/json',
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
    },
  });
  if (!res.ok) {
    let fields: string[] | undefined;
    try {
      const body = (await res.json()) as { error?: string; fields?: string[]; message?: string };
      fields = body.fields;
      throw Object.assign(new Error(body.message ?? body.error ?? `${res.status}`), { status: res.status, fields });
    } catch (e) {
      if (e instanceof Error && 'status' in e) throw e;
      throw Object.assign(new Error(`${path} → HTTP ${res.status}`), { status: res.status });
    }
  }
  return (await res.json()) as T;
}

/** Cible du formulaire : VM (vmid) ou nœud. */
export interface TargetVm {
  endpointId: string;
  vmid: number;
  name: string;
  node: string;
}
export interface TargetNode {
  endpointId: string;
  node: string;
  online: boolean;
}
/** Cible du formulaire : cluster (quorum) — un endpoint = un cluster Proxmox. */
export interface TargetCluster {
  endpointId: string;
  name: string;
}
/**
 * Cibles capteurs (GitHub #4) — source InfluxDB raw (agent Telegraf).
 * Alimente les sélecteurs du formulaire pour les règles capteurs
 * (SMART / température / unité systemd / pool ZFS). `null` si InfluxDB
 * indisponible ou agent non déployé.
 */
export interface AlarmSensorTargets {
  /** Disques SMART (node + device + model). */
  smart: SmartDevice[];
  /** Capteurs lm-sensors (node + chip + feature + tempCrit). */
  sensors: SensorReading[];
  /** TOUTES les unités systemd (node + name) — pas seulement les échouées. */
  units: FailedUnit[];
  /** Pools ZFS (node + poolName + poolState). */
  pools: ZfsStatus[];
}
export interface AlarmTargets {
  vms: TargetVm[];
  nodes: TargetNode[];
  clusters: TargetCluster[];
  /** 6.2 BKP-A (plan 57) — serveurs PBS supervisés (dropdown du formulaire). */
  pbs: Array<{ id: string; name: string }>;
  mappings: { key: string; host: string }[];
  /** Cibles capteurs (GitHub #4) — `null` si InfluxDB indisponible. */
  sensors: AlarmSensorTargets | null;
}

/**
 * Identifiant lisible du capteur ciblé (pour le `label` de la règle) :
 * `node / <identifiant>`. Vide si aucune métrique capteur (label = nœud).
 */
export function sensorTargetIdentifier(target: { device?: string; chip?: string; feature?: string; unit?: string; pool?: string }): string {
  if (target.device) return target.device;
  if (target.chip && target.feature) return `${target.chip}/${target.feature}`;
  if (target.unit) return target.unit;
  if (target.pool) return target.pool;
  return '';
}

/**
 * Construit la cible NŒUD du payload (GitHub #4) : nœud + identifiant capteur
 * (device / chip+feature / unit / pool) + label lisible `node / <id>`. Les
 * champs capteurs vides ne sont pas émis (cible propre pour la validation).
 */
export function buildNodeTarget(values: { endpointId: string; node: string; device?: string; chip?: string; feature?: string; unit?: string; pool?: string }) {
  const id = sensorTargetIdentifier(values);
  return {
    kind: 'node' as const,
    endpointId: values.endpointId,
    node: values.node,
    label: id ? `${values.node} / ${id}` : values.node,
    ...(values.device ? { device: values.device } : {}),
    ...(values.chip ? { chip: values.chip, feature: values.feature } : {}),
    ...(values.unit ? { unit: values.unit } : {}),
    ...(values.pool ? { pool: values.pool } : {}),
  };
}

/**
 * Cible cluster du formulaire, avec identité Ceph si applicable.
 * `clusterId` est normalisé et omis lorsqu'il est vide ; le moteur reste le
 * garde-fou final contre l'ambiguïté multi-FSID.
 */
export function buildClusterTarget(values: {
  endpointId: string;
  label: string;
  metric: MetricId | '';
  clusterId?: string;
  pool?: string;
}): AlarmTarget {
  return {
    kind: 'cluster',
    endpointId: values.endpointId,
    label: values.label,
    ...(values.metric && isCephMetric(values.metric) && values.clusterId?.trim()
      ? { clusterId: values.clusterId.trim() }
      : {}),
    ...(values.metric === 'ceph_pool_usage' && values.pool ? { pool: values.pool } : {}),
  };
}

/** Quels secrets Centreon sont fournis par le .env du serveur (CENTREON_*). */
export interface CentreonEnvSecrets {
  restToken: boolean;
  nscaPassword: boolean;
  clapiPassword: boolean;
}

/** Payload GET /api/alarms. */
export interface AlarmList {
  rules: AlarmRule[];
  pollers: CentreonPoller[];
  stats: AlarmStats;
  config: CentreonConfig;
  envSecrets: CentreonEnvSecrets;
  metrics: { vm: MetricId[]; node: MetricId[]; cluster: MetricId[]; influx: MetricId[]; pbs: MetricId[]; group: MetricId[] };
  /** ALM-F (plan 57 F2) — groupes de règles (gestion + règles kind=group). */
  groups: AlarmGroup[];
  /**
   * ALM-D (plan 32 vague 2) — noms de clusters par endpoint (K6 : CollectedData
   * côté serveur, repli id si le snapshot est absent) — colonne « Cluster »
   * du tableau v2.
   */
  endpoints: { id: string; name: string }[];
  /**
   * ALM-D — ids des règles en SOURDINE par une fenêtre de maintenance ACTIVE
   * (S7 — même prédicat `isAlarmMuted` que l'engine, tags VM résolus) —
   * filtre « en maintenance » du tableau v2.
   */
  maintenanceRuleIds: string[];
  /**
   * Le user courant peut-il GÉRER les règles (création/édition/suppression/
   * test/provision) ? Calculé serveur (admin OU membre d'un groupe
   * ALARM_ACTION_GROUPS) — le front masque les actions sans connaître les
   * groupes. Le guard serveur fait foi (403 `alarm-actions-group` sinon).
   */
  canManage: boolean;
}

/**
 * ALM-D — transition archivée d'une règle (événement `kind=alarm` du store
 * timeline — GET /api/alarms/rules/:id/history, panneau détail).
 */
export interface AlarmRuleHistoryEvent {
  t: number;
  from: string | null;
  to: string | null;
  value: number | null;
  threshold: number | null;
}

/** Payload GET /api/alarms/config. */
export interface AlarmConfigPayload {
  config: CentreonConfig;
  envSecrets: CentreonEnvSecrets;
  pollers: CentreonPoller[];
  mappings: VmMapping[];
}

export interface ProvisionOutcome {
  ok: boolean;
  message: string;
}

/**
 * Résultat de la suppression d'une règle (GitHub #20 — cohérence Prox4u ↔
 * Centreon) : `ok` = règle retirée (`centreon` = deleted/not-found) ;
 * `pending` = central injoignable, la règle reste en « suppression en attente »
 * (réessai automatique). `hostDeleted` (GitHub #21) = l'hôte Centreon orphelin
 * a aussi été supprimé (3 garde-fous passés).
 */
export interface DeleteOutcome {
  ok: boolean;
  pending?: boolean;
  centreon?: 'deleted' | 'not-found' | 'pending';
  /** hôte Centreon orphelin supprimé avec la règle (GitHub #21). */
  hostDeleted?: boolean;
  message?: string;
}

export const alarmsApi = {
  list: () => request<AlarmList>('/api/alarms'),
  targets: () => request<AlarmTargets>('/api/alarms/targets'),
  /** ALM-D — historique des transitions d'une règle (panneau détail — timeline). */
  history: (id: string) =>
    request<{ ruleId: string; events: AlarmRuleHistoryEvent[] }>(`/api/alarms/rules/${encodeURIComponent(id)}/history`),
  /** 63 lot 2b (ALM-G V2) — ring d'échantillons persistés (1/min, ≈ 8 h). */
  samples: (id: string) =>
    request<{ ruleId: string; samples: Array<{ t: number; v: number }> }>(`/api/alarms/rules/${encodeURIComponent(id)}/samples`),

  create: (rule: Omit<AlarmRule, 'id' | 'createdAt' | 'updatedAt' | 'provisionStatus' | 'provisionMessage' | 'lastSendState' | 'lastSendMessage' | 'lastAlarmAt' | 'lastOkSendAt' | 'lastOutput' | 'currentState' | 'acknowledgedAt' | 'acknowledgedBy'>) =>
    request<{ rule: AlarmRule; provision: ProvisionOutcome }>('/api/alarms/rules', { method: 'POST', body: JSON.stringify(rule) }),
  /** ALM-F (plan 57 F1) — duplication d'une règle (nom « X (copie) »). */
  duplicate: (id: string) =>
    request<{ rule: AlarmRule }>(`/api/alarms/rules/${encodeURIComponent(id)}/duplicate`, { method: 'POST' }),
  /** ALM-F (plan 57 F1) — export d'un pack JSON de règles (définitions). */
  packExport: () => request<{ version: number; exportedAt: string; rules: unknown[] }>('/api/alarms/packs/export'),
  /** ALM-F (plan 57 F1) — import d'un pack JSON (dryRun = comptage). */
  packImport: (body: { version: number; rules: unknown[]; dryRun?: boolean }) =>
    request<{ created: number; results: Array<{ name: string; ok: boolean; error?: string }> }>('/api/alarms/packs/import', { method: 'POST', body: JSON.stringify(body) }),
  update: (id: string, patch: Partial<AlarmRule>) =>
    request<{ rule: AlarmRule }>(`/api/alarms/rules/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  remove: (id: string) => request<DeleteOutcome>(`/api/alarms/rules/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  test: (id: string) => request<{ ok: boolean; code: number; message: string }>(`/api/alarms/rules/${encodeURIComponent(id)}/test`, { method: 'POST' }),
  provision: (id: string) => request<ProvisionOutcome>(`/api/alarms/rules/${encodeURIComponent(id)}/provision`, { method: 'POST' }),
  /** Acknowledgment (moteur v2 — marqueur, ne coupe pas les trames). */
  ack: (id: string) => request<{ rule: AlarmRule }>(`/api/alarms/rules/${encodeURIComponent(id)}/ack`, { method: 'POST' }),
  /** Retrait de l'acknowledgment. */
  unack: (id: string) => request<{ rule: AlarmRule }>(`/api/alarms/rules/${encodeURIComponent(id)}/unack`, { method: 'POST' }),
  /**
   * R5 (ALM-B.3) — « Rattacher » : la VM cible a été remplacée/renommée,
   * l'opérateur confirme la nouvelle identité (empreinte + libellé recalculés).
   */
  reattach: (id: string) =>
    request<{ rule: AlarmRule; vmName: string }>(`/api/alarms/rules/${encodeURIComponent(id)}/reattach`, { method: 'POST' }),

  config: () => request<AlarmConfigPayload>('/api/alarms/config'),
  saveConfig: (payload: { config?: Partial<CentreonConfig> & { nsca?: Partial<CentreonConfig['nsca']> }; pollers?: CentreonPoller[]; mappings?: VmMapping[] }) =>
    request<{ ok: boolean }>('/api/alarms/config', { method: 'PUT', body: JSON.stringify(payload) }),

  /** ALM-F (plan 57 F2) — groupes de règles. */
  createGroup: (body: { name: string; endpointId: string; ruleIds: string[] }) =>
    request<{ group: AlarmGroup }>('/api/alarms/groups', { method: 'POST', body: JSON.stringify(body) }),
  deleteGroup: (id: string) =>
    request<{ ok: boolean }>(`/api/alarms/groups/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  /** 6.6 ALM-G (plan 57) — santé du moteur 24 h + couverture du parc. */
  engineHealth: () =>
    request<{
      health: { sendFailures: number; flaps: number; tickFailures: number; nodata: number };
      provFailures: number;
      coverage: { vmsCovered: number; vmsTotal: number; nodesCovered: number; nodesTotal: number; vmPct: number };
    }>('/api/alarms/engine-health'),
};

/**
 * ALM-D (plan 32 vague 2) — action groupée « maintenance » : crée une fenêtre
 * S7 `scope=rule` (POST /api/admin/maintenance — ADMIN uniquement, motif
 * obligatoire = audit). Une fenêtre ACTIVE met la règle en SOURDINE (aucune
 * trame NSCA, état gelé) jusqu'à son `end`.
 */
export async function createRuleMaintenance(input: {
  endpointId: string;
  ruleId: string;
  start: number;
  end: number;
  motif: string;
}): Promise<void> {
  const res = await fetch('/api/admin/maintenance', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ scope: 'rule', ...input }),
  });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const b = (await res.json()) as { error?: string };
      if (b.error) msg = b.error;
    } catch {
      // corps illisible → statut brut
    }
    throw new Error(msg);
  }
}
