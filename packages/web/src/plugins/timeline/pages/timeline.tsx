import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TimelineEvent, TimelineKind, TimelineResponse } from '@prox4u/shared';
import { fetchTimeline } from '../../../core/api/apiClient';
import { useMulti } from '../../../core/data/use-endpoint';
import { Button } from '../../../components/ui/button';
import { Card, CardContent } from '../../../components/ui/card';
import { Input } from '../../../components/ui/input';
import { Skeleton } from '../../../components/ui/skeleton';
import { VersionBadge } from '../../../components/ui/version-badge';
import { ClipboardList, FileDiff, Link2, RefreshCw, Server, ShieldCheck, ShieldAlert, Siren } from 'lucide-react';

type RangeKey = '24h' | '7d' | '30d';
const RANGE_MS: Record<RangeKey, number> = { '24h': 24 * 3_600_000, '7d': 7 * 24 * 3_600_000, '30d': 30 * 24 * 3_600_000 };
const PAGE_SIZE = 200;

/** Icône + couleur par kind. DRF-E1 (plan 52) : `drift` add-only (écarts CRITIQUES). */
const KIND_ICON: Record<TimelineKind, typeof ClipboardList> = {
  task: ClipboardList,
  alarm: Siren,
  node: Server,
  admin: ShieldCheck,
  drift: FileDiff,
  // 61 WIF-F2 (plan 61) — perte de protection d'une VM critique.
  whatif: ShieldAlert,
};

function kindTone(e: TimelineEvent): 'ok' | 'warn' | 'crit' | 'default' {
  if (e.kind === 'alarm') return e.to === 'ok' ? 'ok' : e.to === 'crit' ? 'crit' : 'warn';
  if (e.kind === 'node') return e.online ? 'ok' : 'crit';
  // DRF-E1 (D8) — dérive : écart apparu = critique, résolu = récupéré.
  if (e.kind === 'drift') return e.driftEvent === 'resolved' ? 'ok' : 'crit';
  // 61 WIF-F2 — VM critique sans protection = critique.
  if (e.kind === 'whatif') return 'crit';
  if (e.kind === 'task') {
    if (e.taskRunning) return 'default';
    return e.taskStatus === 'OK' ? 'ok' : 'crit';
  }
  return 'default'; // admin
}

const TONE_CLASS: Record<string, string> = {
  ok: 'text-ok',
  warn: 'text-warn',
  crit: 'text-crit',
  default: 'text-muted-foreground',
};

/** Résumé lisible d'un événement (i18n). */
function summarize(e: TimelineEvent, t: (k: string, o?: Record<string, unknown>) => string): string {
  if (e.kind === 'task') {
    const target = e.vmid != null ? t('timeline.ev.taskVm', { vmid: e.vmid }) : e.node ? t('timeline.ev.taskNode', { node: e.node }) : '—';
    const status = e.taskRunning ? t('timeline.ev.statusRunning') : e.taskStatus === 'OK' ? t('timeline.ev.statusOk') : (e.taskStatus ?? '?');
    return t('timeline.ev.task', { type: e.taskType ?? '?', target, status });
  }
  if (e.kind === 'alarm') {
    return t('timeline.ev.alarm', {
      rule: e.ruleName ?? e.ruleId ?? '?',
      metric: e.metric ?? '?',
      from: e.from ?? '?',
      to: e.to ?? '?',
      value: e.value ?? '?',
      threshold: e.threshold ?? '?',
    });
  }
  if (e.kind === 'node') {
    return t('timeline.ev.node', {
      node: e.node ?? '?',
      endpoint: e.endpointId,
      state: e.online ? t('timeline.ev.nodeOnline') : t('timeline.ev.nodeOffline'),
    });
  }
  // DRF-E1 (plan 52 — D8) — écart de configuration CRITIQUE apparu/résolu.
  if (e.kind === 'drift') {
    return t('timeline.ev.drift', {
      path: e.driftPath ?? '?',
      state: e.driftEvent === 'resolved' ? t('timeline.ev.driftResolved') : t('timeline.ev.driftAppeared'),
    });
  }
  // 61 WIF-F2 (plan 61) — VM critique vient de perdre sa protection.
  if (e.kind === 'whatif') {
    return t('timeline.ev.whatif', { vmid: e.vmid ?? '?', endpoint: e.endpointId });
  }
  return t('timeline.ev.admin', { actor: e.actor ?? '?', action: e.action ?? '?' }) + (e.target ? t('timeline.ev.adminTarget', { target: e.target }) : '');
}

