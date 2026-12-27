import type { FastifyInstance } from 'fastify';
import { DRIFT_CATEGORIES, driftCountByCategory, driftSeverity } from '@prox4u/shared';
import type { AppContext, Poller } from '../../core/poller.js';

/** DRF-C/C1 — bornes de la route d'acceptation (défense en profondeur ; la
 *  logique pure est dans shared `driftApplyToBaseline`). */
const DRIFT_ACCEPT_MAX_PATHS = 500;
const DRIFT_ACCEPT_MAX_COMMENT = 500;

/**
 * Module Dérive de configuration (piste D1, GitHub #50) :
 * - GET  /api/config-drift[?endpoint=]      (session) — état + diffs bornés
 *   d'un endpoint, ou résumé par endpoint (KPIs page /drift) ; `diffTotal`
 *   (D6-lite, plan 29) = total PRÉ-troncature du journal ; `exclusions`
 *   (DRF-C/C2) = motifs actifs de drift.json (info UI) ; DRF-D1 (plan 52) —
 *   le résumé est ENRICHI add-only par endpoint : `severityCounts`
 *   (crit/medium/low, sur le journal borné), `diffTotal`, `partial`,
 *   `baselineAgeSec`, `lastEventAt` (vue « Tous les clusters » + widget
 *   overview `drift-summary`) ;
 * - POST /api/admin/config-drift/baseline   (ADMIN uniquement, audit HMAC) —
 *   collecte fraîche + pose en baseline (diffs purgés) ;
 * - POST /api/admin/config-drift/snapshot   (ADMIN uniquement, audit HMAC —
 *   D8-lite, plan 29) — instantané À LA DEMANDE sans toucher la baseline ;
 * - POST /api/admin/config-drift/accept     (ADMIN uniquement, audit HMAC —
 *   DRF-C/C1, plan 33) — acceptation À L'UNITÉ de écarts dans la référence
 *   (`{ endpoint, paths[], comment? }`), journalisée (auteur + commentaire).
 *
 * Lecture seule côté PVE (décision 2026-12-10) : les seules écritures sont le
 * store local `data/config-drift/<endpointId>.json` + le journal d'acceptations.
 */
