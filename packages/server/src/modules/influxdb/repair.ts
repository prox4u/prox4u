import { cpSync, existsSync, mkdirSync, renameSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import type { AppContext } from '../../core/poller.js';
import {
  type BackendProbe,
  type BackendState,
  type CmdResult,
  type InfluxDeployMode,
  type InfluxRuntime,
  type QuarantineEntry,
  type WalStore,
  createRuntime,
  runCmd,
} from './runtime.js';

/**
 * Chantier 30 — diagnostic / redémarrage / réparation WAL d'InfluxDB (module
 * InfluxDB V2). Automatisation de la procédure de l'incident 2026-12-20/21
 * (débrief `29-incident-influxdb-debrief.md`) :
 *
 * 1. `restartInflux`   — redémarrage propre + attente de santé ;
 * 2. `repairInfluxWal` — stop → détection des WAL corrompus (parsing des logs
 *    « Skipping corrupt WAL file … path= » — couvre les DEUX modes de corruption
 *    de l'incident : identifiants invalides ET fichiers 0 octet — + scan
 *    complément des `*.wal` de 0 o) → QUAINTAINE (déplacement réversible
 *    `data/influx-quarantine/<ts>/`, JAMAIS de suppression — décision D3) →
 *    start → attente de santé ;
 * 3. `repairStatus` — diagnostic (lecture seule).
 *
 * CHANTIER 31 : les opérations ne plus dépendre de docker — l'orchestration passe
 * par l'abstraction `InfluxRuntime` (`runtime.ts` : docker / systemd / ssh-systemd
 * / ssh-docker / k8s). Les helpers purs et les exports du chantier 30 sont
 * conservés (compatibilité tests + routes) ; `RestartReport`/`RepairStatus`
 * gagnent `mode` + `target` (add-only).
 *
 * Garde-fous (repris inchangés) : argv FIXES (JAMAIS de shell — le spawn vit dans
 * `runtime.ts`), entrées utilisateur validées par regex avant tout usage, timeout
 * par commande, chemin resolved DOIT rester SOUS dataDir (garde-fou traversal),
 * mode mock refusé (pas d'ops en test/dev mocké). Annulation coopérative entre
 * les étapes (signal). Dégradation gracieuse : backend inaccessible → message
 * explicite + runbook manuel côté UI.
 */

// ---------- ré-exports compatibilité chantier 30 ---------------------------------------

export {
  parseContainerStateJson,
  scanZeroByteWalsLocal as scanZeroByteWals,
  listQuarantineLocal as listQuarantine,
  resetProbeCache as resetDockerProbeCache,
} from './runtime.js';
export type { QuarantineEntry };

/** Alias de compatibilité (chantier 30) — les types vivent désormais dans runtime.ts. */
export type DockerProbe = BackendProbe;
export type ContainerState = BackendState;

/** Compat chantier 30 — sonde docker (délègue à l'adaptateur docker du runtime). */
export async function probeDocker(): Promise<DockerProbe> {
  return createRuntime({ containerName: 'compat-probe' }).probe();
}

/** Compat chantier 30 — état d'un conteneur docker (délègue au runtime ; regex gardée). */
export async function containerState(name: string): Promise<ContainerState | null> {
  return createRuntime({ containerName: name }).state();
}

export interface RestartReport {
  ok: boolean;
  message: string;
  durationMs: number;
  /** null = santé non vérifiée (client influx désactivé). */
  healthy: boolean | null;
  container: ContainerState | null;
  /** Dernières lignes de logs si échec (diagnostic type « env Python »). */
  logExcerpt?: string[];
  /** Chantier 31 — mode de déploiement actif + cible (add-only). */
  mode?: InfluxDeployMode;
  target?: string;
}

export interface RepairReport extends RestartReport {
  /** Fichiers WAL mis en quarantaine (chemins absolus d'avant déplacement). */
  quarantined: string[];
  /** Fichiers détectés mais NON déplaçables (permissions…) — à traiter à la main. */
  failed: string[];
}

export interface RepairStatus {
  docker: DockerProbe;
  container: ContainerState | null;
  /** WAL déclarés corrompus par les logs (chemins absolus). */
  corruptWals: string[];
  /** WAL de 0 octet (scan FS — disponible même sans backend). */
  zeroByteWals: string[];
  quarantined: QuarantineEntry[];
  dataDir: string;
  containerName: string;
  /** Chantier 31 — mode de déploiement actif + libellé de cible (add-only). */
  mode: InfluxDeployMode;
  target: string;
}

export interface RepairOps {
  /** Progression (tasks-card) entre les étapes. */
  onStep?: (current: number, total: number, label: string) => void;
  /** Annulation coopérative — vérifiée entre les étapes. */
  signal?: AbortSignal;
}

// ---------- spawn docker (wrapper compat — le spawn vit dans runtime.ts) ---------------

/** Exécute `docker <args>` (argv tableau — aucun shell), résout jamais. */
export function runDocker(args: string[], timeoutMs: number = 30_000): Promise<CmdResult> {
  return runCmd(['docker', ...args], timeoutMs);
}

// ---------- libellés de backend / verbes par mode (messages serveur FR) ----------------

const BACKEND_NAME: Record<InfluxDeployMode, string> = {
  docker: 'docker CLI',
  systemd: 'systemctl',
  'ssh-systemd': 'ssh',
  'ssh-docker': 'ssh',
  k8s: 'kubectl',
};
const RESTART_VERB: Record<InfluxDeployMode, string> = {
  docker: 'docker restart',
  systemd: 'systemctl restart',
  'ssh-systemd': 'ssh restart',
  'ssh-docker': 'ssh restart',
  k8s: 'kubectl delete pod',
};
const START_VERB: Record<InfluxDeployMode, string> = {
  docker: 'docker start',
  systemd: 'systemctl start',
  'ssh-systemd': 'ssh start',
  'ssh-docker': 'ssh start',
  k8s: 'kubectl delete pod',
};

/** Runtime du mode configuré (usine commune à toutes les opérations). */
export function runtimeFor(ctx: AppContext): InfluxRuntime {
  const influx = ctx.config.influx;
  return createRuntime({
    mode: influx.deployMode,
    containerName: influx.containerName,
    systemdUnit: influx.systemdUnit,
    sshTarget: influx.sshTarget,
    sshKey: influx.sshKey,
    k8sPod: influx.k8sPod,
    k8sNamespace: influx.k8sNamespace,
  });
}

// ---------- détection / quarantaine des WAL (pures, testables) ------------------------

/** Lignes « Skipping corrupt WAL file … path=<rel> » du replay WAL (logs). */
const CORRUPT_WAL_RE = /Skipping corrupt WAL file\b[^\n]*?path=(\S+)/g;

/**
 * Paths ABSOLUS des WAL déclarés corrompus par les logs, sous `dataDir` :
 * résolu + garde-fou traversal (doit rester sous dataDir) + `.wal` + dédoublonné.
 * Les chemins des logs sont relatifs au data-dir (`<node-id>/wal/<fichier>.wal`).
 * `exists` : filtre d'existence — fs local par défaut ; les modes DISTANTS
 * (ssh/k8s) passent `() => true` (l'existence est validée au déplacement).
 */
export function parseCorruptWalPaths(logs: string, dataDir: string, exists: (p: string) => boolean = existsSync): string[] {
  const root = path.resolve(dataDir);
  const out = new Set<string>();
  for (const m of logs.matchAll(CORRUPT_WAL_RE)) {
    const abs = path.resolve(root, m[1]!);
    if (!abs.startsWith(root + path.sep) || !abs.endsWith('.wal')) continue; // traversal / hors WAL
    if (exists(abs)) out.add(abs);
  }
  return [...out];
}

/** Dossier de quarantaine dérivé du data-dir : `data/influx-quarantine/` (gitignoré via data/). */
export function quarantineDirFor(dataDir: string): string {
  return path.join(path.dirname(path.resolve(dataDir)), 'influx-quarantine');
}

/**
 * Déplace les WAL vers `<quarantineDir>/<ts>/<relatif-sous-dataDir>` (structure
 * préservée, réversible — décision D3). rename, repli copie+unlink si cross-FS.
 * Ne lève jamais : les non-déplaçables reviennent dans `failed`. Helper LOCAL
 * synchrone (compat tests) — l'orchestration chantier 31 passe par `WalStore`.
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

/** Attente de santé InfluxDB après redémarrage (poll 2 s). */
const HEALTH_TIMEOUT_MS = 60_000;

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

/** Refus explicite en mode mock (pas d'ops en test/dev mocké). */
function mockRefusal(ctx: AppContext): string | null {
  return ctx.config.mock ? 'mode mock — opérations docker désactivées' : null;
}

/** Garde commune : mock + config de déploiement valide + backend dispo + cible présente. */
async function preflight(ctx: AppContext): Promise<{ ok: true; rt: InfluxRuntime } | { ok: false; report: Partial<RestartReport> & { message: string } }> {
  const refusal = mockRefusal(ctx);
  if (refusal) return { ok: false, report: { message: refusal, ok: false, durationMs: 0, healthy: null, container: null } };
  const rt = runtimeFor(ctx);
  const invalid = rt.invalidReason();
  if (invalid) return { ok: false, report: { message: invalid, ok: false, durationMs: 0, healthy: null, container: null } };
  const probe = await rt.probe();
  if (!probe.available) {
    return { ok: false, report: { message: `${BACKEND_NAME[rt.mode]} inaccessible (${probe.reason ?? 'raison inconnue'}) — suivre la procédure manuelle (runbook)`, ok: false, durationMs: 0, healthy: null, container: null } };
  }
  const state = await rt.state();
  if (state == null) {
    return { ok: false, report: { message: `${rt.noun()} « ${rt.target} » introuvable — vérifier la configuration de déploiement (INFLUX_DEPLOY_MODE + cible associée)`, ok: false, durationMs: 0, healthy: null, container: null } };
  }
  return { ok: true, rt };
}

/** Redémarre InfluxDB (mode configuré) puis attend la santé (rapport + extrait de logs si échec). */
export async function restartInflux(ctx: AppContext, ops: RepairOps = {}): Promise<RestartReport> {
  const started = Date.now();
  const pre = await preflight(ctx);
  if (!pre.ok) return { ...(pre.report as RestartReport) };
  const rt = pre.rt;
  const meta = { mode: rt.mode, target: rt.target };
  ops.onStep?.(1, 3, `redémarrage du ${rt.noun()}`);
  const r = await rt.restart();
  if (r.code !== 0) {
    return { ok: false, message: `${RESTART_VERB[rt.mode]} a échoué (exit ${r.code ?? 'null'}) : ${(r.stderr || r.stdout).trim().slice(0, 200)}`, durationMs: Date.now() - started, healthy: null, container: await rt.state(), ...meta };
  }
  ops.onStep?.(2, 3, 'attente de santé InfluxDB');
  const health = await influxHealth(ctx);
  ops.onStep?.(3, 3, 'état final');
  const container = await rt.state();
  const durationMs = Date.now() - started;
  if (health.healthy === false) {
    return {
      ok: false,
      message: `${rt.noun()} redémarré mais InfluxDB toujours injoignable (${health.lastError ?? 'timeout'})`,
      durationMs,
      healthy: false,
      container,
      logExcerpt: excerptLines(await rt.logs(15)),
      ...meta,
    };
  }
  return { ok: true, message: 'InfluxDB redémarré — santé rétablie', durationMs, healthy: health.healthy, container, ...meta };
}

/**
 * Répare les WAL corrompus : stop → détection (logs + scan 0 o) → quarantaine
 * réversible (WalStore du mode : fs local, ssh ou kubectl exec) → start → santé.
 * Si rien n'est corrompu : no-op propre (redémarrage quand même — sûr sur une
 * cible saine). Les fichiers non déplaçables restent dans `failed` (manuel).
 */
export async function repairInfluxWal(ctx: AppContext, ops: RepairOps = {}): Promise<RepairReport> {
  const started = Date.now();
  const pre = await preflight(ctx);
  if (!pre.ok) return { ...(pre.report as RepairReport), quarantined: [], failed: [] };
  const rt = pre.rt;
  const meta = { mode: rt.mode, target: rt.target };
  const dataDir = ctx.config.influx.dataDir;
  const remote = rt.mode === 'ssh-systemd' || rt.mode === 'ssh-docker' || rt.mode === 'k8s';
  const existsFn = remote ? () => true : undefined;
  const done = (patch: Partial<RepairReport> & { message: string; ok: boolean }): RepairReport => ({
    quarantined: [],
    failed: [],
    healthy: null,
    container: null,
    durationMs: Date.now() - started,
    ...patch,
  });

  ops.signal?.throwIfAborted?.();
  ops.onStep?.(1, 5, `arrêt du ${rt.noun()}`);
  await rt.stop(); // idempotent (déjà arrêté → exit 0) ; k8s : no-op documenté

  if (ops.signal?.aborted) throw new Error('réparation annulée');
  ops.onStep?.(2, 5, 'détection des WAL corrompus');
  const logs = await rt.logs(500);
  const targets = [...new Set([...parseCorruptWalPaths(logs, dataDir, existsFn), ...(await rt.store.scanZeroByteWals(dataDir))])];

  if (ops.signal?.aborted) throw new Error('réparation annulée');
  ops.onStep?.(3, 5, `quarantaine (${targets.length} fichier(s))`);
  const { moved, failed } = await quarantineViaStore(targets, dataDir, rt.store);

  if (ops.signal?.aborted) throw new Error('réparation annulée');
  ops.onStep?.(4, 5, `redémarrage du ${rt.noun()}`);
  const r = await rt.start();
  if (r.code !== 0) {
    return done({
      ok: false,
      message: `${START_VERB[rt.mode]} a échoué (exit ${r.code ?? 'null'}) : ${(r.stderr || r.stdout).trim().slice(0, 200)}`,
      quarantined: moved,
      failed,
      logExcerpt: excerptLines(await rt.logs(15)),
      ...meta,
    });
  }

  ops.onStep?.(5, 5, 'attente de santé InfluxDB');
  const health = await influxHealth(ctx);
  const container = await rt.state();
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
    ...(health.healthy === false ? { logExcerpt: excerptLines(await rt.logs(15)) } : {}),
    ...meta,
  });
}

