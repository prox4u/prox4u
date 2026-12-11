import http from 'node:http';
import https from 'node:https';
import { lookup } from 'node:dns/promises';
import {
  buildDiscordPayload,
  buildGenericPayload,
  buildNtfyPublish,
  buildSlackPayload,
  buildTeamsPayload,
  isPrivateIp,
  maskWebhookUrl,
  type NotifyChannel,
  type NotifyEvent,
} from '@prox4u/shared';

/**
 * Livraison HTTP des événements de notification vers un canal webhook
 * (piste A1, GitHub #46).
 *
 * GARDE SSRF (exigence backlog) :
 *  1. schéma http/https uniquement ;
 *  2. résolution DNS (`dns.lookup(all)`) → TOUTES les adresses vérifiées via
 *     `isPrivateIp` (shared) ; une adresse privée sans opt-in `allowPrivate`
 *     → `SsrfError`, AUCUNE requête émise ;
 *  3. PINNING IP : la requête se connecte à l'IP validée (option `host` de
 *     node:http/https) avec `Host: <hostname>` (http) ou `servername:
 *     <hostname>` (https — SNI + vérification TLS intactes) → pas de DNS
 *     rebinding entre la validation et la connexion.
 *
 * Robustesse : 3 tentatives (délais 0 / 500 ms / 2 s) sur erreur réseau ou
 * 5xx/429 ; PAS de retry sur 4xx (token invalide etc. — échec permanent) ni
 * sur SsrfError ; timeout 5 s par tentative ; corps de réponse borné à
 * 200 KiB (ignoré) ; messages d'erreur à URL masquée (jamais de secret).
 */

export class SsrfError extends Error {}

export interface DeliverResult {
  ok: boolean;
  status: number | null;
  message: string;
  attempts: number;
}

const TIMEOUT_MS = 5_000;
const MAX_BODY_BYTES = 200 * 1024;
const RETRY_DELAYS_MS = [0, 500, 2_000];

/** Résout l'URL et valide les adresses (SSRF). Renvoie l'IP pinnée. */
export async function resolveGuarded(
  url: string,
  allowPrivate: boolean,
): Promise<{ ip: string; hostname: string; port: number; secure: boolean }> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new SsrfError('URL webhook invalide');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new SsrfError('schéma http/https uniquement');
  }
  const hostname = u.hostname.replace(/^\[|\]$/g, ''); // IPv6 littérale : [::1] → ::1
  const port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
  const secure = u.protocol === 'https:';

  let addresses: string[];
  const isIpLiteral = /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || hostname.includes(':');
  if (isIpLiteral) {
    addresses = [hostname];
  } else {
    const recs = await lookup(hostname, { all: true });
    addresses = recs.map((r) => r.address);
  }
  if (addresses.length === 0) throw new SsrfError('résolution DNS vide');
  const bad = addresses.find((a) => isPrivateIp(a));
  if (bad && !allowPrivate) {
    throw new SsrfError(`adresse privée bloquée (SSRF) : ${bad} — opt-in « allowPrivate » requis`);
  }
  return { ip: addresses[0], hostname, port, secure };
}

/** Corps + en-têtes de la requête par type de canal. */
function buildRequest(channel: NotifyChannel, ev: NotifyEvent): { body: string; contentType: string; headers: Record<string, string> } {
  switch (channel.type) {
    case 'slack':
      return { body: JSON.stringify(buildSlackPayload(ev)), contentType: 'application/json', headers: {} };
    case 'discord':
      return { body: JSON.stringify(buildDiscordPayload(ev)), contentType: 'application/json', headers: {} };
    case 'teams':
      return { body: JSON.stringify(buildTeamsPayload(ev)), contentType: 'application/json', headers: {} };
    case 'ntfy':
      // Mode JSON ntfy (UTF-8 sûr — les en-têtes HTTP interdisent les emoji).
      return { body: JSON.stringify(buildNtfyPublish(ev)), contentType: 'application/json', headers: {} };
    case 'generic':
      return { body: JSON.stringify(buildGenericPayload(ev)), contentType: 'application/json', headers: {} };
    // 'smtp' ne passe jamais par ici (deliverSmtp — A2 #57) ; échec défensif.
    case 'smtp':
      throw new Error('canal smtp : livraison par deliverSmtp');
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Une tentative unique (résolution SSRF + requête + timeout). Ne jette jamais. */
async function attempt(channel: NotifyChannel, ev: NotifyEvent): Promise<DeliverResult> {
  const masked = maskWebhookUrl(channel.url);
  let target: { ip: string; hostname: string; port: number; secure: boolean };
  try {
    target = await resolveGuarded(channel.url, channel.allowPrivate);
  } catch (err) {
    return { ok: false, status: null, message: err instanceof SsrfError ? err.message : `résolution impossible : ${(err as Error).message}`, attempts: 1 };
  }
  const req = buildRequest(channel, ev);
  const headers: Record<string, string> = {
    'Content-Type': req.contentType,
    'Content-Length': String(Buffer.byteLength(req.body)),
    ...req.headers,
  };
  if (!target.secure) {
    headers.Host = target.port === 80 ? target.hostname : `${target.hostname}:${target.port}`;
  }
  const options: https.RequestOptions = {
    hostname: target.ip, // PINNING : connexion à l'IP validée
    port: target.port,
    method: 'POST',
    headers,
    timeout: TIMEOUT_MS,
  };
  if (target.secure) options.servername = target.hostname; // SNI + vérif TLS sur le nom d'origine

  return new Promise<DeliverResult>((resolve) => {
    const lib = target.secure ? https : http;
    const r = lib.request(options, (res) => {
      const status = res.statusCode ?? 0;
      let bytes = 0;
      res.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > MAX_BODY_BYTES) res.destroy(); // corps borné — on ne lit pas plus
      });
      res.on('end', () =>
        resolve({
          ok: status >= 200 && status < 300,
          status,
          message: status >= 200 && status < 300 ? `HTTP ${status}` : `HTTP ${status} vers ${masked}`,
          attempts: 1,
        }),
      );
      res.on('error', () => resolve({ ok: false, status, message: `réponse tronquée vers ${masked}`, attempts: 1 }));
    });
    r.on('timeout', () => {
      r.destroy(new Error('timeout'));
    });
    r.on('error', (err) => resolve({ ok: false, status: null, message: `${(err as Error).message} vers ${masked}`, attempts: 1 }));
    r.end(req.body);
  });
}

/**
 * Livre un événement vers un canal (avec retries sur erreur réseau / 5xx /
 * 429). `maxRetries` = nombre de TENTATTES TOTALES (1 = pas de retry — bouton
 * Tester). Ne jette jamais : le résultat est consigné par l'appelant.
 */
export async function deliver(channel: NotifyChannel, ev: NotifyEvent, maxRetries = 3): Promise<DeliverResult> {
  let last: DeliverResult = { ok: false, status: null, message: 'non tenté', attempts: 0 };
  for (let i = 0; i < Math.max(1, maxRetries); i++) {
    if (i > 0) await sleep(RETRY_DELAYS_MS[i] ?? 2_000);
    last = await attempt(channel, ev);
    last.attempts = i + 1;
    if (last.ok) return last;
    // 4xx (sauf 429) et SsrfError → échec permanent, pas de retry.
    if (last.status != null && last.status >= 400 && last.status < 500 && last.status !== 429) return last;
    if (last.message.startsWith('adresse privée bloquée') || last.message.startsWith('schéma') || last.message.includes('URL webhook invalide')) return last;
  }
  return last;
}