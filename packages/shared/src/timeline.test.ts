import { describe, expect, it } from 'vitest';
import {
  TIMELINE_CORRELATION_MAX,
  TIMELINE_BURST_WINDOW_MS,
  timelineAdminEvent,
  timelineFilterEvents,
  timelineGroupBursts,
  timelineNearby,
  timelineSortDesc,
  timelineTaskEvent,
  type TimelineEvent,
} from './timeline.js';
import type { AdminAuditEntry } from './admin-audit.js';
import type { PveTaskInfo } from './types.js';

const NOW_MS = 1_765_450_000_000;

function task(over: Partial<PveTaskInfo> = {}): PveTaskInfo {
  return { upid: 'UPID:pve1:1:2:3:qmstart:101:', node: 'pve1', type: 'qmstart', id: '101', status: 'OK', starttime: NOW_MS / 1000 - 120, endtime: NOW_MS / 1000 - 60, ...over };
}

function ev(over: Partial<TimelineEvent>): TimelineEvent {
  return { t: NOW_MS, kind: 'task', endpointId: 'e1', ...over };
}

describe('timelineTaskEvent', () => {
  it('t = endtime ; vmid numérique depuis id ; node', () => {
    const e = timelineTaskEvent(task(), 'e1');
    expect(e.t).toBe((NOW_MS / 1000 - 60) * 1000);
    expect(e.kind).toBe('task');
    expect(e.endpointId).toBe('e1');
    expect(e.vmid).toBe(101);
    expect(e.node).toBe('pve1');
    expect(e.taskRunning).toBe(false);
    expect(e.taskStatus).toBe('OK');
  });

  it('tâche en cours : t = starttime, taskRunning true', () => {
    const e = timelineTaskEvent(task({ endtime: null }), 'e1');
    expect(e.t).toBe((NOW_MS / 1000 - 120) * 1000);
    expect(e.taskRunning).toBe(true);
  });

  it("id '' (job all/pool) → pas de vmid", () => {
    const e = timelineTaskEvent(task({ id: '' }), 'e1');
    expect(e.vmid).toBeUndefined();
  });
});

describe('timelineAdminEvent', () => {
  it('ISO parsé + actor/action/target, périmètre global (endpointId "")', () => {
    const entry: AdminAuditEntry = { t: new Date(NOW_MS).toISOString(), actor: { id: 'u1', username: 'jerome' }, action: 'user.create', target: 'test-user' };
    const e = timelineAdminEvent(entry);
    expect(e.t).toBe(NOW_MS);
    expect(e.kind).toBe('admin');
    expect(e.endpointId).toBe('');
    expect(e.actor).toBe('jerome');
    expect(e.action).toBe('user.create');
    expect(e.target).toBe('test-user');
  });

  it('ISO invalide → t = 0 (trié en dernier)', () => {
    const e = timelineAdminEvent({ t: 'pas-un-date', actor: { id: 'u1', username: 'x' }, action: 'a' });
    expect(e.t).toBe(0);
  });
});

describe('timelineFilterEvents', () => {
  const events = [
    ev({ t: NOW_MS - 3600_000, kind: 'task', endpointId: 'e1', node: 'pve1', vmid: 101 }),
    ev({ t: NOW_MS - 7200_000, kind: 'alarm', endpointId: 'e1', node: 'pve2', vmid: 202 }),
    ev({ t: NOW_MS - 1800_000, kind: 'admin', endpointId: '' }),
    ev({ t: NOW_MS - 90_000_000, kind: 'node', endpointId: 'e2', node: 'ProxSite1', online: false }),
  ];
  const f = { fromMs: NOW_MS - 86_400_000, toMs: NOW_MS };

  it('fenêtre : hors 24 h exclu', () => {
    expect(timelineFilterEvents(events, f).map((e) => e.t)).toEqual([NOW_MS - 3600_000, NOW_MS - 7200_000, NOW_MS - 1800_000]);
  });

  it('kinds : sous-ensemble', () => {
    expect(timelineFilterEvents(events, { ...f, kinds: ['alarm'] })).toHaveLength(1);
    // fenêtre élargie : l'événement nœud est à J-1,04 (hors 24 h, dans 48 h)
    expect(timelineFilterEvents(events, { ...f, fromMs: NOW_MS - 172_800_000, kinds: ['task', 'node'] })).toHaveLength(2);
  });

  it('endpoint : filtre endpoint EXCLUT les événements globaux (admin)', () => {
    const r = timelineFilterEvents(events, { ...f, endpointId: 'e1' });
    expect(r).toHaveLength(2);
    expect(r.every((e) => e.endpointId === 'e1')).toBe(true);
  });

  it('nœud : partiel insensible à la casse', () => {
    expect(timelineFilterEvents(events, { ...f, node: 'PVE' })).toHaveLength(2);
    expect(timelineFilterEvents(events, { ...f, fromMs: NOW_MS - 172_800_000, node: 'proxsite' })).toHaveLength(1);
  });

  it('vmid : exact', () => {
    expect(timelineFilterEvents(events, { ...f, vmid: 101 })).toHaveLength(1);
  });
});

