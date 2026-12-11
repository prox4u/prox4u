import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import { Activity, AlertTriangle, CheckCircle2, Server, Wrench, XCircle } from 'lucide-react';
import type { StatusPayload } from '@prox4u/shared';

/**
 * Status page PUBLIQUE (piste H3, GitHub #58) — sans login, accès par clé en
 * query param (`/status?key=…`). Refresh 60 s. Aucune donnée sensible : santé
 * par endpoint (health/quorum/nœuds/uptime), incidents 14 j (transitions
 * d'alarmes), bandeau maintenance. Pensée pour un écran de salle serveur.
 */

const REFRESH_MS = 60_000;

type LoadState =
  | { kind: 'loading' }
  | { kind: 'unavailable' } // 404 : clé absente/erronée ou page désactivée
  | { kind: 'error'; message: string }
  | { kind: 'ready'; data: StatusPayload };

export function StatusPage() {
  const { t, i18n } = useTranslation();
  const [params] = useSearchParams();
  const key = params.get('key') ?? '';
  const [state, setState] = useState<LoadState>({ kind: 'loading' });
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);

  const load = useCallback(async () => {
    if (!key) {
      setState({ kind: 'unavailable' });
      return;
    }
    try {
      const res = await fetch(`/api/status?key=${encodeURIComponent(key)}`, { headers: { Accept: 'application/json' } });
      if (res.status === 404) {
        setState({ kind: 'unavailable' });
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as StatusPayload;
      setState({ kind: 'ready', data });
      setUpdatedAt(Date.now());
    } catch (e) {
      setState({ kind: 'error', message: (e as Error).message });
    }
  }, [key]);

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [load]);

  const locale = i18n.language === 'en' ? 'en-GB' : 'fr-FR';
  const fmtTime = (ms: number) =>
    new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'short' }).format(new Date(ms));

  return (
    <div className="min-h-screen bg-background">
      <div className="mx-auto max-w-3xl px-4 py-10">
        {/* En-tête */}
        <header className="mb-6 flex items-center gap-2">
          <Activity className="h-5 w-5 text-primary" />
          <h1 className="text-lg font-semibold">Prox4u</h1>
          <span className="text-sm text-muted-foreground">· {t('status.title')}</span>
        </header>

        {state.kind === 'loading' && (
          <div className="rounded-xl border border-dashed px-4 py-16 text-center text-sm text-muted-foreground">…</div>
        )}

        {state.kind === 'unavailable' && (
          <div className="rounded-xl border px-4 py-16 text-center">
            <p className="text-sm font-medium">{t('status.unavailable')}</p>
            <p className="mt-2 text-xs text-muted-foreground">{t('status.unavailableHint')}</p>
          </div>
        )}

        {state.kind === 'error' && (
          <div className="rounded-xl border border-crit/30 bg-crit/5 px-4 py-10 text-center">
            <p className="text-sm font-medium text-crit">{t('status.error')}</p>
            <p className="mt-2 text-xs text-muted-foreground">{state.message}</p>
          </div>
        )}

        {state.kind === 'ready' && (
          <div className="space-y-4">
            {/* Bandeau maintenance */}
            {state.data.maintenance.active && (
              <div className="flex items-start gap-2 rounded-xl border border-warn/40 bg-warn/5 px-4 py-3">
                <Wrench className="mt-0.5 h-4 w-4 shrink-0 text-warn" />
                <div>
                  <p className="text-sm font-semibold text-warn">{t('status.maintenance')}</p>
                  {state.data.maintenance.message && <p className="mt-1 text-xs text-muted-foreground">{state.data.maintenance.message}</p>}
                </div>
              </div>
            )}

            {/* Bandeau global */}
            <GlobalBanner status={state.data.status} maintenance={state.data.maintenance.active} />

            {/* Endpoints */}
            <section className="rounded-xl border">
              <h2 className="border-b px-4 py-2.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                {t('status.endpoints')}
              </h2>
              <ul className="divide-y">
                {state.data.endpoints.map((e) => (
                  <li key={e.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 text-sm">
                    <span className="flex min-w-[10rem] items-center gap-2 font-medium">
                      {e.ok ? <CheckCircle2 className="h-4 w-4 text-ok" /> : <XCircle className="h-4 w-4 text-crit" />}
                      {e.name}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {e.ok ? t('status.online') : t('status.offline')}
                    </span>
                    <span className="flex items-center gap-1 text-xs text-muted-foreground">
                      <Server className="h-3.5 w-3.5" />
                      {e.nodesOnline}/{e.nodesTotal} {t('status.nodes')}
                    </span>
                    {e.quorum != null && (
                      <span className={`text-xs ${e.quorum ? 'text-ok' : 'text-crit'}`}>
                        {e.quorum ? t('status.quorumOk') : t('status.quorumLost')}
                      </span>
                    )}
                    {e.healthScore != null && (
                      <span className="text-xs text-muted-foreground">
                        {t('status.health')}: <strong className={e.healthScore >= 80 ? 'text-ok' : e.healthScore >= 50 ? 'text-warn' : 'text-crit'}>{e.healthScore}</strong>
                      </span>
                    )}
                    {e.uptime30d != null && (
                      <span className="ml-auto text-xs text-muted-foreground">
                        {t('status.uptime30d')}: <strong>{e.uptime30d.toLocaleString(locale)} %</strong>
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </section>

            {/* Incidents 14 j */}
            <section className="rounded-xl border">
              <h2 className="border-b px-4 py-2.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                {t('status.incidents')}
              </h2>
              {state.data.incidents.length === 0 ? (
                <p className="px-4 py-6 text-center text-xs text-muted-foreground">{t('status.noIncidents')}</p>
              ) : (
                <ul className="divide-y">
                  {state.data.incidents.map((i, idx) => (
                    <li key={`${i.ruleId}-${i.targetLabel}-${idx}`} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 text-sm">
                      <AlertTriangle
                        className={`h-4 w-4 shrink-0 ${i.to === 'crit' ? 'text-crit' : i.to === 'warn' ? 'text-warn' : 'text-ok'}`}
                      />
                      <span className="font-medium">
                        {i.ruleName} <span className="text-muted-foreground">({i.targetLabel})</span>
                      </span>
                      <span className="text-xs text-muted-foreground">
                        {i.from} → {i.to}
                        {i.count > 1 && ` · ×${i.count}`}
                      </span>
                      <span className="ml-auto text-xs text-muted-foreground">{fmtTime(i.t)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            {/* Pied de page */}
            <footer className="flex items-center justify-between text-[11px] text-muted-foreground">
              <span>
                {updatedAt ? t('status.updatedAt', { time: fmtTime(updatedAt) }) : ''} · {t('status.refresh')}
              </span>
              <span>Prox4u</span>
            </footer>
          </div>
        )}
      </div>
    </div>
  );
}

/** Bandeau global coloré (opérationnel / dégradé / panne — maintenance = neutre). */
function GlobalBanner({ status, maintenance }: { status: StatusPayload['status']; maintenance: boolean }) {
  const { t } = useTranslation();
  const meta = maintenance
    ? { cls: 'border-warn/40 bg-warn/5 text-warn', icon: Wrench, label: t('status.maintenanceBanner') }
    : status === 'operational'
      ? { cls: 'border-ok/40 bg-ok/5 text-ok', icon: CheckCircle2, label: t('status.operational') }
      : status === 'degraded'
        ? { cls: 'border-warn/40 bg-warn/5 text-warn', icon: AlertTriangle, label: t('status.degraded') }
        : { cls: 'border-crit/40 bg-crit/5 text-crit', icon: XCircle, label: t('status.down') };
  const Icon = meta.icon;
  return (
    <div className={`flex items-center gap-3 rounded-xl border px-4 py-4 ${meta.cls}`}>
      <Icon className="h-6 w-6 shrink-0" />
      <p className="text-base font-semibold">{meta.label}</p>
    </div>
  );
}