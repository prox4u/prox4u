import path from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  alarmCoverage,
  buildNscaFrame,
  clampNoDataSeconds,
  isAlarmMuted,
  isCephMetric,
  isSensorMetric,
  NSCA_OK,
  cephTargetFields,
  sensorTargetFields,
  type AlarmOperator,
  type AlarmRule,
  type AlarmTarget,
  type CentreonConfig,
  type CentreonPoller,
  type FailedUnit,
  type MetricId,
  type NoDataState,
  type SensorAlarmData,
  type SensorReading,
  type SmartDevice,
  type VmMapping,
  type ZfsStatus,
} from '@prox4u/shared';
import type { CollectedData } from '../../core/collected-data.js';
import type { AuthContext } from '../auth/runtime.js';
import type { TimelineEventStore } from '../../core/timeline-store.js';
import type { MaintenanceWindowStore } from '../maintenance/store.js';
import { CLUSTER_METRICS, GROUP_METRICS, INFLUX_METRICS, NODE_METRICS, PBS_METRICS, VM_METRICS } from './metrics.js';
import { sendNsca } from './nsca.js';
import { tryDeleteOrphanHost } from './orphan.js';
import { deleteCenteronService, provisionService, type DeleteServiceResult } from './provision.js';
import type { NscaStore } from './store.js';

/** R4 (ALM-B.1) — comportements « pas de donnée » acceptés par l'API. */
const NO_DATA_STATES: NoDataState[] = ['unknown', 'keep', 'crit'];

/**
 * API REST du module Alarmes & Checks NSCA — préfixe /api/alarms/* (générique
 * : un futur backend Zabbix partagera le namespace). L'auth (guard) est
 * appliquée par le module auth ; les actions d'écriture exigent la session.
 *
 * - GET  /api/alarms                 → règles + pollers + stats (+ métriques dispo)
 *                                      + `canManage` (drapeau serveur : le user
 *                                      peut-il gérer les règles — admin OU membre
 *                                      d'un groupe ALARM_ACTION_GROUPS ; le front
 *                                      masque les actions sans connaître les groupes)
 * - POST /api/alarms/rules           → création + provisioning Centreon
 * - PATCH /api/alarms/rules/:id      → édition (y compris toggle actif)
 * - DELETE /api/alarms/rules/:id     → suppression
 * - POST /api/alarms/rules/:id/test  → trame NSCA de test immédiate
 * - POST /api/alarms/rules/:id/provision → re-provisionnement CLAPI/REST
 *
 * Les écritures (POST/PATCH/DELETE ci-dessus + test/provision) sont réservées
 * par le guard global (auth/guard.ts) au rôle admin OU aux membres des groupes
 * ALARM_ACTION_GROUPS (403 `alarm-actions-group`) — effets externes Centreon/NSCA.
 * La lecture et les ack/unack restent ouverts à toute session.
 * - POST /api/alarms/rules/:id/ack   → acknowledgment (moteur v2 — marqueur,
 *                                      ne coupe PAS les trames)
 * - POST /api/alarms/rules/:id/unack → retrait de l'ack
 * - GET  /api/alarms/targets         → VMs + nœuds (dropdowns du formulaire)
 * - GET  /api/alarms/rules/:id/history → dernières transitions d'une règle
 *                                      (panneau détail ALM-D — store timeline)
 * - GET/PUT /api/alarms/config       → config Centreon + pollers + mappings
 */

/**
 * Cohérence hystérésis (moteur v2 — GitHub #5) : le seuil de récupération doit
 * être du côté SÛR du seuil de déclenchement, sinon la zone morte s'inverse et
 * la règle flappe (ex. op « > » : récupération < déclenchement). Retourne un
 * message d'erreur, ou null si cohérent.
 */
function recoveryThresholdError(operator: AlarmOperator, threshold: number, recoveryThreshold: number): string | null {
  if (operator === '>' && recoveryThreshold >= threshold) return 'recoveryThreshold doit être < threshold (opérateur « > »)';
  if (operator === '<' && recoveryThreshold <= threshold) return 'recoveryThreshold doit être > threshold (opérateur « < »)';
  return null;
}

/**
 * ALM-E (plan 47, D1) — cohérence du palier WARNING d'une règle DEUX NIVEAUX :
 * valable uniquement pour `>`/`<` (`=`/`!=` n'ont pas d'ordre de paliers) ;
 * op `>` → warn STRICTEMENT inférieur au crit ; op `<` → STRICTEMENT supérieur.
 * Retourne le message (null = valide) — même style que `recoveryThresholdError`.
 */
function warnThresholdError(operator: AlarmOperator, warnThreshold: number, threshold: number): string | null {
  if (operator === '=' || operator === '!=') {
    return `le seuil WARNING n'est pas supporté avec l'opérateur « ${operator} » (deux paliers : « > » ou « < »)`;
  }
  if (operator === '>' && warnThreshold >= threshold) return 'warnThreshold doit être < threshold (opérateur « > »)';
  if (operator === '<' && warnThreshold <= threshold) return 'warnThreshold doit être > threshold (opérateur « < »)';
  return null;
}

/**
 * Cohérence des règles capteurs (GitHub #4) : une métrique capteur exige
 * kind=node + le(s) champ(s) d'identifiant du capteur (device / chip+feature /
 * unit / pool). Retourne la liste des champs manquants (vide = valide).
 */
function sensorTargetErrors(metric: MetricId, target: AlarmTarget): string[] {
  const missing: string[] = [];
  if (!isSensorMetric(metric)) return missing;
  if (target.kind !== 'node') missing.push('target.kind (doit être « node »)');
  if (!target.node) missing.push('target.node');
  for (const f of sensorTargetFields(metric)) {
    if (!target[f as keyof AlarmTarget]) missing.push(`target.${f}`);
  }
  return missing;
}

/**
 * Cohérence des règles Ceph (point B — issue GitHub #8) : une métrique Ceph
 * exige kind=cluster + (pour ceph_pool_usage) le champ `pool` (nom du pool
 * Ceph). Retourne la liste des champs manquants (vide = valide).
 */
