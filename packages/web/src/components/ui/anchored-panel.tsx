import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { cn } from '../../lib/utils';

/**
 * Panneau ancré (18.1 — plan 18) — dropdown rendu via PORTAL + `position: fixed`.
 *
 * Pourquoi : les panneaux `absolute` dans le flux de la page sont ROGNÉS par
 * `<main class="overflow-y-auto">` (le clipping horizontal s'applique dès que
 * overflow-y est auto) et glissent sous la sidebar quand ils débordent à gauche
 * — constat inventaire 2026-12-18 (menu « Colonnes » inutilisable en fenêtre
 * étroite). Le portal + fixed échappe à tout contexte de clipping.
 *
 * Comportement :
 * - ouverture SOUS le bouton, alignée sur son bord gauche (`align="start"`,
 *   défaut) ou droit (`align="end"`) — jamais sous la sidebar ;
 * - clamp viewport : [8, viewport - largeur - 8] horizontalement ; si la place
 *   manque dessous → ouverture au-dessus, sinon plaqué en bas ;
 * - fermeture : clic extérieur (backdrop transparent) + `Escape` ;
 * - repositionné au scroll (capture — suit les conteneurs internes) et au resize.
 *
 * Logique de position EXTRAITE en fonction pure `computePanelPosition`
 * (testée sans DOM — `anchored-panel.test.ts`).
 */

/** Marge du viewport autour d'un panneau ancré (px). */
const PANEL_MARGIN = 8;

/** Rect de l'ancre (subset de DOMRect — testable). */
export interface AnchorRect {
  top: number;
  left: number;
  right: number;
  bottom: number;
}

export interface PanelPosition {
  top: number;
  left: number;
}

/**
 * Position du panneau : clamp horizontal dans le viewport, ouverture dessous
 * (défaut) / dessus (si manque la place) / plaqué en bas (si les deux manquent).
 */
export function computePanelPosition(opts: {
  anchor: AnchorRect;
  panelHeight: number;
  viewport: { width: number; height: number };
  align: 'start' | 'end';
  width: number;
}): PanelPosition {
  const { anchor, panelHeight, viewport, align, width } = opts;
  const maxLeft = Math.max(PANEL_MARGIN, viewport.width - width - PANEL_MARGIN);
  const desired = align === 'end' ? anchor.right - width : anchor.left;
  const left = Math.min(Math.max(desired, PANEL_MARGIN), maxLeft);

  const below = anchor.bottom + 4;
  const above = anchor.top - 4 - panelHeight;
  const maxTop = Math.max(PANEL_MARGIN, viewport.height - panelHeight - PANEL_MARGIN);
  let top: number;
  if (below + panelHeight <= viewport.height - PANEL_MARGIN) top = below;
  else if (above >= PANEL_MARGIN) top = above;
  else top = Math.min(Math.max(below, PANEL_MARGIN), maxTop);
  return { top, left };
}

export interface AnchoredPanelProps {
  open: boolean;
  /** Élément ancre (bouton déclencheur) — null → rien ne rend. */
  anchorEl: HTMLElement | null;
  onClose: () => void;
  /** Alignement horizontal : `start` = bord gauche du panneau sur l'ancre (défaut), `end` = bord droit. */
  align?: 'start' | 'end';
  /** Largeur fixe du panneau (px) — le clamp viewport s'appuie dessus. */
  width: number;
  /** Libellé accessible (aria-label du role="dialog"). */
  label: string;
  /** Classes additionnelles (fusion twMerge — ex. fond custom). */
  className?: string;
  children: ReactNode;
}

export function AnchoredPanel({ open, anchorEl, onClose, align = 'start', width, label, className, children }: AnchoredPanelProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<PanelPosition | null>(null);
  const [tick, setTick] = useState(0);

  // Escape → fermeture ; scroll (capture) / resize → repositionnement.
  useEffect(() => {
    if (!open) return;
    const bump = () => setTick((t) => t + 1);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('scroll', bump, true);
    window.addEventListener('resize', bump);
    document.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('scroll', bump, true);
      window.removeEventListener('resize', bump);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, onClose]);

  useLayoutEffect(() => {
    if (!open || !anchorEl) {
      setPos(null);
      return;
    }
    const r = anchorEl.getBoundingClientRect();
    // Au 1er rendu le panneau est `invisible` (mesurable) — hauteur réelle disponible.
    const panelH = panelRef.current?.offsetHeight ?? 0;
    setPos(
      computePanelPosition({
        anchor: { top: r.top, left: r.left, right: r.right, bottom: r.bottom },
        panelHeight: panelH,
        viewport: { width: window.innerWidth, height: window.innerHeight },
        align,
        width,
      }),
    );
  }, [open, anchorEl, align, width, tick]);

  if (!open || !anchorEl) return null;
  return createPortal(
    <>
      {/* Backdrop transparent : clic extérieur = fermeture (pattern ancien filtre node-sensors). */}
      <div className="fixed inset-0 z-40" onClick={onClose} aria-hidden="true" />
      <div
        ref={panelRef}
        role="dialog"
        aria-label={label}
        className={cn('fixed z-50 rounded-xl border bg-card p-2 shadow-lg', pos === null && 'invisible', className)}
        style={{ top: pos?.top ?? 0, left: pos?.left ?? 0, width }}
      >
        {children}
      </div>
    </>,
    document.body,
  );
}