import net from 'node:net';
import tls from 'node:tls';
import { lookup } from 'node:dns/promises';
import { buildSmtpBody, buildSmtpSubject, isPrivateIp, type NotifyChannel, type NotifyEvent } from '@prox4u/shared';
import type { DeliverResult } from './send.js';

/**
 * Livraison Email SMTP (piste A2, GitHub #57) — client SMTP MANUEL en
 * node:net/node:tls (zéro dépendance, cohérent avec le kit autonome : NSCA et
 * webhooks sont écrits à la main).
 *
 * Conversation : EHLO → (STARTTLS si security='starttls') → AUTH PLAIN/LOGIN si
 * `user` → MAIL FROM → RCPT TO (×destinataires) → DATA → QUIT.
 *
 * GARDE SSRF réutilisée (A1) : résolution DNS → toutes les adresses vérifiées
 * via `isPrivateIp` ; privée sans opt-in `allowPrivate` → aucune connexion.
 * PINNING IP : connexion à l'IP validée, `servername: <hostname>` pour TLS
 * (SNI + vérification du certificat sur le nom d'origine, rejectUnauthorized
 * TOUJOURS true — pas d'option « ignorer le certificat »).
 *
 * Robustesse : timeout 10 s PAR COMMANDE ; retries comme les webhooks (0/500 ms
 * /2 s) ; ne jette jamais. Les messages d'erreur ne contiennent JAMAIS le
 * mot de passe.
 */

const TIMEOUT_MS = 10_000;
const RETRY_DELAYS_MS = [0, 500, 2_000];

export class SmtpError extends Error {}

interface SmtpReply {
  code: number;
  /** TOUTES les lignes de la réponse (EHLO → capacités multi-lignes). */
  lines: string[];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Encode un en-tête mail non-ASCII en encoded-word RFC 2047 (=?UTF-8?B?…?=). */
export function encodeSmtpHeader(s: string): string {
  // eslint-disable-next-line no-control-regex
  if (/^[\x20-\x7E]*$/.test(s)) return s;
  return `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`;
}

/** Dot-stuffing + fins de ligne CRLF (contrat DATA RFC 5321). */
export function dotStuff(body: string): string {
  return body
    .split('\n')
    .map((l) => (l.startsWith('.') ? `.${l}` : l))
    .join('\r\n');
}

/** Résout le relais et valide les adresses (SSRF — same guard que send.ts). */
export async function resolveSmtpHost(
  host: string,
  allowPrivate: boolean,
): Promise<{ ip: string; hostname: string }> {
  const hostname = host.trim();
  if (!hostname) throw new SmtpError('hôte SMTP vide');
  const isIpLiteral = /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || hostname.includes(':');
  let addresses = [hostname];
  if (!isIpLiteral) {
    const recs = await lookup(hostname, { all: true });
    addresses = recs.map((r) => r.address);
    if (addresses.length === 0) throw new SmtpError('résolution DNS vide');
  }
  const bad = addresses.find((a) => isPrivateIp(a));
  if (bad && !allowPrivate) {
    throw new SmtpError(`adresse privée bloquée (SSRF) : ${bad} — opt-in « allowPrivate » requis`);
  }
  return { ip: addresses[0], hostname };
}

/**
 * Conversation SMTP — petite machine à états sur un socket (net ou tls).
 * Le buffer n'est consommé que par réponse COMPLÈTE (une réponse multi-lignes
 * « 250-a / 250 b » se termine par la ligne « CODE espace »). Toute anomalie →
 * SmtpError ; chaque attente est bornée par TIMEOUT_MS.
 */
class SmtpSession {
  private buf = '';
  private timer: NodeJS.Timeout | null = null;
  private pendingResolve: ((reply: SmtpReply) => void) | null = null;
  private pendingReject: ((err: Error) => void) | null = null;

  constructor(
    private sock: net.Socket | tls.TLSSocket,
  ) {
    this.attach(this.sock);
  }

  private attach(sock: net.Socket | tls.TLSSocket): void {
    sock.on('error', (err) => this.fail(`erreur socket : ${err.message}`));
    sock.on('close', () => this.fail('connexion fermée par le serveur'));
    sock.on('data', (chunk: Buffer) => {
      this.buf += chunk.toString('utf8');
      this.drain();
    });
  }

  private fail(msg: string): void {
    const rej = this.pendingReject;
    this.pendingResolve = null;
    this.pendingReject = null;
    this.cleanup();
    // Un close APRÈS QUIT/destroy volontaire ne doit pas rejetter d'attente vide.
    if (rej) rej(new SmtpError(msg));
  }

