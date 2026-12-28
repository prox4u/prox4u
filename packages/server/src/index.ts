import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rootCertificates } from 'node:tls';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import { Agent } from 'undici';
import { sitesFromTopology, type Site } from '@prox4u/shared';
import { loadConfig, resolveEndpointTls } from './core/config.js';
import { InfluxClient } from './core/influx.js';
import { InfluxShardRouter, InfluxShardStore } from './core/influx-shards.js';
import { InfluxAutoBackup, InfluxBackupConfigStore } from './core/influx-auto-backup.js';
// 58c INV-F6 (plan 58) — exports programmés d'inventaire (config + worker K2).
import { InventoryExportScheduleStore } from './core/inventory-export-schedule.js';
import { InventoryExportWorker } from './core/inventory-export-worker.js';
// 58d INV-F5 (plan 58) — snapshot journalier d'inventaire (worker K2).
import { InventoryHistoryStore } from './core/inventory-history.js';
import { computeInventory } from './modules/proxinventory/routes.js';
import { InfluxBackupPolicyStore, sweepStaleParts } from './core/influx-backup-policy.js';
import { InfluxConsolidator } from './core/influx-consolidator.js';
import { InfluxArchiver } from './core/influx-archiver.js';
import { MockSource, MOCK_SITES } from './core/mock-source.js';
import { Prox4uClient } from './core/prox4u-client.js';
import { Poller, type AppContext, type EndpointRuntime } from './core/poller.js';
import { WsHub } from './core/ws-hub.js';
import { MemoryBus } from './core/bus.js';
import { startWorkerServices } from './core/worker-services.js';
import { JsonTaskStore } from './core/task-store.js';
import { TaskRunner } from './core/task-runner.js';
import { influxTaskAuditHook } from './modules/influxdb/tasks.js';
import { LocalArtifactStore } from './core/artifact-store.js';
import { PveLimiter } from './core/pve-limiter.js';
import { InfluxQueryGate } from './core/influx-gate.js';
import { AdminAuditStore } from './modules/auth/admin-audit.js';
import { hashPassword } from './modules/auth/password.js';
import { LocalProvider } from './modules/auth/providers.js';
import { UserConfigStore } from './modules/userconfig/store.js';
import { SensorThresholdStore } from './modules/nodesensors/thresholds.js';
import { AuditAckStore } from './modules/audit/acks.js';
import { TimelineEventStore } from './core/timeline-store.js';
import { TimelineCountersStore } from './core/timeline-counters.js';
import { ConfigDriftStore } from './core/config-drift-store.js';
import { DriftConfigStore } from './core/drift-config.js';
import { DriftAcceptJournal } from './core/drift-accept-journal.js';
import { DriftEventJournal } from './core/drift-event-journal.js';
import { JsonDocStore } from './core/doc-store.js';
import { ChargebackConfigStore } from './core/chargeback-config.js';
import { WhatIfCriticalityStore } from './core/whatif-criticality.js';
import { AuditWeightsStore } from './modules/audit/weights.js';
import { AnnouncementStore } from './modules/announcements/store.js';
import { MaintenanceWindowStore } from './modules/maintenance/store.js';
import { NotifyChannelStore } from './modules/notify/store.js';
import { StatusPageStore } from './modules/statuspage/store.js';
import { Notifier } from './modules/notify/index.js';
import { parseCookies, SessionStore, SESSION_COOKIE } from './modules/auth/session.js';
import { AuthStore } from './modules/auth/store.js';
import { modules } from './modules/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');

const config = loadConfig();
const logger: AppContext['logger'] = {
  info: (...a) => console.log('[info]', ...a),
  warn: (...a) => console.warn('[warn]', ...a),
  error: (...a) => console.error('[error]', ...a),
};

/** Sites de sites.json (repli rétro-compat pour les endpoints sans `topology` dans clusters.json). */
function loadSites(): Site[] {
  const file = path.join(repoRoot, 'sites.json');
  if (!existsSync(file)) return [];
  const raw = JSON.parse(readFileSync(file, 'utf8')) as { sites?: Site[] };
  return (raw.sites ?? []).filter((s) => s && typeof s.id === 'string' && Array.isArray(s.nodes));
}

function sitesForEndpoint(all: Site[], endpointId: string): Site[] {
  return all.filter((s) => !s.endpoint || s.endpoint === endpointId);
}

