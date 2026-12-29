import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { aggregateKpis, buildNodeMatrixModel } from '@prox4u/shared';
import { useMulti } from '../../../core/data/use-endpoint';
import { alarmsApi } from '../../centreon-nsca_v2/lib/nsca-api';
import { useAlarmsLive } from '../../../core/data/alarms-live';
import { Button } from '../../../components/ui/button';
import { X } from 'lucide-react';

/**
 * 63 lot 3c (plan 63) — MUR D'ÉCRANS : route plein écran OPT-IN (`/wall`),
 * rotation automatique de écrans (KPIs / matrice nœuds / top consommateurs /
 * alarmes), contrôles clavier (←/→ naviguer, Espace pause, Échap sortir).
 * PAUSE AUTO sur alarme critique (overlay vivant `alarms`) : la rotation
 * s'arrête pour laisser lire le parc sans distraction — reprise manuelle.
 * Surface bornée : aucune modification des pages existantes (button d'entrée
 * seul ajout dans l'en-tête de la vue d'ensemble).
 */

type ScreenId = 'kpis' | 'nodes' | 'top' | 'alarms';
const SCREENS: ScreenId[] = ['kpis', 'nodes', 'top', 'alarms'];
/** Durée d'affichage d'un écran avant rotation (ms). */
const ROTATE_MS = 15_000;

