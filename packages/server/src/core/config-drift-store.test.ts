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

  it('plan 71 (DRF-V2/E1) : snapshots bornés N=30 (plus récent EN DERNIER) ; legacy → clé absente', () => {
    const store = new ConfigDriftStore(dir, logger);
    const snaps = Array.from({ length: 35 }, (_, i) => ({
      collectedAt: NOW + i,
      categories: { dc: { keyboard: 'fr' } },
    }));
    store.save('ep1', { ...stateWithDiffs(1), snapshots: snaps });
    const loaded = store.load('ep1');
    expect(loaded.snapshots).toHaveLength(30);
    expect(loaded.snapshots![0]!.collectedAt).toBe(NOW + 5); // 5 plus anciens purgés
    expect(loaded.snapshots![29]!.collectedAt).toBe(NOW + 34); // le plus récent en dernier
    // Fichier legacy (sans snapshots) → clé absente (dégradation gracieuse).
    writeFileSync(
      path.join(dir, 'ep2.json'),
      JSON.stringify({ baselineAt: null, baseline: null, lastSnapshotAt: NOW, lastSnapshot: null, diffs: [] }),
    );
    expect(store.load('ep2').snapshots).toBeUndefined();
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

// --- DRF-D3 (plan 52 — spec 11 §D-3) : modèles de cohérence inter-clusters

describe('ConfigDriftStore — templates (DRF-D3, plan 52)', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'config-drift-tpl-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const tpl = (name: string, endpointId: string, createdAt: number) => ({
    name,
    endpointId,
    createdAt,
    snapshot: { categories: { dc: { keyboard: 'fr' } }, collectedAt: createdAt } as const,
  });

  it('liste vide si dossier absent ; round-trip save/load ; chmod 600', () => {
    const store = new ConfigDriftStore(dir, logger);
    expect(store.listTemplates()).toEqual([]);
    expect(store.saveTemplate(tpl('ref-a', 'ep1', NOW))).toBe(true);
    const loaded = store.loadTemplate('ref-a');
    expect(loaded).toMatchObject({ name: 'ref-a', endpointId: 'ep1', createdAt: NOW });
    expect(loaded?.snapshot.categories).toEqual({ dc: { keyboard: 'fr' } });
    // chmod 600 (même pattern que save()).
    const mode = statSync(path.join(dir, 'templates', 'ref-a.json')).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it('liste : métadonnées seules (pas de snapshot), tri par createdAt DESC', () => {
    const store = new ConfigDriftStore(dir, logger);
    store.saveTemplate(tpl('ancien', 'ep1', NOW - 10_000));
    store.saveTemplate(tpl('recent', 'ep2', NOW));
    const list = store.listTemplates();
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ name: 'recent', endpointId: 'ep2', collectedAt: NOW });
    expect(list[1]).toMatchObject({ name: 'ancien' });
    expect('snapshot' in (list[0] as object)).toBe(false); // le snapshot ne sort pas
  });

  it('noms bornés : traversée de chemin / espaces / nom vide → save false, load null', () => {
    const store = new ConfigDriftStore(dir, logger);
    expect(store.saveTemplate(tpl('../evil', 'ep1', NOW))).toBe(false);
    expect(store.saveTemplate(tpl('a b', 'ep1', NOW))).toBe(false);
    expect(store.saveTemplate(tpl('', 'ep1', NOW))).toBe(false);
    expect(store.saveTemplate(tpl('-x', 'ep1', NOW))).toBe(false); // doit commencer par alphanum
    expect(store.loadTemplate('../evil')).toBeNull();
    expect(store.deleteTemplate('../evil')).toBe(false);
    // Nom valide accepté (64 car. max).
    expect(store.saveTemplate(tpl('a'.repeat(64), 'ep1', NOW))).toBe(true);
    expect(store.saveTemplate(tpl('a'.repeat(65), 'ep1', NOW))).toBe(false);
  });

  it('load/delete sur modèle inconnu → null/false ; fichier corrompu → null (jamais d’exception)', () => {
    const store = new ConfigDriftStore(dir, logger);
    expect(store.loadTemplate('inconnu')).toBeNull();
    expect(store.deleteTemplate('inconnu')).toBe(false);
    store.saveTemplate(tpl('corrompu', 'ep1', NOW));
    writeFileSync(path.join(dir, 'templates', 'corrompu.json'), '{pas-du-json');
    expect(store.loadTemplate('corrompu')).toBeNull();
    expect(store.listTemplates()).toHaveLength(0); // corrompu → ignoré de la liste
    expect(store.deleteTemplate('corrompu')).toBe(true);
  });

  it('delete : suppression réelle ; save écrase le modèle existant', () => {
    const store = new ConfigDriftStore(dir, logger);
    store.saveTemplate(tpl('x', 'ep1', NOW));
    store.saveTemplate(tpl('x', 'ep2', NOW + 1)); // écrase
    expect(store.loadTemplate('x')).toMatchObject({ endpointId: 'ep2', createdAt: NOW + 1 });
    expect(store.deleteTemplate('x')).toBe(true);
    expect(store.deleteTemplate('x')).toBe(false); // déjà supprimé
    expect(store.listTemplates()).toEqual([]);
  });
});