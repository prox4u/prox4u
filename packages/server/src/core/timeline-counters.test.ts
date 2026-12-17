import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TimelineStoredEvent } from '@prox4u/shared';
import { TimelineCountersStore, timelineDayKey } from './timeline-counters.js';

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const NOW = Date.now();

function alarm(over: Partial<TimelineStoredEvent> = {}): TimelineStoredEvent {
  return { t: NOW, kind: 'alarm', ruleId: 'r1', endpointId: 'e1', from: 'ok', to: 'warn', ...over };
}
function node(online: boolean, over: Partial<TimelineStoredEvent> = {}): TimelineStoredEvent {
  return { t: NOW, kind: 'node', endpointId: 'e1', node: 'pve1', online, ...over };
}

describe('TimelineCountersStore (socle S8.2 — D8)', () => {
  let dir: string;
  let store: TimelineCountersStore;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'timeline-counters-'));
    store = new TimelineCountersStore(dir, logger);
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('increment : alarm fire/clear + node up/down, document du jour', () => {
    store.increment(alarm({ to: 'warn' }));
    store.increment(alarm({ to: 'crit' }));
    store.increment(alarm({ from: 'warn', to: 'ok' }));
    store.increment(node(true));
    store.increment(node(false));
    const today = store.today();
    expect(today).toEqual({ alarmFire: 2, alarmClear: 1, nodeUp: 1, nodeDown: 1 });
    // document écrit sur disque, clé datée du jour (local)
    const file = path.join(dir, `${timelineDayKey(NOW)}.json`);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(today);
  });

  it('flip node sans état (online absent) → non compté ; kind inattendu → non compté', () => {
    store.increment(node(true, { online: undefined }));
    store.increment({ t: NOW, kind: 'task', endpointId: 'e1' } as unknown as TimelineStoredEvent);
    expect(store.today()).toEqual({ alarmFire: 0, alarmClear: 0, nodeUp: 0, nodeDown: 0 });
  });

  it('compteurs PAR JOURNÉE de l’événement (backfill → bonne clé)', () => {
    const yesterday = NOW - 26 * 3_600_000; // même journée si NOW est tôt le matin ? non : -26 h garantit la veille sauf après 2 h du matin
    store.increment(alarm({ t: yesterday, to: 'warn' }));
    const yKey = timelineDayKey(yesterday);
    const tKey = timelineDayKey(NOW);
    if (yKey === tKey) {
      // NOW < 02:00 locale — la veille = aujourd'hui : le compteur du jour bouge
      expect(store.today().alarmFire).toBe(1);
    } else {
      expect(store.today().alarmFire).toBe(0);
      expect(JSON.parse(readFileSync(path.join(dir, `${yKey}.json`), 'utf8')).alarmFire).toBe(1);
    }
  });

  it('today() : document corrompu / absent → zéros (jamais de throw)', () => {
    expect(store.today()).toEqual({ alarmFire: 0, alarmClear: 0, nodeUp: 0, nodeDown: 0 });
    writeFileSync(path.join(dir, `${timelineDayKey(NOW)}.json`), '{pas-du-json');
    expect(store.today()).toEqual({ alarmFire: 0, alarmClear: 0, nodeUp: 0, nodeDown: 0 });
    // champs partiels / NaN → normalisés à 0
    writeFileSync(path.join(dir, `${timelineDayKey(NOW)}.json`), JSON.stringify({ alarmFire: 3, alarmClear: 'x', nodeUp: -1 }));
    expect(store.today()).toEqual({ alarmFire: 3, alarmClear: 0, nodeUp: 0, nodeDown: 0 });
  });

  it('purgeOlderThan : journées entièrement hors rétention supprimées, les autres intactes', () => {
    const old = new Date();
    old.setDate(old.getDate() - 40);
    store.increment(alarm({ t: old.getTime() }));
    store.increment(alarm({ t: NOW - 2 * 3_600_000 })); // il y a 2 h (rétention 30 j → gardé)
    const removed = store.purgeOlderThan(30 * 24 * 3_600_000);
    expect(removed).toBe(1);
    expect(store.today().alarmFire).toBe(1); // aujourd'hui intact
  });

  it('purgeOlderThan : clé inattendue sous le préfixe → JAMAIS touchée (défensif)', () => {
    writeFileSync(path.join(dir, 'timeline-bizarre.json'), JSON.stringify({ alarmFire: 9 }));
    expect(store.purgeOlderThan(0)).toBe(0);
    expect(readFileSync(path.join(dir, 'timeline-bizarre.json'), 'utf8')).toContain('"alarmFire":9');
  });

  it('increment n’élève jamais (dir illisible : fichier au lieu de dossier)', () => {
    const bad = new TimelineCountersStore(path.join(dir, 'un-fichier.json'), logger);
    writeFileSync(path.join(dir, 'un-fichier.json'), 'x');
    expect(() => bad.increment(alarm())).not.toThrow();
    expect(() => bad.today()).not.toThrow();
    expect(() => bad.purgeOlderThan(1000)).not.toThrow();
  });
});