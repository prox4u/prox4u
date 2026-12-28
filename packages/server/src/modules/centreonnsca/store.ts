import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir as fspMkdir, rename as fspRename, writeFile as fspWriteFile } from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  ALARM_RUNTIME_KEYS,
  DEFAULT_POLLERS,
  defaultCenteronConfig,
  isAlarmMuted,
  NO_DATA_SECONDS_DEFAULT,
  type AlarmGroup,
  type AlarmRule,
  type AlarmRuntimeFile,
  type AlarmRuntimeState,
  type AlarmStats,
  type CentreonConfig,
  type CentreonNscaFile,
  type CentreonPoller,
  type ManagedHost,
  type VmMapping,
} from '@prox4u/shared';
import type { TimelineEventStore } from '../../core/timeline-store.js';
import type { MaintenanceWindowStore } from '../maintenance/store.js';

/**
 * Stockage du module Alarmes & Checks NSCA : un seul fichier
 * data/centreon-nsca.json (gitignoré, chmod 600), cache en mémoire +
 * écriture atomique (tmp → rename). Mêmes garanties que data/auth.json.
 *
 * Le mot de passe CLAPI / NSCA y est stocké en clair (fichier chmod 600,
 * gitignoré) mais N'EST JAMAIS loggué ni renvoyé en clair par l'API
 * (masqué côté routes).
 */

function newId(prefix: string): string {
  return `${prefix}_${randomBytes(6).toString('hex')}`;
}

function nowIso(): string {
  return new Date().toISOString();
}

/** Fichier initial : module désactivé, pollers par défaut, aucune règle. */
export function seedNscaFile(): CentreonNscaFile {
  return {
    version: 1,
    config: defaultCenteronConfig(),
    pollers: DEFAULT_POLLERS.map((p) => ({ ...p })),
    mappings: [],
    rules: [],
    managedHosts: [],
  };
}

/** Secrets Centreon fournis par le .env (CENTREON_*) — prévalent sur le JSON. */
export interface CentreonEnvSecrets {
  restToken: string;
  nscaPassword: string;
  clapiPassword: string;
}

/** État d'exécution par défaut d'une règle (R3 — ALM-A.3). */
function defaultRuntimeState(): AlarmRuntimeState {
  return {
    currentState: 'ok',
    lastAlarmAt: null,
    lastOkSendAt: null,
    lastOutput: '',
    lastSendState: null,
    lastSendMessage: '',
    pendingResend: null,
    // R4 (ALM-B.1) — état « pas de donnée » (add-only).
    lastSampleAt: null,
    lastUnknownReason: null,
    // ALM-D (plan 32 vague 2) — état vivant du tableau v2 (add-only).
    lastValue: null,
    stateChangedAt: null,
    lastSendAt: null,
  };
}

export class NscaStore {
  private file: CentreonNscaFile | null = null;
  /**
   * R3 (ALM-A.3) — état d'exécution des règles (data/alarm-runtime.json) :
   * écrit par le moteur SEUL (K7), UNE écriture par passage (marqueur « sale »
   * + flushRuntime async) — la définition (centreon-nsca.json) n'est réécrite
   * que par les actions utilisateur. L'API publique renvoie des AlarmRule
   * FUSIONNÉS (définition + état) — callants inchangés.
   */
  private runtime = new Map<string, AlarmRuntimeState>();
  private runtimeDirty = false;

  constructor(
    private filePath: string,
    private logger: Pick<Console, 'info' | 'warn' | 'error'>,
    private envSecrets: CentreonEnvSecrets = { restToken: '', nscaPassword: '', clapiPassword: '' },
  ) {}

  /** Fichier de l'état d'exécution (même répertoire que la définition). */
  private get runtimePath(): string {
    return path.join(path.dirname(this.filePath), 'alarm-runtime.json');
  }

