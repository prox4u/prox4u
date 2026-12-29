import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TimelineEvent } from '@prox4u/shared';
import { fetchTimeline } from '../../../core/api/apiClient';
import { Badge } from '../../../components/ui/badge';

/**
 * 62 OVW-E (plan 62) — lot ④ : carte « 10 derniers événements » de la Vue
 * d'ensemble (`/api/timeline`, kinds task/alarm/node/whatif — 24 h, fetch
 * interne échec silencieux) + lien `/timeline`. Gâtée par le module
 * `timeline` (spec `module: 'timeline'`).
 */

const KIND_TONE: Record<string, 'ok' | 'warn' | 'crit' | 'default'> = {
  task: 'default',
  alarm: 'crit',
  node: 'warn',
  whatif: 'crit',
};

function fmtTime(t: number): string {
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function TimelineRecentBody({ endpointIds }: { endpointIds: string[] }) {
  const { t } = useTranslation();
  const [events, setEvents] = useState<TimelineEvent[] | null>(null);

  useEffect(() => {
    let alive = true;
    // Kinds collectés côté serveur ; le filtre côté UI garde les 4 familles
    // « exploitation » (l'admin est exclu du widget — pas d'audit ici).
    void fetchTimeline({ kinds: 'task,alarm,node,whatif', limit: 10 })
      .then((r) => {
        if (alive) setEvents(r.events);
      })
      .catch(() => {
        if (alive) setEvents([]);
      });
    return () => {
      alive = false;
    };
  }, [endpointIds.length]);

  if (events == null) return <p className="p-3 text-sm text-muted-foreground">…</p>;
  if (events.length === 0) return <p className="p-3 text-sm text-muted-foreground">{t('timeline.recent.empty')}</p>;

  return (
    <div className="space-y-1 p-1">
      {events.map((e, i) => (
        <div key={`${e.t}-${i}`} className="flex items-center gap-2 text-[11px]">
          <span className="w-10 shrink-0 tabular-nums text-muted-foreground">{fmtTime(e.t)}</span>
          <Badge tone={KIND_TONE[e.kind] ?? 'default'} className="shrink-0 px-1.5 py-0 text-[10px]">
            {t(`timeline.kinds.${e.kind}`)}
          </Badge>
          <span className="min-w-0 flex-1 truncate text-muted-foreground" title={e.endpointId}>
            {describe(e, t)}
          </span>
        </div>
      ))}
      <p className="px-1 pt-1 text-[11px] text-muted-foreground">
        <a href="/timeline" className="hover:underline">
          {t('timeline.recent.link')}
        </a>
      </p>
    </div>
  );
}

/** Résumé compact par kind (miroir de la page Timeline — version courte). */
function describe(e: TimelineEvent, t: (k: string, o?: Record<string, unknown>) => string): string {
  if (e.kind === 'task') return `${e.taskType ?? '?'} — ${e.vmid != null ? t('timeline.recent.vm', { vmid: e.vmid }) : (e.node ?? '?')}`;
  if (e.kind === 'alarm') return `${e.ruleName ?? e.ruleId ?? '?'} → ${e.to ?? '?'}`;
  if (e.kind === 'node') return `${e.node ?? '?'} ${e.online ? t('timeline.ev.nodeOnline') : t('timeline.ev.nodeOffline')}`;
  if (e.kind === 'whatif') return t('timeline.ev.whatif', { vmid: e.vmid ?? '?', endpoint: e.endpointId });
  return e.kind;
}