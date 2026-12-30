import type { FastifyInstance } from 'fastify';
import { request as httpsRequest } from 'node:https';
import { URL } from 'node:url';
import type { AppContext, Poller } from '../../core/poller.js';
import { type EndpointConfig } from '../../core/config.js';
import { Prox4uClient } from '../../core/prox4u-client.js';
import {
  assertCaFileSafe,
  epRemove,
  epUpsert,
  mergeProbedTopology,
  pbsRemove,
  pbsUpsert,
  splitComment,
  stripSecrets,
} from './mutations.js';
import { endpointInput, pbsInput, probeInput, probePbsInput, probeTopologyInput } from './schema.js';
import { hotReloadEndpoints } from './hot-reload.js';
import { readClusters, writeClusters } from './write.js';

/**
 * Plan 73 — module admin « Serveurs surveillés » : CRUD clusters.json
 * (endpoints PVE + serveurs PBS + topologie), tokens EN ÉCRITURE-SEULE
 * (GET ne renvoie jamais tokenValue/apiToken — stripSecrets), sondes
 * lecture seule (probe / probe-topology / probe-pbs) et rechargement à chaud
 * (reload — Poller.reloadEndpoints + ctx, atomicité construire-puis-swap).
 *
 * Routes (toutes ADMIN + audit HMAC, pattern configdrift) :
 * - GET    /api/admin/endpoints                    — liste sans secrets ;
 * - POST   /api/admin/endpoints                    — upsert endpoint { ...tokenValue? } ;
 * - DELETE /api/admin/endpoints/:id[?pbs=1]        — suppression (garde : ≥ 1 endpoint) ;
 * - POST   /api/admin/endpoints/probe              — sonde { url,user,tokenId,tokenValue } ;
 * - POST   /api/admin/endpoints/probe-topology     — { endpointId } → nœuds + comment + site/bât/salle ;
 * - POST   /api/admin/endpoints/probe-pbs          — { url,apiId,apiToken } → datastores ;
 * - POST   /api/admin/endpoints/reload             — application à chaud (sans restart).
 */

const ADMIN_MSG = 'admin-only';

function admin(req: { authUser?: { id: string; username: string; role: string } }) {
  return req.authUser && req.authUser.role === 'admin' ? req.authUser : null;
}

