import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { nscaCfgContent, type NscaConfig } from '@prox4u/shared';

/**
 * Exécution de send_nsca : l'app génère le fichier `send_nsca.cfg` à partir de
 * la config du module (serveur, port, encrypt, mot de passe) puis lance
 * `send_nsca -H <server> -c <cfg>` avec la trame sur stdin.
 *
 * Robustesse : tout échec (binaire absent, timeout, réseau, code non zéro)
 * retourne { ok:false, message } — jamais d'exception vers l'appelant.
 * Sécurité : le mot de passe figure dans le fichier cfg (chmod 600) et n'est
 * JAMAIS loggué (seul le message d'erreur brut est renvoyé).
 */

export interface NscaSendResult {
  ok: boolean;
  /** return code NSCA de la trame (0/1/2/3) si ok, null sinon. */
  code: number | null;
  /** message lisible (jamais de mot de passe). */
  message: string;
}


/**
 * Chemin du binaire send_nsca. Détection : PATH d'abord, sinon les emplacements
 * usuels (/usr/sbin, /usr/bin). Configurable via l'env SEND_NSCA_BIN.
 */
function resolveSendNscaBin(): string {
  if (process.env.SEND_NSCA_BIN) return process.env.SEND_NSCA_BIN;
  const candidates = ['send_nsca', '/usr/sbin/send_nsca', '/usr/bin/send_nsca'];
  for (const c of candidates) {
    if (c.includes('/') && existsSync(c)) return c;
    if (which(c)) return c;
  }
  return 'send_nsca';
}

function which(bin: string): string | null {
  const dirs = (process.env.PATH ?? '').split(path.delimiter);
  for (const d of dirs) {
    const p = path.join(d, bin);
    if (existsSync(p)) return p;
  }
  return null;
}

/**
 * Cache de la détection du support de `encrypt` par le binaire installé.
 * null = pas encore testé, true/false = résultat de la sonde.
 */
let encryptSupport: boolean | null = null;

/**
 * Détermine si le binaire send_nsca installé accepte la variable `encrypt`
 * dans le cfg. Sonde : on génère un cfg de test contenant `encrypt = 1` et on
 * le fait parser par le binaire (connexion forcément en échec — on n'est pas
 * sur un vrai daemon). Si l'erreur est « Unknown variable name `encrypt' » →
 * non supporté ; sinon (erreur de socket/connexion) → le cfg a été accepté.
 * Le résultat est mis en cache (une seule sonde par processus).
 */
