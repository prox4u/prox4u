import { describe, expect, it } from 'vitest';
import {
  BACKUP_GROUP_STATUSES,
  BACKUP_POLICY_SCHEDULES,
  backupStatusMarginMs,
  deriveBackupStatus,
  DAY_MS,
  HOUR_MS,
  copyRetryDue,
  COPY_RETRY_MAX,
  COPY_RETRY_THROTTLE_MS,
  nextCronAfter,
  nextPolicyRun,
  resolvePolicyForInstance,
  normalizeBackupPolicy,
  parseCron,
  parseCronField,
  policyWindowMs,
  retentionPruneCount,
  resolveKeep,
} from './influx-backup-policy';

/**
 * INF-E (plan 54 — spec 07 §E/I6) — helpers PURS de la politique de sauvegarde :
 * normalisation/validation des entrées (D2, cron → V2), échéances daily/weekly en
 * heure LOCALE (D13 — TZ-indépendant : attentes construites avec les mêmes
 * constructeurs Date locaux), rétention count/days (D3b — union = max), état du
 * groupe (D7) et repli keep politique → global.
 */

const e = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  db: 'consolidated',
  schedule: 'daily',
  time: '02:00',
  ...over,
});

describe('normalizeBackupPolicy (D2 — validation + défauts)', () => {
  it('tableau vide → OK (toutes les bases retombent sur l’intervalle global)', () => {
    expect(normalizeBackupPolicy([])).toEqual({ entries: [] });
  });

  it('raw non-tableau → erreur', () => {
    expect(normalizeBackupPolicy(null)).toHaveProperty('error');
    expect(normalizeBackupPolicy({ entries: [] })).toHaveProperty('error');
    expect(normalizeBackupPolicy('x')).toHaveProperty('error');
  });

  it('entrée daily valide → normalisée (enabled défaut true)', () => {
    const r = normalizeBackupPolicy([e()]);
    expect(r).toEqual({ entries: [{ db: 'consolidated', schedule: 'daily', time: '02:00', enabled: true }] });
  });

  it('enabled=false conservé', () => {
    const r = normalizeBackupPolicy([e({ enabled: false })]);
    expect('entries' in r && r.entries[0].enabled).toBe(false);
  });

  it('enabled non booléen → erreur', () => {
    expect(normalizeBackupPolicy([e({ enabled: 'yes' })])).toHaveProperty('error');
  });

  it('db invalide (vide, traversée, 65 car., non-chaîne) → erreur', () => {
    for (const db of ['', 'a/b', 'x'.repeat(65), 42, undefined]) {
      expect(normalizeBackupPolicy([e({ db })])).toHaveProperty('error', `entrée #1 : \`db\` requis (1-64 car. : [a-zA-Z0-9_-])`);
    }
    expect(normalizeBackupPolicy([e({ db: 'ok-db_1' })])).toHaveProperty('entries');
  });

  it('db en double → erreur', () => {
    const r = normalizeBackupPolicy([e(), e({ time: '03:00' })]);
    expect(r).toHaveProperty('error');
    expect((r as { error: string }).error).toContain('DOUBLE');
  });

  it('schedule cron → ACCEPTÉ + expression validée (68 W1 — remplace le rejet D1 plan 54)', () => {
    const r = normalizeBackupPolicy([e({ schedule: 'cron', cron: '30 4 * * *' })]);
    expect('error' in r).toBe(false);
    const bad = normalizeBackupPolicy([e({ schedule: 'cron', cron: '60 * * * *' })]);
    expect((bad as { error: string }).error).toContain('cron');
  });

  it('schedule invalide → erreur', () => {
    expect(normalizeBackupPolicy([e({ schedule: 'hourly' })])).toHaveProperty('error');
    expect(normalizeBackupPolicy([e({ schedule: undefined })])).toHaveProperty('error');
  });

  it('time invalide (25:00, 2:30, HH:MM, nombre) → erreur ; 00:00/23:59 OK', () => {
    for (const time of ['25:00', '2:30', 'HH:MM', 200, '']) {
      expect(normalizeBackupPolicy([e({ time })])).toHaveProperty('error');
    }
    expect(normalizeBackupPolicy([e({ time: '00:00' })])).toHaveProperty('entries');
    expect(normalizeBackupPolicy([e({ time: '23:59' })])).toHaveProperty('entries');
  });

  it('weekly exige weekday 1-7 ; daily le RETIRE', () => {
    expect(normalizeBackupPolicy([e({ schedule: 'weekly' })])).toHaveProperty('error');
    for (const weekday of [0, 8, 1.5, '1']) {
      expect(normalizeBackupPolicy([e({ schedule: 'weekly', weekday })])).toHaveProperty('error');
    }
    const ok = normalizeBackupPolicy([e({ schedule: 'weekly', weekday: 3, time: '04:30' })]);
    expect(ok).toEqual({ entries: [{ db: 'consolidated', schedule: 'weekly', time: '04:30', weekday: 3, enabled: true }] });
    // daily + weekday présent et invalide → erreur ; présent et valide → retiré
    expect(normalizeBackupPolicy([e({ weekday: 9 })])).toHaveProperty('error');
    const daily = normalizeBackupPolicy([e({ weekday: 2 })]);
    expect('entries' in daily && daily.entries[0].weekday).toBeUndefined();
  });

  it('keep : count/days bornés, {} toléré (= absent), non-objet → erreur', () => {
    expect(normalizeBackupPolicy([e({ keep: { count: 3 } })])).toEqual({
      entries: [{ db: 'consolidated', schedule: 'daily', time: '02:00', keep: { count: 3 }, enabled: true }],
    });
    expect(normalizeBackupPolicy([e({ keep: { days: 14 } })])).toHaveProperty('entries');
    expect(normalizeBackupPolicy([e({ keep: { count: 3, days: 14 } })])).toHaveProperty('entries');
    expect(normalizeBackupPolicy([e({ keep: {} })])).toHaveProperty('entries'); // {} = équivalent absent
    for (const keep of [{ count: 0 }, { count: 366 }, { count: 1.5 }, { days: 0 }, { days: 3651 }, 'x', []]) {
      expect(normalizeBackupPolicy([e({ keep })])).toHaveProperty('error');
    }
  });

  it('tables : liste non vide de noms valides, dédoubliquées ; absent = toutes', () => {
    const r = normalizeBackupPolicy([e({ tables: ['zfs', 'cpu', 'zfs'] })]);
    expect('entries' in r && r.entries[0].tables).toEqual(['zfs', 'cpu']);
    for (const tables of [[], 'zfs', [''], ['a b'], ['x'.repeat(129)]]) {
      expect(normalizeBackupPolicy([e({ tables })])).toHaveProperty('error');
    }
    expect(normalizeBackupPolicy([e()])).toHaveProperty('entries'); // absent = toutes
  });

  it('plus de 64 entrées → erreur', () => {
    const many = Array.from({ length: 65 }, (_, i) => e({ db: `db${i}` }));
    expect(normalizeBackupPolicy(many)).toHaveProperty('error');
  });

  it('entrée non-objet → erreur db explicite', () => {
    expect(normalizeBackupPolicy(['x'])).toHaveProperty('error');
    expect(normalizeBackupPolicy([null])).toHaveProperty('error');
  });
});

