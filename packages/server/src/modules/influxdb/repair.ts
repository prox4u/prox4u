import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync, type Dirent } from 'node:fs';
import path from 'node:path';
import type { AppContext } from '../../core/poller.js';

/**
 * Chantier 30 — diagnostic / redémarrage / réparation WAL d'InfluxDB (module
 * InfluxDB V2). Automatisation de la procédure de l'incident 2026-12-20/21
 * (débrief `29-incident-influxdb-debrief.md`) :
 *
 * 1. `restartInflux`   — `docker restart -t 60` + attente de santé ;
 * 2. `repairInfluxWal` — stop → détection des WAL corrompus (parsing des logs
 *    du conteneur « Skipping corrupt WAL file … path= » — couvre les DEUX modes
 *    de corruption de l'incident : identifiants invalides ET fichiers 0 octet —
 *    + scan complément des `*.wal` de 0 o) → QUAINTAINE (déplacement
 *    réversible `data/influx-quarantine/<ts>/`, JAMAIS de suppression —
 *    décision utilisateur D3) → start → attente de santé ;
 * 3. `probeDocker` / `containerState` / `dockerLogs` / `repairStatus` —
 *    sondes de diagnostic (lecture seule).
 *
 * Garde-fous : argv FIXES (`spawn('docker', [...])`, JAMAIS de shell, zéro
 * entrée utilisateur dans les commandes — nom du conteneur validé par regex
 * avant tout usage), timeout par commande docker, chemin resolved DOIT rester
 * SOUS dataDir (garde-fou traversal), mode mock refusé (pas d'ops docker en
 * test/dev mocké). Annulation coopérative entre les étapes (signal).
 *
 * Dégradation gracieuse : docker indisponible (service sans accès CLI,
 * déploiement conteneurisé) → `probeDocker().available=false` + message
 * explicite ; l'UI replie alors sur la procédure manuelle (runbook FR/EN).
 */

/** Nom de conteneur Docker : 1er caractère alphanumérique (bloque « -flag »), ensuite [a-zA-Z0-9_.-]. */
const CONTAINER_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

/** Timeout par commande docker (les restart/stop portent `-t 60` → marge). */
const DOCKER_TIMEOUT_MS = 30_000;
const DOCKER_RESTART_TIMEOUT_MS = 120_000;
/** Attente de santé InfluxDB après redémarrage (poll 2 s). */
const HEALTH_TIMEOUT_MS = 60_000;

export interface DockerProbe {
  available: boolean;
  version?: string;
  /** Raison courte (stderr/exit) quand indisponible. */
  reason?: string;
}

export interface ContainerState {
  status: string;
  /** Santé du healthcheck docker ('healthy'/'unhealthy'/'starting') — absent si pas de healthcheck. */
  health?: string;
  restartCount?: number;
  startedAt?: string;
}

export interface RestartReport {
  ok: boolean;
  message: string;
  durationMs: number;
  /** null = santé non vérifiée (client influx désactivé). */
  healthy: boolean | null;
  container: ContainerState | null;
  /** Dernières lignes de logs du conteneur si échec (diagnostic type « env Python »). */
  logExcerpt?: string[];
}

export interface RepairReport extends RestartReport {
  /** Fichiers WAL mis en quarantaine (chemins absolus d'avant déplacement). */
  quarantined: string[];
  /** Fichiers détectés mais NON déplaçables (permissions…) — à traiter à la main. */
  failed: string[];
}

export interface QuarantineEntry {
  /** Nom du répertoire d'horodatage (`2026-12-21T20-45-12`). */
  dir: string;
  files: number;
}

export interface RepairStatus {
  docker: DockerProbe;
  container: ContainerState | null;
  /** WAL déclarés corrompus par les logs du conteneur (paths absolus existants). */
  corruptWals: string[];
  /** WAL de 0 octet (scan FS — disponible même sans docker). */
  zeroByteWals: string[];
  quarantined: QuarantineEntry[];
  dataDir: string;
  containerName: string;
}

export interface RepairOps {
  /** Progression (tasks-card) entre les étapes. */
  onStep?: (current: number, total: number, label: string) => void;
  /** Annulation coopérative — vérifiée entre les étapes. */
  signal?: AbortSignal;
}

// ---------- spawn docker (argv fixes, jamais shell) ---------------------------------

/** Exécute `docker <args>` (argv tableau — aucun shell), résout jamais (code/stderr en cas d'échec). */
export function runDocker(args: string[], timeoutMs: number = DOCKER_TIMEOUT_MS): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] });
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

