import { useId, useState, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { cn } from '../../lib/utils';

/**
 * Section repliable réutilisable (socle S5 — BKP-E `03` chantier E / MASTER §S5).
 * L'APPLICATION aux pages (backups, PBS…) est le job de BKP-E — ce composant
 * est livré sans consommateur.
 *
 * Accessibilité : en-tête = `<button aria-expanded aria-controls>`, contenu =
 * `<div role="region">` masqué (`hidden`) quand replié. Style aligné sur les
 * cartes existantes (`rounded-xl border`).
 */

/**
 * Règle d'ouverture par défaut (BKP-E étape 3) : une section dont la liste
 * dépasse ce nombre de lignes démarre REPLIÉE (constante exportée — les pages
 * l'utilisent pour `defaultOpen`).
 */
export const COLLAPSE_THRESHOLD = 20;

export interface CollapsibleSectionProps {
  title: ReactNode;
  /** Compteur affiché après le titre (ex. « 1 234 »). */
  count?: number;
  /** État initial ; les pages passent `count <= COLLAPSE_THRESHOLD`. */
  defaultOpen?: boolean;
  /** Badge optionnel (ex. avertissement, « tronqué »). */
  badge?: ReactNode;
  children: ReactNode;
  className?: string;
  /** Libellés i18n du bouton (accessibilité) — défauts FR si absents. */
  labels?: { expand: string; collapse: string };
}

export function CollapsibleSection({
  title,
  count,
  defaultOpen = true,
  badge,
  children,
  className,
  labels,
}: CollapsibleSectionProps): JSX.Element {
  const [open, setOpen] = useState(defaultOpen);
  const id = useId();
  return (
    <section className={cn('rounded-xl border bg-card text-card-foreground shadow-sm', className)}>
      <h3 className="border-b px-4 py-2">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={`${id}-content`}
          aria-label={open ? (labels?.collapse ?? 'Replier la section') : (labels?.expand ?? 'Déplier la section')}
          className="flex w-full items-center gap-2 text-left text-sm font-medium hover:opacity-80 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          onClick={() => setOpen((v) => !v)}
        >
          <ChevronDown className={cn('h-4 w-4 shrink-0 text-muted-foreground transition-transform', !open && '-rotate-90')} aria-hidden />
          <span>{title}</span>
          {count != null && <span className="text-xs font-normal text-muted-foreground">({count})</span>}
          {badge}
        </button>
      </h3>
      <div id={`${id}-content`} role="region" hidden={!open}>
        {children}
      </div>
    </section>
  );
}