export function probeEncryptSupport(dir: string, bin = resolveSendNscaBin()): Promise<boolean> {
  if (encryptSupport !== null) return Promise.resolve(encryptSupport);
  return new Promise((resolve) => {
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'probe.cfg');
    writeFileSync(file, 'server = 127.0.0.1\nport = 1\nencrypt = 1\npassword = x\ntimeout = 1\n');
    const child = spawn(bin, ['-H', '127.0.0.1', '-c', file], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      // timeout sans message d'erreur cfg → le cfg a été parsé (supporté)
      encryptSupport = true;
      resolve(true);
    }, 5000);
    child.stdout.on('data', (d) => (out += String(d)));
    child.stderr.on('data', (d) => (err += String(d)));
    child.on('error', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      encryptSupport = false; // binaire absent → on n'émet pas encrypt (sans objet)
      resolve(false);
    });
    child.on('close', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const unsupported = /Unknown variable name `encrypt/i.test(err + out);
      encryptSupport = !unsupported;
      resolve(encryptSupport);
    });
    child.stdin.end();
  });
}

/** Écrit le fichier de config NSCA (chmod 600) et retourne son chemin. */
export async function writeNscaCfg(cfg: NscaConfig, dir: string, bin = resolveSendNscaBin()): Promise<string> {
  const encryptSupported = await probeEncryptSupport(dir, bin);
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'send_nsca.cfg');
  writeFileSync(file, nscaCfgContent(cfg, { encryptSupported }));
  chmodSync(file, 0o600);
  return file;
}

/**
 * R2 (ALM-A.2, plan 16) — délai d'envoi par défaut d'un lot NSCA : 10 s,
 * borné 1–120 s (`nsca.timeoutSeconds`). L'ancien délai codé en dur (20 s par
 * TRAME) rendait le tick responsable de sa propre mise en veille ; un lot
 * porte jusqu'à 200 trames dans UN processus.
 */
export const NSCA_TIMEOUT_DEFAULT_S = 10;
export const NSCA_TIMEOUT_MIN_S = 1;
export const NSCA_TIMEOUT_MAX_S = 120;

/** Délai (ms) effectif d'un envoi : paramètre explicite, sinon config (borné). */
export function nscaTimeoutMs(cfg: NscaConfig, explicitMs?: number): number {
  const s = explicitMs ?? cfg.timeoutSeconds ?? NSCA_TIMEOUT_DEFAULT_S;
  return Math.min(Math.max(s, NSCA_TIMEOUT_MIN_S), NSCA_TIMEOUT_MAX_S) * 1000;
}

/**
 * Envoie un LOT de trames NSCA en UNE invocation `send_nsca` (R2, ALM-A.2) :
 * stdin = trames concaténées (chacune terminée par `\n` — usage standard du
 * client : « send_nsca < fichier multi-lignes »). Le return code est celui du
 * processus (0 = lot accepté en bloc par le daemon).
 *
 * ⚠ **CORRECTIF E2E 2026-12-17 (plan 16 §A1.4)** : le multi-trames stdin est
 * REFUSÉ par nsca-ng-client 1.6 (Debian) face au central du labo — TOUT le
 * stdin part dans un SEUL résultat (la trame 1 avale les suivantes, séparateur
 * ETB testé sans effet). L'engine n'appelle donc cette fonction qu'avec UNE
 * trame (`[frame]`) ; le multi-trames reste disponible pour un daemon nsca-ng
 * serveur complet qui le supporterait.
 *
 * `timeoutMs` : délai au-delà duquel le processus est tué (SIGKILL) — défaut
 * `cfg.timeoutSeconds` (10 s, borné 1–120).
 */
export async function sendNscaFrames(
  cfg: NscaConfig,
  frames: string[],
  cfgDir: string,
  timeoutMs?: number,
  sendNscaBin = resolveSendNscaBin(),
): Promise<NscaSendResult> {
  if (frames.length === 0) return { ok: true, code: null, message: 'lot vide' };
  let cfgFile: string;
  try {
    cfgFile = await writeNscaCfg(cfg, cfgDir, sendNscaBin);
  } catch (err) {
    return { ok: false, code: null, message: `écriture send_nsca.cfg impossible : ${(err as Error).message}` };
  }
  const timeout = nscaTimeoutMs(cfg, timeoutMs);
  return new Promise((resolve) => {
    const child = spawn(sendNscaBin, ['-H', cfg.server, '-c', cfgFile], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    let stdout = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      resolve({ ok: false, code: null, message: `timeout send_nsca (${Math.round(timeout / 1000)} s) — serveur NSCA injoignable ?` });
    }, timeout);
    child.stdout.on('data', (d) => (stdout += String(d)));
    child.stderr.on('data', (d) => (stderr += String(d)));
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, code: null, message: `send_nsca indisponible : ${err.message}` });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // send_nsca : exit 0 = trames acceptées par le daemon. Les détails de
      // succès/échec arrivent sur stdout/stderr (jamais de mot de passe).
      if (code === 0) {
        resolve({ ok: true, code: null, message: stdout.trim() || `${frames.length} trame(s) acceptée(s)` });
      } else {
        const detail = (stderr.trim() || stdout.trim() || `exit ${code}`).slice(0, 400);
        resolve({ ok: false, code: null, message: detail });
      }
    });
    // Chaque trame se termine déjà par `\n` (buildNscaFrame / buildNscaHostFrame)
    // — la concaténation forme le « fichier multi-lignes » attendu du client.
    child.stdin.write(frames.join(''));
    child.stdin.end();
  });
}

/**
 * Envoie UNE trame NSCA (wrapper de `sendNscaFrames` — compatibilité : routes
 * « Tester », appels ponctuels). `frame` = trame complète (host\tservice\tcode\toutput\n).
 */
export async function sendNsca(cfg: NscaConfig, frame: string, cfgDir: string, sendNscaBin = resolveSendNscaBin()): Promise<NscaSendResult> {
  return sendNscaFrames(cfg, [frame], cfgDir, undefined, sendNscaBin);
}
