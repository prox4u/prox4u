import { describe, expect, it } from 'vitest';
import {
  BACKUP_AGE_SENTINEL_HOURS,
  backupAgeValue,
  backupCoverageValue,
  backupGuestStates,
  jobCoversGuest,
  parseBackupVmid,
} from './backups.js';
import type { PveBackupFile, PveBackupJob, PveTaskInfo, PveVmResource } from './types.js';

const NOW_MS = 1_765_450_000_000;
const HOUR_MS = 3_600_000;

function guest(over: Partial<PveVmResource> = {}): PveVmResource {
  return {
    vmid: 101,
    name: 'vm-101',
    type: 'qemu',
    status: 'running',
    node: 'pve1',
    cpu: null,
    mem: null,
    maxmem: null,
    disk: null,
    maxdisk: null,
    netin: null,
    netout: null,
    diskread: null,
    diskwrite: null,
    uptime: null,
    ...over,
  };
}

function file(over: Partial<PveBackupFile> = {}): PveBackupFile {
  return { volid: 'local:backup/vzdump-qemu-101-2026_12_10-14_30_00.vma.zst', size: 1000, ctime: NOW_MS / 1000 - 3600, ...over };
}

function task(over: Partial<PveTaskInfo> = {}): PveTaskInfo {
  return { upid: 'UPID:pve1:1:2:3:vzdump:101:root@pam:', node: 'pve1', type: 'vzdump', id: '101', status: 'OK', starttime: NOW_MS / 1000 - 120, endtime: NOW_MS / 1000 - 60, ...over };
}

function job(over: Partial<PveBackupJob> = {}): PveBackupJob {
  return { id: 'nightly', enabled: true, storage: 'local', ...over };
}

describe('parseBackupVmid', () => {
  it('nommage vzdump qemu/lxc', () => {
    expect(parseBackupVmid('local:backup/vzdump-qemu-101-2026_12_10-14_30_00.vma.zst')).toBe(101);
    expect(parseBackupVmid('nas:backup/load/0/vzdump-lxc-202-2026_12_10-02_00_00.tar.zst')).toBe(202);
  });

  it('chemin PBS (best effort — pilotage PBS complet = issue #8)', () => {
    expect(parseBackupVmid('pbs@srv:vm/305/2026/12/10/drive-qemu-101.img.bin')).toBe(305);
  });

  it('volid non attribuable → null', () => {
    expect(parseBackupVmid('local:iso/ubuntu.iso')).toBeNull();
    expect(parseBackupVmid('local:backup/sauvage.vma.zst')).toBeNull();
  });
});

describe('jobCoversGuest', () => {
  it('vmid exact', () => {
    expect(jobCoversGuest(job({ vmid: 101 }), guest())).toBe(true);
    expect(jobCoversGuest(job({ vmid: 102 }), guest())).toBe(false);
  });

  it('all = toutes les VM', () => {
    expect(jobCoversGuest(job({ all: 1 }), guest())).toBe(true);
  });

  it('pool = guest du pool', () => {
    expect(jobCoversGuest(job({ pool: 'prod' }), guest({ pool: 'prod' }))).toBe(true);
    expect(jobCoversGuest(job({ pool: 'prod' }), guest({ pool: 'dev' }))).toBe(false);
    expect(jobCoversGuest(job({ pool: 'prod' }), guest({ pool: null }))).toBe(false);
  });

  it('job sans cible → ne couvre rien', () => {
    expect(jobCoversGuest(job(), guest())).toBe(false);
  });
});