export function registerConfigDrift(app: FastifyInstance, ctx: AppContext, poller: Poller): void {
  app.get('/api/config-drift', async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const endpointId = typeof q.endpoint === 'string' && q.endpoint !== '' ? q.endpoint : undefined;
    const fetchedAt = Date.now();
    // DRF-C/C2 — motifs d'exclusion actifs (drift.json, hot-reload) : l'UI peut
    // les afficher (« N exclusions actives ») ; le filtrage des diffs est déjà
    // appliqué côté poller (getEndpointDrift).
    const exclusions = ctx.driftConfig?.getExclusions() ?? [];
    if (endpointId) {
      const st = poller.getEndpointDrift(endpointId);
      reply.send({
        endpointId,
        hasBaseline: st.baseline != null && st.baselineAt != null,
        baselineAt: st.baselineAt,
        lastSnapshotAt: st.lastSnapshotAt,
        diffs: st.diffs,
        /** D6-lite (plan 29) — total des écarts AVANT troncature du journal. */
        diffTotal: st.diffTotal ?? st.diffs.length,
        counts: driftCountByCategory(st.diffs),
        /** D1 (plan 29) — éléments non lus du dernier snapshot (null = complet). */
        partial: st.lastSnapshot?.partial ?? null,
        categories: DRIFT_CATEGORIES,
        exclusions,
        fetchedAt,
      });
      return;
    }
    reply.send({
      endpoints: ctx.endpoints.map((ep) => {
        const st = poller.getEndpointDrift(ep.id);
        // DRF-D1 (plan 52) — enrichissements ADD-ONLY du résumé (vue tous
        // clusters de la page /drift + widget overview `drift-summary`) :
        // compteurs par gravité (sur le journal borné — `diffTotal` reste le
        // total réel), partiel, âge de la référence, dernier événement.
        const severityCounts = { crit: 0, medium: 0, low: 0 };
        let lastEventAt: number | null = null;
        for (const d of st.diffs) {
          severityCounts[driftSeverity(d.path, d.category)]++;
          const t = Math.max(d.firstSeenAt ?? 0, d.lastSeenAt ?? 0);
          if (t > 0 && (lastEventAt == null || t > lastEventAt)) lastEventAt = t;
        }
        return {
          endpointId: ep.id,
          hasBaseline: st.baseline != null && st.baselineAt != null,
          baselineAt: st.baselineAt,
          lastSnapshotAt: st.lastSnapshotAt,
          diffCount: st.diffTotal ?? st.diffs.length,
          severityCounts,
          diffTotal: st.diffTotal ?? st.diffs.length,
          partial: st.lastSnapshot?.partial ?? null,
          baselineAgeSec: st.baselineAt != null ? Math.max(0, Math.floor((fetchedAt - st.baselineAt) / 1000)) : null,
          lastEventAt,
        };
      }),
      categories: DRIFT_CATEGORIES,
      exclusions,
      fetchedAt,
    });
  });

  app.post('/api/admin/config-drift/baseline', async (req, reply) => {
    const user = req.authUser;
    if (!user || user.role !== 'admin') return reply.code(403).send({ error: 'admin-only' });
    const body = (req.body ?? {}) as { endpoint?: unknown };
    const endpointId = typeof body.endpoint === 'string' ? body.endpoint.trim() : '';
    if (endpointId === '') return reply.code(400).send({ error: 'endpoint requis' });
    const res = await poller.resetDriftBaseline(endpointId);
    if (!res.ok) return reply.code(422).send(res);
    ctx.auth.audit.append({ id: user.id, username: user.username }, 'config-drift.baseline', endpointId);
    reply.send(res);
  });

  // D8-lite (plan 29) — instantané À LA DEMANDE (le bouton « Vérifier
  // maintenant » UI arrivera avec DRF-B/R9) : snapshot frais SANS toucher la
  // baseline ; sans baseline → auto-posée (message explicite du poller).
  app.post('/api/admin/config-drift/snapshot', async (req, reply) => {
    const user = req.authUser;
    if (!user || user.role !== 'admin') return reply.code(403).send({ error: 'admin-only' });
    const body = (req.body ?? {}) as { endpoint?: unknown };
    const endpointId = typeof body.endpoint === 'string' ? body.endpoint.trim() : '';
    if (endpointId === '') return reply.code(400).send({ error: 'endpoint requis' });
    const res = await poller.takeDriftSnapshot(endpointId);
    if (!res.ok) return reply.code(422).send(res);
    ctx.auth.audit.append({ id: user.id, username: user.username }, 'config-drift.snapshot', endpointId);
    reply.send(res);
  });

  // DRF-C/C1 (plan 33 vague 3 — spec 11 §C) — acceptation À L'UNITÉ : « c'est
  // normal, applique à la référence ». Body `{ endpoint, paths[], comment? }` ;
  // réponse `{ ok, message, applied[], skipped[] }` + audit HMAC + journal
  // « accepté » (auteur + commentaire, rétention bornée).
  app.post('/api/admin/config-drift/accept', async (req, reply) => {
    const user = req.authUser;
    if (!user || user.role !== 'admin') return reply.code(403).send({ error: 'admin-only' });
    const body = (req.body ?? {}) as { endpoint?: unknown; paths?: unknown; comment?: unknown };
    const endpointId = typeof body.endpoint === 'string' ? body.endpoint.trim() : '';
    if (endpointId === '') return reply.code(400).send({ error: 'endpoint requis' });
    // Chemins : chaînes non vides, dédoublonnées, bornées (ordre conservé).
    const paths = Array.isArray(body.paths)
      ? [...new Set(body.paths.filter((p): p is string => typeof p === 'string').map((p) => p.trim()).filter((p) => p !== ''))].slice(0, DRIFT_ACCEPT_MAX_PATHS)
      : [];
    if (paths.length === 0) return reply.code(400).send({ error: 'paths requis (au moins un chemin)' });
    const comment = typeof body.comment === 'string' && body.comment.trim() !== '' ? body.comment.trim().slice(0, DRIFT_ACCEPT_MAX_COMMENT) : null;
    const res = await poller.acceptDriftPaths(endpointId, paths, { id: user.id, username: user.username }, comment);
    if (!res.ok) return reply.code(422).send(res);
    ctx.auth.audit.append(
      { id: user.id, username: user.username },
      'config-drift.accept',
      endpointId,
      { paths: paths.length, applied: res.applied?.length ?? 0, skipped: res.skipped?.length ?? 0, ...(comment ? { comment } : {}) },
    );
    reply.send(res);
  });
}