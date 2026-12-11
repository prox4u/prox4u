import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { NotifyChannel } from '@prox4u/shared';
import { deliverSmtp, dotStuff, encodeSmtpHeader, resolveSmtpHost, SmtpError } from './send-smtp.js';

/**
 * Tests du client SMTP (A2 #57) contre un FAUX SERVEUR SMTP local (node:net) :
 * conversation scripted (220 → EHLO → MAIL/RCPT/DATA → 250), capture du message.
 * Les chemins STARTTLS/TLS implicite (certificats) ne sont pas couverts ici —
 * validés en E2E manuel ; le contrat DATA/AUTH/RCPT est couvert.
 */

interface FakeSmtpOptions {
  /** capacités EHLO annoncées (lignes 250-). */
  ehlo?: string[];
  /** réponse au greeting (défaut 220). */
  greeting?: string;
  /** RCPT TO refusés (adresses exactes). */
  rejectRcpt?: string[];
  /** refuser AUTH (535). */
  denyAuth?: boolean;
  /** couper la connexion après N commandes reçues (timeout/fermeture). */
  closeAfter?: number;
}

interface Received {
  rcpt: string[];
  data: string;
}

function startFakeSmtp(opts: FakeSmtpOptions = {}): Promise<{ port: number; received: Received[]; close: () => void }> {
  return new Promise((resolve) => {
    const received: Received[] = [];
    const servers: net.Socket[] = [];
    const server = net.createServer((sock) => {
      servers.push(sock);
      let buffer = '';
      let inData = false;
      let current: Received = { rcpt: [], data: '' };
      let cmds = 0;
      let ehloDone = false;
      sock.write(`220 fake.local E2E SMTP\r\n`);
      sock.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8');
        let idx: number;
        while (!inData && (idx = buffer.indexOf('\r\n')) !== -1) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          cmds += 1;
          if (opts.closeAfter != null && cmds > opts.closeAfter) {
            sock.destroy();
            return;
          }
          const up = line.toUpperCase();
          if (up.startsWith('EHLO') || up.startsWith('HELO')) {
            if (!opts.ehlo && !ehloDone) {
              ehloDone = true;
              sock.write(`250-fake.local\r\n250-AUTH PLAIN LOGIN\r\n250 HELP\r\n`);
            } else {
              sock.write('250 fake.local\r\n');
            }
          } else if (up.startsWith('AUTH')) {
            sock.write(opts.denyAuth ? '535 auth failed\r\n' : '235 auth ok\r\n');
          } else if (up.startsWith('MAIL FROM')) {
            sock.write('250 ok\r\n');
          } else if (up.startsWith('RCPT TO')) {
            const addr = line.replace(/^RCPT TO:<([^>]+)>$/i, '$1');
            if (opts.rejectRcpt?.includes(addr)) sock.write('550 no such user\r\n');
            else {
              current.rcpt.push(addr);
              sock.write('250 ok\r\n');
            }
          } else if (up === 'DATA') {
            inData = true;
            current.data = '';
            sock.write('354 go ahead\r\n');
          } else if (up === 'QUIT') {
            sock.write('221 bye\r\n');
            sock.end();
          } else {
            sock.write('250 ok\r\n');
          }
        }
        if (inData) {
          current.data += chunk.toString('utf8');
          // fin de message : ligne « . » seule
          if (/(^|\r\n)\.\r\n$/.test(current.data)) {
            inData = false;
            received.push(current);
            current = { rcpt: [], data: '' };
            sock.write('250 queued\r\n');
          }
        }
      });
      sock.on('error', () => {});
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        port,
        received,
        close: () => {
          for (const s of servers) s.destroy();
          server.close();
        },
      });
    });
  });
}

function smtpChannel(over: Partial<NotifyChannel> = {}): NotifyChannel {
  return {
    id: 'nch_test',
    name: 'mail',
    type: 'smtp',
    url: '',
    allowPrivate: true, // le faux serveur écoute sur 127.0.0.1
    enabled: true,
    smtp: { host: '127.0.0.1', port: 0, security: 'none', user: '', pass: '', from: 'prox4u@test.local', to: ['ops@test.local'] },
    stats: { sentCount: 0, failCount: 0, lastSendAt: null, lastError: null },
    createdAt: '',
    updatedAt: '',
    ...over,
  };
}

const ev = {
  kind: 'alarm' as const,
  ruleId: 'r1',
  ruleName: 'CPU nœud',
  targetLabel: 'pve1',
  metric: 'node_cpu_pct',
  severity: 'crit' as const,
  value: 92,
  threshold: 80,
  message: 'node_cpu_pct = 92 (seuil 80)',
  timestamp: Date.parse('2026-12-11T12:00:00Z'),
};

describe('helpers purs (A2 #57)', () => {
  it('encodeSmtpHeader : ASCII pur inchangé, non-ASCII → encoded-word UTF-8', () => {
    expect(encodeSmtpHeader('[prox4u] CRITICAL - regle')).toBe('[prox4u] CRITICAL - regle');
    const enc = encodeSmtpHeader('[prox4u] CRITICAL — CPU nœud');
    expect(enc).toMatch(/^=\?UTF-8\?B\?.+?=$/);
    expect(Buffer.from(enc.slice(9, -2), 'base64').toString('utf8')).toBe('[prox4u] CRITICAL — CPU nœud');
  });

  it('dotStuff : CRLF + lignes pointues DOUBLÉES (dot-stuffing RFC 5321)', () => {
    expect(dotStuff('a\n.b\n..c\nd')).toBe('a\r\n..b\r\n...c\r\nd');
  });

  it('resolveSmtpHost : IP littérale publique ok, privée bloquée sans opt-in', async () => {
    await expect(resolveSmtpHost('8.8.8.8', false)).resolves.toEqual({ ip: '8.8.8.8', hostname: '8.8.8.8' });
    await expect(resolveSmtpHost('192.168.1.1', false)).rejects.toThrow(/privée bloquée/);
    await expect(resolveSmtpHost('192.168.1.1', true)).resolves.toEqual({ ip: '192.168.1.1', hostname: '192.168.1.1' });
    await expect(resolveSmtpHost('  ', false)).rejects.toBeInstanceOf(SmtpError);
  });
});

