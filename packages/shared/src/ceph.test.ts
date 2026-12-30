import { describe, it, expect } from 'vitest';
import {
  emptyCephPayload,
  cephHealthTone,
  cephUsageTone,
  cephPgTone,
  cephOsdTone,
} from './ceph.js';

describe('cephHealthTone', () => {
  it('HEALTH_OK → ok ; HEALTH_WARN → warn ; HEALTH_ERR → crit', () => {
    expect(cephHealthTone('HEALTH_OK')).toBe('ok');
    expect(cephHealthTone('HEALTH_WARN')).toBe('warn');
    expect(cephHealthTone('HEALTH_ERR')).toBe('crit');
  });
  it('statut inconnu / absent → unknown (jamais un faux ok)', () => {
    expect(cephHealthTone('')).toBe('unknown');
    expect(cephHealthTone(null)).toBe('unknown');
    expect(cephHealthTone(undefined)).toBe('unknown');
    expect(cephHealthTone('HEALTH_BIZARRE')).toBe('unknown');
  });
  it('tolère les casses', () => {
    expect(cephHealthTone('health_ok')).toBe('ok');
  });
});

describe('cephUsageTone', () => {
  it('mêmes seuils que disk-high : 80/90', () => {
    expect(cephUsageTone(10)).toBe('ok');
    expect(cephUsageTone(80)).toBe('warn');
    expect(cephUsageTone(90)).toBe('crit');
    expect(cephUsageTone(null)).toBe('unknown');
  });
});

describe('cephPgTone', () => {
  it('active+clean → ok', () => {
    expect(cephPgTone('active+clean')).toBe('ok');
  });
  it('degraded/misplaced/recovery → warn', () => {
    expect(cephPgTone('active+clean+degraded')).toBe('warn');
    expect(cephPgTone('active+clean+misplaced')).toBe('warn');
    expect(cephPgTone('backfill_wait')).toBe('warn');
  });
  it('incomplete/down/stuck/peered → crit', () => {
    expect(cephPgTone('incomplete')).toBe('crit');
    expect(cephPgTone('down')).toBe('crit');
    expect(cephPgTone('stuck')).toBe('crit');
    expect(cephPgTone('peering')).toBe('crit');
  });
  it('état inconnu → unknown', () => {
    expect(cephPgTone('creating')).toBe('unknown');
  });
});

describe('cephOsdTone', () => {
  it('out ou daemon down → crit', () => {
    expect(cephOsdTone({ state: 'out', up: true, usagePct: 10 })).toBe('crit');
    expect(cephOsdTone({ state: 'in', up: false, usagePct: 10 })).toBe('crit');
  });
  it('sinon suit l’usage', () => {
    expect(cephOsdTone({ state: 'in', up: true, usagePct: 50 })).toBe('ok');
    expect(cephOsdTone({ state: 'in', up: true, usagePct: 95 })).toBe('crit');
    expect(cephOsdTone({ state: 'unknown', up: null, usagePct: null })).toBe('unknown');
  });
});

describe('emptyCephPayload', () => {
  it('payload vide source=empty', () => {
    const p = emptyCephPayload();
    expect(p.source).toBe('empty');
    expect(p.health).toBeNull();
    expect(p.osds).toEqual([]);
  });
});