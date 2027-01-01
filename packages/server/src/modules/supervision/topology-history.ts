import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { diffTopology, type NetworkTopology, type TopologyChange } from '@prox4u/shared';
import type { AppContext } from '../../core/poller.js';
import type { EndpointRuntime } from '../../core/poller.js';
import { computeTopology } from './routes.js';

/**
 * 61 TOP-F5 (plan 61) — diff de topologie dans le temps (choix E validé :
 * inclus maintenant). Persistance QUOTIDIENNE bornée **30 j** d'une topologie
 * par endpoint (`data/topology-history/<endpoint>.json`, tableau de points,
 * 1/jour civil, purge des plus anciens) — worker K2 tick 60 s (jamais
 * bloquant, garde-fou rôle edge). La comparaison est la fonction PURE
 * `diffTopology` (shared) ; zéro nouvel appel PVE hors collecte quotidienne.
 */

export const TOPOLOGY_HISTORY_KEEP_DAYS = 30;
export const TOPOLOGY_HISTORY_TICK_MS = 60_000;

/** Un point quotidien : topologie complète du jour (JSON direct — borné 30 j). */
export interface TopologyHistoryPoint {
  at: number;
  endpointId: string;
  topology: NetworkTopology;
}

function dayKey(atMs: number): string {
  const d = new Date(atMs);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export class TopologyHistoryStore {
  constructor(private dir: string) {}

  private fileFor(endpointId: string): string {
    return path.join(this.dir, `${endpointId.replace(/[^A-Za-z0-9._-]/g, '_')}.json`);
  }

  read(endpointId: string): TopologyHistoryPoint[] {
    const file = this.fileFor(endpointId);
    if (!existsSync(file)) return [];
    try {
      const data = JSON.parse(readFileSync(file, 'utf8')) as unknown;
      if (!Array.isArray(data)) return [];
      return (data as TopologyHistoryPoint[]).filter((p) => typeof p?.at === 'number' && p?.topology != null).sort((a, b) => b.at - a.at);
    } catch {
      return [];
    }
  }

  /** Dernier point d'un AUTRE jour civil (référence du diff quotidien). */
  previous(endpointId: string, nowMs: number): TopologyHistoryPoint | null {
    const today = dayKey(nowMs);
    return this.read(endpointId).find((p) => dayKey(p.at) !== today) ?? null;
  }

  appendAndPrune(point: TopologyHistoryPoint): void {
    const seen = new Set<string>();
    const kept: TopologyHistoryPoint[] = [];
    for (const p of [...this.read(point.endpointId), point].sort((a, b) => b.at - a.at)) {
      const k = dayKey(p.at);
      if (seen.has(k)) continue;
      if (kept.length >= TOPOLOGY_HISTORY_KEEP_DAYS) break;
      seen.add(k);
      kept.push(p);
    }
    mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.fileFor(point.endpointId)}.tmp`;
    writeFileSync(tmp, JSON.stringify(kept), 'utf8');
    renameSync(tmp, this.fileFor(point.endpointId));
  }
}

export class TopologyHistoryWorker {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private ctx: AppContext,
    private store: TopologyHistoryStore,
    private endpoints: EndpointRuntime[],
  ) {}

  start(): void {
    if (this.timer) return;
    if ((this.ctx.role ?? 'all') === 'edge') return; // K2 — edge n'écrit jamais
    this.timer = setInterval(() => void this.runTick(), TOPOLOGY_HISTORY_TICK_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Un tick — PUBLIC pour les tests. Ne lève jamais. */
  async runTick(): Promise<void> {
    const now = Date.now();
    for (const ep of this.endpoints) {
      try {
        const points = this.store.read(ep.id);
        if (points.some((p) => dayKey(p.at) === dayKey(now))) continue; // déjà écrit aujourd'hui
        const topology = await computeTopology(ep, this.ctx.pveLimiter);
        this.store.appendAndPrune({ at: now, endpointId: ep.id, topology });
        this.ctx.logger.info(`historique topologie : point écrit pour « ${ep.id} »`);
      } catch (err) {
        this.ctx.logger.warn(`historique topologie « ${ep.id} » : tick en échec — ${(err as Error).message}`);
      }
    }
  }
}

/** Diff quotidien : dernier point vs veille (comparaison PURE `diffTopology`). */
export function topologyDailyDiff(store: TopologyHistoryStore, endpointId: string, nowMs: number): { before: number; after: number; changes: TopologyChange[] } | null {
  const after = store.read(endpointId)[0] ?? null;
  if (after == null) return null;
  const before = store.previous(endpointId, nowMs);
  if (before == null) return null;
  return { before: before.at, after: after.at, changes: diffTopology(before.topology, after.topology) };
}