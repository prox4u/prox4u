import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync, type Dirent } from 'node:fs';
import path from 'node:path';

/**
 * Chantier 31 — abstraction « mode de déploiement » d'InfluxDB pour la carte
 * « Réparation & redémarrage » (suite du chantier 30, docker-only).
 *
 * Même gestion de crash pour un InfluxDB HORS docker : package systemd (local ou
 * serveur autre via SSH), compose distant (SSH), Kubernetes. Un adaptateur par
 * mode derrière l'interface {@link InfluxRuntime} + un {@link WalStore} pour les
 * opérations fichiers (WAL corrompus → quarantaine RÉVERSIBLE, jamais de
 * suppression — décision D3 du chantier 30 reprise telle quelle).
 *
 * Garde-fous repris sans concession : argv tableau FIXES (JAMAIS de shell),
 * entrées utilisateur validées par regex avant tout usage, timeout par commande,
 * chemins WAL résolus DOIVENT rester sous dataDir (garde-fou traversal),
 * dégradation gracieuse (backend injoignable → probe.available=false + raison).
 *
 * Modes (décision D1 utilisateur 2026-12-22 — les 5 d'un coup) :
 *  - `docker`       — CLI docker local (comportement du chantier 30, argv inchangés) ;
 *  - `systemd`      — package sur l'hôte Prox4u (systemctl + journalctl) ;
 *  - `ssh-systemd`  — package sur un serveur AUTRE : `ssh <cible> -- systemctl/journalctl` ;
 *  - `ssh-docker`   — compose sur un serveur AUTRE : `ssh <cible> -- docker …` ;
 *  - `k8s`          — Kubernetes : kubectl get/logs/delete pod + exec pour les WAL.
 */

// ---------------------------------------------------------------------------
// Types partagés (ré-exportés par repair.ts pour compatibilité chantier 30)
// ---------------------------------------------------------------------------

export type InfluxDeployMode = 'docker' | 'systemd' | 'ssh-systemd' | 'ssh-docker' | 'k8s';

/** Sonde de disponibilité du backend (CLI docker / systemctl / ssh / kubectl). */
export interface BackendProbe {
  available: boolean;
  version?: string;
  /** Raison courte (stderr/exit) quand indisponible. */
  reason?: string;
}

/** État de la cible : conteneur docker, service systemd ou pod k8s. */
export interface BackendState {
  status: string;
  /** Santé du healthcheck docker ('healthy'/'unhealthy'/'starting') — absent sinon. */
  health?: string;
  restartCount?: number;
  startedAt?: string;
}

export interface CmdResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface QuarantineEntry {
  /** Nom du répertoire d'horodatage (`2026-12-21T20-45-12`). */
  dir: string;
  files: number;
}

/** Config de déploiement lue par createRuntime (subset de InfluxConfig). */
export interface DeployConfig {
  mode?: string;
  containerName: string;
  systemdUnit?: string;
  sshTarget?: string;
  sshKey?: string;
  k8sPod?: string;
  k8sNamespace?: string;
}

/**
 * Opérations fichiers sur le WAL — local (fs direct) ou distant (ssh / kubectl
 * exec). `move` NE SUPPRIME JAMAIS : déplacement réversible (rename, repli
 * copie+unlink en local) vers la quarantaine.
 */
export interface WalStore {
  /** Le chemin absolu existe-t-il (sonde distante comprise) ? */
  exists(abs: string): Promise<boolean>;
  mkdirp(dir: string): Promise<void>;
  /** Déplace src → dest ; lève en cas d'échec (l'appelant remplit `failed`). */
  move(src: string, dest: string): Promise<void>;
  /** `*.wal` de 0 octet sous dataDir (find local ou distant). */
  scanZeroByteWals(dataDir: string): Promise<string[]>;
  /** Entrées de quarantaine (répertoires triés desc, borné). */
  listQuarantine(dir: string, limit: number): Promise<QuarantineEntry[]>;
}

