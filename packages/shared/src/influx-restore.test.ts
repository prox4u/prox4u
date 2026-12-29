import { describe, expect, it } from 'vitest';
import {
  RESTORE_IGNORED_REASONS,
  RESTORE_TARGETS,
  RESTORE_TARGET_DB_RE,
  normalizeRestoreOptions,
  type NormalizedRestoreOptions,
} from './influx-restore.js';

/** Normalise et échoue explicitement si `error` (rend le test lisible). */
function ok(raw: unknown): NormalizedRestoreOptions {
  const r = normalizeRestoreOptions(raw);
  if ('error' in r) throw new Error(`inattendu error: ${r.error}`);
  return r.options;
}

function err(raw: unknown): string {
  const r = normalizeRestoreOptions(raw);
  if (!('error' in r)) throw new Error('inattendu: pas d\'error');
  return r.error;
}

describe('normalizeRestoreOptions (INF-D, plan 53)', () => {
  it('corps absent / non-objet → défauts (original, toutes tables, pas de plage, sans écriture)', () => {
    for (const raw of [undefined, null, 42, 'x', [], true]) {
      expect(ok(raw)).toEqual({
        target: 'original',
        targetDb: '',
        tables: null,
        from: null,
        to: null,
        dryRun: false,
        force: false,
        ns: 'preserve', // 65 W1 — add-only (défaut preserve)
        ranges: null, // 65 W1 — add-only (pas de plage dédiée)
      });
    }
  });

  it('target invalide → error ; les 3 cibles valides acceptées', () => {
    expect(err({ target: 'shard' })).toMatch(/target/);
    expect(err({ target: 42 })).toMatch(/target/);
    for (const t of RESTORE_TARGETS) {
      expect(ok({ target: t, ...(t === 'new-db' ? { targetDb: 'x1' } : {}), ...(t === 'replace' ? { force: true } : {}) }).target).toBe(t);
    }
  });

  it('new-db : targetDb requis + regex bornée ; absent/invalide → error', () => {
    expect(err({ target: 'new-db' })).toMatch(/targetDb/);
    expect(err({ target: 'new-db', targetDb: '' })).toMatch(/targetDb/);
    expect(err({ target: 'new-db', targetDb: 'Upper' })).toMatch(/targetDb/); // majuscules refusées
    expect(err({ target: 'new-db', targetDb: '../evil' })).toMatch(/targetDb/); // traversée refusée
    expect(err({ target: 'new-db', targetDb: '-lead' })).toMatch(/targetDb/); // doit commencer alphanum
    expect(err({ target: 'new-db', targetDb: 'a'.repeat(65) })).toMatch(/targetDb/); // > 64
    expect(ok({ target: 'new-db', targetDb: 'restore_2026-12_v2' }).targetDb).toBe('restore_2026-12_v2');
    expect(ok({ target: 'new-db', targetDb: 'a1' }).targetDb).toBe('a1');
  });

  it('original/replace : targetDb ignoré (non requis)', () => {
    expect(ok({ target: 'original' }).targetDb).toBe('');
    expect(ok({ target: 'replace', force: true }).targetDb).toBe('');
  });

  it('replace : force exigé HORS dry-run ; dry-run seul OK', () => {
    expect(err({ target: 'replace' })).toMatch(/force/);
    expect(err({ target: 'replace', force: false })).toMatch(/force/);
    expect(ok({ target: 'replace', force: true }).force).toBe(true);
    // essai à blanc n'écrit rien → force non exigé.
    expect(ok({ target: 'replace', dryRun: true }).dryRun).toBe(true);
  });

  it('dryRun/force : non-booléen → error ; booléens acceptés', () => {
    expect(err({ dryRun: 'yes' })).toMatch(/dryRun/);
    expect(err({ force: 1 })).toMatch(/force/);
    expect(ok({ dryRun: true }).dryRun).toBe(true);
    expect(ok({ force: false }).force).toBe(false);
  });

  it('tables : absent → null (toutes) ; dédoublonnage ; [] / non-tableau / nom vide → error', () => {
    expect(ok({}).tables).toBeNull();
    expect(ok({ tables: ['a', 'b', 'a'] }).tables).toEqual(['a', 'b']); // dédoublonné
    expect(err({ tables: [] })).toMatch(/tables/);
    expect(err({ tables: 'a' })).toMatch(/tables/);
    expect(err({ tables: [''] })).toMatch(/tables/);
    expect(err({ tables: ['a'.repeat(129)] })).toMatch(/tables/);
    expect(err({ tables: [42] })).toMatch(/tables/);
  });

  it('plage from/to : bornes ≥ 0 ; to > from si les deux ; unilatérale acceptée', () => {
    expect(ok({ from: 100 }).from).toBe(100);
    expect(ok({ from: 100 }).to).toBeNull();
    expect(ok({ to: 200 }).to).toBe(200);
    expect(ok({ from: 100, to: 200 })).toMatchObject({ from: 100, to: 200 });
    expect(err({ from: -1 })).toMatch(/from/);
    expect(err({ to: 'abc' })).toMatch(/to/);
    expect(err({ from: 200, to: 100 })).toMatch(/to.*from|from.*to/i);
    expect(err({ from: 100, to: 100 })).toMatch(/from|to/i); // to <= from refusé
    expect(ok({ from: 0 }).from).toBe(0); // 0 valide (≥ 0)
  });

  it('RESTORE_TARGET_DB_RE : cas limites isolés', () => {
    expect(RESTORE_TARGET_DB_RE.test('a')).toBe(true);
    expect(RESTORE_TARGET_DB_RE.test('0')).toBe(true);
    expect(RESTORE_TARGET_DB_RE.test('a_b-c0')).toBe(true);
    expect(RESTORE_TARGET_DB_RE.test('_x')).toBe(false);
    expect(RESTORE_TARGET_DB_RE.test('a.b')).toBe(false);
    expect(RESTORE_TARGET_DB_RE.test('a b')).toBe(false);
  });

  it('RESTORE_IGNORED_REASONS : les 4 raisons D5, ordre stable', () => {
    expect(RESTORE_IGNORED_REASONS).toEqual(['no-timestamp', 'no-fields', 'out-of-range', 'rejected']);
  });
});
describe('normalizeRestoreOptions — instance (INF-F, plan 55)', () => {
  it("undefined = pas d'override ; null = global explicite ; chaîne = shard ; invalide → error", () => {
    expect(normalizeRestoreOptions({}).options?.instance).toBeUndefined();
    expect(normalizeRestoreOptions({ instance: null }).options?.instance).toBeNull();
    expect(normalizeRestoreOptions({ instance: 'sh1' }).options?.instance).toBe('sh1');
    expect('error' in normalizeRestoreOptions({ instance: 42 })).toBe(true);
    expect('error' in normalizeRestoreOptions({ instance: '' })).toBe(true);
    expect('error' in normalizeRestoreOptions({ instance: {} })).toBe(true);
  });
});

