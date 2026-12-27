import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { attributeDriftTask, type DriftEvent } from '@prox4u/shared';
import { fetchConfigDriftEvents, fetchTasks, type TaskRow } from '../../../core/api/apiClient';
import { Badge } from '../../../components/ui/badge';
import { Input, Select } from '../../../components/ui/input';
import { Skeleton } from '../../../components/ui/skeleton';

/**
 * DRF-E1 (plan 52 — spec 11 §E-1) — onglet « Historique » de la page /drift :
 * journal des ÉVÉNEMENTS de dérive (`GET /api/config-drift/events` — borné,
 * tri DESC) :
 * - `appeared` / `resolved` — émis par le tick poller (delta du journal) ;
 * - `accepted` — émis par la route d'acceptation (double écriture avec le
 *   journal d'acceptations legacy, auteur + commentaire).
 *
 * Filtres : cluster, type, période (24 h / 7 j / 30 j / tout), chemin
 * (sous-chaîne — appliquée sur Entrée).
 *
 * **Attribution « Probablement »** (D7) sur les lignes `appeared` : tâche PVE
 * corrélée (type ∈ table shared `TASK_TYPES_BY_CATEGORY`, fenêtre ±5 min
 * autour de l'observation, `id` == vmid pour `vm`) — `attributeDriftTask`
 * (shared, pur). C'est une CORRéLATION, PAS une preuve (spec E1 — la mention
 * est affichée). Les tâches sont fetchées par cluster concerné (fenêtre
 * choisie selon l'âge de l'événement — plafond API 500 tâches) ; sans tâche
 * corrélée → aucune ligne (jamais de faux coupable).
 */

type RangeKey = '24h' | '7d' | '30d' | 'all';
const RANGE_MS: Record<Exclude<RangeKey, 'all'>, number> = {
  '24h': 24 * 3_600_000,
  '7d': 7 * 24 * 3_600_000,
  '30d': 30 * 24 * 3_600_000,
};

const TYPE_TONE: Record<'appeared' | 'resolved' | 'accepted', 'warn' | 'ok' | 'primary'> = {
  appeared: 'warn',
  resolved: 'ok',
  accepted: 'primary',
};

const OP_GLYPH: Record<string, string> = { added: '+', removed: '−', changed: '~', moved: '⇄' };
const TASK_WINDOW_ORDER = ['1h', '24h', '7d', '30d'] as const;
type TaskWindow = (typeof TASK_WINDOW_ORDER)[number];

/** Fenêtre de tâches la plus petite couvrant l'âge de l'événement (plafond API 500). */
function windowFor(ageMs: number): TaskWindow {
  if (ageMs <= 3_600_000) return '1h';
  if (ageMs <= 86_400_000) return '24h';
  if (ageMs <= 7 * 86_400_000) return '7d';
  return '30d';
}

function fmtDateTime(t: number): string {
  try {
    return new Date(t).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' });
  } catch {
    return '—';
  }
}

