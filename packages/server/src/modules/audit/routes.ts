import type { FastifyInstance } from 'fastify';
import { auditAckKey, type AuditAck, type AuditAllResponse, type AuditConfig, type AuditScore, type AuditWeightsResponse } from '@prox4u/shared';
import type { CollectedData } from '../../core/collected-data.js';
import type { AuditAckStore } from './acks.js';
import { parseAuditWeightsPayload, type AuditWeightsStore } from './weights.js';

/**
 * Routes « Audit / best-practices ».
 *
 * GET /api/audit — audit de configuration (best-practices) par endpoint.
 * L'audit est calculé par le POLLER à chaque tick (checks purs shared/audit.ts,
 * ponts via getNetwork mis en cache 5 min) et vit dans le snapshot WS
 * (`snapshot.audit`). Cette route ne fait que servir le snapshot — aucune
 * logique de calcul dupliquée, aucune nouvelle API PVE à la volée.
 *  - GET /api/audit            → { endpoints: [...] } (tous les endpoints)
 *  - GET /api/audit?endpoint=  → AuditScore (un endpoint)
 *
 * /api/admin/audit-acks — « acknowledged » (écarts connus/acceptés, admin) :
 * un ack retire le constat du score (recalculé par le poller au tick suivant)
 * et le rend dans `snapshot.audit.acknowledged`. Persistance data/audit-acks.json.
 *  - GET    /api/admin/audit-acks → { acks: [...] } (toutes les clés, orphelines incluses)
 *  - POST   /api/admin/audit-acks { key } → ack (404 si la clé ne correspond à
 *            aucun constat ACTIF courant — évite les orphelins créés à la main)
 *  - DELETE /api/admin/audit-acks { key } → un-ack (404 si la clé n'est pas ackée)
 *
 * /api/admin/audit-weights — poids par check (onglet Administration « Poids
 * d'audit », admin) : un poids ÉCRASE la pénalité de sévérité pour tous les
 * constats du check (runAudit, recalculé par le poller au tick suivant).
 * Persistance data/audit-weights.json.
 *  - GET    /api/admin/audit-weights      → AuditWeightsResponse (poids perso + pénalités effectives)
 *  - PUT    /api/admin/audit-weights      → remplace le jeu de poids (400 si clé inconnue / valeur hors [0,100])
 *  - DELETE /api/admin/audit-weights      → tout réinitialiser (retour aux pénalités de sévérité)
 *  - DELETE /api/admin/audit-weights/:check → réinitialiser un check (404 si non défini)
 */
export interface AuditRoutesDeps {
  acks?: AuditAckStore;
  weights?: AuditWeightsStore;
  /** Config d'audit EFFECTIVE à l'instant de l'appel (audit.json hot-reload) — pénalités de sévérité. */
  auditConfig: () => AuditConfig;
}

export function registerAuditRoutes(app: FastifyInstance, collected: CollectedData, deps: AuditRoutesDeps): void {
  const { acks, weights, auditConfig } = deps;

  /** Réponse GET/PUT/DELETE des poids : poids personnalisés + pénalités effectives. */
  const weightsResponse = (): AuditWeightsResponse => ({
    weights: weights?.getWeights() ?? {},
    penalties: auditConfig().penalties,
  });
  app.get('/api/audit', async (req, reply) => {
    const multi = collected.getMulti();
    const q = req.query as { endpoint?: string };

    // Un endpoint précis.
    if (q.endpoint) {
      const ep = multi?.endpoints.find((e) => e.id === q.endpoint);
      const value = ep?.snapshot?.audit ?? null;
      if (!value) return reply.code(404).send({ error: 'endpoint not found' });
      return value;
    }

    // Tous les endpoints.
    const endpoints: AuditAllResponse['endpoints'] = [];
    for (const ep of multi?.endpoints ?? []) {
      const value: AuditScore | null = ep.snapshot?.audit ?? null;
      if (!value) continue;
      endpoints.push({ endpointId: ep.id, endpointName: ep.name, ...value });
    }
    return { endpoints };
  });

  // ---------- Acknowledged (écarts connus/acceptés — rôle admin via le guard) ----------

  app.get('/api/admin/audit-acks', async (_req, reply) => {
    if (!acks) return reply.code(503).send({ error: 'ack store indisponible' });
    return { acks: acks.list() };
  });

  app.post('/api/admin/audit-acks', async (req, reply) => {
    if (!acks) return reply.code(503).send({ error: 'ack store indisponible' });
    const body = req.body as { key?: unknown };
    const key = typeof body?.key === 'string' ? body.key.trim() : '';
    if (!key) return reply.code(400).send({ error: 'key requise (string non vide)' });

    // La clé doit correspondre à un constat ACTIF courant (tous endpoints) —
    // on ne peut acker que ce qui est visible dans la liste.
    const found = (collected.getMulti()?.endpoints ?? []).some((ep) =>
      (ep.snapshot?.audit?.findings ?? []).some((f) => auditAckKey(f) === key),
    );
    if (!found) return reply.code(404).send({ error: 'finding not found', code: 'no-active-finding' });

    const entry: AuditAck = acks.ack(key, req.authUser?.username ?? 'unknown');
    return entry;
  });

  app.delete('/api/admin/audit-acks', async (req, reply) => {
    if (!acks) return reply.code(503).send({ error: 'ack store indisponible' });
    const body = req.body as { key?: unknown };
    const key = typeof body?.key === 'string' ? body.key.trim() : '';
    if (!key) return reply.code(400).send({ error: 'key requise (string non vide)' });
    if (!acks.unack(key)) return reply.code(404).send({ error: 'ack not found', code: 'not-acked' });
    return { ok: true };
  });

  // ---------- Poids par check (onglet Administration « Poids d'audit » — rôle admin via le guard) ----------

  app.get('/api/admin/audit-weights', async (_req, reply) => {
    if (!weights) return reply.code(503).send({ error: 'weight store indisponible' });
    return weightsResponse();
  });

  app.put('/api/admin/audit-weights', async (req, reply) => {
    if (!weights) return reply.code(503).send({ error: 'weight store indisponible' });
    const parsed = parseAuditWeightsPayload(req.body);
    if (!parsed.ok) {
      return reply.code(400).send({ error: 'invalid', code: parsed.code, message: parsed.message });
    }
    weights.setWeights(parsed.weights);
    return weightsResponse();
  });

  app.delete('/api/admin/audit-weights', async (_req, reply) => {
    if (!weights) return reply.code(503).send({ error: 'weight store indisponible' });
    weights.clearAll();
    return weightsResponse();
  });

  app.delete('/api/admin/audit-weights/:check', async (req, reply) => {
    if (!weights) return reply.code(503).send({ error: 'weight store indisponible' });
    const { check } = req.params as { check: string };
    if (!weights.deleteWeight(check)) return reply.code(404).send({ error: 'weight not found', code: 'not-set' });
    return weightsResponse();
  });
}