// ---------- sondes docker -------------------------------------------------------------

let probeCache: { at: number; probe: DockerProbe } | null = null;

/** Réinitialise le cache de sonde (tests). */
export function resetDockerProbeCache(): void {
  probeCache = null;
}

/** Disponibilité du CLI docker — `docker version` côté serveur, cache ~60 s. */
export async function probeDocker(force = false): Promise<DockerProbe> {
  if (!force && probeCache && Date.now() - probeCache.at < 60_000) return probeCache.probe;
  let probe: DockerProbe;
  try {
    const r = await runDocker(['version', '--format', '{{.Server.Version}}'], 5_000);
    const version = r.stdout.trim();
    probe =
      r.code === 0 && version !== ''
        ? { available: true, version }
        : { available: false, reason: (r.stderr.trim() || r.stdout.trim() || `exit ${r.code ?? 'null'}`).slice(0, 200) };
  } catch (err) {
    probe = { available: false, reason: (err as Error).message.slice(0, 200) };
  }
  probeCache = { at: Date.now(), probe };
  return probe;
}

/** Parse le JSON de `docker inspect --format '{{json .State}}'` — null si illisible. */
export function parseContainerStateJson(json: string): ContainerState | null {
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

/** État d'un conteneur (`docker inspect .State`) — null si absent/docker indisponible. */
export async function containerState(name: string): Promise<ContainerState | null> {
  if (!CONTAINER_RE.test(name)) return null;
  const r = await runDocker(['inspect', name, '--format', '{{json .State}}'], 10_000);
  if (r.code !== 0) return null;
  return parseContainerStateJson(r.stdout);
}

/** Dernières lignes de logs d'un conteneur (stdout+stderr fusionnés) — '' si indisponible. */
export async function dockerLogs(name: string, tail = 500): Promise<string> {
  if (!CONTAINER_RE.test(name)) return '';
  const r = await runDocker(['logs', '--tail', String(tail), name], 15_000);
  return `${r.stdout}\n${r.stderr}`;
}

// ---------- détection / quarantaine des WAL (pures, testables) ------------------------

/** Lignes « Skipping corrupt WAL file … path=<rel> » du replay WAL (logs du conteneur). */
const CORRUPT_WAL_RE = /Skipping corrupt WAL file\b[^\n]*?path=(\S+)/g;

/**
 * Paths ABSOLUS des WAL déclarés corrompus par les logs, sous `dataDir` :
 * résolu + garde-fou traversal (doit rester sous dataDir) + existant + `.wal`
 * + dédoublonné. Les chemins des logs sont relatifs au data-dir du conteneur
 * (`<node-id>/wal/<fichier>.wal`).
 */
export function parseCorruptWalPaths(logs: string, dataDir: string): string[] {
  const root = path.resolve(dataDir);
  const out = new Set<string>();
  for (const m of logs.matchAll(CORRUPT_WAL_RE)) {
    const abs = path.resolve(root, m[1]!);
    if (!abs.startsWith(root + path.sep) || !abs.endsWith('.wal')) continue; // traversal / hors WAL
    if (existsSync(abs)) out.add(abs);
  }
  return [...out];
}

/** Scan FS : les `*.wal` de 0 octet sous `dataDir/<node-id>/wal/` (complément sans docker). */
export function scanZeroByteWals(dataDir: string): string[] {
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

/** Dossier de quarantaine dérivé du data-dir : `data/influx-quarantine/` (gitignoré via data/). */
export function quarantineDirFor(dataDir: string): string {
  return path.join(path.dirname(path.resolve(dataDir)), 'influx-quarantine');
}

/**
 * Déplace les WAL vers `<quarantineDir>/<ts>/<relatif-sous-dataDir>` (structure
 * préservée, réversible — décision D3). rename, repli copie+unlink si
 * cross-FS. Ne lève jamais : les non-déplaçables reviennent dans `failed`.
 */
export function quarantineWals(
  files: string[],
  dataDir: string,
  quarantineDir: string,
  ts: Date = new Date(),
): { moved: string[]; failed: string[] } {
  const moved: string[] = [];
  const failed: string[] = [];
  const root = path.resolve(dataDir);
  const stamp = ts.toISOString().replace(/:/g, '-').slice(0, 19);
  const base = path.join(quarantineDir, stamp);
  let madeDir = false;
  for (const f of files) {
    try {
      const abs = path.resolve(f);
      if (!abs.startsWith(root + path.sep)) throw new Error('hors dataDir'); // garde-fou
      const dest = path.join(base, path.relative(root, abs));
      if (!madeDir) {
        mkdirSync(base, { recursive: true });
        madeDir = true;
      }
      mkdirSync(path.dirname(dest), { recursive: true });
      try {
        renameSync(abs, dest);
      } catch {
        cpSync(abs, dest); // cross-FS (rename EXDEV)
        unlinkSync(abs);
      }
      moved.push(abs);
    } catch {
      failed.push(f);
    }
  }
  return { moved, failed };
}

/** Recense les entrées de quarantaine (plus récentes d'abord, borné). */
export function listQuarantine(quarantineDir: string, limit = 5): QuarantineEntry[] {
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

/** Dernières `max` lignes non vides (extrait de diagnostic). */
export function excerptLines(logs: string, max = 15): string[] {
  return logs
    .split('\n')
    .map((l) => l.replace(/\s+$/, ''))
    .filter((l) => l.trim() !== '')
    .slice(-max);
}

// ---------- operations haut niveau ----------------------------------------------------

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Santé influx : poll d'une requête légère — null = client désactivé (non vérifié). */
async function influxHealth(ctx: AppContext, timeoutMs = HEALTH_TIMEOUT_MS): Promise<{ healthy: boolean | null; lastError?: string }> {
  const influx = ctx.influx;
  if (!influx || !influx.enabled) return { healthy: null };
  const deadline = Date.now() + timeoutMs;
  let lastError: string | undefined;
  for (;;) {
    try {
      await influx.listDatabases();
      return { healthy: true };
    } catch (err) {
      lastError = (err as Error).message;
      if (Date.now() >= deadline) return { healthy: false, lastError };
      await sleep(2_000);
    }
  }
}

/** Refus explicite en mode mock (pas d'ops docker en test/dev mocké). */
function mockRefusal(ctx: AppContext): string | null {
  return ctx.config.mock ? 'mode mock — opérations docker désactivées' : null;
}

/** Garde commune : mock + nom de conteneur + disponibilité docker + existence. */
async function preflight(ctx: AppContext): Promise<{ ok: true; name: string } | { ok: false; report: Partial<RestartReport> & { message: string } }> {
  const refusal = mockRefusal(ctx);
  if (refusal) return { ok: false, report: { message: refusal, ok: false, durationMs: 0, healthy: null, container: null } };
  const name = ctx.config.influx.containerName;
  if (!CONTAINER_RE.test(name)) {
    return { ok: false, report: { message: `nom de conteneur invalide : « ${name} » (INFLUX_CONTAINER_NAME)`, ok: false, durationMs: 0, healthy: null, container: null } };
  }
  const probe = await probeDocker();
  if (!probe.available) {
    return { ok: false, report: { message: `docker CLI inaccessible (${probe.reason ?? 'raison inconnue'}) — suivre la procédure manuelle (runbook)`, ok: false, durationMs: 0, healthy: null, container: null } };
  }
  const container = await containerState(name);
  if (container == null) {
    return { ok: false, report: { message: `conteneur « ${name} » introuvable — vérifier INFLUX_CONTAINER_NAME`, ok: false, durationMs: 0, healthy: null, container: null } };
  }
  return { ok: true, name };
}

/** Redémarre le conteneur InfluxDB puis attend la santé (rapport + extrait de logs si échec). */
export async function restartInflux(ctx: AppContext, ops: RepairOps = {}): Promise<RestartReport> {
  const started = Date.now();
  const pre = await preflight(ctx);
  if (!pre.ok) return { ...(pre.report as RestartReport) };
  const name = pre.name;
  ops.onStep?.(1, 3, 'redémarrage du conteneur');
  const r = await runDocker(['restart', '-t', '60', name], DOCKER_RESTART_TIMEOUT_MS);
  if (r.code !== 0) {
    return { ok: false, message: `docker restart a échoué (exit ${r.code ?? 'null'}) : ${(r.stderr || r.stdout).trim().slice(0, 200)}`, durationMs: Date.now() - started, healthy: null, container: await containerState(name) };
  }
  ops.onStep?.(2, 3, 'attente de santé InfluxDB');
  const health = await influxHealth(ctx);
  ops.onStep?.(3, 3, 'état final');
  const container = await containerState(name);
  const durationMs = Date.now() - started;
  if (health.healthy === false) {
    return {
      ok: false,
      message: `conteneur redémarré mais InfluxDB toujours injoignable (${health.lastError ?? 'timeout'})`,
      durationMs,
      healthy: false,
      container,
      logExcerpt: excerptLines(await dockerLogs(name, 15)),
    };
  }
  return { ok: true, message: 'InfluxDB redémarré — santé rétablie', durationMs, healthy: health.healthy, container };
}

/**
 * Répare les WAL corrompus : stop → détection (logs + scan 0 o) → quarantaine
 * réversible → start → santé. Si rien n'est corrompu : no-op propre (redémarrage
 * quand même — sûr sur un conteneur sain). Les fichiers non déplaçables restent
 * dans `failed` (traitement manuel).
 */
export async function repairInfluxWal(ctx: AppContext, ops: RepairOps = {}): Promise<RepairReport> {
  const started = Date.now();
  const pre = await preflight(ctx);
  if (!pre.ok) return { ...(pre.report as RepairReport), quarantined: [], failed: [] };
  const name = pre.name;
  const dataDir = ctx.config.influx.dataDir;
  const done = (patch: Partial<RepairReport> & { message: string; ok: boolean }): RepairReport => ({
    quarantined: [],
    failed: [],
    healthy: null,
    container: null,
    durationMs: Date.now() - started,
    ...patch,
  });

  ops.signal?.throwIfAborted?.();
  ops.onStep?.(1, 5, 'arrêt du conteneur');
  await runDocker(['stop', '-t', '60', name], DOCKER_RESTART_TIMEOUT_MS); // idempotent (déjà arrêté → exit 0)

  if (ops.signal?.aborted) throw new Error('réparation annulée');
  ops.onStep?.(2, 5, 'détection des WAL corrompus');
  const logs = await dockerLogs(name, 500);
  const targets = [...new Set([...parseCorruptWalPaths(logs, dataDir), ...scanZeroByteWals(dataDir)])];

  if (ops.signal?.aborted) throw new Error('réparation annulée');
  ops.onStep?.(3, 5, `quarantaine (${targets.length} fichier(s))`);
  const quarantineDir = quarantineDirFor(dataDir);
  const { moved, failed } = quarantineWals(targets, dataDir, quarantineDir);

  if (ops.signal?.aborted) throw new Error('réparation annulée');
  ops.onStep?.(4, 5, 'redémarrage du conteneur');
  const r = await runDocker(['start', name], 60_000);
  if (r.code !== 0) {
    return done({
      ok: false,
      message: `docker start a échoué (exit ${r.code ?? 'null'}) : ${(r.stderr || r.stdout).trim().slice(0, 200)}`,
      quarantined: moved,
      failed,
      logExcerpt: excerptLines(await dockerLogs(name, 15)),
    });
  }

  ops.onStep?.(5, 5, 'attente de santé InfluxDB');
  const health = await influxHealth(ctx);
  const container = await containerState(name);
  const sante = health.healthy === true ? 'santé rétablie' : health.healthy === false ? `InfluxDB toujours injoignable (${health.lastError ?? 'timeout'})` : 'santé non vérifiée (client influx désactivé)';
  const base = moved.length === 0 ? 'aucun WAL corrompu détecté' : `${moved.length} WAL corrompu(s) mis en quarantaine`;
  const extra = failed.length > 0 ? ` — ${failed.length} fichier(s) NON déplaçable(s) (traitement manuel requis)` : '';
  return done({
    ok: health.healthy !== false,
    message: `${base} — ${sante}${extra}`,
    quarantined: moved,
    failed,
    healthy: health.healthy,
    container,
    ...(health.healthy === false ? { logExcerpt: excerptLines(await dockerLogs(name, 15)) } : {}),
  });
}

/** Diagnostic lecture seule (carte « Réparation & redémarrage » — sonde docker + FS). */
export async function repairStatus(ctx: AppContext): Promise<RepairStatus> {
  const dataDir = ctx.config.influx.dataDir;
  const containerName = ctx.config.influx.containerName;
  const probe = await probeDocker();
  const zeroByteWals = probe.available || existsSync(dataDir) ? scanZeroByteWals(dataDir) : [];
  if (!probe.available) {
    return { docker: probe, container: null, corruptWals: [], zeroByteWals, quarantined: listQuarantine(quarantineDirFor(dataDir)), dataDir, containerName };
  }
  const container = await containerState(containerName);
  const logs = container != null ? await dockerLogs(containerName, 500) : '';
  return {
    docker: probe,
    container,
    corruptWals: parseCorruptWalPaths(logs, dataDir),
    zeroByteWals,
    quarantined: listQuarantine(quarantineDirFor(dataDir)),
    dataDir,
    containerName,
  };
}