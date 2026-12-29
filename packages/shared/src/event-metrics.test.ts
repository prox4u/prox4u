import { describe, expect, it } from 'vitest';
import {
  EVENT_METRICS,
  REPLICATION_STALE_SENTINEL_HOURS,
  clockDriftValue,
  failedTaskCount,
  filterFailedTasks,
  isEventMetric,
  replicationStaleValue,
} from './centreon-nsca.js';
import type { AuditFinding, AuditReplication } from './audit.js';
import type { PveTaskInfo } from './types.js';

const NOW_MS = 1_765_450_000_000;
const HOUR_MS = 3_600_000;

function task(over: Partial<PveTaskInfo> = {}): PveTaskInfo {
  return {
    upid: 'UPID:pve1:1234:67890000:abcd0001:101:root@pam:',
    node: 'pve1',
    type: 'qmclone',
    id: '101',
    status: 'OK',
    starttime: NOW_MS / 1000 - 60,
    endtime: NOW_MS / 1000 - 30,
    ...over,
  };
}

const vmTarget = { kind: 'vm' as const, endpointId: 'e1', vmid: 101, label: 'vm-101' };
const nodeTarget = { kind: 'node' as const, endpointId: 'e1', node: 'pve1', label: 'pve1' };
const clusterTarget = { kind: 'cluster' as const, endpointId: 'e1', label: 'cluster' };

describe('isEventMetric / EVENT_METRICS', () => {
  it('les 21 métriques événementielles (A3 #47 + B1 #48 + D1 #50 + C2 #53 + A3 lot 2 #66 + INF-E plan 54 + INF-G plan 56 + DRF/WIF/BKP-A plan 57) sont événementielles', () => {
    expect(EVENT_METRICS).toEqual(['task_failed', 'task_failed_window', 'replication_stale', 'clock_drift', 'backup_age', 'backup_coverage', 'config_drift', 'config_drift_critical', 'whatif_critical_exposed', 'pbs_backup_age_hours', 'pbs_job_failures', 'pbs_datastore_maintenance', 'group_alarm_count', 'alarm_send_failures_24h', 'alarm_flaps_24h', 'alarm_nodata_24h', 'snapshot_age', 'restart_loop', 'influx_backup_age_hours', 'influx_consolidation_lag_min', 'influx_source_silent']);
    for (const m of EVENT_METRICS) expect(isEventMetric(m)).toBe(true);
    expect(isEventMetric('cpu_pct')).toBe(false);
    expect(isEventMetric('sensor_temp_c')).toBe(false);
  });
});

describe('filterFailedTasks (task_failed)', () => {
  it('compte les tâches en échec dans la fenêtre, cible vm', () => {
    const tasks = [
      task({ status: "command 'apt-get update' failed: exit code 100", id: '101' }), // message d'erreur brut (PVE 9.1) → compté
      task({ status: 'FAILED', id: '101' }), // littéral FAILED (PVE anciens) → compté
      task({ status: 'OK', id: '202' }), // succès → ignoré
      task({ status: 'FAILED', id: '202' }), // autre VM → ignoré
      task({ status: 'running', id: '101', endtime: null }), // en cours → ignoré (pas encore d'échec constaté)
    ];
    expect(filterFailedTasks(tasks, vmTarget, NOW_MS, HOUR_MS)).toBe(2);
  });

  it('tâche hors fenêtre (endtime < now − window) → ignorée', () => {
    const old = task({ status: 'FAILED', id: '101', endtime: NOW_MS / 1000 - 2 * HOUR_MS / 1000, starttime: NOW_MS / 1000 - 3 * HOUR_MS / 1000 });
    expect(filterFailedTasks([old], vmTarget, NOW_MS, HOUR_MS)).toBe(0);
  });

  it('tâche en cours (endtime null) → ignorée même si status suspect', () => {
    const running = task({ status: 'running', id: '101', endtime: null, starttime: NOW_MS / 1000 - 120 });
    expect(filterFailedTasks([running], vmTarget, NOW_MS, HOUR_MS)).toBe(0);
  });

  it('cible nœud : tâches exécutées sur le nœud (id indifférent)', () => {
    const tasks = [
      task({ status: 'FAILED', node: 'pve1', id: '101' }),
      task({ status: 'FAILED', node: 'pve1', id: '' }), // tâche sans VM (ex. aptupdate)
      task({ status: 'FAILED', node: 'pve2', id: '101' }), // autre nœud
    ];
    expect(filterFailedTasks(tasks, nodeTarget, NOW_MS, HOUR_MS)).toBe(2);
  });

  it('cible cluster → 0 (non applicable)', () => {
    expect(filterFailedTasks([task({ status: 'FAILED', id: '101' })], clusterTarget, NOW_MS, HOUR_MS)).toBe(0);
  });

  it('liste vide → 0', () => {
    expect(filterFailedTasks([], vmTarget, NOW_MS, HOUR_MS)).toBe(0);
  });
});

function rep(over: Partial<AuditReplication> = {}): AuditReplication {
  return { vmid: 101, node: 'pve1', name: 'vm-101', lastResult: 'ok', lastEndAgeHours: 2, ...over };
}

