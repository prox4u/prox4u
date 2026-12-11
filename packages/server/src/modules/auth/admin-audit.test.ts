import { appendFileSync, mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AdminAuditStore } from './admin-audit.js';

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

describe('AdminAuditStore', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'admin-audit-'));
    file = path.join(dir, 'admin-audit.jsonl');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('init crée le fichier vide (idempotent)', () => {
    const store = new AdminAuditStore(file, logger);
    store.init();
    expect(existsSync(file)).toBe(true);
    store.init(); // idempotent
    expect(readFileSync(file, 'utf8')).toBe('');
  });

  it('append écrit une ligne JSON valide, readAll la relit', () => {
    const store = new AdminAuditStore(file, logger);
    store.init();
    store.append({ id: 'u_1', username: 'admin' }, 'user.create', 'alice', { role: 'user' });
    const raw = readFileSync(file, 'utf8');
    expect(raw.trim().split('\n')).toHaveLength(1);
    const entries = store.readAll();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ actor: { id: 'u_1', username: 'admin' }, action: 'user.create', target: 'alice' });
    expect(entries[0].details).toEqual({ role: 'user' });
    expect(entries[0].t).toEqual(expect.any(String));
  });

  it('omet target/details quand absents', () => {
    const store = new AdminAuditStore(file, logger);
    store.init();
    store.append({ id: 'u_1', username: 'admin' }, 'group.delete', 'Auditeurs');
    store.append({ id: 'u_1', username: 'admin' }, 'catalog.sync');
    const [a, b] = store.readAll();
    expect(a.target).toBe('Auditeurs');
    expect(a.details).toBeUndefined();
    expect(b.target).toBeUndefined();
    expect(b.details).toBeUndefined();
  });

  it('plusieurs append → ordre chronologique conservé', () => {
    const store = new AdminAuditStore(file, logger);
    store.init();
    store.append({ id: 'u_1', username: 'admin' }, 'user.create', 'a');
    store.append({ id: 'u_1', username: 'admin' }, 'user.create', 'b');
    store.append({ id: 'u_1', username: 'admin' }, 'user.create', 'c');
    const entries = store.readAll();
    expect(entries.map((e) => e.target)).toEqual(['a', 'b', 'c']);
  });

  it('tronque aux N entrées les plus récentes au-delà du plafond', () => {
    const store = new AdminAuditStore(file, logger, 5);
    store.init();
    for (let i = 0; i < 8; i++) store.append({ id: 'u_1', username: 'admin' }, 'user.create', `u${i}`);
    const entries = store.readAll();
    expect(entries).toHaveLength(5);
    // conserve les plus récentes (u3..u7)
    expect(entries.map((e) => e.target)).toEqual(['u3', 'u4', 'u5', 'u6', 'u7']);
  });

  it('readAll ignore les lignes corrompues', () => {
    const store = new AdminAuditStore(file, logger);
    store.init();
    store.append({ id: 'u_1', username: 'admin' }, 'user.create', 'a');
    // ligne invalide injectée
    appendFileSync(file, '{pas du json}\n');
    store.append({ id: 'u_1', username: 'admin' }, 'user.create', 'b');
    const entries = store.readAll();
    expect(entries).toHaveLength(2);
    expect(entries.map((e) => e.target)).toEqual(['a', 'b']);
  });

  it('readAll sur fichier absent → []', () => {
    const store = new AdminAuditStore(path.join(dir, 'inexistant.jsonl'), logger);
    expect(store.readAll()).toEqual([]);
  });
});

// --- Intégrité cryptographique (issue #15) -----------------------------------

