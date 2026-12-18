import { createReadStream } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../../core/poller.js';
import type { SystemTask, TaskStatus } from '../../core/task-store.js';

/**
 * Module Jobs (S2, K3/K4 — plan `01b`) : LECTURE des tâches système et de
 * leurs artefacts.
 *
 *  - `GET /api/jobs?status=&kind=&limit=` : tâches système (Prox4u), triées
 *    de la plus récente. `/api/tasks` reste le taskcenter PVE — d'où le nom.
 *  - `GET /api/jobs/:id` : détail d'une tâche (progression, résultat, erreur).
 *  - `GET /api/jobs/:id/artifact` : télécharge l'artefact produit par la
 *    tâche (le plus récent) — Content-Disposition attachment.
 *  - `GET /api/artifacts?kind=&limit=` : inventaire des artefacts.
 *
 * 100 % lecture seule en S2 : AUCUNE route de soumission (la soumission de
 * tâches viendra avec les consommateurs — INF-A en Phase 3). Le guard
 * global (session) s'applique — pas de guard explicite, comme taskcenter.
 */
const VALID_STATUSES = new Set<TaskStatus>(['queued', 'running', 'succeeded', 'failed', 'cancelled']);

export function registerJobs(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/jobs', async (req, reply) => {
    if (!ctx.tasks) return reply.code(503).send({ error: 'unavailable', code: 'task-store-missing' });
    const q = req.query as Record<string, string | undefined>;
    const status = q.status && VALID_STATUSES.has(q.status as TaskStatus) ? (q.status as TaskStatus) : undefined;
    const kind = q.kind && q.kind !== '' ? q.kind : undefined;
    const limit = q.limit !== undefined ? Number.parseInt(q.limit, 10) : undefined;
    const jobs = ctx.tasks.list({
      status,
      kind,
      limit: Number.isFinite(limit) ? limit : undefined,
    });
    reply.send({ jobs });
  });

  app.get('/api/jobs/:id', async (req, reply) => {
    if (!ctx.tasks) return reply.code(503).send({ error: 'unavailable', code: 'task-store-missing' });
    const { id } = req.params as { id: string };
    const job = ctx.tasks.get(id);
    if (!job) return reply.code(404).send({ error: 'not-found', code: 'job-inconnu' });
    reply.send({ job });
  });

  app.get('/api/jobs/:id/artifact', async (req, reply) => {
    if (!ctx.tasks || !ctx.artifacts) return reply.code(503).send({ error: 'unavailable', code: 'artifact-store-missing' });
    const { id } = req.params as { id: string };
    const job = ctx.tasks.get(id);
    if (!job) return reply.code(404).send({ error: 'not-found', code: 'job-inconnu' });
    // Artefact le plus récent de la tâche (tri desc du store).
    const [ref] = ctx.artifacts.list({ taskId: id, limit: 1 });
    if (!ref) return reply.code(404).send({ error: 'not-found', code: 'artefact-absent' });
    // En flux (plan 20, lot 20.2 — INF-A/I1b) : filePath (stat sans lire les
    // données) + createReadStream au lieu de get() qui charge tout en mémoire.
    // null (fichier purgé) → 404 comme avant ; en-têtes inchangés.
    const file = ctx.artifacts.filePath(ref.id);
    if (!file) return reply.code(404).send({ error: 'not-found', code: 'artefact-absent' });
    reply.header('Content-Type', ref.contentType);
    reply.header('Content-Disposition', `attachment; filename="${ref.filename.replace(/"/g, '')}"`);
    return reply.send(createReadStream(file));
  });

  app.get('/api/artifacts', async (req, reply) => {
    if (!ctx.artifacts) return reply.code(503).send({ error: 'unavailable', code: 'artifact-store-missing' });
    const q = req.query as Record<string, string | undefined>;
    const kind = q.kind && q.kind !== '' ? q.kind : undefined;
    const limit = q.limit !== undefined ? Number.parseInt(q.limit, 10) : undefined;
    const artifacts = ctx.artifacts.list({ kind, limit: Number.isFinite(limit) ? limit : undefined });
    reply.send({ artifacts });
  });
}

/** Type réexporté pour les tests. */
export type { SystemTask };