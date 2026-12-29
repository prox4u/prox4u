import type { FastifyInstance } from 'fastify';
import { fanOutQuery, shardClientsWithIds, type InfluxShardConfig } from '../../core/influx-shards.js';
import type { InfluxClient } from '../../core/influx.js';
import type { AppContext } from '../../core/poller.js';

/**
 * Administration des shards InfluxDB par endpoint (GitHub #18, Phase 0).
 *
 * Toutes les routes sont sous /api/admin/* → guard rôle admin (voir skill general §auth).
 * La config est persistée dans data/influx-shards.json (InfluxShardStore) et le
 * routeur est rechargé à chaud (InfluxShardRouter.reload) — sans redémarrage.
 *
 *  - GET    /api/admin/influx-shards            → shards + endpoints valides
 *  - POST   /api/admin/influx-shards            → upsert un shard (par endpointId)
 *  - DELETE /api/admin/influx-shards            → tout retirer (retour instance unique)
 *  - DELETE /api/admin/influx-shards/:endpointId → retirer un shard
 *  - POST   /api/admin/influx-shards/:endpointId/test → ping de l'instance
 *
 * Sharding dormant : liste vide → tout reste sur l'instance globale (zéro changement).
 */

const NAME_RE = /^[a-zA-Z0-9_-]+$/;
function validName(s: unknown): s is string {
  return typeof s === 'string' && s.length > 0 && s.length <= 64 && NAME_RE.test(s);
}

