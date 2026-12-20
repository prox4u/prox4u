import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StatusPageStore, dayKey } from './store.js';

describe('StatusPageStore (H3 #58)', () => {
  let dir: string;
  let file: string;
  let store: StatusPageStore;
  const warns: string[] = [];
  const logger = { warn: (m: string) => warns.push(m) } as never;
  /** Horloge figée (déterminisme du throttle 60 s). */
  const NOW = Date.parse('2026-12-11T12:00:00Z');

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    dir = mkdtempSync(path.join(tmpdir(), 'statuspage-'));
    file = path.join(dir, 'status-page.json');
    warns.length = 0;
    store = new StatusPageStore(file, logger);
  });
  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  it('init : crée le fichier avec les défauts (désactivé, pas de clé)', () => {
    store.init();
    expect(existsSync(file)).toBe(true);
    const cfg = store.get();
    expect(cfg.enabled).toBe(false);
    expect(cfg.key).toBeUndefined();
    expect(cfg.maintenance).toEqual({ active: false, message: '' });
    expect(cfg.uptime).toEqual({});
  });

  it('init : recharge un fichier existant (clé conservée)', () => {
    store.init();
    store.update({ regenerateKey: true });
    const key = store.get().key;
    const store2 = new StatusPageStore(file, logger);
    store2.init();
    expect(store2.get().key).toBe(key);
  });

  it('update : toggle + maintenance', () => {
    store.init();
    store.update({ enabled: true, maintenance: { active: true, message: 'Migration réseau' } });
    const cfg = store.get();
    expect(cfg.enabled).toBe(true);
    expect(cfg.maintenance).toEqual({ active: true, message: 'Migration réseau' });
    // persistance
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { enabled: boolean };
    expect(raw.enabled).toBe(true);
  });

  it('regenerateKey : clé hex 32 générée, retournée UNE fois, masquée à la relecture', () => {
    store.init();
    const k1 = store.update({ regenerateKey: true });
    expect(k1).toMatch(/^[0-9a-f]{32}$/);
    const k2 = store.update({ regenerateKey: true });
    expect(k2).toMatch(/^[0-9a-f]{32}$/);
    expect(k2).not.toBe(k1);
    expect(store.get().key).toBe(k2);
    const view = store.adminView();
    expect(view.keySet).toBe(true);
    expect(view.keyMasked).toBe(`••••${k2!.slice(-4)}`);
    expect(JSON.stringify(view)).not.toContain(k2); // jamais de clair dans la vue
  });

  it('adminView sans clé : keySet false, keyMasked null', () => {
    store.init();
    const view = store.adminView();
    expect(view.keySet).toBe(false);
    expect(view.keyMasked).toBeNull();
  });

  it('recordTick + flush : accumulation fusionnée dans le fichier, uptimePct exact', () => {
    store.init();
    const now = Date.parse('2026-12-11T12:00:00Z');
    const day = dayKey(now);
    store.recordTick('ep1', true, now);
    store.recordTick('ep1', true, now + 5000);
    store.recordTick('ep1', false, now + 10_000);
    store.recordTick('ep2', true, now);
    expect(store.uptimePct('ep1')).toBeNull(); // pas encore flushé
    store.flush(now);
    expect(store.uptimePct('ep1')).toBe(66.7); // 2/3
    expect(store.uptimePct('ep2')).toBe(100);
    expect(store.uptimePct('inconnu')).toBeNull();
    // fusion + persistance
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { uptime: Record<string, Record<string, { ticks: number; upTicks: number }>> };
    expect(raw.uptime.ep1![day]).toEqual({ ticks: 3, upTicks: 2 });
  });

  it('flush throttled : recordTick à +61 s déclenche l\'écriture', () => {
    store.init();
    const now = Date.parse('2026-12-11T12:00:00Z');
    store.recordTick('ep1', true, now);
    store.recordTick('ep1', true, now + 61_000); // ≥ 60 s depuis le dernier flush (init)
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { uptime: Record<string, unknown> };
    expect(raw.uptime.ep1).toBeDefined();
  });

  it('purge 30 j : les jours anciens sont retirés au flush', () => {
    store.init();
    const now = Date.parse('2026-12-11T12:00:00Z');
    const oldDay = dayKey(now - 31 * 24 * 3600 * 1000);
    const freshDay = dayKey(now - 1 * 24 * 3600 * 1000);
    // injection directe d'un jour périmé dans le fichier
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { uptime: Record<string, Record<string, unknown>> };
    raw.uptime['ep1'] = { [oldDay]: { ticks: 100, upTicks: 100 }, [freshDay]: { ticks: 10, upTicks: 9 } };
    writeFileSync(file, JSON.stringify(raw));
    const store2 = new StatusPageStore(file, logger);
    store2.init(); // init purge
    expect(store2.uptimePct('ep1')).toBe(90); // seul le jour frais compte
  });

  it('recordTick ne jette jamais (répertoire parent illisible)', () => {
    // « un-fichier » est un FICHIER → mkdirSync du parent échoue (ENOTDIR)
    // immédiatement. (Ne pas utiliser /proc/… : mkdirSync recursive y BLOQUE.)
    writeFileSync(path.join(dir, 'un-fichier'), 'x');
    const bad = new StatusPageStore(path.join(dir, 'un-fichier', 'status-page.json'), logger);
    bad.init();
    expect(() => bad.recordTick('ep1', true)).not.toThrow();
  });
});