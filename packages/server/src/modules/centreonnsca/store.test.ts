import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { writeFile as fspWriteFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_POLLERS } from '@prox4u/shared';
import { NscaStore, seedNscaFile } from './store.js';
import type { TimelineEventStore } from '../../core/timeline-store.js';
import type { MaintenanceWindowStore } from '../maintenance/store.js';

// R3 (ALM-A.3) — comptage des écritures ASYNCHRONES du runtime store
// (implémentations réelles conservées — seules les invocations sont comptées).
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, writeFile: vi.fn(actual.writeFile) };
});

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

/**
 * Writes async ciblant alarm-runtime.json (flush du runtime store). `dir` :
 * filtre par répertoire de test — les flushs FLOTTANTS de tests précédents
 * (createRule/deleteRule) ne polluent pas le compteur d'un autre test.
 */
function runtimeWrites(dir?: string): number {
  return vi.mocked(fspWriteFile).mock.calls.filter((c) => {
    const p = String(c[0]);
    return p.includes('alarm-runtime.json.tmp') && (!dir || p.startsWith(dir));
  }).length;
}

function rule(over: Partial<Parameters<NscaStore['createRule']>[0]> = {}) {
  return {
    name: 'r1',
    target: { kind: 'vm' as const, endpointId: 'e1', vmid: 100, label: 'vm-100' },
    metric: 'cpu_pct' as const,
    operator: '>' as const,
    threshold: 90,
    confirmSeconds: 300,
    severity: 'crit' as const,
    pollerId: 'linux',
    centreonHost: 'vm-100',
    centreonService: 'Prox4u-Alarm-CPU',
    messageTemplate: '{{vm}} {{value}}',
    active: true,
    recoveryThreshold: null,
    suppressSeconds: 0,
    acknowledgedAt: null,
    acknowledgedBy: null,
    provisionStatus: 'ok' as const,
    provisionMessage: '',
    lastSendState: null,
    lastSendMessage: '',
    lastAlarmAt: null,
    lastOkSendAt: null,
    lastOutput: '',
    currentState: 'ok' as const,
    ...over,
  };
}

