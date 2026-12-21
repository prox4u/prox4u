import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppContext } from '../../core/poller.js';
import {
  containerState,
  excerptLines,
  listQuarantine,
  parseContainerStateJson,
  parseCorruptWalPaths,
  probeDocker,
  quarantineDirFor,
  quarantineWals,
  repairInfluxWal,
  repairStatus,
  resetDockerProbeCache,
  restartInflux,
  runDocker,
  scanZeroByteWals,
} from './repair.js';

/**
 * Chantier 30 — tests repair.ts :
 * - Fonctions PURES (parse logs WAL, scan 0 octet, quarantaine, parse inspect) ;
 * - Orchestration restart/repair/status avec `node:child_process` MOCKÉ (aucun
 *   docker réel en test) + client influx factice.
 */

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

// ---------- mock child_process (spawn docker simulé) -----------------------------------

interface DockerResp {
  code: number;
  stdout?: string;
  stderr?: string;
}

const dockerState = vi.hoisted(() => ({
  responses: new Map<string, DockerResp>(),
  calls: [] as string[][],
  spawnCount: 0,
}));

vi.mock('node:child_process', () => ({
  spawn: (...args: unknown[]) => {
    const argv = (args[1] ?? []) as string[];
    dockerState.calls.push(argv);
    dockerState.spawnCount++;
    const key = argv.join(' ');
    const resp = dockerState.responses.get(key) ?? dockerState.responses.get('*') ?? { code: 1, stderr: `mock: pas de réponse pour « ${key} »` };
    const stdoutCbs: Array<(d: Buffer) => void> = [];
    const stderrCbs: Array<(d: Buffer) => void> = [];
    const closeCbs: Array<(code: number | null) => void> = [];
    const child = {
      stdout: { on: (_ev: string, cb: (d: Buffer) => void) => stdoutCbs.push(cb) },
      stderr: { on: (_ev: string, cb: (d: Buffer) => void) => stderrCbs.push(cb) },
      on: (ev: string, cb: (...a: never[]) => void) => {
        if (ev === 'close') closeCbs.push(cb as (code: number | null) => void);
      },
      kill: () => undefined,
    };
    // Réponse asynchrone (comme un vrai processus) : data puis close (microtasks —
    // NON fakées par les timers vitest par défaut → compatible useFakeTimers).
    queueMicrotask(() => {
      if (resp.stdout) for (const cb of stdoutCbs) cb(Buffer.from(resp.stdout));
      if (resp.stderr) for (const cb of stderrCbs) cb(Buffer.from(resp.stderr));
      for (const cb of closeCbs) cb(resp.code);
    });
    return child;
  },
}));

const PROBE_KEY = 'version --format {{.Server.Version}}';
const INSPECT_KEY = 'inspect prox4u-influxdb --format {{json .State}}';

/** Fixtures « logs réels » de l'incident 2026-12-20 (deux modes de corruption). */
const INCIDENT_LOGS = [
  '2026-12-21T18:46:31.833047Z  WARN influxdb3_wal::object_store: Skipping corrupt WAL file error=Invalid wal file identifier path=proxmox-manager/wal/00000725169.wal',
  '2026-12-21T18:46:31.833055Z  WARN influxdb3_wal::object_store: Skipping corrupt WAL file error=Invalid wal file identifier path=proxmox-manager/wal/00000725170.wal',
  '2026-12-21T18:46:31.833056Z  WARN influxdb3_wal::object_store: Skipping corrupt WAL file error=WAL file too small: expected at least 12 bytes, but got 0 bytes path=proxmox-manager/wal/00000725171.wal',
  '2026-12-21T18:46:31.833056Z  WARN influxdb3_wal::object_store: Skipping corrupt WAL file error=WAL file too small path=proxmox-manager/wal/00000725171.wal', // doublon (dédupliqué)
  '2026-12-20T22:00:16.271381Z  INFO influxdb3_wal::object_store: replaying WAL file with details n_ops=1 wal_file_number=725168',
  '2026-12-21T18:46:43.947169Z ERROR influxdb3_wal::object_store: invoking shutdown: a WAL file this process was writing already exists path="/var/lib/influxdb3/data/proxmox-manager/wal/00000725169.wal"', // NE DOIT PAS matcher (pas « Skipping »)
].join('\n');