describe('policyWindowMs + backupStatusMarginMs (D7)', () => {
  it('fenêtres : daily 24 h, weekly 7 j', () => {
    expect(policyWindowMs('daily')).toBe(DAY_MS);
    expect(policyWindowMs('weekly')).toBe(7 * DAY_MS);
  });

  it('marge : max(1 h, 10 % fenêtre)', () => {
    expect(backupStatusMarginMs(DAY_MS)).toBe(Math.round(DAY_MS * 0.1)); // 2,4 h > 1 h
    expect(backupStatusMarginMs(7 * DAY_MS)).toBe(Math.round(0.7 * DAY_MS));
    expect(backupStatusMarginMs(0)).toBe(HOUR_MS); // plancher 1 h
  });
});

describe('nextPolicyRun (D13 — heure locale, TZ-indépendant)', () => {
  const at = (y: number, mo: number, d: number, hh: number, mm: number) => new Date(y, mo, d, hh, mm, 0, 0).getTime();

  it('daily : aujourd’hui si l’heure est future, sinon demain', () => {
    const run = nextPolicyRun({ schedule: 'daily', time: '02:00' }, at(2026, 11, 27, 0, 30));
    expect(run).toBe(at(2026, 11, 27, 2, 0));
    const next = nextPolicyRun({ schedule: 'daily', time: '02:00' }, at(2026, 11, 27, 3, 0));
    expect(next).toBe(at(2026, 11, 28, 2, 0));
  });

  it('daily : occurrence EXACTE = pas « après » → jour suivant (strictement >)', () => {
    const from = at(2026, 11, 27, 2, 0);
    expect(nextPolicyRun({ schedule: 'daily', time: '02:00' }, from)).toBe(at(2026, 11, 28, 2, 0));
  });

  it('daily : fin de mois + année civile', () => {
    expect(nextPolicyRun({ schedule: 'daily', time: '02:00' }, at(2026, 11, 31, 23, 0))).toBe(at(2027, 0, 1, 2, 0));
  });

  it('daily : 29 février (2028 bissextile)', () => {
    expect(nextPolicyRun({ schedule: 'daily', time: '02:00' }, at(2028, 1, 28, 23, 0))).toBe(at(2028, 1, 29, 2, 0));
  });

  it('weekly : jour + heure correspondants aujourd’hui → aujourd’hui ; passés → +7 j', () => {
    // 27/12/2026 = dimanche (ISO 7)
    const dow = new Date(2026, 11, 27).getDay();
    expect(dow).toBe(0);
    const future = nextPolicyRun({ schedule: 'weekly', time: '23:30', weekday: 7 }, at(2026, 11, 27, 22, 0));
    expect(future).toBe(at(2026, 11, 27, 23, 30));
    const passed = nextPolicyRun({ schedule: 'weekly', time: '02:00', weekday: 7 }, at(2026, 11, 27, 3, 0));
    expect(passed).toBe(at(2027, 0, 3, 2, 0)); // dimanche suivant = 03/01/2027
  });

  it('weekly : mauvais jour → semaine prochaine (jour ISO correct)', () => {
    // Depuis un lundi (ISO 1), weekly mardi (2) → mardi suivant
    const from = at(2027, 0, 4, 12, 0); // 04/01/2027 = lundi
    expect(new Date(from).getDay()).toBe(1);
    const run = nextPolicyRun({ schedule: 'weekly', time: '05:00', weekday: 2 }, from);
    expect(run).toBe(at(2027, 0, 5, 5, 0)); // mardi 05/01
  });

  it('monotonie : le résultat est toujours > fromMs et ≤ fromMs + 8 j', () => {
    for (const schedule of BACKUP_POLICY_SCHEDULES) {
      for (const time of ['00:00', '12:34', '23:59']) {
        for (const weekday of [1, 4, 7]) {
          const from = at(2026, 5, 15, 9, 17);
          const run = nextPolicyRun({ schedule, time, weekday }, from);
          expect(run).toBeGreaterThan(from);
          expect(run).toBeLessThanOrEqual(from + 8 * DAY_MS);
        }
      }
    }
  });
});

