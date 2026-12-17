import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AppContext } from '../../core/poller.js';
import type { MaintenanceInput } from './store.js';

/**
 * Routes « Fenêtres de maintenance » — socle **S7** (`01-chevauchements-
 * transverses.md` §D4, plan `14-socle-s7-s8-s10-detail.md`).
 *
 * Côté USER (guard session global, tous rôles — la page de statut future et
 * les consommateurs ALM-C/DRF-E2 liront cette liste) :
 *  - GET /api/maintenance → toutes les fenêtres (purge 30 j appliquée au store) ;
 *
 * Côté ADMIN (/api/admin/* → guard rôle admin automatique) :
 *  - POST   /api/admin/maintenance      → crée (validation STRICTE shared
 *                                         `parseMaintenanceWindow`, id généré
 *                                         serveur, `author` = user connecté,
 *                                         audit HMAC `maintenance.create`) ;
 *  - PUT    /api/admin/maintenance/:id  → patch (revalidation complète,
 *                                         audit HMAC `maintenance.update`) ;
 *  - DELETE /api/admin/maintenance/:id  → supprime (audit HMAC
 *                                         `maintenance.delete`).
 *
 * **Pas d'UI** (décision plan 14 : « pas encore d'UI riche » — l'UI maintenance
 * viendra avec ALM-C / DRF-E2). Persistance : `data/maintenance-windows.json`
 * (MaintenanceWindowStore — K1, écriture atomique chmod 600).
 */
export function registerMaintenanceModule(app: FastifyInstance, ctx: AppContext): void {
  const store = ctx.maintenance;
  if (!store) return; // mock de test sans store → routes inactives

  // --- Côté user : lecture (session requise — guard global) ------------------
  app.get('/api/maintenance', async () => {
    return { windows: store.list() };
  });

  // --- Côté admin : CRUD ------------------------------------------------------
  app.post('/api/admin/maintenance', async (req, reply) => {
    const w = store.create(toInput(req.body), req.authUser?.username ?? 'inconnu');
    if (w == null) {
      return reply.code(400).send({ error: 'invalid', code: 'bad-maintenance-window' });
    }
    traceAudit(ctx, req, 'maintenance.create', w.id, { scope: w.scope, endpointId: w.endpointId });
    return reply.code(201).send({ window: w });
  });

  app.put('/api/admin/maintenance/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!store.get(id)) return reply.code(404).send({ error: 'unknown maintenance window' });
    const patch = toPatch(req.body);
    const w = store.update(id, patch);
    if (w == null) {
      // patch invalide (revalidation complète a échoué — ex. end <= start)
      return reply.code(400).send({ error: 'invalid', code: 'bad-maintenance-window' });
    }
    traceAudit(ctx, req, 'maintenance.update', id, { patch: Object.keys(patch) });
    return { window: w };
  });

  app.delete('/api/admin/maintenance/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!store.remove(id)) return reply.code(404).send({ error: 'unknown maintenance window' });
    traceAudit(ctx, req, 'maintenance.delete', id);
    return reply.code(204).send();
  });
}

/**
 * Extraction LÂCHE du body vers `MaintenanceInput` — la validation STRICTE est
 * faite une seule fois, par `parseMaintenanceWindow` dans le store (source
 * unique de vérité). Toute incohérence (scope sans champ, vmid ≤ 0…) ressort
 * en `null` côté store → 400 ici. Les clés inconnues du body sont ignorées.
 */
function toInput(body: unknown): MaintenanceInput {
  const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  const input: MaintenanceInput = {
    scope: b.scope as MaintenanceInput['scope'],
    endpointId: b.endpointId as string,
    start: b.start as number,
    end: b.end as number,
    motif: b.motif as string,
  };
  if (typeof b.node === 'string') input.node = b.node;
  if (typeof b.vmid === 'number') input.vmid = b.vmid;
  if (typeof b.tag === 'string') input.tag = b.tag;
  if (typeof b.ruleId === 'string') input.ruleId = b.ruleId;
  if (typeof b.ticket === 'string') input.ticket = b.ticket;
  return input;
}

/** Extraction lâche d'un patch partiel (mêmes garde-fous que `toInput`). */
function toPatch(body: unknown): Partial<MaintenanceInput> {
  const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  const patch: Partial<MaintenanceInput> = {};
  if (b.scope !== undefined) patch.scope = b.scope as MaintenanceInput['scope'];
  if (b.endpointId !== undefined) patch.endpointId = b.endpointId as string;
  if (b.node !== undefined) patch.node = b.node as string;
  if (b.vmid !== undefined) patch.vmid = b.vmid as number;
  if (b.tag !== undefined) patch.tag = b.tag as string;
  if (b.ruleId !== undefined) patch.ruleId = b.ruleId as string;
  if (b.start !== undefined) patch.start = b.start as number;
  if (b.end !== undefined) patch.end = b.end as number;
  if (b.motif !== undefined) patch.motif = b.motif as string;
  if (b.ticket !== undefined) patch.ticket = b.ticket as string;
  return patch;
}

/** Trace une action admin dans le journal d'audit (chaîne HMAC) — pattern announcements. */
function traceAudit(ctx: AppContext, req: FastifyRequest, action: string, target: string, details?: Record<string, unknown>): void {
  const actorId = req.authUser?.id;
  if (!actorId) return;
  const username = ctx.auth.store.userById(actorId)?.username ?? actorId;
  ctx.auth.audit.append({ id: actorId, username }, action, target, details);
}