import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { TaskRow } from '../../../core/api/apiClient';

/**
 * Carte « Backups — dernières 24 h » (plan 27 OVW-B, widget `backup-night`,
 * 6×3) : tâches vzdump des dernières 24 h — réussis / échoués / en cours +
 * liste des échecs (VM, cluster, nœud, message). **Aucun appel en plus** :
 * consomme les tâches PVE déjà chargées par `useTasks` (fenêtre 24 h, tick
 * 60 s) — décision source chantier B.
 *
 * Échec = tâche terminée (`endtime` renseigné) avec statut ≠ 'OK' (message
 * brut PVE). En cours = `endtime` null.
 */
export function BackupNightBody({
  data,
  loading,
  epNames,
}: {
  data: { tasks: TaskRow[] } | null;
  loading: boolean;
  /** endpointId → nom d'endpoint (libellé cluster de la liste d'échecs). */
  epNames: Record<string, string>;
}) {
  const { t } = useTranslation();

  const { ok, failed, running, failures } = useMemo(() => {
    const vz = (data?.tasks ?? []).filter((task) => task.type === 'vzdump');
    let okCount = 0;
    let runningCount = 0;
    const failList: TaskRow[] = [];
    for (const task of vz) {
      if (task.endtime == null) runningCount += 1;
      else if (task.status === 'OK') okCount += 1;
      else failList.push(task);
    }
    // Échecs les plus récents d'abord.
    failList.sort((a, b) => (b.endtime ?? b.starttime) - (a.endtime ?? a.starttime));
    return { ok: okCount, failed: failList.length, running: runningCount, failures: failList.slice(0, 6) };
  }, [data]);

  if (loading && data === null) {
    return <p className="p-3 text-sm text-muted-foreground">…</p>;
  }

  const tiles: Array<{ label: string; value: number; cls: string }> = [
    { label: t('overview.backup.night.ok'), value: ok, cls: 'text-ok' },
    { label: t('overview.backup.night.failed'), value: failed, cls: failed > 0 ? 'text-crit' : '' },
    { label: t('overview.backup.night.running'), value: running, cls: '' },
  ];

  return (
    <div className="flex h-full flex-col gap-1.5 overflow-y-auto p-3">
      <div className="grid shrink-0 grid-cols-3 gap-1.5">
        {tiles.map((tile) => (
          <div key={tile.label} className="min-w-0 rounded-md border bg-muted/30 px-2 py-1 text-center">
            <div className={`text-lg font-bold tabular-nums ${tile.cls}`}>{tile.value}</div>
            <div className="truncate text-[10px] uppercase tracking-wide text-muted-foreground" title={tile.label}>
              {tile.label}
            </div>
          </div>
        ))}
      </div>
      {failures.length > 0 ? (
        <div className="min-h-0 flex-1">
          <div className="mb-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
            {t('overview.backup.night.failures')}
          </div>
          <ul className="space-y-1">
            {failures.map((task) => (
              <li key={task.upid} className="truncate rounded border border-crit/30 bg-crit/5 px-2 py-1 text-[11px]">
                <span className="font-medium text-crit">
                  {task.vmName ?? (task.vmid != null ? `VM ${task.vmid}` : task.node)}
                </span>
                <span className="text-muted-foreground">
                  {' '}· {epNames[task.endpointId] ?? task.endpointId} · {task.node} ·{' '}
                  {new Date((task.endtime ?? task.starttime) * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                </span>
                <div className="truncate text-muted-foreground" title={task.status}>
                  {task.status}
                </div>
              </li>
            ))}
          </ul>
        </div>
      ) : (
        ok + failed + running === 0 && (
          <p className="text-xs text-muted-foreground">{t('overview.backup.night.none')}</p>
        )
      )}
    </div>
  );
}