describe('timelineSortDesc', () => {
  it('desc + immuable', () => {
    const events = [ev({ t: 1 }), ev({ t: 3 }), ev({ t: 2 })];
    const sorted = timelineSortDesc(events);
    expect(sorted.map((e) => e.t)).toEqual([3, 2, 1]);
    expect(events.map((e) => e.t)).toEqual([1, 3, 2]); // original intact
  });
});

describe('timelineNearby (corrélation ±10 min)', () => {
  it('compte les AUTRES événements dans la fenêtre, exclut soi-même', () => {
    const events = [
      ev({ t: NOW_MS }), // 2 proches (±10 min)
      ev({ t: NOW_MS + 60_000 }), // 2 proches
      ev({ t: NOW_MS + 600_000 }), // limite haute INCLUSIVE → proche des 2 premiers, pas du 3e (à 540 s du 2e… oui dans la fenêtre)
      ev({ t: NOW_MS + 3_600_000 }), // isolé (> 10 min de tout)
    ];
    const out = timelineNearby(events);
    const byT = new Map(out.map((e) => [e.t, e.nearby]));
    expect(byT.get(NOW_MS)).toBe(2);
    expect(byT.get(NOW_MS + 60_000)).toBe(2);
    expect(byT.get(NOW_MS + 600_000)).toBe(2); // dans ±10 min des deux premiers
    expect(byT.get(NOW_MS + 3_600_000)).toBe(0);
  });

  it('plafonne à TIMELINE_CORRELATION_MAX', () => {
    const events = Array.from({ length: TIMELINE_CORRELATION_MAX + 50 }, (_, i) => ev({ t: NOW_MS + i * 1000 }));
    const out = timelineNearby(events);
    expect(Math.max(...out.map((e) => e.nearby!))).toBe(TIMELINE_CORRELATION_MAX);
  });

  it('liste vide → vide ; immuable (clones)', () => {
    expect(timelineNearby([])).toEqual([]);
    const events = [ev({ t: NOW_MS })];
    const out = timelineNearby(events);
    expect(out[0]).not.toBe(events[0]);
    expect(events[0]!.nearby).toBeUndefined();
  });
});

// --- S8.3 : regroupement de rafales (pur, non branché — sémantique ALM-F) ----