describe('retentionPruneCount (D3b — union = max des suffixes)', () => {
  const now = at0();
  function at0() {
    return new Date(2026, 11, 28, 12, 0).getTime();
  }
  const g = (...agesDays: number[]) => agesDays.map((a) => ({ createdAtMs: now - a * DAY_MS })); // trié DESC (plus récent d’abord)

  it('keep absent / sans limite → 0', () => {
    expect(retentionPruneCount(g(0, 1, 2), null, now)).toBe(0);
    expect(retentionPruneCount(g(0, 1, 2), undefined, now)).toBe(0);
    expect(retentionPruneCount(g(0, 1, 2), {}, now)).toBe(0);
  });

  it('count seul : position > count', () => {
    expect(retentionPruneCount(g(0, 1, 2, 3, 4), { count: 3 }, now)).toBe(2);
    expect(retentionPruneCount(g(0, 1), { count: 3 }, now)).toBe(0);
    expect(retentionPruneCount([], { count: 3 }, now)).toBe(0);
  });

  it('days seul : âge strict (exactement days jours = CONSERVÉ)', () => {
    // 5 sauvegardes : 1 j, 3 j, 7 j, 14 j, 30 j — days=7 → les 2 dernières (> 7 j)
    expect(retentionPruneCount(g(1, 3, 7, 14, 30), { days: 7 }, now)).toBe(2);
    // limite exacte : âge == days → conservé
    expect(retentionPruneCount(g(0, 7), { days: 7 }, now)).toBe(0);
  });

  it('count ET days : union = MAX (les deux ordres)', () => {
    // 10 entrées : 4 récentes (< 7 j), 6 anciennes → count=3 → 7 ; days=7 → 6 → max 7
    const ages = [0, 1, 2, 3, 8, 9, 10, 11, 12, 13];
    expect(retentionPruneCount(g(...ages), { count: 3, days: 7 }, now)).toBe(7);
    // count=8 → 2 ; days=2 → 7 (les 7 plus vieilles > 2 j : âges 3,8..13) → max 7
    expect(retentionPruneCount(g(...ages), { count: 8, days: 2 }, now)).toBe(7);
  });

  it('groupe vide → 0', () => {
    expect(retentionPruneCount([], { count: 1, days: 1 }, now)).toBe(0);
  });
});

