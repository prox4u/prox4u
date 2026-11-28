import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AuditAckStore } from './acks.js';

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const KEY = 'network.bridge_without_ports|node|ep1|n1||';

describe('AuditAckStore', () => {
  let dir: string;
  let file: string;
  let store: AuditAckStore;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'audit-acks-'));
    file = path.join(dir, 'audit-acks.json');
    store = new AuditAckStore(file, logger);
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('init crée un fichier vide au 1er démarrage (chmod 600)', () => {
    store.init();
    expect(existsSync(file)).toBe(true);
    expect(store.list()).toEqual([]);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ acks: {} });
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('ack persiste puis re-charge au nouvel init', () => {
    store.init();
    store.ack(KEY, 'admin');
    const reloaded = new AuditAckStore(file, logger);
    reloaded.init();
    expect(reloaded.list()).toEqual([{ key: KEY, ackedBy: 'admin', ackedAt: expect.any(String) }]);
    expect(reloaded.has(KEY)).toBe(true);
  });

  it('ack est idempotent (re-ack met à jour qui/quand)', () => {
    store.init();
    const first = store.ack(KEY, 'admin');
    const second = store.ack(KEY, 'jerome');
    expect(store.list()).toHaveLength(1);
    expect(store.list()[0].ackedBy).toBe('jerome');
    expect(second.ackedAt >= first.ackedAt).toBe(true);
  });

  it('unack retire la clé (true si elle existait, false sinon)', () => {
    store.init();
    store.ack(KEY, 'admin');
    expect(store.unack(KEY)).toBe(true);
    expect(store.list()).toEqual([]);
    expect(store.unack(KEY)).toBe(false);
  });

  it('list renvoie une copie (mutation sans effet)', () => {
    store.init();
    store.ack(KEY, 'admin');
    const copy = store.list();
    copy[0].ackedBy = 'muté';
    expect(store.list()[0].ackedBy).toBe('admin');
  });

  it('clear efface tous les acknowledged', () => {
    store.init();
    store.ack(KEY, 'admin');
    store.ack('autre|clé', 'admin');
    store.clear();
    expect(store.list()).toEqual([]);
  });

  it('init fail-fast si JSON corrompu', () => {
    writeFileSync(file, '{ pas du json');
    expect(() => store.init()).toThrow(/invalide \(JSON\)/);
  });

  it('init fail-fast si `acks` n’est pas un objet', () => {
    writeFileSync(file, JSON.stringify({ acks: [1, 2] }));
    expect(() => store.init()).toThrow(/`acks` doit être un objet/);
  });

  it('init fail-fast si une entrée est mal formée', () => {
    writeFileSync(file, JSON.stringify({ acks: { [KEY]: { ackedBy: 'admin' } } }));
    expect(() => store.init()).toThrow(/sans ackedBy\/ackedAt/);
  });
});