describe('NscaStore', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'nsca-store-'));
    file = path.join(dir, 'centreon-nsca.json');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function fresh(): NscaStore {
    const s = new NscaStore(file, logger);
    s.init();
    return s;
  }

  it('seed : module désactivé, pollers par défaut, aucune règle', () => {
    const s = fresh();
    expect(s.getConfig().enabled).toBe(false);
    expect(s.listPollers()).toEqual(DEFAULT_POLLERS.map((p) => ({ ...p })));
    expect(s.listRules()).toEqual([]);
    expect(s.stats()).toEqual({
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
    });
  });

  it('recharge un fichier existant (persistance)', () => {
    const s1 = fresh();
    s1.createRule(rule());
    const s2 = fresh();
    expect(s2.listRules()).toHaveLength(1);
    expect(s2.listRules()[0].name).toBe('r1');
  });

  it('R2 (ALM-A.2) : nsca.timeoutSeconds — défaut 10 s, borné 1–120, patchable', () => {
    const s = fresh();
    expect(s.getConfig().nsca.timeoutSeconds).toBe(10); // défaut
    s.setConfig({ nsca: { server: 's', port: 5668, encrypt: true, password: 'p', timeoutSeconds: 0 } });
    expect(s.getConfig().nsca.timeoutSeconds).toBe(1); // borné bas
    s.setConfig({ nsca: { server: 's', port: 5668, encrypt: true, password: 'p', timeoutSeconds: 999 } });
    expect(s.getConfig().nsca.timeoutSeconds).toBe(120); // borné haut
    s.setConfig({ nsca: { server: 's', port: 5668, encrypt: true, password: 'p', timeoutSeconds: 30 } });
    expect(s.getConfig().nsca.timeoutSeconds).toBe(30);
  });

  it('migration v2 : une règle sans champs hystérésis/suppression/ack reçoit les défauts (GitHub #5)', () => {
    const s1 = fresh();
    const r = s1.createRule(rule());
    // Simule un fichier écrit avant la v2 (champs absents).
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    delete raw.rules[0].recoveryThreshold;
    delete raw.rules[0].suppressSeconds;
    delete raw.rules[0].acknowledgedAt;
    delete raw.rules[0].acknowledgedBy;
    writeFileSync(file, JSON.stringify(raw, null, 2));
    const s2 = new NscaStore(file, logger);
    s2.init();
    const migrated = s2.ruleById(r.id)!;
    expect(migrated.recoveryThreshold).toBeNull();
    expect(migrated.suppressSeconds).toBe(0);
    expect(migrated.acknowledgedAt).toBeNull();
    expect(migrated.acknowledgedBy).toBeNull();
  });

  it('migration #20 : une règle sans champs « suppression en attente » reçoit les défauts', () => {
    const s1 = fresh();
    const r = s1.createRule(rule());
    // Simule un fichier écrit avant le #20 (champs absents).
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    delete raw.rules[0].pendingDeletion;
    delete raw.rules[0].pendingDeletionError;
    delete raw.rules[0].pendingDeletionAt;
    writeFileSync(file, JSON.stringify(raw, null, 2));
    const s2 = new NscaStore(file, logger);
    s2.init();
    const migrated = s2.ruleById(r.id)!;
    expect(migrated.pendingDeletion).toBe(false);
    expect(migrated.pendingDeletionError).toBeNull();
    expect(migrated.pendingDeletionAt).toBeNull();
  });

  it('migration R4/R5 (ALM-B) : une règle sans noDataSeconds/noDataState/targetFingerprint reçoit les défauts', () => {
    const s1 = fresh();
    const r = s1.createRule(rule());
    // Simule un fichier écrit avant le plan 17 (champs absents).
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    delete raw.rules[0].noDataSeconds;
    delete raw.rules[0].noDataState;
    delete raw.rules[0].targetFingerprint;
    writeFileSync(file, JSON.stringify(raw, null, 2));
    const s2 = new NscaStore(file, logger);
    s2.init();
    const migrated = s2.ruleById(r.id)!;
    expect(migrated.noDataSeconds).toBe(600);
    expect(migrated.noDataState).toBe('unknown');
    expect(migrated.targetFingerprint).toBeNull(); // → mémorisée par l'engine au 1er tick (R5)
  });

  it('backfill R4 : un alarm-runtime.json antérieur (champs absents) → lastSampleAt/lastUnknownReason null', async () => {
    const s1 = fresh();
    const r = s1.createRule(rule());
    await s1.flushRuntime(); // l'écriture du runtime est async (R3)
    // Simule un runtime écrit avant le plan 17 (champs absents).
    const rtPath = path.join(dir, 'alarm-runtime.json');
    const rt = JSON.parse(readFileSync(rtPath, 'utf8'));
    delete rt.states[r.id].lastSampleAt;
    delete rt.states[r.id].lastUnknownReason;
    writeFileSync(rtPath, JSON.stringify(rt, null, 2));
    const s2 = new NscaStore(file, logger);
    s2.init();
    const merged = s2.ruleById(r.id)!;
    expect(merged.lastSampleAt).toBeNull();
    expect(merged.lastUnknownReason).toBeNull();
  });

  it('backfill ALM-D : champs lastValue/stateChangedAt/lastSendAt absents → null ; règle DÉJÀ en alarme → stateChangedAt ≈ lastAlarmAt', async () => {
    const s1 = fresh();
    const r = s1.createRule(rule());
    s1.updateRule(r.id, { currentState: 'crit', lastAlarmAt: 1_700_000_000_000 });
    await s1.flushRuntime(); // l'écriture du runtime est async (R3)
    // Simule un runtime écrit avant ALM-D (champs absents).
    const rtPath = path.join(dir, 'alarm-runtime.json');
    const rt = JSON.parse(readFileSync(rtPath, 'utf8'));
    delete rt.states[r.id].lastValue;
    delete rt.states[r.id].stateChangedAt;
    delete rt.states[r.id].lastSendAt;
    writeFileSync(rtPath, JSON.stringify(rt, null, 2));
    const s2 = new NscaStore(file, logger);
    s2.init();
    const merged = s2.ruleById(r.id)!;
    expect(merged.lastValue).toBeNull();
    expect(merged.lastSendAt).toBeNull();
    // « depuis quand » : approximation honnête par lastAlarmAt (instant où la
    // règle est entrée en alarme) — la colonne v2 n'est pas vide après upgrade.
    expect(merged.stateChangedAt).toBe(1_700_000_000_000);
  });

  it('markPendingDeletion pose l’état (error + timestamp) et listPendingDeletions le renvoie', () => {
    const s = fresh();
    const r = s.createRule(rule());
    const other = s.createRule(rule({ name: 'r2' }));
    expect(s.listPendingDeletions()).toHaveLength(0);
    s.markPendingDeletion(r.id, 'ECONNREFUSED');
    const pending = s.listPendingDeletions();
    expect(pending).toHaveLength(1);
    expect(pending[0].id).toBe(r.id);
    expect(pending[0].pendingDeletion).toBe(true);
    expect(pending[0].pendingDeletionError).toBe('ECONNREFUSED');
    expect(pending[0].pendingDeletionAt).toBeTypeOf('number');
    // la règle non marquée n'est pas dans la liste
    expect(pending.some((p) => p.id === other.id)).toBe(false);
  });

  it('createRule génère un id + horodatage', () => {
    const s = fresh();
    const r = s.createRule(rule());
    expect(r.id).toMatch(/^rule_/);
    expect(r.createdAt).toBeTruthy();
    expect(s.ruleById(r.id)).toBeDefined();
  });

  it('updateRule modifie un champ, laisse les autres', () => {
    const s = fresh();
    const r = s.createRule(rule());
    const updated = s.updateRule(r.id, { active: false, threshold: 50 });
    expect(updated.active).toBe(false);
    expect(updated.threshold).toBe(50);
    expect(updated.name).toBe('r1');
  });

  it('deleteRule supprime (et lève si absent)', () => {
    const s = fresh();
    const r = s.createRule(rule());
    s.deleteRule(r.id);
    expect(s.listRules()).toHaveLength(0);
    expect(() => s.deleteRule('nope')).toThrow('rule-not-found');
  });

  it('setPollers normalise les ids (slug depuis le nom) et déduplique', () => {
    const s = fresh();
    s.setPollers([
      { id: '', name: 'Linux' },
      { id: '', name: 'Windows' },
      { id: '', name: 'Infra' },
      { id: '', name: 'Linux' }, // slug dupliqué → ignoré
    ]);
    const ids = s.listPollers().map((p) => p.id);
    expect(ids).toEqual(['linux', 'windows', 'infra']);
  });

  it('setPollers conserve l’IP (destination NSCA) et la nettoie', () => {
    const s = fresh();
    s.setPollers([
      { id: 'linux', name: 'Linux', ip: '192.168.1.50' },
      { id: 'windows', name: 'Windows', ip: '   ' }, // IP vide → omise
    ]);
    expect(s.pollerById('linux')!.ip).toBe('192.168.1.50');
    expect(s.pollerById('windows')!.ip).toBeUndefined();
  });

  it('upsertMapping crée puis met à jour (override)', () => {
    const s = fresh();
    s.upsertMapping({ endpointId: 'e1', vmid: 100, vmName: 'vm-100', centreonHost: 'a' });
    s.upsertMapping({ endpointId: 'e1', vmid: 100, vmName: 'vm-100', centreonHost: 'b' });
    expect(s.listMappings()).toHaveLength(1);
    expect(s.listMappings()[0].centreonHost).toBe('b');
  });

  it('stats : règles actives/inactives + statuts de provisioning', () => {
    const s = fresh();
    s.createRule(rule());
    s.createRule(rule({ name: 'r2', active: false, provisionStatus: 'error' }));
    const st = s.stats();
    expect(st.activeRules).toBe(1);
    expect(st.inactiveRules).toBe(1);
    expect(st.provisionOk).toBe(1);
    expect(st.provisionError).toBe(1);
  });

  it('R6 (ALM-C) : alarms24h/7d = TRANSITIONS du store timeline (to ≠ ok), pas des règles', () => {
    const s = fresh();
    s.createRule(rule());
    const r1 = s.listRules()[0];
    s.updateRule(r1.id, { lastAlarmAt: Date.now() }); // ancienne sémantique : ne compte PLUS
    const now = Date.now();
    const dayMs = 86_400_000;
    const events = [
      { t: now - 3_600_000, kind: 'alarm', to: 'crit' }, // ≤ 24 h → compté 24 h + 7 j
      { t: now - 2 * dayMs, kind: 'alarm', to: 'warn' }, // > 24 h, ≤ 7 j → compté 7 j
      { t: now - 8 * dayMs, kind: 'alarm', to: 'crit' }, // hors fenêtre 7 j
      { t: now - 3_600_000, kind: 'alarm', to: 'ok' }, // récupération → non compté
      { t: now - 3_600_000, kind: 'node', online: true }, // autre kind → non compté
    ];
    const timeline = { list: (sinceMs: number) => events.filter((e) => e.t >= sinceMs) } as unknown as TimelineEventStore;
    const st = s.stats({ timeline });
    expect(st.alarms24h).toBe(1);
    expect(st.alarms7d).toBe(2);
    // sans timeline (mocks) → 0 (jamais l'ancien comptage par règle)
    expect(s.stats().alarms24h).toBe(0);
  });

  it('R6/R7b (ALM-C) : KPIs en alarme / inconnues / acquittées / en maintenance', () => {
    const s = fresh();
    s.createRule(rule({ name: 'r-crit' }));
    s.createRule(rule({ name: 'r-unknown' }));
    s.createRule(rule({ name: 'r-ack' }));
    // cible DIFFÉRENTE (vmid 200) → non couverte par la fenêtre scope=vm vmid=100
    s.createRule(rule({ name: 'r-hors', target: { kind: 'vm', endpointId: 'e1', vmid: 200, label: 'vm-200' } }));
    const [rc, ru, ra] = s.listRules();
    s.updateRule(rc.id, { currentState: 'crit' });
    s.updateRule(ru.id, { currentState: 'unknown' });
    s.updateRule(ra.id, { acknowledgedAt: Date.now(), acknowledgedBy: 'alice' });
    const now = Date.now();
    const win = {
      id: 'w1',
      scope: 'vm',
      endpointId: 'e1',
      vmid: 100,
      start: now - 3_600_000,
      end: now + 3_600_000,
      motif: 'test',
      author: 'alice',
      effects: { alarms: 'muted', drift: 'planned', statusPage: 'banner' },
    };
    const maintenance = { list: () => [win] } as unknown as MaintenanceWindowStore;
    const st = s.stats({ maintenance });
    expect(st.inAlarmNow).toBe(1);
    expect(st.unknownNow).toBe(1);
    expect(st.ackedNow).toBe(1);
    // r-crit/r-unknown/r-ack couverts (vmid 100) ; r-hors (vmid 200) non.
    expect(st.inMaintenance).toBe(3);
  });

  it('seedNscaFile est stable (version 1)', () => {
    expect(seedNscaFile().version).toBe(1);
  });

  it('secrets .env : prévalent sur les valeurs du JSON (getConfig merge)', () => {
    const s = new NscaStore(file, logger, { restToken: 'env-token', nscaPassword: 'env-nsca', clapiPassword: 'env-clapi' });
    s.init();
    s.setConfig({ restToken: 'json-token', clapiPassword: 'json-clapi' });
    s.setConfig({ nsca: { password: 'json-nsca' } });
    // getConfig applique la prévalence .env
    const c = s.getConfig();
    expect(c.restToken).toBe('env-token');
    expect(c.clapiPassword).toBe('env-clapi');
    expect(c.nsca.password).toBe('env-nsca');
    // les autres champs du JSON sont conservés
    expect(c.enabled).toBe(false);
    // le JSON stocké n'est PAS modifié par l'override (pas de persistance de l'env)
    const s2 = new NscaStore(file, logger);
    s2.init();
    expect(s2.getConfig().restToken).toBe('json-token');
    expect(s2.getConfig().nsca.password).toBe('json-nsca');
  });

  it('envSecretFlags : true seulement si le secret .env est renseigné', () => {
    const s = new NscaStore(file, logger, { restToken: 'tok', nscaPassword: '', clapiPassword: '' });
    s.init();
    expect(s.envSecretFlags()).toEqual({ restToken: true, nscaPassword: false, clapiPassword: false });
  });

  it('sans secrets .env : getConfig renvoie la config du JSON telle quelle', () => {
    const s = fresh();
    s.setConfig({ restToken: 'json-token' });
    expect(s.getConfig().restToken).toBe('json-token');
    expect(s.envSecretFlags()).toEqual({ restToken: false, nscaPassword: false, clapiPassword: false });
  });

  // ---------- Hôtes gérés (orphelins — GitHub #21) ----------

  it('seed : managedHosts vide par défaut', () => {
    const s = fresh();
    expect(s.listManagedHosts()).toEqual([]);
    expect(s.isManagedHost('vm-100')).toBe(false);
  });

  it('addManagedHost enregistre (idempotent, pas de doublon) + persistance', () => {
    const s = fresh();
    s.addManagedHost('vm-100', 'linux');
    s.addManagedHost('vm-100', 'windows'); // doublon → ignoré (poller d'origine conservé)
    expect(s.listManagedHosts()).toEqual([{ host: 'vm-100', pollerId: 'linux' }]);
    expect(s.isManagedHost('vm-100')).toBe(true);
    // rechargé depuis le disque
    const s2 = fresh();
    expect(s2.listManagedHosts()).toEqual([{ host: 'vm-100', pollerId: 'linux' }]);
  });

  it('removeManagedHost retire l\'hôte (et ne réécrit pas si absent)', () => {
    const s = fresh();
    s.addManagedHost('vm-100', 'linux');
    s.addManagedHost('vm-200', 'linux');
    s.removeManagedHost('vm-100');
    expect(s.isManagedHost('vm-100')).toBe(false);
    expect(s.isManagedHost('vm-200')).toBe(true);
    expect(s.listManagedHosts()).toEqual([{ host: 'vm-200', pollerId: 'linux' }]);
  });

  it('migration orphelin : un fichier sans managedHosts reçoit [] (GitHub #21)', () => {
    const s1 = fresh();
    s1.createRule(rule());
    // Simule un fichier écrit avant la gestion des orphelins (champ absent).
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    delete raw.managedHosts;
    writeFileSync(file, JSON.stringify(raw, null, 2));
    const s2 = new NscaStore(file, logger);
    s2.init();
    expect(s2.listManagedHosts()).toEqual([]);
    // le champ est ré-écrit (persisté) après migration
    const raw2 = JSON.parse(readFileSync(file, 'utf8'));
    expect(raw2.managedHosts).toEqual([]);
  });

  it('setConfig : orphanSweepMinutes persisté + défaut 30 si absent', () => {
    const s = fresh();
    expect(s.getConfig().orphanSweepMinutes).toBe(30); // défaut
    s.setConfig({ orphanSweepMinutes: 15 });
    expect(s.getConfig().orphanSweepMinutes).toBe(15);
    const s2 = fresh();
    expect(s2.getConfig().orphanSweepMinutes).toBe(15); // persisté
    s2.setConfig({ orphanSweepMinutes: 0 }); // 0 = off
    expect(s2.getConfig().orphanSweepMinutes).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// R3 (ALM-A.3, plan 16) — séparation définition / état :
// data/alarm-runtime.json (état, écrit par le moteur, 1 écriture/passages),
// migration tolérante depuis les fichiers historiques à état inline, purge au
// démarrage, API publique inchangée (AlarmRule fusionnés).
// ---------------------------------------------------------------------------

describe('NscaStore — R3 séparation définition / état (ALM-A.3)', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    vi.mocked(fspWriteFile).mockClear();
    dir = mkdtempSync(path.join(tmpdir(), 'nsca-runtime-'));
    file = path.join(dir, 'centreon-nsca.json');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function fresh(): NscaStore {
    const s = new NscaStore(file, logger);
    s.init();
    return s;
  }

  /** Fichier HISTORIQUE : règles avec état inline, pas d'alarm-runtime.json. */
  function seedLegacy(rules: unknown[]): void {
    const f = seedNscaFile();
    f.config.enabled = true;
    f.rules = rules as ReturnType<typeof seedNscaFile>['rules'];
    writeFileSync(file, JSON.stringify(f, null, 2));
  }

  it('1000 règles × 1 passage = UNE écriture runtime (aucune réécriture des définitions)', async () => {
    // Fichier pré-peuplé (1000 règles minimales) — évite 1000 createRule persistés.
    const rules = Array.from({ length: 1000 }, (_, i) => ({
      id: `rule_${String(i).padStart(4, '0')}`,
      createdAt: '2026-12-17T00:00:00.000Z',
      updatedAt: '2026-12-17T00:00:00.000Z',
      name: `r${i}`,
      target: { kind: 'vm', endpointId: 'e1', vmid: i, label: `vm-${i}` },
      metric: 'cpu_pct',
      operator: '>',
      threshold: 90,
      confirmSeconds: 0,
      severity: 'crit',
      pollerId: 'linux',
      centreonHost: `vm-${i}`,
      centreonService: `Svc-${i}`,
      messageTemplate: 'x',
      active: true,
      recoveryThreshold: null,
      suppressSeconds: 0,
      acknowledgedAt: null,
      acknowledgedBy: null,
      provisionStatus: 'ok',
      provisionMessage: '',
    }));
    seedLegacy(rules);
    const s = fresh();
    expect(s.listRules()).toHaveLength(1000);
    // Passage : 1000 mises à jour d'état (transitions/heartbeats du moteur).
    vi.mocked(fspWriteFile).mockClear();
    const writesAvant = 0;
    for (const r of s.listRules()) {
      s.updateRule(r.id, { currentState: 'crit', lastOutput: `alarme r${r.id}` });
    }
    expect(writesAvant).toBe(0);
    expect(runtimeWrites(dir)).toBe(0); // RIEN n'est écrit avant le flush
    await s.flushRuntime();
    expect(runtimeWrites(dir)).toBe(1); // UNE écriture pour tout le passage
    // L'état est bien persisté (reload = états restaurés).
    const s2 = fresh();
    expect(s2.listRules().every((r) => r.currentState === 'crit')).toBe(true);
    expect(s2.listRules().every((r) => r.lastOutput.startsWith('alarme '))).toBe(true);
  });

  it('les champs de DÉFINITION restent écrits immédiatement (actions utilisateur)', async () => {
    const s = fresh();
    const r = s.createRule(rule());
    vi.mocked(fspWriteFile).mockClear();
    // Ack (définition) → persisté immédiatement (lecture disque directe).
    s.updateRule(r.id, { acknowledgedAt: 123, acknowledgedBy: 'admin' });
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    expect(raw.rules[0].acknowledgedBy).toBe('admin');
    // …mais l'état n'est PAS dans les définitions après flush.
    s.updateRule(r.id, { currentState: 'warn' });
    await s.flushRuntime();
    const raw2 = JSON.parse(readFileSync(file, 'utf8'));
    expect(raw2.rules[0].currentState).toBeUndefined();
    expect(raw2.rules[0].acknowledgedBy).toBe('admin'); // définition conservée
    const rt = JSON.parse(readFileSync(path.join(dir, 'alarm-runtime.json'), 'utf8'));
    expect(rt.states[r.id].currentState).toBe('warn');
  });

  it('redémarrage → états restaurés depuis alarm-runtime.json (currentState, lastOkSendAt, pendingResend)', async () => {
    const s1 = fresh();
    const r = s1.createRule(rule());
    s1.updateRule(r.id, {
      currentState: 'crit',
      lastAlarmAt: 111,
      lastOkSendAt: 222,
      pendingResend: { frame: 'h\tsvc\t2\tout\n', attempts: 2, nextAt: 333 },
    });
    await s1.flushRuntime();
    const s2 = fresh();
    const r2 = s2.ruleById(r.id)!;
    expect(r2.currentState).toBe('crit');
    expect(r2.lastAlarmAt).toBe(111);
    expect(r2.lastOkSendAt).toBe(222);
    expect(r2.pendingResend).toEqual({ frame: 'h\tsvc\t2\tout\n', attempts: 2, nextAt: 333 });
  });

  it('migration tolérante : état inline historique → extrait dans le runtime, définitions allégées', () => {
    seedLegacy([
      {
        id: 'rule_legacy1',
        createdAt: '2026-12-17T00:00:00.000Z',
        updatedAt: '2026-12-17T00:00:00.000Z',
        name: 'legacy',
        target: { kind: 'vm', endpointId: 'e1', vmid: 1, label: 'vm-1' },
        metric: 'cpu_pct', operator: '>', threshold: 90, confirmSeconds: 0,
        severity: 'crit', pollerId: 'linux', centreonHost: 'vm-1', centreonService: 'S',
        messageTemplate: 'x', active: true, recoveryThreshold: null, suppressSeconds: 0,
        acknowledgedAt: null, acknowledgedBy: null, provisionStatus: 'ok', provisionMessage: '',
        // État inline (fichier pré-R3) :
        currentState: 'crit', lastAlarmAt: 999, lastOkSendAt: null,
        lastOutput: 'boom', lastSendState: 'ok', lastSendMessage: '', pendingResend: null,
      },
    ]);
    const s = fresh();
    const r = s.listRules()[0];
    expect(r.currentState).toBe('crit'); // l'état est LU (fusion)
    expect(r.lastAlarmAt).toBe(999);
    // Le runtime a été écrit, les définitions réécrites SANS l'état.
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    expect(raw.rules[0].currentState).toBeUndefined();
    expect(raw.rules[0].lastAlarmAt).toBeUndefined();
    const rt = JSON.parse(readFileSync(path.join(dir, 'alarm-runtime.json'), 'utf8'));
    expect(rt.states[r.id].currentState).toBe('crit');
    expect(rt.states[r.id].lastAlarmAt).toBe(999);
    // Round-trip : un nouveau store relit exactement le même état.
    const s2 = fresh();
    expect(s2.listRules()[0]).toEqual(r);
  });

  it('démarrage : les ids de règles disparues sont purgés du runtime ; runtime corrompu → réextraction', () => {
    const s1 = fresh();
    const r1 = s1.createRule(rule());
    const r2 = s1.createRule(rule({ name: 'r2' }));
    s1.deleteRule(r2.id);
    // État orphelin injecté dans le runtime (règle supprimée sans purge).
    const rt = JSON.parse(readFileSync(path.join(dir, 'alarm-runtime.json'), 'utf8'));
    rt.states['rule_disparue'] = { currentState: 'crit', lastAlarmAt: 1, lastOkSendAt: null, lastOutput: 'x', lastSendState: null, lastSendMessage: '', pendingResend: null };
    writeFileSync(path.join(dir, 'alarm-runtime.json'), JSON.stringify(rt));
    const s2 = fresh();
    expect(s2.ruleById(r1.id)).toBeDefined();
    const rt2 = JSON.parse(readFileSync(path.join(dir, 'alarm-runtime.json'), 'utf8'));
    expect(rt2.states['rule_disparue']).toBeUndefined(); // purgé
    // Runtime corrompu → warn + réextraction des définitions (pas de throw).
    writeFileSync(path.join(dir, 'alarm-runtime.json'), '{oops');
    const s3 = fresh();
    expect(s3.listRules()[0].id).toBe(r1.id); // état par défaut (définitions allégées)
    expect(s3.listRules()[0].currentState).toBe('ok');
  });

  it('flushRuntime est idempotent (rien à flush → aucune écriture)', async () => {
    const s = fresh();
    s.createRule(rule());
    await s.flushRuntime(); // flush du createRule éventuel
    vi.mocked(fspWriteFile).mockClear();
    await s.flushRuntime();
    expect(runtimeWrites(dir)).toBe(0);
  });
});
