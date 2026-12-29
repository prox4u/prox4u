import { describe, expect, it } from 'vitest';
import { matchReplicationJob, parseHaResources, replicationWithoutHa } from './vm-ha-replication';

describe('parseHaResources (63 lot 0)', () => {
  it('parse sid (PVE 9) + états ; état inattendu → unknown ; ids non parsables ignorés', () => {
    const out = parseHaResources([
      { type: 'vm', state: 'started', sid: 'vm:100' },
      { state: 'stopped', sid: 'vm:101' },
      { sid: 'vm:102', state: 'weird' },
      { id: 'vm:103', state: 'started' }, // repli `id` (PVE ancien)
      { sid: 'not-a-resource', state: 'started' },
      null,
      { state: 'started' },
    ]);
    expect(out).toEqual({ 100: 'started', 101: 'stopped', 102: 'unknown', 103: 'started' });
  });

  it('liste absente/invalide → {} (jamais d\'erreur)', () => {
    expect(parseHaResources(null)).toEqual({});
    expect(parseHaResources({})).toEqual({});
    expect(parseHaResources('vm:100')).toEqual({});
  });
});

describe('matchReplicationJob (63 lot 0)', () => {
  const jobs = [
    { id: 'repjob100', vmid: 100, lastResult: 'ok', lastEndTime: 1700 },
    { id: 'repjob101', vmid: 101, lastResult: null, lastEndTime: null },
  ];

  it('premier job du vmid ; lastSync = lastEndTime', () => {
    expect(matchReplicationJob(100, jobs)).toEqual({ jobId: 'repjob100', lastSync: 1700, lastResult: 'ok' });
    expect(matchReplicationJob(101, jobs)).toEqual({ jobId: 'repjob101', lastSync: null, lastResult: null });
  });

  it('aucun job → null (jamais inventé)', () => {
    expect(matchReplicationJob(999, jobs)).toBeNull();
    expect(matchReplicationJob(100, [])).toBeNull();
  });
});

describe('replicationWithoutHa (63 lot 0 — prédicat W4)', () => {
  const job = { jobId: 'repjob100', lastSync: 1700, lastResult: 'ok' };

  it('répliqué SANS HA actif → true (bascule manuelle en cas de perte)', () => {
    expect(replicationWithoutHa(null, job)).toBe(true);
    expect(replicationWithoutHa('stopped', job)).toBe(true);
    expect(replicationWithoutHa('unknown', job)).toBe(true);
    expect(replicationWithoutHa(undefined, job)).toBe(true);
  });

  it('HA started → false ; pas de job → false', () => {
    expect(replicationWithoutHa('started', job)).toBe(false);
    expect(replicationWithoutHa(null, null)).toBe(false);
  });
});