describe('backupGuestStates', () => {
  it('dernier fichier par vmid (ctime max) + dernier essai vzdump + jobs couvrants', () => {
    const states = backupGuestStates(
      [guest(), guest({ vmid: 202, name: 'ct-202', type: 'lxc' }), guest({ vmid: 300, name: 'template', template: 1 })],
      [
        file({ volid: 'local:backup/vzdump-qemu-101-2026_12_01-02_00_00.vma.zst', ctime: NOW_MS / 1000 - 9 * 3600 }), // plus vieux
        file({ volid: 'local:backup/vzdump-qemu-101-2026_12_10-02_00_00.vma.zst', ctime: NOW_MS / 1000 - 3600, size: 2000 }), // dernier
        file({ volid: 'local:backup/vzdump-lxc-202-2026_12_10-02_00_00.tar.zst', ctime: NOW_MS / 1000 - 7200 }),
        file({ volid: 'local:backup/sauvage.vma.zst', ctime: NOW_MS / 1000 }), // non attribuable → ignoré
      ],
      [
        task({ status: 'OK', endtime: NOW_MS / 1000 - 3600 }),
        task({ id: '101', status: "vzdump failed: exit code 1", endtime: NOW_MS / 1000 - 7200 }), // plus ancien → ignoré
        task({ id: '', status: 'OK' }), // job all/pool → non attribuable
        task({ id: '202', type: 'vzdump', status: 'running', endtime: null }), // en cours → ignoré
        task({ id: '202', type: 'qmstart', status: 'OK' }), // pas vzdump → ignoré
      ],
      [job({ vmid: 101 }), job({ id: 'alljob', all: 1 }), job({ id: 'pooljob', pool: 'dev' })],
    );
    expect(states).toHaveLength(3);
    const v101 = states[0]!;
    expect(v101.lastBackupAtSec).toBe(NOW_MS / 1000 - 3600); // ctime max
    expect(v101.lastBackupSize).toBe(2000);
    expect(v101.lastAttempt).toEqual({ status: 'OK', ok: true, endtimeSec: NOW_MS / 1000 - 3600 });
    expect(v101.jobIds).toEqual(['nightly', 'alljob']); // vmid exact + job all (pooljob ne couvre pas)
    const v202 = states[1]!;
    expect(v202.lastAttempt).toBeNull(); // seule tâche vzdump 202 = en cours → ignorée
    expect(v202.jobIds).toEqual(['alljob']); // couvert par le job all
    const tmpl = states[2]!;
    expect(tmpl.isTemplate).toBe(true);
    expect(tmpl.lastBackupAtSec).toBeNull();
  });

  it('échec vzdump conservé (status brut, ok=false)', () => {
    const states = backupGuestStates([guest()], [], [task({ status: "command 'vzdump' failed: exit code 1", endtime: NOW_MS / 1000 - 60 })], []);
    expect(states[0]!.lastAttempt).toEqual({ status: "command 'vzdump' failed: exit code 1", ok: false, endtimeSec: NOW_MS / 1000 - 60 });
  });
});

describe('backupAgeValue (backup_age)', () => {
  it('âge en heures depuis le dernier fichier', () => {
    const states = backupGuestStates([guest()], [file({ ctime: NOW_MS / 1000 - 5 * 3600 })], [], []);
    expect(backupAgeValue(states, 101, NOW_MS)).toBeCloseTo(5, 6);
  });

  it('jamais backupé → sentinelle', () => {
    const states = backupGuestStates([guest()], [], [], []);
    expect(backupAgeValue(states, 101, NOW_MS)).toBe(BACKUP_AGE_SENTINEL_HOURS);
  });

  it('vmid inconnu → null (pas d\'échantillon)', () => {
    const states = backupGuestStates([guest()], [], [], []);
    expect(backupAgeValue(states, 999, NOW_MS)).toBeNull();
  });

  it('horloge avant le fichier (dérive) → 0, jamais négatif', () => {
    const states = backupGuestStates([guest()], [file({ ctime: NOW_MS / 1000 + 600 })], [], []);
    expect(backupAgeValue(states, 101, NOW_MS)).toBe(0);
  });
});

describe('backupCoverageValue (backup_coverage)', () => {
  it('compte les guests sans fichier, templates exclus', () => {
    const states = backupGuestStates(
      [guest(), guest({ vmid: 202, name: 'ct-202', type: 'lxc' }), guest({ vmid: 300, name: 'template', template: 1 })],
      [file()], // seule la 101 a un backup
      [],
      [],
    );
    expect(backupCoverageValue(states, null)).toBe(1); // 202 sans backup, template exclu
  });

  it('filtre par nœud', () => {
    const states = backupGuestStates(
      [guest(), guest({ vmid: 202, name: 'ct-202', type: 'lxc', node: 'pve2' })],
      [],
      [],
      [],
    );
    expect(backupCoverageValue(states, 'pve1')).toBe(1);
    expect(backupCoverageValue(states, 'pve2')).toBe(1);
    expect(backupCoverageValue(states, 'pve3')).toBe(0);
  });

  it('node null = tous les nœuds (cluster)', () => {
    const states = backupGuestStates([guest(), guest({ vmid: 202, name: 'ct-202', type: 'lxc', node: 'pve2' })], [], [], []);
    expect(backupCoverageValue(states, null)).toBe(2);
  });
});
