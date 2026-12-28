import { describe, expect, it } from 'vitest';
import type { TargetKind } from './centreon-nsca';
import {
  assertTargetKindHandled,
  isKnownTargetKind,
  TARGET_KIND_SPECS,
  type AlarmTargetKindV2,
} from './alarm-target';

describe('alarm-target (socle S10.1 — contrat target.kind)', () => {
  it('les 6 sortes documentées, 6 live + 0 planned (influx INF-G, pbs BKP-A, group ALM-F)', () => {
    expect(Object.keys(TARGET_KIND_SPECS)).toEqual(['vm', 'node', 'cluster', 'pbs', 'influx', 'group']);
    const live = Object.values(TARGET_KIND_SPECS).filter((s) => s.status === 'live').map((s) => s.kind);
    const planned = Object.values(TARGET_KIND_SPECS).filter((s) => s.status === 'planned').map((s) => s.kind);
    expect(live).toEqual(['vm', 'node', 'cluster', 'pbs', 'influx', 'group']);
    expect(planned).toEqual([]);
  });

  it('TargetKind existant ⊂ AlarmTargetKindV2 (rétrocompat — type intact)', () => {
    const existing: TargetKind[] = ['vm', 'node', 'cluster'];
    for (const k of existing) {
      expect(isKnownTargetKind(k)).toBe(true);
      expect(TARGET_KIND_SPECS[k].kind).toBe(k);
    }
  });

  it('identités par sorte, champ example cohérent', () => {
    // cluster et influx partagent légitimement ['endpointId'] (une instance
    // supervisée par endpoint) — les autres sortes sont distinctes deux à deux.
    const distinct = Object.values(TARGET_KIND_SPECS).filter((s) => s.kind !== 'influx');
    const identities = distinct.map((s) => s.identity.join('+'));
    expect(new Set(identities).size).toBe(identities.length);
    expect(TARGET_KIND_SPECS.vm.identity).toEqual(['endpointId', 'vmid']);
    expect(TARGET_KIND_SPECS.node.identity).toEqual(['endpointId', 'node']);
    expect(TARGET_KIND_SPECS.cluster.identity).toEqual(['endpointId']);
    expect(TARGET_KIND_SPECS.pbs.identity).toEqual(['serverId']); // BKP-A plan 57 — serverId seul
    expect(TARGET_KIND_SPECS.group.identity).toEqual(['groupId']); // ALM-F plan 57 — groupId seul
    for (const s of Object.values(TARGET_KIND_SPECS)) {
      expect(s.example.length).toBeGreaterThan(0);
      expect(s.owner.length).toBeGreaterThan(0);
      expect(s.hostCheck.length).toBeGreaterThan(0);
    }
  });

  it('assertTargetKindHandled : live / planned (contrat réservé) / inconnu → planned', () => {
    expect(assertTargetKindHandled('vm')).toBe('live');
    expect(assertTargetKindHandled('cluster')).toBe('live');
    expect(assertTargetKindHandled('influx')).toBe('live'); // INF-G plan 56
    expect(assertTargetKindHandled('pbs')).toBe('live'); // BKP-A plan 57
    expect(assertTargetKindHandled('group')).toBe('live'); // ALM-F plan 57
    // sorte inconnue = « planned » (garde ALM-A : UNKNOWN explicite, jamais quorum)
    expect(assertTargetKindHandled('impossible')).toBe('planned');
  });

  it('isKnownTargetKind : strict (propriétés héritées refusées)', () => {
    expect(isKnownTargetKind('vm')).toBe(true);
    expect(isKnownTargetKind('toString')).toBe(false);
    expect(isKnownTargetKind('')).toBe(false);
  });

  it('le type couvre exactement les 6 sortes', () => {
    const all: AlarmTargetKindV2[] = ['vm', 'node', 'cluster', 'pbs', 'influx', 'group'];
    expect(all.map((k) => k).sort()).toEqual(Object.keys(TARGET_KIND_SPECS).sort());
  });
});