describe('AdminAuditStore — intégrité (issue #15)', () => {
  const KEY = 'test-key-0123456789abcdef';
  const ACTOR = { id: 'u_1', username: 'admin' };
  let dir: string;
  let file: string;
  let anchor: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'admin-audit-'));
    file = path.join(dir, 'admin-audit.jsonl');
    anchor = path.join(dir, 'admin-audit.anchor.json');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const lines = (): string[] => readFileSync(file, 'utf8').split('\n').filter((l) => l.length > 0);

  const editLine = (n: number, patch: (obj: Record<string, unknown>) => void): void => {
    const ls = lines();
    const obj = JSON.parse(ls[n - 1]) as Record<string, unknown>;
    patch(obj);
    ls[n - 1] = JSON.stringify(obj);
    writeFileSync(file, ls.join('\n') + '\n');
  };

  it('signe les append (seq/prev/sig) + ancre ; verify → tout valide', () => {
    const store = new AdminAuditStore(file, logger, undefined, KEY);
    store.init();
    store.append(ACTOR, 'user.create', 'alice', { role: 'user' });
    store.append(ACTOR, 'group.delete', 'Auditeurs');
    const report = store.verify();
    expect(report).toMatchObject({
      keyAvailable: true, total: 2, corrupt: 0, signed: 2, legacy: 0, valid: 2, truncated: false, anchor: 'ok',
    });
    expect(report.tampered).toEqual([]);
    const entries = store.readAll();
    expect(entries[0].seq).toBe(1);
    expect(entries[0].prev).toBe('GENESIS'); // tête de chaîne
    expect(entries[1].seq).toBe(2);
    expect(entries[1].prev).toMatch(/^[0-9a-f]{64}$/); // hash canonique de la ligne 1
    expect(entries[0].sig).toMatch(/^[0-9a-f]{64}$/);
    expect(existsSync(anchor)).toBe(true); // ancre écrite
  });

  it('sans clé : comportement legacy inchangé, verify → keyAvailable false', () => {
    const store = new AdminAuditStore(file, logger);
    store.init();
    store.append(ACTOR, 'user.create', 'alice');
    expect(store.readAll()[0].sig).toBeUndefined();
    expect(store.readAll()[0].seq).toBeUndefined();
    expect(existsSync(anchor)).toBe(false); // pas d'ancre sans clé
    const report = store.verify();
    expect(report.keyAvailable).toBe(false);
    expect(report.legacy).toBe(1);
    expect(report.signed).toBe(0);
    expect(report.anchor).toBe('unchecked');
    expect(report.truncated).toBe(false);
  });

  it('clé ajoutée après coup : anciennes entrées legacy, nouvelles signées', () => {
    const legacyStore = new AdminAuditStore(file, logger);
    legacyStore.init();
    legacyStore.append(ACTOR, 'user.create', 'old');
    const store = new AdminAuditStore(file, logger, undefined, KEY);
    store.append(ACTOR, 'user.create', 'new');
    const report = store.verify();
    expect(report).toMatchObject({ total: 2, signed: 1, legacy: 1, valid: 1, truncated: false, anchor: 'ok' });
    expect(report.tampered).toEqual([]);
  });

  it('modification d\u2019un champ → signature invalide + chaîne rompue ensuite', () => {
    const store = new AdminAuditStore(file, logger, undefined, KEY);
    store.init();
    store.append(ACTOR, 'user.create', 'alice');
    store.append(ACTOR, 'user.create', 'bob');
    editLine(1, (o) => { o.target = 'MALLORY'; });
    const report = store.verify();
    expect(report.valid).toBe(0);
    expect(report.tampered).toEqual([
      { line: 1, seq: 1, reason: 'signature' },
      { line: 2, seq: 2, reason: 'chain' }, // le prev de la ligne 2 chainait la ligne 1 d'origine
    ]);
    expect(report.truncated).toBe(true);
  });

  it('prev modifié (sig encore valide car prev non couverte) → chaîne rompue détectée', () => {
    const store = new AdminAuditStore(file, logger, undefined, KEY);
    store.init();
    store.append(ACTOR, 'user.create', 'alice');
    store.append(ACTOR, 'user.create', 'bob');
    editLine(2, (o) => { o.prev = 'ff'.repeat(32); });
    const report = store.verify();
    expect(report.valid).toBe(1); // ligne 1 intacte
    expect(report.tampered).toEqual([{ line: 2, seq: 2, reason: 'chain' }]);
    expect(report.truncated).toBe(true);
  });

  it('seq modifié → signature invalide (seq couverte par le HMAC)', () => {
    const store = new AdminAuditStore(file, logger, undefined, KEY);
    store.init();
    store.append(ACTOR, 'user.create', 'alice');
    store.append(ACTOR, 'user.create', 'bob');
    editLine(2, (o) => { o.seq = 99; });
    const report = store.verify();
    expect(report.valid).toBe(1);
    expect(report.tampered.some((x) => x.line === 2 && x.reason === 'signature')).toBe(true);
  });

  it('suppression au milieu → chaîne rompue + ancre désynchronisée', () => {
    const store = new AdminAuditStore(file, logger, undefined, KEY);
    store.init();
    store.append(ACTOR, 'user.create', 'a');
    store.append(ACTOR, 'user.create', 'b');
    store.append(ACTOR, 'user.create', 'c');
    const ls = lines();
    writeFileSync(file, [ls[0], ls[2]].join('\n') + '\n'); // supprime la ligne 2 (b)
    const report = store.verify();
    expect(report.signed).toBe(2);
    expect(report.valid).toBe(1); // a intacte (tête, GENESIS)
    expect(report.tampered).toEqual([{ line: 2, seq: 3, reason: 'chain' }]); // c chainait b
    expect(report.truncated).toBe(true);
    expect(report.anchor).toBe('mismatch');
  });

  it('suppression en tête → GENESIS attendu sur la nouvelle première ligne signée', () => {
    const store = new AdminAuditStore(file, logger, undefined, KEY);
    store.init();
    store.append(ACTOR, 'user.create', 'a');
    store.append(ACTOR, 'user.create', 'b');
    store.append(ACTOR, 'user.create', 'c');
    const ls = lines();
    writeFileSync(file, [ls[1], ls[2]].join('\n') + '\n'); // supprime la ligne 1 (a)
    const report = store.verify();
    expect(report.valid).toBe(1); // c chainé sur b : intact
    expect(report.tampered).toEqual([{ line: 1, seq: 2, reason: 'chain' }]); // b n'est plus en tête
    expect(report.truncated).toBe(true);
    expect(report.anchor).toBe('mismatch');
  });

  it('suppression en queue → ancre désynchronisée (troncature)', () => {
    const store = new AdminAuditStore(file, logger, undefined, KEY);
    store.init();
    store.append(ACTOR, 'user.create', 'a');
    store.append(ACTOR, 'user.create', 'b');
    store.append(ACTOR, 'user.create', 'c');
    const ls = lines();
    writeFileSync(file, [ls[0], ls[1]].join('\n') + '\n'); // supprime la dernière (c)
    const report = store.verify();
    expect(report.valid).toBe(2); // a et b : chaîne intacte
    expect(report.tampered).toEqual([]);
    expect(report.truncated).toBe(true); // seule l'ancre le voit
    expect(report.anchor).toBe('mismatch');
  });

  it('ancre altérée → tampered (sans troncature)', () => {
    const store = new AdminAuditStore(file, logger, undefined, KEY);
    store.init();
    store.append(ACTOR, 'user.create', 'a');
    const doc = JSON.parse(readFileSync(anchor, 'utf8')) as Record<string, unknown>;
    doc.count = 99;
    writeFileSync(anchor, JSON.stringify(doc));
    const report = store.verify();
    expect(report.anchor).toBe('tampered');
    expect(report.truncated).toBe(false);
    expect(report.valid).toBe(1);
  });

  it('ancre absente → missing (non bloquant)', () => {
    const store = new AdminAuditStore(file, logger, undefined, KEY);
    store.init();
    store.append(ACTOR, 'user.create', 'a');
    rmSync(anchor);
    const report = store.verify();
    expect(report.anchor).toBe('missing');
    expect(report.truncated).toBe(false);
    expect(report.valid).toBe(1);
  });

  it('rotation : tête re-marquée GENESIS, vérification intacte après troncature légitime', () => {
    const store = new AdminAuditStore(file, logger, 3, KEY);
    store.init();
    for (let i = 0; i < 5; i++) store.append(ACTOR, 'user.create', `u${i}`);
    const entries = store.readAll();
    expect(entries.map((e) => e.target)).toEqual(['u2', 'u3', 'u4']);
    expect(entries[0].prev).toBe('GENESIS'); // tête re-marquée par la rotation
    expect(entries[0].seq).toBe(3);
    const report = store.verify();
    expect(report).toMatchObject({ total: 3, signed: 3, valid: 3, truncated: false, anchor: 'ok' });
    expect(report.tampered).toEqual([]);
  });

  it('ligne corrompue au milieu → comptée corrupt, le reste vérifié', () => {
    const store = new AdminAuditStore(file, logger, undefined, KEY);
    store.init();
    store.append(ACTOR, 'user.create', 'a');
    appendFileSync(file, '{pas du json}\n');
    store.append(ACTOR, 'user.create', 'b'); // chainé sur a (la corrompue saute)
    const report = store.verify();
    expect(report).toMatchObject({ total: 2, corrupt: 1, signed: 2, valid: 2, legacy: 0, truncated: false, anchor: 'ok' });
  });

  it('clé retirée ensuite : signatures non recomputables (keyAvailable false)', () => {
    const store = new AdminAuditStore(file, logger, undefined, KEY);
    store.init();
    store.append(ACTOR, 'user.create', 'a');
    const storeNoKey = new AdminAuditStore(file, logger);
    const report = storeNoKey.verify();
    expect(report.keyAvailable).toBe(false);
    expect(report.signed).toBe(1);
    expect(report.valid).toBe(0);
    expect(report.tampered).toEqual([]);
    expect(report.anchor).toBe('unchecked');
  });

  it('insertion d\u2019une ligne → chaîne rompue + ancre désynchronisée', () => {
    const store = new AdminAuditStore(file, logger, undefined, KEY);
    store.init();
    store.append(ACTOR, 'user.create', 'a');
    store.append(ACTOR, 'user.create', 'b');
    const forged = JSON.stringify({
      t: '2026-12-11T09:00:00.000Z', actor: ACTOR, action: 'user.create', target: 'forgee',
      seq: 99, prev: 'ee'.repeat(32), sig: 'ff'.repeat(32),
    });
    const ls = lines();
    writeFileSync(file, [ls[0], forged, ls[1]].join('\n') + '\n'); // insérée au milieu
    const report = store.verify();
    expect(report.signed).toBe(3);
    expect(report.tampered.length).toBeGreaterThanOrEqual(1);
    expect(report.truncated).toBe(true);
    expect(report.anchor).toBe('mismatch');
  });
});