function makeCtx(overrides: { mock?: boolean; containerName?: string; dataDir?: string; influxEnabled?: boolean; listDatabases?: () => Promise<unknown> } = {}): AppContext {
  return {
    config: {
      mock: overrides.mock ?? false,
      influx: {
        containerName: overrides.containerName ?? 'prox4u-influxdb',
        dataDir: overrides.dataDir ?? '/tmp/influx-data-test',
      },
    },
    influx:
      overrides.influxEnabled === false
        ? undefined
        : { enabled: true, listDatabases: overrides.listDatabases ?? (async () => [{ name: 'raw' }]) },
    logger,
  } as unknown as AppContext;
}

/** Arbre WAL : 725169 plein (corrompu selon logs), 725170/725171 VIDES, 725172 plein sain. */
function makeDataDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'repair-data-'));
  const wal = path.join(dir, 'proxmox-manager', 'wal');
  mkdirSync(wal, { recursive: true });
  writeFileSync(path.join(wal, '00000725169.wal'), 'x'.repeat(100));
  writeFileSync(path.join(wal, '00000725170.wal'), '');
  writeFileSync(path.join(wal, '00000725171.wal'), '');
  writeFileSync(path.join(wal, '00000725172.wal'), 'y'.repeat(50));
  return dir;
}

/** Arbre WAL SAIN : uniquement des fichiers pleins, aucun dans les logs. */
function makeCleanDataDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'repair-clean-'));
  const wal = path.join(dir, 'proxmox-manager', 'wal');
  mkdirSync(wal, { recursive: true });
  writeFileSync(path.join(wal, '00000725168.wal'), 'z'.repeat(100));
  return dir;
}

/** docker « standard disponible » (sonde + inspect sains). */
function dockerHealthy(): void {
  dockerState.responses.set(PROBE_KEY, { code: 0, stdout: '3.11.5' });
  dockerState.responses.set(INSPECT_KEY, { code: 0, stdout: JSON.stringify({ Status: 'running', RestartCount: 1 }) });
}

beforeEach(() => {
  vi.clearAllMocks();
  resetDockerProbeCache();
  dockerState.calls.length = 0;
  dockerState.spawnCount = 0;
  dockerState.responses.clear();
});