describe('normalizeRestoreOptions — ns + ranges (65 W1, INF-D V2)', () => {
  it("ns : défaut 'preserve' ; 'seconds' accepté ; toute autre valeur → error", () => {
    expect(ok({}).ns).toBe('preserve');
    expect(ok({ ns: 'seconds' }).ns).toBe('seconds');
    expect(ok({ ns: 'preserve' }).ns).toBe('preserve');
    expect(err({ ns: 'nano' })).toMatch(/ns/);
    expect(err({ ns: 42 })).toMatch(/ns/);
    expect(err({ ns: null })).toMatch(/ns/);
  });

  it('ranges : absent/null → null ; objet vide → null ; formes invalides → error', () => {
    expect(ok({}).ranges).toBeNull();
    expect(ok({ ranges: null }).ranges).toBeNull();
    expect(ok({ ranges: {} }).ranges).toBeNull();
    expect(err({ ranges: [] })).toMatch(/ranges/);
    expect(err({ ranges: 'x' })).toMatch(/ranges/);
    expect(err({ ranges: 42 })).toMatch(/ranges/);
  });

  it('ranges : bornes par table validées (epoch ≥ 0, to > from, nom 1-128)', () => {
    expect(ok({ ranges: { t1: { from: 100, to: 200 } } }).ranges).toEqual({ t1: { from: 100, to: 200 } });
    // bornes partielles acceptées (null = non borné de ce côté)
    expect(ok({ ranges: { t1: { from: 100 } } }).ranges).toEqual({ t1: { from: 100, to: null } });
    expect(ok({ ranges: { t1: { to: 200 } } }).ranges).toEqual({ t1: { from: null, to: 200 } });
    expect(ok({ ranges: { t1: {} } }).ranges).toEqual({ t1: { from: null, to: null } });
    expect(err({ ranges: { t1: { from: -1 } } })).toMatch(/from/);
    expect(err({ ranges: { t1: { to: -5 } } })).toMatch(/to/);
    expect(err({ ranges: { t1: { from: 200, to: 100 } } })).toMatch(/to/); // to <= from
    expect(err({ ranges: { t1: { from: 'abc' } } })).toMatch(/from/);
    expect(err({ ranges: { '': { from: 0 } } })).toMatch(/table/);
    expect(err({ ranges: { ['x'.repeat(129)]: { from: 0 } } })).toMatch(/table/);
  });

  it('ranges coexistent avec la plage globale (la table dédiée prime côté serveur)', () => {
    const o = ok({ from: 0, to: 1000, ranges: { t1: { from: 10, to: 20 } } });
    expect(o.from).toBe(0);
    expect(o.to).toBe(1000);
    expect(o.ranges).toEqual({ t1: { from: 10, to: 20 } });
  });
});
