/**
 * Tendances par nœud (piste G4 du backlog « pistes PegaProx », GitHub #63) —
 * fonctions PURES des sparklines CPU/RAM de la matrice « Nœuds — tous les
 * clusters » (vue d'ensemble hypervision_v4). Aucune dépendance DOM/i18n :
 * la route serveur (`GET /api/node-trends`, module nodetrends) consomme
 * `nodeTrendsFromRows` après avoir converti ses timestamps.
 *
 * Source de données : table Telegraf `node_metrics` (bins 5 min, tag
 * `"cluster"`) — zéro nouvelle collecte. Fenêtre 7 j fixe côté UI (décision
 * utilisateur 2026-12-12), bin SQL 3 h ≈ 56 points par nœud.
 */

/** Fenêtre par défaut (jours) — la route accepte 1–30 (`?days=`). */
export const NODE_TREND_DAYS = 7;

/** Bin date_bin (ms) : 3 h → ~56 créneaux sur 7 jours. */
export const NODE_TREND_BIN_MS = 3 * 60 * 60 * 1000;

/** Nombre de créneaux de la grille (7 j / 3 h). */
export const NODE_TREND_SLOTS = (NODE_TREND_DAYS * 24 * 60 * 60 * 1000) / NODE_TREND_BIN_MS;

/** Métrique d'une tendance (couleur/teinte et tooltip côté web). */
export type NodeTrendMetric = 'cpu' | 'ram';

/** Point de tendance : axe de temps FIXE (créneaux alignés, trous = null). */
export interface NodeTrendPoint {
  /** unix seconds, aligné sur la grille NODE_TREND_BIN_MS */
  time: number;
  /** usage % 0–100 ; null = trou (agent absent / pas de donnée — jamais inventé) */
  cpu: number | null;
  ram: number | null;
}

/** Une série = un nœud d'un endpoint (axe complet, trié par heure). */
export interface NodeTrendRow {
  endpoint: string;
  node: string;
  points: NodeTrendPoint[];
}

/** Corps de GET /api/node-trends. */
export interface NodeTrendsResponse {
  days: number;
  binMs: number;
  generatedAt: number;
  rows: NodeTrendRow[];
}

/**
 * Ligne brute telle que renvoyée par date_bin — le serveur convertit `t`
 * (unix seconds via `influxTsToUnix`) AVANT d'appeler `nodeTrendsFromRows`
 * (le shared ne dépend pas du core serveur).
 */
export interface NodeTrendRawRow {
  /** unix seconds (bin date_bin — parfois hors grille : lignes legacy) */
  t: number | null;
  /** tag "cluster" — null = ligne legacy sans tag (attribution au défaut) */
  cluster: string | null;
  node: string | null;
  cpu: number | string | null;
  ram: number | string | null;
}

/** Clamp 0–100 ; null/non-fini → null (piège Number(null)=0 → garde == null). */
function pct(v: number | string | null): number | null {
  if (v == null) return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.min(100, Math.max(0, n));
}

/**
 * Re-grid des lignes brutes sur un axe de temps FIXE se terminant à `nowMs`
 * (défaut Date.now()) — modèle apilatency/cve, pur et testé :
 *
 * - les créneaux sans donnée → `null` (jamais de valeur inventée) ;
 * - valeurs hors [0,100] clampées, non-finies ignorées ; lignes sans
 *   nœud ni timestamp ignorées ; lignes à CPU+RAM tous deux null ignorées ;
 * - `t` hors fenêtre (lignes legacy/désalignées) ignoré ;
 * - `expected` (set de `endpoint|node`, construit depuis le snapshot poller)
 *   → seules les paires connues sont conservées (pas de nœud fantôme,
 *   modèle #56) ; set vide = tout filtrer (posture conservatrice) ;
 * - deux lignes dans le même bin → la dernière gagne (GROUP BY le preventive,
 *   défensif) ;
 * - tri stable : endpoint puis nœud en ordre alphabétique.
 */
export function nodeTrendsFromRows(
  rows: NodeTrendRawRow[],
  defaultEndpointId: string,
  opts: { nowMs?: number; days?: number; expected?: Set<string> | null } = {},
): NodeTrendRow[] {
  const nowMs = opts.nowMs ?? Date.now();
  const days = opts.days ?? NODE_TREND_DAYS;
  const binMs = NODE_TREND_BIN_MS;
  const slots = Math.max(1, Math.round((days * 24 * 60 * 60 * 1000) / binMs));
  const gridStart = Math.floor(nowMs / binMs) * binMs - (slots - 1) * binMs;

  const byKey = new Map<string, { endpoint: string; node: string; cells: Map<number, NodeTrendPoint> }>();
  for (const r of rows) {
    const node = r.node;
    if (!node || r.t == null) continue;
    const endpoint = r.cluster ?? defaultEndpointId;
    const key = `${endpoint}|${node}`;
    if (opts.expected && !opts.expected.has(key)) continue;
    const idx = Math.round((r.t * 1000 - gridStart) / binMs);
    if (idx < 0 || idx >= slots) continue; // hors fenêtre
    const cpu = pct(r.cpu);
    const ram = pct(r.ram);
    if (cpu == null && ram == null) continue; // trou explicite = pas de cellule
    let s = byKey.get(key);
    if (!s) {
      s = { endpoint, node, cells: new Map() };
      byKey.set(key, s);
    }
    s.cells.set(idx, { time: (gridStart + idx * binMs) / 1000, cpu, ram });
  }

  const out: NodeTrendRow[] = [];
  for (const s of byKey.values()) {
    const points: NodeTrendPoint[] = [];
    for (let i = 0; i < slots; i++) {
      points.push(s.cells.get(i) ?? { time: (gridStart + i * binMs) / 1000, cpu: null, ram: null });
    }
    out.push({ endpoint: s.endpoint, node: s.node, points });
  }
  out.sort((a, b) => a.endpoint.localeCompare(b.endpoint) || a.node.localeCompare(b.node));
  return out;
}

/** Dernière valeur non null d'une métrique (teinte + tooltip côté web). */
export function lastTrendValue(points: NodeTrendPoint[], metric: NodeTrendMetric): number | null {
  for (let i = points.length - 1; i >= 0; i--) {
    const v = points[i]![metric];
    if (v != null) return v;
  }
  return null;
}