  private cleanup(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Retire du buffer la réponse EN COURS de completion et la renvoie ; null si incomplète. */
  private takeReply(): SmtpReply | null {
    const lines = this.buf.split('\r\n');
    let endIdx = -1;
    for (let i = 0; i < lines.length; i++) {
      if (/^\d{3} /.test(lines[i])) endIdx = i;
    }
    if (endIdx === -1) return null;
    // La réponse = TOUTES les lignes accumulées jusqu'à la ligne finale incluse
    // (le buffer ne contient que des réponses serveur — pas d'écho de DATA).
    const replyLines = lines.slice(0, endIdx + 1);
    const consumed = replyLines.join('\r\n').length + 2;
    this.buf = this.buf.slice(consumed);
    return { code: Number(replyLines[0].slice(0, 3)), lines: replyLines };
  }

  private drain(): void {
    if (!this.pendingResolve) return;
    const reply = this.takeReply();
    if (!reply) return;
    const resolve = this.pendingResolve;
    this.pendingResolve = null;
    this.pendingReject = null;
    this.cleanup();
    resolve(reply);
  }

  /** Attend la prochaine réponse serveur (buffer d'abord, sinon le socket). */
  expect(): Promise<SmtpReply> {
    const buffered = this.takeReply();
    if (buffered) return Promise.resolve(buffered);
    return new Promise<SmtpReply>((resolve, reject) => {
      this.pendingResolve = resolve;
      this.pendingReject = reject;
      this.timer = setTimeout(() => this.fail('timeout serveur'), TIMEOUT_MS);
    });
  }

  /** Envoie une commande (CRLF) et attend la réponse (codes attendu(s), sinon SmtpError). */
  async cmd(line: string, expectCodes?: number[]): Promise<SmtpReply> {
    this.sock.write(`${line}\r\n`);
    const reply = await this.expect();
    if (expectCodes && !expectCodes.includes(reply.code)) {
      throw new SmtpError(`commande « ${line.split(' ')[0]} » refusée : ${reply.code} ${reply.lines[reply.lines.length - 1] ?? ''}`);
    }
    return reply;
  }

  /** Upgrade STARTTLS (API documentée tls.connect({ socket })) + ré-attache la session. */
  async upgradeStartTls(hostname: string): Promise<void> {
    const old = this.sock as net.Socket;
    // On coupe les écouteurs AVANT la prise en main par TLS (pas de perte :
    // le serveur n'écrit rien d'ici la réponse 220 STARTTLS déjà consommée).
    old.removeAllListeners('data');
    old.removeAllListeners('error');
    old.removeAllListeners('close');
    const secure = tls.connect({ socket: old, servername: hostname, rejectUnauthorized: true });
    await new Promise<void>((resolve, reject) => {
      secure.once('secureConnect', () => resolve());
      secure.once('error', (err) => reject(new SmtpError(`STARTTLS échoué : ${err.message}`)));
    });
    this.buf = '';
    this.sock = secure;
    this.attach(secure);
  }

  close(): void {
    this.cleanup();
    this.pendingResolve = null;
    this.pendingReject = null;
    try {
      this.sock.destroy();
    } catch {
      /* déjà fermé */
    }
  }
}

/** Envoi d'un événement vers un canal SMTP — UNE tentative (ne jette jamais). */
async function attempt(channel: NotifyChannel, ev: NotifyEvent): Promise<DeliverResult> {
  const s = channel.smtp;
  if (!s) return { ok: false, status: null, message: 'canal smtp sans réglages', attempts: 1 };
  if (s.to.length === 0) return { ok: false, status: null, message: 'aucun destinataire', attempts: 1 };

  let target: { ip: string; hostname: string };
  try {
    target = await resolveSmtpHost(s.host, channel.allowPrivate);
  } catch (err) {
    return {
      ok: false,
      status: null,
      message: err instanceof SmtpError ? err.message : `résolution impossible : ${(err as Error).message}`,
      attempts: 1,
    };
  }

  let session: SmtpSession | null = null;
  try {
    // Connexion TCP (IP pinnée) — puis TLS implicite si security='tls'.
    const plain = net.connect({ host: target.ip, port: s.port, timeout: TIMEOUT_MS });
    await new Promise<void>((resolve, reject) => {
      plain.once('connect', resolve);
      plain.once('timeout', () => plain.destroy(new SmtpError('timeout connexion')));
      plain.once('error', (err) => reject(err instanceof SmtpError ? err : new SmtpError(`connexion impossible : ${err.message}`)));
    });

    let sock: net.Socket | tls.TLSSocket = plain;
    if (s.security === 'tls') {
      const secure = tls.connect({ socket: plain, servername: target.hostname, rejectUnauthorized: true });
      await new Promise<void>((resolve, reject) => {
        secure.once('secureConnect', () => resolve());
        secure.once('error', (err) => reject(new SmtpError(`TLS échoué : ${err.message}`)));
      });
      sock = secure;
    }

    session = new SmtpSession(sock);
    const greeting = await session.expect();
    if (greeting.code !== 220) throw new SmtpError(`salutation inattendue : ${greeting.code}`);

    let ehlo = await session.cmd('EHLO prox4u', [250]);

    // STARTTLS (security='starttls') → upgrade → EHLO à nouveau.
    if (s.security === 'starttls') {
      if (!ehlo.lines.some((l) => /STARTTLS/i.test(l))) throw new SmtpError('le serveur n’annonce pas STARTTLS');
      await session.cmd('STARTTLS', [220]);
      await session.upgradeStartTls(target.hostname);
      ehlo = await session.cmd('EHLO prox4u', [250]);
    }

    // AUTH (si utilisateur) — PLAIN de préférence, repli LOGIN.
    if (s.user != null && s.user !== '') {
      const caps = ehlo.lines.join('\n');
      if (/AUTH[\s\S]*?PLAIN/i.test(caps)) {
        const creds = Buffer.from(`\0${s.user}\0${s.pass ?? ''}`, 'utf8').toString('base64');
        await session.cmd(`AUTH PLAIN ${creds}`, [235]);
      } else if (/AUTH[\s\S]*?LOGIN/i.test(caps)) {
        await session.cmd('AUTH LOGIN', [334]);
        await session.cmd(Buffer.from(s.user, 'utf8').toString('base64'), [235, 334]);
        await session.cmd(Buffer.from(s.pass ?? '', 'utf8').toString('base64'), [235]);
      } else {
        throw new SmtpError('AUTH demandé mais non annoncé par le serveur');
      }
    }

    await session.cmd(`MAIL FROM:<${s.from}>`, [250]);
    let rejected = 0;
    for (const to of s.to) {
      const r = await session.cmd(`RCPT TO:<${to}>`);
      if (r.code >= 400) rejected += 1;
    }
    if (rejected === s.to.length) throw new SmtpError(`tous les destinataires refusés (${rejected})`);

    await session.cmd('DATA', [354]);
    const headers = [
      `From: ${s.from}`,
      `To: ${s.to.join(', ')}`,
      `Subject: ${encodeSmtpHeader(buildSmtpSubject(ev))}`,
      `Date: ${new Date(ev.timestamp).toUTCString()}`,
      `Message-ID: <prox4u-${Date.now()}.${Math.random().toString(36).slice(2)}@prox4u>`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: 8bit',
    ];
    const data = `${headers.join('\r\n')}\r\n\r\n${dotStuff(buildSmtpBody(ev))}\r\n.`;
    await session.cmd(data, [250]);

    try {
      await session.cmd('QUIT', [221]);
    } catch {
      /* QUIT best-effort */
    }

    return {
      ok: true,
      status: 250,
      message: rejected > 0 ? `250 — ${rejected} destinataire(s) refusé(s)` : '250 accepté',
      attempts: 1,
    };
  } catch (err) {
    return { ok: false, status: null, message: (err as Error).message, attempts: 1 };
  } finally {
    session?.close();
  }
}

/**
 * Livre un événement vers un canal SMTP (retries comme send.ts — `maxRetries`
 * = TENTATTES TOTALES, 1 = pas de retry, bouton Tester). Ne jette jamais.
 */
export async function deliverSmtp(channel: NotifyChannel, ev: NotifyEvent, maxRetries = 3): Promise<DeliverResult> {
  let last: DeliverResult = { ok: false, status: null, message: 'non tenté', attempts: 0 };
  for (let i = 0; i < Math.max(1, maxRetries); i++) {
    if (i > 0) await sleep(RETRY_DELAYS_MS[i] ?? 2_000);
    last = await attempt(channel, ev);
    last.attempts = i + 1;
    if (last.ok) return last;
    // Réglages/SSRF invalides → échec permanent, pas de retry.
    if (
      last.message.startsWith('adresse privée') ||
      last.message.startsWith('hôte SMTP') ||
      last.message === 'canal smtp sans réglages' ||
      last.message === 'aucun destinataire'
    ) {
      return last;
    }
  }
  return last;
}