/** Construit les endpoints surveillés (mock : 2 démos, réel : clusters.json). */
function buildEndpoints(): EndpointRuntime[] {
  if (config.mock) {
    const scenario = config.mockScenario;
    return [
      {
        id: 'demo-a',
        name: 'Démo A — 2 bâtiments',
        url: '', // mock : pas d'UI PVE réelle (liens console désactivés)
        source: new MockSource(scenario, [MOCK_SITES[0], MOCK_SITES[1]]),
        sites: [MOCK_SITES[0], MOCK_SITES[1]],
      },
      {
        id: 'demo-b',
        name: 'Démo B — 1 bâtiment',
        url: '',
        source: new MockSource(scenario, [MOCK_SITES[2]]),
        sites: [MOCK_SITES[2]],
      },
    ];
  }
  const allSites = loadSites();
  const endpoints = config.endpoints.map((ep) => {
    // Topologie clusters.json (privilégiée) → sites PRA dérivés (groupement
    // site+bâtiment) ; sinon repli sites.json (rétro-compat).
    const sites = ep.topology ? sitesFromTopology(ep.topology) : sitesForEndpoint(allSites, ep.id);
    logger.info(
      `topologie ${ep.id} : ${sites.length} site(s) ${ep.topology ? 'depuis clusters.json (topology)' : 'depuis sites.json'}`,
    );
    // Filet de sécurité : mots-clés du template non remplis (SITE_A_CHANGER, …)
    // → sans ça, tous les nœuds seraient groupés sous le même « site » et le
    // PRA serait silencieusement « na ».
    const unfilled = ep.topology?.nodes.filter((n) => /a_changer/i.test(`${n.site} ${n.batiment} ${n.salle}`)) ?? [];
    if (unfilled.length > 0) {
      logger.warn(
        `topologie ${ep.id} : mots-clés non remplis pour ${unfilled.map((n) => n.name).join(', ')} — remplacer SITE_A_CHANGER / BATIMENT_A_CHANGER / SALLE_A_CHANGER dans clusters.json`,
      );
    }
    // Posture TLS effective de cet endpoint (option c, audit sécurité 2026-12-05
    // item 4) : caFile posé → vérification ACTIVÉE avec le CA du cluster ; absent
    // → posture globale (TLS_REJECT_UNAUTHORIZED). Le CA est lu et validé ici :
    // fichier absent / PEM invalide → échec explicite au démarrage (pas d'échec
    // TLS silencieux au premier poll).
    const tls = resolveEndpointTls(ep, config.tlsRejectUnauthorized);
    let caCert: string | undefined;
    if (tls.caFile) {
      try {
        caCert = readFileSync(tls.caFile, 'utf8');
      } catch (err) {
        throw new Error(`endpoint ${ep.id} : caFile illisible (${tls.caFile}) : ${(err as Error).message}`);
      }
      if (!caCert.includes('-----BEGIN CERTIFICATE-----')) {
        throw new Error(`endpoint ${ep.id} : caFile pas un PEM de certificat (${tls.caFile})`);
      }
    }
    return {
      id: ep.id,
      name: ep.name,
      url: ep.url,
      source: new Prox4uClient(ep, tls.rejectUnauthorized, caCert),
      sites,
    };
  });
  if (allSites.length === 0 && config.endpoints.some((e) => !e.topology)) {
    logger.warn('sites.json introuvable : PRA désactivé pour les endpoints sans topology dans clusters.json');
  }
  return endpoints;
}

/**
 * Agent dédié faisant confiance au certificat auto-signé InfluxDB.
 * Passé à InfluxClient (dispatcher local) : la confiance ne pollue PAS le
 * dispatcher global — les autres fetch (Proxmox, Centreon REST) restent sur
 * la chaîne de confiance système.
 */
function trustInfluxCa(caCert: string): Agent {
  const ca = [...rootCertificates, readFileSync(caCert, 'utf8')];
  return new Agent({ connect: { ca } });
}

