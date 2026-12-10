import { describe, expect, it } from 'vitest';
import { validatePassword } from '@prox4u/shared';
import { checkPasswordPolicy, generateTemporaryPassword, hashPassword, verifyPassword } from './password.js';

describe('hashPassword / verifyPassword', () => {
  it('hash argon2id puis vérifie le bon mot de passe', async () => {
    const hash = await hashPassword('proX4u2026');
    expect(hash.startsWith('$argon2id$')).toBe(true);
    expect(await verifyPassword(hash, 'proX4u2026')).toBe(true);
  });

  it('rejette un mauvais mot de passe', async () => {
    const hash = await hashPassword('proX4u2026');
    expect(await verifyPassword(hash, 'mauvais123')).toBe(false);
  });

  it('ne lève pas sur un hash corrompu', async () => {
    expect(await verifyPassword('$argon2id$casse', 'nimporte123')).toBe(false);
  });
});

describe('checkPasswordPolicy', () => {
  it('miroir de la politique shared (≥8 car., lettre + chiffre)', () => {
    expect(checkPasswordPolicy('abc')).toBe('too-short');
    expect(checkPasswordPolicy('12345678')).toBe('no-letter');
    expect(checkPasswordPolicy('abcdefgh')).toBe('no-digit');
    expect(checkPasswordPolicy('proX4u2026')).toBeNull();
  });
});

describe('generateTemporaryPassword', () => {
  // Alphabet « sûr » codé dans generateTemporaryPassword (pas de 0/O/1/l/I ambigus).
  const SAFE = new Set('abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789'.split(''));

  it('produit 12 caractères conformes à la politique', () => {
    for (let i = 0; i < 50; i++) {
      const pw = generateTemporaryPassword();
      expect(pw).toHaveLength(12);
      expect(validatePassword(pw)).toBeNull();
    }
  });

  it('n’utilise que l’alphabet sûr (pas de caractères ambigus)', () => {
    for (let i = 0; i < 200; i++) {
      for (const c of generateTemporaryPassword()) {
        expect(SAFE.has(c)).toBe(true);
      }
    }
  });

  it('garantit ≥1 lettre et ≥1 chiffre (positions garanties mélangées)', () => {
    for (let i = 0; i < 200; i++) {
      const pw = generateTemporaryPassword();
      expect(/[a-zA-Z]/.test(pw)).toBe(true);
      expect(/[0-9]/.test(pw)).toBe(true);
    }
  });

  it('le mélange déplace les caractères garantis (toutes les positions varient)', () => {
    // La lettre et le chiffre garantis sont ajoutés en fin de tableau puis mélangés :
    // un shuffle inefficace figerait des positions. Sur 3000 tirages, chaque position
    // doit présenter plusieurs valeurs distinctes.
    const N = 3000;
    const runs = Array.from({ length: N }, () => generateTemporaryPassword());
    for (let pos = 0; pos < 12; pos++) {
      const distinct = new Set(runs.map((pw) => pw[pos]));
      expect(distinct.size, `position ${pos} figée`).toBeGreaterThan(5);
    }
  });

  it('est aléatoire', () => {
    const set = new Set(Array.from({ length: 20 }, () => generateTemporaryPassword()));
    expect(set.size).toBeGreaterThan(15);
  });
});
