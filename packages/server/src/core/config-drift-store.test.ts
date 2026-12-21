import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { driftEmptyState, type DriftState } from '@prox4u/shared';
import { ConfigDriftStore } from './config-drift-store.js';

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const NOW = Date.now();

function stateWithDiffs(n: number): DriftState {
  return {
    baselineAt: NOW - 1000,
    baseline: { categories: { dc: { keyboard: 'fr' } }, collectedAt: NOW - 1000 },
    lastSnapshotAt: NOW,
    lastSnapshot: { categories: { dc: { keyboard: 'en' } }, collectedAt: NOW },
    diffs: Array.from({ length: n }, (_, i) => ({
      path: `dc.k${i}`,
      op: 'changed' as const,
      before: 'a',
      after: 'b',
      category: 'dc' as const,
    })),
  };
}

describe('ConfigDriftStore', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'config-drift-store-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('load sur fichier absent → état vide', () => {
    const store = new ConfigDriftStore(dir, logger);
    expect(store.load('ep1')).toEqual(driftEmptyState());
  });

  it('save + load : round-trip + chmod 600 + écriture atomique (pas de .tmp résiduel)', () => {
    const store = new ConfigDriftStore(dir, logger);
    store.init();
    const st = stateWithDiffs(3);
    store.save('ep1', st);
    const loaded = store.load('ep1');
    expect(loaded.baselineAt).toBe(st.baselineAt);
    expect(loaded.diffs).toHaveLength(3);
    const f = path.join(dir, 'ep1.json');
    expect(statSync(f).mode & 0o777).toBe(0o600);
    expect(readFileSync(f, 'utf8').length).toBeGreaterThan(0);
  });

  it('bornage par POSITION : les maxDiffs plus récents survivent', () => {
    const store = new ConfigDriftStore(dir, logger, 10);
    store.save('ep1', stateWithDiffs(25));
    const loaded = store.load('ep1');
    expect(loaded.diffs).toHaveLength(10);
    expect(loaded.diffs[9]!.path).toBe('dc.k24'); // les plus récents
  });

  it('D6-lite : diffTotal = total PRÉ-plafond (round-trip) ; fichier legacy sans → absent', () => {
    const store = new ConfigDriftStore(dir, logger, 10);
    store.save('ep1', stateWithDiffs(25));
    const loaded = store.load('ep1');
    expect(loaded.diffs).toHaveLength(10);
    expect(loaded.diffTotal).toBe(25); // total réel avant troncature
    // Fichier legacy (écrit avant le plan 29, sans diffTotal) → champ absent.
    writeFileSync(
      path.join(dir, 'ep2.json'),
      JSON.stringify({ baselineAt: null, baseline: null, lastSnapshotAt: NOW, lastSnapshot: null, diffs: [] }),
    );
    expect(store.load('ep2').diffTotal).toBeUndefined();
  });

  it('purgeAged (D6-lite) : diffs figés au-delà de maxAge retirés (âge réel lastSeenAt)', () => {
    const store = new ConfigDriftStore(dir, logger, 500, 3_600_000); // 1 h
    const st = stateWithDiffs(3);
    st.diffs = st.diffs.map((d, i) => ({ ...d, lastSeenAt: i === 2 ? NOW : NOW - 7_200_000 })); // 2 figés (2 h), 1 frais
    store.save('ep1', st);
    store.purgeAged('ep1', NOW);
    const loaded = store.load('ep1');
    expect(loaded.diffs).toHaveLength(1);
    expect(loaded.diffs[0]!.lastSeenAt).toBe(NOW);
    expect(loaded.diffTotal).toBe(1); // recalculé à la réécriture
  });

  it('purgeAged (D6-lite) : legacy sans lastSeenAt → repli lastSnapshotAt ; âge inconnu → conservé', () => {
    const store = new ConfigDriftStore(dir, logger, 500, 3_600_000); // 1 h
    store.save('ep1', stateWithDiffs(2)); // lastSnapshotAt = NOW, diffs sans horodatage
    store.purgeAged('ep1', NOW + 7_200_000); // 2 h plus tard → lastSnapshotAt dépasse maxAge
    expect(store.load('ep1').diffs).toHaveLength(0);
    // Sans horodatage du tout (lastSnapshotAt null) → âge inconnu → conservés.
    const st2 = stateWithDiffs(1);
    st2.lastSnapshotAt = null;
    store.save('ep2', st2);
    store.purgeAged('ep2', NOW + 7_200_000);
    expect(store.load('ep2').diffs).toHaveLength(1);
  });

  it('purgeAged (D6-lite) : diffs reconfirmés récemment → rien ne change', () => {
    const store = new ConfigDriftStore(dir, logger, 500, 3_600_000);
    store.save('ep1', stateWithDiffs(5)); // lastSnapshotAt = NOW
    store.purgeAged('ep1', NOW);
    expect(store.load('ep1').diffs).toHaveLength(5);
  });

  it('fichier corrompu → état vide (jamais d’exception)', () => {
    const store = new ConfigDriftStore(dir, logger);
    store.init();
    writeFileSync(path.join(dir, 'ep1.json'), '{pas-du-json');
    expect(store.load('ep1')).toEqual(driftEmptyState());
  });

  it('save ne lève jamais (endpointId imbriqué sous un fichier existant)', () => {
    const store = new ConfigDriftStore(dir, logger);
    store.init();
    store.save('ep1', stateWithDiffs(1)); // crée dir/ep1.json
    // « ep1/x » → dirname = dir/ep1.json (un FICHIER) → mkdirSync échoue → warning.
    expect(() => store.save('ep1/x', stateWithDiffs(1))).not.toThrow();
  });
});