describe('deriveBackupStatus (D7)', () => {
  const now = new Date(2026, 11, 28, 12, 0).getTime();
  const w = policyWindowMs('daily'); // 24 h + marge 2,4 h = 26,4 h

  it('failed : dernière tentative échouée sans réussite depuis', () => {
    expect(deriveBackupStatus({ lastSuccessAt: now - 2 * HOUR_MS, lastFailedAt: now - HOUR_MS, windowMs: w, nowMs: now })).toBe('failed');
    expect(deriveBackupStatus({ lastSuccessAt: null, lastFailedAt: now - HOUR_MS, windowMs: w, nowMs: now })).toBe('failed');
  });

  it('réussite APRÈS l’échec → l’état suit la réussite (ok)', () => {
    expect(deriveBackupStatus({ lastSuccessAt: now - 30 * 60_000, lastFailedAt: now - 2 * HOUR_MS, windowMs: w, nowMs: now })).toBe('ok');
  });

  it('never : jamais de réussite, pas d’échec tracé', () => {
    expect(deriveBackupStatus({ lastSuccessAt: null, lastFailedAt: null, windowMs: w, nowMs: now })).toBe('never');
  });

  it('ok dans la fenêtre + marge ; late au-delà (sans échec)', () => {
    expect(deriveBackupStatus({ lastSuccessAt: now - w, lastFailedAt: null, windowMs: w, nowMs: now })).toBe('ok');
    expect(deriveBackupStatus({ lastSuccessAt: now - (w + backupStatusMarginMs(w)), lastFailedAt: null, windowMs: w, nowMs: now })).toBe('ok'); // borne exacte
    expect(deriveBackupStatus({ lastSuccessAt: now - w - backupStatusMarginMs(w) - 1, lastFailedAt: null, windowMs: w, nowMs: now })).toBe('late');
  });

  it('late même avec un vieil échec ANTÉRIEUR à la réussite', () => {
    // échec il y a 3 j, réussite il y a 2 j (fenêtre 24 h) → pas « failed » (réussite plus récente), âge 2 j → late
    expect(deriveBackupStatus({ lastSuccessAt: now - 2 * DAY_MS, lastFailedAt: now - 3 * DAY_MS, windowMs: w, nowMs: now })).toBe('late');
  });

  it('liste stable des états', () => {
    expect(BACKUP_GROUP_STATUSES).toEqual(['ok', 'failed', 'late', 'never']);
  });
});

describe('resolveKeep (D2 — politique > global)', () => {
  it('aucune entrée / keep absent → count global', () => {
    expect(resolveKeep(null, 7)).toEqual({ count: 7 });
    expect(resolveKeep({ db: 'x', schedule: 'daily', time: '02:00', enabled: true }, 7)).toEqual({ count: 7 });
  });

  it('keep.count politique → remplace le global', () => {
    const entry = { db: 'x', schedule: 'daily' as const, time: '02:00', enabled: true, keep: { count: 14 } };
    expect(resolveKeep(entry, 7)).toEqual({ count: 14 });
  });

  it('keep.days seul → count global + days', () => {
    const entry = { db: 'x', schedule: 'daily' as const, time: '02:00', enabled: true, keep: { days: 30 } };
    expect(resolveKeep(entry, 7)).toEqual({ count: 7, days: 30 });
  });

  it('les deux → conservés', () => {
    const entry = { db: 'x', schedule: 'daily' as const, time: '02:00', enabled: true, keep: { count: 3, days: 14 } };
    expect(resolveKeep(entry, 7)).toEqual({ count: 3, days: 14 });
  });
});