function fmtTime(t: number): string {
  const d = new Date(t);
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  return sameDay
    ? d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    : d.toLocaleString(undefined, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

/**
 * Timeline unifiée (piste C1, GitHub #49) — flight recorder : tâches PVE,
 * transitions d'alarmes, up/down nœuds, audit admin (admin uniquement).
 * Filtres endpoint/nœud/VMID/kinds/période + « charger plus » + badge
 * corrélation ±10 min.
 */
export function TimelinePage() {
  const { t } = useTranslation();
  const [data, setData] = useState<TimelineResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [endpointId, setEndpointId] = useState('');
  const [node, setNode] = useState('');
  const [vmid, setVmid] = useState('');
  const [kinds, setKinds] = useState<TimelineKind[]>([]);
  const [range, setRange] = useState<RangeKey>('24h');
  // Liste des endpoints (snapshot WS poussé toutes les 5 s — même source que
  // le menu). `useMulti()` + useMemo : la dérivation `?? []` DOIT vivre hors du
  // sélecteur zustand (nouvelle référence à chaque appel = boucle de rendu
  // infinie — React #185), cf. pattern topbar.tsx.
  const multi = useMulti();
  const endpoints = useMemo(() => multi?.endpoints ?? [], [multi]);

  const load = useCallback(
    async (offset: number) => {
      setLoading(true);
      setError(null);
      try {
        const res = await fetchTimeline({
          ...(endpointId ? { endpoint: endpointId } : {}),
          ...(node.trim() ? { node: node.trim() } : {}),
          ...(vmid.trim() ? { vmid: vmid.trim() } : {}),
          ...(kinds.length > 0 ? { kinds: kinds.join(',') } : {}),
          from: Date.now() - RANGE_MS[range],
          to: Date.now(),
          limit: PAGE_SIZE,
          offset,
        });
        setData((prev) => (offset === 0 ? res : prev ? { ...res, events: [...prev.events, ...res.events] } : res));
      } catch (e) {
        setError((e as Error).message);
      } finally {
        setLoading(false);
      }
    },
    [endpointId, node, vmid, kinds, range],
  );

  // Rechargement à chaque changement de filtre (offset 0).
  useEffect(() => {
    void load(0);
  }, [load]);

  const events = data?.events ?? [];
  const total = data?.total ?? 0;
  const allKinds: TimelineKind[] = useMemo(
    // DRF-E1 (plan 52) : `drift` toujours visible (événements stockés — pas
    // réservés admin comme `admin`).
    () => (data?.adminVisible ? ['task', 'alarm', 'node', 'admin', 'drift', 'whatif'] : ['task', 'alarm', 'node', 'drift', 'whatif']),
    [data?.adminVisible],
  );

  const toggleKind = (k: TimelineKind) => setKinds((cur) => (cur.includes(k) ? cur.filter((x) => x !== k) : [...cur, k]));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-lg font-semibold tracking-tight">
            {t('timeline.title')}
            <VersionBadge pluginId="timeline" />
          </h1>
          <p className="mt-1 max-w-3xl text-xs leading-relaxed text-muted-foreground">{t('timeline.hint')}</p>
        </div>
        <Button variant="outline" size="md" onClick={() => void load(0)} disabled={loading}>
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          {t('timeline.refresh')}
        </Button>
      </div>

      <Card>
        <CardContent className="grid grid-cols-1 gap-3 pt-4 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <label className="text-xs text-muted-foreground" htmlFor="tl-endpoint">{t('timeline.filter.endpoint')}</label>
            <select id="tl-endpoint" value={endpointId} onChange={(e) => setEndpointId(e.target.value)} className="mt-1 h-8 w-full rounded-lg border bg-background px-2 text-xs">
              <option value="">{t('timeline.filter.endpointAll')}</option>
              {endpoints.map((ep) => (
                <option key={ep.id} value={ep.id}>
                  {ep.name}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="text-xs text-muted-foreground" htmlFor="tl-node">{t('timeline.filter.node')}</label>
            <Input id="tl-node" value={node} onChange={(e) => setNode(e.target.value)} className="mt-1 h-8 text-xs" />
          </div>
          <div>
            <label className="text-xs text-muted-foreground" htmlFor="tl-vmid">{t('timeline.filter.vmid')}</label>
            <Input id="tl-vmid" value={vmid} onChange={(e) => setVmid(e.target.value)} className="mt-1 h-8 text-xs" placeholder="101" inputMode="numeric" />
          </div>
          <div>
            <span className="text-xs text-muted-foreground">{t('timeline.range')}</span>
            <div className="mt-1 flex gap-1">
              {(Object.keys(RANGE_MS) as RangeKey[]).map((r) => (
                <button key={r} onClick={() => setRange(r)} className={`h-8 rounded-lg border px-2 text-xs ${range === r ? 'border-primary bg-primary/10 font-medium' : 'bg-background'}`}>
                  {t(`timeline.range.${r}`)}
                </button>
              ))}
            </div>
          </div>
        </CardContent>
      </Card>

      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-muted-foreground">{t('timeline.kinds')} :</span>
        {allKinds.map((k) => {
          const Icon = KIND_ICON[k];
          const active = kinds.length === 0 || kinds.includes(k);
          return (
            <button
              key={k}
              onClick={() => toggleKind(k)}
              className={`flex h-7 items-center gap-1 rounded-full border px-2 text-xs ${
                kinds.length === 0
                  ? 'border-transparent bg-secondary text-secondary-foreground'
                  : active
                    ? 'border-primary/40 bg-primary/10'
                    : 'bg-background opacity-50'
              }`}
            >
              <Icon className="h-3 w-3" />
              {t(`timeline.kinds.${k}`)}
            </button>
          );
        })}
        <span className="ml-auto text-xs tabular-nums text-muted-foreground">{t('timeline.count', { n: total })}</span>
      </div>

      {error && <div className="rounded-xl border border-crit/40 bg-crit/10 p-3 text-sm text-crit">{t('timeline.error', { msg: error })}</div>}

      {loading && events.length === 0 ? (
        <div className="space-y-2 rounded-xl border p-4">
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-full" />
        </div>
      ) : events.length === 0 ? (
        <div className="rounded-xl border p-4 text-xs text-muted-foreground">{t('timeline.empty')}</div>
      ) : (
        <div className="rounded-xl border bg-card">
          <ul className="divide-y">
            {events.map((e, i) => {
              const Icon = KIND_ICON[e.kind];
              const tone = kindTone(e);
              return (
                <li key={`${e.t}-${e.kind}-${i}`} className="flex items-start gap-3 px-4 py-2">
                  <span className="w-16 shrink-0 pt-0.5 text-xs tabular-nums text-muted-foreground">{fmtTime(e.t)}</span>
                  <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${TONE_CLASS[tone]}`} />
                  <span className={`min-w-0 flex-1 text-xs leading-relaxed ${tone === 'default' ? '' : TONE_CLASS[tone]}`}>{summarize(e, t)}</span>
                  {(e.nearby ?? 0) > 0 && (
                    <span className="flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] text-muted-foreground" title={t('timeline.nearby', { n: e.nearby })}>
                      <Link2 className="h-3 w-3" />
                      {e.nearby}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
          {events.length < total && (
            <div className="border-t p-2 text-center">
              <Button variant="outline" size="sm" onClick={() => void load(events.length)} disabled={loading}>
                {t('timeline.loadMore')}
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
