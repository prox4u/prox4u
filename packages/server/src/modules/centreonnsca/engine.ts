import path from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import {
  assertTargetKindHandled,
  backupAgeValue,
  backupCoverageValue,
  buildNscaFrame,
  buildNscaHostFrame,
  clockDriftValue,
  conditionMet,
  driftSeverity,
  evaluateAlarmHysteresis,
  filterFailedTasks,
  failedTaskCount,
  isAlarmMuted,
  isCephMetric,
  isEventMetric,
  isSensorMetric,
  cephMetricValue,
  nscaPerfdata,
  nscaReturnCode,
  pbsSummary,
  noDataReasonLabel,
  renderOutput,
  resolveSensorThresholds,
  sensorMetricValue,
  twoTierSeverity,
  replicationStaleValue,
  snapshotAgeValue,
  RestartTracker,
  RESTART_LOOP_MIN_RESETS,
  NO_DATA_SECONDS_DEFAULT,
  type AlarmLiveRule,
  type AlarmsLivePayload,
  type AlarmRule,
  type AlarmSeverity,
  type AlarmTarget,
  type CentreonConfig,
  type EndpointSnapshot,
  type MetricSample,
  type MultiDashboardSnapshot,
  type NoDataReason,
  type SensorAlarmData,
  type SensorThresholds,
  type CephPayload,
} from '@prox4u/shared';
import { BUS_CHANNEL_ALARMS, type EventBus } from '../../core/bus.js';
import type { Poller } from '../../core/poller.js';
import type { TimelineEventStore } from '../../core/timeline-store.js';
import type { NotifyEvent } from '@prox4u/shared';
import type { Notifier } from '../notify/index.js';
import type { MaintenanceWindowStore } from '../maintenance/store.js';
import { clusterMetricValue, nodeMetricValue, vmMetricValue } from './metrics.js';
import { sendNscaFrames, nscaTimeoutMs, type NscaSendResult } from './nsca.js';
import { mapLimit } from '../../core/prox4u-client.js';
import { tryDeleteOrphanHost } from './orphan.js';
import { deleteCenteronService, type DeleteServiceResult } from './provision.js';
import type { NscaStore } from './store.js';

/**
 * Engine d'alarmes — tick 15 s. Pour chaque règle active (module actif) :
 *  1. échantillonne la métrique depuis le snapshot poller (VmSummary/NodeHealth/
 *     cluster) → ring-buffer en mémoire (pas de dépendance InfluxDB) ;
 *  2. évalue la fenêtre de confirmation AVEC HYSTÉRÉSIS (evaluateAlarmHysteresis,
 *     moteur v2 — GitHub #5) : `trigger` (seuil de déclenchement) et `recover`
 *     (seuil de récupération distinct, plus sûr) → zone morte anti-flapping ;
 *  3. machine à états ok ⇄ firing : envoie une trame NSCA À CHAQUE transition
 *     (alarme = code sévérité, récupération = code 0) ;
 *     - DURÉE MINIMALE DE FIRING (rule.suppressSeconds, 0 = off) : une fois en
 *       alarme, la règle ne peut récupérer qu'après cette durée (anti-boucle
 *       alarme→récup→alarme) ;
 *     - AUTO-RÉSOLUTION : la récupération (firing→ok) réinitialise l'ack
 *       (acknowledgedAt/acknowledgedBy) ;
 *  4. HEARTBEAT OK : règle saine (état ok) → trame OK périodique
 *     (config.okHeartbeatSeconds, 0 = off) — le service Centreon reste OK /
 *     hors `Pending` même sans alerte, et survit aux restarts (services volatiles) ;
 *  5. CHECK HÔTE : pour chaque hôte Centreon provisionné, trame
 *     PROCESS_HOST_CHECK_RESULT périodique (config.hostCheckSeconds, 0 = off),
 *     état dérivé du target Proxmox (VM running → UP / stopped → DOWN, nœud
 *     online → UP / offline → DOWN) — l'hôte Centreon sort de `Pending` sans
 *     commande de check active ;
 *  6. robuste : valeur null (pas de données) → pas de transition ; échec
 *     send_nsca → la règle reste, lastSendState=error + message, aucun crash.
 *
 * MÉTRIQUES CAPTEURS (GitHub #4) : smart_temp_c / smart_health /
 * sensor_temp_c / systemd_unit_failed / zfs_pool_state — source InfluxDB raw
 * (module node-sensors, `sensorData` injecté), PAS le snapshot poller. Une
 * seule lecture par tick (cache 60 s, partagée entre toutes les règles
 * capteurs). Le seuil de `sensor_temp_c` est le seuil EFFECTIF (perso ≤
 * firmware, `sensorThresholds` injecté) — la règle suit l'onglet admin « Seuils
 * capteurs » (repli : seuil de la règle si aucun seuil défini).
 *
 * Les trames coulent TOUJOURS aux transitions réelles + heartbeat : Centreon
 * reflète l'état réel (OK ou critique). L'anti-flapping se fait au niveau de la
 * machine à états (hystérésis + durée minimale), pas en coupant les trames.
 * L'ack (acknowledgedAt/acknowledgedBy) est un MARQUEUR (UI) — il ne coupe pas
 * les trames ; il est posé/retiré par les routes /ack et /unack.
 *
 * Le return code de la trame alarme est celui de la sévérité de la règle
 * (warn=1, crit=2, unknown=3) ; la récupération et le heartbeat sont 0 (OK).
 *
 * MÉTRIQUES ÉVÉNEMENTIELLES (piste A3, GitHub #47) : task_failed /
 * replication_stale / clock_drift — valeurs dérivées d'événements PVE (tâches
 * `/cluster/tasks`, jobs `/cluster/replication`) ou de constats d'audit
 * (drift d'horloge), échantillonnées par `eventMetricValue` (cache poller).
 * Fire-once/clear-once par COMPTAGE FENÊTRÉ : la valeur reste à 1 tant que
 * l'événement est dans la fenêtre → la machine à états déclenche une fois et
 * résout une fois (hystérésis/suppression/ack/fan-out inchangés).
 */

const SAMPLE_HORIZON_MS = 4 * 3_600_000; // garde 4 h d'échantillons max
/** 63 lot 2b (ALM-G V2) — ring persisté par règle : 500 points ≈ 8 h à 1/min. */
const SAMPLE_RING_MAX = 500;

/**
 * Fenêtre figée de la métrique `task_failed` (piste A3, GitHub #47) : seules
 * les tâches PVE terminées en échec (endtime + status ≠ 'OK') dans la dernière
 * heure comptent. /cluster/tasks ne prend AUCUN paramètre (PVE 9.1) → fetch
 * complet côté poller (cache 60 s), filtrage ici (`filterFailedTasks`).
 */
const TASK_LOOKBACK_MS = 3_600_000;

/**
 * Fenêtre figée de la métrique `task_failed_window` (piste C2, GitHub #53) :
 * tâches PVE échouées (endtime + status ≠ 'OK') sur les dernières 24 h —
 * vue CLUSTER (complément de `task_failed` 1 h par vm/nœud).
 */
const TASK_WINDOW_LOOKBACK_MS = 24 * 3_600_000;

/**
 * Throttle du réessai des suppressions en attente (GitHub #20) : on ne retente
 * la suppression d'un service Centreon qu'une fois par minute par règle (le
 * tick fait 15 s — sans throttle, un central down serait interrogé 4×/min).
 */
const PENDING_RETRY_MS = 60_000;

/**
 * Backoff du RENVOI DIFFÉRÉ (R1, ALM-A.1 plan 16) : délai avant le n-ième
 * renvoi d'une trame en échec — 15 s → 30 s → 1 min → 5 min (plafonné).
 * Indexé par le nombre de tentatives DÉJÀ effectuées (attempts ≥ 1).
 */
const RESEND_BACKOFF_MS = [15_000, 30_000, 60_000, 300_000];

/** Délai (ms) avant le prochain renvoi après `attempts` échecs consécutifs. */
function resendDelayMs(attempts: number): number {
  return RESEND_BACKOFF_MS[Math.min(Math.max(attempts - 1, 0), RESEND_BACKOFF_MS.length - 1)];
}

/**
 * R2 (ALM-A.2, plan 16) — paramètres de l'envoi :
 * - UNE trame par invocation `send_nsca` (correctif E2E 2026-12-17 : le
 *   multi-trames stdin est refusé par nsca-ng-client 1.6 du labo — la trame 1
 *   avale les suivantes ; repli documenté du plan 16 « lot de 1 ») ;
 * - disjoncteur PAR DESTINATION : NSCA_BREAKER_FAILURES envois consécutifs en
 *   échec → destination suspendue NSCA_BREAKER_SUSPEND_MS (pendant ce délai,
 *   ses trames vont directement en renvoi différé R1 — pas de processus
 *   lancé, pas de timeout subi) ;
 * - NSCA_FLUSH_CONCURRENCY envois en parallèle borné (trames ET destinations).
 */
const NSCA_BREAKER_FAILURES = 3;
const NSCA_BREAKER_SUSPEND_MS = 60_000;
const NSCA_FLUSH_CONCURRENCY = 8;

/** Trame produit par la phase (a) du tick — envoi groupé en phase (b). */
interface OutboxFrame {
  /** id de la règle (check hôte : id de la 1ʳᵉ règle cible de l'hôte). */
  ruleId: string;
  /** Destination NSCA effective (IP poller ou serveur central). */
  destination: string;
  /** Trame complète (host\tservice\tcode\toutput\n ou trame hôte). */
  frame: string;
  /** Origine — journalisation/debug uniquement. */
  kind: 'transition' | 'heartbeat-ok' | 'heartbeat-state' | 'resend' | 'host-check';
  /** Callback appelé UNE fois avec le résultat de l'envoi du lot. */
  onResult: (send: NscaSendResult) => void;
}

export class AlarmEngine {
  private buffers = new Map<string, MetricSample[]>();
  /**
   * Detecteur de boucle de redémarrages (A3 lot 2, GitHub #66) : dernier
   * uptime vu par cible (vm/nœud) + horodatages des resets sur 1 h. En mémoire
   * — purgé au restart serveur = ré-apprentissage (cohérent fire-once).
   */
  private uptimeTracker = new RestartTracker();
  /** timestamp (ms) du dernier check hôte envoyé par hôte Centreon (mémoire). */
  private hostLastSend = new Map<string, number>();
  /** dernier code envoyé par hôte (log uniquement au changement d'état). */
  private hostLastCode = new Map<string, number>();
  /**
   * R1 (ALM-A.1) — timestamp (ms) du dernier heartbeat d'ÉTAT envoyé par règle
   * firing (mémoire). Vide au démarrage → au premier tick après un redémarrage
   * Prox4u, chaque règle en alarme re-annonce sa trame (le central Centreon
   * retrouve l'état réel — critère de sortie « aucune alarme perdue »).
   */
  private stateLastSend = new Map<string, number>();
  /** R1 (ALM-A.1) — règles déjà logguées « target.kind non géré » (anti-spam). */
  private warnedKinds = new Set<string>();
  /**
   * R4 (ALM-B.1) — début de la période SANS échantillon par règle (mémoire) :
   * armé au premier tick sans donnée, purgé au premier échantillon. La bascule
   * « pas de donnée » se fait à `now - noDataSince ≥ noDataSeconds`.
   */
  private noDataSince = new Map<string, number>();

