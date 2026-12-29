import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import { Database } from 'lucide-react';
import type { InfluxHistoryRange } from '@prox4u/shared';
import { fetchInfluxDb } from '../../../core/api/apiClient';
import type { InfluxDbResponse } from '../../../core/api/types';
import { useAuth } from '../../../store/auth';
import { TIME_RANGES } from '../../../core/widgets/range-selector';
import { useVisibilityInterval } from '../lib/use-visibility-interval';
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
import { InfluxInstancesCard } from '../components/instances-card';
import { Skeleton } from '../../../components/ui/skeleton';

/**
 * 70 W2 (G4 plan 70 — D1 figé) : onglets de la page — mapping carte/onglet :
 * Santé (Losses/Resources/Repair) · Données (HistoryCharts/Freshness/Explore/
 * Databases+Archive/Consolidation/Actions) · Sauvegardes · Tâches · Instances
 * (admin uniquement — D2) · Dimensionnement. La ligne KPI reste TOUJOURS
 * visible au-dessus de la barre d'onglets.
 */
const TABS = ['sante', 'donnees', 'sauvegardes', 'taches', 'instances', 'dimensionnement'] as const;
type InfluxTab = (typeof TABS)[number];

/**
 * Page « InfluxDB 3 Core » v3 (G4 plan 70) — page par ONGLETS (D1) : KPI en
 * tête toujours visible + 6 onglets ; état dans l'URL (`?tab=` défaut `sante`,
 * valeur inconnue → `sante` ; `?range=` échelle HistoryCharts — valeurs
 * canoniques InfluxHistoryRange, inconnue → ignorée ; `?instance=` sélection
 * dans l'onglet Instances). Vision (KPIs, graphiques, bases, archivage) +
 * action (panneau restreint aux groupes INFLUX_ACTION_GROUPS, canAct serveur)
 * + carte « Réparation & redémarrage » (admin strict pour les opérations).
 * Lecture : GET /api/influxdb (refresh 30 s SUSPENDU onglet caché — 70 W3 —
 * + après action + après fin de tâche) ; graphiques :
 * GET /api/influxdb/history (cache serveur 5 min) ; pertes fenêtrées :
 * GET /api/influxdb/losses (INF-B/B2, cache serveur 5 min).
 */
export function InfluxDbPage() {
  const { t } = useTranslation();
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  // 70 W2 (G4) — état URL (pattern drift_v2/vm-view : replace, params préservés).
  const [sp, setSp] = useSearchParams();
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
  }, [load]);

  // 70 W3 (G4) — refresh SUSPENDU onglet caché (même période 30 s) : le hook
  // arrête le minuteur tant que l'onglet est caché et recharge immédiatement
  // au retour visible (hook déjà présent dans le plugin — non branché en v2).
  useVisibilityInterval(load, 30_000);

  // Onglet : défaut `sante` ; valeur inconnue → `sante` ; `instances` admin
  // uniquement (masqué + repli défaut pour un non-admin — D2).
  const tabParam = sp.get('tab') ?? '';
  const tab: InfluxTab =
    (TABS as readonly string[]).includes(tabParam) && (tabParam !== 'instances' || isAdmin)
      ? (tabParam as InfluxTab)
      : 'sante';
  const setTab = useCallback(
    (v: InfluxTab) => {
      setSp(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (v === 'sante') next.delete('tab');
          else next.set('tab', v);
          return next;
        },
        { replace: true },
      );
    },
    [setSp],
  );

  // Échelle HistoryCharts (?range=) : valeurs canoniques InfluxHistoryRange
  // (= MetricsTimeframe — TIME_RANGES) ; valeur inconnue → ignorée (défaut day).
  const rangeParam = sp.get('range');
  const defaultRange =
    rangeParam !== null && (TIME_RANGES as readonly string[]).includes(rangeParam)
      ? (rangeParam as InfluxHistoryRange)
      : undefined;
  const onRangeChange = useCallback(
    (r: InfluxHistoryRange) => {
      setSp(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.set('range', r);
          return next;
        },
        { replace: true },
      );
    },
    [setSp],
  );

  // Sélection dans l'onglet Instances (?instance= — D3).
  const instanceSel = sp.get('instance');
  const onInstanceSelect = useCallback(
    (id: string | null) => {
      setSp(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (id == null) next.delete('instance');
          else next.set('instance', id);
          return next;
        },
        { replace: true },
      );
    },
    [setSp],
  );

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
          {/* 70 W2 (G4) — barre d'onglets SOUS la ligne KPI toujours visible. */}
          <div className="flex gap-1 border-b" role="tablist" aria-label={t('influxdb.title')}>
            {TABS.filter((id) => id !== 'instances' || isAdmin).map((id) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={tab === id}
                className={`-mb-px border-b-2 px-3 py-1.5 text-xs font-medium transition-colors ${
                  tab === id ? 'border-primary text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground'
                }`}
                onClick={() => setTab(id)}
              >
                {t(`influxdb.tab.${id}`)}
              </button>
            ))}
          </div>

          {tab === 'sante' && (
            <>
              {/* INF-B (plan 33) — pertes fenêtrées 24 h/7 j/30 j depuis influxdb_self (B2)
                  + compteurs depuis le démarrage (libellé explicite) + ressources serveur
                  /metrics Prometheus (B6) + réparation WAL (chantier 30). */}
              <InfluxLossesCard />
              <InfluxResourcesCard />
              <InfluxRepairCard canAct={data.canAct} isAdmin={isAdmin} onBusyChange={setActionBusy} />
            </>
          )}

          {tab === 'donnees' && (
            <>
              <InfluxHistoryCharts defaultRange={defaultRange} onRangeChange={onRangeChange} />
              {/* INF-B (plan 33) — supervision du flux : fraîcheur par nœud × source (B4). */}
              <InfluxFreshnessCard />
              {/* INF-B/B5 — explorateur des bases (lecture seule, gate D7). */}
              <InfluxExploreCard databases={data.databases} />
              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                <InfluxDatabasesCard databases={data.databases} enabled={data.enabled} />
                <InfluxArchiveCard archive={data.archive} />
              </div>
              {/* INF-B (plan 33) — consolidation (B1). */}
              <InfluxConsolidationCard consolidation={data.consolidation ?? null} />
              <InfluxActionsPanel
                canAct={data.canAct}
                enabled={data.enabled}
                databases={data.databases}
                onAction={load}
                onBusyChange={setActionBusy}
              />
            </>
          )}

          {tab === 'sauvegardes' && (
            /* INF-E (plan 54 — D7) — carte « Sauvegardes » : état par (instance, base)
                de la politique de sauvegarde (actions admin : vérifier/supprimer). */
            <InfluxBackupsCard isAdmin={isAdmin} />
          )}

          {tab === 'taches' && (
            <InfluxTasksCard canAct={data.canAct} externalBusy={actionBusy} onTasksSettled={load} />
          )}

          {tab === 'instances' && isAdmin && (
            <InfluxInstancesCard selected={instanceSel} onSelect={onInstanceSelect} />
          )}

          {tab === 'dimensionnement' && <InfluxSizingCard />}
        </>
      ) : (
        <div className="text-sm text-muted-foreground">{t('common.error')}</div>
      )}
    </div>
  );
}