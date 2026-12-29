import type { Alert, EndpointSnapshot, Severity } from './types.js';

/**
 * Alertes groupées par cluster (plan 25 — OVW-C C4) : modèle PUR du corps
 * d'alertes de la Vue d'ensemble — sections REPLIABLES par cluster avec compteurs
 * (crit/warn), filtres sévérité + cluster, tri crit > warn puis id (déterministe).
 *
 * Regroupement par IDENTIFIANT d'endpoint (OVW-A3). Compteurs d'en-tête et santé
 * sont calculés sur TOUTES les alertes du cluster (AVANT filtre sévérité) —
 * l'en-tête décrit le cluster, les lignes décrivent la vue filtrée (même
 * principe que `node-matrix.ts`). Les totaux modèle sont APRÈS le filtre cluster
 * (ce qu'il affiche) et AVANT le filtre sévérité (ce que le segment compte).
 * Un groupe vidé par les filtres est omis.
 *
 * Note « récence » (D1 plan 25 → **traité plan 71** : `Alert.firstSeenAt`
 * add-only posé par le poller — tri secondaire = fraîcheur DESC (plus récent
 * d'abord), absent en dernier puis id (déterminisme conservé). Limite
 * documentée : état en mémoire, RESET au redémarrage du serveur.
 */

export type AlertSeverityFilter = 'all' | 'crit' | 'warn';

export interface AlertGroup {
  endpointId: string;
  endpointName: string;
  /** Alertes crit/warn du cluster — AVANT filtres (nourrissent les badges d'en-tête). */
  critCount: number;
  warnCount: number;
  totalCount: number;
  /** Pire sévérité du groupe : crit si ≥ 1 critique, sinon warn, sinon ok. */
  health: Severity;
  /** Alertes affichées (filtrées + triées crit>warn puis id). */
  alerts: Alert[];
}

export interface AlertGroupsModel {
  /** Groupes triés par nom de cluster (déterminisme entre ticks WS). */
  groups: AlertGroup[];
  /** Totaux du périmètre : après filtre cluster, avant filtre sévérité (segment). */
  critCount: number;
  warnCount: number;
}

export interface AlertGroupsOpts {
  /** Ne garder que les alertes de cette sévérité ('all' = toutes). */
  severity?: AlertSeverityFilter;
  /** Restreindre à un cluster (identifiant d'endpoint) du périmètre. */
  endpointId?: string | null;
}

const SEV_RANK: Record<Severity, number> = { crit: 0, warn: 1, ok: 2 };

/** Construit le modèle d'alertes groupées pour les endpoints donnés. */
export function buildAlertGroups(eps: EndpointSnapshot[], opts: AlertGroupsOpts = {}): AlertGroupsModel {
  const groups: AlertGroup[] = [];
  let critCount = 0;
  let warnCount = 0;

  // Ordre déterministe des sections : nom de cluster.
  const sortedEps = [...eps].sort((a, b) => a.name.localeCompare(b.name));

  for (const ep of sortedEps) {
    const alerts = ep.snapshot?.alerts ?? [];
    if (alerts.length === 0) continue; // cluster sans alerte — pas de section vide

    // Filtre cluster : la section EST le cluster — hors périmètre choisi, omis.
    // Appliqué AVANT les compteurs : les totaux du segment sévérité décrivent ce
    // que le filtre cluster affiche (toujours AVANT le filtre sévérité).
    if (opts.endpointId && ep.id !== opts.endpointId) continue;

    const gc = alerts.filter((a) => a.severity === 'crit').length;
    const gw = alerts.filter((a) => a.severity === 'warn').length;
    critCount += gc;
    warnCount += gw;

    // Filtre sévérité sur les lignes ; un groupe vidé est omis.
    let rows = alerts.filter((a) => !opts.severity || opts.severity === 'all' || a.severity === opts.severity);
    if (rows.length === 0) continue;

    // Tri : crit > warn puis RÉCENCE (firstSeenAt DESC — plan 71) puis id
    // (déterminisme — absent = horodatage inconnu → en dernier).
    rows = [...rows].sort((x, y) => {
      const r = SEV_RANK[x.severity] - SEV_RANK[y.severity];
      if (r !== 0) return r;
      const fx = x.firstSeenAt;
      const fy = y.firstSeenAt;
      if (fx != null && fy != null && fx !== fy) return fy - fx;
      if (fx != null && fy == null) return -1;
      if (fx == null && fy != null) return 1;
      return x.id.localeCompare(y.id);
    });

    groups.push({
      endpointId: ep.id,
      endpointName: ep.name,
      critCount: gc,
      warnCount: gw,
      totalCount: alerts.length,
      health: gc > 0 ? 'crit' : gw > 0 ? 'warn' : 'ok',
      alerts: rows,
    });
  }

  return { groups, critCount, warnCount };
}