  /** 63 lot 2b (ALM-G V2) — ring d'échantillons en mémoire (seedé depuis le runtime). */
  private sampleRings = new Map<string, Array<{ t: number; v: number }>>();
  /**
   * R4 (ALM-B.1) — dernier échantillon non-null vu par règle (mémoire) :
   * persisté dans le runtime à la bascule (« pas de donnée depuis … »).
   */
  private lastSampleSeen = new Map<string, number>();
  /**
   * R2 (ALM-A.2) — disjoncteur PAR DESTINATION (mémoire, pas persisté) :
   * échecs consécutifs (lots) + fin de suspension. Une destination suspendue
   * ne reçoit AUCUN processus send_nsca pendant NSCA_BREAKER_SUSPEND_MS — ses
   * trames partent directement en renvoi différé (R1).
   */
  private destFailures = new Map<string, number>();
  private destSuspendUntil = new Map<string, number>();
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;

  /**
   * 6.6 ALM-G (plan 57) — santé du moteur : buckets JOURNALIERS persistés
   * (`<dataDir>/alarm-engine-health.json`, ring 48 h — les buckets plus vieux
   * sont purgés au chargement). Les métriques 24 h = buckets du jour + de la
   * veille (approximation bornée, documentée). Compteurs IN-MEMORY entre les
   * flushs (throttle 30 s) — un redémarrage perd au plus 30 s de comptage.
   */
  private healthBuckets = new Map<string, { sendFailures: number; flaps: number; tickFailures: number; nodata: number }>();
  private healthLoaded = false;
  private healthLastFlush = 0;

  private healthDay(d: Date): string {
    return d.toISOString().slice(0, 10);
  }

  private loadHealth(): void {
    if (this.healthLoaded) return;
    this.healthLoaded = true;
    try {
      const raw = JSON.parse(readFileSync(path.join(this.dataDir, 'alarm-engine-health.json'), 'utf8')) as {
        buckets?: Record<string, { sendFailures?: number; flaps?: number; tickFailures?: number; nodata?: number }>;
      };
      const cutoff = this.healthDay(new Date(Date.now() - 2 * 86_400_000));
      for (const [day, b] of Object.entries(raw.buckets ?? {})) {
        if (day < cutoff) continue; // ring 48 h
        this.healthBuckets.set(day, {
          sendFailures: b.sendFailures ?? 0,
          flaps: b.flaps ?? 0,
          tickFailures: b.tickFailures ?? 0,
          nodata: b.nodata ?? 0,
        });
      }
    } catch {
      // absent/corrompu → buckets vides (compteurs repartent à zéro, noData-like)
    }
  }

  private bumpHealth(key: 'sendFailures' | 'flaps' | 'tickFailures' | 'nodata', by = 1): void {
    this.loadHealth();
    const day = this.healthDay(new Date());
    const b = this.healthBuckets.get(day) ?? { sendFailures: 0, flaps: 0, tickFailures: 0, nodata: 0 };
    b[key] += by;
    this.healthBuckets.set(day, b);
    const now = Date.now();
    if (now - this.healthLastFlush > 30_000) {
      this.healthLastFlush = now;
      try {
        writeFileSync(path.join(this.dataDir, 'alarm-engine-health.json'), JSON.stringify({ buckets: Object.fromEntries(this.healthBuckets) }), 'utf8');
      } catch {
        // disque plein → comptage in-memory conservé (best effort)
      }
    }
  }

  /** 6.6 ALM-G — compteurs 24 h (jour + veille) pour les métriques + la carte. */
  getEngineHealth24h(): { sendFailures: number; flaps: number; tickFailures: number; nodata: number } {
    this.loadHealth();
    const zero = { sendFailures: 0, flaps: 0, tickFailures: 0, nodata: 0 };
    const a = this.healthBuckets.get(this.healthDay(new Date())) ?? zero;
    const b = this.healthBuckets.get(this.healthDay(new Date(Date.now() - 86_400_000))) ?? zero;
    return {
      sendFailures: a.sendFailures + b.sendFailures,
      flaps: a.flaps + b.flaps,
      tickFailures: a.tickFailures + b.tickFailures,
      nodata: a.nodata + b.nodata,
    };
  }
  /** timestamp (ms) du dernier balayage d'orphelins (mémoire — GitHub #21). */
  private lastOrphanSweep = 0;

  constructor(
    private store: NscaStore,
    private poller: Poller,
    private dataDir: string,
    private logger: Pick<Console, 'info' | 'warn' | 'error'>,
    private intervalMs = 15_000,
    /** Données capteurs (GitHub #4) — null si InfluxDB indisponible. Optionnel (mocks). */
    private sensorData?: () => Promise<SensorAlarmData | null>,
    /** Seuils capteurs personnalisés (perso ≤ firmware). Optionnel (mocks). */
    private sensorThresholds?: () => SensorThresholds,
    /**
     * Fan-out webhook (piste A1, GitHub #46) — appelé aux seules transitions
     * alarme/récupération (jamais heartbeat / check hôte). Optionnel (mocks) :
     * absent → NSCA uniquement, comportement classique.
     */
    private notifier?: Notifier,
    /**
     * Store timeline (piste C1, GitHub #49) — chaque transition d'état RÉELLE
     * (alarme ou récupération ; JAMAIS heartbeat) y est archivée pour la
     * timeline unifiée. Optionnel (mocks) : absent → rien.
     */
    private timeline?: TimelineEventStore,
    /**
     * R7b (ALM-C, plan 29) — fenêtres de maintenance S7 (socle S7, store D4) :
     * une fenêtre ACTIVE couvrant la cible d'une règle la met en SOURDINE pour
     * ce tick (aucune trame NSCA — transition, renvoi différé, heartbeat — ;
     * état gelé). Optionnel (mocks) : absent → aucune sourdine.
     */
    private maintenance?: MaintenanceWindowStore,
    /**
     * ALM-D (plan 32 vague 2, règle K5) — bus d'événements : à la FIN de chaque
     * tick (après l'envoi), l'overlay VIVANT des règles (état, valeur, dernier
     * envoi, ack, sourdine) est PUBLIÉ sur le canal « alarms » — le hub WS le
     * relaie aux clients, la page v2 le fusionne par id sur le GET. Les
     * tampons internes ne sont JAMAIS lus depuis une route (K5/K6).
     * Optional (mocks) : absent → aucune publication.
     */
    private bus?: EventBus,
    /**
     * Point B (issue GitHub #8) — données Ceph par endpoint (tables Telegraf
     * ceph_* via fetchCephData, cache 60 s côté câblage). Appelé UNE fois par
     * endpoint ayant des règles Ceph actives par tick. Optionnel (mocks) :
     * absent → règles Ceph sans échantillon (état Inconnu).
     */
    private cephData?: (endpointId: string) => Promise<CephPayload | null>,
  ) {}

  start(): void {
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
    this.logger.info(`alarm-engine : démarré (tick ${this.intervalMs / 1000} s, ${this.store.listRules().length} règle(s))`);
    const cfg = this.store.getConfig();
    if (cfg.enabled && !cfg.nsca.encrypt && cfg.nsca.password) {
      this.logger.warn('alarm-engine : NSCA encrypt=0 avec mot de passe configuré — le mot de passe NSCA est envoyé EN CLAIR vers le daemon (encrypt=1 recommandé)');
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    // R3 (ALM-A.3) : flush de l'état en cours au shutdown propre (pas de
    // perte du dernier passage). Best-effort : le tick suivant re-annoncera
    // de toute façon l'état réel.
    void this.store.flushRuntime().catch(() => undefined);
  }

  /** Un tick complet (public pour les tests — le timer interne l'appelle aussi). */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    const t0 = Date.now(); // R2 (ALM-A.2) : mesure du tick — le tick ne doit jamais se dénier lui-même.
    try {
      const cfg = this.store.getConfig();
      // Suppressions en attente (GitHub #20) — réessayées même module
      // désactivé (c'est du nettoyage, pas de l'envoi de trames).
      await this.retryPendingDeletions(cfg);
      // Balayage des hôtes orphelins (GitHub #21) — même module désactivé
      // (nettoyage, pas d'envoi de trames). Throttle config.orphanSweepMinutes.
      await this.sweepOrphanHosts(cfg);
      if (!cfg.enabled) return; // module désactivé → aucun envoi
      const multi = this.poller.getMulti();
      const now = Date.now();
      const rules = this.store.listRules();
      // 6.6 ALM-G (plan 57) — snapshot des états pour le comptage des flaps.
      const statesBefore = new Map(rules.map((r) => [r.id, r.currentState]));
      // Métriques capteurs (GitHub #4) : si au moins une règle capteur active,
      // UNE lecture InfluxDB par tick (cache 60 s, partagée entre toutes les
      // règles capteurs). Indépendante du snapshot poller (endpoint PVE peut
      // être down — l'agent Telegraf continue de reporter).
      let sensorData: SensorAlarmData | null = null;
      if (rules.some((r) => r.active && isSensorMetric(r.metric)) && this.sensorData) {
        try {
          sensorData = await this.sensorData();
        } catch (err) {
          this.logger.warn(`alarm-engine : données capteurs indisponibles (${(err as Error).message})`);
        }
      }
      // Point B (issue GitHub #8) — métriques Ceph : si au moins une règle
      // Ceph active, UNE lecture par endpoint concerné (cache 60 s côté
      // câblage index.ts). Indépendante du snapshot poller (endpoint PVE peut
      // être down — le script Telegraf continue de reporter).
      const cephByEndpoint = new Map<string, CephPayload | null>();
      if (this.cephData) {
        const cephEps = [...new Set(rules.filter((r) => r.active && isCephMetric(r.metric)).map((r) => r.target.endpointId))];
        await Promise.all(
          cephEps.map(async (id) => {
            try {
              cephByEndpoint.set(id, await this.cephData!(id));
            } catch (err) {
              this.logger.warn(`alarm-engine : données Ceph indisponibles pour « ${id} » (${(err as Error).message})`);
            }
          }),
        );
      }
      // ── PHASE (a) — ÉVALUATION (R2, ALM-A.2) ─────────────────────────────
      // Chaque règle active produit ses trames dans l'outbox (AUCUN envoi
      // NSCA ici : au plus des lectures de données). Les heartbeats et les
      // renvois différés (R1) sont des trames comme les autres.
      const outbox: OutboxFrame[] = [];
      // ALM-D — sourdine R7b par règle (collectée pendant l'évaluation pour
      // l'overlay vivant publié en fin de tick — K5).
      const mutedByRule = new Map<string, boolean>();
      for (const rule of rules) {
        if (!rule.active) {
          // R4 (ALM-B.1) : une règle désactivée n'arme jamais de bascule —
          // la période sans échantillon est purgée (le réarmement repart de zéro).
          this.noDataSince.delete(rule.id);
          continue;
        }
        await this.collectFrames(rule, cfg, multi, now, sensorData, cephByEndpoint, outbox, mutedByRule);
      }
      // Check hôte (PROCESS_HOST_CHECK_RESULT) — indépendant des règles.
      if (multi) this.collectHostCheckFrames(cfg, multi, now, outbox);
      // ── PHASE (b) — ENVOI (R2) ────────────────────────────────────────────
      // UNE trame par invocation send_nsca (multi-trames stdin refusé par
      // nsca-ng-client 1.6 — correctif E2E 2026-12-17), parallélisme borné
      // entre trames et destinations + disjoncteur par destination — plus
      // N processus sériés avec 20 s de timeout chacun (le tick s'auto-dénielait).
      await this.flushOutbox(cfg, outbox, now);
      // 6.6 ALM-G (plan 57) — flaps : changements d'état observés sur le tick.
      {
        let flaps = 0;
        for (const r of this.store.listRules()) {
          if (statesBefore.has(r.id) && statesBefore.get(r.id) !== r.currentState) flaps++;
        }
        if (flaps > 0) this.bumpHealth('flaps', flaps);
      }
      // ── ALM-D (plan 32 vague 2, K5) — OVERLAY VIVANT ─────────────────────
      // Publié APRÈS l'envoi (les onResult viennent de tomber) : état, valeur,
      // dernier envoi, ack, sourdine — fusionné par id côté page v2.
      this.publishLive(mutedByRule, Date.now());
    } catch (err) {
      // 6.6 ALM-G (plan 57) — compteur santé : tick en échec.
      this.bumpHealth('tickFailures');
      this.logger.error(`alarm-engine : tick en échec : ${(err as Error).message}`);
    } finally {
      this.ticking = false;
      // R2 (ALM-A.2) — garde-fou : un tick doit rester < 15 s (l'intervalle
      // du timer). Au-delà de 10 s → warn explicite (cause : destination
      // injoignable sans disjoncteur, InfluxDB lent, …).
      const dur = Date.now() - t0;
      if (dur > 10_000) this.logger.warn(`alarm-engine : TICK LENT (${dur} ms) — intervalle 15 s menacé`);
      // R3 (ALM-A.3) : UNE écriture asynchrone de l'état d'exécution par
      // passage (quel que soit le chemin du tick — early return compris).
      try {
        await this.store.flushRuntime();
      } catch (err) {
        this.logger.error(`alarm-engine : flush alarm-runtime.json impossible : ${(err as Error).message}`);
      }
    }
  }

