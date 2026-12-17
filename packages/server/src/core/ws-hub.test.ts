import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { DEFAULT_OVERCOMMIT_CONFIG, type MultiDashboardSnapshot } from '@prox4u/shared';
import { WsHub } from './ws-hub.js';
import { MemoryBus, BUS_CHANNEL_TASK_UPDATE } from './bus.js';

/** Snapshot minimal pour les tests. */
function snap(generatedAt: number): MultiDashboardSnapshot {
  return {
    generatedAt,
    mock: true,
    defaultEndpointId: 'ep1',
    overcommit: DEFAULT_OVERCOMMIT_CONFIG,
    endpoints: [],
    globalPra: null,
    influx: null,
  };
}

/** Résout avec le 1er message du client (ou null après `timeoutMs`). */
function firstMessage(ws: WebSocket, timeoutMs = 1500): Promise<{ type: string; data?: unknown } | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), timeoutMs);
    ws.on('message', (data) => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(data.toString()));
      } catch {
        resolve(null);
      }
    });
  });
}

describe('WsHub', () => {
  let server: Server;
  let hub: WsHub;
  let url: string;
  const clients: WebSocket[] = [];

  const connect = (): Promise<WebSocket> =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      clients.push(ws);
      ws.on('open', () => resolve(ws));
      ws.on('error', reject);
    });

  beforeAll(async () => {
    server = createServer();
    hub = new WsHub();
    hub.attach(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    url = `ws://127.0.0.1:${port}/ws`;
  });

  afterAll(async () => {
    for (const c of clients) c.terminate();
    hub.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('sans snapshot connu : le connect ne reçoit rien (pas de message fantôme)', async () => {
    // Aucun broadcast avant → lastSnapshot null → pas de snapshot immédiat.
    const ws = await connect();
    const msg = await firstMessage(ws, 300);
    expect(msg).toBeNull();
  });

  it('broadcast → reçu par les clients connectés', async () => {
    const ws = await connect();
    hub.broadcast(snap(111));
    const msg = await firstMessage(ws);
    expect(msg?.type).toBe('snapshot');
  });

  it('nouveau connect → reçoit IMMÉDIATEMENT le dernier snapshot (sans attendre le tick 5 s)', async () => {
    // Le broadcast du test précédent a mémorisé lastSnapshot.
    // L'écouteur `message` est attaché AVANT l'open : le snapshot est envoyé au
    // connect, il ne doit pas être perdu entre l'open et l'attachement.
    const ws = new WebSocket(url);
    clients.push(ws);
    const msgPromise = firstMessage(ws);
    await new Promise<void>((resolve, reject) => {
      ws.on('open', () => resolve());
      ws.on('error', reject);
    });
    const msg = await msgPromise;
    expect(msg?.type).toBe('snapshot');
    expect((msg!.data as MultiDashboardSnapshot).generatedAt).toBe(111);
  });
});

// --- suivi par user + closeUserSessions (audit sécurité 2026-12-05, item 3) -------

describe('WsHub closeUserSessions', () => {
  let server: Server;
  let hub: WsHub;
  let url: string;
  const clients: WebSocket[] = [];

  /** Connexion authentifiée : le cookie « u » mappe l'userId (miroir de index.ts). */
  const connect = (userId?: string): Promise<{ ws: WebSocket; closed: Promise<number> }> =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(url, { headers: userId ? { cookie: `u=${userId}` } : undefined });
      clients.push(ws);
      let closed: Promise<number> | null = null;
      ws.on('open', () => {
        closed = new Promise((res) => ws.on('close', (code: number) => res(code)));
        resolve({ ws, closed: closed! });
      });
      ws.on('error', reject);
    });

  beforeAll(async () => {
    server = createServer();
    hub = new WsHub();
    hub.attach(server, {
      verifyClient: (req) => {
        const m = /(?:^|;\s*)u=([^;]+)/.exec(req.headers.cookie ?? '');
        return m ? m[1] : null;
      },
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    url = `ws://127.0.0.1:${port}/ws`;
  });

  afterAll(async () => {
    for (const c of clients) c.terminate();
    hub.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('rejette au handshake sans userId résolu', async () => {
    await expect(connect()).rejects.toThrow();
  });

  it('closeUserSessions ferme les sockets du user avec le code 4001', async () => {
    const a1 = await connect('u-alice');
    const a2 = await connect('u-alice');
    expect(hub.clientCount).toBe(2);
    expect(hub.closeUserSessions('u-alice')).toBe(2);
    expect(await a1.closed).toBe(4001);
    expect(await a2.closed).toBe(4001);
  });

  it('ne touche pas les autres users', async () => {
    const bob = await connect('u-bob');
    expect(hub.closeUserSessions('u-alice')).toBe(0); // alice déjà fermée
    expect(hub.clientCount).toBe(1);
    // bob continue de recevoir les broadcasts
    hub.broadcast(snap(222));
    const msg = await firstMessage(bob.ws);
    expect(msg?.type).toBe('snapshot');
    bob.ws.terminate();
  });

  it('userId inconnu → 0 (pas d’erreur)', () => {
    expect(hub.closeUserSessions('u-inconnu')).toBe(0);
  });

  it('la fermeture d’un client retire son suivi (pas de fuite mémoire)', async () => {
    const carole = await connect('u-carole');
    carole.ws.close();
    await carole.closed;
    // Plus de socket pour ce user → closeUserSessions retourne 0.
    expect(hub.closeUserSessions('u-carole')).toBe(0);
  });

  it('onBus : task-update publié sur le bus → frame WS reçue (S2.2, K5)', async () => {
    const bus = new MemoryBus();
    hub.onBus(bus);
    const { ws } = await connect('u-task');
    bus.publish(BUS_CHANNEL_TASK_UPDATE, { id: 't1', kind: 'test', status: 'running', progress: null });
    const msg = await firstMessage(ws);
    expect(msg?.type).toBe('task-update');
    expect((msg?.data as { id: string }).id).toBe('t1');
  });
});
