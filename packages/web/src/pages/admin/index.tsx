import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Activity, Archive, Boxes, Coins, Database, Globe, HeartPulse, Megaphone, Scale, ScrollText, Server, ShieldAlert, Siren, Thermometer, Users, UserCog, Webhook } from 'lucide-react';
import { parsePluginVersion } from '@prox4u/shared';
import { adminApi, type AdminState } from '../../lib/auth-api';
import { registry } from '../../core/plugin/registry';
import { AuditLog } from '../../components/admin/audit-log';
import { AuditWeights } from '../../components/admin/audit-weights';
import { BackupManager } from '../../components/admin/backup-manager';
import { ModuleCatalog } from '../../components/admin/module-catalog';
import { GroupManager } from '../../components/admin/group-manager';
import { NscaConfig } from '../../components/admin/nsca-config';
import { SensorThresholds } from '../../components/admin/sensor-thresholds';
import { OvercommitConfig } from '../../components/admin/overcommit-config';
import { HealthBackupConfig } from '../../components/admin/health-backup';
import { ChargebackConfig } from '../../components/admin/chargeback-config';
import { WhatIfCriticality } from '../../components/admin/whatif-criticality';
import { Announcements } from '../../components/admin/announcements';
import { NotifyChannels } from '../../components/admin/notify-channels';
import { StatusPageAdmin } from '../../components/admin/status-page';
import { PrometheusAdmin } from '../../components/admin/prometheus';
import { InfluxShards } from '../../components/admin/influx-shards';
import { InfluxBackup } from '../../components/admin/influx-backup';
import { UserManager } from '../../components/admin/user-manager';
import { ServersAdmin } from '../../components/admin/servers-admin';
import { EnvAdmin } from '../../components/admin/env-admin';

type Tab = 'catalog' | 'servers' | 'groups' | 'users' | 'nsca' | 'thresholds' | 'costs' | 'whatif' | 'announcements' | 'notify' | 'statusPage' | 'prometheus' | 'auditWeights' | 'influxdb' | 'audit' | 'backup' | 'health';

/**
 * Page d'administration (rôle admin uniquement — protégée par ProtectedRoute).
 * Trois onglets : catalogue global des modules (une entrée par version, avec
 * activation), groupes, utilisateurs.
 */