  /**
   * ALM-D (plan 32 vague 2, règle K5) — publie l'overlay VIVANT de TOUTES les
   * règles sur le canal bus « alarms » (relais WS par le hub, fusion par id
   * côté page v2). Les champs viennent du store FUSIONNÉ (définition + état
   * runtime écrit par le moteur) — aucune lecture de tampons internes ; sans
   * bus (mocks / module non câblé) → no-op.
   */
  private publishLive(mutedByRule: Map<string, boolean>, generatedAt: number): void {
    if (!this.bus) return;
    const rules: AlarmLiveRule[] = this.store.listRules().map((r) => ({
      id: r.id,
      currentState: r.currentState,
      lastValue: r.lastValue ?? null,
      stateChangedAt: r.stateChangedAt ?? null,
      lastSendAt: r.lastSendAt ?? null,
      lastSendState: r.lastSendState ?? null,
      acknowledged: r.acknowledgedAt != null,
      muted: mutedByRule.get(r.id) ?? false,
    }));
    const payload: AlarmsLivePayload = { generatedAt, rules };
    this.bus.publish(BUS_CHANNEL_ALARMS, payload);
  }

  /**
   * RÉESSAI DES SUPPRESSIONS EN ATTENTE (GitHub #20 — cohérence Prox4u ↔
   * Centreon) : pour chaque règle marquée `pendingDeletion` (suppression du
   * service Centreon échouée, central injoignable), on retente la suppression
   * (throttle 60 s/règle). Succès (`deleted`/`not-found`) → la règle est
   * retirée de Prox4u ; échec → l'erreur + le timestamp sont mis à jour
   * (réessai au tick suivant, après le throttle).
   */
  private async retryPendingDeletions(cfg: CentreonConfig): Promise<void> {
    const pending = this.store.listPendingDeletions();
    if (pending.length === 0) return;
    const now = Date.now();
    for (const rule of pending) {
      if (now - (rule.pendingDeletionAt ?? 0) < PENDING_RETRY_MS) continue; // throttle
      const poller = this.store.pollerById(rule.pollerId);
      if (!poller) continue; // poller supprimé entre-temps → la règle reste (visible en UI)
      let del: DeleteServiceResult;
      try {
        del = await deleteCenteronService(cfg, rule.centreonHost, rule.centreonService, poller);
      } catch (err) {
        del = { status: 'error' as const, message: (err as Error).message };
      }
      if (del.status === 'error') {
        this.store.updateRule(rule.id, { pendingDeletionError: del.message, pendingDeletionAt: now });
        this.logger.warn(`alarm : suppression en attente « ${rule.name} » — réessai en échec : ${del.message}`);
        continue;
      }
      // Service supprimé/absent → orphelin (GitHub #21) : l'hôte est-il
      // supprimable ? (3 garde-fous). Échec hôte → la règle reste en attente
      // (réessai idempotent : service déjà absent + hôte à supprimer).
      const orphan = await tryDeleteOrphanHost(this.store, cfg, poller, rule.centreonHost, rule.id);
      if (orphan.error !== null) {
        this.store.updateRule(rule.id, { pendingDeletionError: orphan.error, pendingDeletionAt: now });
        this.logger.warn(`alarm : suppression en attente « ${rule.name} » — hôte en échec : ${orphan.error}`);
        continue;
      }
      this.store.deleteRule(rule.id);
      this.logger.info(`alarm : SUPPRESSION FINALISÉE « ${rule.name} » — ${rule.centreonHost}/${rule.centreonService} (${del.status})${orphan.hostDeleted ? ` + hôte « ${rule.centreonHost} » supprimé` : ''}`);
    }
  }

  /**
   * BALAYAGE DES HÔTES ORPHELINS (GitHub #21 — cohérence Prox4u ↔ Centreon) :
   * toutes les `config.orphanSweepMinutes` minutes (0 = off), pour chaque hôte
   * de `managedHosts` (auto-créé par Prox4u) : si aucune règle ne le cible ET
   * qu'il n'a plus aucun service → suppression (mêmes 3 garde-fous que la
   * suppression de règle). Filet de sécurité : rattrape les orphelins laissés
   * par un échec de suppression (central down au moment de la suppression de
   * règle). Central down → `countHostServices` null → hôte conservé (réessai
   * au balayage suivant), aucun log de spam.
   */
  private async sweepOrphanHosts(cfg: CentreonConfig): Promise<void> {
    const intervalMin = cfg.orphanSweepMinutes;
    if (intervalMin <= 0) return; // désactivé
    const now = Date.now();
    if (now - this.lastOrphanSweep < intervalMin * 60_000) return; // throttle
    this.lastOrphanSweep = now;
    const managed = this.store.listManagedHosts();
    if (managed.length === 0) return;
    for (const mh of managed) {
      // Garde-fou 2 (rapide, sans API) : une règle cible encore l'hôte → skip.
      if (this.store.listRules().some((r) => r.centreonHost === mh.host)) continue;
      const poller = this.store.pollerById(mh.pollerId);
      if (!poller) continue; // poller supprimé → réessai au balayage suivant
      const orphan = await tryDeleteOrphanHost(this.store, cfg, poller, mh.host);
      if (orphan.hostDeleted) {
        this.logger.info(`alarm : ORPHAN HOST SUPPRIMÉ « ${mh.host} » — ${orphan.message}`);
      } else if (orphan.error !== null) {
        this.logger.warn(`alarm : balayage orphelin « ${mh.host} » en échec (réessai au balayage suivant) : ${orphan.error}`);
      }
      // hostDeleted=false + error=null → hôte conservé (garde-fou) → pas de log.
    }
  }

