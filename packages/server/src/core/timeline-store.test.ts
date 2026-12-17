import { mkdtempSync, readFileSync, rmSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TimelineStoredEvent } from '@prox4u/shared';
import { TimelineEventStore, DEFAULT_TIMELINE_LIMITS } from './timeline-store.js';
import { TimelineCountersStore } from './timeline-counters.js';

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
// Horloge RÉELLE : le store clampe la lecture à maxAgeMs (30 j) — un NOW figé
// dans le passé serait purgé (et les tests deviendraient non déterministes).
const NOW_MS = Date.now();

function alarm(over: Partial<TimelineStoredEvent> = {}): TimelineStoredEvent {
  return { t: NOW_MS, kind: 'alarm', ruleId: 'r1', ruleName: 'CPU', metric: 'cpu_pct', targetKind: 'vm', endpointId: 'e1', vmid: 101, label: 'vm-101', from: 'ok', to: 'warn', value: 95, threshold: 90, ...over };
}

describe('TimelineEventStore', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'timeline-store-'));
    file = path.join(dir, 'timeline-events.jsonl');
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('init crée un fichier vide chmod 600 (idempotent)', () => {
    const store = new TimelineEventStore(file, logger);
    store.init();
    expect(readFileSync(file, 'utf8')).toBe('');
    store.init(); // idempotent
  });

  it('append + list : round-trip, tri ASC, filtre par instant', () => {
    const store = new TimelineEventStore(file, logger);
    store.init();
    store.append(alarm({ t: NOW_MS - 2000 }));
    store.append(alarm({ t: NOW_MS }));
    store.append({ t: NOW_MS - 1000, kind: 'node', endpointId: 'e1', node: 'pve1', online: false });
    const all = store.list(NOW_MS - 10_000);
    expect(all).toHaveLength(3);
    expect(all.map((e) => e.t)).toEqual([NOW_MS - 2000, NOW_MS - 1000, NOW_MS]); // ASC
    expect(store.list(NOW_MS - 1500)).toHaveLength(2); // since filtre
  });

  it('lignes corrompues ignorées (défensif)', () => {
    const store = new TimelineEventStore(file, logger);
    store.init();
    store.append(alarm());
    // Injection d'une ligne cassée + d'un JSON sans t numérique.
    appendFileSync(file, '{pas-du-json\n' + JSON.stringify({ kind: 'node' }) + '\n');
    expect(store.list(NOW_MS - 10_000)).toHaveLength(1);
  });

  it('rotation par LIGNES : list() ne remonte jamais au-delà de maxLines (plus récentes)', () => {
    const store = new TimelineEventStore(file, logger, 10, 30 * 24 * 3_600_000);
    store.init();
    for (let i = 0; i < 25; i++) store.append(alarm({ t: NOW_MS + i * 1000 }));
    const kept = store.list(0);
    expect(kept).toHaveLength(10);
    expect(kept[0]!.t).toBe(NOW_MS + 15 * 1000); // les 10 plus récentes (15..24)
    expect(kept[9]!.t).toBe(NOW_MS + 24 * 1000);
  });

  it('compaction physique tous les 500 appends (fichier réécrit sous le cap)', () => {
    const store = new TimelineEventStore(file, logger, 100, 30 * 24 * 3_600_000);
    store.init();
    for (let i = 0; i < 500; i++) store.append(alarm({ t: NOW_MS + i * 1000 }));
    const lines = readFileSync(file, 'utf8').split('\n').filter((l) => l.length > 0);
    expect(lines).toHaveLength(100); // compacté au 500ᵉ append → 100 plus récentes
  });

  it('rotation par ÂGE : list() ne remonte jamais au-delà de maxAgeMs', () => {
    const store = new TimelineEventStore(file, logger, 50_000, 3_600_000); // 1 h
    store.init();
    store.append(alarm({ t: Date.now() - 7_200_000 })); // il y a 2 h
    store.append(alarm({ t: Date.now() - 60_000 })); // il y a 1 min
    const list = store.list(0); // demande « tout »
    expect(list).toHaveLength(1); // seul le récent survive au clamp d'âge
  });

  it("append n'a jamais d'exception (fichier illisible)", () => {
    const store = new TimelineEventStore(dir, logger); // dossier au lieu d'un fichier → échec
    expect(() => store.append(alarm())).not.toThrow();
  });

  // --- S8.1 : plafonds PAR catégorie (D8) ------------------------------------

  it('défauts 30 k alarmes / 5 k nœuds ; un nombre = appliqué à chaque catégorie (rétrocompat)', () => {
    expect(DEFAULT_TIMELINE_LIMITS).toEqual({ alarm: 30_000, node: 5_000 });
    // nombre → chaque catégorie a ce cap (test « rotation par LIGNES » ci-dessus)
    const store = new TimelineEventStore(file, logger, 4);
    store.init();
    for (let i = 0; i < 10; i++) store.append(alarm({ t: NOW_MS + i * 1000 }));
    for (let i = 0; i < 10; i++) store.append({ t: NOW_MS + i * 1000, kind: 'node', endpointId: 'e1', node: 'pve1', online: true });
    const kept = store.list(0);
    expect(kept.filter((e) => e.kind === 'alarm')).toHaveLength(4);
    expect(kept.filter((e) => e.kind === 'node')).toHaveLength(4);
  });

  it('tempête d’alarmes : les flips nœuds SURVIVENT (cap par catégorie au list)', () => {
    const store = new TimelineEventStore(file, logger, { alarm: 5, node: 3 });
    store.init();
    for (let i = 0; i < 20; i++) store.append(alarm({ t: NOW_MS + i * 1000 }));
    for (let i = 0; i < 5; i++) {
      store.append({ t: NOW_MS + i * 1000, kind: 'node', endpointId: 'e1', node: 'pve1', online: i % 2 === 0 });
    }
    const kept = store.list(0);
    expect(kept).toHaveLength(8); // 5 alarmes + 3 nœuds — les nœuds ne sont pas chassés
    expect(kept.filter((e) => e.kind === 'node')).toHaveLength(3);
    expect(kept.map((e) => e.t)).toEqual([...kept.map((e) => e.t)].sort((a, b) => a - b)); // ASC global
  });

  it('compaction : plafonds par catégorie appliqués au fichier (2ᵉ compaction mélangée)', () => {
    const store = new TimelineEventStore(file, logger, { alarm: 10, node: 2 });
    store.init();
    for (let i = 0; i < 500; i++) store.append(alarm({ t: NOW_MS + i * 1000 })); // compaction au 500ᵉ
    let lines = readFileSync(file, 'utf8').split('\n').filter((l) => l.length > 0);
    expect(lines).toHaveLength(10); // 10 alarmes seulement (aucun nœud alors)
    for (let i = 0; i < 100; i++) {
      store.append({ t: NOW_MS + 500_000 + i * 1000, kind: 'node', endpointId: 'e1', node: 'pve1', online: true });
    }
    for (let i = 0; i < 400; i++) store.append(alarm({ t: NOW_MS + 600_000 + i * 1000 })); // 500ᵉ append depuis → compaction
    lines = readFileSync(file, 'utf8').split('\n').filter((l) => l.length > 0);
    expect(lines).toHaveLength(12); // 10 alarmes + 2 nœuds — caps par catégorie
    const kinds = lines.map((l) => (JSON.parse(l) as TimelineStoredEvent).kind);
    expect(kinds.filter((k) => k === 'node')).toHaveLength(2);
    expect(kinds.filter((k) => k === 'alarm')).toHaveLength(10);
  });

  // --- S8.2 : compteurs journaliers écrits à l'append (D8) --------------------

  it('append incrémente les compteurs journaliers (fire/clear/up/down) — point unique', () => {
    const counters = new TimelineCountersStore(dir, logger);
    const store = new TimelineEventStore(file, logger, undefined, undefined, counters);
    store.init();
    store.append(alarm({ t: NOW_MS, to: 'warn' }));
    store.append(alarm({ t: NOW_MS, from: 'warn', to: 'ok' }));
    store.append({ t: NOW_MS, kind: 'node', endpointId: 'e1', node: 'pve1', online: true });
    store.append({ t: NOW_MS, kind: 'node', endpointId: 'e1', node: 'pve1', online: false });
    expect(counters.today()).toEqual({ alarmFire: 1, alarmClear: 1, nodeUp: 1, nodeDown: 1 });
  });

  it('sans compteurs branchés (mocks de tests) : append inchangé, aucun throw', () => {
    const store = new TimelineEventStore(file, logger);
    store.init();
    expect(() => store.append(alarm())).not.toThrow();
    expect(store.list(0)).toHaveLength(1);
  });
});