  /** Charge (ou crée) le fichier. Fail-fast si corrompu. */
  init(): void {
    if (existsSync(this.filePath)) {
      let raw: string;
      try {
        raw = readFileSync(this.filePath, 'utf8');
      } catch (err) {
        throw new Error(`data/centreon-nsca.json illisible : ${(err as Error).message}`);
      }
      let data: unknown;
      try {
        data = JSON.parse(raw);
      } catch (err) {
        throw new Error(`data/centreon-nsca.json invalide (JSON) : ${(err as Error).message}`);
      }
      const f = data as CentreonNscaFile;
      if (f.version !== 1 || !Array.isArray(f.rules) || !Array.isArray(f.pollers) || !f.config) {
        throw new Error('data/centreon-nsca.json invalide : structure inattendue (version/config/pollers/mappings/rules)');
      }
      // Migration moteur v2 (GitHub #5) : les champs hystérésis/suppression/ack
      // n'existent pas sur les règles créées avant la v2 → défauts.
      // Migration suppression en attente (GitHub #20) : champs cohérence
      // Prox4u ↔ Centreon → défauts.
      let migrated = false;
      for (const r of f.rules) {
        if (r.recoveryThreshold === undefined) { r.recoveryThreshold = null; migrated = true; }
        if (r.suppressSeconds === undefined) { r.suppressSeconds = 0; migrated = true; }
        if (r.acknowledgedAt === undefined) { r.acknowledgedAt = null; migrated = true; }
        if (r.acknowledgedBy === undefined) { r.acknowledgedBy = null; migrated = true; }
        if (r.pendingDeletion === undefined) { r.pendingDeletion = false; migrated = true; }
        if (r.pendingDeletionError === undefined) { r.pendingDeletionError = null; migrated = true; }
        if (r.pendingDeletionAt === undefined) { r.pendingDeletionAt = null; migrated = true; }
        // Migration canaux webhook (piste A1, GitHub #46) : règle créée avant
        // → pas de canal → NSCA uniquement.
        if (r.notifyChannels === undefined) { r.notifyChannels = []; migrated = true; }
        // Migration R4 (ALM-B.1, plan 17) : délai + comportement « pas de
        // donnée » des règles créées avant → défauts (600 s, bascule Inconnu).
        if (r.noDataSeconds === undefined) { r.noDataSeconds = NO_DATA_SECONDS_DEFAULT; migrated = true; }
        if (r.noDataState === undefined) { r.noDataState = 'unknown'; migrated = true; }
        // Migration R5 (ALM-B.3) : empreinte d'identité absente (règle créée
        // avant) → null : l'engine la mémorisera au premier tick sans alerte.
        if (r.targetFingerprint === undefined) { r.targetFingerprint = null; migrated = true; }
      }
      // Migration gestion des orphelins : `managedHosts` absent (fichier créé
      // avant) → défaut vide (aucun hôte auto-supprimable).
      if (!Array.isArray(f.managedHosts)) { f.managedHosts = []; migrated = true; }
      // Migration ALM-F (plan 57 F2) : `groups` absent → défaut vide.
      if (!Array.isArray(f.groups)) { f.groups = []; migrated = true; }
      this.file = f;
      if (migrated) this.persist();
      this.loadRuntime();
      this.logger.info(`nsca : ${f.rules.length} règle(s), ${f.pollers.length} poller(s) chargés depuis data/centreon-nsca.json`);
      return;
    }
    const seeded = seedNscaFile();
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    this.file = seeded;
    this.persist();
    this.loadRuntime();
    this.logger.info('nsca : data/centreon-nsca.json créé (module désactivé, pollers par défaut, aucune règle)');
  }