describe('68 W1 — scheduler cron (INF-E V2)', () => {
  const L = (y: number, mo: number, d: number, h: number, mi: number) => new Date(y, mo - 1, d, h, mi, 0, 0).getTime();

  it('parseCronField : formes numériques + pas + listes ; erreurs bornes', () => {
    expect([...(parseCronField('*', 0, 59).set as Set<number>)]).toHaveLength(60);
    expect([...(parseCronField('5', 0, 59).set as Set<number>)]).toEqual([5]);
    expect([...(parseCronField('1-3', 1, 31).set as Set<number>)]).toEqual([1, 2, 3]);
    expect([...(parseCronField('*/15', 0, 59).set as Set<number>)]).toEqual([0, 15, 30, 45]);
    expect([...(parseCronField('0-30/10', 0, 59).set as Set<number>)]).toEqual([0, 10, 20, 30]);
    expect([...(parseCronField('5/20', 0, 59).set as Set<number>)]).toEqual([5, 25, 45]); // n/s → n..max
    expect([...(parseCronField('1,2,3', 1, 7).set as Set<number>)]).toEqual([1, 2, 3]);
    expect(parseCronField('60', 0, 59).error).toBeTruthy();
    expect(parseCronField('a', 0, 59).error).toBeTruthy();
    expect(parseCronField('5-1', 0, 59).error).toBeTruthy();
    expect(parseCronField('*/0', 0, 59).error).toBeTruthy();
    expect(parseCronField('', 0, 59).error).toBeTruthy();
    expect(parseCronField('1,,2', 0, 59).error).toBeTruthy();
  });

  it('parseCron : 5 champs exigés ; dow 7 ≡ 0 ; erreurs par champ', () => {
    expect(parseCron('30 4 * * *').error).toBeUndefined();
    expect(parseCron('* * * *').error).toBeTruthy();
    expect(parseCron('* * * * * *').error).toBeTruthy();
    expect(parseCron('60 * * * *').error).toBeTruthy();
    const p7 = parseCron('0 0 * * 7');
    expect(p7.dow?.has(0)).toBe(true);
    expect(p7.dow?.has(7)).toBe(false);
  });

  it('nextCronAfter : occurrence strictement postérieure, heure locale', () => {
    const from = L(2026, 1, 1, 10, 0);
    expect(nextCronAfter('* * * * *', from)).toBe(L(2026, 1, 1, 10, 1));
    expect(nextCronAfter('30 4 * * *', from)).toBe(L(2026, 1, 2, 4, 30));
    expect(nextCronAfter('0 0 1 1 *', from)).toBe(L(2027, 1, 1, 0, 0));
    // bornes : depuis une occurrence exacte → la SUIVANTE (strict >).
    expect(nextCronAfter('30 4 * * *', L(2026, 1, 2, 4, 30))).toBe(L(2026, 1, 3, 4, 30));
    // Vixie OR : dom ET dow restreints → vendredi 00:00 d'abord (pas le 13).
    expect(nextCronAfter('0 0 13 * 5', from)).toBe(L(2026, 1, 2, 0, 0));
    // AND (un seul restreint) : 13 du mois → 13 JAN 00:00 (à venir depuis le 1er/01 10:00).
    expect(nextCronAfter('0 0 13 * *', from)).toBe(L(2026, 1, 13, 0, 0));
    expect(nextCronAfter('expr invalide', from)).toBeNull();
  });

  it('nextPolicyRun : schedule=cron transite par nextCronAfter (filet 24 h)', () => {
    const from = L(2026, 1, 1, 10, 0);
    expect(nextPolicyRun({ schedule: 'cron', time: '00:00', cron: '30 4 * * *' }, from)).toBe(L(2026, 1, 2, 4, 30));
    expect(nextPolicyRun({ schedule: 'cron', time: '00:00', cron: undefined }, from)).toBe(from + DAY_MS);
  });

  it('68 W2 — ranges : forme bornée + clés table + to>from ; vide → absent', () => {
    const ok = normalizeBackupPolicy([{ db: 'raw', schedule: 'daily', time: '02:00', ranges: { cpu: { from: 100, to: 200 } } }]);
    expect('error' in ok).toBe(false);
    if ('error' in ok) return;
    expect(ok.entries[0].ranges).toEqual({ cpu: { from: 100, to: 200 } });
    expect(normalizeBackupPolicy([{ db: 'raw', schedule: 'daily', time: '02:00', ranges: [] }])).toMatchObject({ error: expect.stringContaining('ranges') });
    expect(normalizeBackupPolicy([{ db: 'raw', schedule: 'daily', time: '02:00', ranges: { 'bad name': { from: 0 } } }])).toMatchObject({ error: expect.stringContaining('ranges') });
    expect(normalizeBackupPolicy([{ db: 'raw', schedule: 'daily', time: '02:00', ranges: { cpu: { from: 200, to: 100 } } }])).toMatchObject({ error: expect.stringContaining('ranges') });
    const empty = normalizeBackupPolicy([{ db: 'raw', schedule: 'daily', time: '02:00', ranges: {} }]);
    expect('error' in empty).toBe(false);
    if ('error' in empty) return;
    expect(empty.entries[0].ranges).toBeUndefined();
  });

  it('normalizeBackupPolicy : cron accepté/validé ; retiré sinon ; weekday retiré', () => {
    const ok = normalizeBackupPolicy([{ db: 'raw', schedule: 'cron', cron: '30 4 * * *', enabled: true }]);
    expect('error' in ok).toBe(false);
    if ('error' in ok) return;
    expect(ok.entries[0]).toMatchObject({ db: 'raw', schedule: 'cron', cron: '30 4 * * *', time: '00:00' });
    expect(ok.entries[0].weekday).toBeUndefined();
    expect(normalizeBackupPolicy([{ db: 'raw', schedule: 'cron', cron: '60 * * * *' }])).toMatchObject({ error: expect.stringContaining('cron') });
    expect(normalizeBackupPolicy([{ db: 'raw', schedule: 'cron' }])).toMatchObject({ error: expect.stringContaining('cron') });
    const daily = normalizeBackupPolicy([{ db: 'raw', schedule: 'daily', time: '02:00', cron: '30 4 * * *' }]);
    expect('error' in daily).toBe(false);
    if ('error' in daily) return;
    expect(daily.entries[0].cron).toBeUndefined();
    expect(BACKUP_POLICY_SCHEDULES).toContain('cron');
  });
});

