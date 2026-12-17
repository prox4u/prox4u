import type { FastifyInstance } from 'fastify';
import { failedTaskCount, type PveTaskInfo } from '@prox4u/shared';
import type { AppContext } from '../../core/poller.js';
import type { CollectedData } from '../../core/collected-data.js';

/**
 * Module Task center (piste C2, GitHub #53) :
 * `GET /api/tasks?endpoint=[&window=1h|24h|7d|30d]` (session) — tâches PVE
 * récentes fusionnées multi-endpoints (source : cache poller 60 s d'A3,
 * `GET /cluster/tasks` — PVE 9.1 n'accepte AUCUN paramètre, fetch complet +
 * filtrage ici), jointure nom VM depuis le snapshot, résumé (en cours /
 * échecs 24 h / migrations).
 *
 * 100 % lecture seule (décision 2026-12-10). Plafond 500 tâches les plus
 * récentes (le log PVE peut contenir des milliers d'entrées).
 */

const WINDOWS: Record<string, number> = { '1h': 3_600_000, '24h': 24 * 3_600_000, '7d': 7 * 24 * 3_600_000, '30d': 30 * 24 * 3_600_000 };
const MAX_TASKS = 500;
const FAILED_WINDOW_MS = 24 * 3_600_000;

export interface TaskRow {
  upid: string;
  endpointId: string;
  node: string;
  type: string;
  /** champ PVE `id` : vmid (CHAÎNE) pour les tâches guest, '' sinon. */
  id: string;
  /** vmid numérique joint depuis `id` — null si non numérique (jobs, ''…). */
  vmid: number | null;
  /** nom de la VM joint depuis le snapshot — null si inconnu. */
  vmName: string | null;
  /** 'OK' si succès ; sinon message d'erreur brut PVE 9.1. */
  status: string;
  starttime: number;
  endtime: number | null;
}

export interface TasksResponse {
  endpoints: string[];
  window: string;
  windowMs: number;
  summary: { total: number; running: number; failed24h: number; migrations: number };
  tasks: TaskRow[];
  fetchedAt: number;
}

function parseWindow(raw: unknown): { key: string; ms: number } {
  const key = typeof raw === 'string' && raw in WINDOWS ? raw : '24h';
  return { key, ms: WINDOWS[key]! };
}

/** Tâche « migration » = type contenant `migrate` (qmigrate, qmigrateall, …). */
export function isMigration(type: string): boolean {
  return type.includes('migrate');
}

export function registerTaskCenter(app: FastifyInstance, ctx: AppContext, collected: CollectedData): void {
  app.get('/api/tasks', async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const endpointFilter = typeof q.endpoint === 'string' && q.endpoint !== '' ? q.endpoint : undefined;
    const { key, ms } = parseWindow(q.window);
    const targets = endpointFilter ? ctx.endpoints.filter((e) => e.id === endpointFilter) : ctx.endpoints;
    if (endpointFilter && targets.length === 0) return reply.code(404).send({ error: 'endpoint-inconnu' });

    const multi = collected.getMulti();
    // vmid → nom (jointure snapshot, tous endpoints confondus).
    const vmNames = new Map<number, string>();
    for (const ep of multi?.endpoints ?? []) {
      for (const v of ep.snapshot?.vms ?? []) vmNames.set(v.vmid, v.name);
    }

    const nowMs = Date.now();
    const sinceSec = (nowMs - ms) / 1000;
    const rows: TaskRow[] = [];
    let running = 0;
    const perEndpoint: Array<{ endpointId: string; tasks: PveTaskInfo[] }> = [];
    for (const ep of targets) {
      const tasks = await collected.getEndpointTasks(ep.id);
      perEndpoint.push({ endpointId: ep.id, tasks });
      for (const t of tasks) {
        if (t.starttime < sinceSec) continue; // hors fenêtre (instant = début)
        const vmidNum = /^\d+$/.test(t.id) ? Number(t.id) : null;
        if (t.endtime == null) running += 1;
        rows.push({
          upid: t.upid,
          endpointId: ep.id,
          node: t.node,
          type: t.type,
          id: t.id,
          vmid: vmidNum,
          vmName: vmidNum != null ? vmNames.get(vmidNum) ?? null : null,
          status: t.status,
          starttime: t.starttime,
          endtime: t.endtime ?? null,
        });
      }
    }

    // Échecs 24 h (fenêtre figée, toutes tâches du endpoint — pas la fenêtre affichée).
    let failed24h = 0;
    for (const item of perEndpoint) {
      failed24h += failedTaskCount(item.tasks, nowMs, FAILED_WINDOW_MS);
    }
    const migrations = rows.filter((r) => isMigration(r.type)).length;

    rows.sort((a, b) => b.starttime - a.starttime);
    const body: TasksResponse = {
      endpoints: targets.map((e) => e.id),
      window: key,
      windowMs: ms,
      summary: { total: rows.length, running, failed24h, migrations },
      tasks: rows.slice(0, MAX_TASKS),
      fetchedAt: nowMs,
    };
    reply.send(body);
  });
}