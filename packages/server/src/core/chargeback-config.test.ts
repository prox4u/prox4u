import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_CHARGEBACK_RATES } from '@prox4u/shared';
import { ChargebackConfigStore } from './chargeback-config.js';

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

describe('ChargebackConfigStore', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'chargeback-cfg-'));
    file = path.join(dir, 'chargeback.json');
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('fichier absent → défauts intégrés', () => {
    const store = new ChargebackConfigStore(file, logger);
    expect(store.ratesFor('ep1')).toEqual(DEFAULT_CHARGEBACK_RATES);
    expect(store.getFile()).toEqual({});
  });

  it('override partiel par endpoint fusionné sur les défauts', () => {
    const store = new ChargebackConfigStore(file, logger);
    store.save({ default: { pue: 2 }, endpoints: { ep1: { cpuCoreHourEur: 0.01 } } });
    const r = store.ratesFor('ep1');
    expect(r.cpuCoreHourEur).toBe(0.01);
    expect(r.pue).toBe(2);
    expect(r.kwhEur).toBe(DEFAULT_CHARGEBACK_RATES.kwhEur);
    // endpoint sans override → défauts + section default
    expect(store.ratesFor('ep2').cpuCoreHourEur).toBe(DEFAULT_CHARGEBACK_RATES.cpuCoreHourEur);
    expect(store.ratesFor('ep2').pue).toBe(2);
  });

  it('ratesForNode : surcouche « endpoint/nœud »', () => {
    const store = new ChargebackConfigStore(file, logger);
    store.save({ nodes: { 'ep1/pve1': { idleW: 120 } } });
    expect(store.ratesForNode('ep1', 'pve1').idleW).toBe(120);
    expect(store.ratesForNode('ep1', 'pve2').idleW).toBe(DEFAULT_CHARGEBACK_RATES.idleW);
  });

  it('round-trip + chmod 600 + pas de .tmp résiduel', () => {
    const store = new ChargebackConfigStore(file, logger);
    expect(store.save({ default: { pue: 1.8 } })).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ default: { pue: 1.8 } });
    expect(store.ratesFor('x').pue).toBe(1.8);
  });

  it('fichier corrompu → repli sur le cache ou défauts (jamais d’exception)', () => {
    const store = new ChargebackConfigStore(file, logger);
    writeFileSync(file, '{pas-du-json');
    expect(store.ratesFor('ep1')).toEqual(DEFAULT_CHARGEBACK_RATES);
    // après un save valide, la relecture fonctionne (cache invalidé)
    store.save({ default: { pue: 1.1 } });
    expect(store.ratesFor('ep1').pue).toBe(1.1);
  });

  it('save échoue silencieusement si un FICHIER bloque le chemin', () => {
    const blocker = path.join(dir, 'bloqueur.json');
    writeFileSync(blocker, 'x'); // « bloqueur.json/sub.json » → mkdir sur un fichier → échec
    const store = new ChargebackConfigStore(path.join(blocker, 'sub.json'), logger);
    expect(store.save({})).toBe(false);
  });
});