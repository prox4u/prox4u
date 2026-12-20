import { describe, expect, it } from 'vitest';
import {
  STATUS_INCIDENT_MAX,
  STATUS_INCIDENT_WINDOW_MS,
  aggregateStatusIncidents,
  computeUptimePct,
  deriveGlobalStatus,
} from './status-page.js';
import type { TimelineStoredEvent } from './timeline.js';

// --- H3 (GitHub #58) : status page publique --------------------------------------

describe('computeUptimePct (H3 #58)', () => {
  it('undefined / objet vide → null (pas encore de données)', () => {
    expect(computeUptimePct(undefined)).toBeNull();
    expect(computeUptimePct({})).toBeNull();
  });

  it('somme sur tous les jours : 19/20 ticks → 95', () => {
    expect(
      computeUptimePct({
        '2026-12-10': { ticks: 10, upTicks: 10 },
        '2026-12-11': { ticks: 10, upTicks: 9 },
      }),
    ).toBe(95);
  });

  it('arrondi au dixième', () => {
    expect(computeUptimePct({ d: { ticks: 3, upTicks: 2 } })).toBe(66.7);
  });

  it('ticks = 0 (entrée corrompue) → null, pas de division par zéro', () => {
    expect(computeUptimePct({ d: { ticks: 0, upTicks: 0 } })).toBeNull();
  });

  it('100 % si tous les ticks sont up', () => {
    expect(computeUptimePct({ a: { ticks: 5, upTicks: 5 }, b: { ticks: 7, upTicks: 7 } })).toBe(100);
  });
});

describe('deriveGlobalStatus (H3 #58)', () => {
  it('aucun endpoint → operational (rien à signaler)', () => {
    expect(deriveGlobalStatus([])).toBe('operational');
  });

  it('tous ok → operational', () => {
    expect(deriveGlobalStatus([{ ok: true }, { ok: true }])).toBe('operational');
  });

  it('partiellement ok → degraded', () => {
    expect(deriveGlobalStatus([{ ok: true }, { ok: false }])).toBe('degraded');
  });

  it('aucun ok → down', () => {
    expect(deriveGlobalStatus([{ ok: false }, { ok: false }])).toBe('down');
  });
});

describe('aggregateStatusIncidents (H3 #58)', () => {
  const now = Date.parse('2026-12-11T12:00:00Z');
  const day = 24 * 3600 * 1000;

  const alarm = (over: Partial<TimelineStoredEvent> & { t: number }): TimelineStoredEvent => ({
    kind: 'alarm',
    ruleId: 'r1',
    ruleName: 'CPU nœud',
    endpointId: 'proxmox',
    label: 'pve1',
    from: 'ok',
    to: 'warn',
    ...over,
  });

  it('fenêtre 14 j par défaut : hors fenêtre ignorée', () => {
    expect(STATUS_INCIDENT_WINDOW_MS).toBe(14 * day);
    const events = [alarm({ t: now - 15 * day })];
    expect(aggregateStatusIncidents(events, now)).toHaveLength(0);
    expect(aggregateStatusIncidents([alarm({ t: now - 13 * day })], now)).toHaveLength(1);
  });

  it('groupement par règle + cible : la dernière transition gagne, count cumulé', () => {
    const events = [
      alarm({ t: now - 3 * day, from: 'ok', to: 'warn' }),
      alarm({ t: now - 2 * day, from: 'warn', to: 'ok' }),
      alarm({ t: now - 1 * day, from: 'ok', to: 'crit' }),
    ];
    const out = aggregateStatusIncidents(events, now);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ ruleId: 'r1', targetLabel: 'pve1', from: 'ok', to: 'crit', t: now - day, count: 3 });
  });

  it('cibles différentes → incidents séparés ; tri desc par instant', () => {
    const events = [
      alarm({ t: now - 5 * day, label: 'pve1' }),
      alarm({ t: now - 1 * day, label: 'pve2' }),
    ];
    const out = aggregateStatusIncidents(events, now);
    expect(out).toHaveLength(2);
    expect(out[0]!.targetLabel).toBe('pve2');
    expect(out[1]!.targetLabel).toBe('pve1');
  });

  it('kind=node ignoré (seules les transitions d\'alarmes comptent)', () => {
    const events: TimelineStoredEvent[] = [
      { kind: 'node', t: now - day, endpointId: 'proxmox', node: 'pve1', label: 'pve1', to: 'down' },
    ];
    expect(aggregateStatusIncidents(events, now)).toHaveLength(0);
  });

  it('événement sans règle ou sans cible ignoré (défensif)', () => {
    expect(aggregateStatusIncidents([alarm({ t: now - day, ruleId: undefined })], now)).toHaveLength(0);
    expect(aggregateStatusIncidents([alarm({ t: now - day, label: undefined, node: undefined, vmid: undefined })], now)).toHaveLength(0);
  });

  it('repli cible : node puis VM <vmid>', () => {
    const out = aggregateStatusIncidents(
      [
        alarm({ t: now - day, label: undefined, node: 'pve2' }),
        alarm({ t: now - day, label: undefined, node: undefined, vmid: 101 }),
      ],
      now,
    );
    expect(out.map((i) => i.targetLabel).sort()).toEqual(['VM 101', 'pve2']);
  });

  it('plafond STATUS_INCIDENT_MAX (les plus récents d\'abord)', () => {
    const events: TimelineStoredEvent[] = [];
    for (let i = 0; i < STATUS_INCIDENT_MAX + 5; i++) {
      events.push(alarm({ t: now - i * 60_000, ruleId: `r${i}` }));
    }
    const out = aggregateStatusIncidents(events, now);
    expect(out).toHaveLength(STATUS_INCIDENT_MAX);
    expect(out[0]!.ruleId).toBe('r0');
  });

  it('futur (> nowMs) ignoré (horloge décalée)', () => {
    expect(aggregateStatusIncidents([alarm({ t: now + day })], now)).toHaveLength(0);
  });
});