describe('failedTaskCount (task_failed_window — C2 #53)', () => {
  const DAY_MS = 24 * HOUR_MS;
  it('compte les échecs dans la fenêtre 24 h (vue cluster)', () => {
    const tasks = [
      task({ status: 'OK' }), // succès
      task({ status: 'command failed: exit code 100', endtime: NOW_MS / 1000 - 60 }), // échec dans la fenêtre
      task({ status: 'apt failed', endtime: NOW_MS / 1000 - 2 * 60 }), // échec dans la fenêtre
      task({ status: 'vzdump failed', endtime: NOW_MS / 1000 - 25 * 3600 }), // hors fenêtre 24 h
      task({ endtime: null }), // en cours
    ];
    expect(failedTaskCount(tasks, NOW_MS, DAY_MS)).toBe(2);
  });
  it('filtre par nœud quand fourni', () => {
    const tasks = [
      task({ node: 'pve1', status: 'fail a', endtime: NOW_MS / 1000 - 60 }),
      task({ node: 'pve2', status: 'fail b', endtime: NOW_MS / 1000 - 60 }),
    ];
    expect(failedTaskCount(tasks, NOW_MS, DAY_MS, 'pve1')).toBe(1);
    expect(failedTaskCount(tasks, NOW_MS, DAY_MS, 'pve2')).toBe(1);
    expect(failedTaskCount(tasks, NOW_MS, DAY_MS, 'pve3')).toBe(0);
  });
  it('aucun échec → 0 ; liste vide → 0', () => {
    expect(failedTaskCount([task({ status: 'OK' })], NOW_MS, DAY_MS)).toBe(0);
    expect(failedTaskCount([], NOW_MS, DAY_MS)).toBe(0);
  });
  it('instant de référence = endtime (pas starttime)', () => {
    // Démarre il y a 25 h mais finit il y a 1 h → DANS la fenêtre 24 h.
    const tasks = [task({ status: 'fail', starttime: NOW_MS / 1000 - 25 * 3600, endtime: NOW_MS / 1000 - 3600 })];
    expect(failedTaskCount(tasks, NOW_MS, DAY_MS)).toBe(1);
  });
});

describe('replicationStaleValue (replication_stale)', () => {
  it('aucun job sur le nœud → 0', () => {
    expect(replicationStaleValue([rep({ node: 'pve2' })], 'pve1')).toBe(0);
    expect(replicationStaleValue([], 'pve1')).toBe(0);
  });

  it('jobs sains → âge max du nœud', () => {
    const reps = [rep({ vmid: 1, lastEndAgeHours: 2 }), rep({ vmid: 2, lastEndAgeHours: 5 }), rep({ vmid: 3, node: 'pve2', lastEndAgeHours: 99 })];
    expect(replicationStaleValue(reps, 'pve1')).toBe(5);
  });

  it('job en échec → sentinelle (âge infini)', () => {
    expect(replicationStaleValue([rep({ lastResult: 'ok', lastEndAgeHours: 1 }), rep({ vmid: 2, lastResult: 'error', lastEndAgeHours: 3 })], 'pve1')).toBe(
      REPLICATION_STALE_SENTINEL_HOURS,
    );
  });

  it('job jamais exécuté (âge null) → sentinelle', () => {
    expect(replicationStaleValue([rep({ lastResult: null, lastEndAgeHours: null })], 'pve1')).toBe(REPLICATION_STALE_SENTINEL_HOURS);
  });
});

function driftFinding(node: string, driftSec: number, severity: 'warn' | 'crit' = 'warn'): AuditFinding {
  return {
    check: 'system.time_synchronisation',
    severity,
    messageKey: 'audit.finding.ntp_drift',
    params: { node, driftSec, threshold: 1 },
    target: { kind: 'node', endpointId: 'e1', node, label: node },
  };
}

describe('clockDriftValue (clock_drift)', () => {
  it('constat du nœud → |driftSec|', () => {
    expect(clockDriftValue([driftFinding('pve1', 2.5)], 'pve1')).toBe(2.5);
    expect(clockDriftValue([driftFinding('pve1', -3.2, 'crit')], 'pve1')).toBe(3.2); // valeur absolue
  });

  it('constat d’un AUTRE nœud → 0', () => {
    expect(clockDriftValue([driftFinding('pve2', 9)], 'pve1')).toBe(0);
  });

  it('autre check d’audit → 0', () => {
    const other: AuditFinding = { ...driftFinding('pve1', 9), check: 'system.failed_units' };
    expect(clockDriftValue([other], 'pve1')).toBe(0);
  });

  it('aucun constat → 0 (synchronisé sous le seuil de détection)', () => {
    expect(clockDriftValue([], 'pve1')).toBe(0);
  });

  it('params sans driftSec exploitable → 0', () => {
    const bad: AuditFinding = { ...driftFinding('pve1', 1), params: { node: 'pve1' } };
    expect(clockDriftValue([bad], 'pve1')).toBe(0);
  });
});
