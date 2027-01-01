import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useParams } from 'react-router-dom';
import type { AlarmGroup, AlarmRule, CentreonPoller, MetricId } from '@prox4u/shared';
import { Card, CardContent } from '../../../components/ui/card';
import { Skeleton } from '../../../components/ui/skeleton';
import { alarmsApi, buildClusterTarget, buildNodeTarget, type AlarmTargets } from '../lib/nsca-api';
import type { MetricIdList } from '../lib/types';
import { RuleForm, type RuleFormValues } from '../components/rule-form';

/**
 * Édition d'une règle existante (même formulaire que la création). La
 * modification ne re-provisionne pas Centreon : le bouton « Reprovisionner »
 * du tableau (Page 2) relance la création CLAPI/REST si besoin.
 */
export function EditRulePage() {
  const { t } = useTranslation();
  const { id } = useParams<{ id: string }>();
  const [rule, setRule] = useState<AlarmRule | null>(null);
  const [targets, setTargets] = useState<AlarmTargets | null>(null);
  // ALM-F (plan 57 F2) — groupes (GET /api/alarms) pour le sélecteur du form.
  const [groups, setGroups] = useState<AlarmGroup[]>([]);
  const [pollers, setPollers] = useState<CentreonPoller[]>([]);
  const [metrics, setMetrics] = useState<{ vm: MetricIdList; node: MetricIdList; cluster: MetricIdList; influx: MetricIdList; pbs: MetricIdList; group: MetricIdList }>({ vm: [], node: [], cluster: [], influx: [], pbs: [], group: [] });
  // Édition réservée (guard serveur) : admin OU membres ALARM_ACTION_GROUPS.
  // Drapeau `canManage` de GET /api/alarms — accès direct par URL sans droit → encart.
  const [canManage, setCanManage] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [list, tgt] = await Promise.all([alarmsApi.list(), alarmsApi.targets()]);
      setPollers(list.pollers);
      setMetrics({ vm: list.metrics.vm, node: list.metrics.node, cluster: list.metrics.cluster ?? [], influx: list.metrics.influx ?? [], pbs: list.metrics.pbs ?? [], group: list.metrics.group ?? [] });
      setCanManage(list.canManage);
      setGroups(list.groups ?? []);
      setTargets(tgt);
      setRule(list.rules.find((r) => r.id === id) ?? null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => { void load(); }, [load]);

  const mappingHost = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of targets?.mappings ?? []) map.set(m.key, m.host);
    return (endpointId: string, vmid: number) => map.get(`${endpointId}/${vmid}`);
  }, [targets]);

  async function onSubmit(values: RuleFormValues) {
    const recoveryThreshold = values.recoveryThreshold.trim() === '' ? null : Number(values.recoveryThreshold);
    // ALM-E (plan 47) — palier WARNING : null = dégagement (repli mono-niveau).
    const warnThreshold = values.warnThreshold.trim() === '' ? null : Number(values.warnThreshold);
    await alarmsApi.update(id!, {
      name: values.name.trim(),
      target: values.kind === 'vm'
        ? { kind: 'vm', endpointId: values.endpointId, vmid: values.vmid ?? undefined, label: targets?.vms.find((v) => v.vmid === values.vmid)?.name ?? '' }
        : values.kind === 'node'
          ? buildNodeTarget(values)
          : // INF-G (plan 56) — cible InfluxDB : endpointId non requis.
            values.kind === 'influx'
            ? { kind: 'influx', endpointId: '', label: values.name.trim() || 'InfluxDB' }
            : // 6.2 BKP-A (plan 57) — cible PBS : identité serverId seul.
              values.kind === 'pbs'
              ? { kind: 'pbs', endpointId: '', serverId: values.serverId, label: values.name.trim() || values.serverId }
              : // 6.1 ALM-F (plan 57 F2) — cible groupe : groupId seul.
                values.kind === 'group'
                ? { kind: 'group', endpointId: '', groupId: values.groupId, label: values.name.trim() || values.groupId }
                : buildClusterTarget({
                    endpointId: values.endpointId,
                    label: targets?.clusters.find((c) => c.endpointId === values.endpointId)?.name ?? values.endpointId,
                    metric: values.metric,
                    clusterId: values.clusterId,
                    pool: values.pool,
                  }),
      metric: values.metric as MetricId,
      operator: values.operator,
      threshold: Number(values.threshold),
      // ALM-E (plan 47) — palier WARNING (null = dégagement, mono-niveau).
      warnThreshold,
      recoveryThreshold,
      confirmSeconds: Math.round(Number(values.confirmMinutes) * 60),
      suppressSeconds: Math.round(Number(values.suppressMinutes) * 60),
      severity: values.severity,
      pollerId: values.pollerId,
      centreonHost: values.centreonHost.trim(),
      centreonService: values.centreonService.trim(),
      messageTemplate: values.messageTemplate,
      active: values.active,
      notifyChannels: values.notifyChannels,
      // R4 (ALM-B.1) — « pas de donnée » (minutes → secondes, borné serveur).
      noDataSeconds: Math.round(Number(values.noDataMinutes) * 60),
      noDataState: values.noDataState,
    });
    window.location.assign('/alarms');
  }

  if (error) {
    return <div className="rounded-xl border border-crit/40 bg-crit/10 p-3 text-sm text-crit">{t('alarm.error', { msg: error })}</div>;
  }
  if (loading) {
    return (
      <div className="space-y-2 rounded-xl border p-4">
        <Skeleton className="h-8 w-full" />
        <Skeleton className="h-8 w-full" />
      </div>
    );
  }
  if (!rule) {
    return (
      <div className="space-y-3">
        <p className="text-sm text-muted-foreground">{t('alarm.error', { msg: 'inconnue' })}</p>
        <Link to="/alarms" className="inline-flex h-8 items-center rounded-lg bg-primary px-3 text-xs font-medium text-primary-foreground">{t('alarm.rules')}</Link>
      </div>
    );
  }
  // Accès direct sans droit de gestion (admin OU groupe ALARM_ACTION_GROUPS) :
  // encart explicite au lieu du formulaire (le guard serveur renverrait 403).
  if (!canManage) {
    return (
      <div className="space-y-3">
        <h1 className="text-lg font-semibold tracking-tight">{t('alarm.form.editTitle')} — {rule.name}</h1>
        <div className="rounded-xl border border-warn/40 bg-warn/10 p-3 text-sm text-warn">{t('alarm.manageOnly')}</div>
        <Link to="/alarms" className="inline-flex h-8 items-center rounded-lg bg-primary px-3 text-xs font-medium text-primary-foreground hover:bg-primary/90">{t('alarm.rules')}</Link>
      </div>
    );
  }
  return (
    <div className="space-y-4">
      <h1 className="text-lg font-semibold tracking-tight">{t('alarm.form.editTitle')} — {rule.name}</h1>
      <Card>
        <CardContent className="pt-4">
          <RuleForm
            vms={targets?.vms ?? []}
            nodes={targets?.nodes ?? []}
            clusters={targets?.clusters ?? []}
            pollers={pollers}
            mappingHost={mappingHost}
            initial={rule}
            metricsVm={metrics.vm}
            metricsNode={metrics.node}
            metricsCluster={metrics.cluster}
            metricsInflux={metrics.influx}
              metricsPbs={metrics.pbs}
              metricsGroup={metrics.group}
              groups={groups}
              pbsServers={targets?.pbs ?? []}
            sensorTargets={targets?.sensors ?? null}
            onSubmit={onSubmit}
            onCancel={() => window.location.assign('/alarms')}
            submitLabel={t('alarm.form.update')}
          />
        </CardContent>
      </Card>
    </div>
  );
}