describe('68 W3 — copyRetryDue (réessai borné de copie externe)', () => {
  const T0 = 1_767_225_600_000;
  it('absent / réussie → pas de réessai', () => {
    expect(copyRetryDue(null, T0)).toBe(false);
    expect(copyRetryDue(undefined, T0)).toBe(false);
    expect(copyRetryDue({ ok: true }, T0)).toBe(false);
  });
  it('échec sans suivi (état historique) → réessai immédiat', () => {
    expect(copyRetryDue({ ok: false }, T0)).toBe(true);
  });
  it('cap atteint → plus de réessai automatique (manuel uniquement)', () => {
    expect(copyRetryDue({ ok: false, attempts: COPY_RETRY_MAX, lastTryAt: T0 - COPY_RETRY_THROTTLE_MS - 1 }, T0)).toBe(false);
    expect(copyRetryDue({ ok: false, attempts: COPY_RETRY_MAX - 1, lastTryAt: T0 - COPY_RETRY_THROTTLE_MS - 1 }, T0)).toBe(true);
  });
  it('throttle : trop tôt → false ; écoulé → true', () => {
    expect(copyRetryDue({ ok: false, attempts: 1, lastTryAt: T0 - 60_000 }, T0)).toBe(false);
    expect(copyRetryDue({ ok: false, attempts: 1, lastTryAt: T0 - COPY_RETRY_THROTTLE_MS }, T0)).toBe(true);
  });
  it('bornes personnalisables', () => {
    expect(copyRetryDue({ ok: false, attempts: 2 }, T0, 2)).toBe(false);
    expect(copyRetryDue({ ok: false, attempts: 1, lastTryAt: T0 - 1000 }, T0, 3, 500)).toBe(true);
  });
});

