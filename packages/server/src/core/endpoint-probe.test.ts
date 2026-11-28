import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer as createTlsServer, type Server as TlsServer } from 'node:tls';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Agent } from 'undici';
import { probeNtpDrift, probeTlsCert } from './endpoint-probe.js';

/**
 * Sondes P5 (endpoint-probe) : probeTlsCert contre un vrai serveur TLS local
 * (cert auto-signé généré par openssl, validité 20 j) ; probeNtpDrift contre
 * un serveur HTTP local qui contrôle son header `Date`.
 */

// --- Fixtures --------------------------------------------------------------------

let tlsServer: TlsServer;
let tlsPort: number;
let httpServer: HttpServer;
let httpPort: number;
let httpDateOffsetMs = 0;
const agent = new Agent();

beforeAll(async () => {
  // Cert auto-signé 20 j (CN=probe-test) — généré une fois par fichier de test.
  const dir = mkdtempSync(path.join(tmpdir(), 'probe-tls-'));
  const keyPath = path.join(dir, 'key.pem');
  const certPath = path.join(dir, 'cert.pem');
  execFileSync(
    'openssl',
    ['req', '-x509', '-newkey', 'rsa:2048', '-keyout', keyPath, '-out', certPath, '-days', '20', '-nodes', '-subj', '/CN=probe-test'],
    { stdio: 'ignore' },
  );
  tlsServer = createTlsServer({ key: readFileSync(keyPath), cert: readFileSync(certPath) }, (sock) => sock.end());
  await new Promise<void>((res) => tlsServer.listen(0, '127.0.0.1', res));
  const tlsAddr = tlsServer.address();
  tlsPort = typeof tlsAddr === 'object' && tlsAddr ? tlsAddr.port : 0;

  // Serveur HTTP dont le header Date est contrôlé (offset vs horloge locale).
  httpServer = createHttpServer((_req, res) => {
    res.setHeader('Date', new Date(Date.now() + httpDateOffsetMs).toUTCString());
    res.setHeader('Content-Type', 'application/json');
    res.end('{"data":{}}');
  });
  await new Promise<void>((res) => httpServer.listen(0, '127.0.0.1', res));
  const httpAddr = httpServer.address();
  httpPort = typeof httpAddr === 'object' && httpAddr ? httpAddr.port : 0;
});

afterAll(async () => {
  tlsServer?.close();
  httpServer?.close();
  await agent.close();
});

// --- probeTlsCert ------------------------------------------------------------------

describe('probeTlsCert', () => {
  it('sert le certificat du serveur TLS local (20 j, auto-signé, CN=probe-test)', async () => {
    const info = await probeTlsCert(`https://127.0.0.1:${tlsPort}`);
    expect(info).not.toBeNull();
    expect(info?.daysLeft).toBeGreaterThan(19);
    expect(info?.daysLeft).toBeLessThan(21);
    expect(info?.selfSigned).toBe(true);
    expect(info?.subjectCn).toBe('probe-test');
    expect(info?.validTo).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('URL http:// (non TLS) → null', async () => {
    expect(await probeTlsCert(`http://127.0.0.1:${httpPort}`)).toBeNull();
  });

  it('port fermé (connexion refusée) → null', async () => {
    expect(await probeTlsCert('https://127.0.0.1:1', 2_000)).toBeNull();
  });

  it('URL invalide → null', async () => {
    expect(await probeTlsCert('pas une url')).toBeNull();
  });
});

// --- probeNtpDrift -----------------------------------------------------------------

describe('probeNtpDrift', () => {
  it('horloge alignée (offset 0) → |drift| < 1 s (quantification 1 s + correction)', async () => {
    httpDateOffsetMs = 0;
    const drift = await probeNtpDrift(`http://127.0.0.1:${httpPort}`, 'PVEAPIToken=x', agent);
    expect(drift).not.toBeNull();
    expect(Math.abs(drift as number)).toBeLessThan(1_000);
  });

  it('nœud en avance de 3 s → drift ≈ +3 s (± quantification)', async () => {
    httpDateOffsetMs = 3_000;
    const drift = await probeNtpDrift(`http://127.0.0.1:${httpPort}`, 'PVEAPIToken=x', agent);
    expect(drift).not.toBeNull();
    expect(drift as number).toBeGreaterThan(2_000);
    expect(drift as number).toBeLessThan(4_000);
  });

  it('nœud en retard de 3 s → drift ≈ −3 s', async () => {
    httpDateOffsetMs = -3_000;
    const drift = await probeNtpDrift(`http://127.0.0.1:${httpPort}`, 'PVEAPIToken=x', agent);
    expect(drift).not.toBeNull();
    expect(drift as number).toBeLessThan(-2_000);
    expect(drift as number).toBeGreaterThan(-4_000);
  });

  it('header Date inanalysable → null', async () => {
    const odd = createHttpServer((_req, res) => {
      res.setHeader('Date', 'not-a-date');
      res.end('{}');
    });
    await new Promise<void>((res) => odd.listen(0, '127.0.0.1', res));
    const addr = odd.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    expect(await probeNtpDrift(`http://127.0.0.1:${port}`, 'PVEAPIToken=x', agent)).toBeNull();
    odd.close();
  });

  it('port fermé → null', async () => {
    expect(await probeNtpDrift('http://127.0.0.1:1', 'PVEAPIToken=x', agent, 2_000)).toBeNull();
  });
});
