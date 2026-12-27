import { mkdtempSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DriftEvent } from '@prox4u/shared';
import { DRIFT_EVENT_MAX, DriftEventJournal } from './drift-event-journal.js';

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const NOW = Date.now();

function ev(over: Partial<DriftEvent> = {}): DriftEvent {
  return {
    t: NOW,
    endpointId: 'e1',
    type: 'appeared',
    path: 'dc.keyboard',
    category: 'dc',
    op: 'changed',
    before: 'fr',
    after: 'en',
    ...over,
  };
}

describe('DriftEventJournal (DRF-E1, plan 52)', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'drift-events-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('append + list : round-trip par endpoint, tri DESC, chmod 600', () => {
    const j = new DriftEventJournal(dir, logger);
    j.append('e1', [ev({ t: NOW - 2000, path: 'a' }), ev({ t: NOW - 1000, path: 'b' })]);
    const list = j.list('e1');
    expect(list).toHaveLength(2);
    expect(list[0]!.path).toBe('b'); // DESC — plus récent d'abord
    expect(list[1]!.path).toBe('a');
    expect(list[0]).toMatchObject({ endpointId: 'e1', type: 'appeared', category: 'dc' });
    const mode = statSync(path.join(dir, 'events-e1.jsonl')).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it('list sans endpoint → TOUS les endpoints (fichiers events-*.jsonl), tri DESC', () => {
    const j = new DriftEventJournal(dir, logger);
    j.append('e1', [ev({ t: NOW - 1000, path: 'x' })]);
    j.append('e2', [ev({ t: NOW - 500, endpointId: 'e2', path: 'y' })]);
    const all = j.list(undefined);
    expect(all).toHaveLength(2);
    expect(all[0]).toMatchObject({ endpointId: 'e2', path: 'y' });
    expect(all[1]).toMatchObject({ endpointId: 'e1', path: 'x' });
  });

  it('filtres : type, from/to (bornes incluses), pathQuery (insensible casse), limit', () => {
    const j = new DriftEventJournal(dir, logger);
    j.append('e1', [
      ev({ t: NOW - 4000, type: 'appeared', path: 'storage[nfs1].content', category: 'storage' }),
      ev({ t: NOW - 3000, type: 'resolved', path: 'dc.keyboard', category: 'dc' }),
      ev({ t: NOW - 2000, type: 'accepted', path: 'VM.101.cores', category: 'vm', author: 'admin' }),
      ev({ t: NOW - 1000, type: 'appeared', path: 'firewall.rules[x]', category: 'firewall' }),
    ]);
    expect(j.list('e1', { type: 'accepted' })).toHaveLength(1);
    expect(j.list('e1', { type: 'accepted' })[0]!.author).toBe('admin');
    expect(j.list('e1', { from: NOW - 3000 })).toHaveLength(3); // [-3000, -1000]
    expect(j.list('e1', { to: NOW - 3000 })).toHaveLength(2); // [-4000, -3000]
    expect(j.list('e1', { from: NOW - 3000, to: NOW - 2000 })).toHaveLength(2);
    expect(j.list('e1', { pathQuery: 'STORAGE' })).toHaveLength(1); // insensible à la casse
    expect(j.list('e1', { pathQuery: 'inexistant' })).toHaveLength(0);
    expect(j.list('e1', { limit: 2 })).toHaveLength(2); // les 2 plus récents
    expect(j.list('inconnu')).toEqual([]); // endpoint sans fichier → []
  });

  it('rétention bornée : > DRIFT_EVENT_MAX événements → les plus récents survivent', () => {
    const j = new DriftEventJournal(dir, logger);
    const many: DriftEvent[] = Array.from({ length: DRIFT_EVENT_MAX + 50 }, (_, i) => ev({ t: NOW + i, path: `p${i}` }));
    j.append('e1', many);
    const list = j.list('e1', { limit: DRIFT_EVENT_MAX });
    expect(list).toHaveLength(DRIFT_EVENT_MAX);
    expect(list[0]!.path).toBe(`p${DRIFT_EVENT_MAX + 49}`); // le plus récent
    expect(list[list.length - 1]!.path).toBe('p50'); // les 50 premiers éjectés
  });

  it('lignes corrompues ignorées (lecture tolérante) ; append ne lève JAMAIS', () => {
    const j = new DriftEventJournal(dir, logger);
    j.append('e1', [ev({ path: 'ok' })]);
    writeFileSync(path.join(dir, 'events-e1.jsonl'), '{pas-du-json\n' + JSON.stringify(ev({ path: 'bis' })) + '\n', { mode: 0o600 });
    const list = j.list('e1');
    expect(list).toHaveLength(1); // seule la ligne valide survit
    expect(list[0]!.path).toBe('bis');
    // Dossier impossible (un FICHIER à la place) → warning, jamais d'exception.
    const filePath = path.join(dir, 'bloque');
    writeFileSync(filePath, 'x');
    const j2 = new DriftEventJournal(filePath, logger);
    expect(() => j2.append('e1', [ev()])).not.toThrow();
    expect(() => j2.list('e1')).not.toThrow();
    expect(j2.list('e1')).toEqual([]);
  });
});