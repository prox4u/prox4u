import { describe, expect, it } from 'vitest';
import { ALARM_COLUMNS, ALARM_DEFAULT_COLUMNS, resolveAlarmColumns } from './rules';

/**
 * ALM-D (plan 32 vague 2) — résolution PURE du choix de colonnes masquables
 * (pattern INV-F1.1 : `resolveAlarmColumns` sur le brut localStorage —
 * testable sans DOM). « name » = identité de ligne, jamais masquable.
 */

const ALL_KEYS = ALARM_COLUMNS.map((c) => c.key);

describe('ALARM_DEFAULT_COLUMNS (ALM-D)', () => {
  it('sous-ensemble strict du catalogue, unique, « name » inclus', () => {
    expect(new Set(ALARM_DEFAULT_COLUMNS).size).toBe(ALARM_DEFAULT_COLUMNS.length);
    for (const k of ALARM_DEFAULT_COLUMNS) expect(ALL_KEYS).toContain(k);
    expect(ALARM_DEFAULT_COLUMNS).toContain('name');
  });

  it('défaut épuré (10 colonnes lisibles < 15 du catalogue)', () => {
    expect(ALARM_DEFAULT_COLUMNS).toHaveLength(10);
    expect(ALARM_DEFAULT_COLUMNS.length).toBeLessThan(ALL_KEYS.length);
  });
});

describe('resolveAlarmColumns (ALM-D)', () => {
  it('absence / JSON invalide / liste vide / clés inconnues → défaut', () => {
    expect(resolveAlarmColumns(null)).toEqual(ALARM_DEFAULT_COLUMNS);
    expect(resolveAlarmColumns('not json')).toEqual(ALARM_DEFAULT_COLUMNS);
    expect(resolveAlarmColumns('{"a":1}')).toEqual(ALARM_DEFAULT_COLUMNS);
    expect(resolveAlarmColumns('[]')).toEqual(ALARM_DEFAULT_COLUMNS);
    expect(resolveAlarmColumns('["cle-inconnue"]')).toEqual(ALARM_DEFAULT_COLUMNS);
  });

  it('choix persisté valide → conservé tel quel (non écrasé par le défaut)', () => {
    const saved = JSON.stringify(['name', 'cluster', 'value', 'send', 'active']);
    expect(resolveAlarmColumns(saved)).toEqual(['name', 'cluster', 'value', 'send', 'active']);
  });

  it('clés inconnues filtrées ; « name » garanti en tête', () => {
    expect(resolveAlarmColumns(JSON.stringify(['metric', 'cle-inconnue', 'since']))).toEqual(['name', 'metric', 'since']);
  });

  it('« name » persisté en pleine liste → ordre conservé', () => {
    const saved = JSON.stringify(['metric', 'name', 'host']);
    expect(resolveAlarmColumns(saved)).toEqual(['metric', 'name', 'host']);
  });

  it('doublons conservés tels quels (seules les clés connues comptent — l\'ordre suit le brut)', () => {
    // Documente le contrat : la dédoublonnage n'est pas requise ici.
    expect(resolveAlarmColumns(JSON.stringify(['name', 'name', 'value']))).toEqual(['name', 'name', 'value']);
  });
});