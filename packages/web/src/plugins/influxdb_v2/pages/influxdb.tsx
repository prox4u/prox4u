import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Database } from 'lucide-react';
import { fetchInfluxDb } from '../../../core/api/apiClient';
import type { InfluxDbResponse } from '../../../core/api/types';
import { useAuth } from '../../../store/auth';
import { InfluxKpiRow } from '../components/kpi-row';
import { InfluxHistoryCharts } from '../components/history-charts';
import { InfluxLossesCard } from '../components/losses-card';
import { InfluxResourcesCard } from '../components/resources-card';
import { InfluxExploreCard } from '../components/explore-card';
import { InfluxDatabasesCard } from '../components/databases-card';
import { InfluxArchiveCard } from '../components/archive-card';
import { InfluxSizingCard } from '../components/sizing-card';
import { InfluxActionsPanel } from '../components/actions-panel';
import { InfluxRepairCard } from '../components/repair-card';
import { InfluxTasksCard } from '../components/tasks-card';
import { InfluxConsolidationCard } from '../components/consolidation-card';
import { InfluxFreshnessCard } from '../components/freshness-card';
import { InfluxBackupsCard } from '../components/backups-card';
import { Skeleton } from '../../../components/ui/skeleton';

/**
 * Page « InfluxDB 3 Core » — vision (KPIs, graphiques, bases, archivage) +
 * action (panneau restreint aux groupes INFLUX_ACTION_GROUPS, canAct serveur)
 * + CHANTIER 30 : carte « Réparation & redémarrage » (diagnostic conteneur,
 * redémarrage et réparation WAL — admin strict pour les opérations).
 * Lecture : GET /api/influxdb (refresh 30 s + après action) ; graphiques :
 * GET /api/influxdb/history (cache serveur 5 min) ; pertes fenêtrées :
 * GET /api/influxdb/losses (INF-B/B2, cache serveur 5 min).
 */
export function InfluxDbPage() {
  const { t } = useTranslation();
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const [data, setData] = useState<InfluxDbResponse | null>(null);
  const [loading, setLoading] = useState(true);
  // Lot 20.5 : une action du panneau est en cours → la carte « Tâches système »
  // passe en refresh 5 s (sinon une tâche courte se termine entre deux polls).
  // Partagé avec la carte Réparation (chantier 30) : une seule opération à la
  // fois (verrou serveur), donc un seul drapeau « busy ».
  const [actionBusy, setActionBusy] = useState(false);

  const load = useCallback(() => {
    fetchInfluxDb()
      .then(setData)
      .catch((err) => console.warn('chargement /api/influxdb en échec', err))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    load();
    const id = setInterval(load, 30_000);
    return () => clearInterval(id);
  }, [load]);

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <Database className="h-5 w-5 text-muted-foreground" />
        <h1 className="text-lg font-semibold">{t('influxdb.title')}</h1>
      </div>

      {loading && !data ? (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
            {Array.from({ length: 6 }).map((_, i) => (
              <Skeleton key={i} className="h-20 w-full" />
            ))}
          </div>
          <Skeleton className="h-72 w-full" />
        </div>
      ) : data ? (
        <>
          <InfluxKpiRow data={data} />
          <InfluxHistoryCharts />
          {/* INF-B (plan 33) — pertes fenêtrées 24 h/7 j/30 j depuis influxdb_self (B2)
              + compteurs depuis le démarrage (libellé explicite) + ressources serveur
              /metrics Prometheus (B6). */}
          <InfluxLossesCard />
          <InfluxResourcesCard />
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <InfluxDatabasesCard databases={data.databases} enabled={data.enabled} />
            <InfluxArchiveCard archive={data.archive} />
          </div>
          {/* INF-B/B5 — explorateur des bases (lecture seule, gate D7). */}
          <InfluxExploreCard databases={data.databases} />
          {/* INF-B (plan 33) — supervision du flux : consolidation (B1) + fraîcheur
              par nœud × source (B4). */}
          <InfluxConsolidationCard consolidation={data.consolidation ?? null} />
          <InfluxFreshnessCard />
          <InfluxSizingCard />
          {/* INF-E (plan 54 — D7) — carte « Sauvegardes » : état par (instance, base)
              de la politique de sauvegarde (actions admin : vérifier/supprimer). */}
          <InfluxBackupsCard isAdmin={isAdmin} />
          <InfluxActionsPanel
            canAct={data.canAct}
            enabled={data.enabled}
            databases={data.databases}
            onAction={load}
            onBusyChange={setActionBusy}
          />
          <InfluxRepairCard canAct={data.canAct} isAdmin={isAdmin} onBusyChange={setActionBusy} />
          <InfluxTasksCard canAct={data.canAct} externalBusy={actionBusy} />
        </>
      ) : (
        <div className="text-sm text-muted-foreground">{t('common.error')}</div>
      )}
    </div>
  );
}
