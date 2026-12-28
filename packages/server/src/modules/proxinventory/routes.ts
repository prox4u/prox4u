import type { FastifyInstance } from 'fastify';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  type AgentFsUsage,
  type InvInterface,
  type InvVm,
  type PveVmResource,
  type ProxmoxInventoryEndpoint,
  type VmAgentNetIf,
  type VmOsInfo,
  archLabel,
  osFamilyFromId,
  osPrettyFromOstype,
  ostypeFamily,
} from '@prox4u/shared';
import type { AppContext, EndpointRuntime, Poller } from '../../core/poller.js';
import { AGENT_CONCURRENCY, mapLimit } from '../../core/prox4u-client.js';
// 58c INV-F6 (plan 58) — exports programmés (worker K2 + tâche K3 + routes).
import { INVENTORY_EXPORT_ACTOR, listExportArtifacts } from '../../core/inventory-export-worker.js';
import { INV_EXPORT_KEEP, type InvExportFormat } from '../../core/inventory-export-schedule.js';
// 58d INV-F5 (plan 58) — historique d'inventaire (meta + snapshot par jour).
import { dayKey } from '../../core/inventory-history.js';
import { invHistoryKpis } from '@prox4u/shared';
import { TaskBusyError } from '../../core/task-store.js';
import { registerProxInventoryTasks } from './tasks.js';

const CACHE_TTL_MS = 5 * 60 * 1000;
const MB = 1024 * 1024;

