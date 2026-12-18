import { describe, expect, it } from 'vitest';
import { fr } from './i18n/fr';
import { en } from './i18n/en';

/**
 * Parité FR/EN du dictionnaire i18n (lot 20.5, plan `20d` §S4) : toute clé
 * présente dans une langue DOIT exister dans l'autre. Une clé manquante ne
 * lève aucune erreur — i18next retombe en SILENCE sur l'autre langue (ou
 * affiche la clé brute) : invisible en navigation, donc invisible en revue.
 * Ce test verrouille la parité à chaque exécution (pas de test de parité
 * existant ; les 2 dictionnaires sont plats — `Record<string, string>`).
 */
describe('i18n — parité FR/EN', () => {
  it('toutes les clés FR existent en EN et inversement', () => {
    const frKeys = Object.keys(fr);
    const enKeys = Object.keys(en);
    const onlyFr = frKeys.filter((k) => !Object.prototype.hasOwnProperty.call(en, k));
    const onlyEn = enKeys.filter((k) => !Object.prototype.hasOwnProperty.call(fr, k));
    expect(onlyFr, 'clés manquantes en EN').toEqual([]);
    expect(onlyEn, 'clés manquantes en FR').toEqual([]);
  });

  it('les deux dictionnaires sont peuplés (garde-fou anti-import vide)', () => {
    expect(Object.keys(fr).length).toBeGreaterThan(1000);
    expect(Object.keys(en).length).toBe(Object.keys(fr).length);
  });

  it('aucune valeur vide dans les deux langues', () => {
    const emptyFr = Object.entries(fr).filter(([, v]) => !v || !v.trim());
    const emptyEn = Object.entries(en).filter(([, v]) => !v || !v.trim());
    expect(emptyFr, 'valeurs vides en FR').toEqual([]);
    expect(emptyEn, 'valeurs vides en EN').toEqual([]);
  });
});