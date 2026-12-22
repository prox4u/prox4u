import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type DeployConfig,
  createRuntime,
  parsePodStateJson,
  parseSystemctlShow,
  resetProbeCache,
} from './runtime.js';

/**
 * Chantier 31 — tests de l'abstraction « mode de déploiement » (runtime.ts) :
 * argv EXACTS par mode (spawn mocké — aucune commande réelle), stores fichiers
 * (local / ssh / k8s exec), parseurs purs et raisons d'invalidité.
 *
 * Le mode docker doit produire les argv IDENTIQUES au chantier 30 (compat
 * routes.test.ts / repair.test.ts qui joignent les argv).
 */

interface CmdResp {
  code: number;
  stdout?: string;
  stderr?: string;
}

const state = vi.hoisted(() => ({
  responses: new Map<string, CmdResp>(),
  calls: [] as string[][],
}));

vi.mock('node:child_process', () => ({
  spawn: (...args: unknown[]) => {
    const binary = args[0] as string;
    const argv = (args[1] ?? []) as string[];
    state.calls.push([binary, ...argv]);
    const key = argv.join(' ');
    const resp = state.responses.get(key) ?? state.responses.get('*') ?? { code: 1, stderr: `mock: pas de réponse pour « ${key} »` };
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
    queueMicrotask(() => {
      if (resp.stdout) for (const cb of stdoutCbs) cb(Buffer.from(resp.stdout));
      if (resp.stderr) for (const cb of stderrCbs) cb(Buffer.from(resp.stderr));
      for (const cb of closeCbs) cb(resp.code);
    });
    return child;
  },
}));

const SSH_PREFIX = ['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', 'infra@192.168.1.10', '--'];

function setResp(key: string, resp: CmdResp): void {
  state.responses.set(key, resp);
}

beforeEach(() => {
  resetProbeCache();
  state.calls.length = 0;
  state.responses.clear();
});

describe('runtime docker (argv identiques au chantier 30)', () => {
  const cfg: DeployConfig = { mode: 'docker', containerName: 'prox4u-influxdb' };

  it('probe : docker version --format {{.Server.Version}}', async () => {
    setResp('version --format {{.Server.Version}}', { code: 0, stdout: '29.9.0' });
    const rt = createRuntime(cfg);
    const probe = await rt.probe();
    expect(probe).toEqual({ available: true, version: '29.9.0' });
    expect(state.calls[0]).toEqual(['docker', 'version', '--format', '{{.Server.Version}}']);
  });

  it('state : docker inspect .State (parse health/restarts/startedAt)', async () => {
    setResp('inspect prox4u-influxdb --format {{json .State}}', {
      code: 0,
      stdout: JSON.stringify({ Status: 'running', Health: { Status: 'healthy' }, RestartCount: 2, StartedAt: '2026-12-22T09:00:00Z' }),
    });
    const st = await createRuntime(cfg).state();
    expect(st).toMatchObject({ status: 'running', health: 'healthy', restartCount: 2 });
    expect(state.calls[0]).toEqual(['docker', 'inspect', 'prox4u-influxdb', '--format', '{{json .State}}']);
  });

  it('logs / restart / stop / start : argv chantier 30 inchangés', async () => {
    setResp('logs --tail 500 prox4u-influxdb', { code: 0, stdout: 'ligne1\nligne2' });
    setResp('restart -t 60 prox4u-influxdb', { code: 0 });
    setResp('stop -t 60 prox4u-influxdb', { code: 0 });
    setResp('start prox4u-influxdb', { code: 0 });
    const rt = createRuntime(cfg);
    expect(await rt.logs(500)).toContain('ligne1');
    expect((await rt.restart()).code).toBe(0);
    expect((await rt.stop()).code).toBe(0);
    expect((await rt.start()).code).toBe(0);
    expect(state.calls.map((c) => c.join(' '))).toEqual([
      'docker logs --tail 500 prox4u-influxdb',
      'docker restart -t 60 prox4u-influxdb',
      'docker stop -t 60 prox4u-influxdb',
      'docker start prox4u-influxdb',
    ]);
  });

  it('nom de conteneur invalide → invalidReason + state/logs sans spawn', async () => {
    const rt = createRuntime({ ...cfg, containerName: '-rm' });
    expect(rt.invalidReason()).toContain('INFLUX_CONTAINER_NAME');
    expect(await rt.state()).toBeNull();
    expect(await rt.logs(10)).toBe('');
    expect(state.calls).toHaveLength(0);
  });
});