async function main(): Promise<void> {
  // CA uniquement si InfluxDB est actif : sans INFLUX_TOKEN, l'app tourne en repli RRD
  // et le fichier de certificat n'est pas requis (serveur frais, data/ absent du tarball).
  // Le CA est porté par un dispatcher DÉDIÉ (InfluxClient) — pas le dispatcher global.
  const influxDispatcher =
    config.influx.enabled && config.influx.caCert ? trustInfluxCa(config.influx.caCert) : undefined;
  const endpoints = buildEndpoints();
  // mode mock : le default de clusters.json peut ne pas exister → 1er endpoint
  if (!endpoints.some((e) => e.id === config.defaultEndpointId)) {
    config.defaultEndpointId = endpoints[0].id;
  }
  const hub = new WsHub();
  const influx = new InfluxClient(config.influx, influxDispatcher);
  // Runtime d'authentification : data/auth.json (seed admin au 1er démarrage),
  // sessions en mémoire, provider local (AD branchable via AuthProvider).
  const authStore = new AuthStore(config.authFile, logger);
  await authStore.init(hashPassword);
  const sessions = new SessionStore(config.sessionTtlMs);
  const audit = new AdminAuditStore(config.auditFile, logger, undefined, config.auditHmacKey);
  audit.init();
  // Journal d'audit admin : clé HMAC absente → entrées non signées (« legacy »),
  // vérification d'intégrité indisponible (issue #15). Clé faible → warning.
  if (config.auditHmacKey.length === 0) {
    logger.warn('AUDIT_HMAC_KEY absente — journal d’audit admin non signé (vérification d’intégrité indisponible ; définir la clé dans .env puis redémarrer)');
  } else if (config.auditHmacKey.length < 16) {
    logger.warn('AUDIT_HMAC_KEY trop courte (< 16 caractères) — générer avec : openssl rand -hex 32');
  }
  // Personnalisation d'interface par user (data/user-configs/) — montée dans le
  // contexte pour être partagée par le module userconfig ET l'import/export admin.
  const userConfig = new UserConfigStore(path.join(path.dirname(config.authFile), 'user-configs'), logger);
  userConfig.init();
  // Seuils capteurs personnalisés (data/sensor-thresholds.json) — partagé entre
  // le module node-sensors (onglet admin) et le moteur d'alarmes (GitHub #4).
  const sensorThresholds = new SensorThresholdStore(path.join(path.dirname(config.authFile), 'sensor-thresholds.json'), logger);
  sensorThresholds.init();
  // « Acknowledged » d'audit (data/audit-acks.json) — écarts connus/acceptés :
  // retirés du score d'audit (runAudit) et rendus dans snapshot.audit.acknowledged.
  const auditAcks = new AuditAckStore(path.join(path.dirname(config.authFile), 'audit-acks.json'), logger);
  auditAcks.init();
  // Timeline unifiée (piste C1, GitHub #49) — store JSONL borné des flips
  // nœuds (poller) et transitions d'alarmes (engine) ; relu par GET /api/timeline.
  // Compteurs journaliers (D8/S8.2) : agrégats écrits À L'APPEND (un document
  // par jour, rétention 30 j purgée à l'ouverture) — lus par GET /api/timeline
  // (champ optionnel `daily`, la v1 les ignore).
  const timelineCounters = new TimelineCountersStore(path.dirname(config.authFile), logger);
  timelineCounters.purgeOlderThan(30 * 24 * 3_600_000);
  const timeline = new TimelineEventStore(
    path.join(path.dirname(config.authFile), 'timeline-events.jsonl'),
    logger,
    undefined,
    undefined,
    timelineCounters,
  );
  timeline.init();
  // Dérive de configuration (piste D1, GitHub #50) — snapshots 6 h vs baseline
  // admin (data/config-drift/<endpoint>.json) ; relu par GET /api/config-drift
  // + la métrique `config_drift` du moteur d'alarmes.
  const configDrift = new ConfigDriftStore(path.join(path.dirname(config.authFile), 'config-drift'), logger);
  configDrift.init();
  // Intervalle des snapshots de dérive (D8-lite, plan 29) — data/drift.json
  // { intervalHours } (défaut 6 h, plancher 15 min), hot-reload mtime, relu
  // par driftTick à chaque tick. DRF-C/C2 (plan 33) : gagne `exclusions`
  // (motifs de chemins — écarts non comptés ni alarmés).
  const driftConfig = new DriftConfigStore(path.join(path.dirname(config.authFile), 'drift.json'), logger);
  // Journal des acceptations d'écarts (DRF-C/C1, plan 33) — data/drift-accepts/
  // events.json (rétention bornée 200), écrit par POST /api/admin/config-drift/accept.
  const driftAccepts = new DriftAcceptJournal(
    new JsonDocStore(path.join(path.dirname(config.authFile), 'drift-accepts'), logger),
    logger,
  );
  // Journal des ÉVÉNEMENTS de dérive (DRF-E1, plan 52) — data/config-drift/
  // events-<endpoint>.jsonl (append best-effort, rétention bornée 1000), émis
  // par le tick poller (appeared/resolved) + la route accept (accepted), relu
  // par GET /api/config-drift/events (onglet Historique de /drift).
  const driftEvents = new DriftEventJournal(path.join(path.dirname(config.authFile), 'config-drift'), logger);
  // Analytics coûts/énergie (lot 3, GitHub #51) — taux dans data/chargeback.json
  // (hot-reload mtime, défauts intégrés si absent), relu par le module `costs`.
  const chargebackConfig = new ChargebackConfigStore(path.join(path.dirname(config.authFile), 'chargeback.json'), logger);
  // Criticité What-if / SPOF (E5, GitHub #52) — poids par tag PVE + surcharges
  // par VMID dans data/whatif-criticality.json (hot-reload mtime, défauts
  // intégrés si absent), relu par le module `whatif`.
  const whatifCriticality = new WhatIfCriticalityStore(path.join(path.dirname(config.authFile), 'whatif-criticality.json'), logger);
  // Poids d'audit par check (data/audit-weights.json) — onglet Administration
  // « Poids d'audit » : une clé ÉCRASE la pénalité de sévérité pour tous les
  // constats du check (runAudit, recalculé au tick suivant ≤ 5 s).
  const auditWeights = new AuditWeightsStore(path.join(path.dirname(config.authFile), 'audit-weights.json'), logger);
  auditWeights.init();
  // Annonces in-app (data/announcements.json — bannières, piste G8) : créées
  // par les admins (onglet Administration « Annonces »), visibles par les
  // utilisateurs ciblés jusqu'à expiration / accusé de lecture.
  const announcements = new AnnouncementStore(path.join(path.dirname(config.authFile), 'announcements.json'), logger);
  announcements.init();
  // Fenêtres de maintenance (data/maintenance-windows.json — socle S7, D4) :
  // CRUD admin + lecture toutes sessions (consommateurs futurs : ALM-C, DRF-E2,
  // page de statut). K1 : JsonDocStore, document unique, purge 30 j à la liste.
  const maintenance = new MaintenanceWindowStore(path.dirname(config.authFile), logger);
  // Canaux de notification webhook (data/notify-channels.json — piste A1) :
  // CRUD admin + fan-out des alarmes (Notifier branché sur l'AlarmEngine).
  const notifyStore = new NotifyChannelStore(path.join(path.dirname(config.authFile), 'notify-channels.json'), logger);
  notifyStore.init();
  const notifier = new Notifier(notifyStore, logger);
  // Status page publique (piste H3, GitHub #58) — data/status-page.json :
  // toggle/maintenance/clé (admin) + uptime 30 j accumulé par le poller.
  const statusPage = new StatusPageStore(path.join(path.dirname(config.authFile), 'status-page.json'), logger);
  statusPage.init();
  // Sharding multi-InfluxDB par endpoint (GitHub #18, Phase 0 dormant) : store
  // data/influx-shards.json + routeur (repli global si aucun shard configuré).
  const influxShardStore = new InfluxShardStore(path.join(path.dirname(config.authFile), 'influx-shards.json'), logger);
  influxShardStore.init();
  const influxShards = new InfluxShardRouter(influx, config.influx, logger, {
    globalDispatcher: influxDispatcher,
    trustCa: trustInfluxCa,
  });
  influxShards.reload(influxShardStore.getShards());
  // Sauvegardes automatiques InfluxDB (chantier 31 lot 4a) : store
  // data/influx-backup.json (initialisé depuis l'env, édité par la page admin)
  // + planificateur démarré après la création de l'archiver (ctx.archiver).
  const influxBackupStore = new InfluxBackupConfigStore(
    path.join(path.dirname(config.authFile), 'influx-backup.json'),
    logger,
    {
      intervalHours: config.influx.backupIntervalHours,
      keepPerDb: config.influx.backupKeepPerDb,
      // INF-E (plan 54 — D5) : repli env du dossier de copie externe (vide = absent).
      copyDir: config.influx.backupCopyDir,
    },
  );
  influxBackupStore.init();
  // INF-E (plan 54 — D2) : politique de sauvegarde PAR BASE
  // data/influx-backup-policy.json (planification daily/weekly + rétention
  // count/days + tables). Une base avec entrée est planifiée par sa politique
  // (exclue de l'intervalle global) ; sans entrée = intervalle global inchangé.
  const influxBackupPolicy = new InfluxBackupPolicyStore(
    path.join(path.dirname(config.authFile), 'influx-backup-policy.json'),
    logger,
  );
  influxBackupPolicy.init();
  // Bus d'événements en mémoire (règle K5 — S1.2) : événements ponctuels entre
  // producteurs (routes admin) et consommateurs (hub WS…). En Kubernetes, une
  // implémentation Redis pub/sub prendra le relais derrière la même interface.
  const bus = new MemoryBus((channel, err) => logger.warn('bus : handler en échec sur le canal %s — %s', channel, err));
  // Tâches système (K3 — S2) : store data/tasks/ + exécuteur (démarré par
  // startWorkerServices — jamais en rôle edge, K2) + artefacts data/artifacts/
  // (K4). K10 : toute tâche active retrouvée au boot est marquée « interrompue » ;
  // puis rétention (200 tâches / 7 j) avec cascade des artefacts des tâches purgées.
  const tasks = JsonTaskStore.create(path.join(path.dirname(config.authFile), 'tasks'), logger);
  tasks.markInterruptedOnBoot();
  const artifacts = new LocalArtifactStore(path.join(path.dirname(config.authFile), 'artifacts'), logger);
  artifacts.deleteByTaskIds(tasks.prune());
  const tasksRunner = new TaskRunner(tasks, {
    bus,
    logger,
    // Audit des tâches InfluxDB (C9, lot 20.4) : entrée `influxdb.task` par
    // tâche terminale (durée, params, erreur). Erreurs isolées par le runner.
    onTaskEvent: influxTaskAuditHook(audit, (id) => authStore.userById(id)),
  });
  // Limiteurs D7 (S4) : budget PVE global par endpoint (partagé entre modules)
  // + budget de requêtes InfluxDB (interactif > fond — branchement runtime = INF-B).
  const pveLimiter = new PveLimiter();
  const influxQueryGate = new InfluxQueryGate();
  const ctx: AppContext = {
    config,
    endpoints,
    logger,
    influx,
    influxShards,
    influxShardStore,
    influxBackupStore,
    influxBackupPolicy,
    auth: { store: authStore, sessions, provider: new LocalProvider(authStore), audit },
    userConfig,
    hub,
    bus,
    sensorThresholds,
    auditAcks,
    auditWeights,
    announcements,
    maintenance,
    notifyStore,
    notifier,
    statusPage,
    timeline,
    timelineCounters,
    configDrift,
    driftConfig,
    driftAccepts,
    driftEvents,
    chargebackConfig,
    whatifCriticality,
    tasks,
    tasksRunner,
    artifacts,
    pveLimiter,
    influxQueryGate,
  };
  const poller = new Poller(ctx, hub);
  const consolidator = new InfluxConsolidator(ctx);
  // INF-B/B1 : le consolidateur est exposé aux routes (GET /api/influxdb
  // `consolidation`) — même pattern que ctx.archiver (créé après ctx, posé dessus).
  ctx.consolidator = consolidator;
  // 58c INV-F6 (plan 58) — exports d'inventaire programmés : config add-only
  // (hot-reload mtime) + worker K2 (tick 60 s) + artefacts data/inventory-exports/.
  const invExportStore = new InventoryExportScheduleStore(path.join(path.dirname(config.authFile), 'inventory-export-schedule.json'), logger);
  invExportStore.init();
  const invExportDir = path.join(path.dirname(config.authFile), 'inventory-exports');
  ctx.invExportSchedule = invExportStore;
  ctx.invExportDir = invExportDir;
  const invHistoryStore = new InventoryHistoryStore(path.join(path.dirname(config.authFile), 'inventory-history.jsonl'));
  ctx.invHistory = invHistoryStore;
  const invExportWorker = new InventoryExportWorker(ctx, invExportStore, invExportDir, invHistoryStore, async () => {
    const machines = [];
    for (const ep of ctx.endpoints) {
      const inv = await computeInventory(ep);
      for (const v of inv.vms) machines.push({ vmid: v.vmid, name: v.name, node: v.node, type: v.type, status: v.status });
    }
    return { at: Date.now(), machines };
  });
  invExportWorker.start();
  // L'archiver a besoin de ctx (config/logger/influx) et ctx doit le contenir
  // (routes d'actions) → on le crée après ctx puis on le pose dessus.
  const archiver = new InfluxArchiver(ctx);
  ctx.archiver = archiver;
  // Planificateur des sauvegardes automatiques (lot 4a ; INF-E plan 54 — politique
  // par base + tâches K3) — après ctx.archiver.
  const autoBackup = new InfluxAutoBackup(ctx, archiver, influxBackupStore, influxBackupPolicy);
  ctx.autoBackup = autoBackup;
  autoBackup.start();
  // INF-E (plan 54 — D11) : balayage des `.part` orphelins au démarrage (âges >
  // 10 min — un hard kill peut laisser un fichier tronqué). APRÈS la récupération
  // K10 des tâches (markInterruptedOnBoot, plus haut) — aucun writer actif ici.
  sweepStaleParts(config.influx.backupDir, logger);

  // https.Server hérite de http.Server : le cast est structurellement sûr
  const app = (config.tls
    ? Fastify({ logger: false, https: { key: readFileSync(config.tls.key), cert: readFileSync(config.tls.cert) } })
    : Fastify({ logger: false })) as FastifyInstance;

  for (const m of modules) await m.register(app, ctx, poller);

  // WebSocket : session d'authentification requise (cookie httpOnly) —
  // les upgrades non authentifiés sont rejetés avant le handshake. Le hub reçoit
  // l'userId (suivi par user → closeUserSessions à la désactivation/reset,
  // audit sécurité 2026-12-05 item 3).
  hub.attach(app.server, {
    verifyClient: (req) => {
      const session = sessions.get(parseCookies(req.headers.cookie)[SESSION_COOKIE]);
      return session?.userId ?? null;
    },
  });
  // Le hub consomme le bus (K5) : `modules-changed` → message ponctuel aux clients WS.
  hub.onBus(bus);

  // Échantillon de design (validation du style avant intégration)
  const sampleFile = path.join(repoRoot, 'sample/dashboard-sample.html');
  if (existsSync(sampleFile)) {
    app.get('/sample', async (_req, reply) => reply.type('text/html').send(readFileSync(sampleFile)));
  }

  // En prod : servir le build web (SPA) si présent
  const webDist = path.resolve(repoRoot, 'packages/web/dist');
  if (existsSync(webDist)) {
    await app.register(fastifyStatic, { root: webDist });
    app.setNotFoundHandler((req, reply) => {
      if (req.raw.url?.startsWith('/api/')) {
        return reply.code(404).send({ error: 'not found' });
      }
      return reply.sendFile('index.html');
    });
  }

  // Services de fond (K2 — S1.3) : point unique de démarrage (bases InfluxDB +
  // poller + consolidateur + archiver). Rôle absent ⇒ 'all' ⇒ comportement
  // actuel exact ; le Lot 1 k8s branchera ROLE=edge pour sauter cet appel.
  startWorkerServices(ctx, { poller, consolidator, archiver, runner: tasksRunner });

  // Avertissements de posture (non bloquants — le défaut TLS_REJECT_UNAUTHORIZED=false
  // est conservé : les déploiements reposent sur les certificats auto-signés Proxmox).
  if (!config.tls) {
    logger.warn('HTTP clair : TLS applicatif non configuré (TLS_KEY/TLS_CERT absents) — mots de passe, cookies de session et tokens transitent sans chiffrement sur 0.0.0.0');
  }
  if (!config.mock) {
    // Posture effective PAR endpoint (caFile → vérifié ; sinon posture globale).
    const unverified = config.endpoints.filter(
      (e) => !resolveEndpointTls(e, config.tlsRejectUnauthorized).rejectUnauthorized,
    );
    if (unverified.length > 0) {
      logger.warn(
        `TLS non vérifié pour ${unverified.map((e) => e.id).join(', ')} : certificats des API Proxmox acceptés sans contrôle ` +
          `(risque MITM sur les tokens PVEAPIToken) — poser « caFile » dans clusters.json (deploiement/41-tls-pve-ca.sh) pour vérifier`,
      );
    }
  }

  const scheme = config.tls ? 'https' : 'http';
  await app.listen({ port: config.port, host: '0.0.0.0' });
  logger.info(
    `Prox4u prêt : ${scheme}://localhost:${config.port} ` +
      `(mode ${config.mock ? `mock/${config.mockScenario}` : `réel → ${endpoints.map((e) => e.name).join(', ')}`}` +
      `${influx.enabled && !config.mock ? ', InfluxDB actif' : ''})`,
  );

  const shutdown = async () => {
    logger.info('arrêt en cours…');
    poller.stop();
    consolidator.stop();
    autoBackup.stop();
    archiver.stop();
    influxShards.stop();
    influx.stop();
    await influx.flush().catch(() => undefined);
    hub.close();
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[fatal]', err);
  process.exit(1);
});
