import type { FastifyInstance } from 'fastify';
import type { AlarmRule, NotifyChannel, NotifyEvent } from '@prox4u/shared';
import type { AppContext } from '../../core/poller.js';
import { deliver } from './send.js';
import { deliverSmtp } from './send-smtp.js';
import { registerNotifyRoutes } from './routes.js';
import type { NotifyChannelStore } from './store.js';

/**
 * Module « Notifications » (piste A1, GitHub #46 + A2 Email SMTP #57) — canaux
 * pour le fan-out des alarmes :
 *  - `Notifier` : fan-out par règle (`fanoutForRule`) + bouton Tester
 *    (`testChannel`) — branché sur l'AlarmEngine (centreonnsca) ;
 *  - routes : GET /api/notify/channels (sanitisée) + CRUD /api/admin/notify/*
 *    (admin seul via le guard, audit HMAC) + POST …/:id/test.
 *
 * Le store (data/notify-channels.json) et le Notifier sont créés dans
 * index.ts serveur (câblage ctx) — ce fichier n'enregistre que les routes.
 */

/** Livraison selon le type de canal (webhook HTTP vs SMTP — A2 #57). */
async function deliverChannel(c: NotifyChannel, ev: NotifyEvent, maxRetries = 3) {
  return c.type === 'smtp' ? deliverSmtp(c, ev, maxRetries) : deliver(c, ev, maxRetries);
}

/**
 * Fan-out des transitions d'alarme vers les canaux d'une règle.
 * N'envoie JAMAIS d'exception (fire-and-forget depuis l'engine) : chaque échec
 * est consigné dans les stats du canal + loggué (URL masquée).
 */
export class Notifier {
  constructor(
    private store: NotifyChannelStore,
    private logger: Pick<Console, 'info' | 'warn' | 'error'>,
  ) {}

  /** Envoie `ev` vers tous les canaux actifs référencés par la règle. */
  async fanoutForRule(
    rule: Pick<AlarmRule, 'id' | 'name' | 'target' | 'metric' | 'severity' | 'notifyChannels'>,
    ev: NotifyEvent,
  ): Promise<void> {
    try {
      const ids = rule.notifyChannels ?? [];
      if (ids.length === 0) return;
      const channels = this.store.byIds(ids).filter((c) => c.enabled);
      if (channels.length === 0) return;
      await Promise.allSettled(
        channels.map(async (c) => {
          const res = await deliverChannel(c, ev);
          this.store.recordResult(c.id, res.ok, res.ok ? null : res.message);
          if (!res.ok) this.logger.warn(`notify : canal « ${c.name} » en échec : ${res.message}`);
        }),
      );
    } catch (err) {
      this.logger.warn(`notify : fan-out en échec : ${(err as Error).message}`);
    }
  }

  /** Bouton « Tester » (onglet admin) — UNE tentative, résultat pour l'UI. */
  async testChannel(id: string): Promise<{ ok: boolean; message: string }> {
    const c = this.store.get(id);
    if (!c) return { ok: false, message: 'canal inconnu' };
    const ev: NotifyEvent = {
      kind: 'test',
      ruleId: '-',
      ruleName: 'Test Prox4u',
      targetLabel: '-',
      metric: '-',
      severity: 'warn',
      value: null,
      threshold: null,
      message: 'Notification de test depuis Prox4u — si vous lisez ce message, le canal fonctionne.',
      timestamp: Date.now(),
    };
    const res = await deliverChannel(c, ev, 1);
    this.store.recordResult(c.id, res.ok, res.ok ? null : res.message);
    return { ok: res.ok, message: res.message };
  }
}

export function registerNotifyModule(app: FastifyInstance, ctx: AppContext): void {
  registerNotifyRoutes(app, ctx);
}