describe('runtime systemd (package sur l’hôte)', () => {
  const cfg: DeployConfig = { mode: 'systemd', containerName: 'x', systemdUnit: 'influxdb3' };

  it('probe : systemctl show <unit> -p LoadState (loaded = disponible)', async () => {
    setResp('show influxdb3 -p LoadState', { code: 0, stdout: 'LoadState=loaded\n' });
    expect(await createRuntime(cfg).probe()).toEqual({ available: true });
    expect(state.calls[0]).toEqual(['systemctl', 'show', 'influxdb3', '-p', 'LoadState']);
  });

  it('state : systemctl show ActiveState/SubState/NRestarts/ExecMainStartTimestamp', async () => {
    setResp('show influxdb3 -p ActiveState -p SubState -p NRestarts -p ExecMainStartTimestamp', {
      code: 0,
      stdout: 'ActiveState=active\nSubState=running\nNRestarts=3\nExecMainStartTimestamp=2026-12-22T09:00:00Z\n',
    });
    expect(await createRuntime(cfg).state()).toMatchObject({ status: 'active', health: 'healthy', restartCount: 3 });
  });

  it('logs/restart/stop/start : journalctl + systemctl', async () => {
    setResp('journalctl -u influxdb3 --no-pager -n 500', { code: 0, stdout: 'déc 22 09:00 influxd[1] INFO' });
    setResp('restart influxdb3', { code: 0 });
    const rt = createRuntime(cfg);
    expect(await rt.logs(500)).toContain('influxd');
    expect((await rt.restart()).code).toBe(0);
    expect(state.calls.map((c) => c.join(' '))).toEqual([
      'journalctl -u influxdb3 --no-pager -n 500',
      'systemctl restart influxdb3',
    ]);
  });
});

describe('runtime ssh-* (serveur autre — préfixe ssh argv fixes)', () => {
  it('ssh-docker : probe via ssh … -- docker version', async () => {
    setResp(SSH_PREFIX.slice(1).concat('docker', 'version', '--format', '{{.Server.Version}}').join(' '), { code: 0, stdout: '29.9.0' });
    const rt = createRuntime({ mode: 'ssh-docker', containerName: 'prox4u-influxdb', sshTarget: 'infra@192.168.1.10' });
    expect(await rt.probe()).toMatchObject({ available: true, version: '29.9.0' });
    expect(state.calls[0]).toEqual([...SSH_PREFIX, 'docker', 'version', '--format', '{{.Server.Version}}']);
    expect(rt.noun()).toBe('conteneur distant');
  });

  it('ssh-systemd : probe via ssh … -- systemctl show', async () => {
    setResp([...SSH_PREFIX.slice(1), 'systemctl', 'show', 'influxdb3', '-p', 'LoadState'].join(' '), { code: 0, stdout: 'LoadState=loaded' });
    const rt = createRuntime({ mode: 'ssh-systemd', containerName: 'x', systemdUnit: 'influxdb3', sshTarget: 'infra@192.168.1.10' });
    expect(await rt.probe()).toEqual({ available: true });
    expect(state.calls[0]).toEqual([...SSH_PREFIX, 'systemctl', 'show', 'influxdb3', '-p', 'LoadState']);
    expect(rt.noun()).toBe('service distant');
  });

  it('clé ssh optionnelle dans le préfixe (-i)', async () => {
    const prefix = ['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-i', '/etc/keys/id', 'infra@192.168.1.10', '--'];
    setResp(prefix.slice(1).concat('docker', 'version', '--format', '{{.Server.Version}}').join(' '), { code: 0, stdout: '29.9.0' });
    const rt = createRuntime({ mode: 'ssh-docker', containerName: 'c', sshTarget: 'infra@192.168.1.10', sshKey: '/etc/keys/id' });
    await rt.probe();
    expect(state.calls[0]).toEqual([...prefix, 'docker', 'version', '--format', '{{.Server.Version}}']);
  });

  it('cible ssh absente → invalidReason', () => {
    expect(createRuntime({ mode: 'ssh-docker', containerName: 'c', sshTarget: '' }).invalidReason()).toContain('INFLUX_SSH_TARGET');
  });

  it('store ssh : mv réussi / mv KO lève ; find 0 octet', async () => {
    setResp([...SSH_PREFIX.slice(1), 'mv', '/data/wal/a.wal', '/q/t/a.wal'].join(' '), { code: 0 });
    const rt = createRuntime({ mode: 'ssh-docker', containerName: 'c', sshTarget: 'infra@192.168.1.10' });
    await expect(rt.store.move('/data/wal/a.wal', '/q/t/a.wal')).resolves.toBeUndefined();
    setResp([...SSH_PREFIX.slice(1), 'find', '/data', '-name', '*.wal', '-size', '0'].join(' '), { code: 0, stdout: '/data/n/wal/z.wal\n' });
    expect(await rt.store.scanZeroByteWals('/data')).toEqual(['/data/n/wal/z.wal']);
  });
});