  /**
   * PHASE (a) — Évalue UNE règle et produit ses trames dans l'outbox (R2,
   * ALM-A.2 : AUCUN envoi NSCA ici — c'est `flushOutbox` qui envoie, groupé
   * par destination). Les résultats d'envoi (statut, renvoi différé R1,
   * timeline, fan-out) sont portés par les callbacks `onResult` des trames.
   */
  private async collectFrames(rule: AlarmRule, cfg: CentreonConfig, multi: MultiDashboardSnapshot | null, now: number, sensorData: SensorAlarmData | null, cephByEndpoint: Map<string, CephPayload | null>, outbox: OutboxFrame[], mutedByRule: Map<string, boolean>): Promise<void> {
    // Garde S10.1 (D2) : sorte `planned` (pbs/influx/group) ou inconnue →
    // AUCUNE évaluation (jamais la branche cluster/quorum par défaut) — le
    // contrat target.kind ne sera implémenté qu'à la Phase 6. Log unique.
    if (assertTargetKindHandled(rule.target.kind) !== 'live') {
      if (!this.warnedKinds.has(rule.id)) {
        this.warnedKinds.add(rule.id);
        this.logger.warn(`alarm : règle « ${rule.name} » — target.kind « ${rule.target.kind} » pas encore géré (contrat S10) → évaluation ignorée (UNKNOWN)`);
      }
      return;
    }

    // Destination NSCA : l'IP du poller cible si renseignée, sinon le serveur
    // NSCA du central (config.nsca.server).
    const poller = this.store.pollerById(rule.pollerId);
    const destination = poller?.ip || cfg.nsca.server;

    const ep = multi?.endpoints.find((e) => e.id === rule.target.endpointId);
    const snap = ep?.snapshot;

    // ── R7b (ALM-C, plan 29) — FENÊTRES DE MAINTENANCE S7 ───────────────────
    // Une fenêtre ACTIVE couvrant la cible de la règle (cluster / node / vm /
    // tag / rule — prédicats S7 `isAlarmMuted`) la met en SOURDINE pour ce
    // tick : AUCUNE trame NSCA (transition, renvoi différé, heartbeat). L'état
    // est gelé ; les échantillons continuent d'être tamponnés plus bas pour
    // qu'à la sortie de fenêtre l'état réel soit évalué au tick suivant.
    const vmTags = rule.target.kind === 'vm' && snap
      ? snap.vms.find((v) => v.vmid === rule.target.vmid)?.tags
      : undefined;
    const windows = this.maintenance?.list() ?? [];
    const muted =
      windows.length > 0 &&
      isAlarmMuted(
        windows,
        {
          kind: rule.target.kind,
          endpointId: rule.target.endpointId,
          ...(rule.target.vmid !== undefined ? { vmid: rule.target.vmid } : {}),
          ...(rule.target.node ? { node: rule.target.node } : {}),
          ...(vmTags ? { tags: vmTags } : {}),
          ruleId: rule.id,
        },
        now,
      );
    // ALM-D — la sourdine du tick est mémorisée pour l'overlay vivant (K5).
    mutedByRule.set(rule.id, muted);

    // R1 (ALM-A.1) — RENVOI DIFFÉRÉ : une trame dont l'envoi a échoué est
    // renvoyée TELLE QUELLE au tick échu (backoff 15 s → 5 min max) jusqu'au
    // succès. Pas de nouvel événement (ni timeline, ni webhook, ni transition).
    // L'évaluation normale continue ensuite : une nouvelle transition
    // (alarme/récup) remplace la trame en attente. Sourdine R7b : reportée.
    if (rule.pendingResend && now >= rule.pendingResend.nextAt && !muted) {
      const pr = rule.pendingResend;
      outbox.push({
        ruleId: rule.id,
        destination,
        frame: pr.frame,
        kind: 'resend',
        onResult: (send) => {
          if (send.ok) {
            this.store.updateRule(rule.id, { pendingResend: null, lastSendState: 'ok', lastSendMessage: send.message, lastSendAt: Date.now() });
            this.logger.info(`alarm : RENVOI « ${rule.name} » réussi après ${pr.attempts} tentative(s) — trame retransmise au central`);
          } else {
            const attempts = pr.attempts + 1;
            const delay = resendDelayMs(attempts);
            this.store.updateRule(rule.id, {
              pendingResend: { frame: pr.frame, attempts, nextAt: now + delay },
              lastSendState: 'error',
              lastSendMessage: send.message,
              lastSendAt: Date.now(),
            });
            this.logger.warn(`alarm : RENVOI « ${rule.name} » en échec (${send.message}) — nouvel essai dans ${Math.round(delay / 1000)} s`);
          }
        },
      });
    }

    let value: number | null = null;
    /**
     * R5 (ALM-B.3) — nom de la VM TROUVÉE quand le vmid cible une autre VM
     * que celle memorisée à la création (empreinte ≠ nom) → état Inconnu
     * immédiat `target-replaced` (pas de noDataSeconds).
     */
    let replacedName: string | null = null;
    // Seuils EFFECTIFS (GitHub #4) : pour sensor_temp_c, le seuil perso ≤
    // firmware prime sur le seuil de la règle (repli si aucun seuil défini).
    let threshold = rule.threshold;
    let recoveryThreshold = rule.recoveryThreshold ?? null;
    if (isEventMetric(rule.metric)) {
      // Métrique ÉVÉNEMENTIELLE (piste A3, GitHub #47) : valeur dérivée
      // d'événements PVE (tâches, réplication) ou de constats d'audit (drift
      // d'horloge) — pas le snapshot poller. Sémantique fire-once/clear-once
      // par comptage fenêtré (la machine à états existante fait le reste).
      value = await this.eventMetricValue(rule, ep, now);
    } else if (isSensorMetric(rule.metric)) {
      // Métrique capteur : source InfluxDB raw (node-sensors), PAS le snapshot
      // poller — la règle fonctionne même si l'endpoint PVE est down.
      if (sensorData) value = sensorMetricValue(rule.metric, rule.target, sensorData);
      const t = resolveSensorThresholds(rule.metric, rule.target, sensorData, this.sensorThresholds?.() ?? {}, rule);
      threshold = t.threshold;
      recoveryThreshold = t.recoveryThreshold;
    } else if (isCephMetric(rule.metric)) {
      // Point B (issue GitHub #8) — métrique Ceph : source InfluxDB raw (tables
      // ceph_*), PAS le snapshot poller. Pas de seuil effectif externe (contrairement
      // à sensor_temp_c) — le seuil de la règle prime.
      const cd = cephByEndpoint.get(rule.target.endpointId);
      if (cd) value = cephMetricValue(rule.metric, rule.target, cd);
    } else if (!snap) {
      // Endpoint indisponible → pas d'échantillon ce tick — R4 (ALM-B.1) : la
      // raison sera « endpoint-down » (plus de return nu : l'absence de donnée
      // est signalée, pas silencieuse).
    } else if (rule.target.kind === 'vm') {
      const vm = snap.vms.find((v) => v.vmid === rule.target.vmid);
      if (vm) {
        if (rule.targetFingerprint == null) {
          // R5 (ALM-B.3) — règle HÉRITÉE (empreinte non mémorisée) : on
          // l'apprend au premier tick (migration tolérante, SANS alerte) puis
          // on évalue normalement.
          this.store.updateRule(rule.id, { targetFingerprint: vm.name });
          this.logger.info(`alarm : empreinte R5 mémorisée pour « ${rule.name} » (VM #${vm.vmid} = « ${vm.name} »)`);
          value = vmMetricValue(rule.metric, vm);
        } else if (vm.name !== rule.targetFingerprint) {
          // R5 (ALM-B.3) — VM REMPLACÉE : le vmid a été réattribué à une
          // AUTRE VM (nom ≠ empreinte). Pas d'échantillon → état Inconnu
          // IMMÉDIAT (raison `target-replaced`, voir le chemin null plus bas).
          replacedName = vm.name;
        } else {
          value = vmMetricValue(rule.metric, vm);
        }
      }
    } else if (rule.target.kind === 'node') {
      const node = snap.nodes.find((n) => n.node === rule.target.node);
      if (node) value = nodeMetricValue(rule.metric, node);
    } else {
      // cluster (quorum) : échantillon depuis le snapshot cluster de l'endpoint.
      // `api_latency_ms` (G5, GitHub #55) : latence du poll endpoint (mur du
      // Promise.all des appels API) — passée en 3e argument.
      value = clusterMetricValue(rule.metric, snap.cluster, ep.apiLatencyMs);
    }

    const buf = this.buffers.get(rule.id) ?? [];
    if (value !== null) {
      buf.push({ t: now, value });
      const horizon = Math.max(SAMPLE_HORIZON_MS, rule.confirmSeconds * 1000 + 300_000);
      while (buf.length > 0 && buf[0].t < now - horizon) buf.shift();
      this.buffers.set(rule.id, buf);
      // ALM-D — colonne « valeur actuelle » : dernière valeur échantillonnée,
      // écrite UNIQUEMENT si elle change (≤ 1 écriture runtime par règle et
      // par tick). Échantillonné même en sourdine (R7b) — la colonne reflète
      // le réel ; seule la trame NSCA est suspendue.
      if (value !== rule.lastValue) this.store.updateRule(rule.id, { lastValue: value });
      // 63 lot 2b (ALM-G V2) — ring d'échantillons PERSISTÉS (1 point/minute,
      // 500 conservés ≈ 8 h) : la preuve visible de la valeur récente. Écrit
      // au plus 1×/minute/rège (seedé depuis le runtime au démarrage).
      const ring = this.sampleRings.get(rule.id) ?? (rule.samples ?? []).slice(-SAMPLE_RING_MAX);
      const bucket = Math.floor(now / 60_000) * 60_000;
      const last = ring[ring.length - 1];
      if (last == null || last.t < bucket) {
        ring.push({ t: bucket, v: value });
        while (ring.length > SAMPLE_RING_MAX) ring.shift();
        this.sampleRings.set(rule.id, ring);
        this.store.updateRule(rule.id, { samples: ring });
      } else {
        this.sampleRings.set(rule.id, ring);
      }
    }

    // R7b (ALM-C) — règle en sourdine (fenêtre de maintenance) : on s'arrête
    // ici (aucune trame — transition « pas de donnée », alarme, récupération,
    // heartbeat d'état ni heartbeat OK). Les échantillons sont déjà tamponnés.
    if (muted) return;

    // ── R4 (ALM-B.1, plan 17) — PAS DE DONNÉE JUSTIFIÉ ─────────────────────
    // Pas d'échantillon ce tick : l'absence de donnée n'est JAMAIS silencieuse.
    // Au-delà de `noDataSeconds` sans échantillon → transition vers l'état
    // « pas de donnée » (trame code 3, ou code 2 si noDataState='crit') avec la
    // RAISON (target-missing / endpoint-down / source-silent /
    // metric-unavailable). `keep` = état figé (comportement historique).
    // Retour de donnée → réévaluation normale (voir `wasNoData` plus bas).
    const wasNoData = rule.lastUnknownReason != null;
    if (value === null) {
      const since = this.noDataSince.get(rule.id) ?? now;
      this.noDataSince.set(rule.id, since);
      const ndSeconds = rule.noDataSeconds ?? NO_DATA_SECONDS_DEFAULT;
      const ndState = rule.noDataState ?? 'unknown';
      // R5 (ALM-B.3) : une VM REMPLACÉE bascule IMMÉDIATEMENT (pas de délai
      // noDataSeconds — l'identité est fausse dès le premier tick).
      const immediate = replacedName !== null;
      if (ndState !== 'keep' && !wasNoData && (immediate || (ndSeconds > 0 && now - since >= ndSeconds * 1000))) {
        const reason: NoDataReason = immediate ? 'target-replaced' : this.noDataReason(rule, ep, sensorData);
        const effSeverity: AlarmSeverity = ndState === 'crit' && !immediate ? 'crit' : 'unknown';
        const silentFor = Math.round((now - since) / 1000);
        const output = immediate
          ? `CIBLE REMPLACÉE — ${rule.name} : la VM #${rule.target.vmid} a changé (attendu : « ${rule.targetFingerprint} », trouvé : « ${replacedName} »)`
          : `PAS DE DONNÉE — ${rule.name} : ${rule.metric} — ${noDataReasonLabel(reason)} (${silentFor} s, seuil ${ndSeconds} s)`;
        const frame = buildNscaFrame(rule.centreonHost, rule.centreonService, nscaReturnCode(effSeverity), output);
        const fromState = rule.currentState;
        // Transition CONSOMMÉE immédiatement (même sémantique que l'alarme, R2) :
        // store ici, statut d'envoi + renvoi différé éventuel par l'onResult.
        this.store.updateRule(rule.id, {
          currentState: effSeverity,
          lastOutput: output,
          lastUnknownReason: reason,
          lastSampleAt: this.lastSampleSeen.get(rule.id) ?? null,
          // ALM-D — « depuis quand » : horodatage de la bascule.
          stateChangedAt: now,
        });
        // 63 lot 2b (ALM-G V2) — compteur « pas de donnée » 24 h (inconnu ≠ ok).
        this.bumpHealth('nodata');
        this.stateLastSend.set(rule.id, now); // le heartbeat d'état re-annoncera ce code
        outbox.push({
          ruleId: rule.id,
          destination,
          frame,
          kind: 'transition',
          onResult: (send) => {
            this.store.updateRule(rule.id, {
              lastSendState: send.ok ? 'ok' : 'error',
              lastSendMessage: send.message,
              lastSendAt: Date.now(),
              pendingResend: send.ok ? null : { frame, attempts: 1, nextAt: now + resendDelayMs(1) },
            });
            this.logger.warn(`alarm : PAS DE DONNÉE « ${rule.name} » → ${rule.centreonHost}/${rule.centreonService} code ${nscaReturnCode(effSeverity)} (${send.ok ? 'envoyée' : 'ÉCHEC : ' + send.message}) — ${reason}`);
            // Timeline unifiée (piste C1) — transition RÉELLE archivée (R4).
            this.timeline?.append({
              t: now,
              kind: 'alarm',
              ruleId: rule.id,
              ruleName: rule.name,
              metric: rule.metric,
              targetKind: rule.target.kind,
              endpointId: rule.target.endpointId,
              ...(rule.target.vmid !== undefined ? { vmid: rule.target.vmid } : {}),
              ...(rule.target.node ? { node: rule.target.node } : {}),
              label: rule.target.label,
              from: fromState,
              to: effSeverity,
              value: null,
              threshold,
            });
            // Fan-out webhook (piste A1) — l'état « pas de donnée » mérite une
            // notification (fire-and-forget, kind 'alarm', valeur null).
            this.fanout(rule, 'alarm', output, null, threshold, now);
          },
        });
      }
      // Un état « pas de donnée » persistant est re-annoncé par le heartbeat
      // d'état (R1) comme une alarme — le central Centreon reste juste.
      if (wasNoData) this.maybeStateHeartbeat(rule, destination, cfg, rule.currentState, now, outbox, nscaPerfdata(rule.metric, rule.lastValue ?? null, rule.warnThreshold ?? null, threshold));
      return;
    }
    this.noDataSince.delete(rule.id);
    this.lastSampleSeen.set(rule.id, now);

    const { trigger, recover, value: latest } = evaluateAlarmHysteresis(
      rule.operator,
      threshold,
      recoveryThreshold,
      rule.confirmSeconds,
      buf,
      now,
    );
    if (latest === null) return; // aucune donnée connue → aucune transition
    // Retour de noData : seule une valeur réellement du côté sûr autorise une
    // récupération. `wasNoData` ne doit jamais masquer une violation en cours
    // de confirmation ou une zone morte d'hystérésis.
    const safeForOk = !conditionMet(rule.operator, rule.warnThreshold ?? recoveryThreshold ?? threshold, latest);

    // Suivi local de l'état : `rule` est une copie (listRules), le store est
    // mis à jour ici (transition) et par les onResult (statut d'envoi) — on
    // suit l'état post-transition pour les heartbeats.
    let state: AlarmRule['currentState'] = rule.currentState;
    let lastOkSendAt = rule.lastOkSendAt ?? 0;

    // ── ALM-E (plan 47) — RÈGLE DEUX NIVEAUX (`warnThreshold`) : machine
    // d'états dédiée (D2). Les règles MONO-NIVEAUX (sans `warnThreshold`)
    // gardent la chaîne historique ci-dessous INTACTE.
    // Entrées ok→warn / ok→crit soumises à `confirmSeconds` (hystérésis PAR
    // palier) ; escalade warn→crit IMMÉDIATE (condition brute) ; sortie du
    // palier CRIT via `recoveryThreshold` (dé-escalade vers warn si la valeur
    // reste au-dessus du warn) ; warn→ok en direct (durée minimale de firing
    // conservée — anti-boucle). Retour d'un état « pas de donnée » : entrée
    // évaluée comme depuis « ok ».
    if (rule.warnThreshold != null) {
      const warnT = rule.warnThreshold;
      const warnH = evaluateAlarmHysteresis(rule.operator, warnT, null, rule.confirmSeconds, buf, now);
      const st = wasNoData ? 'ok' : rule.currentState;
      const hit = twoTierSeverity(rule.operator, threshold, warnT, latest);
      let target: 'crit' | 'warn' | 'ok' | null = null;
      if (wasNoData && safeForOk && warnH.recover) target = 'ok';
      else if (st === 'ok') {
        if (trigger) target = 'crit';
        else if (warnH.trigger) target = 'warn';
      } else if (st === 'warn') {
        if (hit === 'crit') target = 'crit';
        else if (warnH.recover && this.minFiringElapsed(rule, now)) target = 'ok';
      } else if (st === 'crit') {
        if (recover && this.minFiringElapsed(rule, now)) target = hit === 'warn' ? 'warn' : 'ok';
      }
      if (target != null && (target !== rule.currentState || wasNoData)) {
        // Palier cible hors récupération (null = récupération) — typage fanout.
        const nextTier: 'warn' | 'crit' | null = target === 'ok' ? null : target;
        const isRecovery = nextTier == null;
        const output = isRecovery
          ? `Récupération — ${renderOutput(rule.messageTemplate, { vm: rule.target.label, metric: rule.metric, value: latest, threshold })}`
          : renderOutput(rule.messageTemplate, { vm: rule.target.label, metric: rule.metric, value: latest, threshold });
        // ALM-E D3 — perfdata BRUTE sur toute trame de service (gate labo).
        const frame = buildNscaFrame(rule.centreonHost, rule.centreonService, nscaReturnCode(target), output, nscaPerfdata(rule.metric, latest, warnT, threshold));
        const fromState = rule.currentState;
        const nextState: AlarmRule['currentState'] = target;
        this.store.updateRule(rule.id, {
          currentState: nextState,
          ...(isRecovery ? { lastOkSendAt: now, acknowledgedAt: null, acknowledgedBy: null } : { lastAlarmAt: now }),
          lastOutput: output,
          lastUnknownReason: null,
          stateChangedAt: now,
        });
        state = nextState;
        if (isRecovery) {
          lastOkSendAt = now;
          this.stateLastSend.delete(rule.id); // plus en alarme → plus de heartbeat d'état
        } else {
          this.stateLastSend.set(rule.id, now);
        }
        outbox.push({
          ruleId: rule.id,
          destination,
          frame,
          kind: 'transition',
          onResult: (send) => {
            this.store.updateRule(rule.id, {
              lastSendState: send.ok ? 'ok' : 'error',
              lastSendMessage: send.message,
              lastSendAt: Date.now(),
              pendingResend: send.ok ? null : { frame, attempts: 1, nextAt: now + resendDelayMs(1) },
            });
            this.logger.info(
              `alarm : ${isRecovery ? 'RÉCUP' : `PALIER ${target.toUpperCase()}`} « ${rule.name} » → ${rule.centreonHost}/${rule.centreonService} (${send.ok ? 'envoyée' : 'ÉCHEC : ' + send.message})`,
            );
            this.timeline?.append({
              t: now,
              kind: 'alarm',
              ruleId: rule.id,
              ruleName: rule.name,
              metric: rule.metric,
              targetKind: rule.target.kind,
              endpointId: rule.target.endpointId,
              ...(rule.target.vmid !== undefined ? { vmid: rule.target.vmid } : {}),
              ...(rule.target.node ? { node: rule.target.node } : {}),
              label: rule.target.label,
              from: fromState,
              to: target,
              value: latest,
              threshold,
            });
            // Sévérité DYNAMIQUE (palier évalué) — pas la sévérité figée.
            // Récupération : sévérité absente (historique — le kind porte l'info).
            this.fanout(rule, isRecovery ? 'recovery' : 'alarm', output, latest, threshold, now, nextTier ?? undefined);
          },
        });
      }
      // Heartbeats deux niveaux (perfdata) — même logique que ci-dessous.
      const hb = cfg.okHeartbeatSeconds;
      if (hb > 0 && state === 'ok' && now - lastOkSendAt >= hb * 1000) {
        const output = `OK — ${rule.name} : ${rule.metric}=${latest} (seuil ${rule.operator}${threshold}) — heartbeat Prox4u`;
        const frame = buildNscaFrame(rule.centreonHost, rule.centreonService, 0, output, nscaPerfdata(rule.metric, latest, warnT, threshold));
        outbox.push({
          ruleId: rule.id,
          destination,
          frame,
          kind: 'heartbeat-ok',
          onResult: (send) => {
            this.store.updateRule(rule.id, {
              lastOkSendAt: now,
              lastOutput: output,
              lastSendState: send.ok ? 'ok' : 'error',
              lastSendMessage: send.message,
              lastSendAt: Date.now(),
              pendingResend: send.ok ? null : { frame, attempts: 1, nextAt: now + resendDelayMs(1) },
            });
            this.logger.info(`alarm : OK heartbeat « ${rule.name} » → ${rule.centreonHost}/${rule.centreonService} (${send.ok ? 'envoyée' : 'ÉCHEC : ' + send.message})`);
          },
        });
      }
      this.maybeStateHeartbeat(rule, destination, cfg, state, now, outbox, nscaPerfdata(rule.metric, rule.lastValue ?? latest, warnT, threshold));
      return;
    }

    if (trigger && (rule.currentState === 'ok' || wasNoData)) {
      // --- ALARME : ok (ou retour d'un état « pas de donnée ») → firing ---
      const output = renderOutput(rule.messageTemplate, {
        vm: rule.target.label,
        metric: rule.metric,
        value: latest,
        threshold,
      });
      const frame = buildNscaFrame(
        rule.centreonHost,
        rule.centreonService,
        nscaReturnCode(rule.severity),
        output,
        // ALM-E (plan 47, D3) — perfdata brute (trame service).
        nscaPerfdata(rule.metric, latest, rule.warnThreshold ?? null, threshold),
      );
      // La transition est CONSOMMÉE immédiatement (état basculé avant l'envoi
      // — sémantique historique conservée, R2) : le store est mis à jour ici,
      // le statut d'envoi + le renvoi différé éventuel par l'onResult.
      const fromState = rule.currentState;
      const nextState: AlarmRule['currentState'] = rule.severity;
      this.store.updateRule(rule.id, {
        currentState: nextState,
        lastAlarmAt: now,
        lastOutput: output,
        // R4 : la règle a de la donnée — l'état « pas de donnée » est levé.
        lastUnknownReason: null,
        // ALM-D — « depuis quand » : horodatage de la bascule.
        stateChangedAt: now,
      });
      state = nextState;
      // R1 : la transition porte la trame d'alarme → le heartbeat d'état ne la
      // renverra qu'après stateHeartbeatSeconds (pas de doublon).
      this.stateLastSend.set(rule.id, now);
      outbox.push({
        ruleId: rule.id,
        destination,
        frame,
        kind: 'transition',
        onResult: (send) => {
          this.store.updateRule(rule.id, {
            lastSendState: send.ok ? 'ok' : 'error',
            lastSendMessage: send.message,
            lastSendAt: Date.now(),
            // R1 (ALM-A.1) : échec → la MÊME trame est renvoyée au tick échu.
            pendingResend: send.ok ? null : { frame, attempts: 1, nextAt: now + resendDelayMs(1) },
          });
          this.logger.info(`alarm : ALARME « ${rule.name} » → ${rule.centreonHost}/${rule.centreonService} (${send.ok ? 'envoyée' : 'ÉCHEC : ' + send.message})`);
          // Timeline unifiée (piste C1, GitHub #49) — transition RÉELLE archivée
          // même si send_nsca échoue (cohérent avec le store).
          this.timeline?.append({
            t: now,
            kind: 'alarm',
            ruleId: rule.id,
            ruleName: rule.name,
            metric: rule.metric,
            targetKind: rule.target.kind,
            endpointId: rule.target.endpointId,
            ...(rule.target.vmid !== undefined ? { vmid: rule.target.vmid } : {}),
            ...(rule.target.node ? { node: rule.target.node } : {}),
            label: rule.target.label,
            from: fromState,
            to: nextState,
            value: latest,
            threshold,
          });
          // Fan-out webhook (piste A1) — fire-and-forget, 1× par transition.
          this.fanout(rule, 'alarm', output, latest, threshold, now);
        },
      });
    } else if (recover && rule.currentState !== 'ok' && (wasNoData || this.minFiringElapsed(rule, now))) {
      // --- RÉCUPÉRATION : firing (ou retour d'un état « pas de donnée ») → ok
      // (toujours code 0) + AUTO-RÉSOLUTION (l'alarme se ferme → l'ack est
      // réinitialisé). La durée minimale de firing (suppressSeconds) casse la
      // boucle alarme→récup→alarme — SANS objet pour un retour de donnée
      // (l'état « pas de donnée » n'est pas une alarme : on normalise tout de
      // suite, R4).
      const output = `Récupération — ${renderOutput(rule.messageTemplate, {
        vm: rule.target.label,
        metric: rule.metric,
        value: latest,
        threshold,
      })}${wasNoData ? ' (état « pas de donnée » levé — évaluation normale reprise)' : ''}`;
      const frame = buildNscaFrame(
        rule.centreonHost,
        rule.centreonService,
        0,
        output,
        nscaPerfdata(rule.metric, latest, rule.warnThreshold ?? null, threshold),
      );
      const fromState = rule.currentState;
      this.store.updateRule(rule.id, {
        currentState: 'ok',
        // La trame de récupération EST une trame OK → pose le heartbeat.
        lastOkSendAt: now,
        lastOutput: output,
        // Auto-résolution : l'ack est réinitialisé.
        acknowledgedAt: null,
        acknowledgedBy: null,
        // R4 : l'état « pas de donnée » est levé.
        lastUnknownReason: null,
        // ALM-D — « depuis quand » : horodatage de la bascule.
        stateChangedAt: now,
      });
      state = 'ok';
      lastOkSendAt = now;
      this.stateLastSend.delete(rule.id); // plus en alarme → plus de heartbeat d'état
      outbox.push({
        ruleId: rule.id,
        destination,
        frame,
        kind: 'transition',
        onResult: (send) => {
          this.store.updateRule(rule.id, {
            lastSendState: send.ok ? 'ok' : 'error',
            lastSendMessage: send.message,
            lastSendAt: Date.now(),
            pendingResend: send.ok ? null : { frame, attempts: 1, nextAt: now + resendDelayMs(1) },
          });
          this.logger.info(`alarm : RÉCUP « ${rule.name} » → ${rule.centreonHost}/${rule.centreonService} (${send.ok ? 'envoyée' : 'ÉCHEC : ' + send.message})`);
          this.timeline?.append({
            t: now,
            kind: 'alarm',
            ruleId: rule.id,
            ruleName: rule.name,
            metric: rule.metric,
            targetKind: rule.target.kind,
            endpointId: rule.target.endpointId,
            ...(rule.target.vmid !== undefined ? { vmid: rule.target.vmid } : {}),
            ...(rule.target.node ? { node: rule.target.node } : {}),
            label: rule.target.label,
            from: fromState,
            to: 'ok',
            value: latest,
            threshold,
          });
          // Fan-out webhook (piste A1) — la récupération part aussi vers les canaux.
          this.fanout(rule, 'recovery', output, latest, threshold, now);
        },
      });
    }

    // --- HEARTBEAT OK : règle saine (état ok) + intervalle écoulé → trame OK
    // périodique. Jamais envoyé si state ≠ 'ok' (ne masque pas une alerte en
    // cours). Sort le service de `Pending` et le garde à jour (services volatiles).
    const hb = cfg.okHeartbeatSeconds;
    if (hb > 0 && state === 'ok' && now - lastOkSendAt >= hb * 1000) {
      const output = `OK — ${rule.name} : ${rule.metric}=${latest} (seuil ${rule.operator}${threshold}) — heartbeat Prox4u`;
      const frame = buildNscaFrame(
        rule.centreonHost,
        rule.centreonService,
        0,
        output,
        nscaPerfdata(rule.metric, latest, rule.warnThreshold ?? null, threshold),
      );
      outbox.push({
        ruleId: rule.id,
        destination,
        frame,
        kind: 'heartbeat-ok',
        onResult: (send) => {
          this.store.updateRule(rule.id, {
            lastOkSendAt: now,
            lastOutput: output,
            lastSendState: send.ok ? 'ok' : 'error',
            lastSendMessage: send.message,
            lastSendAt: Date.now(),
            // R1 (ALM-A.1) : un heartbeat OK en échec est renvoyé tel quel.
            pendingResend: send.ok ? null : { frame, attempts: 1, nextAt: now + resendDelayMs(1) },
          });
          this.logger.info(`alarm : OK heartbeat « ${rule.name} » → ${rule.centreonHost}/${rule.centreonService} (${send.ok ? 'envoyée' : 'ÉCHEC : ' + send.message})`);
        },
      });
    }

    // --- HEARTBEAT D'ÉTAT (R1.2, ALM-A.1) : règle EN ALARME → renvoi
    // périodique de sa DERNIÈRE trame d'alarme (code sévérité) — le central
    // Centreon reste juste même après son propre redémarrage ou une trame
    // perdue. Défaut = okHeartbeatSeconds (normalisé store) ; 0 = off.
    // Jamais de nouvel événement (ni timeline, ni webhook). Suspendu tant qu'un
    // renvoi différé est en attente (il porte la même trame — pas de doublon).
    // R4 (ALM-B.1) : la même mécanique re-annonce l'état « pas de donnée »
    // (code 3 / 2) — voir l'appel sur le chemin null plus haut.
    this.maybeStateHeartbeat(rule, destination, cfg, state, now, outbox, nscaPerfdata(rule.metric, latest, rule.warnThreshold ?? null, threshold));
  }

