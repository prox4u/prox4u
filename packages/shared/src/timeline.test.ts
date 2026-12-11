import { describe, expect, it } from 'vitest';
import {
  TIMELINE_CORRELATION_MAX,
  timelineAdminEvent,
  timelineFilterEvents,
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