export function HistoryBody({ endpoints }: { endpoints: Array<{ id: string; name: string }> }) {
  const { t } = useTranslation();
  // Filtres locaux (vue éphémère — le partage d'URL vit dans ?tab/?ep/?model).
  const [epFilter, setEpFilter] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  const [range, setRange] = useState<RangeKey>('7d');
  const [qText, setQText] = useState('');
  const [q, setQ] = useState('');

  const [events, setEvents] = useState<DriftEvent[] | null>(null);
  const [loading, setLoading] = useState(true);

  // Chargement du journal (borné 500 — plafond de l'API).
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    const to = Date.now();
    const from = range === 'all' ? undefined : to - RANGE_MS[range];
    fetchConfigDriftEvents({
      endpoint: epFilter || undefined,
      type: typeFilter === 'appeared' || typeFilter === 'resolved' || typeFilter === 'accepted' ? typeFilter : undefined,
      from,
      to,
      q: q || undefined,
      limit: 500,
    })
      .then((r) => {
        if (!cancelled) setEvents(r.events);
      })
      .catch((err) => {
        console.warn('chargement du journal de dérive en échec', err);
        if (!cancelled) setEvents([]);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [epFilter, typeFilter, range, q]);

  // --- Attribution « Probablement » (D7) : tâches PVE par cluster concerné.
  const [attrTasks, setAttrTasks] = useState<Record<string, TaskRow[]>>({});
  useEffect(() => {
    const appeared = (events ?? []).filter((e) => e.type === 'appeared');
    if (appeared.length === 0) {
      setAttrTasks({});
      return;
    }
    const now = Date.now();
    const need = new Map<string, TaskWindow>();
    for (const e of appeared) {
      const w = windowFor(now - e.t);
      const prev = need.get(e.endpointId);
      if (prev == null || TASK_WINDOW_ORDER.indexOf(w) > TASK_WINDOW_ORDER.indexOf(prev)) need.set(e.endpointId, w);
    }
    let cancelled = false;
    void Promise.allSettled(
      [...need.entries()].map(([ep, w]) => fetchTasks(ep, w).then((r) => [ep, r.tasks] as const)),
    ).then((settled) => {
      if (cancelled) return;
      const m: Record<string, TaskRow[]> = {};
      for (const r of settled) if (r.status === 'fulfilled') m[r.value[0]] = r.value[1];
      setAttrTasks(m);
    });
    return () => {
      cancelled = true;
    };
  }, [events]);

  // Attribution par index d'événement (pur — shared attributeDriftTask).
  const attributions = useMemo(() => {
    const m = new Map<number, { user: string; type: string; endtimeSec: number }>();
    (events ?? []).forEach((e, i) => {
      if (e.type !== 'appeared') return;
      const a = attributeDriftTask(
        { path: e.path, category: e.category, firstSeenAt: e.t, lastSeenAt: e.t },
        attrTasks[e.endpointId] ?? [],
      );
      if (a != null) m.set(i, a);
    });
    return m;
  }, [events, attrTasks]);

  const nameOf = (id: string) => endpoints.find((e) => e.id === id)?.name ?? id;

  return (
    <div className="space-y-3">
      {/* Filtres : cluster / type / période / chemin (Entrée). */}
      <div className="flex flex-wrap items-end gap-2">
        <Select value={epFilter} onChange={(e) => setEpFilter(e.target.value)} className="h-8 w-auto text-xs" aria-label={t('drift.clusters.title')}>
          <option value="">{t('drift.clusters.title')}</option>
          {endpoints.map((e) => (
            <option key={e.id} value={e.id}>
              {e.name}
            </option>
          ))}
        </Select>
        <Select value={typeFilter} onChange={(e) => setTypeFilter(e.target.value)} className="h-8 w-auto text-xs" aria-label={t('drift.history.col.type')}>
          <option value="">{t('drift.history.type.all')}</option>
          <option value="appeared">{t('drift.history.type.appeared')}</option>
          <option value="resolved">{t('drift.history.type.resolved')}</option>
          <option value="accepted">{t('drift.history.type.accepted')}</option>
        </Select>
        <Select value={range} onChange={(e) => setRange(e.target.value as RangeKey)} className="h-8 w-auto text-xs" aria-label="période">
          <option value="24h">{t('drift.history.range24h')}</option>
          <option value="7d">{t('drift.history.range7d')}</option>
          <option value="30d">{t('drift.history.range30d')}</option>
          <option value="all">{t('drift.history.rangeAll')}</option>
        </Select>
        <Input
          value={qText}
          onChange={(e) => setQText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') setQ(qText.trim());
          }}
          onBlur={() => setQ(qText.trim())}
          placeholder={t('drift.history.objectPlaceholder')}
          className="h-8 w-56 font-mono text-xs"
        />
      </div>

      {loading && events == null && <Skeleton className="h-32 w-full" />}

      {events != null && events.length === 0 && (
        <div className="rounded-xl border p-4 text-center text-xs text-muted-foreground">{t('drift.history.empty')}</div>
      )}

      {events != null && events.length > 0 && (
        <div className="overflow-x-auto rounded-xl border">
          <table className="w-full text-left text-xs">
            <thead className="border-b text-muted-foreground">
              <tr>
                <th className="px-3 py-2 font-medium">{t('drift.history.col.time')}</th>
                <th className="px-3 py-2 font-medium">{t('drift.history.col.type')}</th>
                <th className="px-3 py-2 font-medium">{t('drift.clusters.cluster')}</th>
                <th className="px-3 py-2 font-medium">{t('drift.history.col.diff')}</th>
                <th className="px-3 py-2 font-medium">{t('drift.history.col.detail')}</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {events.map((e, i) => {
                const attr = attributions.get(i);
                return (
                  <tr key={`${e.t}-${e.type}-${e.path}-${i}`}>
                    <td className="whitespace-nowrap px-3 py-1.5 tabular-nums text-muted-foreground">{fmtDateTime(e.t)}</td>
                    <td className="px-3 py-1.5">
                      <Badge tone={TYPE_TONE[e.type]} className="text-[10px]">
                        {t(`drift.history.type.${e.type}`)}
                      </Badge>
                    </td>
                    <td className="whitespace-nowrap px-3 py-1.5">{nameOf(e.endpointId)}</td>
                    <td className="max-w-96 px-3 py-1.5">
                      <span className="font-mono" title={e.path}>
                        <span className="mr-1 text-muted-foreground">{OP_GLYPH[e.op ?? 'changed'] ?? ''}</span>
                        {e.path}
                      </span>
                      {(e.before != null && e.before !== '') || (e.after != null && e.after !== '') ? (
                        <span className="ml-2 truncate font-mono text-[10px] text-muted-foreground" title={`${e.before ?? ''} → ${e.after ?? ''}`}>
                          {e.before === '' || e.before == null ? '—' : e.before} → {e.after === '' || e.after == null ? '—' : e.after}
                        </span>
                      ) : null}
                    </td>
                    <td className="max-w-72 px-3 py-1.5">
                      {e.type === 'accepted' && (
                        <span className="text-muted-foreground" title={e.comment ?? undefined}>
                          {t('drift.history.by', { user: e.author ?? '?' })}
                          {e.comment ? <span className="italic"> « {e.comment} »</span> : null}
                        </span>
                      )}
                      {e.type === 'appeared' && attr != null && (
                        <span
                          className="text-muted-foreground"
                          title={t('drift.history.attributionHint')}
                        >
                          {t('drift.history.attribution', {
                            user: attr.user,
                            type: attr.type,
                            time: fmtDateTime(attr.endtimeSec * 1000),
                          })}
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <p className="text-[11px] leading-relaxed text-muted-foreground">
        {t('drift.history.hint')} {t('drift.history.attributionHint')}
      </p>
    </div>
  );
}