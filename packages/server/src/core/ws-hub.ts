import type { IncomingMessage, Server } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import type { MultiDashboardSnapshot } from '@prox4u/shared';
import { BUS_CHANNEL_ALARMS, BUS_CHANNEL_MODULES_CHANGED, BUS_CHANNEL_TASK_UPDATE, type EventBus } from './bus.js';

/** Requête d'upgrade — le hub y stampe l'userId résolu par verifyClient. */
interface TrackedRequest extends IncomingMessage {
  prox4uUserId?: string;
}

/**
 * Hub WebSocket : pousse le snapshot multi-endpoints au rythme du poller (5 s).
 * Au connect, envoie immédiatement le dernier snapshot connu.
 *
 * Les connexions sont **suivies par utilisateur** (userId résolu au handshake
 * par `verifyClient`) : `closeUserSessions(userId)` ferme leurs sockets —
 * utilisé quand un admin désactive un user ou réinitialise son mot de passe
 * (audit sécurité 2026-12-05, item 3 : l'authentification WS n'a lieu qu'au
 * handshake, sans fermeture un user désactivé continuait de recevoir les
 * snapshots jusqu'à sa propre déconnexion).
 */
export class WsHub {
  private wss: WebSocketServer | null = null;
  /** Dernier snapshot connu — renvoyé IMMÉDIATEMENT à un client qui se connecte
   *  (sans attendre le tick poller suivant, 5 s) : reconnexion/rechargement rapide. */
  private lastSnapshot: MultiDashboardSnapshot | null = null;
  /** userId → sockets ouverts de cet user (suivi pour closeUserSessions). */
  private clientsByUser = new Map<string, Set<WebSocket>>();

  /**
   * `verifyClient` rejette les upgrades non autorisés AVANT le handshake
   * (authentification : cookie de session httpOnly). Renvoie l'**userId** de la
   * session (pour le suivi par user) ou `null` pour rejeter.
   */
  attach(server: Server, opts?: { verifyClient?: (req: IncomingMessage) => string | null }): void {
    const verify = opts?.verifyClient;
    this.wss = new WebSocketServer({
      server,
      path: '/ws',
      // ws passe { origin, secure, req } — on extrait la requête brute pour le callback.
      verifyClient: verify
        ? (info: { origin: string; secure: boolean; req: IncomingMessage }) => {
            const userId = verify(info.req);
            // Le handler `connection` reçoit la MÊME requête : on y stampe l'userId.
            if (userId) (info.req as TrackedRequest).prox4uUserId = userId;
            return Boolean(userId);
          }
        : undefined,
    });
    this.wss.on('connection', (ws, request) => {
      ws.on('error', () => ws.close());
      const userId = (request as TrackedRequest).prox4uUserId;
      if (userId) this.track(userId, ws);
      // Snapshot immédiat au connect (le commentaire de classe le promettait déjà —
      // avant, le client attendait le tick 5 s suivant → reconnexion perçue lente).
      if (this.lastSnapshot) {
        ws.send(JSON.stringify({ type: 'snapshot', data: this.lastSnapshot }));
      }
    });
  }

  /** Enregistre une socket sous son userId + retrait automatique à la fermeture. */
  private track(userId: string, ws: WebSocket): void {
    let set = this.clientsByUser.get(userId);
    if (!set) {
      set = new Set();
      this.clientsByUser.set(userId, set);
    }
    set.add(ws);
    ws.on('close', () => {
      const s = this.clientsByUser.get(userId);
      if (!s) return;
      s.delete(ws);
      if (s.size === 0) this.clientsByUser.delete(userId);
    });
  }

  /**
   * Ferme toutes les connexions WS d'un user (désactivation / reset mot de passe
   * par un admin). Renvoie le nombre de sockets fermées. Code de fermeture 4001
   * (plage applicative 4000–4999) : le SPA doit se reconnecter/re-authentifier.
   */
  closeUserSessions(userId: string): number {
    const set = this.clientsByUser.get(userId);
    if (!set || set.size === 0) return 0;
    const n = set.size;
    this.clientsByUser.delete(userId);
    for (const ws of set) {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close(4001, 'session revoked');
      }
    }
    return n;
  }

  broadcast(snapshot: MultiDashboardSnapshot): void {
    this.lastSnapshot = snapshot;
    if (!this.wss) return;
    const payload = JSON.stringify({ type: 'snapshot', data: snapshot });
    for (const client of this.wss.clients) {
      if (client.readyState === WebSocket.OPEN) client.send(payload);
    }
  }

  /** Message ponctuel à tous les clients (ex. 'modules-changed' → reboot SPA). */
  push(type: string, data?: unknown): void {
    if (!this.wss) return;
    const payload = JSON.stringify(data === undefined ? { type } : { type, data });
    for (const client of this.wss.clients) {
      if (client.readyState === WebSocket.OPEN) client.send(payload);
    }
  }

  /**
   * Consommateur du bus (règle K5 — S1.2) : les événements ponctuels publiés
   * sur le bus sont relayés aux clients WS. Pilote : `modules-changed`
   * (toggle admin d'un module → les clients peuvent rebooter la SPA).
   * En Kubernetes, le même bus sera backed par Redis — le hub s'abonnera au
   * canal Redis et le worker publiera : code inchangé ici.
   */
  onBus(bus: EventBus): void {
    bus.subscribe(BUS_CHANNEL_MODULES_CHANGED, (payload) => this.push(BUS_CHANNEL_MODULES_CHANGED, payload));
    // Tâches système (S2.2, K3/K5) : progression/transition → frame WS
    // « task-update » (consommateur front prévu : page « Tâches système » —
    // la SPA ignore encore le type, no-op sûr).
    bus.subscribe(BUS_CHANNEL_TASK_UPDATE, (payload) => this.push(BUS_CHANNEL_TASK_UPDATE, payload));
    // Alarmes (ALM-D, plan 32 vague 2, K5) : overlay vivant publié par
    // l'engine à la fin de chaque tick → frame WS « alarms » fusionnée par id
    // sur le GET /api/alarms côté page v2 (repli : polling 30 s).
    bus.subscribe(BUS_CHANNEL_ALARMS, (payload) => this.push(BUS_CHANNEL_ALARMS, payload));
  }

  get clientCount(): number {
    return this.wss?.clients.size ?? 0;
  }

  close(): void {
    for (const client of this.wss?.clients ?? []) client.close();
    this.wss?.close();
    this.wss = null;
    this.clientsByUser.clear();
  }
}