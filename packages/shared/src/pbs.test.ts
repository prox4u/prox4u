import { describe, expect, it } from 'vitest';
import {
  PBS_TASK_WINDOW_DAYS,
  pbsBackupCountsByGuest,
  pbsTaskCountsOf,
  pbsTaskSummary,
  pbsTaskTone,
  pbsWorkerIdGuestKey,
} from './pbs.js';
import type { PbsTask } from './pbs.js';

const NOW_SEC = 1_765_450_000; // instant de référence (fixe — tests déterministes)
const DAY = 86400;

function task(over: Partial<PbsTask> = {}): PbsTask {
  return {
    upid: 'UPID:ServeurBackup:1:2:3:abc:backup:DS\\x3avm-101:root@pam:',
    workerType: 'backup',
    workerId: 'DS:vm/101',
    user: 'root@pam',
    starttimeSec: NOW_SEC - 3600,
    endtimeSec: NOW_SEC - 3500,
    status: 'OK',
    ...over,
  };
}

describe('pbsTaskTone', () => {
  it('endtime null → running (tâche en cours)', () => {
    expect(pbsTaskTone(task({ endtimeSec: null, status: null }))).toBe('running');
  });

  it('« OK » → ok ; « Warning… » et « WARNINGS: n » → warn ; « Error… » → error', () => {
    expect(pbsTaskTone(task({ status: 'OK' }))).toBe('ok');
    expect(pbsTaskTone(task({ status: 'Warning: disk near full' }))).toBe('warn');
    expect(pbsTaskTone(task({ status: 'WARNINGS: 1' }))).toBe('warn');
    expect(pbsTaskTone(task({ status: 'Error: task failed' }))).toBe('error');
  });

  it('état terminal inconnu → error (conservatif : jamais un succès)', () => {
    expect(pbsTaskTone(task({ status: 'Skipped' }))).toBe('error');
    expect(pbsTaskTone(task({ status: null }))).toBe('error');
  });
});

describe('pbsWorkerIdGuestKey', () => {
  it('forme sondée PBS 4.2 « Datastore:type/id » → clé guest', () => {
    expect(pbsWorkerIdGuestKey('Backup-FS-300go:vm/106')).toBe('vm/106');
    expect(pbsWorkerIdGuestKey('ds:ct/101')).toBe('ct/101');
    expect(pbsWorkerIdGuestKey('ds:host/pve1')).toBe('host/pve1');
  });

  it('worker_id non attribuable (ids de jobs, null) → null', () => {
    expect(pbsWorkerIdGuestKey('prune-job1')).toBeNull();
    expect(pbsWorkerIdGuestKey(null)).toBeNull();
    expect(pbsWorkerIdGuestKey('')).toBeNull();
  });
});

describe('pbsBackupCountsByGuest', () => {
  it('compte par guest (clé type/id) sur la fenêtre 30 j, statuts classés', () => {
    const tasks = [
      task({ workerId: 'DS:vm/101', status: 'OK' }),
      task({ workerId: 'DS:vm/101', status: 'WARNINGS: 1' }),
      task({ workerId: 'DS:vm/101', status: 'Error: boom' }),
      task({ workerId: 'DS:vm/101', endtimeSec: null, status: null }),
      task({ workerId: 'DS:ct/102', status: 'OK' }),
    ];
    const byGuest = pbsBackupCountsByGuest(tasks, NOW_SEC);
    expect(byGuest.get('vm/101')).toEqual({ ok: 1, warn: 1, error: 1, running: 1 });
    expect(byGuest.get('ct/102')).toEqual({ ok: 1, warn: 0, error: 0, running: 0 });
    expect(byGuest.size).toBe(2);
  });

  it('tâches hors fenêtre 30 j ignorées', () => {
    const tasks = [
      task({ workerId: 'DS:vm/101', status: 'OK' }),
      task({ workerId: 'DS:vm/101', status: 'Error: vieux', starttimeSec: NOW_SEC - (PBS_TASK_WINDOW_DAYS + 1) * DAY }),
    ];
    const byGuest = pbsBackupCountsByGuest(tasks, NOW_SEC);
    expect(byGuest.get('vm/101')).toEqual({ ok: 1, warn: 0, error: 0, running: 0 });
  });

  it('seules les tâches workerType=backup comptent ; worker_id non attribuable ignoré', () => {
    const tasks = [
      task({ workerType: 'prunejob', workerId: 'DS:vm/101', status: 'OK' }),
      task({ workerType: 'backup', workerId: 'prune-job1', status: 'OK' }),
    ];
    expect(pbsBackupCountsByGuest(tasks, NOW_SEC).size).toBe(0);
  });
});

describe('pbsTaskCountsOf', () => {
  it('compte l’ensemble des tâches fenêtrées (tous types)', () => {
    const tasks = [
      task({ status: 'OK' }),
      task({ status: 'OK' }),
      task({ status: 'Error: x' }),
      task({ endtimeSec: null, status: null }),
    ];
    expect(pbsTaskCountsOf(tasks, NOW_SEC)).toEqual({ ok: 2, warn: 0, error: 1, running: 1 });
  });
});

describe('pbsTaskSummary', () => {
  it('regroupe par type de worker, trié par total décroissant', () => {
    const tasks = [
      task({ workerType: 'backup', workerId: 'DS:vm/101', status: 'OK' }),
      task({ workerType: 'backup', workerId: 'DS:vm/101', status: 'OK' }),
      task({ workerType: 'garbage_collection', workerId: 'DS', status: 'OK' }),
      task({ workerType: 'prunejob', workerId: 'prune-1', status: 'Error: x' }),
    ];
    const rows = pbsTaskSummary(tasks, NOW_SEC);
    expect(rows.map((r) => r.workerType)).toEqual(['backup', 'garbage_collection', 'prunejob']);
    expect(rows[0]!.counts).toEqual({ ok: 2, warn: 0, error: 0, running: 0 });
    expect(rows[0]!.total).toBe(2);
    expect(rows[2]!.counts.error).toBe(1);
  });

  it('fenêtre vide → liste vide', () => {
    expect(pbsTaskSummary([task({ starttimeSec: NOW_SEC - 60 * DAY })], NOW_SEC)).toEqual([]);
  });
});