  /**
   * R1.2 / R4 — heartbeat d'état : renvoi périodique de la DERNIÈRE trame
   * (alarme firing OU état « pas de donnée ») tant que la règle n'est pas saine.
   * L'intervalle est armé QUEL QUE SOIT le résultat : en cas d'échec, c'est le
   * renvoi différé (backoff R1) qui reprend la main.
   */
  private maybeStateHeartbeat(
    rule: AlarmRule,
    destination: string,
    cfg: CentreonConfig,
    state: AlarmRule['currentState'],
    now: number,
    outbox: OutboxFrame[],
    // ALM-E (plan 47, D3) — perfdata brute re-ajoutée au renvoi d'état.
    perfdata?: string | null,
  ): void {
    const shb = cfg.stateHeartbeatSeconds ?? cfg.okHeartbeatSeconds;
    if (shb <= 0 || state === 'ok' || rule.pendingResend) return;
    const last = this.stateLastSend.get(rule.id) ?? 0;
    if (now - last < shb * 1000) return;
    const output = rule.lastOutput || `${rule.name} : ${rule.metric} — heartbeat d'état Prox4u`;
    const frame = buildNscaFrame(rule.centreonHost, rule.centreonService, nscaReturnCode(state), output, perfdata);
    this.stateLastSend.set(rule.id, now);
    outbox.push({
      ruleId: rule.id,
      destination,
      frame,
      kind: 'heartbeat-state',
      onResult: (send) => {
        this.store.updateRule(rule.id, {
          lastOutput: output,
          lastSendState: send.ok ? 'ok' : 'error',
          lastSendMessage: send.message,
          lastSendAt: Date.now(),
          pendingResend: send.ok ? null : { frame, attempts: 1, nextAt: now + resendDelayMs(1) },
        });
        this.logger.info(`alarm : heartbeat d'état « ${rule.name} » → ${rule.centreonHost}/${rule.centreonService} code ${nscaReturnCode(state)} (${send.ok ? 'envoyée' : 'ÉCHEC : ' + send.message})`);
      },
    });
  }