function cephTargetErrors(metric: MetricId, target: AlarmTarget): string[] {
  const missing: string[] = [];
  if (!isCephMetric(metric)) return missing;
  if (target.kind !== 'cluster') missing.push('target.kind (doit être « cluster »)');
  for (const f of cephTargetFields(metric)) {
    if (!target[f as keyof AlarmTarget]) missing.push(`target.${f}`);
  }
  return missing;
}

function maskConfig(cfg: CentreonConfig): Record<string, unknown> {
  // Les mots de passe/token ne sont JAMAIS renvoyés en clair par l'API :
  // un booléen « configuré » suffit à l'UI (pré-remplissage non requis).
  return {
    ...cfg,
    clapiPassword: cfg.clapiPassword ? '••••••' : '',
    restToken: cfg.restToken ? '••••••' : '',
    nsca: { ...cfg.nsca, password: cfg.nsca.password ? '••••••' : '' },
  };
}

/**
 * canManage : même logique que le guard (auth/guard.ts) pour les écritures de
 * règles — rôle admin OU membre d'un des groupes ALARM_ACTION_GROUPS. Calculé
 * côté SERVEUR pour que le front masque/affiche les actions sans connaître la
 * liste des groupes (pattern `canAct` du module influxdb).
 */
function canManageRules(
  authUser: { role: string; groupIds: string[] } | undefined,
  auth: AuthContext,
  alarmActionGroups: string[],
): boolean {
  if (!authUser) return false;
  if (authUser.role === 'admin') return true;
  const allowed = new Set(alarmActionGroups);
  return authUser.groupIds.some((gid) => allowed.has(auth.store.groupById(gid)?.name ?? ''));
}

/**
 * IP de la cible de la règle (VM ou nœud Proxmox) depuis le snapshot du poller —
 * sert au provisioning REST à créer l'hôte Centreon s'il est absent. `undefined`
 * si inconnue (snapshot absent, cible cluster, VM sans IP rapportée).
 */
function hostAddressFor(rule: AlarmRule, collected: CollectedData): string | undefined {
  const multi = collected.getMulti();
  const snap = multi?.endpoints.find((e) => e.id === rule.target.endpointId)?.snapshot;
  if (!snap) return undefined;
  if (rule.target.kind === 'vm' && rule.target.vmid != null) {
    return snap.vms.find((v) => v.vmid === rule.target.vmid)?.ipAddresses?.[0];
  }
  if (rule.target.kind === 'node' && rule.target.node) {
    return snap.nodes.find((n) => n.node === rule.target.node)?.ip;
  }
  return undefined;
}

/**
 * R7a (ALM-C, plan 29) : trace une action d'alarme dans l'audit admin
 * (acteur = user de la session). Défensif : audit absent (mocks) → no-op.
 */
function auditAlarm(auth: AuthContext, req: FastifyRequest, action: string, target?: string, details?: Record<string, unknown>): void {
  const actorId = req.authUser?.id;
  if (!actorId || !auth.audit) return;
  const username = auth.store.userById(actorId)?.username ?? actorId;
  auth.audit.append({ id: actorId, username }, action, target, details);
}

/**
 * ALM-F (plan 57 F1) — définition d'une règle (export pack / duplication) :
 * champs de DÉFINITION seuls (jamais id/runtime/horodatages).
 */
function rulePayloadFrom(r: AlarmRule, name: string): Partial<AlarmRule> {
  return {
    name,
    target: r.target,
    metric: r.metric,
    operator: r.operator,
    threshold: r.threshold,
    confirmSeconds: r.confirmSeconds,
    severity: r.severity,
    pollerId: r.pollerId,
    centreonHost: r.centreonHost,
    centreonService: r.centreonService,
    messageTemplate: r.messageTemplate,
    active: true,
    recoveryThreshold: r.recoveryThreshold,
    warnThreshold: r.warnThreshold,
    suppressSeconds: r.suppressSeconds ?? 0,
    notifyChannels: r.notifyChannels ?? [],
    noDataSeconds: r.noDataSeconds,
    noDataState: r.noDataState,
  };
}

/**
 * ALM-F (plan 57 F1) — validation d'un payload de règle. Partagée par la
 * création, la duplication (F1) et l'import de pack (F1) : MÊME validation.
 * Retourne les champs manquants + les valeurs dérivées utilisées à la création.
 */