export function AdminPage() {
  const { t } = useTranslation();
  const [tab, setTab] = useState<Tab>('catalog');
  const [state, setState] = useState<AdminState | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setState(await adminApi.state());
      setError(null);
    } catch {
      setError(t('admin.error.generic'));
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  // Lot 4g — menu admin en DEUX barres 50/50 (coupe automatique : la
  // moitié s'ajuste si la liste d'onglets change). Conteneur `self-center`
  // : les barres restent centrées à chaque redimensionnement (CSS pur).
  // Chaque rangée en flex-wrap : sur écran étroit les items replient en
  // sous-lignes au lieu de déborder.
  const tabs = [
    { id: 'catalog', label: t('admin.tab.catalog'), icon: Boxes },
    { id: 'servers', label: t('admin.tab.servers'), icon: Server },
    { id: 'groups', label: t('admin.tab.groups'), icon: Users },
    { id: 'users', label: t('admin.tab.users'), icon: UserCog },
    { id: 'nsca', label: t('admin.tab.nsca'), icon: Siren },
    { id: 'thresholds', label: t('admin.tab.thresholds'), icon: Thermometer },
    { id: 'costs', label: t('admin.tab.costs'), icon: Coins },
    { id: 'whatif', label: t('admin.tab.whatif'), icon: ShieldAlert },
    { id: 'announcements', label: t('admin.tab.announcements'), icon: Megaphone },
    { id: 'notify', label: t('admin.tab.notify'), icon: Webhook },
    { id: 'statusPage', label: t('admin.tab.statusPage'), icon: Globe },
    { id: 'prometheus', label: t('admin.tab.prometheus'), icon: Activity },
    { id: 'auditWeights', label: t('admin.tab.auditWeights'), icon: Scale },
    { id: 'influxdb', label: t('admin.tab.influxdb'), icon: Database },
    { id: 'audit', label: t('admin.tab.audit'), icon: ScrollText },
    { id: 'backup', label: t('admin.tab.backup'), icon: Archive },
    { id: 'health', label: t('admin.tab.health'), icon: HeartPulse },
  ] as const;
  const half = Math.ceil(tabs.length / 2);

  return (
    <div className="flex flex-col gap-4">
      <h1 className="text-lg font-semibold tracking-tight">{t('admin.title')}</h1>

      <div className="flex flex-col gap-1 self-center">
        {[tabs.slice(0, half), tabs.slice(half)].map((row, ri) => (
          <div key={ri} className="flex flex-wrap gap-1 rounded-xl border bg-card p-1">
            {row.map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                type="button"
                onClick={() => setTab(id)}
                className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                  tab === id ? 'bg-primary/10 text-primary' : 'text-muted-foreground hover:bg-secondary hover:text-foreground'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                {label}
              </button>
            ))}
          </div>
        ))}
      </div>

      {error && (
        <p role="alert" className="rounded-lg border border-crit/30 bg-crit/10 px-3 py-2 text-xs text-crit">
          {error}
        </p>
      )}

      {!state ? (
        <div className="rounded-xl border border-dashed px-4 py-10 text-center text-xs text-muted-foreground">…</div>
      ) : tab === 'catalog' ? (
        <ModuleCatalog
          modules={state.modules}
          plugins={registry.list()}
          onDone={() => void load()}
        />
      ) : tab === 'servers' ? (
        // Plan 73 — CRUD clusters.json (endpoints PVE + PBS + topologie),
        // tokens write-only, application à chaud sans redémarrage.
        // Plan 74 (fusion) — éditeur .env write-only empilé sous la même
        // page (même pattern que l'onglet « Seuils »).
        <div className="space-y-6">
          <ServersAdmin />
          <EnvAdmin />
        </div>
      ) : tab === 'nsca' ? (
        <NscaConfig onDone={() => void load()} />
      ) : tab === 'thresholds' ? (
        // Seuils (lot 4e — entrée unique) : capteurs personnalisés + usage /
        // surallocation (overcommit.json) — deux sections autonomes empilées,
        // chacune avec son titre, son chargement et son bouton Enregistrer.
        <div className="space-y-6">
          <SensorThresholds onDone={() => void load()} />
          <OvercommitConfig />
        </div>
      ) : tab === 'costs' ? (
        // Taux chargeback/énergie (chargeback.json — lot 3 GitHub #51) — autonome.
        <ChargebackConfig />
      ) : tab === 'whatif' ? (
        // Criticité What-if / SPOF (whatif-criticality.json — E5 GitHub #52) — autonome.
        <WhatIfCriticality />
      ) : tab === 'announcements' ? (
        // Annonces in-app (bannières) — groupes depuis AdminState (ciblage).
        <Announcements groups={state.groups} />
      ) : tab === 'notify' ? (
        // Canaux webhook d'alarmes (piste A1) — autonome (chargement propre).
        <NotifyChannels />
      ) : tab === 'statusPage' ? (
        // Status page publique (piste H3 #58) — autonome (chargement propre).
        <StatusPageAdmin />
      ) : tab === 'prometheus' ? (
        // Export Prometheus (piste H1 #69) — autonome (chargement propre).
        <PrometheusAdmin />
      ) : tab === 'auditWeights' ? (
        // Poids des checks du score de configuration — autonome (chargement propre).
        <AuditWeights />
      ) : tab === 'influxdb' ? (
        // InfluxDB (lot 4d — entrée unique) : shards (GitHub #18) + sauvegardes
        // automatiques (chantier 31 lot 4a) — deux sections autonomes empilées,
        // chacune avec son titre, son chargement et son bouton Enregistrer.
        <div className="space-y-6">
          <InfluxShards onDone={() => void load()} />
          <InfluxBackup onDone={() => void load()} />
        </div>
      ) : tab === 'groups' ? (
        // Les groupes autorisent des FAMILLES entières (pas des versions) —
        // une entrée par famille (id + nom) pour l'affichage lisible.
        <GroupManager
          groups={state.groups}
          users={state.users}
          modules={[
            ...new Map(
              state.modules.map((m) => {
                const family = parsePluginVersion(m.id).family;
                return [family, { id: family, name: m.name }];
              }),
            ).values(),
          ]}
          onDone={() => void load()}
        />
      ) : tab === 'audit' ? (
        // Journal d'audit : autonome (chargement propre), ne dépend pas de AdminState.
        <AuditLog />
      ) : tab === 'backup' ? (
        // Sauvegarde : autonome (export/import), ne dépend pas de AdminState.
        <BackupManager />
      ) : tab === 'health' ? (
        // Pénalité « Backup » du Health Score (health.json section `backup`,
        // plan 28) — autonome (chargement propre), comme thresholds.
        <HealthBackupConfig />
      ) : (
        <UserManager users={state.users} groups={state.groups} onDone={() => void load()} />
      )}
    </div>
  );
}
