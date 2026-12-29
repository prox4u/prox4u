import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  pruneWhatIfHistory,
  rankWhatIfSpof,
  whatIfElementId,
  whatIfHistoryDue,
  whatIfProtectionLoss,
  type WhatIfHistoryPoint,
} from '@prox4u/shared';
import type { AppContext } from '../../core/poller.js';
import type { CollectedData } from '../../core/collected-data.js';
import type { WhatIfCriticalityStore } from '../../core/whatif-criticality.js';
import { buildWhatIfTopology } from './collect.js';

/**
 * 61 WIF-F2 (plan 61, choix B validé) — suivi du score de résilience :
 * instantané QUOTIDIEN par endpoint (`data/whatif-history/<endpoint>.json`,
 * keep 90 j) écrit par un tick worker K2 (pattern {@link InventoryExportWorker}
 * — jamais bloquant) + événement timeline `whatif` quand une VM critique
 * APPARAÎT exposée vs la veille (HA retirée, réplication en échec…).
 * Zéro nouvel appel PVE : la topologie whatif est le cache 5 min existant.
 */

/** Store JSON (tableau de points, tri at DESC à la lecture). */
export class WhatIfHistoryStore {
  constructor(private dir: string) {}

  private fileFor(endpointId: string): string {
    // id assaini : pas de séparateur de chemin (ids=config, mais défense).
    return path.join(this.dir, `${endpointId.replace(/[^A-Za-z0-9._-]/g, '_')}.json`);
  }

  read(endpointId: string): WhatIfHistoryPoint[] {
    const file = this.fileFor(endpointId);
    if (!existsSync(file)) return [];
    try {
      const data = JSON.parse(readFileSync(file, 'utf8')) as unknown;
      if (!Array.isArray(data)) return [];
      return (data as WhatIfHistoryPoint[])
        .filter((p) => typeof p?.at === 'number' && Array.isArray(p?.exposedCriticalVmids))
        .sort((a, b) => b.at - a.at);
    } catch {
      return [];
    }
  }

  /** Dernier point AVANT aujourd'hui (référence du diff de protection). */
  previous(endpointId: string, nowMs: number): WhatIfHistoryPoint | null {
    const dayKey = (ms: number) => {
      const d = new Date(ms);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    };
    return this.read(endpointId).find((p) => dayKey(p.at) !== dayKey(nowMs)) ?? null;
  }

  appendAndPrune(point: WhatIfHistoryPoint): void {
    const kept = pruneWhatIfHistory([point, ...this.read(point.endpointId)]);
    mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.fileFor(point.endpointId)}.tmp`;
    writeFileSync(tmp, JSON.stringify(kept, null, 1), 'utf8');
    renameSync(tmp, this.fileFor(point.endpointId));
  }
}

/** Tick worker — 60 s (acteur dédié, même pattern que les exports inventaire). */
export const WHATIF_HISTORY_TICK_MS = 60_000;

export class WhatIfHistoryWorker {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private ctx: AppContext,
    private collected: CollectedData,
    private config: WhatIfCriticalityStore,
    private store: WhatIfHistoryStore,
  ) {}

  start(): void {
    if (this.timer) return;
    // K2 — un edge n'écrit JAMAIS d'historique local.
    if ((this.ctx.role ?? 'all') === 'edge') return;
    this.timer = setInterval(() => void this.runTick(), WHATIF_HISTORY_TICK_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Un tick — PUBLIC pour les tests. Ne lève jamais. */
  async runTick(): Promise<void> {
    const now = Date.now();
    for (const ep of this.ctx.endpoints) {
      try {
        const points = this.store.read(ep.id);
        if (!whatIfHistoryDue(now, points)) continue;
        const point = await this.collect(ep.id);
        if (point == null) continue; // topologie indisponible → pas de faux point
        const prev = this.store.previous(ep.id, now);
        this.store.appendAndPrune(point);
        // 61 WIF-F2 — VMs critiques APPARUES vs la veille → timeline `whatif`.
        const lost = whatIfProtectionLoss(prev, point);
        for (const vmid of lost) {
          this.ctx.timeline?.append({ t: now, kind: 'whatif', endpointId: ep.id, vmid, whatifEvent: 'protection-lost' });
        }
        this.ctx.logger.info(
          `historique what-if : point écrit pour « ${ep.id} » (score max ${point.topSpof[0]?.spofScore.toFixed(1) ?? '—'}, ${point.criticalExposed} critiques exposés${lost.length > 0 ? `, ${lost.length} pertes de protection` : ''})`,
        );
      } catch (err) {
        this.ctx.logger.warn(`historique what-if « ${ep.id} » : tick en échec — ${(err as Error).message}`);
      }
    }
  }

  /** Point du jour : top 10 SPOF (panne de nœud) + VMs critiques exposées. */
  private async collect(endpointId: string): Promise<WhatIfHistoryPoint | null> {
    const ep = this.ctx.endpoints.find((e) => e.id === endpointId);
    if (!ep) return null;
    const multi = this.collected.getMulti();
    const snap = multi?.endpoints.find((e) => e.id === endpointId)?.snapshot ?? null;
    const vms = snap?.vms ?? [];
    const topo = await buildWhatIfTopology({
      endpointId,
      source: ep.source,
      collected: this.collected,
      nsca: this.ctx.nsca,
      vms,
      nodes: (snap?.nodes ?? []).map((n) => ({ node: n.node, cpus: n.cpus, memTotal: n.memTotalBytes })),
      physical: null,
      force: false,
    }).catch(() => null);
    if (topo == null) return null;
    const results = rankWhatIfSpof(
      {
        scenario: 'node_failure',
        endpointId,
        vms: topo.vms,
        storages: topo.storages,
        haSids: topo.haSids,
        haRules: topo.haRules,
        replicatedVmids: topo.replicatedVmids,
        physical: topo.physical,
        criticality: this.config.getConfig(),
      },
      topo.nodes.map((n) => ({ kind: 'node' as const, id: n.node })),
    );
    const exposed = new Set<number>();
    for (const r of results) {
      for (const o of r.outcomes) {
        if ((o.kind === 'down' || o.kind === 'protection-lost') && o.criticality >= 3) exposed.add(o.vmid);
      }
    }
    return {
      at: Date.now(),
      endpointId,
      topSpof: results
        .slice()
        .sort((a, b) => b.spofScore - a.spofScore || whatIfElementId(a.element).localeCompare(whatIfElementId(b.element)))
        .slice(0, 10)
        .map((r) => ({ element: whatIfElementId(r.element), spofScore: r.spofScore })),
      affectedTotal: results.reduce((acc, r) => acc + r.affectedCount, 0),
      exposedCriticalVmids: [...exposed].sort((a, b) => a - b),
      criticalExposed: exposed.size,
    };
  }
}