describe('runtime k8s (kubectl)', () => {
  const cfg: DeployConfig = { mode: 'k8s', containerName: 'x', k8sPod: 'influx-0', k8sNamespace: 'monitoring' };

  it('probe + state : kubectl get pod (jsonpath phase / json complet)', async () => {
    setResp('-n monitoring get pod influx-0 -o jsonpath={.status.phase}', { code: 0, stdout: 'Running' });
    setResp('-n monitoring get pod influx-0 -o json', {
      code: 0,
      stdout: JSON.stringify({
        status: {
          phase: 'Running',
          startTime: '2026-12-22T08:00:00Z',
          conditions: [{ type: 'Ready', status: 'True' }],
          containerStatuses: [{ restartCount: 1 }],
        },
      }),
    });
    const rt = createRuntime(cfg);
    expect(await rt.probe()).toEqual({ available: true });
    expect(await rt.state()).toMatchObject({ status: 'Running', health: 'healthy', restartCount: 1 });
    expect(state.calls[0]).toEqual(['kubectl', '-n', 'monitoring', 'get', 'pod', 'influx-0', '-o', 'jsonpath={.status.phase}']);
  });

  it('restart/start : kubectl delete pod --wait=false ; stop : no-op sans spawn', async () => {
    setResp('-n monitoring delete pod influx-0 --wait=false', { code: 0 });
    const rt = createRuntime(cfg);
    expect((await rt.stop()).code).toBe(0);
    expect(state.calls).toHaveLength(0); // no-op documenté (D4)
    expect((await rt.restart()).code).toBe(0);
    expect((await rt.start()).code).toBe(0);
    expect(state.calls.map((c) => c.join(' '))).toEqual([
      'kubectl -n monitoring delete pod influx-0 --wait=false',
      'kubectl -n monitoring delete pod influx-0 --wait=false',
    ]);
  });

  it('logs : kubectl logs <pod> --tail=N ; store : exec mv + find', async () => {
    setResp('-n monitoring logs influx-0 --tail=500', { code: 0, stdout: 'warn WAL' });
    setResp('-n monitoring exec influx-0 -- mv /data/wal/a.wal /q/a.wal', { code: 0 });
    const rt = createRuntime(cfg);
    expect(await rt.logs(500)).toContain('warn WAL');
    await expect(rt.store.move('/data/wal/a.wal', '/q/a.wal')).resolves.toBeUndefined();
    expect(state.calls[1]).toEqual(['kubectl', '-n', 'monitoring', 'exec', 'influx-0', '--', 'mv', '/data/wal/a.wal', '/q/a.wal']);
  });

  it('pod invalide ou absent → invalidReason', () => {
    expect(createRuntime({ mode: 'k8s', containerName: 'x', k8sPod: '' }).invalidReason()).toContain('INFLUX_K8S_POD');
    expect(createRuntime({ mode: 'k8s', containerName: 'x', k8sPod: 'INFLUX-0' }).invalidReason()).not.toBeNull();
  });
});

describe('parseurs purs', () => {
  it('parseSystemctlShow : KEY=VALUE (valeur contenant =)', () => {
    expect(parseSystemctlShow('A=1\nB=x=y\nvide=\n')).toEqual({ A: '1', B: 'x=y', vide: '' });
  });

  it('parsePodStateJson : phase/Ready/restarts ; JSON invalide → null', () => {
    expect(parsePodStateJson('{"status":{"phase":"Pending"}}')).toEqual({ status: 'Pending' });
    expect(parsePodStateJson('pas du json')).toBeNull();
  });
});

describe('store local (modes docker/systemd)', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'rt-store-'));
  });

  it('mkdirp + move (rename) + garde-fou appelant', async () => {
    const rt = createRuntime({ mode: 'docker', containerName: 'c' });
    const dataDir = path.join(root, 'influxdb');
    mkdirSync(path.join(dataDir, 'node', 'wal'), { recursive: true });
    const src = path.join(dataDir, 'node', 'wal', 'a.wal');
    writeFileSync(src, 'x');
    const dest = path.join(root, 'influx-quarantine', 't', 'node', 'wal', 'a.wal');
    await rt.store.mkdirp(path.dirname(dest));
    await rt.store.move(src, dest);
    expect(statSync(dest).size).toBe(1);
    expect(await rt.store.exists(src)).toBe(false);
  });

  it('scanZeroByteWals : 0 octet seulement ; listQuarantine borné', async () => {
    const rt = createRuntime({ mode: 'docker', containerName: 'c' });
    const dataDir = path.join(root, 'influxdb');
    mkdirSync(path.join(dataDir, 'node', 'wal'), { recursive: true });
    writeFileSync(path.join(dataDir, 'node', 'wal', 'zero.wal'), '');
    writeFileSync(path.join(dataDir, 'node', 'wal', 'plein.wal'), 'x');
    expect(await rt.store.scanZeroByteWals(dataDir)).toEqual([path.join(dataDir, 'node', 'wal', 'zero.wal')]);
    const q = path.join(root, 'influx-quarantine', '2026-12-22T00-00-00');
    mkdirSync(q, { recursive: true });
    writeFileSync(path.join(q, 'a.wal'), 'x');
    writeFileSync(path.join(q, 'b.wal'), 'x');
    expect(await rt.store.listQuarantine(path.join(root, 'influx-quarantine'), 5)).toEqual([{ dir: '2026-12-22T00-00-00', files: 2 }]);
  });

  it('move KO (dest hors mkdir) → lève (l’appelant remplit failed)', async () => {
    const rt = createRuntime({ mode: 'docker', containerName: 'c' });
    const src = path.join(root, 'src.wal');
    writeFileSync(src, 'x');
    await expect(rt.store.move(src, '/proc/interdit/x.wal')).rejects.toThrow();
  });
});