/**
 * Quarantaine via le WalStore du mode : `<quarantineDir>/<ts>/<relatif>`
 * (structure préservée, réversible — D3). Garde-fou traversal conservé ; les
 * non-déplaçables reviennent dans `failed` (jamais de levée, jamais de suppression).
 */
async function quarantineViaStore(files: string[], dataDir: string, store: WalStore, ts: Date = new Date()): Promise<{ moved: string[]; failed: string[] }> {
  const moved: string[] = [];
  const failed: string[] = [];
  if (files.length === 0) return { moved, failed };
  const root = path.resolve(dataDir);
  const stamp = ts.toISOString().replace(/:/g, '-').slice(0, 19);
  const base = path.join(quarantineDirFor(dataDir), stamp);
  try {
    await store.mkdirp(base);
  } catch {
    // mkdirp KO → chaque move échouera et remplit `failed` (message serveur clair)
  }
  for (const f of files) {
    try {
      const abs = path.resolve(f);
      if (!abs.startsWith(root + path.sep)) throw new Error('hors dataDir'); // garde-fou
      const dest = path.join(base, path.relative(root, abs));
      await store.mkdirp(path.dirname(dest));
      await store.move(abs, dest);
      moved.push(abs);
    } catch {
      failed.push(f);
    }
  }
  return { moved, failed };
}

/** Diagnostic lecture seule (carte « Réparation & redémarrage » — sonde backend + WAL). */
export async function repairStatus(ctx: AppContext): Promise<RepairStatus> {
  const rt = runtimeFor(ctx);
  const dataDir = ctx.config.influx.dataDir;
  const containerName = ctx.config.influx.containerName;
  const remote = rt.mode === 'ssh-systemd' || rt.mode === 'ssh-docker' || rt.mode === 'k8s';
  const existsFn = remote ? () => true : undefined;
  const probe = await rt.probe();
  const zeroByteWals = await rt.store.scanZeroByteWals(dataDir);
  const quarantined = await rt.store.listQuarantine(quarantineDirFor(dataDir), 5);
  const base = { docker: probe, dataDir, containerName, mode: rt.mode, target: rt.target, zeroByteWals, quarantined };
  if (!probe.available) {
    return { ...base, container: null, corruptWals: [] };
  }
  const container = await rt.state();
  const logs = container != null ? await rt.logs(500) : '';
  return { ...base, container, corruptWals: parseCorruptWalPaths(logs, dataDir, existsFn) };
}