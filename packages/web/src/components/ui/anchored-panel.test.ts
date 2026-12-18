import { describe, expect, it } from 'vitest';
import { computePanelPosition, type AnchorRect } from './anchored-panel';

/**
 * 18.1 (plan 18) — position des panneaux ancrés : clamp viewport + ouverture
 * dessous/dessus. Le rendu portal/fixed est validé visuellement (Playwright) ;
 * ici on garde la LOGIQUE de position sous test (pure, sans DOM).
 */

function anchor(x: number, y: number, w = 100, h = 32): AnchorRect {
  return { top: y, left: x, right: x + w, bottom: y + h };
}

const VW = { width: 641, height: 519 }; // fenêtre étroite du constat utilisateur
const VH = { width: 1920, height: 1080 };

describe('computePanelPosition (18.1)', () => {
  it('ouverture dessous, alignée sur le bord gauche de l\'ancre (cas « Colonnes » utilisateur)', () => {
    const p = computePanelPosition({ anchor: anchor(270, 140), panelHeight: 300, viewport: VW, align: 'start', width: 240 });
    expect(p).toEqual({ top: 176, left: 270 }); // bottom+4 = 176 ; left = anchor.left
  });

  it('align end : bord droit du panneau sur le bord droit de l\'ancre', () => {
    const p = computePanelPosition({ anchor: anchor(270, 140), panelHeight: 300, viewport: VW, align: 'end', width: 240 });
    expect(p.left).toBe(270 + 100 - 240); // anchor.right - width
  });

  it('clamp à droite : panneau plus large que la place restante → plaqué au bord droit - marge', () => {
    const p = computePanelPosition({ anchor: anchor(560, 100), panelHeight: 200, viewport: VW, align: 'start', width: 240 });
    expect(p.left).toBe(VW.width - 240 - 8); // 393
  });

  it('clamp à gauche : ancre près du bord gauche → left ≥ marge (jamais sous la sidebar)', () => {
    const p = computePanelPosition({ anchor: anchor(2, 100), panelHeight: 200, viewport: VW, align: 'end', width: 240 });
    expect(p.left).toBe(8); // desired = 102-240 = -138 → clamp 8
  });

  it('manque la place dessous → ouverture AU-DESSUS de l\'ancre', () => {
    // ancre bas de fenêtre : bottom+4+300 > 519-8 → au-dessus (top - 4 - hauteur)
    const p = computePanelPosition({ anchor: anchor(270, 450), panelHeight: 300, viewport: VW, align: 'start', width: 240 });
    expect(p.top).toBe(450 - 4 - 300); // 146
  });

  it('ni dessous ni dessus (panneau trop haut) → plaqué en bas, clampé', () => {
    const p = computePanelPosition({ anchor: anchor(270, 300), panelHeight: 600, viewport: VW, align: 'start', width: 240 });
    expect(p.top).toBe(8); // max(304, 8) clampé à [8, 519-600-8=-89 → 8]
  });

  it('viewport large (1920) : position naturelle conservée', () => {
    const p = computePanelPosition({ anchor: anchor(1500, 200), panelHeight: 288, viewport: VH, align: 'start', width: 288 });
    expect(p).toEqual({ top: 236, left: 1500 });
  });

  it('viewport étroit + panneau large : clamp droit (ancre à droite)', () => {
    const p = computePanelPosition({ anchor: anchor(600, 50), panelHeight: 100, viewport: VW, align: 'end', width: 400 });
    // desired = anchor.right - width = 300 → clampé à maxLeft = 641-400-8 = 233
    expect(p.left).toBe(233);
  });
});