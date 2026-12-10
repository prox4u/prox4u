import { useTranslation } from 'react-i18next';
import type { MetricsTimeframe } from '@prox4u/shared';

/**
 * Échelles de temps unifiées de tous les graphiques (5m · 1h · 1j · 1sem ·
 * 1 mois · 1 an · tous) — même liste partout (panneaux métriques, monitors
 * VM/nœud, graphiques figés, historique InfluxDB). « 1mn » exclu : buckets
 * raw trop grossiers pour une fenêtre de 1 minute.
 */
export const TIME_RANGES: MetricsTimeframe[] = ['5m', 'hour', 'day', 'week', 'month', 'year', 'all'];

/** Sélecteur d'échelle de temps (boutons compacts, retour à la ligne si étroit). */
export function RangeSelector({
  value,
  onChange,
}: {
  value: MetricsTimeframe;
  onChange: (r: MetricsTimeframe) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-wrap justify-end gap-0.5 rounded-lg border bg-secondary p-0.5">
      {TIME_RANGES.map((x) => (
        <button
          key={x}
          onClick={() => onChange(x)}
          className={`rounded-md px-2 py-1 text-xs font-medium transition-colors ${
            value === x ? 'bg-primary text-primary-foreground shadow' : 'text-muted-foreground hover:text-foreground'
          }`}
        >
          {t(`metrics.tf.${x}`)}
        </button>
      ))}
    </div>
  );
}
