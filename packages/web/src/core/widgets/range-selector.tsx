import { useTranslation } from 'react-i18next';
import type { MetricsTimeframe } from '@prox4u/shared';

/**
 * Échelles de temps unifiées de tous les graphiques (5m · 1h · 1j · 1sem ·
 * 1 mois · 1 an · tous) — même liste partout (panneaux métriques, monitors
 * VM/nœud, graphiques figés, historique InfluxDB). « 1mn » exclu : buckets
 * raw trop grossiers pour une fenêtre de 1 minute.
 */
export const TIME_RANGES: MetricsTimeframe[] = ['5m', 'hour', 'day', 'week', 'month', 'year', 'all'];

/**
 * Sélecteur d'échelle de temps — variante OVERLAY : pastille compacte semi-
 * transparente ancrée en haut à droite du tracé (conteneur parent `relative`).
 * Une pastille par graphique ; chaque graphique a SA propre échelle (état
 * indépendant d'un graphique à l'autre, non persistée).
 */
export function RangeSelector({
  value,
  onChange,
}: {
  value: MetricsTimeframe;
  onChange: (r: MetricsTimeframe) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="absolute top-1 right-1.5 z-10 flex max-w-[calc(100%-0.75rem)] flex-wrap justify-end gap-0.5 rounded-md border bg-background/80 p-0.5 shadow-sm backdrop-blur-sm">
      {TIME_RANGES.map((x) => (
        <button
          key={x}
          onClick={() => onChange(x)}
          className={`whitespace-nowrap rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors ${
            value === x ? 'bg-primary text-primary-foreground shadow' : 'text-muted-foreground hover:text-foreground'
          }`}
        >
          {t(`metrics.tf.${x}`)}
        </button>
      ))}
    </div>
  );
}

/**
 * Variante INLINE (dans l'en-tête d'une carte) — même liste, même rendu des
 * boutons, sans ancrage absolu : pour les sections qui n'ont pas de zone de
 * tracé « relative » (ex. I/O disques et réseau par interface en Vue VM v2).
 */
export function RangeSelectorInline({
  value,
  onChange,
}: {
  value: MetricsTimeframe;
  onChange: (r: MetricsTimeframe) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex min-w-[150px] flex-wrap justify-end gap-0.5 rounded-md border p-0.5">
      {TIME_RANGES.map((x) => (
        <button
          key={x}
          onClick={() => onChange(x)}
          className={`whitespace-nowrap rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors ${
            value === x ? 'bg-primary text-primary-foreground shadow' : 'text-muted-foreground hover:text-foreground'
          }`}
        >
          {t(`metrics.tf.${x}`)}
        </button>
      ))}
    </div>
  );
}