function validateRuleBody(body: Partial<AlarmRule>): {
  missing: string[];
  op: AlarmOperator;
  recThreshold: number | null;
  warnThreshold: number | null;
  suppressSeconds: number;
} {
  const missing: string[] = [];
  if (!body.name?.trim()) missing.push('name');
  // INF-G (plan 56 — D1) : kind=influx = métrique serveur-GLOBALE → endpointId
  // NON requis (le label reste obligatoire — nom d'affichage du check).
  // 6.2 BKP-A (plan 57) : kind=pbs → serverId OBLIGATOIRE (identité),
  // endpointId non requis.
  if (body.target?.kind === 'influx' || body.target?.kind === 'pbs') {
    if (!body.target.label || (body.target.kind === 'pbs' && !body.target.serverId)) missing.push('target');
  } else if (body.target?.kind === 'group') {
    // 6.1 ALM-F (plan 57 F2) — groupe : groupId OBLIGATOIRE (identité),
    // endpointId non requis.
    if (!body.target.label || !body.target.groupId) missing.push('target');
  } else if (!body.target?.endpointId || !body.target.label) {
    missing.push('target');
  }
  if (body.target?.kind === 'vm' && body.target.vmid === undefined) missing.push('target.vmid');
  if (body.target?.kind === 'node' && !body.target.node) missing.push('target.node');
  if (
    !body.metric ||
    (!(VM_METRICS as MetricId[]).includes(body.metric) &&
      !(NODE_METRICS as MetricId[]).includes(body.metric) &&
      !(CLUSTER_METRICS as MetricId[]).includes(body.metric) &&
      !(INFLUX_METRICS as MetricId[]).includes(body.metric) &&
      !(PBS_METRICS as MetricId[]).includes(body.metric) &&
      !(GROUP_METRICS as MetricId[]).includes(body.metric))
  ) {
    missing.push('metric');
  }
  // Métriques capteurs (GitHub #4) : kind=node + identifiant du capteur requis.
  if (body.metric && body.target) missing.push(...sensorTargetErrors(body.metric, body.target).filter((f) => !missing.includes(f)));
  // Métriques Ceph (point B — issue #8) : kind=cluster + pool (ceph_pool_usage).
  if (body.metric && body.target) missing.push(...cephTargetErrors(body.metric, body.target).filter((f) => !missing.includes(f)));
  if (typeof body.threshold !== 'number') missing.push('threshold');
  if (typeof body.confirmSeconds !== 'number' || body.confirmSeconds < 0) missing.push('confirmSeconds');
  if (!body.pollerId) missing.push('pollerId');
  if (!body.centreonHost?.trim()) missing.push('centreonHost');
  if (!body.centreonService?.trim()) missing.push('centreonService');
  // Moteur v2 (GitHub #5) : hystérésis + durée minimale de firing.
  const op = body.operator ?? '>';
  const recThreshold = body.recoveryThreshold ?? null;
  if (recThreshold !== null && (typeof recThreshold !== 'number' || !Number.isFinite(recThreshold))) missing.push('recoveryThreshold');
  else if (recThreshold !== null && recoveryThresholdError(op, body.threshold ?? 0, recThreshold)) missing.push('recoveryThreshold');
  const suppressSeconds = body.suppressSeconds ?? 0;
  if (typeof suppressSeconds !== 'number' || !Number.isFinite(suppressSeconds) || suppressSeconds < 0) missing.push('suppressSeconds');
  // ALM-E (plan 47, D1) — palier WARNING optionnel (règle deux niveaux) :
  // numérique + cohérent avec le palier CRIT EFFECTIF.
  const warnThreshold = body.warnThreshold ?? null;
  if (warnThreshold !== null && (typeof warnThreshold !== 'number' || !Number.isFinite(warnThreshold))) missing.push('warnThreshold');
  else if (warnThreshold !== null && warnThresholdError(op, warnThreshold, body.threshold ?? 0)) missing.push('warnThreshold');
  // Canaux webhook (piste A1) : liste d'ids optionnelle (vide = NSCA uniquement).
  if (body.notifyChannels !== undefined && (!Array.isArray(body.notifyChannels) || body.notifyChannels.some((x) => typeof x !== 'string'))) {
    missing.push('notifyChannels');
  }
  // R4 (ALM-B.1, plan 17) : « pas de donnée » — délai borné (0 ou 60–86400 s)
  // + comportement enuméré.
  if (body.noDataSeconds !== undefined && (!Number.isFinite(Number(body.noDataSeconds)) || Number(body.noDataSeconds) < 0)) {
    missing.push('noDataSeconds');
  }
  if (body.noDataState !== undefined && !NO_DATA_STATES.includes(body.noDataState)) {
    missing.push('noDataState');
  }
  return { missing, op, recThreshold, warnThreshold, suppressSeconds };
}

