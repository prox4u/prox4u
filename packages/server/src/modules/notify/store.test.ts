import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NotifyChannelStore } from './store.js';

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

describe('NotifyChannelStore', () => {
  let dir: string;
  let store: NotifyChannelStore;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'notify-'));
    file = path.join(dir, 'notify-channels.json');
    store = new NotifyChannelStore(file, logger);
    store.init();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('crée le fichier vide au 1er démarrage', () => {
    expect(store.list()).toHaveLength(0);
    expect(JSON.parse(readFileSync(file, 'utf8')).channels).toEqual([]);
  });

  it('CRUD + persistance rechargée depuis le disque', () => {
    const c = store.create({ name: 'Slack NOC', type: 'slack', url: 'https://hooks.slack.com/services/T/B/x', allowPrivate: false, enabled: true });
    expect(c.id).toMatch(/^nch_/);
    expect(c.stats).toEqual({ sentCount: 0, failCount: 0, lastSendAt: null, lastError: null });
    const store2 = new NotifyChannelStore(file, logger);
    store2.init();
    expect(store2.list()).toHaveLength(1);
    expect(store2.get(c.id)!.name).toBe('Slack NOC');
    expect(store2.update(c.id, { enabled: false })).toBe(true);
    expect(store2.get(c.id)!.enabled).toBe(false);
    expect(store2.update('inconnu', { enabled: true })).toBe(false);
    expect(store2.remove(c.id)).toBe(true);
    expect(store2.remove(c.id)).toBe(false);
    expect(store2.list()).toHaveLength(0);
  });

  it('byIds filtre + ignore les ids inconnus', () => {
    const a = store.create({ name: 'a', type: 'slack', url: 'https://a.example/h', allowPrivate: false, enabled: true });
    store.create({ name: 'b', type: 'discord', url: 'https://b.example/h', allowPrivate: false, enabled: true });
    expect(store.byIds([a.id, 'inconnu']).map((c) => c.id)).toEqual([a.id]);
    expect(store.byIds([])).toHaveLength(0);
  });

  it('recordResult met à jour les stats (succès + échec)', () => {
    const c = store.create({ name: 'a', type: 'ntfy', url: 'https://ntfy.sh/t', allowPrivate: false, enabled: true });
    store.recordResult(c.id, true);
    store.recordResult(c.id, false, 'HTTP 500 vers https://ntfy.sh/••••');
    const s = store.get(c.id)!.stats;
    expect(s.sentCount).toBe(1);
    expect(s.failCount).toBe(1);
    expect(s.lastError).toContain('HTTP 500');
    expect(s.lastSendAt).toBeTypeOf('number');
    expect(store.recordResult('inconnu', true)).toBe(false);
  });

  it('type inconnu → create/update jette', () => {
    expect(() => store.create({ name: 'x', type: 'matrix' as never, url: 'https://x/h', allowPrivate: false, enabled: true })).toThrow();
  });

  it('migration : champs absents (allowPrivate/enabled/stats) → défauts', () => {
    writeFileSync(file, JSON.stringify({ version: 1, channels: [{ id: 'c1', name: 'vieux', type: 'slack', url: 'https://hooks.slack.com/x', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }] }));
    const s2 = new NotifyChannelStore(file, logger);
    s2.init();
    const c = s2.list()[0];
    expect(c.allowPrivate).toBe(false);
    expect(c.enabled).toBe(true);
    expect(c.stats).toEqual({ sentCount: 0, failCount: 0, lastSendAt: null, lastError: null });
  });

  it('fichier corrompu → init fail-fast', () => {
    writeFileSync(file, '{ pas du json');
    expect(() => new NotifyChannelStore(file, logger).init()).toThrow();
  });
});