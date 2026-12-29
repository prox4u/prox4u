/**
 * 62 OVW-E (plan 62) — lot ⑥ : dispositions prêtes à l'emploi « DSI » et
 * « Exploitation » (spec 02 §E). PUR : liste de widgetIds + packing
 * first-fit dans une grille de `cols` colonnes (hauteur empilée). L'utilisateur
 * peut ensuite tout déplacer/supprimer — c'est SA disposition qui persiste.
 */

export interface OverviewPreset {
  id: 'dsi' | 'exploitation';
  /** Clé i18n du libellé. */
  titleKey: string;
  widgetIds: string[];
}

/** DSI : KPIs, PRA, backup, coûts, audit. Exploitation : alertes, heatmap, tâches, backups nuit. */
export const OVERVIEW_PRESETS: OverviewPreset[] = [
  {
    id: 'dsi',
    titleKey: 'overview.preset.dsi',
    widgetIds: ['kpi-nodes', 'kpi-cpu', 'kpi-storage', 'kpi-vms', 'pra-global', 'sites-map', 'kpi-backup', 'backup-clusters', 'costs-month', 'audit-summary'],
  },
  {
    id: 'exploitation',
    titleKey: 'overview.preset.exploitation',
    widgetIds: ['alerts', 'nodes-heatmap', 'recent-tasks', 'backup-night', 'timeline-recent', 'drift-summary'],
  },
];

/** Définition minimale pour le packing (structurelle). */
export interface PresetWidgetDef {
  id: string;
  default: { w: number; h: number };
}

export interface PackedWidget {
  widgetId: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Packing : balayage (y, x) déterministe — premier emplacement SANS
 * chevauchement (w borné à `cols`). n ≤ 12 → O(n²) trivial.
 */
export function packPresetLayout(widgetIds: string[], defs: PresetWidgetDef[], cols = 12): PackedWidget[] {
  const placed: PackedWidget[] = [];
  for (const id of widgetIds) {
    const def = defs.find((d) => d.id === id);
    if (def == null) continue; // id inconnu → ignoré (jamais de crash)
    const w = Math.min(Math.max(1, def.default.w), cols);
    const h = Math.max(1, def.default.h);
    const overlaps = (x: number, y: number): boolean =>
      placed.some((p) => x < p.x + p.w && x + w > p.x && y < p.y + p.h && y + h > p.y);
    let done = false;
    for (let y = 0; !done; y++) {
      for (let x = 0; x + w <= cols; x++) {
        if (!overlaps(x, y)) {
          placed.push({ widgetId: id, x, y, w, h });
          done = true;
          break;
        }
      }
    }
  }
  return placed;
}