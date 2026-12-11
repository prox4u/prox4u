import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NotifyChannel, NotifyEvent } from '@prox4u/shared';
import { deliver, resolveGuarded, SsrfError } from './send.js';

vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(async (hostname: string) => {
    if (hostname === 'internal.test') return [{ address: '10.0.0.5', family: 4 }];
    if (hostname === 'public.test') return [{ address: '93.184.216.34', family: 4 }];
    if (hostname === 'localhost') return [{ address: '127.0.0.1', family: 4 }];
    throw new Error('ENOTFOUND');
  }),
}));

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
void logger;

const ev: NotifyEvent = {
  kind: 'alarm',
  ruleId: 'r1',
  ruleName: 'CPU test',
  targetLabel: 'vm-100',
  metric: 'cpu_pct',
  severity: 'crit',
  value: 95,
  threshold: 90,
  message: 'vm-100 CPU 95% (seuil 90%)',
  timestamp: 1765450000000,
};

function channel(over: Partial<NotifyChannel> = {}): NotifyChannel {
  return {
    id: 'c1',
    name: 'test',
    type: 'slack',
    url: 'http://127.0.0.1:1/hook',
    allowPrivate: true,
    enabled: true,
    stats: { sentCount: 0, failCount: 0, lastSendAt: null, lastError: null },
    createdAt: '',
    updatedAt: '',
    ...over,
  };
}

describe('resolveGuarded (SSRF)', () => {
  it('schéma non-http → SsrfError', async () => {
    await expect(resolveGuarded('ftp://example.test/x', false)).rejects.toThrow(SsrfError);
    await expect(resolveGuarded('pas une url', false)).rejects.toThrow(SsrfError);
  });

  it('IP littérale privée sans opt-in → SsrfError ; avec opt-in → pass', async () => {
    await expect(resolveGuarded('http://127.0.0.1:8080/h', false)).rejects.toThrow(/SSRF/);
    const r = await resolveGuarded('http://127.0.0.1:8080/h', true);
    expect(r.ip).toBe('127.0.0.1');
    expect(r.port).toBe(8080);
    expect(r.secure).toBe(false);
  });

  it('DNS → adresse privée bloquée sans opt-in, autorisée avec', async () => {
    await expect(resolveGuarded('http://internal.test/h', false)).rejects.toThrow(/SSRF/);
    const r = await resolveGuarded('http://internal.test/h', true);
    expect(r.ip).toBe('10.0.0.5');
  });

  it('DNS publique → pass', async () => {
    const r = await resolveGuarded('https://public.test/h', false);
    expect(r.ip).toBe('93.184.216.34');
    expect(r.secure).toBe(true);
    expect(r.port).toBe(443);
  });
});

describe('deliver (receiver HTTP local)', () => {
  let server: http.Server;
  let port: number;
  let requests: Array<{ url: string; headers: http.IncomingHttpHeaders; body: string }>;
  let responder: (req: http.IncomingMessage, res: http.ServerResponse) => void;

  beforeEach(async () => {
    requests = [];
    responder = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
    };
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        requests.push({ url: req.url ?? '', headers: req.headers, body });
        responder(req, res);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('slack : POST JSON avec payload coloré (allowPrivate)', async () => {
    const res = await deliver(channel({ url: `http://127.0.0.1:${port}/hook` }), ev);
    expect(res.ok).toBe(true);
    expect(res.status).toBe(200);
    expect(requests).toHaveLength(1);
    expect(requests[0].headers['content-type']).toBe('application/json');
    const payload = JSON.parse(requests[0].body) as { text: string; attachments: { color: string }[] };
    expect(payload.text).toContain('CRITICAL');
    expect(payload.attachments[0].color).toBe('#ef4444');
  });

  it('Host header = hostname d’origine (pinning IP)', async () => {
    await deliver(channel({ url: `http://localhost:${port}/hook` }), ev);
    expect(requests[0].headers.host).toBe(`localhost:${port}`);
  });

  it('ntfy : publication JSON (title/priority/tags/message), UTF-8 sûr', async () => {
    const res = await deliver(channel({ type: 'ntfy', url: `http://127.0.0.1:${port}/t` }), ev);
    expect(res.ok).toBe(true);
    expect(requests[0].headers['content-type']).toBe('application/json');
    const payload = JSON.parse(requests[0].body) as { title: string; priority: number; tags: string[]; message: string };
    expect(payload.priority).toBe(5); // crit
    expect(payload.tags).toEqual(['rotating_light']);
    expect(payload.title).toContain('CRITICAL');
    expect(payload.message).toContain('cpu_pct = 95 (seuil 90)');
  });

  it('500 puis 200 → retry, ok au 2ᵉ essai', async () => {
    let n = 0;
    responder = (_req, res) => {
      n += 1;
      if (n === 1) {
        res.writeHead(500);
        res.end('boom');
      } else {
        res.writeHead(200);
        res.end('ok');
      }
    };
    const res = await deliver(channel({ url: `http://127.0.0.1:${port}/hook` }), ev, 3);
    expect(res.ok).toBe(true);
    expect(res.attempts).toBe(2);
    expect(requests).toHaveLength(2);
  });

  it('400 → PAS de retry (échec permanent)', async () => {
    responder = (_req, res) => {
      res.writeHead(400);
      res.end('bad token');
    };
    const res = await deliver(channel({ url: `http://127.0.0.1:${port}/hook` }), ev, 3);
    expect(res.ok).toBe(false);
    expect(res.status).toBe(400);
    expect(res.attempts).toBe(1);
    expect(requests).toHaveLength(1);
  });

  it('adresse privée SANS opt-in → SsrfError consignée, aucune requête', async () => {
    const res = await deliver(channel({ url: `http://127.0.0.1:${port}/hook`, allowPrivate: false }), ev, 3);
    expect(res.ok).toBe(false);
    expect(res.message).toContain('SSRF');
    expect(requests).toHaveLength(0);
  });
});