  /**
   * VALEUR D'UNE MÉTRIQUE ÉVÉNEMENTIELLE (piste A3, GitHub #47 ; piste B1,
   * GitHub #48 pour `backup_age`/`backup_coverage`) — sémantique
   * fire-once/clear-once :
   *
   * - `task_failed` (vm / nœud) : nb de tâches PVE EN ÉCHEC de la cible
   *   (endtime + status ≠ 'OK') sur la fenêtre figée 1 h — fetch complet
   *   (PVE 9.1 sans paramètres), cache poller 60 s ;
   * - `replication_stale` (nœud) : âge effectif max (heures) des jobs de
   *   réplication du nœud (sentinelle si job en échec / jamais exécuté) —
   *   cache poller 5 min partagé avec l'audit ;
   * - `clock_drift` (nœud) : dérive (s) du constat d'audit
   *   `system.time_synchronisation` — ZÉRO fetch (snapshot déjà en main) ;
   * - `backup_age` (vm) : âge (h) du dernier fichier de backup (sentinelle
   *   « jamais backupé ») — cache poller 15 min ;
   * - `backup_coverage` (nœud / cluster) : nb de guests SANS fichier de
   *   backup sur la cible (templates exclus) — même cache 15 min.
   *
   * Endpoint indisponible (pas de snapshot) OU données backups indisponibles
   * (`null` poller) → null : PAS d'échantillon (pas de fausse récupération
   * pendant une panne API, pas de fausse alarme sur datastore illisible).
   * Erreur → null + log.
   */
  private async eventMetricValue(rule: AlarmRule, ep: EndpointSnapshot | undefined, now: number): Promise<number | null> {
    // INF-E (plan 54 — D9) : `influx_backup_age_hours` est une métrique
    // serveur-GLOBALE (les sauvegardes InfluxDB ne dépendent PAS d'un endpoint
    // PVE) — échantillonnée MÊME endpoint down (pas de snapshot requis), cible
    // cluster uniquement (valeur identique pour toute cible cluster — D9).
    // null = planificateur désactivé ou jamais de réussite (état noData).
    if (rule.metric === 'influx_backup_age_hours') {
      // INF-G (plan 56) : accepted sous `cluster` (règle D9 historique) ET
      // `influx` (kind dédié — Q1 plan 56).
      if (rule.target.kind !== 'cluster' && rule.target.kind !== 'influx') return null;
      try {
        return this.poller.getInfluxBackupAgeHours(now);
      } catch (err) {
        this.logger.warn(`alarm-engine : métrique « ${rule.metric} » indisponible (${(err as Error).message})`);
        return null;
      }
    }
    // INF-G (plan 56 — D2) : retard de consolidation + silence de la source —
    // métriques serveur-GLOBALES, cible `influx` uniquement (Q1) ; null = noData.
    if (rule.metric === 'influx_consolidation_lag_min') {
      if (rule.target.kind !== 'influx') return null;
      try {
        return this.poller.getInfluxConsolidationLagMin();
      } catch (err) {
        this.logger.warn(`alarm-engine : métrique « ${rule.metric} » indisponible (${(err as Error).message})`);
        return null;
      }
    }
    if (rule.metric === 'influx_source_silent') {
      if (rule.target.kind !== 'influx') return null;
      try {
        return await this.poller.getInfluxSourceSilentMin(now);
      } catch (err) {
        this.logger.warn(`alarm-engine : métrique « ${rule.metric} » indisponible (${(err as Error).message})`);
        return null;
      }
    }
    // 6.2 BKP-A (plan 57) — serveurs PBS supervisés : cible `pbs` uniquement,
    // serverId requis ; AVANT le garde `ep.snapshot` (endpointId vide pour
    // pbs). null = collecte en erreur / serveur absent (noData).
    if (
      rule.metric === 'pbs_backup_age_hours' ||
      rule.metric === 'pbs_job_failures' ||
      rule.metric === 'pbs_datastore_maintenance'
    ) {
      if (rule.target.kind !== 'pbs' || !rule.target.serverId) return null;
      try {
        const servers = await this.poller.getPbsServers();
        const s = servers.find((x) => x.id === rule.target.serverId);
        if (!s || s.error != null) return null;
        if (rule.metric === 'pbs_backup_age_hours') return pbsSummary(s, Math.floor(now / 1000)).oldestAgeHours;
        if (rule.metric === 'pbs_job_failures') {
      return s.jobs.filter((j) => !j.disabled && j.lastRunState != null && j.lastRunState !== 'OK').length;
        }
        return s.datastores.filter((d) => d.maintenanceMode != null).length;
      } catch (err) {
        this.logger.warn(`alarm-engine : métrique « ${rule.metric} » indisponible (${(err as Error).message})`);
        return null;
      }
    }
    // 6.1 ALM-F (plan 57 F2) — groupe : agrégat des états membres.
    // group_alarm_count = membres en warn/crit ; null = groupe absent ou
    // groupId manquant (noData — jamais de faux 0).
    // 6.6 ALM-G (plan 57) — santé du moteur : compteurs 24 h (jour + veille),
    // valeurs GLOBALES identiques pour toute cible cluster (motif D9/influx).
    if (rule.metric === 'alarm_send_failures_24h' || rule.metric === 'alarm_flaps_24h' || rule.metric === 'alarm_nodata_24h') {
      if (rule.target.kind !== 'cluster') return null;
      const h = this.getEngineHealth24h();
      if (rule.metric === 'alarm_send_failures_24h') return h.sendFailures;
      if (rule.metric === 'alarm_flaps_24h') return h.flaps;
      return h.nodata;
    }
    if (rule.metric === 'group_alarm_count') {
      if (rule.target.kind !== 'group' || !rule.target.groupId) return null;
      const group = this.store.groupById(rule.target.groupId);
      if (!group) return null;
      const states = new Map(this.store.listRules().map((r) => [r.id, r.currentState]));
      return group.ruleIds.filter((id) => states.get(id) === 'warn' || states.get(id) === 'crit').length;
    }
    if (!ep?.snapshot) return null; // endpoint indisponible → pas d'échantillon
    try {
      switch (rule.metric) {
        case 'task_failed': {
          const tasks = await this.poller.getEndpointTasks(rule.target.endpointId);
          return filterFailedTasks(tasks, rule.target, now, TASK_LOOKBACK_MS);
        }
        case 'task_failed_window': {
          // C2 (GitHub #53) : vue cluster 24 h — cible nœud = tâches du nœud,
          // cible cluster = toutes les tâches du endpoint.
          const tasks = await this.poller.getEndpointTasks(rule.target.endpointId);
          return failedTaskCount(tasks, now, TASK_WINDOW_LOOKBACK_MS, rule.target.kind === 'node' ? rule.target.node : undefined);
        }
        case 'replication_stale': {
          if (rule.target.kind !== 'node') return null;
          const reps = await this.poller.getEndpointReplications(rule.target.endpointId);
          return replicationStaleValue(reps, rule.target.node ?? '');
        }
        case 'clock_drift': {
          if (rule.target.kind !== 'node') return null;
          return clockDriftValue(ep.snapshot.audit.findings, rule.target.node ?? '');
        }
        case 'backup_age': {
          if (rule.target.kind !== 'vm') return null;
          const data = await this.poller.getEndpointBackups(rule.target.endpointId);
          if (!data) return null; // collecte impossible → pas d'échantillon
          return backupAgeValue(data.states, rule.target.vmid ?? -1, now);
        }
        case 'backup_coverage': {
          const data = await this.poller.getEndpointBackups(rule.target.endpointId);
          if (!data) return null;
          return backupCoverageValue(data.states, rule.target.kind === 'node' ? (rule.target.node ?? '') : null);
        }
        case 'config_drift': {
          // Dérive de configuration (piste D1, GitHub #50) : nb d'écarts vs
          // baseline du dernier snapshot. Cible nœud = diffs de config VM
          // attribués au nœud (les diffs hors VM ne comptent qu'au cluster).
          // DRF-E2 (plan 52 — D10) : les écarts MARQUÉS « planifié » (fenêtre
          // de maintenance active au moment où l'écart est apparu — périmètre
          // endpoint, effet drift:'planned') ne comptent PAS (changement
          // planifié = pas d'alarme). Non-régression : sans fenêtre, aucun
          // écart n'est marqué → décompte identique.
          const drift = this.poller.getEndpointDrift(
            rule.target.endpointId,
            rule.target.kind === 'node' ? rule.target.node : undefined,
          );
          return drift.diffs.filter((d) => d.planned !== true).length;
        }
        case 'config_drift_critical': {
          // 6.3 DRF (plan 57) : dont les CRITIQUES uniquement (catégories
          // sécurité + options dc — driftSeverity 'crit'). Les écarts ACCEPTÉS
          // sont appliqués à la baseline (driftApplyToBaseline) → déjà exclus ;
          // les planifiés (fenêtre maintenance) exclus comme config_drift.
          const drift = this.poller.getEndpointDrift(
            rule.target.endpointId,
            rule.target.kind === 'node' ? rule.target.node : undefined,
          );
          return drift.diffs.filter((d) => d.planned !== true && driftSeverity(d.path, d.category) === 'crit').length;
        }
        case 'whatif_critical_exposed': {
          // 6.5 WIF (plan 57) — VMs critiques (facteur ≥ 3) exposées
          // down/protection-lost au scénario panne de nœud (union par vmid).
          // Cible cluster uniquement (valeur par endpoint) ; null = noData.
          if (rule.target.kind !== 'cluster') return null;
          return await this.poller.getWhatIfCriticalExposed(rule.target.endpointId);
        }
        case 'snapshot_age': {
          // Fraîcheur de la COLLECTE prox4u (A3 lot 2, GitHub #66) : âge (s)
          // du dernier snapshot réussi. L'endpoint DOWN fait vieillir la
          // valeur (snapshot = dernier réussi conservé) → l'alerte tombe
          // pendant la panne. Jamais sondé avec succès → guard ci-dessus
          // (ep.snapshot null) → pas d'échantillon (« jamais mesuré » ≠ vide).
          return snapshotAgeValue(ep.snapshot.generatedAt, now);
        }
        case 'restart_loop': {
          // Boucle de redémarrages (A3 lot 2, GitHub #66) par reset d'uptime
          // (vm ou nœud) : uptime en diminution entre deux échantillons =
          // redémarrage ; ≥ 2 resets sur 1 h → 1 (fire-once via la machine à
          // états). Cible cluster → hors périmètre (uptime par cible).
          if (rule.target.kind !== 'vm' && rule.target.kind !== 'node') return null;
          const dash = ep.snapshot;
          let uptimeSec: number | null = null;
          let key: string;
          if (rule.target.kind === 'vm') {
            const vm = dash.vms.find((v) => v.vmid === rule.target.vmid);
            if (!vm) return null;
            uptimeSec = vm.uptimeSec;
            key = `${rule.target.endpointId}|vm|${rule.target.vmid}`;
          } else {
            const node = dash.nodes.find((n) => n.node === rule.target.node);
            if (!node) return null;
            uptimeSec = node.uptimeSec;
            key = `${rule.target.endpointId}|node|${rule.target.node}`;
          }
          if (uptimeSec == null) return null; // uptime inconnu → pas d'échantillon
          const resets = this.uptimeTracker.observe(key, uptimeSec, now);
          return resets >= RESTART_LOOP_MIN_RESETS ? 1 : 0;
        }
        default:
          return null;
      }
    } catch (err) {
      this.logger.warn(`alarm-engine : métrique événementielle « ${rule.metric} » indisponible (${(err as Error).message})`);
      return null;
    }
  }

