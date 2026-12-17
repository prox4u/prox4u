import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  DEFAULT_POLLERS,
  defaultCenteronConfig,
  type AlarmRule,
  type AlarmStats,
  type CentreonConfig,
  type CentreonNscaFile,
  type CentreonPoller,
  type ManagedHost,
  type VmMapping,
} from '@prox4u/shared';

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

export class NscaStore {
  private file: CentreonNscaFile | null = null;

  constructor(
    private filePath: string,
    private logger: Pick<Console, 'info' | 'warn' | 'error'>,
    private envSecrets: CentreonEnvSecrets = { restToken: '', nscaPassword: '', clapiPassword: '' },
  ) {}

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
      }
      // Migration gestion des orphelins : `managedHosts` absent (fichier créé
      // avant) → défaut vide (aucun hôte auto-supprimable).
      if (!Array.isArray(f.managedHosts)) { f.managedHosts = []; migrated = true; }
      this.file = f;
      if (migrated) this.persist();
      this.logger.info(`nsca : ${f.rules.length} règle(s), ${f.pollers.length} poller(s) chargés depuis data/centreon-nsca.json`);
      return;
    }
    const seeded = seedNscaFile();
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    this.file = seeded;
    this.persist();
    this.logger.info('nsca : data/centreon-nsca.json créé (module désactivé, pollers par défaut, aucune règle)');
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

  listRules(): AlarmRule[] {
    return this.data.rules.map((r) => ({ ...r }));
  }

  ruleById(id: string): AlarmRule | undefined {
    return this.data.rules.find((r) => r.id === id);
  }

  /** Crée une règle (id généré). Retourne la règle persistée. */
  createRule(rule: Omit<AlarmRule, 'id' | 'createdAt' | 'updatedAt'>): AlarmRule {
    const ts = nowIso();
    const created: AlarmRule = { ...rule, id: newId('rule'), createdAt: ts, updatedAt: ts };
    this.data.rules.push(created);
    this.persist();
    return created;
  }

  /** Met à jour une règle (champs omis conservés). */
  updateRule(id: string, patch: Partial<Omit<AlarmRule, 'id' | 'createdAt'>>): AlarmRule {
    const rule = this.ruleById(id);
    if (!rule) throw new Error('rule-not-found');
    for (const [k, v] of Object.entries(patch)) {
      if (v !== undefined) (rule as unknown as Record<string, unknown>)[k] = v;
    }
    rule.updatedAt = nowIso();
    this.persist();
    return rule;
  }

  deleteRule(id: string): void {
    const before = this.data.rules.length;
    this.data.rules = this.data.rules.filter((r) => r.id !== id);
    if (this.data.rules.length === before) throw new Error('rule-not-found');
    this.persist();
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
    return this.data.rules.filter((r) => r.pendingDeletion === true).map((r) => ({ ...r }));
  }

  /** Statistiques d'indicateurs (Page 2). */
  stats(): AlarmStats {
    const now = Date.now();
    const dayMs = 86_400_000;
    const s: AlarmStats = {
      activeRules: 0,
      inactiveRules: 0,
      alarms24h: 0,
      provisionOk: 0,
      provisionError: 0,
      provisionPending: 0,
    };
    for (const r of this.data.rules) {
      if (r.active) s.activeRules += 1;
      else s.inactiveRules += 1;
      if (r.lastAlarmAt !== null && now - r.lastAlarmAt <= dayMs) s.alarms24h += 1;
      if (r.provisionStatus === 'ok') s.provisionOk += 1;
      else if (r.provisionStatus === 'error') s.provisionError += 1;
      else s.provisionPending += 1;
    }
    return s;
  }
}