describe('timelineGroupBursts (socle S8.3)', () => {
  const alarm = (over: Partial<TimelineEvent> = {}): TimelineEvent =>
    ev({ kind: 'alarm', ruleId: 'r1', ruleName: 'CPU', metric: 'cpu_pct', endpointId: 'e1', vmid: 101, label: 'vm-101', from: 'ok', to: 'warn', value: 95, threshold: 90, ...over });

  it('rafale ≤ fenêtre → UN groupe (count, from/to aux extrêmes, vmid/label retirés)', () => {
    const events = [
      alarm({ t: NOW_MS, to: 'warn', value: 91 }),
      alarm({ t: NOW_MS + 10_000, to: 'crit', value: 97 }),
      alarm({ t: NOW_MS + 20_000, to: 'warn', value: 93 }),
    ];
    const out = timelineGroupBursts(events);
    expect(out).toHaveLength(1);
    const g = out[0]!;
    expect(g.grouped).toBe(true);
    expect(g.count).toBe(3);
    expect(g.t).toBe(NOW_MS); // plus ancien
    expect(g.from).toBe('ok'); // plus ancien
    expect(g.to).toBe('warn'); // plus récent
    expect(g.value).toBe(93); // valeur du plus récent
    expect(g.vmid).toBeUndefined(); // le groupe n'est PAS une VM unique
    expect(g.label).toBeUndefined();
    expect(g.ruleId).toBe('r1');
    expect(g.metric).toBe('cpu_pct');
  });

  it('portée > fenêtre → deux groupes distincts (seuil)', () => {
    const events = [
      alarm({ t: NOW_MS }),
      alarm({ t: NOW_MS + TIMELINE_BURST_WINDOW_MS }), // portée exactement = fenêtre → même groupe
      alarm({ t: NOW_MS + TIMELINE_BURST_WINDOW_MS + 1 }), // portée > fenêtre → nouveau groupe
    ];
    const out = timelineGroupBursts(events);
    expect(out).toHaveLength(2);
    expect(out[0]!.count).toBe(2);
    expect(out[1]!.count).toBeUndefined(); // isolée → traversée intacte (pas de count)
    expect(out[1]!.grouped).toBeUndefined();
  });

  it('fenêtre personnalisée (opts.windowMs)', () => {
    const events = [alarm({ t: NOW_MS }), alarm({ t: NOW_MS + 5_000 })];
    expect(timelineGroupBursts(events, { windowMs: 1_000 })).toHaveLength(2);
    expect(timelineGroupBursts(events, { windowMs: 10_000 })).toHaveLength(1);
  });

  it('identité différente (ruleId / metric / endpointId) → pas fusionné', () => {
    const events = [
      alarm({ t: NOW_MS }),
      alarm({ t: NOW_MS + 1_000, ruleId: 'r2' }),
      alarm({ t: NOW_MS + 2_000, metric: 'mem_pct' }),
      alarm({ t: NOW_MS + 3_000, endpointId: 'e2' }),
    ];
    expect(timelineGroupBursts(events)).toHaveLength(4);
  });

  it('non consécutifs (autre événement entre deux) → rafales distinctes', () => {
    const events = [
      alarm({ t: NOW_MS }),
      ev({ t: NOW_MS + 5_000, kind: 'task' }), // interrompt la rafale
      alarm({ t: NOW_MS + 10_000 }),
    ];
    const out = timelineGroupBursts(events);
    expect(out).toHaveLength(3);
    expect(out[0]!.grouped).toBeUndefined();
    expect(out[1]!.kind).toBe('task');
    expect(out[2]!.grouped).toBeUndefined();
  });

  it('kinds non-alarme intacts (task/node/admin traversent, référence conservée)', () => {
    const events = [
      ev({ t: NOW_MS, kind: 'task' }),
      ev({ t: NOW_MS + 1_000, kind: 'node', node: 'pve1', online: false }),
      ev({ t: NOW_MS + 2_000, kind: 'admin', actor: 'a', action: 'maintenance.create' }),
    ];
    const out = timelineGroupBursts(events);
    expect(out).toEqual(events);
  });

  it('ordre d’entrée préservé (tri desc de l’appelant non écrasé) + t/to aux extrêmes', () => {
    // entrée DESC (contrat timelineSortDesc) : le groupe occupe la position de sa
    // première occurrence (la plus récente) ; t = plus ancien, to = plus récent.
    const events = [
      alarm({ t: NOW_MS + 20_000, to: 'crit' }),
      alarm({ t: NOW_MS + 10_000, to: 'warn' }),
      alarm({ t: NOW_MS, to: 'warn' }),
      ev({ t: NOW_MS - 60_000, kind: 'task' }),
    ];
    const out = timelineGroupBursts(events);
    expect(out).toHaveLength(2);
    expect(out[0]!.grouped).toBe(true);
    expect(out[0]!.t).toBe(NOW_MS);
    expect(out[0]!.to).toBe('crit');
    expect(out[0]!.count).toBe(3);
    expect(out[1]!.kind).toBe('task');
  });

  it('liste vide → vide ; alarme sans ruleId → traversée intacte', () => {
    expect(timelineGroupBursts([])).toEqual([]);
    const orphan = ev({ t: NOW_MS, kind: 'alarm', metric: 'cpu_pct' }); // ruleId absent
    expect(timelineGroupBursts([orphan, orphan])).toHaveLength(2); // pas fusionné (pas d'identité)
  });

  it('immuable : les événements d’entrée ne sont pas mutés', () => {
    const events = [alarm({ t: NOW_MS }), alarm({ t: NOW_MS + 1_000 })];
    const snapshot = JSON.parse(JSON.stringify(events));
    timelineGroupBursts(events);
    expect(events).toEqual(snapshot);
  });
});