/** Adaptateur d'un mode de déploiement. */
export interface InfluxRuntime {
  mode: InfluxDeployMode;
  /** Nom de la cible tel que configuré (conteneur / unit / cible ssh / pod). */
  target: string;
  /** Nom commun FR pour les messages serveur (« conteneur », « service », « pod »…). */
  noun(): string;
  /** Raison de configuration invalide (regex/absence) — null si OK. */
  invalidReason(): string | null;
  probe(): Promise<BackendProbe>;
  state(): Promise<BackendState | null>;
  logs(tail: number): Promise<string>;
  restart(): Promise<CmdResult>;
  /** k8s : no-op documenté (le pod continue ; la quarantaine précède le delete). */
  stop(): Promise<CmdResult>;
  /** k8s : `kubectl delete pod` (recréation par restartPolicy). */
  start(): Promise<CmdResult>;
  store: WalStore;
}

// ---------------------------------------------------------------------------
// spawn générique (argv fixes, jamais shell) — ex-runDocker du chantier 30
// ---------------------------------------------------------------------------

/** Exécute `<argv[0]> <argv[1…]>` (argv tableau — aucun shell), résout jamais. */
export function runCmd(argv: string[], timeoutMs: number = 30_000): Promise<CmdResult> {
  return new Promise((resolve) => {
    const child = spawn(argv[0]!, argv.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(null);
    }, timeoutMs);
    child.stdout?.on('data', (d: Buffer) => { stdout += d.toString(); });
    child.stderr?.on('data', (d: Buffer) => { stderr += d.toString(); });
    child.on('error', (err: Error) => {
      stderr = stderr || String(err);
      finish(null);
    });
    child.on('close', (code) => finish(code));
  });
}

/** Timeout par commande (les restart/stop portent `-t 60` → marge). */
export const CMD_TIMEOUT_MS = 30_000;
export const CMD_RESTART_TIMEOUT_MS = 120_000;

// ---------------------------------------------------------------------------
// Validations d'entrées utilisateur (regex — JAMAIS dans un shell de toute façon)
// ---------------------------------------------------------------------------

/** 1er caractère alphanumérique (bloque « -flag »), ensuite [a-zA-Z0-9_.-]. */
export const CONTAINER_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
/** Unit systemd : alphanumériques + @ . _ - : (pas d'espace ni de métacaractère). */
export const UNIT_RE = /^[a-zA-Z0-9@._:-]+$/;
/** Cible ssh : user@hôte (ou hôte seul), caractères DNS usuels. */
export const SSH_TARGET_RE = /^[a-zA-Z0-9_.@-]+$/;
/** Nom de pod Kubernetes : DNS-1123 subdomain. */
export const POD_RE = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;

// ---------------------------------------------------------------------------
// Cache de sonde (60 s par clé mode+cible — évite un spawn par affichage de carte)
// ---------------------------------------------------------------------------

const probeCache = new Map<string, { at: number; probe: BackendProbe }>();

/** Réinitialise TOUS les caches de sonde (tests). */
export function resetProbeCache(): void {
  probeCache.clear();
}

async function probeCached(key: string, fn: () => Promise<BackendProbe>): Promise<BackendProbe> {
  const hit = probeCache.get(key);
  if (hit && Date.now() - hit.at < 60_000) return hit.probe;
  const probe = await fn();
  probeCache.set(key, { at: Date.now(), probe });
  return probe;
}

// ---------------------------------------------------------------------------
// Parseurs purs (ré-exportés par repair.ts — compatibilité chantier 30)
// ---------------------------------------------------------------------------

