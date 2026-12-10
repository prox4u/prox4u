import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AuditWeightsStore, parseAuditWeightsPayload } from './weights.js';

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const CHECK = 'guests.qemu_without_agent';

describe('AuditWeightsStore', () => {
  let dir: string;
  let file: string;
  let store: AuditWeightsStore;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'audit-weights-'));
    file = path.join(dir, 'audit-weights.json');
    store = new AuditWeightsStore(file, logger);
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('init crée un fichier vide au 1er démarrage (chmod 600)', () => {
    store.init();
    expect(existsSync(file)).toBe(true);
    expect(store.getWeights()).toEqual({});
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ weights: {} });
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('setWeights persiste puis re-charge au nouvel init', () => {
    store.init();
    store.setWeights({ [CHECK]: 15, 'disks.disk_errors': 20 });
    const reloaded = new AuditWeightsStore(file, logger);
    reloaded.init();
    expect(reloaded.getWeights()).toEqual({ [CHECK]: 15, 'disks.disk_errors': 20 });
  });

  it('getWeights renvoie une copie (mutation sans effet)', () => {
    store.init();
    store.setWeights({ [CHECK]: 15 });
    const copy = store.getWeights();
    copy[CHECK] = 99;
    expect(store.getWeights()[CHECK]).toBe(15);
  });

  it('deleteWeight retire la clé (true si elle existait, false sinon)', () => {
    store.init();
    store.setWeights({ [CHECK]: 15 });
    expect(store.deleteWeight(CHECK)).toBe(true);
    expect(store.getWeights()).toEqual({});
    expect(store.deleteWeight(CHECK)).toBe(false);
  });

  it('clearAll efface tous les poids', () => {
    store.init();
    store.setWeights({ [CHECK]: 15, 'system.failed_units': 3 });
    store.clearAll();
    expect(store.getWeights()).toEqual({});
  });

  it('init fail-fast si JSON corrompu', () => {
    writeFileSync(file, '{ pas du json');
    expect(() => store.init()).toThrow(/invalide \(JSON\)/);
  });

  it('init fail-fast si `weights` n’est pas un objet', () => {
    writeFileSync(file, JSON.stringify({ weights: [1, 2] }));
    expect(() => store.init()).toThrow(/`weights` doit être un objet/);
  });

  it('init fail-fast si un poids est non numérique', () => {
    writeFileSync(file, JSON.stringify({ weights: { [CHECK]: 'beaucoup' } }));
    expect(() => store.init()).toThrow(/non numérique/);
  });

  it('méthodes sans init → erreur explicite', () => {
    expect(() => store.getWeights()).toThrow(/non initialisé/);
  });
});

describe('parseAuditWeightsPayload', () => {
  it('charge valide → jeu normalisé', () => {
    const r = parseAuditWeightsPayload({ weights: { [CHECK]: 15, 'disks.disk_errors': 0 } });
    expect(r).toEqual({ ok: true, weights: { [CHECK]: 15, 'disks.disk_errors': 0 } });
  });

  it('objet vide → ok (aucun poids personnalisé)', () => {
    expect(parseAuditWeightsPayload({ weights: {} })).toEqual({ ok: true, weights: {} });
  });

  it('chaîne numérique acceptée (saisie formulaire) et convertie', () => {
    const r = parseAuditWeightsPayload({ weights: { [CHECK]: '12.5' } });
    expect(r).toEqual({ ok: true, weights: { [CHECK]: 12.5 } });
  });

  it('poids décimal dans [0, 100] → ok', () => {
    expect(parseAuditWeightsPayload({ weights: { [CHECK]: 2.5 } })).toEqual({ ok: true, weights: { [CHECK]: 2.5 } });
  });

  it('`weights` absent ou non objet → bad-weights', () => {
    expect(parseAuditWeightsPayload({}).ok).toBe(false);
    expect(parseAuditWeightsPayload(null)).toMatchObject({ ok: false, code: 'bad-weights' });
    expect(parseAuditWeightsPayload({ weights: [1] })).toMatchObject({ ok: false, code: 'bad-weights' });
  });

  it('clé inconnue (pas dans CHECKS_META) → unknown-check', () => {
    expect(parseAuditWeightsPayload({ weights: { 'check.inexistant': 5 } })).toMatchObject({
      ok: false,
      code: 'unknown-check',
    });
  });

  it('valeur hors bornes / non numérique → bad-value', () => {
    expect(parseAuditWeightsPayload({ weights: { [CHECK]: -1 } })).toMatchObject({ ok: false, code: 'bad-value' });
    expect(parseAuditWeightsPayload({ weights: { [CHECK]: 101 } })).toMatchObject({ ok: false, code: 'bad-value' });
    expect(parseAuditWeightsPayload({ weights: { [CHECK]: 'beaucoup' } })).toMatchObject({ ok: false, code: 'bad-value' });
    expect(parseAuditWeightsPayload({ weights: { [CHECK]: null } })).toMatchObject({ ok: false, code: 'bad-value' });
  });

  it('chaîne vide → bad-value (pas NaN silencieux)', () => {
    expect(parseAuditWeightsPayload({ weights: { [CHECK]: '' } })).toMatchObject({ ok: false, code: 'bad-value' });
  });
});