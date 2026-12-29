import type { FastifyInstance } from 'fastify';
import {
  TIMELINE_CORRELATION_MAX,
  TIMELINE_CORRELATION_WINDOW_MS,
  TIMELINE_DEFAULT_LIMIT,
  TIMELINE_DEFAULT_RANGE_MS,
  TIMELINE_MAX_LIMIT,
  TIMELINE_MAX_RANGE_MS,
  timelineAdminEvent,
  timelineFilterEvents,
  timelineNearby,
  timelineSortDesc,
  timelineTaskEvent,
  type TimelineEvent,
  type TimelineKind,
  type TimelineResponse,
} from '@prox4u/shared';
import type { AppContext } from '../../core/poller.js';
import type { CollectedData } from '../../core/collected-data.js';

const VALID_KINDS: TimelineKind[] = ['task', 'alarm', 'node', 'admin', 'drift', 'whatif'];

function parseKinds(raw: unknown): TimelineKind[] | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined;
  const kinds = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s): s is TimelineKind => (VALID_KINDS as string[]).includes(s));
  return kinds.length > 0 ? kinds : undefined;
}

function parseInt0(raw: unknown, fallback: number, max: number): number {
  const n = typeof raw === 'string' ? Number(raw) : NaN;
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(Math.floor(n), max);
}

/**
 * Module Timeline unifiée (piste C1, GitHub #49) — GET /api/timeline :
 * fusion chronologique de 4 sources —
 * - tâches PVE (fetch live via `Poller.getEndpointTasks`, cache 60 s) ;
 * - transitions d'alarmes + flips nœuds + écarts de dérive CRITIQUES
 *   (DRF-E1, plan 52 — D8) (store JSONL borné `ctx.timeline`) ;
 * - audit admin (`ctx.auth.audit.readAll()`) — **admin uniquement**
 *   (décision utilisateur 2026-12-11 ; les événements admin sont globaux,
 *   exclus dès qu'un filtre endpoint est appliqué — cf. timelineFilterEvents).
 *
 * Filtres : endpoint / nœud (partiel) / vmid / kinds / fenêtre (défaut 24 h,
 * max 30 j). Tri desc + pagination (défaut 200, max 1000) + corrélation
 * « peu avant » ±10 min (plafond 120) calculée sur l'ENSEMBLE filtré.
 */
export function registerTimeline(app: FastifyInstance, ctx: AppContext, collected: CollectedData): void {
  app.get('/api/timeline', async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const now = Date.now();
    // Fenêtre : from/to en epoch ms — défaut 24 h, clampé à 30 j max.
    let toMs = parseInt0(q.to, now, Number.MAX_SAFE_INTEGER);
    if (toMs > now) toMs = now;
    let fromMs = parseInt0(q.from, toMs - TIMELINE_DEFAULT_RANGE_MS, Number.MAX_SAFE_INTEGER);
    if (fromMs > toMs) fromMs = toMs;
    if (toMs - fromMs > TIMELINE_MAX_RANGE_MS) fromMs = toMs - TIMELINE_MAX_RANGE_MS;
    const endpointId = typeof q.endpoint === 'string' && q.endpoint !== '' ? q.endpoint : undefined;
    const kinds = parseKinds(q.kinds);
    const limit = parseInt0(q.limit, TIMELINE_DEFAULT_LIMIT, TIMELINE_MAX_LIMIT);
    const offset = parseInt0(q.offset, 0, Number.MAX_SAFE_INTEGER);
    const node = typeof q.node === 'string' && q.node !== '' ? q.node : undefined;
    const vmidRaw = typeof q.vmid === 'string' && /^\d+$/.test(q.vmid) ? Number(q.vmid) : undefined;
    const adminVisible = req.authUser?.role === 'admin';

    // Périmètre de collecte : endpoint filtré ou TOUS (parallèle).
    const endpoints = endpointId ? ctx.endpoints.filter((e) => e.id === endpointId) : ctx.endpoints;
    const events: TimelineEvent[] = [];

    // 1. Tâches PVE — fetch live (cache poller 60 s), en parallèle par endpoint.
    const taskLists = await Promise.all(endpoints.map((ep) => collected.getEndpointTasks(ep.id).catch(() => [])));
    for (let i = 0; i < endpoints.length; i++) {
      for (const task of taskLists[i]!) events.push(timelineTaskEvent(task, endpoints[i]!.id));
    }

    // 2. Événements stockés (transitions d'alarmes + flips nœuds + écarts de
    //    dérive CRITIQUES — DRF-E1 D8 + pertes de protection what-if — 61 F2).
    if (!kinds || kinds.includes('alarm') || kinds.includes('node') || kinds.includes('drift') || kinds.includes('whatif')) {
      for (const e of ctx.timeline?.list(fromMs) ?? []) {
        events.push({
          t: e.t,
          kind: e.kind,
          endpointId: e.endpointId ?? '',
          ...(e.vmid !== undefined ? { vmid: e.vmid } : {}),
          ...(e.node ? { node: e.node } : {}),
          ...(e.kind === 'alarm'
            ? { ruleId: e.ruleId, ruleName: e.ruleName, metric: e.metric, from: e.from, to: e.to, value: e.value ?? null, threshold: e.threshold }
            : e.kind === 'drift'
              ? { driftPath: e.driftPath, driftEvent: e.driftEvent }
              : e.kind === 'whatif'
                ? { whatifEvent: e.whatifEvent }
                : { online: e.online }),
        });
      }
    }

    // 3. Audit admin — ADMIN UNIQUEMENT, fenêtre réduite avant shaping.
    if (adminVisible && (!kinds || kinds.includes('admin'))) {
      for (const entry of ctx.auth.audit.readAll()) {
        const ev = timelineAdminEvent(entry);
        if (ev.t >= fromMs && ev.t <= toMs) events.push(ev);
      }
    }

    // Fusion : filtres → tri desc → corrélation (±10 min sur l'ENSEMBLE filtré)
    // → pagination.
    const filtered = timelineSortDesc(timelineFilterEvents(events, { endpointId, node, vmid: vmidRaw, kinds, fromMs, toMs }));
    const withNearby = timelineNearby(filtered, TIMELINE_CORRELATION_WINDOW_MS, TIMELINE_CORRELATION_MAX);
    const body: TimelineResponse = {
      events: withNearby.slice(offset, offset + limit),
      total: filtered.length,
      limit,
      offset,
      adminVisible,
      fetchedAt: now,
      // Compteurs du jour (D8/S8.2) — champ OPTIONNEL (D6 : la v1 les ignore) ;
      // absent si le store de compteurs n'est pas branché (mocks de tests).
      ...(ctx.timelineCounters ? { daily: ctx.timelineCounters.today() } : {}),
    };
    reply.send(body);
  });
}
