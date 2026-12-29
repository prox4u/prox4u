import { describe, expect, it } from 'vitest';
import { buildAlertGroups, type AlertGroupsModel } from './alert-groups.js';
import type { Alert, EndpointSnapshot } from './types.js';

function alert(id: string, severity: Alert['severity'] = 'warn'): Alert {
  return { id, severity, messageKey: 'alerts.cpuHigh', params: { pct: 85 } };
}

function ep(id: string, name: string, alerts: Alert[]): EndpointSnapshot {
  return { id, name, ok: true, snapshot: { alerts } } as unknown as EndpointSnapshot;
}

describe('buildAlertGroups', () => {
  it('regroupe par IDENTIFIANT (deux clusters même nom ≠ fusion — OVW-A3)', () => {
    const m = buildAlertGroups([ep('ep-a', 'Lab', [alert('a1')]), ep('ep-b', 'Lab', [alert('b1')])]);
    expect(m.groups).toHaveLength(2);
    expect(m.groups.map((g) => g.endpointId)).toEqual(['ep-a', 'ep-b']);
  });

  it('compteurs crit/warn/total + santé pire + totaux modèle (avant filtres)', () => {
    const m = buildAlertGroups([
      ep('ep1', 'Un', [alert('c1', 'crit'), alert('c2', 'crit'), alert('w1', 'warn')]),
      ep('ep2', 'Deux', [alert('w2', 'warn')]),
    ]);
    expect(m.groups.map((g) => g.endpointName)).toEqual(['Deux', 'Un']); // ordre = nom
    const un = m.groups.find((g) => g.endpointId === 'ep1')!;
    expect(un.critCount).toBe(2);
    expect(un.warnCount).toBe(1);
    expect(un.totalCount).toBe(3);
    expect(un.health).toBe('crit');
    const deux = m.groups.find((g) => g.endpointId === 'ep2')!;
    expect(deux.health).toBe('warn');
    expect(m.critCount).toBe(2);
    expect(m.warnCount).toBe(2);
  });

  it('ignore les endpoints sans snapshot ou sans alertes', () => {
    const noSnap = { id: 'x', name: 'X', ok: false, snapshot: null } as unknown as EndpointSnapshot;
    const empty = ep('e', 'Empty', []);
    const ok = ep('o', 'Ok', [alert('a')]);
    const m = buildAlertGroups([noSnap, empty, ok]);
    expect(m.groups).toHaveLength(1);
    expect(m.groups[0].endpointId).toBe('o');
  });

  it('filtre severity : lignes filtrées, compteurs d’en-tête inchangés, groupe vidé omis', () => {
    const m = buildAlertGroups(
      [ep('ep1', 'Un', [alert('c1', 'crit'), alert('w1', 'warn')]), ep('ep2', 'Deux', [alert('w2', 'warn')])],
      { severity: 'crit' },
    );
    expect(m.groups).toHaveLength(1); // Deux vidé (pas de crit) → omis
    const un = m.groups[0];
    expect(un.alerts.map((a) => a.id)).toEqual(['c1']);
    expect(un.critCount).toBe(1); // en-tête = toutes les alertes du cluster
    expect(un.warnCount).toBe(1);
    expect(un.totalCount).toBe(2);
    // Totaux modèle = périmètre ENTIER avant filtres : crit = c1 ; warn = w1 + w2.
    expect(m.critCount).toBe(1);
    expect(m.warnCount).toBe(2);
  });

  it('filtre endpointId : seule la section du cluster choisi ; totaux = ce que le filtre affiche', () => {
    const m = buildAlertGroups(
      [ep('ep1', 'Un', [alert('a1', 'crit')]), ep('ep2', 'Deux', [alert('a2', 'warn')])],
      { endpointId: 'ep2' },
    );
    expect(m.groups.map((g) => g.endpointId)).toEqual(['ep2']);
    expect(m.critCount).toBe(0);
    expect(m.warnCount).toBe(1);
  });

  it('tri des lignes : crit > warn puis id (déterministe)', () => {
    const m = buildAlertGroups([
      ep('ep', 'C', [alert('w-b', 'warn'), alert('c-z', 'crit'), alert('w-a', 'warn'), alert('c-a', 'crit')]),
    ]);
    expect(m.groups[0].alerts.map((a) => a.id)).toEqual(['c-a', 'c-z', 'w-a', 'w-b']);
  });

  it('récence (plan 71) : à sévérité égale firstSeenAt DESC ; absents en dernier puis id', () => {
    const a = (id: string, firstSeenAt?: number): Alert => ({
      id,
      severity: 'warn',
      messageKey: 'alerts.cpuHigh',
      ...(firstSeenAt != null ? { firstSeenAt } : {}),
    });
    const m = buildAlertGroups([
      ep('ep', 'C', [a('w-old', 1_000), a('w-new', 5_000), a('w-mid', 3_000), a('w-none'), a('w-none2')]),
    ]);
    expect(m.groups[0].alerts.map((x) => x.id)).toEqual(['w-new', 'w-mid', 'w-old', 'w-none', 'w-none2']);
  });

  it('récence ne prime JAMAIS sur la sévérité (crit d’abord, même vieux)', () => {
    const m = buildAlertGroups([
      ep('ep', 'C', [
        { id: 'w-fresh', severity: 'warn', messageKey: 'k', firstSeenAt: 9_000 },
        { id: 'c-old', severity: 'crit', messageKey: 'k', firstSeenAt: 1_000 },
      ]),
    ]);
    expect(m.groups[0].alerts.map((x) => x.id)).toEqual(['c-old', 'w-fresh']);
  });

  it('sans opts : toutes les alertes groupées (rendu complet)', () => {
    const m: AlertGroupsModel = buildAlertGroups([
      ep('ep1', 'Un', [alert('w1'), alert('c1', 'crit')]),
      ep('ep2', 'Deux', [alert('w2')]),
    ]);
    expect(m.groups).toHaveLength(2);
    expect(m.groups.reduce((s, g) => s + g.alerts.length, 0)).toBe(3);
  });

  it('ne mute pas les entrées (copie défensive du tri)', () => {
    const alerts = [alert('w1', 'warn'), alert('c1', 'crit')];
    buildAlertGroups([ep('ep', 'C', alerts)]);
    expect(alerts.map((a) => a.id)).toEqual(['w1', 'c1']);
  });
});