export function WallPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const multi = useMulti();
  const live = useAlarmsLive((s) => s.live);
  const [idx, setIdx] = useState(0);
  const [paused, setPaused] = useState(false);

  const critCount = useMemo(() => (live?.rules ?? []).filter((r) => r.currentState === 'crit').length, [live]);
  const warnCount = useMemo(() => (live?.rules ?? []).filter((r) => r.currentState === 'warn').length, [live]);

  // Pause AUTO sur alarme critique (repris manuellement via Espace).
  const [autoPaused, setAutoPaused] = useState(false);
  useEffect(() => {
    if (critCount > 0) setAutoPaused(true);
  }, [critCount]);

  const next = useCallback(() => setIdx((i) => (i + 1) % SCREENS.length), []);
  const prev = useCallback(() => setIdx((i) => (i - 1 + SCREENS.length) % SCREENS.length), []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowRight') next();
      else if (e.key === 'ArrowLeft') prev();
      else if (e.key === ' ') { e.preventDefault(); setPaused((p) => !p); setAutoPaused(false); }
      else if (e.key === 'Escape') navigate('/');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [next, prev, navigate]);

  useEffect(() => {
    if (paused || autoPaused) return;
    const id = setInterval(next, ROTATE_MS);
    return () => clearInterval(id);
  }, [paused, autoPaused, next]);

  const eps = multi?.endpoints ?? [];
  const screen = SCREENS[idx];

  const kpis = useMemo(() => aggregateKpis(eps), [eps]);
  const matrix = useMemo(() => buildNodeMatrixModel(eps), [eps]);
  const topVms = useMemo(
    () =>
      eps
        .flatMap((ep) => ep.snapshot?.topVms ?? [])
        .sort((a, b) => b.cpuPct - a.cpuPct)
        .slice(0, 12),
    [eps],
  );
  // Écran alarmes : définitions (nom/métrique) via GET /api/alarms (une fois au
  // montage) ; les ÉTATS suivent l'overlay vivant (live.rules) par id.
  const [alarmDefs, setAlarmDefs] = useState<Array<{ id: string; name: string; metric: string }>>([]);
  useEffect(() => {
    let on = true;
    alarmsApi.list().then((d) => {
      if (on) setAlarmDefs((d.rules ?? []).map((r) => ({ id: r.id, name: r.name, metric: r.metric })));
    }).catch(() => { /* silencieux — ids seuls affichés */ });
    return () => { on = false; };
  }, []);
  const alarmRows = useMemo(() => {
    const defs = new Map(alarmDefs.map((d) => [d.id, d]));
    return (live?.rules ?? [])
      .map((r) => ({ id: r.id, name: defs.get(r.id)?.name ?? r.id, metric: defs.get(r.id)?.metric ?? '', currentState: r.currentState, lastValue: r.lastValue }))
      .sort((a, b) => (a.currentState === 'crit' ? -1 : 1) - (b.currentState === 'crit' ? -1 : 1));
  }, [live, alarmDefs]);

  return (
    <div className="fixed inset-0 z-50 flex flex-col overflow-hidden bg-background text-foreground">
      {/* En-tête minimal : titre + écran courant + indicateurs pause. */}
      <div className="flex items-center justify-between border-b px-6 py-3">
        <div className="text-lg font-semibold">{t('overview.wall.title')}</div>
        <div className="flex items-center gap-3 text-xs text-muted-foreground">
          {autoPaused && critCount > 0 && (
            <span className="rounded-full border border-crit/40 bg-crit/10 px-2 py-0.5 font-medium text-crit">
              {t('overview.wall.pausedCrit', { n: critCount })}
            </span>
          )}
          {paused && !autoPaused && (
            <span className="rounded-full border px-2 py-0.5">{t('overview.wall.paused')}</span>
          )}
          <span className="tabular-nums">
            {idx + 1}/{SCREENS.length} — {t(`overview.wall.${screen}`)}
          </span>
          <Button variant="ghost" size="sm" aria-label={t('overview.wall.exit')} onClick={() => navigate('/')}>
            <X className="h-4 w-4" />
          </Button>
        </div>
      </div>

      {/* Corps plein écran. */}
      <div className="flex-1 overflow-hidden p-8">
        {screen === 'kpis' && (
          <div className="grid h-full grid-cols-4 gap-6">
            <WallKpi label={t('overview.wall.nodes')} value={`${kpis.kpis.nodes.online}/${kpis.kpis.nodes.total}`} />
            <WallKpi label={t('overview.wall.cpu')} value={`${kpis.kpis.cpuPct.toFixed(0)} %`} />
            <WallKpi label={t('overview.wall.ram')} value={`${kpis.kpis.ramPct.toFixed(0)} %`} />
            <WallKpi label={t('overview.wall.vms')} value={`${kpis.kpis.vmsRunning}/${kpis.kpis.vmsTotal}`} />
          </div>
        )}
        {screen === 'nodes' && (
          <div className="h-full overflow-y-auto">
            {matrix.groups.map((g) => (
              <div key={g.endpointId} className="mb-6">
                <div className="mb-2 text-sm font-semibold">
                  {g.endpointName} — {g.onlineCount}/{g.totalCount}
                </div>
                <div className="grid grid-cols-6 gap-3">
                  {g.rows.slice(0, 24).map((r) => (
                    <div key={r.node.node} className="rounded-lg border px-3 py-2 text-xs">
                      <div className="truncate font-medium">{r.node.node}</div>
                      <div className="tabular-nums text-muted-foreground">
                        CPU {r.node.cpuPct.toFixed(0)} % · RAM {r.node.ramPct.toFixed(0)} %
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
        {screen === 'top' && (
          <div className="h-full overflow-y-auto">
            <table className="w-full text-sm">
              <tbody>
                {topVms.map((v) => (
                  <tr key={`${v.node}-${v.vmid}`} className="border-b last:border-0">
                    <td className="py-2 pr-4 font-medium">{v.name}</td>
                    <td className="py-2 pr-4 text-muted-foreground">{v.node}</td>
                    <td className="py-2 pr-4 text-right tabular-nums">{v.cpuPct.toFixed(1)} %</td>
                    <td className="py-2 text-right tabular-nums text-muted-foreground">{(v.memBytes / 1024 ** 3).toFixed(1)} GiB</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {screen === 'alarms' && (
          <div className="h-full overflow-y-auto">
            {alarmRows.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t('overview.wall.noAlarms')}</p>
            ) : (
              <div className="grid grid-cols-3 gap-4">
                {alarmRows.slice(0, 24).map((r) => (
                  <div key={r.id} className="rounded-lg border px-4 py-3 text-sm">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-medium">{r.name}</span>
                      <span
                        className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                          r.currentState === 'crit' ? 'bg-crit/15 text-crit' : r.currentState === 'warn' ? 'bg-warn/15 text-warn' : 'bg-muted/40 text-muted-foreground'
                        }`}
                      >
                        {r.currentState}
                      </span>
                    </div>
                    <div className="mt-1 text-xs text-muted-foreground">
                      {r.metric} · {r.lastValue != null ? r.lastValue : '—'}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Pied : contrôles clavier + compteurs alarmes. */}
      <div className="flex items-center justify-between border-t px-6 py-2 text-[11px] text-muted-foreground">
        <span>{t('overview.wall.hint')}</span>
        <span className="tabular-nums">
          crit {critCount} · warn {warnCount}
        </span>
      </div>
    </div>
  );
}

function WallKpi({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col items-center justify-center rounded-2xl border">
      <div className="text-xs uppercase tracking-wide text-muted-foreground">{label}</div>
      <div className="mt-2 text-5xl font-bold tabular-nums">{value}</div>
    </div>
  );
}