  /**
   * Webhook fan-out (piste A1, GitHub #46) — construit le snapshot d'événement
   * et délègue au Notifier (fire-and-forget : `void`, le Notifier n'envoie
   * JAMAIS d'exception). Sévérité 'ok' (dérive défensive) → 'unknown'.
   * R4 (ALM-B.1) : `value` peut être null (transition « pas de donnée »).
   */
  private fanout(
    rule: AlarmRule,
    kind: 'alarm' | 'recovery',
    message: string,
    value: number | null,
    threshold: number | null,
    now: number,
    // ALM-E (plan 47) — sévérité DYNAMIQUE (palier deux niveaux évalué) ; absent
    // = sévérité figée de la règle (comportement historique — récupérations).
    severity?: 'warn' | 'crit' | 'unknown',
  ): void {
    if (!this.notifier) return;
    const ev: NotifyEvent = {
      kind,
      ruleId: rule.id,
      ruleName: rule.name,
      targetLabel: rule.target.label,
      metric: rule.metric,
      severity: severity ?? (rule.severity === 'ok' ? 'unknown' : rule.severity),
      value,
      threshold,
      message,
      timestamp: now,
    };
    void this.notifier.fanoutForRule(rule, ev);
  }

  /**
   * R4 (ALM-B.1) — RAISON de l'absence de donnée (calculée à la bascule) :
   * sensor sans données InfluxDB → `source-silent` ; endpoint sans snapshot →
   * `endpoint-down` ; cible absente du snapshot → `target-missing` ; cible
   * présente mais valeur null (VM arrêtée, agent absent, capteur inconnu…) →
   * `metric-unavailable`.
   */
  private noDataReason(rule: AlarmRule, ep: EndpointSnapshot | undefined, sensorData: SensorAlarmData | null): NoDataReason {
    if (isSensorMetric(rule.metric)) return sensorData ? 'metric-unavailable' : 'source-silent';
    const snap = ep?.snapshot;
    if (!snap) return 'endpoint-down';
    if (rule.target.kind === 'vm' && !snap.vms.some((v) => v.vmid === rule.target.vmid)) return 'target-missing';
    if (rule.target.kind === 'node' && !snap.nodes.some((n) => n.node === rule.target.node)) return 'target-missing';
    return 'metric-unavailable';
  }

