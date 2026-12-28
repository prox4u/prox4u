import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { TimelineEvent } from '@prox4u/shared';
import { fetchTimeline } from '../../../core/api/apiClient';
import { cn } from '../../../lib/utils';

/**
 * 58a VMS-E E2 (plan 58) — onglet « Historique » du détail VM : événements de
 * la timeline UNIFIÉS pour la VM (tâches PVE vzdump/qmstart/migrate…, alarmes,
 * flips nœud, dérives, actions admin) — `/api/timeline?endpoint=&vmid=` (le
 * store timeline fusionne déjà les tâches). Tri récent d'abord ; lien vers la
 * timeline complète.
 */
export function VmHistoryTab({ endpointId, vmid }: { endpointId: string; vmid: number }) {
  const { t } = useTranslation();
  const [events, setEvents] = useState<TimelineEvent[] | null>(null);

  useEffect(() => {
    let on = true;
    fetchTimeline({ endpoint: endpointId, vmid: String(vmid), limit: 100 })
      .then((r) => {
        if (on) setEvents(r.events);
      })
      .catch(() => {
        if (on) setEvents([]);
      });
    return () => {
      on = false;
    };
  }, [endpointId, vmid]);

  function label(e: TimelineEvent): string {
    switch (e.kind) {
      case 'task':
        return `${e.taskType ?? '?'} · ${e.taskStatus ?? ''}`;
      case 'alarm':
        return `${e.ruleName ?? e.metric ?? '?'} · ${e.from ?? '?'} → ${e.to ?? '?'}`;
      case 'node':
        return e.online ? t('vm.history.nodeUp') : t('vm.history.nodeDown');
      case 'drift':
        return `${t('vm.history.drift')} · ${e.driftPath ?? ''} (${e.driftEvent === 'appeared' ? t('vm.history.driftAppeared') : t('vm.history.driftResolved')})`;
      default:
        return e.action ?? '?';
    }
  }

  if (events == null) {
    return <div className="py-6 text-center text-xs text-muted-foreground">{t('vm.detail.configLoading')}</div>;
  }
  if (events.length === 0) {
    return <div className="py-6 text-center text-xs text-muted-foreground">{t('vm.history.none')}</div>;
  }

  return (
    <div className="space-y-1.5">
      {events.map((e, i) => (
        <div key={`${e.t}-${i}`} className="rounded-lg border px-2.5 py-1.5 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="min-w-0 truncate font-medium">{label(e)}</span>
            <span className="shrink-0 tabular-nums text-muted-foreground">
              {new Date(e.t).toLocaleString()}
            </span>
          </div>
          <div className="mt-0.5 flex gap-2 text-[11px] text-muted-foreground">
            <span
              className={cn(
                'rounded px-1',
                e.kind === 'alarm' && e.to === 'crit' && 'text-crit',
                e.kind === 'alarm' && e.to === 'warn' && 'text-warn',
              )}
            >
              {e.kind}
            </span>
            {e.node && <span>{e.node}</span>}
          </div>
        </div>
      ))}
      <Link to="/timeline" className="block text-center text-[11px] text-primary hover:underline">
        {t('vm.history.linkTimeline')}
      </Link>
    </div>
  );
}