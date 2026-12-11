import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchTasks, type TasksResponse } from '../../../core/api/apiClient';
import { useMulti } from '../../../core/data/use-endpoint';
import { Button } from '../../../components/ui/button';
import { Card, CardContent } from '../../../components/ui/card';
import { VersionBadge } from '../../../components/ui/version-badge';
import { CircleDot, ListChecks, RefreshCw, Search, XCircle } from 'lucide-react';

const WINDOWS = ['1h', '24h', '7d', '30d'] as const;

/** Libellé d'un type de tâche PVE — repli sur le type brut si non traduit. */
export function taskTypeLabel(t: (key: string, opts?: Record<string, unknown>) => string, type: string): string {
  return t(`tasks.type.${type}`, { defaultValue: type });
}

function fmtTime(unixSec: number): string {
  return new Date(unixSec * 1000).toLocaleString(undefined, { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

/**
 * Task center PVE (C2, GitHub #53) : sélecteur endpoint (tous par défaut) +
 * fenêtre 1 h / 24 h / 7 j / 30 j, KPIs (total, en cours, échecs 24 h,
 * migrations), table filtrable (recherche locale type/vmid/nœud/VM) avec
 * badge statut (OK / en cours / échec + message brut PVE).
 */
export function TasksPage() {
  const { t } = useTranslation();
  // useMulti() + useMemo : la dérivation `?? []` DOIT vivre hors du sélecteur
  // zustand (nouvelle référence = boucle de rendu infinie — React #185).
  const multi = useMulti();
  const endpoints = useMemo(() => multi?.endpoints ?? [], [multi]);
  const [endpointId, setEndpointId] = useState('');
  const [windowKey, setWindowKey] = useState<string>('24h');
  const [data, setData] = useState<TasksResponse | null>(null);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setData(await fetchTasks(endpointId || undefined, windowKey));
    } catch (e) {
      setError((e as Error).message);
      setData(null);
    } finally {
      setLoading(false);
    }
  }, [endpointId, windowKey]);

  useEffect(() => {
    void load();
  }, [load]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (q === '') return data?.tasks ?? [];
    return (data?.tasks ?? []).filter((task) =>
      task.type.toLowerCase().includes(q) ||
      task.node.toLowerCase().includes(q) ||
      (task.vmName ?? '').toLowerCase().includes(q) ||
      String(task.vmid ?? '').includes(q) ||
      task.id.includes(q),
    );
  }, [data, search]);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-lg font-semibold tracking-tight">
            <ListChecks className="h-5 w-5" />
            {t('tasks.title')}
            <VersionBadge pluginId="task-center" />
          </h1>
          <p className="mt-1 max-w-3xl text-xs leading-relaxed text-muted-foreground">{t('tasks.hint')}</p>
        </div>
        <Button variant="outline" size="md" onClick={() => void load()} disabled={loading}>
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          {t('tasks.refresh')}
        </Button>
      </div>

      <Card>
        <CardContent className="grid grid-cols-1 gap-3 pt-4 sm:grid-cols-2">
          <div>
            <span className="text-xs text-muted-foreground">{t('tasks.endpoint')}</span>
            <select
              value={endpointId}
              onChange={(e) => setEndpointId(e.target.value)}
              className="mt-1 h-8 w-full rounded-lg border bg-background px-2 text-xs"
              aria-label={t('tasks.endpoint')}
            >
              <option value="">{t('tasks.allEndpoints')}</option>
              {endpoints.map((ep) => (
                <option key={ep.id} value={ep.id}>
                  {ep.name}
                </option>
              ))}
            </select>
          </div>
          <div>
            <span className="text-xs text-muted-foreground">{t('tasks.window')}</span>
            <div className="mt-1 flex gap-1">
              {WINDOWS.map((w) => (
                <button
                  key={w}
                  onClick={() => setWindowKey(w)}
                  className={`h-8 rounded-lg border px-3 text-xs ${windowKey === w ? 'border-primary/40 bg-primary/10' : 'bg-background'}`}
                >
                  {t(`tasks.window.${w}`)}
                </button>
              ))}
            </div>
          </div>
        </CardContent>
      </Card>

      {error && <div className="rounded-xl border border-crit/40 bg-crit/10 p-3 text-sm text-crit">{t('tasks.error', { msg: error })}</div>}

      {data && (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Kpi label={t('tasks.kpi.total')} value={String(data.summary.total)} icon={<ListChecks className="h-4 w-4 text-muted-foreground" />} />
            <Kpi label={t('tasks.kpi.running')} value={String(data.summary.running)} icon={<CircleDot className="h-4 w-4 text-muted-foreground" />} />
            <Kpi label={t('tasks.kpi.failed')} value={String(data.summary.failed24h)} icon={<XCircle className="h-4 w-4 text-muted-foreground" />} />
            <Kpi label={t('tasks.kpi.migrations')} value={String(data.summary.migrations)} icon={<ListChecks className="h-4 w-4 text-muted-foreground" />} />
          </div>

          <div className="relative">
            <Search className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t('tasks.search')}
              className="h-8 w-full rounded-lg border bg-background pl-8 pr-2 text-xs"
              aria-label={t('tasks.search')}
            />
          </div>

          <div className="overflow-x-auto rounded-xl border bg-card">
            <table className="w-full text-left text-xs">
              <thead className="border-b text-muted-foreground">
                <tr>
                  <th className="px-3 py-2 font-medium">{t('tasks.col.time')}</th>
                  <th className="px-3 py-2 font-medium">{t('tasks.col.type')}</th>
                  <th className="px-3 py-2 font-medium">{t('tasks.col.status')}</th>
                  <th className="px-3 py-2 font-medium">{t('tasks.col.node')}</th>
                  <th className="px-3 py-2 font-medium">{t('tasks.col.vm')}</th>
                  <th className="px-3 py-2 font-medium">{t('tasks.col.endpoint')}</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {filtered.map((task) => (
                  <tr key={task.upid}>
                    <td className="whitespace-nowrap px-3 py-1.5 tabular-nums text-muted-foreground">{fmtTime(task.starttime)}</td>
                    <td className="px-3 py-1.5 font-medium">{taskTypeLabel(t, task.type)}</td>
                    <td className="px-3 py-1.5">
                      {task.endtime == null ? (
                        <span className="inline-flex items-center rounded border border-primary/40 bg-primary/10 px-1.5 py-0.5 text-[10px] text-primary">
                          {t('tasks.status.running')}
                        </span>
                      ) : task.status === 'OK' ? (
                        <span className="inline-flex items-center rounded border border-ok/40 bg-ok/10 px-1.5 py-0.5 text-[10px] text-ok">
                          {t('tasks.status.ok')}
                        </span>
                      ) : (
                        <span
                          className="inline-flex max-w-[26rem] items-center truncate rounded border border-crit/40 bg-crit/10 px-1.5 py-0.5 text-[10px] text-crit"
                          title={task.status}
                        >
                          {task.status}
                        </span>
                      )}
                    </td>
                    <td className="px-3 py-1.5 text-muted-foreground">{task.node}</td>
                    <td className="px-3 py-1.5">
                      {task.vmName != null ? (
                        <>
                          {task.vmName} <span className="text-muted-foreground">({task.vmid})</span>
                        </>
                      ) : (
                        <span className="text-muted-foreground">{task.id !== '' ? task.id : '—'}</span>
                      )}
                    </td>
                    <td className="px-3 py-1.5 text-muted-foreground">{task.endpointId}</td>
                  </tr>
                ))}
                {filtered.length === 0 && (
                  <tr>
                    <td colSpan={6} className="px-3 py-3 text-center text-muted-foreground">
                      {t('tasks.empty')}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}

function Kpi({ label, value, icon }: { label: string; value: string; icon: React.ReactNode }) {
  return (
    <div className="rounded-xl border bg-card p-3">
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
        {icon}
        {label}
      </div>
      <div className="mt-1 text-lg font-semibold tabular-nums">{value}</div>
    </div>
  );
}