/** Parse le JSON de `docker inspect --format '{{json .State}}'` — null si illisible. */
export function parseContainerStateJson(json: string): BackendState | null {
  try {
    const s = JSON.parse(json) as Record<string, unknown>;
    if (typeof s.Status !== 'string') return null;
    const health = s.Health;
    return {
      status: s.Status,
      ...(health != null && typeof health === 'object' && typeof (health as { Status?: unknown }).Status === 'string'
        ? { health: (health as { Status: string }).Status }
        : {}),
      ...(typeof s.RestartCount === 'number' ? { restartCount: s.RestartCount } : {}),
      ...(typeof s.StartedAt === 'string' ? { startedAt: s.StartedAt } : {}),
    };
  } catch {
    return null;
  }
}

/** Parse la sortie `KEY=VALUE` par ligne de `systemctl show` — null si illisible. */
export function parseSystemctlShow(stdout: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of stdout.split('\n')) {
    const eq = line.indexOf('=');
    if (eq > 0) out[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return out;
}

/** Parse le JSON de `kubectl get pod -o json` → état (phase, Ready, restarts). */
export function parsePodStateJson(json: string): BackendState | null {
  try {
    const p = JSON.parse(json) as {
      status?: { phase?: string; startTime?: string; conditions?: Array<{ type?: string; status?: string }>; containerStatuses?: Array<{ restartCount?: number }> };
    };
    const phase = p.status?.phase;
    if (typeof phase !== 'string') return null;
    const ready = p.status?.conditions?.find((c) => c.type === 'Ready');
    const restarts = (p.status?.containerStatuses ?? []).reduce((n, c) => n + (c.restartCount ?? 0), 0);
    return {
      status: phase,
      ...(ready ? { health: ready.status === 'True' ? 'healthy' : 'unhealthy' } : {}),
      ...(restarts > 0 ? { restartCount: restarts } : {}),
      ...(typeof p.status?.startTime === 'string' ? { startedAt: p.status.startTime } : {}),
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// WalStore local (fs synchrone enveloppé) — modes docker / systemd
// ---------------------------------------------------------------------------

/** Scan FS local : les `*.wal` de 0 octet sous `dataDir/<node-id>/wal/`. */
export function scanZeroByteWalsLocal(dataDir: string): string[] {
  const root = path.resolve(dataDir);
  const out: string[] = [];
  let nodeIds: string[] = [];
  try {
    nodeIds = readdirSync(root);
  } catch {
    return out; // dataDir absent (influx ailleurs ?) → rien à scanner
  }
  for (const nodeId of nodeIds) {
    const walDir = path.join(root, nodeId, 'wal');
    let files: string[] = [];
    try {
      files = readdirSync(walDir);
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.endsWith('.wal')) continue;
      const abs = path.join(walDir, f);
      try {
        if (statSync(abs).size === 0) out.push(abs);
      } catch {
        // disparu entre le listage et le stat → ignoré
      }
    }
  }
  return out;
}

function countWalFiles(dir: string): number {
  let n = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    let entries: Dirent[] = [];
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const abs = path.join(cur, e.name);
      if (e.isDirectory()) stack.push(abs);
      else if (e.name.endsWith('.wal')) n++;
    }
  }
  return n;
}

/** Recense les entrées de quarantaine LOCALES (plus récentes d'abord, borné). */
export function listQuarantineLocal(quarantineDir: string, limit = 5): QuarantineEntry[] {
  let entries: string[] = [];
  try {
    entries = readdirSync(quarantineDir);
  } catch {
    return [];
  }
  const dirs = entries
    .filter((e) => {
      try {
        return statSync(path.join(quarantineDir, e)).isDirectory();
      } catch {
        return false;
      }
    })
    .sort()
    .reverse()
    .slice(0, limit);
  return dirs.map((d) => ({ dir: d, files: countWalFiles(path.join(quarantineDir, d)) }));
}

const localStore: WalStore = {
  async exists(abs) {
    return existsSync(abs);
  },
  async mkdirp(dir) {
    mkdirSync(dir, { recursive: true });
  },
  async move(src, dest) {
    try {
      renameSync(src, dest);
    } catch {
      cpSync(src, dest); // cross-FS (rename EXDEV)
      unlinkSync(src);
    }
  },
  async scanZeroByteWals(dataDir) {
    return scanZeroByteWalsLocal(dataDir);
  },
  async listQuarantine(dir, limit) {
    return listQuarantineLocal(dir, limit);
  },
};

// ---------------------------------------------------------------------------
// Adaptateurs
// ---------------------------------------------------------------------------

/** Opérations liées à une cible (fabriques par mode — zéro argument côté appelant). */
interface Dockerish {
  probe: () => Promise<BackendProbe>;
  state: () => Promise<BackendState | null>;
  logs: (tail: number) => Promise<string>;
  restart: () => Promise<CmdResult>;
  stop: () => Promise<CmdResult>;
  start: () => Promise<CmdResult>;
}

/** Commandes docker locales (argv IDENTIQUES au chantier 30 — compat tests). */
function dockerOps(name: string): Dockerish {
  return {
    probe: async () => {
      const r = await runCmd(['docker', 'version', '--format', '{{.Server.Version}}'], 5_000);
      const version = r.stdout.trim();
      return r.code === 0 && version !== ''
        ? { available: true, version }
        : { available: false, reason: (r.stderr.trim() || r.stdout.trim() || `exit ${r.code ?? 'null'}`).slice(0, 200) };
    },
    state: async () => {
      if (!CONTAINER_RE.test(name)) return null;
      const r = await runCmd(['docker', 'inspect', name, '--format', '{{json .State}}'], 10_000);
      return r.code === 0 ? parseContainerStateJson(r.stdout) : null;
    },
    logs: async (tail) => {
      if (!CONTAINER_RE.test(name)) return '';
      const r = await runCmd(['docker', 'logs', '--tail', String(tail), name], 15_000);
      return `${r.stdout}\n${r.stderr}`;
    },
    restart: () => runCmd(['docker', 'restart', '-t', '60', name], CMD_RESTART_TIMEOUT_MS),
    stop: () => runCmd(['docker', 'stop', '-t', '60', name], CMD_RESTART_TIMEOUT_MS),
    start: () => runCmd(['docker', 'start', name], 60_000),
  };
}

/** Commandes systemd (unit = nom de service ou de fichier d'unité) ; `prefix` = ssh pour ssh-systemd. */
function systemdOps(unit: string, prefix: string[] = []): Dockerish {
  return {
    probe: async () => {
      const r = await runCmd([...prefix, 'systemctl', 'show', unit, '-p', 'LoadState'], 5_000);
      const load = parseSystemctlShow(r.stdout).LoadState;
      return r.code === 0 && load === 'loaded'
        ? { available: true }
        : { available: false, reason: (r.stderr.trim() || `LoadState=${load ?? '?'} (exit ${r.code ?? 'null'})`).slice(0, 200) };
    },
    state: async () => {
      const r = await runCmd([...prefix, 'systemctl', 'show', unit, '-p', 'ActiveState', '-p', 'SubState', '-p', 'NRestarts', '-p', 'ExecMainStartTimestamp'], 10_000);
      if (r.code !== 0) return null;
      const s = parseSystemctlShow(r.stdout);
      if (s.LoadState === 'not-found' || s.ActiveState == null || s.ActiveState === '') return null;
      const restarts = Number.parseInt(s.NRestarts ?? '', 10);
      return {
        status: s.ActiveState,
        ...(s.SubState ? { health: s.SubState === 'running' ? 'healthy' : s.SubState === 'auto-restart' ? 'starting' : 'unhealthy' } : {}),
        ...(Number.isFinite(restarts) ? { restartCount: restarts } : {}),
        ...(s.ExecMainStartTimestamp && s.ExecMainStartTimestamp !== 'n/a' ? { startedAt: s.ExecMainStartTimestamp } : {}),
      };
    },
    logs: async (tail) => {
      const r = await runCmd([...prefix, 'journalctl', '-u', unit, '--no-pager', '-n', String(tail)], 15_000);
      return `${r.stdout}\n${r.stderr}`;
    },
    restart: () => runCmd([...prefix, 'systemctl', 'restart', unit], CMD_RESTART_TIMEOUT_MS),
    stop: () => runCmd([...prefix, 'systemctl', 'stop', unit], CMD_RESTART_TIMEOUT_MS),
    start: () => runCmd([...prefix, 'systemctl', 'start', unit], 60_000),
  };
}

/** Préfixe ssh commun aux modes ssh-* (argv fixes — jamais de shell). */
function sshPrefix(cfg: DeployConfig): string[] {
  const key = cfg.sshKey && cfg.sshKey.length > 0 ? ['-i', cfg.sshKey] : [];
  return ['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', ...key, cfg.sshTarget ?? '', '--'];
}

/** Commandes docker LOCALES mais exécutées via ssh (compose sur serveur autre). */
function sshDockerOps(cfg: DeployConfig): Dockerish {
  const p = sshPrefix(cfg);
  const name = cfg.containerName;
  return {
    probe: async () => {
      const r = await runCmd([...p, 'docker', 'version', '--format', '{{.Server.Version}}'], 10_000);
      const version = r.stdout.trim();
      return r.code === 0 && version !== ''
        ? { available: true, version }
        : { available: false, reason: (r.stderr.trim() || r.stdout.trim() || `exit ${r.code ?? 'null'}`).slice(0, 200) };
    },
    state: async () => {
      if (!CONTAINER_RE.test(name)) return null;
      const r = await runCmd([...p, 'docker', 'inspect', name, '--format', '{{json .State}}'], 15_000);
      return r.code === 0 ? parseContainerStateJson(r.stdout) : null;
    },
    logs: async (tail) => {
      if (!CONTAINER_RE.test(name)) return '';
      const r = await runCmd([...p, 'docker', 'logs', '--tail', String(tail), name], 20_000);
      return `${r.stdout}\n${r.stderr}`;
    },
    restart: () => runCmd([...p, 'docker', 'restart', '-t', '60', name], CMD_RESTART_TIMEOUT_MS + 10_000),
    stop: () => runCmd([...p, 'docker', 'stop', '-t', '60', name], CMD_RESTART_TIMEOUT_MS + 10_000),
    start: () => runCmd([...p, 'docker', 'start', name], 70_000),
  };
}

/** WalStore distant : toutes les opérations fichiers passent par `ssh -- …`. */
function sshStore(prefix: string[]): WalStore {
  const run = (args: string[], timeout = 15_000) => runCmd([...prefix, ...args], timeout);
  return {
    async exists(abs) {
      const r = await run(['test', '-e', abs], 10_000);
      return r.code === 0;
    },
    async mkdirp(dir) {
      await run(['mkdir', '-p', dir]);
    },
    async move(src, dest) {
      const r = await run(['mv', src, dest], 30_000);
      if (r.code !== 0) throw new Error((r.stderr.trim() || `exit ${r.code ?? 'null'}`).slice(0, 200));
    },
    async scanZeroByteWals(dataDir) {
      const r = await run(['find', dataDir, '-name', '*.wal', '-size', '0'], 20_000);
      if (r.code !== 0) return [];
      return r.stdout.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
    },
    async listQuarantine(dir, limit) {
      const r = await run(['ls', '-1', dir], 10_000);
      if (r.code !== 0) return [];
      const dirs = r.stdout.split('\n').map((l) => l.trim()).filter((l) => l.length > 0).sort().reverse().slice(0, limit);
      const out: QuarantineEntry[] = [];
      for (const d of dirs) {
        const c = await run(['find', path.join(dir, d), '-name', '*.wal'], 10_000);
        out.push({ dir: d, files: c.code === 0 ? c.stdout.split('\n').filter((l) => l.trim() !== '').length : 0 });
      }
      return out;
    },
  };
}

/** Commandes kubectl (pod exact ; namespace optionnel). */
function k8sOps(cfg: DeployConfig): Dockerish {
  const base = (args: string[]) => ['kubectl', ...(cfg.k8sNamespace ? ['-n', cfg.k8sNamespace] : []), ...args];
  const pod = cfg.k8sPod ?? '';
  return {
    probe: async () => {
      const r = await runCmd(base(['get', 'pod', pod, '-o', 'jsonpath={.status.phase}']), 10_000);
      const phase = r.stdout.trim();
      return r.code === 0 && phase !== ''
        ? { available: true }
        : { available: false, reason: (r.stderr.trim() || r.stdout.trim() || `exit ${r.code ?? 'null'}`).slice(0, 200) };
    },
    state: async () => {
      const r = await runCmd(base(['get', 'pod', pod, '-o', 'json']), 10_000);
      return r.code === 0 ? parsePodStateJson(r.stdout) : null;
    },
    logs: async (tail) => {
      const r = await runCmd(base(['logs', pod, `--tail=${tail}`]), 15_000);
      return `${r.stdout}\n${r.stderr}`;
    },
    // D4 : redémarrage = delete pod (restartPolicy recreate) ; stop = no-op
    // documenté (le pod continue — la quarantaine des WAL précède le delete).
    restart: () => runCmd(base(['delete', 'pod', pod, '--wait=false']), CMD_RESTART_TIMEOUT_MS),
    stop: async () => ({ code: 0, stdout: '', stderr: '' }),
    start: () => runCmd(base(['delete', 'pod', pod, '--wait=false']), CMD_RESTART_TIMEOUT_MS),
  };
}

/** WalStore k8s : opérations fichiers via `kubectl exec -- …` (volume PVC). */
function k8sStore(cfg: DeployConfig): WalStore {
  const base = (args: string[]) => ['kubectl', ...(cfg.k8sNamespace ? ['-n', cfg.k8sNamespace] : []), ...args];
  const pod = cfg.k8sPod ?? '';
  const run = (args: string[], timeout = 15_000) => runCmd(base(['exec', pod, '--', ...args]), timeout);
  return {
    async exists(abs) {
      const r = await run(['test', '-e', abs], 10_000);
      return r.code === 0;
    },
    async mkdirp(dir) {
      await run(['mkdir', '-p', dir]);
    },
    async move(src, dest) {
      const r = await run(['mv', src, dest], 30_000);
      if (r.code !== 0) throw new Error((r.stderr.trim() || `exit ${r.code ?? 'null'}`).slice(0, 200));
    },
    async scanZeroByteWals(dataDir) {
      const r = await run(['find', dataDir, '-name', '*.wal', '-size', '0'], 20_000);
      if (r.code !== 0) return [];
      return r.stdout.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
    },
    async listQuarantine(dir, limit) {
      const r = await run(['ls', '-1', dir], 10_000);
      if (r.code !== 0) return [];
      const dirs = r.stdout.split('\n').map((l) => l.trim()).filter((l) => l.length > 0).sort().reverse().slice(0, limit);
      const out: QuarantineEntry[] = [];
      for (const d of dirs) {
        const c = await run(['find', path.join(dir, d), '-name', '*.wal'], 10_000);
        out.push({ dir: d, files: c.code === 0 ? c.stdout.split('\n').filter((l) => l.trim() !== '').length : 0 });
      }
      return out;
    },
  };
}

// ---------------------------------------------------------------------------
// Fabrique
// ---------------------------------------------------------------------------

/** Modes reconnus (exporté pour la validation config + l'UI). */
export const DEPLOY_MODES: readonly InfluxDeployMode[] = ['docker', 'systemd', 'ssh-systemd', 'ssh-docker', 'k8s'];

/**
 * Construit l'adaptateur du mode configuré. Un mode inconnu retombe sur `docker`
 * (comportement historique) — la raison est remonter via invalidReason() côté UI.
 */
export function createRuntime(cfg: DeployConfig): InfluxRuntime {
  const mode: InfluxDeployMode = (DEPLOY_MODES as readonly string[]).includes(cfg.mode ?? '') ? (cfg.mode as InfluxDeployMode) : 'docker';
  const systemdUnit = cfg.systemdUnit && cfg.systemdUnit.length > 0 ? cfg.systemdUnit : 'influxdb3';

  switch (mode) {
    case 'systemd': {
      const ops = systemdOps(systemdUnit);
      return {
        mode,
        target: systemdUnit,
        noun: () => 'service',
        invalidReason: () => (UNIT_RE.test(systemdUnit) ? null : `nom d'unité systemd invalide : « ${systemdUnit} » (INFLUX_SYSTEMD_UNIT)`),
        probe: () => probeCached(`systemd|${systemdUnit}`, ops.probe),
        state: () => ops.state(),
        logs: (tail) => ops.logs(tail),
        restart: ops.restart,
        stop: ops.stop,
        start: ops.start,
        store: localStore,
      };
    }
    case 'ssh-systemd':
    case 'ssh-docker': {
      const target = cfg.sshTarget ?? '';
      const inner = mode === 'ssh-docker' ? sshDockerOps(cfg) : systemdOps(systemdUnit, sshPrefix(cfg));
      const name = mode === 'ssh-docker' ? cfg.containerName : systemdUnit;
      return {
        mode,
        target: `${target}${mode === 'ssh-docker' ? ` (conteneur ${cfg.containerName})` : ` (service ${systemdUnit})`}`,
        noun: () => (mode === 'ssh-docker' ? 'conteneur distant' : 'service distant'),
        invalidReason: () => {
          if (!SSH_TARGET_RE.test(target) || target.length === 0) return `cible ssh invalide ou absente : « ${target} » (INFLUX_SSH_TARGET)`;
          if (mode === 'ssh-docker' && !CONTAINER_RE.test(cfg.containerName)) return `nom de conteneur invalide : « ${cfg.containerName} » (INFLUX_CONTAINER_NAME)`;
          if (mode === 'ssh-systemd' && !UNIT_RE.test(systemdUnit)) return `nom d'unité systemd invalide : « ${systemdUnit} » (INFLUX_SYSTEMD_UNIT)`;
          return null;
        },
        probe: () => probeCached(`${mode}|${target}|${name}`, inner.probe),
        state: () => inner.state(),
        logs: (tail) => inner.logs(tail),
        restart: inner.restart,
        stop: inner.stop,
        start: inner.start,
        store: sshStore(sshPrefix(cfg)),
      };
    }
    case 'k8s': {
      const pod = cfg.k8sPod ?? '';
      const ops = k8sOps(cfg);
      return {
        mode,
        target: pod,
        noun: () => 'pod',
        invalidReason: () => (POD_RE.test(pod) && pod.length > 0 ? null : `nom de pod invalide ou absent : « ${pod} » (INFLUX_K8S_POD)`),
        probe: () => probeCached(`k8s|${pod}`, ops.probe),
        state: () => ops.state(),
        logs: (tail) => ops.logs(tail),
        restart: ops.restart,
        stop: ops.stop,
        start: ops.start,
        store: k8sStore(cfg),
      };
    }
    case 'docker':
    default: {
      const name = cfg.containerName;
      const ops = dockerOps(name);
      return {
        mode: 'docker',
        target: name,
        noun: () => 'conteneur',
        invalidReason: () => (CONTAINER_RE.test(name) ? null : `nom de conteneur invalide : « ${name} » (INFLUX_CONTAINER_NAME)`),
        probe: () => probeCached(`docker|${name}`, ops.probe),
        state: () => ops.state(),
        logs: (tail) => ops.logs(tail),
        restart: ops.restart,
        stop: ops.stop,
        start: ops.start,
        store: localStore,
      };
    }
  }
}