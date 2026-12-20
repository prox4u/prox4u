import { describe, expect, it } from 'vitest';
import {
  NODE_TREND_BIN_MS,
  NODE_TREND_DAYS,
  NODE_TREND_SLOTS,
  lastTrendValue,
  nodeTrendsFromRows,
  type NodeTrendRawRow,
} from './node-trends.js';

// --- Constantes ---------------------------------------------------------------

describe('constantes node-trends (G4 #63)', () => {
  it('7 jours / bin 3 h = 56 créneaux', () => {
    expect(NODE_TREND_DAYS).toBe(7);
    expect(NODE_TREND_BIN_MS).toBe(3 * 60 * 60 * 1000);
    expect(NODE_TREND_SLOTS).toBe(56);
  });
});

// --- nodeTrendsFromRows --------------------------------------------------------

describe('nodeTrendsFromRows (G4 #63)', () => {
  // nowMs aligné sur un bin 3 h (12:00 UTC) → grille déterministe.
  const nowMs = Date.parse('2026-12-12T12:00:00Z');
  const gridStart = nowMs - (NODE_TREND_SLOTS - 1) * NODE_TREND_BIN_MS;
  const at = (slot: number) => (gridStart + slot * NODE_TREND_BIN_MS) / 1000;
  const row = (partial: Partial<NodeTrendRawRow> = {}): NodeTrendRawRow => ({
    t: at(0),
    cluster: 'ep1',
    node: 'pve1',
    cpu: 10,
    ram: 20,
    ...partial,
  });
  const opts = { nowMs };

  it('axe fixe : 56 créneaux, trous → null (jamais de valeur inventée)', () => {
    const rows = nodeTrendsFromRows(
      [row({ t: at(0), cpu: 5, ram: 50 }), row({ t: at(3), cpu: 60, ram: 70 })],
      'ep1',
      opts,
    );
    expect(rows).toHaveLength(1);
    const pts = rows[0]!.points;
    expect(pts).toHaveLength(NODE_TREND_SLOTS);
    expect(pts[0]).toEqual({ time: at(0), cpu: 5, ram: 50 });
    expect(pts[1]).toEqual({ time: at(1), cpu: null, ram: null }); // trou
    expect(pts[2]).toEqual({ time: at(2), cpu: null, ram: null }); // trou
    expect(pts[3]).toEqual({ time: at(3), cpu: 60, ram: 70 });
    expect(pts[55]).toEqual({ time: at(55), cpu: null, ram: null });
    // axe strictement croissant et aligné sur le bin
    for (let i = 1; i < pts.length; i++) expect(pts[i]!.time).toBe(pts[i - 1]!.time + NODE_TREND_BIN_MS / 1000);
  });

  it('clamp 0–100 ; non-fini/null ignorés ; ligne CPU+RAM tous null ignorée', () => {
    const rows = nodeTrendsFromRows(
      [
        row({ t: at(0), cpu: 150, ram: -5 }), // clamp → 100 / 0
        row({ t: at(1), cpu: Number.NaN, ram: null }), // non fini + null → ligne ignorée
        row({ t: at(2), cpu: null, ram: null }), // trou explicite → ligne ignorée
        row({ t: at(3), cpu: '42.5', ram: null }), // string numérique (Influx peut renvoyer du text)
      ],
      'ep1',
      opts,
    );
    const pts = rows[0]!.points;
    expect(pts[0]).toEqual({ time: at(0), cpu: 100, ram: 0 });
    expect(pts[1]!.cpu).toBeNull();
    expect(pts[2]!.cpu).toBeNull();
    expect(pts[3]).toEqual({ time: at(3), cpu: 42.5, ram: null });
  });

  it('attribution : tag cluster absent → endpoint par défaut ; nœud/t manquant → ignoré', () => {
    const rows = nodeTrendsFromRows(
      [row({ cluster: null, cpu: 1 }), row({ node: null }), row({ t: null }), row({ node: '', cpu: 9 })],
      'ep-default',
      opts,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.endpoint).toBe('ep-default');
    expect(rows[0]!.node).toBe('pve1');
  });

  it('expected : seules les paires (endpoint|nœud) connues ; set vide = tout filtrer', () => {
    const rows = nodeTrendsFromRows(
      [row({ node: 'pve1' }), row({ node: 'fantome' }), row({ cluster: 'ep2', node: 'pve9' })],
      'ep1',
      { ...opts, expected: new Set(['ep1|pve1']) },
    );
    expect(rows.map((r) => `${r.endpoint}/${r.node}`)).toEqual(['ep1/pve1']);
    expect(nodeTrendsFromRows([row()], 'ep1', { ...opts, expected: new Set() })).toEqual([]);
    // expected absent/null = pas de filtrage
    expect(nodeTrendsFromRows([row()], 'ep1', opts)).toHaveLength(1);
  });

  it('t hors fenêtre (legacy/désaligné) → ignoré', () => {
    const rows = nodeTrendsFromRows(
      [row({ t: at(-1) }), row({ t: at(NODE_TREND_SLOTS) }), row({ t: at(5), cpu: 7 })],
      'ep1',
      opts,
    );
    const pts = rows[0]!.points;
    expect(pts.filter((p) => p.cpu != null)).toHaveLength(1);
    expect(pts[5]!.cpu).toBe(7);
  });

  it('deux lignes dans le même bin → la dernière gagne (défensif)', () => {
    const rows = nodeTrendsFromRows([row({ t: at(2), cpu: 1 }), row({ t: at(2), cpu: 2 })], 'ep1', opts);
    expect(rows[0]!.points[2]!.cpu).toBe(2);
  });

  it('tri : endpoint puis nœud en ordre alphabétique', () => {
    const rows = nodeTrendsFromRows(
      [
        row({ cluster: 'ep2', node: 'z' }),
        row({ cluster: 'ep1', node: 'b' }),
        row({ cluster: 'ep1', node: 'a' }),
      ],
      'ep1',
      opts,
    );
    expect(rows.map((r) => `${r.endpoint}/${r.node}`)).toEqual(['ep1/a', 'ep1/b', 'ep2/z']);
  });

  it('days personnalisé : 1 jour → 8 créneaux ; hors fenêtre → ignoré', () => {
    // avec days=1, la grille ne couvre que les 8 derniers bins de 3 h.
    const aligned = Date.parse('2026-12-12T12:00:00Z');
    const g = aligned - 7 * NODE_TREND_BIN_MS; // premier bin de la fenêtre 1 j
    const rows = nodeTrendsFromRows(
      [{ t: g / 1000, cluster: 'ep1', node: 'pve1', cpu: 1, ram: 1 }],
      'ep1',
      { nowMs: aligned, days: 1 },
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.points).toHaveLength(8);
    // at(0) (7 j en arrière avec 56 bins) est hors fenêtre 1 j → série vide
    expect(nodeTrendsFromRows([row()], 'ep1', { ...opts, days: 1 })).toEqual([]);
  });

  it('rows vides → aucune série', () => {
    expect(nodeTrendsFromRows([], 'ep1', opts)).toEqual([]);
  });
});

// --- lastTrendValue ------------------------------------------------------------

describe('lastTrendValue (G4 #63)', () => {
  const pts = [
    { time: 1, cpu: 10, ram: 20 },
    { time: 2, cpu: null, ram: 30 },
    { time: 3, cpu: null, ram: null },
  ];

  it('dernière valeur non null (trous franchis)', () => {
    expect(lastTrendValue(pts, 'cpu')).toBe(10);
    expect(lastTrendValue(pts, 'ram')).toBe(30);
  });

  it('que des nulls / série vide → null', () => {
    expect(lastTrendValue([{ time: 1, cpu: null, ram: null }], 'cpu')).toBeNull();
    expect(lastTrendValue([], 'ram')).toBeNull();
  });
});