import { describe, expect, it } from 'vitest';
import {
  PBS_TASK_WINDOW_DAYS,
  pbsBackupCountsByGuest,
  pbsForecastRegime,
  pbsSummary,
  pbsTaskCountsOf,
  pbsTaskSummary,
  pbsTaskTone,
  pbsWorkerIdGuestKey,
} from './pbs.js';
import type { PbsServerData, PbsTask, PbsUsageForecast } from './pbs.js';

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

// --- BKP-F (plan 33 vague 3) : régime du forecast PBS + résumé -------------------------

describe('pbsForecastRegime', () => {
  function fc(over: Partial<PbsUsageForecast> = {}): PbsUsageForecast {
    return {
      store: 'ds0',
      totalBytes: 100e9,
      usedBytes: 50e9,
      availBytes: 50e9,
      history: null,
      historyStartSec: null,
      historyDeltaSec: null,
      estimatedFullSec: null,
      error: null,
      ...over,
    };
  }

  it('historique plat → steady (plateau de rétention)', () => {
    const f = fc({ history: [0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5], historyDeltaSec: 86400 });
    const r = pbsForecastRegime(f);
    expect(r.state).toBe('steady');
    expect(r.recentSlopePctPerDay).toBe(0);
    expect(r.steps).toBe(7);
  });

  it('historique montant → filling (+2 %/jour ≫ seuil 0,05)', () => {
    const f = fc({ history: [0.4, 0.42, 0.44, 0.46, 0.48, 0.5, 0.52], historyDeltaSec: 86400 });
    const r = pbsForecastRegime(f);
    expect(r.state).toBe('filling');
    expect(r.recentSlopePctPerDay).toBeCloseTo(2, 5);
  });

  it('moins de 3 pas valides → unknown (jamais de faux steady)', () => {
    expect(pbsForecastRegime(fc({ history: [0.5, null, 0.5] })).state).toBe('unknown');
    expect(pbsForecastRegime(fc({ history: null })).state).toBe('unknown');
    expect(pbsForecastRegime(fc({ history: [] })).state).toBe('unknown');
    expect(pbsForecastRegime(fc({ history: [0.5, 0.5] })).steps).toBe(2);
  });

  it('nulls filtrés, seule la QUEUE de 7 pas est analysée', () => {
    // Un pic isolé hors queue (0.1) ne doit pas influencer le verdict.
    const f = fc({ history: [0.1, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5], historyDeltaSec: 86400 });
    const r = pbsForecastRegime(f);
    expect(r.steps).toBe(7);
    expect(r.state).toBe('steady');
  });

  it('normalisation par historyDeltaSec : pas horaires → pente ×24', () => {
    // +0.004 %/heure (0.00004 relatif) → +0.096 %/jour > 0.05 → filling.
    const f = fc({ history: Array.from({ length: 7 }, (_, i) => 0.5 + i * 0.00004), historyDeltaSec: 3600 });
    const r = pbsForecastRegime(f);
    expect(r.state).toBe('filling');
    expect(r.recentSlopePctPerDay).toBeCloseTo(0.096, 3);
  });

  it('historyDeltaSec absent → pas ≈ 1 jour (hypothèse documentée)', () => {
    const f = fc({ history: [0.5, 0.501, 0.502, 0.503] }); // +0.1 %/pas → filling
    expect(pbsForecastRegime(f).state).toBe('filling');
    const flat = fc({ history: [0.5, 0.5, 0.5005, 0.5] }); // |pente| < 0.05 → steady
    expect(pbsForecastRegime(flat).state).toBe('steady');
  });

  it('queue personnalisable (tailSteps)', () => {
    const f = fc({ history: [0.1, 0.2, 0.3, 0.5, 0.5, 0.5], historyDeltaSec: 86400 });
    expect(pbsForecastRegime(f, 3).state).toBe('steady'); // queue = [0.5, 0.5, 0.5]
    expect(pbsForecastRegime(f, 6).state).toBe('filling'); // queue complète montante
  });
});

describe('pbsSummary — fullInRegime (BKP-F)', () => {
  const DAY_S = 86400;
  function srv(forecasts: PbsUsageForecast[]): PbsServerData {
    return {
      id: 'pbs1', name: 'PBS labo', url: 'https://pbs:8007', fetchedAtSec: NOW_SEC,
      datastores: [], jobs: [], tasks: [], forecasts, error: null,
    };
  }

  it('aucun forecast → fullInDays null + fullInRegime null', () => {
    const s = pbsSummary(srv([]), NOW_SEC);
    expect(s.fullInDays).toBeNull();
    expect(s.fullInRegime).toBeNull();
  });

  it('forecast plateau (historique plat) → fullInRegime steady', () => {
    const f: PbsUsageForecast = {
      store: 'ds0', totalBytes: 100e9, usedBytes: 50e9, availBytes: 50e9,
      history: [0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5], historyStartSec: NOW_SEC - 600 * DAY_S, historyDeltaSec: DAY_S,
      estimatedFullSec: NOW_SEC + 30 * DAY_S, error: null,
    };
    const s = pbsSummary(srv([f]), NOW_SEC);
    expect(s.fullInDays).toBe(30);
    expect(s.fullInRegime).toBe('steady');
  });

  it('la saturation LA PLUS PROCHE détermine le régime (filling ici)', () => {
    const near: PbsUsageForecast = {
      store: 'ds-near', totalBytes: 100e9, usedBytes: 50e9, availBytes: 50e9,
      history: [0.4, 0.42, 0.44, 0.46, 0.48, 0.5, 0.52], historyStartSec: null, historyDeltaSec: DAY_S,
      estimatedFullSec: NOW_SEC + 10 * DAY_S, error: null,
    };
    const far: PbsUsageForecast = {
      store: 'ds-far', totalBytes: 100e9, usedBytes: 50e9, availBytes: 50e9,
      history: [0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5], historyStartSec: null, historyDeltaSec: DAY_S,
      estimatedFullSec: NOW_SEC + 90 * DAY_S, error: null,
    };
    const s = pbsSummary(srv([far, near]), NOW_SEC);
    expect(s.fullInDays).toBe(10);
    expect(s.fullInRegime).toBe('filling');
  });
});
