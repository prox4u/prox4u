// --- Status page publique (piste H3, GitHub #58) --------------------------------
//
// Types + fonctions PURES (testées) de la status page publique : uptime %
// (aggregation jour → pourcentage), agrégation des incidents (transitions
// d'alarmes de la timeline C1, fenêtre 14 j) et derivation du statut global.
// La collecte (store serveur + poller) et les routes vivent côté serveur
// (modules/statuspage/) ; ce fichier ne fait que des calculs testables.

import type { TimelineStoredEvent } from './timeline.js';

/** Fenêtre des incidents affichés (14 jours — cf. issue #58). */
export const STATUS_INCIDENT_WINDOW_MS = 14 * 24 * 3600 * 1000;

/** Plafond d'incidents affichés (les plus récents d'abord). */
export const STATUS_INCIDENT_MAX = 20;

/** Comptage d'uptime d'un jour (un tick poller réussi = up). */
export interface StatusUptimeDay {
  ticks: number;
  upTicks: number;
}

/** Bandeau maintenance (toggle admin + message libre). */
export interface StatusMaintenance {
  active: boolean;
  message: string;
}

/** Statut global dérivé de l'état des endpoints. */
export type StatusGlobal = 'operational' | 'degraded' | 'down';

/** Une ligne d'endpoint de la status page. */
export interface StatusEndpointRow {
  id: string;
  name: string;
  /** le poller joint l'endpoint (false = API PVE injoignable). */
  ok: boolean;
  /** health score 0..100 (null si snapshot jamais réussi). */
  healthScore: number | null;
  /** quorum corosync (null si inconnu — PVE 7 sans dérive possible). */
  quorum: boolean | null;
  nodesOnline: number;
  nodesTotal: number;
  /** uptime % sur les 30 derniers jours (null si pas encore de données). */
  uptime30d: number | null;
}

/**
 * Incident agrégé : toutes les transitions d'une MÊME règle sur une MÊME cible
 * dans la fenêtre sont regroupées (la plus récente d'abord à l'affichage).
 */
export interface StatusIncident {
  ruleId: string;
  ruleName: string;
  /** libellé de la cible (nœud/VM/cluster) — timeline `label`. */
  targetLabel: string;
  endpointId: string;
  /** dernière transition (from → to). */
  from: string;
  to: string;
  /** instant de la DERNIÈRE transition (epoch ms). */
  t: number;
  /** nombre de transitions dans la fenêtre (flurry = >1). */
  count: number;
}

/** Payload de GET /api/status (public, clé en query param). */
export interface StatusPayload {
  status: StatusGlobal;
  generatedAt: number;
  maintenance: StatusMaintenance;
  endpoints: StatusEndpointRow[];
  incidents: StatusIncident[];
}

/**
 * Uptime % = ΣupTicks / Σticks sur les jours présents (le store purge au-delà
 * de 30 j — l'agrégation couvre donc la fenêtre demandée). null si aucune
 * observation (démarrage récent / endpoint jamais pollé). Arrondi au dixième.
 */
export function computeUptimePct(days: Record<string, StatusUptimeDay> | undefined): number | null {
  if (!days) return null;
  let ticks = 0;
  let upTicks = 0;
  for (const d of Object.values(days)) {
    ticks += d.ticks;
    upTicks += d.upTicks;
  }
  if (ticks <= 0) return null;
  return Math.round((upTicks / ticks) * 1000) / 10;
}

/**
 * Statut global : tous les endpoints joignables → operational ; aucun → down ;
 * partiellement → degraded. Aucun endpoint connu → operational (rien à signaler).
 */
export function deriveGlobalStatus(endpoints: Array<{ ok: boolean }>): StatusGlobal {
  if (endpoints.length === 0) return 'operational';
  const okCount = endpoints.filter((e) => e.ok).length;
  if (okCount === endpoints.length) return 'operational';
  if (okCount === 0) return 'down';
  return 'degraded';
}

/**
 * Agrège les transitions d'alarmes de la timeline (kind='alarm') sur la
 * fenêtre [nowMs − windowMs, nowMs] : groupement par règle + cible, la plus
 * récente transition gagne (from/to/t), comptage des transitions. Tri desc
 * par instant, plafond STATUS_INCIDENT_MAX. Les événements hors fenêtre ou
 * sans règle/cible sont ignorés (défensif — ligne corrompue).
 */
export function aggregateStatusIncidents(
  events: TimelineStoredEvent[],
  nowMs: number,
  windowMs: number = STATUS_INCIDENT_WINDOW_MS,
): StatusIncident[] {
  const cutoff = nowMs - windowMs;
  const groups = new Map<string, StatusIncident>();
  for (const e of events) {
    if (e.kind !== 'alarm') continue;
    if (typeof e.t !== 'number' || e.t < cutoff || e.t > nowMs) continue;
    const ruleId = e.ruleId ?? '';
    const target = e.label ?? e.node ?? (e.vmid != null ? `VM ${e.vmid}` : '');
    if (!ruleId || !target) continue;
    const key = `${ruleId}\u0000${target}`;
    const existing = groups.get(key);
    if (!existing) {
      groups.set(key, {
        ruleId,
        ruleName: e.ruleName ?? ruleId,
        targetLabel: target,
        endpointId: e.endpointId ?? '',
        from: e.from ?? '',
        to: e.to ?? '',
        t: e.t,
        count: 1,
      });
    } else {
      existing.count += 1;
      if (e.t > existing.t) {
        existing.from = e.from ?? existing.from;
        existing.to = e.to ?? existing.to;
        existing.t = e.t;
        if (e.ruleName) existing.ruleName = e.ruleName;
      }
    }
  }
  return [...groups.values()].sort((a, b) => b.t - a.t).slice(0, STATUS_INCIDENT_MAX);
}