  /**
   * DURÉE MINIMALE DE FIRING (moteur v2 — GitHub #5) : la règle peut-elle
   * récupérer maintenant ? `suppressSeconds = 0` (défaut) → oui. Sinon, il
   * faut que `now - lastAlarmAt ≥ suppressSeconds` (le timer part de la
   * dernière alarme). `lastAlarmAt` null (défensif) → oui.
   */
  private minFiringElapsed(rule: AlarmRule, now: number): boolean {
    const suppressMs = (rule.suppressSeconds ?? 0) * 1000;
    if (suppressMs <= 0) return true;
    if (rule.lastAlarmAt == null) return true;
    return now - rule.lastAlarmAt >= suppressMs;
  }

  /**
   * PHASE (a) — CHECK HÔTE : pour chaque hôte Centreon provisionné (règles
   * actives), produit la trame `PROCESS_HOST_CHECK_RESULT` périodique
   * (config.hostCheckSeconds) dans l'outbox (R2 : aucun envoi ici). L'état est
   * dérivé du target Proxmox (VM running → UP / stopped → DOWN, nœud online →
   * UP / offline → DOWN, quorum ok → UP / perdu → DOWN). L'intervalle n'est
   * armé QU'À L'ENVOI RÉUSSI (onResult) — un échec est réessayé au tick
   * suivant, un succès espacé comme avant. Log uniquement au changement
   * d'état ou en échec (pas de spam).
   */
  private collectHostCheckFrames(cfg: CentreonConfig, multi: MultiDashboardSnapshot, now: number, outbox: OutboxFrame[]): void {
    const interval = cfg.hostCheckSeconds;
    if (interval <= 0) return;
    // Regroupe par hôte Centreon (1ʳᵉ cible + poller — un hôte est provisionné
    // sur un seul poller). Les hôtes sans nom sont ignorés.
    const hosts = new Map<string, { target: AlarmTarget; pollerId: string }>();
    for (const r of this.store.listRules()) {
      if (!r.active || !r.centreonHost) continue;
      if (!hosts.has(r.centreonHost)) hosts.set(r.centreonHost, { target: r.target, pollerId: r.pollerId });
    }
    for (const [host, { target, pollerId }] of hosts) {
      const last = this.hostLastSend.get(host) ?? 0;
      if (now - last < interval * 1000) continue;
      const { code, output } = this.hostCheckState(multi, target);
      if (code === null) continue; // état inconnu → pas de trame (réessai au tick suivant)
      const poller = this.store.pollerById(pollerId);
      const destination = poller?.ip || cfg.nsca.server;
      const frame = buildNscaHostFrame(host, code, output);
      outbox.push({
        ruleId: pollerId, // identifiant de groupe (pas une règle)
        destination,
        frame,
        kind: 'host-check',
        onResult: (send) => {
          if (send.ok) {
            // Réussite : marque l'envoi (l'échec est réessayé au tick suivant).
            this.hostLastSend.set(host, now);
            const prev = this.hostLastCode.get(host);
            if (prev !== code) {
              this.hostLastCode.set(host, code);
              this.logger.info(`alarm : CHECK HÔTE « ${host} » → code ${code} — ${output}`);
            }
          } else {
            this.logger.warn(`alarm : CHECK HÔTE « ${host} » en échec : ${send.message}`);
          }
        },
      });
    }
  }

  /**
   * PHASE (b) — ENVOI (R2, ALM-A.2 + correctif E2E 2026-12-17) : UNE trame
   * par invocation `send_nsca` (timeout borné `nsca.timeoutSeconds`),
   * parallélisme borné NSCA_FLUSH_CONCURRENCY entre trames et destinations.
   *
   * ⚠ POURQUOI UN LOT DE 1 (repli documenté du plan 16 §A1.2) : le multi-
   * trames stdin (`sendNscaFrames`) est REFUSÉ par le client du labo —
   * nsca-ng-client 1.6 (Debian) envoie TOUT le stdin dans un SEUL résultat :
   * la trame 1ʳᵉ voit son output avaler les trames suivantes (vérifié E2E
   * 2026-12-17 sur le central 26.10 réel : output corrompu + trames perdues,
   * séparateur ETB testé, même résultat). Un serveur NSCA compatible
   * (nsca-ng serveur complet) accepterait le multi-trames, mais sur le parc
   * réel on ne peut pas le garantir → 1 trame/invocation, en parallèle borné
   * (le tick reste ≪ 15 s : ~30 ms/trame LAN ÷ parallélisme).
   *
   * Disjoncteur par destination : NSCA_BREAKER_FAILURES envois consécutifs en
   * échec → suspendue NSCA_BREAKER_SUSPEND_MS ; pendant la suspension, aucune
   * invocation send_nsca — les trames partent en renvoi différé (R1, backoff
   * 15 s → 5 min) jusqu'à levée. Aucun envoi ne se perd : transition
   * consommée + trame en attente.
   */
  private async flushOutbox(cfg: CentreonConfig, outbox: OutboxFrame[], now: number): Promise<void> {
    if (outbox.length === 0) return;
    const timeoutMs = nscaTimeoutMs(cfg.nsca);
    // Destinations déjà suspendues au démarrage du flush → renvoi différé
    // immédiat (pas d'invocation). Les suspensions OUVERTES en cours de flush
    // sont vérifiées trame à trame (les workers(mapLimit) lisent l'état live).
    const pending: OutboxFrame[] = [];
    for (const f of outbox) {
      const until = this.destSuspendUntil.get(f.destination) ?? 0;
      if (now < until) this.deferSuspendedFrame(f);
      else pending.push(f);
    }
    if (pending.length < outbox.length) {
      const byDest = new Map<string, number>();
      for (const f of outbox) {
        if (now < (this.destSuspendUntil.get(f.destination) ?? 0)) byDest.set(f.destination, (byDest.get(f.destination) ?? 0) + 1);
      }
      for (const [dest, n] of byDest) {
        this.logger.warn(`alarm : destination ${dest} SUSPENDUE (disjoncteur, ${Math.round(((this.destSuspendUntil.get(dest) ?? 0) - now) / 1000)} s restants) — ${n} trame(s) en renvoi différé`);
      }
    }
    // UNE trame par invocation, parallélisme borné (trames ET destinations).
    await mapLimit(pending, NSCA_FLUSH_CONCURRENCY, async (f) => {
      // Suspension ouverte pendant le flush (disjoncteur d'une trame précédente)
      // → les trames restantes de la destination basculent en renvoi différé.
      const until = this.destSuspendUntil.get(f.destination) ?? 0;
      if (until > now) { this.deferSuspendedFrame(f); return; }
      let send: NscaSendResult;
      try {
        send = await sendNscaFrames({ ...cfg.nsca, server: f.destination }, [f.frame], path.join(this.dataDir, 'nsca'), timeoutMs);
      } catch (err) {
        send = { ok: false, code: null, message: (err as Error).message };
      }
      if (send.ok) {
        this.destFailures.delete(f.destination);
        this.destSuspendUntil.delete(f.destination);
        f.onResult(send);
      } else {
        // 6.6 ALM-G (plan 57) — compteur santé : échec d'envoi NSCA réel.
        this.bumpHealth('sendFailures');
        const fails = (this.destFailures.get(f.destination) ?? 0) + 1;
        this.destFailures.set(f.destination, fails);
        if (fails >= NSCA_BREAKER_FAILURES) {
          this.destSuspendUntil.set(f.destination, now + NSCA_BREAKER_SUSPEND_MS);
          this.logger.error(`alarm : disjoncteur OUVERT pour ${f.destination} (${fails} envois en échec consécutifs : ${send.message}) — suspendu ${NSCA_BREAKER_SUSPEND_MS / 1000} s`);
        }
        // Échec : l'onResult pose pendingResend (R1) ou réarme le check hôte.
        f.onResult(send);
      }
    });
  }

  /** Trame d'une destination suspendue → renvoi différé direct (R1). */
  private deferSuspendedFrame(f: OutboxFrame): void {
    const rule = this.store.ruleById(f.ruleId);
    if (f.kind === 'host-check' || !rule) return; // check hôte : réessai au tick suivant
    // Rejoue l'onResult avec un échec SYNTHÉTIQUE : pendingResend (backoff
    // 15 s) est posé / avancé (renvois) — la trame repartira au tick échu
    // (disjoncteur levé d'ici là, le renvoi différé ne passe pas le
    // disjoncteur : aucune invocation send_nsca pendant la suspension).
    f.onResult({ ok: false, code: null, message: `destination ${f.destination} suspendue (disjoncteur R2)` });
  }

  /**
   * Dérive l'état hôte du target Proxmox : UP (0) / DOWN (1) / UNKNOWN (3).
   * `code: null` = état inconnu (endpoint indisponible) → pas de trame.
   */
  private hostCheckState(multi: MultiDashboardSnapshot, target: AlarmTarget): { code: number | null; output: string } {
    // Garde S10.1 (D2) : sorte `planned` (pbs/influx/group) ou inconnue →
    // UNKNOWN EXPLICITE (code 3) — jamais la branche cluster/quorum par défaut.
    if (assertTargetKindHandled(target.kind) !== 'live') {
      return { code: 3, output: `UNKNOWN — target.kind « ${target.kind} » pas encore géré (contrat S10)` };
    }
    const ep = multi.endpoints.find((e) => e.id === target.endpointId);
    const snap = ep?.snapshot;
    if (!snap) return { code: null, output: '' };
    if (target.kind === 'vm') {
      const vm = snap.vms.find((v) => v.vmid === target.vmid);
      if (!vm) return { code: 3, output: 'UNKNOWN — VM introuvable dans le snapshot Proxmox' };
      if (vm.status === 'running') return { code: 0, output: 'UP — VM running (Proxmox)' };
      return { code: 1, output: `DOWN — VM ${vm.status} (Proxmox)` };
    }
    if (target.kind === 'node') {
      const node = snap.nodes.find((n) => n.node === target.node);
      if (!node) return { code: 3, output: 'UNKNOWN — nœud introuvable dans le snapshot Proxmox' };
      if (node.online) return { code: 0, output: 'UP — nœud online (Proxmox)' };
      return { code: 1, output: 'DOWN — nœud offline (Proxmox)' };
    }
    // cluster (quorum)
    const quorum = snap.cluster.quorumState;
    if (quorum == null) return { code: 3, output: 'UNKNOWN — quorum inconnu' };
    if (quorum === 'ok') return { code: 0, output: 'UP — quorum ok (Proxmox)' };
    return { code: 1, output: 'DOWN — quorum perdu (Proxmox)' };
  }
}