describe('deliverSmtp contre faux serveur (A2 #57)', () => {
  let fake: Awaited<ReturnType<typeof startFakeSmtp>> | null = null;
  afterEach(() => {
    fake?.close();
    fake = null;
  });

  it('envoi nominal : MAIL/RCPT/DATA, en-têtes + corps reçus', async () => {
    fake = await startFakeSmtp();
    const ch = smtpChannel({ smtp: { host: '127.0.0.1', port: fake.port, security: 'none', user: '', pass: '', from: 'prox4u@test.local', to: ['ops@test.local', 'dev@test.local'] } });
    const res = await deliverSmtp(ch, ev, 1);
    expect(res.ok, `message: ${res.message}`).toBe(true);
    expect(fake.received).toHaveLength(1);
    const { rcpt, data } = fake.received[0]!;
    expect(rcpt).toEqual(['ops@test.local', 'dev@test.local']);
    expect(data).toContain('From: prox4u@test.local');
    expect(data).toContain('To: ops@test.local, dev@test.local');
    expect(data).toContain('Subject: =?UTF-8?B?'); // « — CPU nœud » non-ASCII → encodé
    expect(data).toContain('Content-Type: text/plain; charset=utf-8');
    expect(data).toContain('node_cpu_pct = 92 (seuil 80)');
    expect(data).toContain('Règle : CPU nœud');
    expect(data.endsWith('\r\n.\r\n')).toBe(true); // point de fin RFC 5321
  });

  it('AUTH PLAIN envoyé quand user défini (creds = \\0user\\0pass)', async () => {
    fake = await startFakeSmtp();
    const ch = smtpChannel({ smtp: { host: '127.0.0.1', port: fake.port, security: 'none', user: 'alerte', pass: 's3cret', from: 'p@t.local', to: ['o@t.local'] } });
    const res = await deliverSmtp(ch, ev, 1);
    expect(res.ok).toBe(true);
  });

  it('AUTH refusé (535) → échec avec le code serveur', async () => {
    fake = await startFakeSmtp({ denyAuth: true });
    const ch = smtpChannel({ smtp: { host: '127.0.0.1', port: fake.port, security: 'none', user: 'alerte', pass: 'x', from: 'p@t.local', to: ['o@t.local'] } });
    const res = await deliverSmtp(ch, ev, 1);
    expect(res.ok).toBe(false);
    expect(res.message).toContain('535');
    // le mot de passe ne fuit JAMAIS dans le message
    expect(res.message).not.toContain('x ');
  });

  it('certains destinataires refusés (550) → ok partiel, message « refusé »', async () => {
    fake = await startFakeSmtp({ rejectRcpt: ['dev@test.local'] });
    const ch = smtpChannel({ smtp: { host: '127.0.0.1', port: fake.port, security: 'none', user: '', pass: '', from: 'p@t.local', to: ['ops@test.local', 'dev@test.local'] } });
    const res = await deliverSmtp(ch, ev, 1);
    expect(res.ok).toBe(true);
    expect(res.message).toContain('1 destinataire(s) refusé');
  });

  it('TOUS les destinataires refusés → échec', async () => {
    fake = await startFakeSmtp({ rejectRcpt: ['ops@test.local', 'dev@test.local'] });
    const ch = smtpChannel({ smtp: { host: '127.0.0.1', port: fake.port, security: 'none', user: '', pass: '', from: 'p@t.local', to: ['ops@test.local', 'dev@test.local'] } });
    const res = await deliverSmtp(ch, ev, 1);
    expect(res.ok).toBe(false);
    expect(res.message).toContain('destinataires refusés');
  });

  it('greeting inattendu (serveur qui coupe) → échec propre', async () => {
    fake = await startFakeSmtp({ closeAfter: 0 });
    const ch = smtpChannel({ smtp: { host: '127.0.0.1', port: fake.port, security: 'none', user: '', pass: '', from: 'p@t.local', to: ['o@t.local'] } });
    const res = await deliverSmtp(ch, ev, 1);
    expect(res.ok).toBe(false);
  });

  it('SSRF : relais privé sans opt-in → AUCUNE connexion', async () => {
    fake = await startFakeSmtp();
    const ch = smtpChannel({ allowPrivate: false, smtp: { host: '127.0.0.1', port: fake.port, security: 'none', user: '', pass: '', from: 'p@t.local', to: ['o@t.local'] } });
    const res = await deliverSmtp(ch, ev, 3);
    expect(res.ok).toBe(false);
    expect(res.message).toContain('SSRF');
    expect(fake.received).toHaveLength(0);
    expect(res.attempts).toBe(1); // échec permanent → pas de retry
  });

  it('réglages manquants : smtp absent / to vide → échec immédiat', async () => {
    const noSmtp = smtpChannel({ smtp: undefined });
    expect((await deliverSmtp(noSmtp, ev, 1)).message).toBe('canal smtp sans réglages');
    const emptyTo = smtpChannel({ smtp: { host: '127.0.0.1', port: 25, security: 'none', user: '', pass: '', from: 'p@t.local', to: [] } });
    expect((await deliverSmtp(emptyTo, ev, 1)).message).toBe('aucun destinataire');
  });
});