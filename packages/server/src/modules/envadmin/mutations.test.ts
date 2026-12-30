import { describe, expect, it } from 'vitest';
import { mergeEnvFile, parseEnvKeys } from './mutations.js';

describe('envadmin mutations (plan 74 — merge .env ligne à ligne)', () => {
  it('parseEnvKeys : clés définies (export/indentation tolérés)', () => {
    const keys = parseEnvKeys('# comment\nPORT=8080\nexport TLS_KEY=/x\n  INFLUX_URL=http://y\nBAD LINE\n');
    expect(keys).toEqual(new Set(['PORT', 'TLS_KEY', 'INFLUX_URL']));
  });

  it('remplacement : ligne ciblée ONLY, commentaires + autres lignes INTACTS', () => {
    const content = '# en-tête\nPORT=8080\nINFLUX_URL=http://a\nTLS_REJECT_UNAUTHORIZED=false\n';
    const r = mergeEnvFile(content, { PORT: '9090' });
    expect(r.content).toBe('# en-tête\nPORT=9090\nINFLUX_URL=http://a\nTLS_REJECT_UNAUTHORIZED=false\n');
    expect(r.updated).toEqual(['PORT']);
    expect(r.added).toEqual([]);
  });

  it('ajout : clé absente → fin de fichier ; newline final toujours garanti', () => {
    const r = mergeEnvFile('PORT=8080\n', { MOCK: '1' });
    expect(r.content).toBe('PORT=8080\nMOCK=1\n');
    expect(r.added).toEqual(['MOCK']);
    // Sans newline final d'origine → normalisé avec newline final.
    const r2 = mergeEnvFile('PORT=8080', { MOCK: '1' });
    expect(r2.content).toBe('PORT=8080\nMOCK=1\n');
  });

  it('write-only : valeur vide/blanc → CONSERVÉE (jamais deviner une suppression)', () => {
    const content = 'PORT=8080\nINFLUX_TOKEN=abc\n';
    const r = mergeEnvFile(content, { PORT: '', INFLUX_TOKEN: '   ' });
    expect(r.content).toBe(content);
    expect(r.updated).toEqual([]);
    expect(r.added).toEqual([]);
  });

  it('allowlist : clé inconnue → erreur ; saut de ligne/NUL dans la valeur → erreur', () => {
    expect(() => mergeEnvFile('', { INCONNUE: 'x' })).toThrow(/inconnue/);
    expect(() => mergeEnvFile('', { PORT: '1\n2' })).toThrow(/saut de ligne/);
    expect(() => mergeEnvFile('', { PORT: 'a\0b' })).toThrow(/saut de ligne/);
  });

  it('quoting : valeur avec espaces/#/$ → guillemets doubles échappés ; simple → brute', () => {
    const r = mergeEnvFile('', { PORT: 'simple', INFLUX_RAW_DB: 'a b#c$d', TLS_KEY: 'guil "x" \\ y' });
    expect(r.content).toBe('PORT=simple\nINFLUX_RAW_DB="a b#c$d"\nTLS_KEY="guil \\"x\\" \\\\ y"\n');
  });

  it('fichier vide → toutes les clés ajoutées', () => {
    const r = mergeEnvFile('', { PORT: '1', MOCK: '0' });
    expect(r.content).toBe('PORT=1\nMOCK=0\n');
    expect(r.added).toEqual(['PORT', 'MOCK']);
  });
});