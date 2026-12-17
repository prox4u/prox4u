import type { ReactNode, ThHTMLAttributes } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown } from 'lucide-react';
import { cn } from '../../lib/utils';

/**
 * En-tête de colonne triable accessible (socle S5 — BKP-D `03` étape 1 /
 * MASTER §S5). L'APPLICATION aux tables (backups, storage…) est le job des
 * pistes — ce composant est livré sans consommateur.
 *
 * Accessibilité (critère BKP-D) : `<th aria-sort>` reflète l'état ; le tri se
 * fait au CLAVIER (Tab → Entrée/Espace via le bouton interne) ; aucun
 * changement visuel attendu par rapport aux `<th>` actuelles.
 */
export type SortDir = 'asc' | 'desc';

export interface SortState<K extends string = string> {
  key: K;
  dir: SortDir;
}

/**
 * Helper PUR de bascule de tri : nouvelle colonne → `initialDir` (défaut `asc`) ;
 * même colonne → inversion. Exporté pour que les pages gardent leur tri dans
 * leur state sans recopier la logique.
 */
export function toggleSort<K extends string>(
  current: SortState<K> | null,
  key: K,
  initialDir: SortDir = 'asc',
): SortState<K> {
  if (current && current.key === key) return { key, dir: current.dir === 'asc' ? 'desc' : 'asc' };
  return { key, dir: initialDir };
}

export interface SortableHeadProps<K extends string = string> extends ThHTMLAttributes<HTMLTableCellElement> {
  label: string;
  sortKey: K;
  /** Tri courant de la table (null = aucune colonne triée). */
  sort: SortState<K> | null;
  onSort: (key: K) => void;
  /** Direction du 1er clic sur cette colonne (défaut `asc`). */
  initialDir?: SortDir;
  /**
   * Contenu additionnel rendu APRÈS le bouton dans le `<th>` (INV-C C3) — ex. le
   * filtre par colonne posé sous le libellé. Additif : absent = en-tête nu.
   */
  children?: ReactNode;
}

export function SortableHead<K extends string>({ label, sortKey, sort, onSort, initialDir = 'asc', className, children, ...rest }: SortableHeadProps<K>): JSX.Element {
  const active = sort?.key === sortKey;
  const ariaSort = active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none';
  return (
    <th
      aria-sort={ariaSort}
      className={cn(
        'h-9 px-3 text-left align-middle text-xs font-medium uppercase tracking-wide text-muted-foreground',
        className,
      )}
      {...rest}
    >
      <button
        type="button"
        className="flex w-full items-center gap-1 rounded-sm hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        onClick={() => onSort(sortKey)}
      >
        {label}
        {active ? (
          sort.dir === 'asc' ? (
            <ArrowUp className="h-3 w-3" aria-hidden />
          ) : (
            <ArrowDown className="h-3 w-3" aria-hidden />
          )
        ) : (
          <ArrowUpDown className="h-3 w-3 opacity-40" aria-hidden />
        )}
      </button>
      {children}
    </th>
  );
}