describe('69 W1 — INF-F : sélecteur d\'instance par politique', () => {
  const E = (o: Record<string, unknown>) =>
    ({ db: 'raw', schedule: 'daily', time: '02:00', enabled: true, ...o }) as unknown as import('./influx-backup-policy').BackupPolicyEntry;

  it('resolvePolicyForInstance : sans endpoints = toutes instances', () => {
    const e = E({});
    expect(resolvePolicyForInstance([e], 'raw', null)).toBe(e);
    expect(resolvePolicyForInstance([e], 'raw', 'ep-a')).toBe(e);
  });

  it('resolvePolicyForInstance : endpoints ne couvre que les instances listées (jamais la globale)', () => {
    const e = E({ endpoints: ['ep-a'] });
    expect(resolvePolicyForInstance([e], 'raw', 'ep-a')).toBe(e);
    expect(resolvePolicyForInstance([e], 'raw', null)).toBeNull();
    expect(resolvePolicyForInstance([e], 'raw', 'ep-b')).toBeNull();
  });

  it('resolvePolicyForInstance : spécifique prime sur la générale', () => {
    const gen = E({ schedule: 'daily' });
    const tgt = E({ schedule: 'weekly', weekday: 3, endpoints: ['ep-a'] });
    expect(resolvePolicyForInstance([gen, tgt], 'raw', 'ep-a')).toBe(tgt);
    expect(resolvePolicyForInstance([tgt, gen], 'raw', 'ep-a')).toBe(tgt); // ordre fichier indifférent
    expect(resolvePolicyForInstance([gen, tgt], 'raw', 'ep-b')).toBe(gen);
  });

  it('resolvePolicyForInstance : enabled:false jamais retenue (correctif 69 W1)', () => {
    const off = E({ enabled: false });
    const on = E({ endpoints: ['ep-a'] });
    expect(resolvePolicyForInstance([off], 'raw', null)).toBeNull();
    expect(resolvePolicyForInstance([off, on], 'raw', 'ep-a')).toBe(on);
    expect(resolvePolicyForInstance([off], 'raw', 'ep-a')).toBeNull();
  });

  it('resolvePolicyForInstance : autre db / liste vide → null', () => {
    expect(resolvePolicyForInstance([E({ db: 'agg' })], 'raw', null)).toBeNull();
    // endpoints vide = DÉFENSIFEMENT général (la route refuse [] — normalize).
    const empty = E({ endpoints: [] });
    expect(resolvePolicyForInstance([empty], 'raw', 'ep-a')).toBe(empty);
  });

  it('normalize : endpoints valides conservés ; vide/id invalide/doublon → erreur', () => {
    const ok = normalizeBackupPolicy([{ db: 'raw', schedule: 'daily', time: '02:00', endpoints: ['ep-a', 'ep-b'] }]);
    expect('error' in ok).toBe(false);
    if ('error' in ok) return;
    expect(ok.entries[0].endpoints).toEqual(['ep-a', 'ep-b']);
    expect(normalizeBackupPolicy([{ db: 'raw', schedule: 'daily', time: '02:00', endpoints: [] }])).toMatchObject({ error: expect.stringContaining('endpoints') });
    expect(normalizeBackupPolicy([{ db: 'raw', schedule: 'daily', time: '02:00', endpoints: ['bad id'] }])).toMatchObject({ error: expect.stringContaining('endpoints') });
    expect(normalizeBackupPolicy([{ db: 'raw', schedule: 'daily', time: '02:00', endpoints: ['a', 'a'] }])).toMatchObject({ error: expect.stringContaining('DOUBLE') });
    expect(normalizeBackupPolicy([{ db: 'raw', schedule: 'daily', time: '02:00', endpoints: 'ep-a' }])).toMatchObject({ error: expect.stringContaining('endpoints') });
  });

  it('normalize : anti-ambiguïté même db (2 sans endpoints / recouvrement)', () => {
    const two = normalizeBackupPolicy([
      { db: 'raw', schedule: 'daily', time: '02:00' },
      { db: 'raw', schedule: 'weekly', time: '04:00', weekday: 3 },
    ]);
    expect(two).toMatchObject({ error: expect.stringContaining('DOUBLE') });
    const overlap = normalizeBackupPolicy([
      { db: 'raw', schedule: 'daily', time: '02:00', endpoints: ['ep-a'] },
      { db: 'raw', schedule: 'weekly', time: '04:00', weekday: 3, endpoints: ['ep-a', 'ep-b'] },
    ]);
    expect(overlap).toMatchObject({ error: expect.stringContaining('DOUBLE') });
    const disjoint = normalizeBackupPolicy([
      { db: 'raw', schedule: 'daily', time: '02:00', endpoints: ['ep-a'] },
      { db: 'raw', schedule: 'weekly', time: '04:00', weekday: 3, endpoints: ['ep-b'] },
    ]);
    expect('error' in disjoint).toBe(false);
    // générale + ciblée disjointe → OK (spécifique prime — déterministe).
    const mixed = normalizeBackupPolicy([
      { db: 'raw', schedule: 'daily', time: '02:00' },
      { db: 'raw', schedule: 'weekly', time: '04:00', weekday: 3, endpoints: ['ep-a'] },
    ]);
    expect('error' in mixed).toBe(false);
  });
});