export function registerEndpointsAdmin(app: FastifyInstance, ctx: AppContext, poller: Poller): void {
  /** GET — liste SANS SECRETS (write-only garanti par stripSecrets). */
  app.get('/api/admin/endpoints', async (req, reply) => {
    if (!admin(req)) return reply.code(403).send({ error: ADMIN_MSG });
    try {
      const doc = readClusters();
      const stripped = stripSecrets(doc);
      // topologysync (service de fond) : nœuds déclarés ABSENTS du cluster réel
      // (signalés, jamais supprimés auto) — absent si le module ne tourne pas.
      const endpoints = stripped.endpoints.map((ep) => ({
        ...ep,
        ...(ctx.topologySync ? { obsoleteNodes: ctx.topologySync.getObsoleteNodes(ep.id) } : {}),
      }));
      reply.send({ ...stripped, endpoints, fetchedAt: Date.now() });
    } catch (err) {
      reply.code(500).send({ error: (err as Error).message });
    }
  });

  /** POST — upsert endpoint (tokenValue vide = conserver ; requis si création). */
  app.post('/api/admin/endpoints', async (req, reply) => {
    const user = admin(req);
    if (!user) return reply.code(403).send({ error: ADMIN_MSG });
    const parsed = endpointInput.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues.map((i) => i.message).join(' · ') });
    const input = parsed.data;
    try {
      if (input.caFile) assertCaFileSafe(input.caFile);
      const doc = readClusters();
      const { doc: next, created } = epUpsert(doc, input);
      writeClusters(next);
      ctx.auth.audit.append(user, 'endpoints.upsert', input.id, { created });
      reply.send({ ok: true, created, requiresReload: true });
    } catch (err) {
      reply.code(422).send({ error: (err as Error).message });
    }
  });

  /** DELETE — endpoint (:id) ou PBS (?pbs=1). Garde : au moins 1 endpoint. */
  app.delete('/api/admin/endpoints/:id', async (req, reply) => {
    const user = admin(req);
    if (!user) return reply.code(403).send({ error: ADMIN_MSG });
    const id = (req.params as { id: string }).id;
    const isPbs = String((req.query as { pbs?: string }).pbs ?? '') === '1';
    try {
      const doc = readClusters();
      const next = isPbs ? pbsRemove(doc, id) : epRemove(doc, id);
      writeClusters(next);
      ctx.auth.audit.append(user, isPbs ? 'pbs.delete' : 'endpoints.delete', id, {});
      reply.send({ ok: true, requiresReload: true });
    } catch (err) {
      reply.code(422).send({ error: (err as Error).message });
    }
  });

  /** POST /pbs upsert (même sémantique write-only que les endpoints). */
  app.post('/api/admin/pbs', async (req, reply) => {
    const user = admin(req);
    if (!user) return reply.code(403).send({ error: ADMIN_MSG });
    const parsed = pbsInput.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues.map((i) => i.message).join(' · ') });
    try {
      if (parsed.data.caFile) assertCaFileSafe(parsed.data.caFile);
      const doc = readClusters();
      const { doc: next, created } = pbsUpsert(doc, parsed.data);
      writeClusters(next);
      ctx.auth.audit.append(user, 'pbs.upsert', parsed.data.id, { created });
      reply.send({ ok: true, created, requiresReload: true });
    } catch (err) {
      reply.code(422).send({ error: (err as Error).message });
    }
  });

  /** POST probe — sonde lecture seule d'un endpoint NON ENREGISTRÉ (Tester avant save). */
  app.post('/api/admin/endpoints/probe', async (req, reply) => {
    if (!admin(req)) return reply.code(403).send({ error: ADMIN_MSG });
    const parsed = probeInput.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues.map((i) => i.message).join(' · ') });
    const { url, user, tokenId, tokenValue } = parsed.data;
    try {
      const ep: EndpointConfig = {
        id: '__probe',
        name: '__probe',
        url: url.replace(/\/$/, ''),
        tokenHeader: `${user}!${tokenId}=${tokenValue}`,
      };
      const client = new Prox4uClient(ep, ctx.config.tlsRejectUnauthorized);
      // /version + /nodes (PAS /cluster/version ni /cluster/nodes : build PVE
      // 9.2.2 du labo → 501 sur ces deux chemins, vérifié le 29/12).
      // getPveJson résout le PAYLOAD DÉJÀ DÉBALLÉ (doGet renvoie json.data).
      const [version, nodes] = (await Promise.all([
        client.getPveJson('/version') as Promise<{ version?: string; release?: string } | null>,
        client.getPveJson('/nodes') as Promise<Array<{ node?: string }> | null>,
      ])) as [{ version?: string; release?: string } | null, Array<{ node?: string }> | null];
      // getPveJson : null en échec réseau (failover épuisé), PveError si le serveur répond KO.
      if (version == null || nodes == null) {
        reply.send({ ok: false, error: 'API injoignable (timeout/réseau — toutes les URLs de failover ont échoué)' });
        return;
      }
      reply.send({ ok: true, version: version.version ?? version.release ?? '?', nodeCount: nodes.length });
    } catch (err) {
      reply.send({ ok: false, error: (err as Error).message });
    }
  });

  /** POST probe-topology — nœuds RÉELS d'un endpoint enregistré (+ comment → site/bât/salle). */
  app.post('/api/admin/endpoints/probe-topology', async (req, reply) => {
    if (!admin(req)) return reply.code(403).send({ error: ADMIN_MSG });
    const parsed = probeTopologyInput.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues.map((i) => i.message).join(' · ') });
    const rt = ctx.endpoints.find((e) => e.id === parsed.data.endpointId);
    if (!rt) return reply.code(404).send({ error: `endpoint « ${parsed.data.endpointId} » inconnu` });
    try {
      // IPs des nœuds (failover cold-start : url https://ip:8006) + comments (≤ 4 à la fois).
      // /nodes (PAS /cluster/nodes : 501 sur le build PVE 9.2.2 du labo).
      // getPveJson → payload DÉJÀ DÉBALLÉ (doGet renvoie json.data).
      const [nodesRes, resources] = (await Promise.all([
        rt.source.getPveJson('/nodes') as Promise<Array<{ node?: string }> | null>,
        rt.source.getPveJson('/cluster/resources') as Promise<Array<{ type?: string; node?: string; ip?: string }> | null>,
      ])) as [Array<{ node?: string }> | null, Array<{ type?: string; node?: string; ip?: string }> | null];
      if (nodesRes == null) {
        reply.code(422).send({ error: 'API injoignable (timeout/réseau)' });
        return;
      }
      const names = nodesRes.map((n) => n.node ?? '').filter((n) => n !== '');
      const ipByNode = new Map((resources ?? []).filter((r) => r.type === 'node').map((r) => [r.node ?? '', r.ip ?? '']));
      const out: Array<{ name: string; url?: string; comment: string; site: string; batiment: string; salle: string }> = [];
      const queue = [...names];
      const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
        while (queue.length > 0) {
          const name = queue.shift();
          if (name == null) break;
          let comment = '';
          try {
            const n = (await rt.source.getPveJson(`/nodes/${encodeURIComponent(name)}`)) as { comment?: string } | null;
            comment = n?.comment ?? '';
          } catch {
            /* comment illisible → mots-clés A_CHANGER via splitComment */
          }
          const ip = ipByNode.get(name) ?? '';
          const split = splitComment(comment);
          out.push({ name, ...(ip ? { url: `https://${ip}:8006` } : {}), comment, ...split });
        }
      });
      await Promise.all(workers);
      out.sort((a, b) => a.name.localeCompare(b.name));
      // Fusion CÔTÉ SERVEUR (mergeProbedTopology — même règle que 11-proxmox-topology.sh
      // et que la sync automatique topologysync) : valeurs existantes ≠ A_CHANGER
      // conservées, nœuds nouveaux ajoutés. Base de fusion = topologie COURANTE
      // du formulaire (`current` — édition manuelle non sauvée préservée), sinon
      // celle du fichier/config. `added` = réellement nouveaux.
      const existingTopo =
        parsed.data.current ?? ctx.config.endpoints.find((e) => e.id === parsed.data.endpointId)?.topology?.nodes ?? [];
      const merged = mergeProbedTopology(existingTopo, out);
      reply.send({ ok: true, endpointId: parsed.data.endpointId, nodes: merged.nodes, added: merged.added, probed: out.length });
    } catch (err) {
      reply.code(422).send({ error: (err as Error).message });
    }
  });

  /** POST probe-pbs — datastores listés (2 séparateurs d'auth, même logique que doctor/12). */
  app.post('/api/admin/endpoints/probe-pbs', async (req, reply) => {
    if (!admin(req)) return reply.code(403).send({ error: ADMIN_MSG });
    const parsed = probePbsInput.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues.map((i) => i.message).join(' · ') });
    const { url, apiId, apiToken } = parsed.data;
    const probe = (sep: string) =>
      new Promise<{ code: number; body: string }>((resolve) => {
        const u = new URL(`${url.replace(/\/$/, '')}/api2/json/admin/datastore`);
        const rq = httpsRequest(
          {
            hostname: u.hostname,
            port: u.port || 443,
            path: u.pathname,
            method: 'GET',
            rejectUnauthorized: ctx.config.tlsRejectUnauthorized,
            headers: { Authorization: `PBSAPIToken ${apiId}${sep}${apiToken}` },
            timeout: 10_000,
          },
          (res) => {
            let body = '';
            res.on('data', (c) => (body += c));
            res.on('end', () => resolve({ code: res.statusCode ?? 0, body }));
          },
        );
        rq.on('timeout', () => rq.destroy(new Error('timeout')));
        rq.on('error', (err) => resolve({ code: 0, body: (err as Error).message }));
        rq.end();
      });
    try {
      let r = await probe('=');
      if (r.code === 401 || r.code === 403) r = await probe(':');
      if (r.code === 200) {
        const parsed2 = JSON.parse(r.body) as { data?: unknown[] };
        reply.send({ ok: true, datastores: (parsed2.data ?? []).length });
      } else {
        reply.send({ ok: false, error: r.code === 0 ? r.body : `HTTP ${r.code}` });
      }
    } catch (err) {
      reply.send({ ok: false, error: (err as Error).message });
    }
  });

  /**
   * POST reload — application À CHAUD des modifications clusters.json.
   * Atomicité : nouveaux runtimes construits D'ABORD (caFile KO → 422, RIEN
   * n'est muté), puis swap (poller states + ctx.endpoints + ctx.config).
   * Mode mock refusé (runtimes MockSource non reconstruibles ici).
   */
  app.post('/api/admin/endpoints/reload', async (req, reply) => {
    const user = admin(req);
    if (!user) return reply.code(403).send({ error: ADMIN_MSG });
    if (ctx.config.mock) return reply.code(422).send({ error: 'mode mock — reload indisponible' });
    try {
      const r = hotReloadEndpoints(ctx, poller);
      ctx.auth.audit.append(user, 'endpoints.reload', '-', {
        added: r.added,
        removed: r.removed,
        kept: r.kept,
      });
      reply.send({ ok: true, ...r });
    } catch (err) {
      reply.code(422).send({ error: (err as Error).message });
    }
  });
}