export function registerAlarmRoutes(
  app: FastifyInstance,
  store: NscaStore,
  dataDir: string,
  collected: CollectedData,
  auth: AuthContext,
  /** Données capteurs (GitHub #4) — cibles des règles capteurs (sélecteurs du formulaire). Optionnel (mocks). */
  sensorData?: () => Promise<SensorAlarmData | null>,
  /** Groupes autorisés à gérer les règles (ALARM_ACTION_GROUPS) — drapeau `canManage` de GET /api/alarms. */
  alarmActionGroups: string[] = [],
  /**
   * R6/R7b (ALM-C, plan 29) : store timeline (KPIs « Alarmes 24 h/7 j » =
   * transitions réelles) + store maintenance (KPI « en maintenance »).
   * Optionnel (mocks) : absent → KPIs de transition à 0.
   */
  statsDeps?: { timeline?: TimelineEventStore; maintenance?: MaintenanceWindowStore },
  /** 6.6 ALM-G (plan 57) — compteurs santé 24 h de l'engine (carte /alarms). */
  engineHealth?: () => { sendFailures: number; flaps: number; tickFailures: number },
): void {
  app.get('/api/alarms', async (req) => {
    // ALM-D (plan 32 vague 2) — noms de clusters (K6 : CollectedData, repli id)
    // + ids des règles en SOURDINE par une fenêtre de maintenance ACTIVE (S7 —
    // même prédicat `isAlarmMuted` que l'engine, tags VM résolus depuis le
    // snapshot pour la cohérence scope=tag). Le filtre « en maintenance » du
    // tableau v2 s'appuie sur `maintenanceRuleIds`.
    const multi = collected.getMulti();
    const endpoints = (multi?.endpoints ?? []).map((ep) => ({
      id: ep.id,
      name: ep.snapshot?.cluster?.name ?? ep.id,
    }));
    const windows = statsDeps?.maintenance?.list() ?? [];
    const maintenanceRuleIds: string[] = [];
    if (windows.length > 0) {
      const now = Date.now();
      for (const r of store.listRules()) {
        const snap = multi?.endpoints.find((e) => e.id === r.target.endpointId)?.snapshot;
        const vmTags = r.target.kind === 'vm' && snap ? snap.vms.find((v) => v.vmid === r.target.vmid)?.tags : undefined;
        if (
          isAlarmMuted(
            windows,
            {
              kind: r.target.kind,
              endpointId: r.target.endpointId,
              ...(r.target.vmid !== undefined ? { vmid: r.target.vmid } : {}),
              ...(r.target.node ? { node: r.target.node } : {}),
              ...(vmTags ? { tags: vmTags } : {}),
              ruleId: r.id,
            },
            now,
          )
        ) {
          maintenanceRuleIds.push(r.id);
        }
      }
    }
    return {
      rules: store.listRules(),
      pollers: store.listPollers(),
      stats: store.stats(statsDeps),
      config: maskConfig(store.getConfig()),
      envSecrets: store.envSecretFlags(),
      metrics: { vm: VM_METRICS, node: NODE_METRICS, cluster: CLUSTER_METRICS, influx: INFLUX_METRICS, pbs: PBS_METRICS, group: GROUP_METRICS },
      // ALM-F (plan 57 F2) — groupes de règles (gestion + filtre du tableau).
      groups: store.listGroups(),
      // ALM-D — noms de clusters + règles en maintenance (filtre du tableau v2).
      endpoints,
      maintenanceRuleIds,
      // Le front masque les actions d'écriture (création/édition/suppression/
      // test/provision) quand false — le guard serveur fait foi (403 sinon).
      canManage: canManageRules(req.authUser, auth, alarmActionGroups),
    };
  });

  /**
   * Cibles disponibles : VMs (par endpoint) + nœuds + clusters (quorum)
   * + cibles capteurs (GitHub #4 : disques SMART, capteurs, unités systemd,
   * pools ZFS — source InfluxDB raw, cache 60 s ; `null` si indisponible).
   */
  app.get('/api/alarms/targets', async () => {
    const multi = collected.getMulti();
    const vms: Array<{ endpointId: string; vmid: number; name: string; node: string }> = [];
    const nodes: Array<{ endpointId: string; node: string; online: boolean }> = [];
    const clusters: Array<{ endpointId: string; name: string }> = [];
    const mappings = new Map(store.listMappings().map((m) => [`${m.endpointId}/${m.vmid}`, m.centreonHost]));
    if (multi) {
      for (const ep of multi.endpoints) {
        if (!ep.snapshot) continue;
        clusters.push({ endpointId: ep.id, name: ep.snapshot.cluster.name });
        for (const v of ep.snapshot.vms) {
          vms.push({ endpointId: ep.id, vmid: v.vmid, name: v.name, node: v.node });
        }
        for (const n of ep.snapshot.nodes) {
          nodes.push({ endpointId: ep.id, node: n.node, online: n.online });
        }
      }
    }
    let sensors: { smart: SmartDevice[]; sensors: SensorReading[]; units: FailedUnit[]; pools: ZfsStatus[] } | null = null;
    if (sensorData) {
      try {
        const data = await sensorData();
        if (data) sensors = { smart: data.smart, sensors: data.sensors, units: data.units, pools: data.zfsPools };
      } catch {
        sensors = null; // InfluxDB indisponible → le formulaire l'indique
      }
    }
    // 6.2 BKP-A (plan 57) — serveurs PBS supervisés (dropdown du formulaire ;
    // cache poller 15 min ; [] si collecte impossible / mock partiel).
    const pbs = collected.getPbsServers
      ? (await collected.getPbsServers(false).catch(() => [])).map((s) => ({ id: s.id, name: s.name }))
      : [];
    return { vms, nodes, clusters, pbs, mappings: [...mappings.entries()].map(([k, host]) => ({ key: k, host })), sensors };
  });

  /**
   * ALM-D (plan 32 vague 2) — HISTORIQUE DES TRANSITIONS d'une règle (panneau
   * détail du tableau v2) : les 100 derniers événements `kind=alarm` de la
   * règle dans le store timeline (fenêtre 7 j — le store est borné et purgé
   * par âge). 404 si la règle n'existe pas ; sans store timeline (mocks) →
   * liste vide. Le graphique de la VALEUR est reporté au chantier G1
   * (historique par rule) — ici : transitions + valeurs + seuils archivés.
   */
  app.get('/api/alarms/rules/:id/history', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!store.ruleById(id)) return reply.code(404).send({ error: 'rule-not-found' });
    const timeline = statsDeps?.timeline;
    if (!timeline) return { ruleId: id, events: [] };
    const now = Date.now();
    const events = timeline
      .list(now - 7 * 86_400_000)
      .filter((e) => e.kind === 'alarm' && e.ruleId === id)
      .slice(-100)
      .map((e) => ({
        t: e.t,
        from: e.from ?? null,
        to: e.to ?? null,
        value: e.value ?? null,
        threshold: e.threshold ?? null,
      }));
    return { ruleId: id, events };
  });

  /**
   * 63 lot 2b (ALM-G V2) — ring d'échantillons persistés d'une règle
   * (1 point/minute, 500 conservés ≈ 8 h) : la preuve visible de la valeur
   * récente (graphe du panneau détail). Vide si aucun échantillon persisté.
   */
  app.get('/api/alarms/rules/:id/samples', async (req, reply) => {
    const { id } = req.params as { id: string };
    const rule = store.ruleById(id);
    if (!rule) return reply.code(404).send({ error: 'rule-not-found' });
    return { ruleId: id, samples: rule.samples ?? [] };
  });

  /**
   * Création d'une règle + provisioning Centreon (CLAPI ou REST) + déploiement.
   * Robustesse : échec de provisioning → règle enregistrée, statut « erreur »
   * + message (aucun crash). Le mapping VM→hôte est upserté (override manuel).
   */
  app.post('/api/alarms/rules', async (req, reply) => {
    const body = req.body as Partial<AlarmRule>;
    // ALM-F (plan 57 F1) — validation partagée (création / duplication / pack).
    const v = validateRuleBody(body);
    const recThreshold = v.recThreshold;
    const warnThreshold = v.warnThreshold;
    const suppressSeconds = v.suppressSeconds;
    if (v.missing.length > 0) {
      return reply.code(400).send({ error: 'champs manquants ou invalides', fields: v.missing });
    }
    // Locaux non-nuls (le narrowing via l'array `missing` est invisible à tsc).
    const name = body.name!.trim();
    const target = body.target!;
    const metric = body.metric!;
    const threshold = body.threshold!;
    const confirmSeconds = body.confirmSeconds!;
    const pollerId = body.pollerId!;
    const centreonHost = body.centreonHost!.trim();
    const centreonService = body.centreonService!.trim();
    if (store.listRules().some((r) => r.name.toLowerCase() === name.toLowerCase())) {
      return reply.code(409).send({ error: 'rule-name-exists', message: `une règle « ${name} » existe déjà` });
    }
    const poller = store.pollerById(pollerId);
    if (!poller) return reply.code(400).send({ error: 'poller-inconnu', message: `poller « ${pollerId} » inconnu` });

    // Mapping VM→hôte : upsert (override manuel du formulaire)
    if (target.kind === 'vm') {
      store.upsertMapping({
        endpointId: target.endpointId,
        vmid: target.vmid!,
        vmName: target.label,
        centreonHost,
      } satisfies VmMapping);
    }

    // R5 (ALM-B.3) — EMPREINTE d'identité de la cible VM : nom courant dans
    // le snapshot (repli : libellé du formulaire). Le vmid seul ne suffit
    // pas — c'est le numéro qui est réattribué quand une VM est remplacée.
    // « Rattacher » (POST /:id/reattach) la recalcule en cas de remplacement.
    let targetFingerprint: string | null = null;
    if (target.kind === 'vm' && target.vmid != null) {
      const snap = collected.getMulti()?.endpoints.find((e) => e.id === target.endpointId)?.snapshot;
      targetFingerprint = snap?.vms.find((v) => v.vmid === target.vmid)?.name ?? target.label;
    }

    const rule = store.createRule({
      name,
      target,
      metric,
      operator: body.operator ?? '>',
      threshold,
      confirmSeconds,
      severity: body.severity ?? 'crit',
      pollerId,
      centreonHost,
      centreonService,
      messageTemplate: body.messageTemplate?.trim() || 'Alarme Prox4u — {{vm}} : {{metric}} = {{value}} (seuil {{threshold}})',
      active: body.active ?? true,
      recoveryThreshold: recThreshold,
      // ALM-E (plan 47) — palier WARNING (null = mono-niveau, historique).
      warnThreshold,
      suppressSeconds,
      acknowledgedAt: null,
      acknowledgedBy: null,
      provisionStatus: 'pending',
      provisionMessage: 'provisionnement en cours…',
      lastSendState: null,
      lastSendMessage: '',
      lastAlarmAt: null,
      lastOkSendAt: null,
      lastOutput: '',
      currentState: 'ok',
      notifyChannels: Array.isArray(body.notifyChannels) ? body.notifyChannels : [],
      targetFingerprint,
      // R4 (ALM-B.1) : délai + comportement « pas de donnée » (bornés serveur).
      noDataSeconds: body.noDataSeconds !== undefined ? clampNoDataSeconds(Number(body.noDataSeconds)) : undefined,
      noDataState: body.noDataState,
    });

    const { created, prov } = await finalizeProvision(rule);
    auditAlarm(auth, req, 'alarm.create', created.id, { name: created.name, provision: prov.ok });
    return reply.code(201).send({ rule: created, provision: prov });
  });

  /**
   * ALM-F (plan 57 F1) — provisionnement post-création (création, duplication,
   * import de pack) : provisionService + tracking hôte orphelin (GitHub #21) +
   * fusion état (R3). Échec de provisionnement → statut erreur (non bloquant).
   */
  async function finalizeProvision(rule: AlarmRule): Promise<{ created: AlarmRule; prov: { ok: boolean; message: string } }> {
    const cfg = store.getConfig();
    const poller = store.pollerById(rule.pollerId)!;
    const prov = await provisionService(cfg, rule.centreonHost, rule.centreonService, poller, hostAddressFor(rule, collected));
    if (prov.ok && prov.hostCreated) store.addManagedHost(rule.centreonHost, rule.pollerId);
    const created = store.updateRule(rule.id, {
      provisionStatus: prov.ok ? 'ok' : 'error',
      provisionMessage: prov.message,
    });
    return { created, prov: { ok: prov.ok, message: prov.message } };
  }

  /**
   * ALM-F (plan 57 F1) — création à partir d'un payload DÉJÀ validé
   * (duplication + import de pack) : 409 nom / 400 poller, mapping VM,
   * empreinte cible, createRule + finalizeProvision.
   */
  async function createFromValidatedPayload(
    payload: Partial<AlarmRule>,
    v: { op: AlarmOperator; recThreshold: number | null; warnThreshold: number | null; suppressSeconds: number },
    auditAction: string,
    auditExtra: Record<string, unknown>,
    req: Parameters<typeof auditAlarm>[1],
  ): Promise<{ code: number; error?: string; rule?: AlarmRule }> {
    const name = payload.name!.trim();
    if (store.listRules().some((r) => r.name.toLowerCase() === name.toLowerCase())) {
      return { code: 409, error: 'rule-name-exists' };
    }
    const poller = store.pollerById(payload.pollerId!);
    if (!poller) return { code: 400, error: 'poller-inconnu' };
    const target = payload.target!;
    if (target.kind === 'vm') {
      store.upsertMapping({ endpointId: target.endpointId, vmid: target.vmid!, vmName: target.label, centreonHost: payload.centreonHost!.trim() });
    }
    let targetFingerprint: string | null = null;
    if (target.kind === 'vm' && target.vmid != null) {
      const snap = collected.getMulti()?.endpoints.find((e) => e.id === target.endpointId)?.snapshot;
      targetFingerprint = snap?.vms.find((x) => x.vmid === target.vmid)?.name ?? target.label;
    }
    const rule = store.createRule({
      name,
      target,
      metric: payload.metric!,
      operator: v.op,
      threshold: payload.threshold!,
      confirmSeconds: payload.confirmSeconds!,
      severity: payload.severity ?? 'crit',
      pollerId: payload.pollerId!,
      centreonHost: payload.centreonHost!.trim(),
      centreonService: payload.centreonService!.trim(),
      messageTemplate: payload.messageTemplate?.trim() || 'Alarme Prox4u — {{vm}} : {{metric}} = {{value}} (seuil {{threshold}})',
      active: payload.active ?? true,
      recoveryThreshold: v.recThreshold,
      warnThreshold: v.warnThreshold,
      suppressSeconds: v.suppressSeconds,
      acknowledgedAt: null,
      acknowledgedBy: null,
      provisionStatus: 'pending',
      provisionMessage: 'provisionnement en cours…',
      lastSendState: null,
      lastSendMessage: '',
      lastAlarmAt: null,
      lastOkSendAt: null,
      lastOutput: '',
      currentState: 'ok',
      notifyChannels: Array.isArray(payload.notifyChannels) ? payload.notifyChannels : [],
      targetFingerprint,
      noDataSeconds: payload.noDataSeconds !== undefined ? clampNoDataSeconds(Number(payload.noDataSeconds)) : undefined,
      noDataState: payload.noDataState,
    });
    const fin = await finalizeProvision(rule);
    auditAlarm(auth, req, auditAction, fin.created.id, auditExtra);
    return { code: 201, rule: fin.created };
  }

  /**
   * ALM-F (plan 57 F1) — duplication d'une règle : nouveau id, nom « X (copie) »
   * (unique), même définition, provisionnement inline (comme la création).
   */
  app.post('/api/alarms/rules/:id/duplicate', async (req, reply) => {
    const { id } = req.params as { id: string };
    const src = store.ruleById(id);
    if (!src) return reply.code(404).send({ error: 'rule-not-found' });
    let name = `${src.name} (copie)`;
    for (let n = 2; store.listRules().some((r) => r.name.toLowerCase() === name.toLowerCase()); n++) {
      name = `${src.name} (copie ${n})`;
    }
    const payload = rulePayloadFrom(src, name);
    const v = validateRuleBody(payload);
    if (v.missing.length > 0) return reply.code(400).send({ error: 'champs manquants ou invalides', fields: v.missing });
    const res = await createFromValidatedPayload(payload, v, 'alarm.duplicate', { source: src.name }, req);
    if (res.code !== 201) return reply.code(res.code).send({ error: res.error });
    return reply.code(201).send({ rule: res.rule });
  });

  /** ALM-F (plan 57 F1) — export d'un pack JSON de règles (définitions seules). */
  app.get('/api/alarms/packs/export', async (_req, reply) => {
    reply.send({ version: 1, exportedAt: new Date().toISOString(), rules: store.listRules().map((r) => rulePayloadFrom(r, r.name)) });
  });

  /** ALM-F (plan 57 F1) — import d'un pack JSON (validation identique à la
   * création ; `dryRun` = comptage sans création ; collisions de nom signalées). */
  app.post('/api/alarms/packs/import', async (req, reply) => {
    const body = req.body as { version?: number; rules?: Partial<AlarmRule>[]; dryRun?: boolean };
    if (body.version !== 1 || !Array.isArray(body.rules)) return reply.code(400).send({ error: 'pack-invalide', message: 'version 1 + rules[] requis' });
    const results: Array<{ name: string; ok: boolean; error?: string }> = [];
    let createdCount = 0;
    for (const item of body.rules) {
      const name = item.name?.trim() ?? '';
      const v = validateRuleBody(item);
      if (v.missing.length > 0) {
        results.push({ name, ok: false, error: `champs manquants ou invalides: ${v.missing.join(',')}` });
        continue;
      }
      if (store.listRules().some((r) => r.name.toLowerCase() === name.toLowerCase())) {
        results.push({ name, ok: false, error: 'rule-name-exists' });
        continue;
      }
      if (body.dryRun === true) {
        results.push({ name, ok: true });
        createdCount++;
        continue;
      }
      const res = await createFromValidatedPayload(item, v, 'alarm.pack-import', { dryRun: false }, req);
      if (res.code !== 201) results.push({ name, ok: false, error: res.error ?? 'création impossible' });
      else {
        results.push({ name, ok: true });
        createdCount++;
      }
    }
    auditAlarm(auth, req, 'alarm.pack-import', undefined, { count: createdCount, dryRun: body.dryRun === true });
    return reply.send({ created: createdCount, results });
  });

  // --- ALM-F (plan 57 F2) — groupes de règles (cible kind=group) ---

  /** Liste des groupes. */
  app.get('/api/alarms/groups', async (_req, reply) => {
    reply.send({ groups: store.listGroups() });
  });

  /**
   * 6.6 ALM-G (plan 57) — santé du moteur (carte /alarms) : compteurs 24 h
   * (échecs envoi, flaps, ticks en échec) + échecs de provisionnement +
   * couverture du parc (règles actives vs VMs/nœuds).
   */
  app.get('/api/alarms/engine-health', async (_req, reply) => {
    reply.send({
      health: engineHealth ? engineHealth() : { sendFailures: 0, flaps: 0, tickFailures: 0 },
      provFailures: store.listRules().filter((r) => r.provisionStatus === 'error').length,
      coverage: alarmCoverage(store.listRules(), collected.getMulti()),
    });
  });

  /** Création d'un groupe (nom unique ; membres = ids de règles existantes). */
  app.post('/api/alarms/groups', async (req, reply) => {
    const body = req.body as { name?: string; endpointId?: string; ruleIds?: string[] };
    const name = body.name?.trim() ?? '';
    if (!name) return reply.code(400).send({ error: 'invalid', message: 'name requis' });
    if (!Array.isArray(body.ruleIds)) return reply.code(400).send({ error: 'invalid', message: 'ruleIds[] requis' });
    if (store.listGroups().some((g) => g.name.toLowerCase() === name.toLowerCase())) {
      return reply.code(409).send({ error: 'group-name-exists' });
    }
    const ruleIds = body.ruleIds.filter((id) => store.ruleById(id) != null);
    const group = store.createGroup(name, body.endpointId ?? '', ruleIds);
    auditAlarm(auth, req, 'alarm.group-create', group.id, { name });
    return reply.code(201).send({ group });
  });

  /** Mise à jour d'un groupe (nom / endpoint / membres). */
  app.patch('/api/alarms/groups/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = req.body as { name?: string; endpointId?: string; ruleIds?: string[] };
    const existing = store.groupById(id);
    if (!existing) return reply.code(404).send({ error: 'group-not-found' });
    if (body.ruleIds !== undefined && !Array.isArray(body.ruleIds)) return reply.code(400).send({ error: 'invalid', message: 'ruleIds[]' });
    const patch: { name?: string; endpointId?: string; ruleIds?: string[] } = {};
    if (body.name?.trim()) patch.name = body.name.trim();
    if (body.endpointId !== undefined) patch.endpointId = body.endpointId;
    if (body.ruleIds !== undefined) patch.ruleIds = body.ruleIds.filter((rid) => store.ruleById(rid) != null);
    const group = store.updateGroup(id, patch);
    auditAlarm(auth, req, 'alarm.group-update', id, patch);
    return reply.send({ group });
  });

  /** Suppression d'un groupe (les règles membres ne sont PAS supprimées). */
  app.delete('/api/alarms/groups/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!store.deleteGroup(id)) return reply.code(404).send({ error: 'group-not-found' });
    auditAlarm(auth, req, 'alarm.group-delete', id, {});
    return reply.send({ ok: true });
  });

  /** Édition d'une règle (y compris le toggle actif/inactif). */
  app.patch('/api/alarms/rules/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = req.body as Partial<AlarmRule>;
    const existing = store.ruleById(id);
    if (!existing) return reply.code(404).send({ error: 'rule-not-found' });
    // Cohérence hystérésis sur les valeurs EFFECTIVES (body > règle existante).
    const op = body.operator ?? existing.operator;
    const threshold = body.threshold ?? existing.threshold;
    const rec = body.recoveryThreshold !== undefined ? body.recoveryThreshold : existing.recoveryThreshold;
    if (rec !== null && rec !== undefined && recoveryThresholdError(op, threshold, rec)) {
      return reply.code(400).send({ error: 'invalid', code: 'bad-recovery-threshold', message: recoveryThresholdError(op, threshold, rec) ?? '' });
    }
    // ALM-E (plan 47, D1) — palier WARNING : numérique ou null (dégagement de
    // la règle deux niveaux), cohérent avec le palier CRIT EFFECTIF.
    if (body.warnThreshold !== undefined && body.warnThreshold !== null && (typeof body.warnThreshold !== 'number' || !Number.isFinite(body.warnThreshold))) {
      return reply.code(400).send({ error: 'invalid', code: 'bad-warn-threshold' });
    }
    const effWarn = body.warnThreshold !== undefined ? body.warnThreshold : (existing.warnThreshold ?? null);
    if (effWarn !== null && warnThresholdError(op, effWarn, threshold)) {
      return reply.code(400).send({ error: 'invalid', code: 'bad-warn-threshold', message: warnThresholdError(op, effWarn, threshold) ?? '' });
    }
    if (body.suppressSeconds !== undefined && (typeof body.suppressSeconds !== 'number' || !Number.isFinite(body.suppressSeconds) || body.suppressSeconds < 0)) {
      return reply.code(400).send({ error: 'invalid', code: 'bad-suppress-seconds' });
    }
    // Canaux webhook (piste A1) : liste d'ids string, sinon 400.
    if (body.notifyChannels !== undefined && (!Array.isArray(body.notifyChannels) || body.notifyChannels.some((x) => typeof x !== 'string'))) {
      return reply.code(400).send({ error: 'invalid', code: 'bad-notify-channels' });
    }
    // R4 (ALM-B.1) : noDataState enuméré ; noDataSeconds borné côté serveur.
    if (body.noDataState !== undefined && !NO_DATA_STATES.includes(body.noDataState)) {
      return reply.code(400).send({ error: 'invalid', code: 'bad-no-data-state' });
    }
    if (body.noDataSeconds !== undefined && (!Number.isFinite(Number(body.noDataSeconds)) || Number(body.noDataSeconds) < 0)) {
      return reply.code(400).send({ error: 'invalid', code: 'bad-no-data-seconds' });
    }
    if (body.noDataSeconds !== undefined) body.noDataSeconds = clampNoDataSeconds(Number(body.noDataSeconds));
    // Métriques capteurs (GitHub #4) : cohérence sur les valeurs EFFECTIVES
    // (body > règle existante) — kind=node + identifiant du capteur requis.
    const sensorErrs = sensorTargetErrors(body.metric ?? existing.metric, body.target ?? existing.target);
    if (sensorErrs.length > 0) {
      return reply.code(400).send({ error: 'invalid', code: 'bad-sensor-target', fields: sensorErrs });
    }
    try {
      const rule = store.updateRule(id, body);
      auditAlarm(auth, req, 'alarm.update', id, { name: rule.name });
      return { rule };
    } catch (err) {
      return reply.code(404).send({ error: (err as Error).message });
    }
  });

  /**
   * Acknowledgment (moteur v2 — GitHub #5) : l'opérateur « a vu » l'alarme →
   * marqueur persisté (acknowledgedAt/acknowledgedBy), visible dans l'UI.
   * Ne coupe PAS les trames NSCA (Centreon continue de recevoir l'état réel).
   */
  app.post('/api/alarms/rules/:id/ack', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!store.ruleById(id)) return reply.code(404).send({ error: 'rule-not-found' });
    const userId = req.authUser?.id ?? '';
    const username = auth.store.userById(userId)?.username ?? (userId || 'inconnu');
    const rule = store.updateRule(id, { acknowledgedAt: Date.now(), acknowledgedBy: username });
    auditAlarm(auth, req, 'alarm.ack', id, { name: rule.name });
    return { rule };
  });

  /** Retrait de l'acknowledgment. */
  app.post('/api/alarms/rules/:id/unack', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!store.ruleById(id)) return reply.code(404).send({ error: 'rule-not-found' });
    const rule = store.updateRule(id, { acknowledgedAt: null, acknowledgedBy: null });
    auditAlarm(auth, req, 'alarm.unack', id, { name: rule.name });
    return { rule };
  });

  /**
   * R5 (ALM-B.3, plan 17) — « RATTACHER » : la VM cible a été remplacée
   * (vmid réattribué) ou renommée, l'opérateur CONFIRME la nouvelle identité
   * → l'empreinte (et le libellé affiché) sont recalculées depuis le
   * snapshot. L'engine ré-évalue normalement au tick suivant (l'état
   * `target-replaced` est levé par une trame de récupération).
   */
  app.post('/api/alarms/rules/:id/reattach', async (req, reply) => {
    const { id } = req.params as { id: string };
    const rule = store.ruleById(id);
    if (!rule) return reply.code(404).send({ error: 'rule-not-found' });
    if (rule.target.kind !== 'vm' || rule.target.vmid == null) {
      return reply.code(400).send({ error: 'invalid', code: 'not-a-vm-target', message: 'le rattachement ne concerne que les règles VM' });
    }
    const snap = collected.getMulti()?.endpoints.find((e) => e.id === rule.target.endpointId)?.snapshot;
    const vm = snap?.vms.find((v) => v.vmid === rule.target.vmid);
    if (!vm) {
      return reply.code(409).send({ error: 'target-introuvable', message: `VM #${rule.target.vmid} absente du snapshot — impossible de rattacher` });
    }
    const updated = store.updateRule(id, {
      target: { ...rule.target, label: vm.name },
      targetFingerprint: vm.name,
    });
    auditAlarm(auth, req, 'alarm.reattach', id, { name: updated.name, vmName: vm.name });
    return { rule: updated, vmName: vm.name };
  });

  /**
   * Suppression d'une règle — COHÉRENCE Prox4u ↔ Centreon (GitHub #20) : le
   * service Centreon est supprimé AVANT la règle Prox4u.
   *  - `deleted`/`not-found` → la règle est retirée (réponse ok + centreon) ;
   *  - `error` (central injoignable) → la règle reste, marquée « suppression en
   *    attente » (réessai automatique par l'engine + re-cliquer Supprimer).
   */
  app.delete('/api/alarms/rules/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const rule = store.ruleById(id);
    if (!rule) return reply.code(404).send({ error: 'rule-not-found' });
    const poller = store.pollerById(rule.pollerId);
    if (!poller) return reply.code(400).send({ error: 'poller-inconnu', message: `poller « ${rule.pollerId} » inconnu` });
    const cfg = store.getConfig();
    let del: DeleteServiceResult;
    if (rule.centreonService) {
      del = await deleteCenteronService(cfg, rule.centreonHost, rule.centreonService, poller);
    } else {
      del = { status: 'not-found', message: 'aucun service Centreon associé à la règle' };
    }
    if (del.status === 'error') {
      // Central injoignable → la règle reste (cohérence) + réessai automatique.
      store.markPendingDeletion(id, del.message);
      return { ok: false, pending: true, centreon: 'pending', message: del.message };
    }
    // Service supprimé/absent → orphelin (GitHub #21) : l'hôte est-il
    // supprimable ? (3 garde-fous : managedHosts + aucune règle + 0 service).
    const orphan = await tryDeleteOrphanHost(store, cfg, poller, rule.centreonHost, id);
    if (orphan.error !== null) {
      // Suppression de l'hôte en échec → la règle reste en attente (réessai
      // idempotent : service déjà absent + hôte à supprimer).
      store.markPendingDeletion(id, orphan.error);
      return { ok: false, pending: true, centreon: 'pending', message: orphan.message };
    }
    store.deleteRule(id);
    auditAlarm(auth, req, 'alarm.delete', id, { name: rule.name, centreon: del.status });
    return {
      ok: true,
      centreon: del.status,
      hostDeleted: orphan.hostDeleted,
      message: orphan.hostDeleted ? `${del.message} — ${orphan.message}` : del.message,
    };
  });

  /** Trame NSCA de test immédiate (return code 0, message « Prox4u test »). */
  app.post('/api/alarms/rules/:id/test', async (req, reply) => {
    const { id } = req.params as { id: string };
    const rule = store.ruleById(id);
    if (!rule) return reply.code(404).send({ error: 'rule-not-found' });
    const cfg = store.getConfig();
    // Destination NSCA : IP du poller cible si renseignée, sinon le central.
    const poller = store.pollerById(rule.pollerId);
    const output = 'Prox4u — trame de test (check passif NSCA)';
    const frame = buildNscaFrame(rule.centreonHost, rule.centreonService, NSCA_OK, output);
    const send = await sendNsca({ ...cfg.nsca, server: poller?.ip || cfg.nsca.server }, frame, path.join(dataDir, 'nsca'));
    store.updateRule(id, {
      lastSendState: send.ok ? 'ok' : 'error',
      lastSendMessage: send.message,
      lastOutput: output,
    });
    auditAlarm(auth, req, 'alarm.test', id, { name: rule.name, ok: send.ok });
    return { ok: send.ok, code: NSCA_OK, message: send.message };
  });

  /** Re-provisionnement (relance la création CLAPI/REST si échec). */
  app.post('/api/alarms/rules/:id/provision', async (req, reply) => {
    const { id } = req.params as { id: string };
    const rule = store.ruleById(id);
    if (!rule) return reply.code(404).send({ error: 'rule-not-found' });
    const poller = store.pollerById(rule.pollerId);
    if (!poller) return reply.code(400).send({ error: 'poller-inconnu' });
    store.updateRule(id, { provisionStatus: 'pending', provisionMessage: 're-provisionnement en cours…' });
    const prov = await provisionService(store.getConfig(), rule.centreonHost, rule.centreonService, poller, hostAddressFor(rule, collected));
    // Orphelin (GitHub #21) : si Prox4u a CRÉÉ l'hôte au re-provisionnement →
    // on le tracke (hôte préexistant → pas tracké).
    if (prov.ok && prov.hostCreated) store.addManagedHost(rule.centreonHost, rule.pollerId);
    store.updateRule(id, {
      provisionStatus: prov.ok ? 'ok' : 'error',
      provisionMessage: prov.message,
    });
    auditAlarm(auth, req, 'alarm.provision', id, { name: rule.name, ok: prov.ok });
    return { ok: prov.ok, message: prov.message };
  });

  // ---------- Configuration du module (Page 3 admin) ----------

  app.get('/api/alarms/config', async () => {
    return {
      config: maskConfig(store.getConfig()),
      envSecrets: store.envSecretFlags(),
      pollers: store.listPollers(),
      mappings: store.listMappings(),
    };
  });

  /**
   * Enregistre la config + pollers + mappings. Les champs masqués (••••••)
   * signifient « inchangé » → le mot de passe/token existant est conservé.
   */
  app.put('/api/alarms/config', async (req) => {
    const body = req.body as {
      config?: Omit<Partial<CentreonConfig>, 'nsca'> & { nsca?: Partial<CentreonConfig['nsca']> };
      pollers?: CentreonPoller[];
      mappings?: VmMapping[];
    };
    if (body.pollers) store.setPollers(body.pollers);
    if (body.mappings) store.setMappings(body.mappings);
    if (body.config) {
      const { nsca, ...rest } = body.config;
      const patch: Omit<Partial<CentreonConfig>, 'nsca'> & { nsca?: Partial<CentreonConfig['nsca']> } = { ...rest };
      // champs masqués → non modifiés
      if (patch.clapiPassword === '••••••') delete patch.clapiPassword;
      if (patch.restToken === '••••••') delete patch.restToken;
      if (nsca) {
        if (nsca.password === '••••••') delete nsca.password;
        if (Object.keys(nsca).length > 0) patch.nsca = nsca;
      }
      store.setConfig(patch);
    }
    auditAlarm(auth, req, 'alarm.config');
    return { ok: true };
  });
}