interface CacheEntry<T> {
  at: number;
  value: T;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/**
 * % CPU d'une VM — même sémantique que le poller (vmCpuPct) :
 * LXC : `cpu` est une fraction 0..1 → ×100 ; QEMU : `cpu` est en cœurs (0..cpuAlloc)
 * → rapport à l'allocation ×100.
 */
function cpuPct(v: { type: string; cpu?: number | null; cpuAlloc?: number }): number | null {
  if (v.cpu == null) return null;
  if (v.type === 'lxc') return round1(v.cpu * 100);
  return v.cpuAlloc ? round1((v.cpu / v.cpuAlloc) * 100) : null;
}

/** Sépare les « ip/prefix » en v4 / v6 (la partie avant / contient « : » pour v6). */
function splitIps(ips: string[]): { ipv4: string[]; ipv6: string[] } {
  const ipv4: string[] = [];
  const ipv6: string[] = [];
  for (const ip of ips) {
    const addr = ip.split('/')[0];
    if (addr.includes(':')) ipv6.push(ip);
    else ipv4.push(ip);
  }
  return { ipv4, ipv6 };
}

/**
 * Famille OS d'une ligne : l'agent QGA (primaire, OS réel) sinon le code `ostype`
 * de la config (repli VMs arrêtées / sans agent) sinon la famille `os` (dernier recours).
 */
function vmOsFamily(v: PveVmResource, osinfo: VmOsInfo | null): string | null {
  if (osinfo?.id) return osFamilyFromId(osinfo.id);
  if (v.ostype) return ostypeFamily(v.ostype);
  return v.os ?? null;
}

/** Construit une ligne d'inventaire depuis la ressource PVE + données d'agent. */
function buildInvVm(
  ep: EndpointRuntime,
  v: PveVmResource,
  fs: AgentFsUsage[] | null,
  nets: VmAgentNetIf[],
  osinfo: VmOsInfo | null,
  hostName: string | null,
): InvVm {
  const ramAllocMb = v.maxmem ? round1(v.maxmem / MB) : null;
  const ramUsedMb = v.mem ? round1(v.mem / MB) : null;
  const ramUsedPct = v.maxmem && v.mem ? round1((v.mem / v.maxmem) * 100) : null;

  const disks: InvVm['disks'] = [];
  if (fs) {
    for (const f of fs) {
      disks.push({
        mountpoint: f.mountpoint,
        dev: f.dev,
        totalMb: round1(f.totalBytes / MB),
        usedMb: round1(f.usedBytes / MB),
        freeMb: round1((f.totalBytes - f.usedBytes) / MB),
        usedPct: f.totalBytes > 0 ? round1((f.usedBytes / f.totalBytes) * 100) : null,
      });
    }
  } else if (v.type === 'lxc' && v.maxdisk) {
    // LXC : un seul fs rootfs (allocation + usage depuis /cluster/resources).
    disks.push({
      mountpoint: '/',
      dev: null,
      totalMb: round1(v.maxdisk / MB),
      usedMb: round1((v.disk ?? 0) / MB),
      freeMb: round1((v.maxdisk - (v.disk ?? 0)) / MB),
      usedPct: v.maxdisk > 0 ? round1(((v.disk ?? 0) / v.maxdisk) * 100) : null,
    });
  }

  const interfaces: InvInterface[] = (nets ?? []).map((n) => {
    const { ipv4, ipv6 } = splitIps(n.ips);
    return { name: n.name, mac: n.mac, ips: n.ips, ipv4, ipv6 };
  });
  const ips = interfaces.flatMap((i) => i.ips);

  return {
    host: ep.id,
    vmid: v.vmid,
    name: v.name,
    // Hostname RÉEL (agent QGA get-host-name, INV-A E12) — repli sur la config PVE (LXC).
    hostname: hostName ?? v.hostname ?? null,
    node: v.node,
    type: v.type,
    status: v.status,
    template: !!v.template,
    osType: vmOsFamily(v, osinfo),
    // QEMU tournant : OS réel (agent) ; LXC / QEMU arrêté : distro depuis ostype.
    osPretty: osinfo?.prettyName ?? osinfo?.name ?? osPrettyFromOstype(v.ostype),
    osKernel: osinfo?.kernelRelease ?? null,
    // Architecture : agent QGA pour QEMU, config pour LXC (normalisée amd64→x86_64).
    osArch: archLabel(osinfo?.arch ?? v.arch),
    cpuCores: v.cpuAlloc ?? null,
    cpuPct: cpuPct(v),
    ramAllocMb,
    ramUsedMb,
    ramUsedPct,
    uptimeS: v.uptime ?? null,
    tags: v.tags ?? [],
    notes: v.notes ?? null,
    disks,
    interfaces,
    ips,
    // QGA vivant si get-fsinfo a répondu (y compris [] : agent actif, aucun fs sur disque VM).
    // null = n/a (LXC, VM arrêtée, template) — l'agent invité n'existe pas pour eux.
    agentActive: v.type === 'qemu' && v.status === 'running' ? fs !== null : null,
  };
}

/**
 * Inventaire d'un endpoint : ressources + données agent via le bundle mis en cache dans le
 * client (fsinfo/osinfo/host-name 5 min, interfaces 60 s — source unique partagée avec le poller).
 * Concurrence bornée à AGENT_CONCURRENCY : à 1000 VMs, une vague d'appels agent n'épuise pas
 * le pool undici, et un guest lent (timeout 8 s) retient au plus AGENT_CONCURRENCY appels, pas
 * N. En régime établi (le poller a chauffé les caches en background), ce sont des lectures de
 * cache → quasi instantané. Best-effort : une VM arrêtée ou sans agent renvoie null / [].
 */
/** Exporté (58c INV-F6) : la tâche K3 `inventory.export` réutilise la collecte. */
export async function computeInventory(ep: EndpointRuntime): Promise<ProxmoxInventoryEndpoint> {
  const vms = await ep.source.getResources();
  const out: InvVm[] = [];
  await mapLimit(vms, AGENT_CONCURRENCY, async (v) => {
    const { fs, nets, osinfo, hostName } = await ep.source.getAgentBundle(v.node, v.vmid, v.type, v.status);
    out.push(buildInvVm(ep, v, fs, nets, osinfo, hostName));
  });
  out.sort((a, b) => a.vmid - b.vmid);
  return { endpointId: ep.id, endpointName: ep.name, vms: out };
}

/**
 * Inventaire Proxmox consolidé (plugin proxmox-inventory) — une VM par ligne,
 * multi-endpoints, avec disques par filesystem (agent), interfaces + IPs, tags,
 * notes. Cache serveur 5 min par endpoint ; dégradé sur cache périmé en cas
 * d'indisponibilité (même pattern que supervision).
 */
/**
 * Délai minimal entre deux refresh FORCÉS (`?refresh=1`) d'un même endpoint (INV-B F2) :
 * anti-abus — un clic frénétique ne doit pas déclencher une vague d'appels agent sur PVE.
 */
const REFRESH_MIN_INTERVAL_MS = 30 * 1000;

export function registerProxInventory(app: FastifyInstance, ctx: AppContext, _poller: Poller): void {
  const cache = new Map<string, CacheEntry<ProxmoxInventoryEndpoint>>();
  /**
   * Single-flight UNIFIÉ : un seul calcul en vol par endpoint, partagé entre le recompute
   * BACKGROUND (stale-while-revalidate) et le refresh FORCÉ (`?refresh=1`, qui l'attend).
   */
  const inflight = new Map<string, Promise<ProxmoxInventoryEndpoint>>();
  /** Horodatage du dernier refresh forcé par endpoint (throttle REFRESH_MIN_INTERVAL_MS). */
  const lastForced = new Map<string, number>();

  // 58c INV-F6 (plan 58) — exports programmés : config add-only + artefacts +
  // lancement manuel (admin strict), tâche K3 enregistrée si le runner existe.
  const sched = ctx.invExportSchedule;
  const expDir = ctx.invExportDir;
  if (sched && expDir) {
    registerProxInventoryTasks(ctx, sched, expDir);
    app.get('/api/inventory-exports/schedule', async (req, reply) => {
      if (!req.authUser) return reply.code(401).send({ error: 'unauthenticated' });
      reply.send(sched.get());
    });
    app.put('/api/inventory-exports/schedule', async (req, reply) => {
      const u = req.authUser;
      if (!u || u.role !== 'admin') return reply.code(403).send({ error: 'admin-only' });
      const body = (req.body ?? {}) as Record<string, unknown>;
      reply.send(
        sched.set({
          enabled: body.enabled === undefined ? undefined : body.enabled === true,
          intervalHours: body.intervalHours === undefined ? undefined : Number(body.intervalHours),
          format: body.format === undefined ? undefined : (String(body.format) as InvExportFormat),
        }),
      );
    });
    app.post('/api/inventory-exports/run', async (req, reply) => {
      const u = req.authUser;
      if (!u || u.role !== 'admin') return reply.code(403).send({ error: 'admin-only' });
      const runner = ctx.tasksRunner;
      if (!runner?.isStarted()) return reply.code(503).send({ error: 'task runner non démarré' });
      try {
        const task = runner.submit('inventory.export', { auto: false }, INVENTORY_EXPORT_ACTOR);
        reply.code(202).send({ ok: true, taskId: task.id });
      } catch (err) {
        reply.code(err instanceof TaskBusyError ? 409 : 500).send({ error: (err as Error).message });
      }
    });
    app.get('/api/inventory-exports', async (req, reply) => {
      if (!req.authUser) return reply.code(401).send({ error: 'unauthenticated' });
      reply.send({ artifacts: listExportArtifacts(expDir), keep: INV_EXPORT_KEEP });
    });
    app.get('/api/inventory-exports/file', async (req, reply) => {
      if (!req.authUser) return reply.code(401).send({ error: 'unauthenticated' });
      const q = req.query as { name?: string };
      const name = q.name ?? '';
      if (!/^inventory-[\w.-]+\.(csv|json|xls)$/.test(name)) return reply.code(400).send({ error: 'nom invalide' });
      const file = path.join(expDir, name);
      if (!existsSync(file)) return reply.code(404).send({ error: 'inconnu' });
      const ext = name.endsWith('.csv') ? 'text/csv' : name.endsWith('.json') ? 'application/json' : 'application/vnd.ms-excel';
      reply.header('Content-Type', `${ext};charset=utf-8`);
      reply.header('Content-Disposition', `attachment; filename="${name}"`);
      reply.send(readFileSync(file));
    });
  }

  // 58d INV-F5 (plan 58) — historique : méta par jour civil + snapshot complet
  // à la demande (le diff est calculé côté client via `inventoryDiff` shared).
  const hist = ctx.invHistory;
  if (hist) {
    app.get('/api/inventory-history', async (req, reply) => {
      if (!req.authUser) return reply.code(401).send({ error: 'unauthenticated' });
      const snapshots = hist.read().map((s) => ({ at: s.at, day: dayKey(s.at), ...invHistoryKpis(s) }));
      reply.send({ snapshots });
    });
    app.get('/api/inventory-history/snapshot', async (req, reply) => {
      if (!req.authUser) return reply.code(401).send({ error: 'unauthenticated' });
      const q = req.query as { day?: string };
      const day = typeof q.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(q.day) ? q.day : '';
      if (!day) return reply.code(400).send({ error: 'day (YYYY-MM-DD) requis' });
      const snap = hist.read().find((s) => dayKey(s.at) === day) ?? null;
      reply.send({ snapshot: snap });
    });
  }

  /** Lance (ou rejoint) le calcul d'un endpoint ; met le cache à jour au succès. */
  const startCompute = (ep: EndpointRuntime): Promise<ProxmoxInventoryEndpoint> => {
    const existing = inflight.get(ep.id);
    if (existing) return existing;
    const p = computeInventory(ep)
      .then((value) => {
        cache.set(ep.id, { at: Date.now(), value });
        return value;
      })
      .finally(() => inflight.delete(ep.id));
    inflight.set(ep.id, p);
    return p;
  };

  /**
   * Entrée de réponse : valeur + fraîcheur (INV-B F3/F4 — champs optionnels, D6).
   * `computedAt` = horodatage RÉEL du calcul (jamais l'heure de la réponse).
   */
  const entry = (ep: EndpointRuntime, value: ProxmoxInventoryEndpoint, extra: Partial<ProxmoxInventoryEndpoint> = {}): ProxmoxInventoryEndpoint => {
    const at = cache.get(ep.id)?.at ?? Date.now();
    return { ...value, computedAt: at, stale: extra.error ? true : (extra.stale ?? false), ...extra };
  };

  app.get('/api/proxmox-inventory', async (req) => {
    const q = req.query as { refresh?: string };
    const force = q.refresh === '1' || q.refresh === 'true';

    // Cold start PARALLÈLE (INV-B F4) : Promise.all — chaque compute reste borné à
    // AGENT_CONCURRENCY ; un endpoint en échec produit une entrée `error` (il n'a pas
    // disparu de la réponse). L'ordre suit ctx.endpoints (les promesses ne throw pas).
    const endpoints = await Promise.all(
      ctx.endpoints.map(async (ep): Promise<ProxmoxInventoryEndpoint> => {
        const cached = cache.get(ep.id);
        const expired = cached ? Date.now() - cached.at >= CACHE_TTL_MS : true;

        if (!force) {
          if (cached) {
            // STALE-WHILE-REVALIDATE : on sert immédiatement la dernière valeur connue (même
            // périmée) — la requête ne bloque jamais derrière un calcul agent. Le recompute
            // part en background dès que le cache est périmé (single-flight).
            if (expired) {
              void startCompute(ep).catch((err) =>
                ctx.logger.warn(`proxmox-inventory: recompute ${ep.id} en échec : ${(err as Error).message}`),
              );
            }
            return entry(ep, cached.value, { stale: expired });
          }
          // VRAI COLD START (aucune valeur en cache) : on attend le calcul (borné à
          // AGENT_CONCURRENCY) avant de répondre — premier chargement uniquement.
          try {
            const value = await startCompute(ep);
            return entry(ep, value);
          } catch (err) {
            ctx.logger.warn(`proxmox-inventory: endpoint ${ep.id} indisponible : ${(err as Error).message}`);
            return { endpointId: ep.id, endpointName: ep.name, vms: [], error: (err as Error).message };
          }
        }

        // REFRESH FORCÉ (`?refresh=1`) — bouton Rafraîchir de la page (INV-B F2).
        if (cached && Date.now() - (lastForced.get(ep.id) ?? 0) < REFRESH_MIN_INTERVAL_MS) {
          // Throttle anti-abus : on sert le cache tel quel (pas de recompute).
          return entry(ep, cached.value, { stale: expired });
        }
        try {
          lastForced.set(ep.id, Date.now());
          const value = await startCompute(ep);
          return entry(ep, value);
        } catch (err) {
          const msg = (err as Error).message;
          ctx.logger.warn(`proxmox-inventory: refresh forcé ${ep.id} en échec : ${msg}`);
          // Dégradé : le cache périmé est servi avec l'erreur (SWR préservé), sinon entrée vide.
          if (cached) return entry(ep, cached.value, { error: msg, stale: true });
          return { endpointId: ep.id, endpointName: ep.name, vms: [], error: msg };
        }
      }),
    );
    return { generatedAt: Date.now(), endpoints };
  });
}