  /**
   * R3 (ALM-A.3) — charge l'état d'exécution (data/alarm-runtime.json).
   * Migration TOLÉRANTE (pattern S6.2) : fichier absent/corrompu → l'état est
   * EXTRAIT des champs inline des définitions (fichiers historiques), le
   * runtime est écrit, les définitions sont réécrites SANS les champs d'état
   * (jamais de perte — les champs restent lus tant que la migration n'a pas
   * eu lieu). Les ids de règles disparues sont purgés au démarrage.
   */
  private loadRuntime(): void {
    const rules = this.data.rules;
    let states: Record<string, AlarmRuntimeState> | null = null;
    if (existsSync(this.runtimePath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.runtimePath, 'utf8')) as AlarmRuntimeFile;
        if (parsed.version === 1 && parsed.states && typeof parsed.states === 'object') states = parsed.states;
        else this.logger.warn('nsca : alarm-runtime.json structure inattendue — état réextrait des définitions');
      } catch (err) {
        this.logger.warn(`nsca : alarm-runtime.json illisible (${(err as Error).message}) — état réextrait des définitions`);
      }
    }
    let migratedFromDefs = false;
    if (!states) {
      states = {};
      for (const r of rules) {
        const st = defaultRuntimeState();
        let hadInline = false;
        for (const k of ALARM_RUNTIME_KEYS) {
          const v = (r as unknown as Record<string, unknown>)[k];
          if (v !== undefined) {
            (st as unknown as Record<string, unknown>)[k] = v;
            delete (r as unknown as Record<string, unknown>)[k];
            hadInline = true;
          }
        }
        states[r.id] = st;
        if (hadInline) migratedFromDefs = true;
      }
      // Écriture SYNCHRONE à l'init (une fois) puis définitions allégées.
      this.writeRuntimeFileSync(states);
      if (migratedFromDefs) this.persist();
      if (migratedFromDefs) this.logger.info('nsca : migration R3 — état d\'exécution extrait des définitions vers data/alarm-runtime.json');
    } else {
      // Purge : les ids de règles disparues ne survivent pas au redémarrage.
      const alive = new Set(rules.map((r) => r.id));
      let purged = false;
      for (const id of Object.keys(states)) {
        if (!alive.has(id)) { delete states[id]; purged = true; }
      }
      if (purged) { this.writeRuntimeFileSync(states); this.logger.info('nsca : alarm-runtime.json purgé (règles disparues)'); }
    }
    // R4 (ALM-B.1) — backfill tolérant : les fichiers runtime antérieurs n'ont
    // pas les champs « pas de donnée » → défauts null (jamais undefined).
    // ALM-D — idem pour lastValue / stateChangedAt / lastSendAt (add-only).
    for (const st of Object.values(states)) {
      if (st.lastSampleAt === undefined) st.lastSampleAt = null;
      if (st.lastUnknownReason === undefined) st.lastUnknownReason = null;
      if (st.lastValue === undefined) st.lastValue = null;
      if (st.stateChangedAt === undefined) st.stateChangedAt = null;
      if (st.lastSendAt === undefined) st.lastSendAt = null;
      // ALM-D — « depuis quand » utile pour les règles DÉJÀ en alarme (warn/crit)
      // avant la migration : approximation honnête par lastAlarmAt (l'instant où
      // la règle est entrée en alarme). Null sinon (ok/unknown sans transition
      // archivée — la colonne affichera « — » jusqu'à la prochaine bascule).
      if (st.stateChangedAt == null && (st.currentState === 'warn' || st.currentState === 'crit') && st.lastAlarmAt != null) {
        st.stateChangedAt = st.lastAlarmAt;
      }
    }
    this.runtime = new Map(Object.entries(states));
  }

  /** Écriture synchrone du runtime (init/migration uniquement — chmod 600). */
  private writeRuntimeFileSync(states: Record<string, AlarmRuntimeState>): void {
    const payload: AlarmRuntimeFile = { version: 1, states };
    const tmp = `${this.runtimePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(payload, null, 2));
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.runtimePath);
  }

  /**
   * R3 (ALM-A.3) — flush ASYNCHRONE de l'état sale : UNE écriture atomique
   * (tmp → rename, chmod 600) pour tout ce qui a été modifié depuis le
   * dernier flush (l'engine l'appelle UNE fois par passage). Les flushs sont
   * SÉRIALISÉS (chaîne de promesses — pas d'entrelacement tmp/rename) ; une
   * modification pendant l'écriture re-déclenche un passage (pas de perte).
   */
  private runtimeWriteChain: Promise<void> = Promise.resolve();

  flushRuntime(): Promise<void> {
    const run = this.runtimeWriteChain.then(async () => {
      while (this.runtimeDirty) {
        this.runtimeDirty = false;
        const states: Record<string, AlarmRuntimeState> = {};
        for (const [id, st] of this.runtime) states[id] = st;
        const payload: AlarmRuntimeFile = { version: 1, states };
        const tmp = `${this.runtimePath}.tmp`;
        await fspMkdir(path.dirname(this.runtimePath), { recursive: true });
        await fspWriteFile(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 });
        await fspRename(tmp, this.runtimePath);
      }
    });
    this.runtimeWriteChain = run.catch(() => undefined); // la chaîne survit à l'erreur
    return run; // l'appelant peut journaliser l'échec
  }

  /** Fusion définition + état (API publique — callants inchangés). */
  private mergeRule(def: AlarmRule): AlarmRule {
    const st = this.runtime.get(def.id);
    return st ? { ...def, ...st } : { ...def };
  }

  get data(): CentreonNscaFile {
    if (!this.file) throw new Error('NscaStore non initialisé');
    return this.file;
  }

  /** Écriture atomique : tmp + rename, permissions 600. */
  private persist(): void {
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.file, null, 2));
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.filePath);
  }

  // ---------- Configuration ----------

  /**
   * Config effective : le fichier data/centreon-nsca.json, avec les secrets du
   * .env (CENTREON_*) en PRÉVALENCE quand ils sont renseignés. Les secrets ne
   * transitent donc plus par l'UI — ils vivent dans le .env du serveur.
   */
  getConfig(): CentreonConfig {
    const c = this.data.config;
    // Normalisation : les champs ajoutés après la création du fichier (ex.
    // okHeartbeatSeconds / hostCheckSeconds) ont un défaut si absents.
    const norm: CentreonConfig = {
      ...c,
      okHeartbeatSeconds: c.okHeartbeatSeconds ?? 300,
      hostCheckSeconds: c.hostCheckSeconds ?? 60,
      orphanSweepMinutes: c.orphanSweepMinutes ?? 30,
      // R1 (ALM-A.1, plan 16) : heartbeat d'état — défaut = heartbeat OK.
      stateHeartbeatSeconds: c.stateHeartbeatSeconds ?? c.okHeartbeatSeconds ?? 300,
      // R2 (ALM-A.2, plan 16) : délai d'envoi NSCA — défaut 10 s, borné 1–120.
      nsca: { ...c.nsca, timeoutSeconds: Math.min(Math.max(c.nsca.timeoutSeconds ?? 10, 1), 120) },
    };
    const e = this.envSecrets;
    if (!e.restToken && !e.nscaPassword && !e.clapiPassword) return norm;
    return {
      ...norm,
      ...(e.restToken ? { restToken: e.restToken } : {}),
      ...(e.clapiPassword ? { clapiPassword: e.clapiPassword } : {}),
      nsca: { ...norm.nsca, ...(e.nscaPassword ? { password: e.nscaPassword } : {}) },
    };
  }

  /** Quels secrets sont fournis par le .env (pour l'UI : « via .env »). */
  envSecretFlags(): { restToken: boolean; nscaPassword: boolean; clapiPassword: boolean } {
    return {
      restToken: this.envSecrets.restToken.length > 0,
      nscaPassword: this.envSecrets.nscaPassword.length > 0,
      clapiPassword: this.envSecrets.clapiPassword.length > 0,
    };
  }

  /**
   * Met à jour la config (les champs omis sont conservés). Le sous-objet `nsca`
   * est partiel : on ne remplace que les champs fournis (pas besoin d'envoyer
   * l'ensemble du bloc NSCA pour en changer un).
   */
  setConfig(patch: Omit<Partial<CentreonConfig>, 'nsca'> & { nsca?: Partial<CentreonConfig['nsca']> }): CentreonConfig {
    const c = this.data.config;
    if (patch.enabled !== undefined) c.enabled = patch.enabled;
    if (patch.transport !== undefined) c.transport = patch.transport;
    if (patch.clapiMode !== undefined) c.clapiMode = patch.clapiMode;
    if (patch.clapiHost !== undefined) c.clapiHost = patch.clapiHost;
    if (patch.clapiUser !== undefined) c.clapiUser = patch.clapiUser;
    if (patch.clapiPassword !== undefined) c.clapiPassword = patch.clapiPassword;
    if (patch.restUrl !== undefined) c.restUrl = patch.restUrl;
    if (patch.restUser !== undefined) c.restUser = patch.restUser;
    if (patch.restToken !== undefined) c.restToken = patch.restToken;
    if (patch.okHeartbeatSeconds !== undefined) c.okHeartbeatSeconds = patch.okHeartbeatSeconds;
    if (patch.stateHeartbeatSeconds !== undefined) c.stateHeartbeatSeconds = patch.stateHeartbeatSeconds;
    if (patch.hostCheckSeconds !== undefined) c.hostCheckSeconds = patch.hostCheckSeconds;
    if (patch.orphanSweepMinutes !== undefined) c.orphanSweepMinutes = patch.orphanSweepMinutes;
    if (patch.nsca) {
      if (patch.nsca.server !== undefined) c.nsca.server = patch.nsca.server;
      if (patch.nsca.port !== undefined) c.nsca.port = patch.nsca.port;
      if (patch.nsca.encrypt !== undefined) c.nsca.encrypt = patch.nsca.encrypt;
      if (patch.nsca.password !== undefined) c.nsca.password = patch.nsca.password;
      if (patch.nsca.timeoutSeconds !== undefined) c.nsca.timeoutSeconds = patch.nsca.timeoutSeconds;
    }
    this.persist();
    return c;
  }

  // ---------- Pollers ----------

  listPollers(): CentreonPoller[] {
    return this.data.pollers.map((p) => ({ ...p }));
  }

  pollerById(id: string): CentreonPoller | undefined {
    return this.data.pollers.find((p) => p.id === id);
  }

  /** Remplace la liste des pollers (page de config). Conserve l'IP (destination NSCA). */
  setPollers(pollers: CentreonPoller[]): void {
    const seen = new Set<string>();
    const next: CentreonPoller[] = [];
    for (const p of pollers) {
      const id = (p.id || p.name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const ip = p.ip?.trim();
      next.push({ id, name: p.name.trim() || id, ...(ip ? { ip } : {}) });
    }
    this.data.pollers = next;
    this.persist();
  }

  // ---------- Mappings VM → hôte Centreon ----------

  listMappings(): VmMapping[] {
    return this.data.mappings.map((m) => ({ ...m }));
  }

  mappingFor(endpointId: string, vmid: number): VmMapping | undefined {
    return this.data.mappings.find((m) => m.endpointId === endpointId && m.vmid === vmid);
  }

  /** Crée ou met à jour le mapping d'une VM (override manuel du hôte). */
  upsertMapping(mapping: VmMapping): void {
    const existing = this.mappingFor(mapping.endpointId, mapping.vmid);
    if (existing) {
      existing.centreonHost = mapping.centreonHost;
      existing.vmName = mapping.vmName;
    } else {
      this.data.mappings.push({ ...mapping });
    }
    this.persist();
  }

  setMappings(mappings: VmMapping[]): void {
    this.data.mappings = mappings.map((m) => ({ ...m }));
    this.persist();
  }

  // ---------- Groupes de règles (ALM-F plan 57 F2 — cible kind=group) ----------

  /** Groupes persistés (copies). */
  listGroups(): AlarmGroup[] {
    return (this.data.groups ?? []).map((g) => ({ ...g, ruleIds: [...g.ruleIds] }));
  }

  /** Groupe par id (undefined si absent). */
  groupById(id: string): AlarmGroup | undefined {
    return this.listGroups().find((g) => g.id === id);
  }

  /** Crée un groupe (id généré). Nom unique (409 côté routes). */
  createGroup(name: string, endpointId: string, ruleIds: string[]): AlarmGroup {
    const g: AlarmGroup = { id: newId('grp'), name, endpointId, ruleIds: [...ruleIds] };
    this.data.groups = [...(this.data.groups ?? []), g];
    this.persist();
    return { ...g, ruleIds: [...g.ruleIds] };
  }

  /** Met à jour nom/endpoint/membres d'un groupe (undefined si absent). */
  updateGroup(id: string, patch: Partial<Pick<AlarmGroup, 'name' | 'endpointId' | 'ruleIds'>>): AlarmGroup | undefined {
    const list = this.data.groups ?? [];
    const idx = list.findIndex((g) => g.id === id);
    if (idx < 0) return undefined;
    list[idx] = { ...list[idx], ...patch, ruleIds: patch.ruleIds ? [...patch.ruleIds] : list[idx].ruleIds };
    this.data.groups = [...list];
    this.persist();
    return { ...list[idx], ruleIds: [...list[idx].ruleIds] };
  }

  /** Supprime un groupe (true si supprimé). */
  deleteGroup(id: string): boolean {
    const list = this.data.groups ?? [];
    if (!list.some((g) => g.id === id)) return false;
    this.data.groups = list.filter((g) => g.id !== id);
    this.persist();
    return true;
  }

  // ---------- Hôtes gérés (orphelins — auto-créés par Prox4u) ----------

  /** Hôtes Centreon auto-créés par Prox4u (éligibles à la suppression orpheline). */
  listManagedHosts(): ManagedHost[] {
    return this.data.managedHosts.map((h) => ({ ...h }));
  }

  /** L'hôte a-t-il été auto-créé par Prox4u (donc éligible à la suppression) ? */
  isManagedHost(host: string): boolean {
    return this.data.managedHosts.some((h) => h.host === host);
  }

  /**
   * Enregistre un hôte comme auto-créé par Prox4u (appelé uniquement quand le
   * provisioning REST CRÉE l'hôte). Idempotent : un hôte déjà tracké n'est pas
   * dupliqué (le poller d'origine est conservé).
   */
  addManagedHost(host: string, pollerId: string): void {
    const trimmed = host.trim();
    if (!trimmed) return;
    if (this.data.managedHosts.some((h) => h.host === trimmed)) return;
    this.data.managedHosts.push({ host: trimmed, pollerId });
    this.persist();
  }

  /** Retire un hôte du tracking (après suppression). N'écrit que si modifié. */
  removeManagedHost(host: string): void {
    const before = this.data.managedHosts.length;
    this.data.managedHosts = this.data.managedHosts.filter((h) => h.host !== host);
    if (this.data.managedHosts.length !== before) this.persist();
  }

  // ---------- Règles ----------
  // R3 (ALM-A.3) : définitions (ce fichier) + état d'exécution
  // (alarm-runtime.json). L'API renvoie des AlarmRule FUSIONNÉS ; updateRule
  // scinde le patch : champs d'état → runtime (flush 1×/passage), champs de
  // définition → écriture immédiate (actions utilisateur).

  listRules(): AlarmRule[] {
    return this.data.rules.map((r) => this.mergeRule(r));
  }

  ruleById(id: string): AlarmRule | undefined {
    const def = this.data.rules.find((r) => r.id === id);
    return def ? this.mergeRule(def) : undefined;
  }

  /** Crée une règle (id généré). Retourne la règle persistée (fusionnée). */
  createRule(rule: Omit<AlarmRule, 'id' | 'createdAt' | 'updatedAt'>): AlarmRule {
    const ts = nowIso();
    // R3 : les champs d'état fournis à la création sont dirigés vers le runtime.
    const st = defaultRuntimeState();
    const defPatch: Record<string, unknown> = { ...rule };
    for (const k of ALARM_RUNTIME_KEYS) {
      const v = defPatch[k];
      if (v !== undefined) {
        (st as unknown as Record<string, unknown>)[k] = v;
        delete defPatch[k];
      }
    }
    const created: AlarmRule = { ...(defPatch as Omit<AlarmRule, 'id' | 'createdAt' | 'updatedAt'>), id: newId('rule'), createdAt: ts, updatedAt: ts };
    this.data.rules.push(created);
    this.persist();
    this.runtime.set(created.id, st);
    this.runtimeDirty = true;
    void this.flushRuntime().catch((err) => this.logger.error(`nsca : flush alarm-runtime.json impossible : ${(err as Error).message}`));
    return this.ruleById(created.id)!;
  }

  /**
   * Met à jour une règle (champs omis conservés). Patch scindé (R3) :
   * champs d'état → runtime (marqué sale, flush 1×/passage), champs de
   * définition → écriture immédiate. Retourne la règle FUSIONNÉE.
   */
  updateRule(id: string, patch: Partial<Omit<AlarmRule, 'id' | 'createdAt'>>): AlarmRule {
    const def = this.data.rules.find((r) => r.id === id);
    if (!def) throw new Error('rule-not-found');
    const runtimeKeys = new Set<string>(ALARM_RUNTIME_KEYS);
    let defTouched = false;
    let runtimeTouched = false;
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      if (runtimeKeys.has(k)) {
        const st = this.runtime.get(id) ?? defaultRuntimeState();
        (st as unknown as Record<string, unknown>)[k] = v;
        this.runtime.set(id, st);
        runtimeTouched = true;
      } else {
        (def as unknown as Record<string, unknown>)[k] = v;
        defTouched = true;
      }
    }
    if (defTouched) {
      def.updatedAt = nowIso();
      this.persist();
    }
    if (runtimeTouched) this.runtimeDirty = true;
    return this.mergeRule(def);
  }

  deleteRule(id: string): void {
    const before = this.data.rules.length;
    this.data.rules = this.data.rules.filter((r) => r.id !== id);
    if (this.data.rules.length === before) throw new Error('rule-not-found');
    this.persist();
    // R3 : l'état de la règle supprimée est retiré (purgé aussi au démarrage).
    if (this.runtime.delete(id)) {
      this.runtimeDirty = true;
      void this.flushRuntime().catch((err) => this.logger.error(`nsca : flush alarm-runtime.json impossible : ${(err as Error).message}`));
    }
  }

  /**
   * Retire un id de canal webhook de toutes les règles (piste A1, GitHub #46)
   * — appelé par DELETE /api/admin/notify/channels/:id pour garder les règles
   * propres. Sans effet si aucune règle ne référence le canal.
   */
  removeNotifyChannelRefs(channelId: string): void {
    let touched = false;
    for (const r of this.data.rules) {
      if (r.notifyChannels?.includes(channelId)) {
        r.notifyChannels = r.notifyChannels.filter((id) => id !== channelId);
        r.updatedAt = nowIso();
        touched = true;
      }
    }
    if (touched) this.persist();
  }

  /**
   * Marque la règle en « suppression en attente » (GitHub #20) : la suppression
   * du service Centreon a échoué (central injoignable) → la règle reste en
   * place, l'engine réessaie automatiquement.
   */
  markPendingDeletion(id: string, error: string): AlarmRule {
    return this.updateRule(id, { pendingDeletion: true, pendingDeletionError: error, pendingDeletionAt: Date.now() });
  }

  /** Règles en « suppression en attente » (pour le réessai automatique). */
  listPendingDeletions(): AlarmRule[] {
    return this.data.rules.filter((r) => r.pendingDeletion === true).map((r) => this.mergeRule(r));
  }

  /**
   * Statistiques d'indicateurs (Page 2).
   *
   * R6 (ALM-C, plan 29) : « Alarmes 24 h / 7 j » = nombre de TRANSITIONS vers
   * l'alarme (`to` ≠ ok) lues dans le store timeline — alimenté par le moteur à
   * chaque transition réelle — et non plus le nombre de règles ayant alarmé
   * (sémantique fausse d'origine : une règle qui bascule 10× comptait 1).
   * Sans store timeline (mocks) → 0. KPIs ajoutés : en alarme maintenant,
   * inconnues, acquittées, en maintenance (fenêtres S7 actives couvrant la
   * cible — les tags VM ne sont pas résolus ici : une fenêtre scope=tag ne
   * compte jamais dans ce KPI ; la sourdine moteur résout les tags, cf.
   * engine collectFrames).
   */
  stats(deps?: { timeline?: TimelineEventStore; maintenance?: MaintenanceWindowStore }): AlarmStats {
    const now = Date.now();
    const dayMs = 86_400_000;
    const s: AlarmStats = {
      activeRules: 0,
      inactiveRules: 0,
      alarms24h: 0,
      alarms7d: 0,
      inAlarmNow: 0,
      unknownNow: 0,
      ackedNow: 0,
      inMaintenance: 0,
      provisionOk: 0,
      provisionError: 0,
      provisionPending: 0,
    };
    if (deps?.timeline) {
      for (const ev of deps.timeline.list(now - 7 * dayMs)) {
        if (ev.kind !== 'alarm' || ev.to == null || ev.to === 'ok') continue;
        s.alarms7d += 1;
        if (now - ev.t <= dayMs) s.alarms24h += 1;
      }
    }
    const windows = deps?.maintenance?.list() ?? [];
    for (const r of this.listRules()) {
      if (r.active) {
        s.activeRules += 1;
        if (r.currentState === 'warn' || r.currentState === 'crit') s.inAlarmNow += 1;
        else if (r.currentState === 'unknown') s.unknownNow += 1;
        if (r.acknowledgedAt != null) s.ackedNow += 1;
        if (
          windows.length > 0 &&
          isAlarmMuted(
            windows,
            {
              kind: r.target.kind,
              endpointId: r.target.endpointId,
              ...(r.target.vmid !== undefined ? { vmid: r.target.vmid } : {}),
              ...(r.target.node ? { node: r.target.node } : {}),
              ruleId: r.id,
            },
            now,
          )
        ) {
          s.inMaintenance += 1;
        }
      } else {
        s.inactiveRules += 1;
      }
      if (r.provisionStatus === 'ok') s.provisionOk += 1;
      else if (r.provisionStatus === 'error') s.provisionError += 1;
      else s.provisionPending += 1;
    }
    return s;
  }
}