describe('parseCorruptWalPaths (pur)', () => {
  it('extrait les paths des lignes « Skipping corrupt WAL file », dédoublonnés', () => {
    const dataDir = makeDataDir();
    try {
      const out = parseCorruptWalPaths(INCIDENT_LOGS, dataDir);
      // 725169 + 725170 + 725171 (la ligne doublon de 725171 dédupliqué) — tous existent.
      expect(out).toHaveLength(3);
      expect(out.some((p) => p.endsWith('00000725169.wal'))).toBe(true);
      expect(out.some((p) => p.endsWith('00000725171.wal'))).toBe(true);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('garde-fou traversal : path hors dataDir ignoré ; ligne « already exists » non matchée', () => {
    const dataDir = makeDataDir();
    try {
      const evil = 'WARN Skipping corrupt WAL file error=x path=../../etc/passwd\n' + INCIDENT_LOGS;
      const out = parseCorruptWalPaths(evil, dataDir);
      expect(out.every((p) => p.startsWith(path.resolve(dataDir) + path.sep))).toBe(true);
      // Le chemin absolu CONTENEUR de la ligne ERROR « already exists » ne doit pas sortir.
      expect(out.some((p) => p.includes('influxdb3'))).toBe(false);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('fichier loggué mais absent du disque → ignoré', () => {
    const dataDir = makeDataDir();
    try {
      const out = parseCorruptWalPaths('WARN Skipping corrupt WAL file error=x path=proxmox-manager/wal/inexistant.wal', dataDir);
      expect(out).toHaveLength(0);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('scanZeroByteWals (pur, FS)', () => {
  it('ne retourne que les *.wal de 0 octet sous <node>/wal/', () => {
    const dataDir = makeDataDir();
    try {
      const out = scanZeroByteWals(dataDir);
      expect(out.map((p) => path.basename(p)).sort()).toEqual(['00000725170.wal', '00000725171.wal']);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('dataDir absent → [] (jamais d’exception)', () => {
    expect(scanZeroByteWals('/tmp/definitely-absent-' + Date.now())).toEqual([]);
  });
});

describe('quarantineWals + listQuarantine (pur, FS)', () => {
  it('déplace en préservant la structure relative ; failed si hors dataDir', () => {
    const dataDir = makeDataDir();
    const quarantine = path.join(path.dirname(dataDir), 'quarantine-test');
    try {
      const targets = [path.join(dataDir, 'proxmox-manager', 'wal', '00000725170.wal'), '/tmp/hors-data.wal'];
      const ts = new Date('2026-12-21T20:45:12.000Z');
      const { moved, failed } = quarantineWals(targets, dataDir, quarantine, ts);
      expect(moved).toHaveLength(1);
      expect(failed).toEqual(['/tmp/hors-data.wal']); // garde-fou traversal
      const dest = path.join(quarantine, '2026-12-21T20-45-12', 'proxmox-manager', 'wal', '00000725170.wal');
      expect(statSync(dest).isFile()).toBe(true);
      expect(listQuarantine(quarantine)).toEqual([{ dir: '2026-12-21T20-45-12', files: 1 }]);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(quarantine, { recursive: true, force: true });
    }
  });

  it('quarantineDirFor : data/influx-quarantine dérivé du data-dir', () => {
    expect(quarantineDirFor('/home/x/projet/data/influxdb')).toBe('/home/x/projet/data/influx-quarantine');
  });
});

describe('parseContainerStateJson (pur)', () => {
  it('parse Status/Health/RestartCount/StartedAt ; JSON invalide → null', () => {
    const st = parseContainerStateJson(
      JSON.stringify({ Status: 'running', Health: { Status: 'healthy', FailingStreak: 0 }, RestartCount: 95, StartedAt: '2026-12-21T18:47:00Z' }),
    );
    expect(st).toEqual({ status: 'running', health: 'healthy', restartCount: 95, startedAt: '2026-12-21T18:47:00Z' });
    // Sans healthcheck → health absent.
    expect(parseContainerStateJson(JSON.stringify({ Status: 'exited', RestartCount: 0 }))).toEqual({ status: 'exited', restartCount: 0 });
    expect(parseContainerStateJson('{pas-du-json')).toBeNull();
    expect(parseContainerStateJson(JSON.stringify({ RestartCount: 1 }))).toBeNull(); // Status requis
  });
});

describe('excerptLines (pur)', () => {
  it('dernières N lignes non vides', () => {
    expect(excerptLines('a\n\nb\n', 5)).toEqual(['a', 'b']);
    expect(excerptLines('1\n2\n3\n4', 2)).toEqual(['3', '4']);
  });
});

describe('probeDocker + containerState (spawn mocké)', () => {
  it('docker version OK → disponible (cache ~60 s) ; reason si KO', async () => {
    dockerState.responses.set(PROBE_KEY, { code: 0, stdout: '3.11.5\n' });
    const p1 = await probeDocker();
    const p2 = await probeDocker(); // cache → pas de 2e spawn
    expect(p1).toEqual({ available: true, version: '3.11.5' });
    expect(p2).toEqual(p1);
    expect(dockerState.calls.filter((c) => c[0] === 'version')).toHaveLength(1);
    resetDockerProbeCache();
    dockerState.responses.set(PROBE_KEY, { code: 1, stderr: 'Cannot connect to the Docker daemon' });
    const p3 = await probeDocker();
    expect(p3.available).toBe(false);
    expect(p3.reason).toContain('Cannot connect');
  });

  it('containerState : inspect OK → état ; exit ≠ 0 (absent) → null', async () => {
    dockerState.responses.set(INSPECT_KEY, { code: 0, stdout: JSON.stringify({ Status: 'running', RestartCount: 3 }) });
    const st = await containerState('prox4u-influxdb');
    expect(st).toMatchObject({ status: 'running', restartCount: 3 });
    dockerState.responses.set('inspect inconnu --format {{json .State}}', { code: 1, stderr: 'No such object' });
    expect(await containerState('inconnu')).toBeNull();
    // Nom invalide (1er caractère non alphanumérique — injection d'option) → null SANS spawn.
    const before = dockerState.spawnCount;
    expect(await containerState('-rm')).toBeNull();
    expect(dockerState.spawnCount).toBe(before);
  });
});

describe('restartInflux (orchestration, spawn mocké)', () => {
  it('succès : restart → santé → rapport ok', async () => {
    dockerHealthy();
    dockerState.responses.set('restart -t 60 prox4u-influxdb', { code: 0 });
    const report = await restartInflux(makeCtx());
    expect(report.ok).toBe(true);
    expect(report.healthy).toBe(true);
    expect(dockerState.calls.map((c) => c.join(' '))).toContain('restart -t 60 prox4u-influxdb');
  });

  it('docker indisponible → ok:false + message runbook (aucun restart émis)', async () => {
    dockerState.responses.set(PROBE_KEY, { code: 1, stderr: 'command not found' });
    const report = await restartInflux(makeCtx());
    expect(report.ok).toBe(false);
    expect(report.message).toContain('docker CLI inaccessible');
    expect(dockerState.calls.some((c) => c[0] === 'restart')).toBe(false);
  });

  it('mode mock → refus (aucun spawn)', async () => {
    const report = await restartInflux(makeCtx({ mock: true }));
    expect(report.ok).toBe(false);
    expect(report.message).toContain('mock');
    expect(dockerState.spawnCount).toBe(0);
  });

  it('conteneur absent → message explicite', async () => {
    dockerState.responses.set(PROBE_KEY, { code: 0, stdout: '3.11.5' });
    dockerState.responses.set(INSPECT_KEY, { code: 1, stderr: 'No such object' });
    const report = await restartInflux(makeCtx());
    expect(report.ok).toBe(false);
    expect(report.message).toContain('introuvable');
  });

  it('restart OK mais influx injoignable → ok:false + logExcerpt (diagnostic env Python)', async () => {
    vi.useFakeTimers();
    try {
      dockerHealthy();
      dockerState.responses.set('restart -t 60 prox4u-influxdb', { code: 0 });
      dockerState.responses.set('logs --tail 15 prox4u-influxdb', {
        code: 0,
        stderr: 'Serve command failed: Python environment initialization failed',
      });
      const ctx = makeCtx({ listDatabases: async () => { throw new Error('ECONNREFUSED'); } });
      const promise = restartInflux(ctx);
      await vi.advanceTimersByTimeAsync(120_000); // boucle de santé bornée (60 s) + marge
      const report = await promise;
      expect(report.ok).toBe(false);
      expect(report.healthy).toBe(false);
      expect(report.logExcerpt?.join('\n')).toContain('Python environment');
    } finally {
      vi.useRealTimers();
    }
  });

  it('client influx désactivé → santé non vérifiée (healthy: null), ok:true', async () => {
    dockerHealthy();
    dockerState.responses.set('restart -t 60 prox4u-influxdb', { code: 0 });
    const report = await restartInflux(makeCtx({ influxEnabled: false }));
    expect(report.ok).toBe(true);
    expect(report.healthy).toBeNull();
  });
});

describe('repairInfluxWal (orchestration, spawn mocké)', () => {
  it('WAL corrompus (logs + 0 octet) → quarantaine, puis start + santé ; le sain est conservé', async () => {
    const dataDir = makeDataDir();
    const quarantine = path.join(path.dirname(dataDir), 'influx-quarantine');
    try {
      dockerHealthy();
      dockerState.responses.set('stop -t 60 prox4u-influxdb', { code: 0 });
      dockerState.responses.set('logs --tail 500 prox4u-influxdb', { code: 0, stdout: INCIDENT_LOGS });
      dockerState.responses.set('start prox4u-influxdb', { code: 0 });
      const report = await repairInfluxWal(makeCtx({ dataDir }));
      expect(report.ok).toBe(true);
      expect(report.healthy).toBe(true);
      // logs : 725169+725170+725171 (dédupliqué) ∪ 0 octet : 725170+725171 → union = 3.
      expect(report.quarantined).toHaveLength(3);
      expect(report.failed).toHaveLength(0);
      expect(report.message).toContain('3 WAL corrompu(s)');
      // 725172 (plein, hors logs) CONSERVÉ ; les corrompus partis en quarantaine.
      expect(statSync(path.join(dataDir, 'proxmox-manager', 'wal', '00000725172.wal')).isFile()).toBe(true);
      expect(listQuarantine(quarantine)[0]?.files).toBe(3);
      // Ordre des ops docker : stop → logs → start.
      const ops = dockerState.calls.map((c) => c[0]);
      expect(ops.indexOf('stop')).toBeLessThan(ops.indexOf('logs'));
      expect(ops.indexOf('logs')).toBeLessThan(ops.indexOf('start'));
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(quarantine, { recursive: true, force: true });
    }
  });

  it('conteneur sain (aucun WAL corrompu) → no-op propre + redémarrage quand même', async () => {
    const dataDir = makeCleanDataDir();
    try {
      dockerHealthy();
      dockerState.responses.set('stop -t 60 prox4u-influxdb', { code: 0 });
      dockerState.responses.set('logs --tail 500 prox4u-influxdb', { code: 0, stdout: 'INFO replaying WAL file with details n_ops=1 wal_file_number=725168' });
      dockerState.responses.set('start prox4u-influxdb', { code: 0 });
      const report = await repairInfluxWal(makeCtx({ dataDir }));
      expect(report.ok).toBe(true);
      expect(report.quarantined).toHaveLength(0);
      expect(report.message).toContain('aucun WAL corrompu détecté');
      expect(dockerState.calls.map((c) => c[0])).toContain('start');
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('docker indisponible → ok:false + message runbook (aucun stop/start)', async () => {
    dockerState.responses.set(PROBE_KEY, { code: 1, stderr: 'cannot connect' });
    const report = await repairInfluxWal(makeCtx());
    expect(report.ok).toBe(false);
    expect(report.message).toContain('runbook');
    expect(dockerState.calls.some((c) => c[0] === 'stop' || c[0] === 'start')).toBe(false);
  });
});

describe('repairStatus (sonde lecture seule)', () => {
  it('docker dispo → conteneur + WAL corrompus + 0 octet', async () => {
    const dataDir = makeDataDir();
    try {
      dockerState.responses.set(PROBE_KEY, { code: 0, stdout: '3.11.5' });
      dockerState.responses.set(INSPECT_KEY, { code: 0, stdout: JSON.stringify({ Status: 'restarting', RestartCount: 95 }) });
      dockerState.responses.set('logs --tail 500 prox4u-influxdb', { code: 0, stdout: INCIDENT_LOGS });
      const st = await repairStatus(makeCtx({ dataDir }));
      expect(st.docker.available).toBe(true);
      expect(st.container).toMatchObject({ status: 'restarting', restartCount: 95 });
      expect(st.corruptWals).toHaveLength(3); // 725169+725170+725171 (dédupliqué)
      expect(st.zeroByteWals).toHaveLength(2);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('docker KO → container null + corruptWals [] mais scan FS (0 octet) conservé', async () => {
    const dataDir = makeDataDir();
    try {
      dockerState.responses.set(PROBE_KEY, { code: 1, stderr: 'nope' });
      const st = await repairStatus(makeCtx({ dataDir }));
      expect(st.docker.available).toBe(false);
      expect(st.container).toBeNull();
      expect(st.corruptWals).toEqual([]);
      expect(st.zeroByteWals).toHaveLength(2);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('runDocker (wrapper spawn)', () => {
  it('argv tableau transmis à spawn (pas de shell) + sortie capturée', async () => {
    dockerState.responses.set(PROBE_KEY, { code: 0, stdout: '3.11.5' });
    const r = await runDocker(['version', '--format', '{{.Server.Version}}'], 1_000);
    expect(r).toEqual({ code: 0, stdout: '3.11.5', stderr: '' });
    expect(dockerState.calls[dockerState.calls.length - 1]).toEqual(['version', '--format', '{{.Server.Version}}']);
  });
});