function validUrl(s: unknown): s is string {
  if (typeof s !== 'string' || s.length === 0 || s.length > 2048) return false;
  try {
    const u = new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/** EndpointId connu (clusters.json / mock) — évite les coquilles qui orphelinerait un shard. */
function knownEndpointIds(ctx: AppContext): Set<string> {
  return new Set(ctx.endpoints.map((e) => e.id));
}

/**
 * B5 (lot 29/12 — fan-out Instances) — disque hôte par nœud (capacité).
 *
 * Source : table Telegraf `disk` (rootfs `path = '/'`), DERNIER point par nœud
 * (fenêtre 15 min — Telegraf tick ≤ 60 s). FAN-OUT global + shards : le routage
 * Telegraf vers un shard est une étape de déploiement (Phase 1) — les données
 * peuvent vivre dans l'une ou l'autre ; la fusion par tag `node` est idempotente.
 * Échec total / table absente (pas de Telegraf) → map VIDE → « — » partout
 * (dégradation honnête, jamais un chiffre faux).
 */
async function loadHostDiskByNode(
  ctx: AppContext,
): Promise<Map<string, { node: string; usedBytes: number; totalBytes: number; freeBytes: number }>> {
  const out = new Map<string, { node: string; usedBytes: number; totalBytes: number; freeBytes: number }>();
  try {
    const rows = await fanOutQuery<{ node: string; total: number; used: number; free: number }>(
      ctx,
      'raw',
      `SELECT node, total, used, free FROM disk WHERE path = '/' AND time >= now() - INTERVAL '15 minutes' QUALIFY row_number() OVER (PARTITION BY node ORDER BY time DESC) = 1`,
    );
    for (const r of rows) {
      const node = String(r.node ?? '');
      if (!node) continue;
      out.set(node.toLowerCase(), {
        node,
        usedBytes: Number(r.used) || 0,
        totalBytes: Number(r.total) || 0,
        freeBytes: Number(r.free) || 0,
      });
    }
  } catch {
    // table `disk` absente (pas de Telegraf) / instances injoignables → « — ».
  }
  return out;
}

/**
 * Mapping instance → nœud Telegraf : `hostLabel` explicite (config shard) sinon
 * l'hôte de l'URL — match EXACT ou PREMIER LABEL (insensible à la casse :
 * `pve1.lab` → `pve1`). UN seul match sinon null (« — » : ambigu = pas de
 * chiffre). `hostLabel` posé mais inconnu → null (pas de repli URL implicite —
 * l'explicite prime, l'honnête prime).
 */
function hostDiskFor(
  url: string,
  hostLabel: string | undefined,
  diskByNode: Map<string, { node: string; usedBytes: number; totalBytes: number; freeBytes: number }>,
): { node: string; usedBytes: number; totalBytes: number; freeBytes: number } | null {
  let hostname = '';
  try {
    hostname = new URL(url).hostname;
  } catch {
    return null;
  }
  const explicit = typeof hostLabel === 'string' ? hostLabel.trim() : '';
  const wanted = (explicit.length > 0 ? explicit : hostname).toLowerCase();
  if (!wanted) return null;
  const first = wanted.split('.')[0];
  const matches = [...diskByNode.values()].filter(
    (d) => d.node.toLowerCase() === wanted || d.node.toLowerCase() === first,
  );
  return matches.length === 1 ? matches[0] : null;
}

/** Valide un shard (body) → { shard } ou { error, code, message }. */
function validateShard(ctx: AppContext, body: unknown): { shard?: InfluxShardConfig; error?: string; code?: string; message?: string } {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { error: 'invalid', code: 'bad-shard', message: 'le corps doit être un objet shard' };
  }
  const o = body as Record<string, unknown>;
  const { endpointId, url, token, caCert, hostLabel } = o;
  if (typeof endpointId !== 'string' || endpointId.length === 0 || endpointId.length > 64) {
    return { error: 'invalid', code: 'bad-endpoint', message: '`endpointId` requis (slug de l’endpoint)' };
  }
  if (!knownEndpointIds(ctx).has(endpointId)) {
    return { error: 'unknown', code: 'unknown-endpoint', message: `endpoint inconnu : ${endpointId}` };
  }
  if (!validUrl(url)) {
    return { error: 'invalid', code: 'bad-url', message: '`url` doit être une URL http(s) valide' };
  }
  const shard: InfluxShardConfig = { endpointId, url: url.replace(/\/$/, '') };
  if (token !== undefined) {
    if (typeof token !== 'string') return { error: 'invalid', code: 'bad-token', message: '`token` doit être une chaîne' };
    shard.token = token;
  }
  for (const key of ['rawDb', 'aggDb', 'rrdDb'] as const) {
    const v = o[key];
    if (v !== undefined) {
      if (!validName(v)) return { error: 'invalid', code: `bad-${key}`, message: `\`${key}\` invalide (alphanumérique + _/-)` };
      shard[key] = v;
    }
  }
  if (caCert !== undefined) {
    if (typeof caCert !== 'string') return { error: 'invalid', code: 'bad-caCert', message: '`caCert` doit être une chaîne (chemin)' };
    if (caCert.length > 0) shard.caCert = caCert;
  }
  // B5 — hostLabel optionnel : nom EXPLICITE du nœud PVE portant l'instance
  // (mapping capacité disque). Vide = absent (déduit de l'URL côté statut).
  if (hostLabel !== undefined) {
    if (typeof hostLabel !== 'string') {
      return { error: 'invalid', code: 'bad-hostLabel', message: '`hostLabel` doit être une chaîne' };
    }
    const hl = hostLabel.trim();
    if (hl.length > 0) {
      if (hl.length > 64) return { error: 'invalid', code: 'bad-hostLabel', message: '`hostLabel` trop long (≤ 64)' };
      shard.hostLabel = hl;
    }
  }
  return { shard };
}

/** Réponse de liste : shards courants + endpoints valides (pour le formulaire). */
function listResponse(ctx: AppContext) {
  return {
    shards: ctx.influxShardStore?.getShards() ?? [],
    endpoints: ctx.endpoints.map((e) => ({ id: e.id, name: e.name })),
  };
}

export function registerInfluxShardAdminRoutes(app: FastifyInstance, ctx: AppContext): void {
  // Après chaque mutation : persistance (store) + rechargement à chaud (router).
  const apply = (shards: InfluxShardConfig[]): void => {
    ctx.influxShards?.reload(shards);
  };

  /**
   * 70 W2 (G4 D2 plan 70) — état PAR instance pour l'onglet « Instances » de
   * influxdb_v3 : ping + bases par instance (globale + shards). Boucle bornée
   * (instances = shards configurés — peu nombreuses), admin strict. ADD-ONLY :
   * les routes existantes sont inchangées.
   *
   * B5 (lot 29/12 — fan-out Instances) — add-only : `stats` (compteurs
   * d'écriture getStats, in-memory par client) + `hostDisk` (capacité disque
   * rootfs du nœud Telegraf portant l'instance — mapping URL/hostLabel, « — »
   * si ambigu). Une instance injoignable garde ses stats (mémoire locale).
   */
  app.get('/api/admin/influx-shards/status', async () => {
    const diskByNode = await loadHostDiskByNode(ctx);
    const hostLabels = new Map(
      (ctx.influxShardStore?.getShards() ?? [])
        .filter((s) => typeof s.hostLabel === 'string' && s.hostLabel.trim().length > 0)
        .map((s) => [s.endpointId, s.hostLabel as string]),
    );
    const instances: Array<{
      endpointId: string | null;
      ok: boolean;
      error?: string;
      databases: Array<{ name: string; retention: string | null }>;
      stats: ReturnType<InfluxClient['getStats']>;
      hostDisk: { node: string; usedBytes: number; totalBytes: number; freeBytes: number } | null;
    }> = [];
    for (const { client, endpointId } of shardClientsWithIds(ctx)) {
      let ok = true;
      let error: string | undefined;
      let databases: Array<{ name: string; retention: string | null }> = [];
      try {
        await client.ping();
        databases = await client.listDatabases();
      } catch (err) {
        ok = false;
        error = (err as Error).message;
      }
      instances.push({
        endpointId,
        ok,
        ...(error !== undefined ? { error } : {}),
        databases,
        stats: client.getStats(),
        hostDisk: hostDiskFor(client.url, endpointId !== null ? hostLabels.get(endpointId) : undefined, diskByNode),
      });
    }
    return { instances };
  });

  app.get('/api/admin/influx-shards', async (_req, reply) => {
    reply.send(listResponse(ctx));
  });

  app.post('/api/admin/influx-shards', async (req, reply) => {
    const store = ctx.influxShardStore;
    if (!store) return reply.code(503).send({ error: 'unavailable', code: 'no-store', message: 'store shards non monté' });
    const v = validateShard(ctx, req.body);
    if (!v.shard) return reply.code(v.code === 'unknown-endpoint' ? 404 : 400).send({ error: v.error, code: v.code, message: v.message });
    const shards = store.upsertShard(v.shard);
    apply(shards);
    reply.send(listResponse(ctx));
  });

  app.delete('/api/admin/influx-shards', async (_req, reply) => {
    const store = ctx.influxShardStore;
    if (!store) return reply.code(503).send({ error: 'unavailable', code: 'no-store', message: 'store shards non monté' });
    const shards = store.setShards([]);
    apply(shards);
    reply.send(listResponse(ctx));
  });

  app.delete('/api/admin/influx-shards/:endpointId', async (req, reply) => {
    const store = ctx.influxShardStore;
    if (!store) return reply.code(503).send({ error: 'unavailable', code: 'no-store', message: 'store shards non monté' });
    const { endpointId } = req.params as { endpointId: string };
    const shards = store.deleteShard(endpointId);
    apply(shards);
    reply.send(listResponse(ctx));
  });

  app.post('/api/admin/influx-shards/:endpointId/test', async (req, reply) => {
    const { endpointId } = req.params as { endpointId: string };
    // Le shard doit être SAVED (store + router) : `forEndpoint` retombe sinon sur le
    // global, ce qui donnerait un ping trompeur. On vérifie d'abord le store.
    const saved = (ctx.influxShardStore?.getShards() ?? []).find((s) => s.endpointId === endpointId);
    if (!saved) {
      return reply.code(404).send({ error: 'not-found', code: 'no-shard', message: `aucun shard configuré pour ${endpointId}` });
    }
    const client = ctx.influxShards?.forEndpoint(endpointId);
    if (!client) {
      return reply.code(503).send({ error: 'unavailable', code: 'no-router', message: 'routeur shards non monté' });
    }
    const ping = await client.ping();
    reply.send({ endpointId, url: client.url, ping });
  });
}
