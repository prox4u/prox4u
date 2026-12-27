import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { MaintenanceWindow } from '@prox4u/shared';
import { fetchMaintenance, postMaintenanceWindow } from '../../../core/api/apiClient';
import { Badge } from '../../../components/ui/badge';
import { Button } from '../../../components/ui/button';
import { Input } from '../../../components/ui/input';
import { CalendarClock, Plus, RefreshCw } from 'lucide-react';

/**
 * DRF-E2 (plan 52 — spec 11 §E-2) — panneau « Fenêtres planifiées » de la page
 * /drift (onglet Écarts) : fenêtres de maintenance du cluster sélectionné +
 * création admin.
 *
 * Sémantique (D10 — réutilisation du store S7 `data/maintenance-windows.json`) :
 * un écart dont l'observation (`firstSeenAt`) tombe dans une fenêtre ACTIVE
 * (`scope: 'cluster'`, même endpoint, effet `drift: 'planned'` strict) est
 * marqué « planifié » par le poller — il n'est PLUS compté par la métrique
 * d'alarme `config_drift` (changement planifié = pas d'alarme). Fenêtre
 * expirée → la marque est retirée (l'écart redevient visible/compté).
 *
 * Formulaire admin : périmètre IMPOSÉ `scope: 'cluster'` (seul périmètre qui
 * marque la dérive — les scopes vm/rule/node/tag ciblent un travail
 * spécifique), dates en `datetime-local` (fuseau local → epoch ms à la
 * soumission), motif OBLIGATOIRE (audit), ticket optionnel.
 */

/** `Date` → valeur `datetime-local` (fuseau local — `YYYY-MM-DDTHH:mm`). */
function toLocalInput(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fmtRange(start: number, end: number, locale: string | undefined): string {
  const opts: Intl.DateTimeFormatOptions = { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' };
  try {
    return `${new Date(start).toLocaleString(locale, opts)} → ${new Date(end).toLocaleString(locale, opts)}`;
  } catch {
    return '—';
  }
}

type WinState = 'active' | 'upcoming' | 'expired';

function winState(w: MaintenanceWindow, now: number): WinState {
  if (w.start <= now && now < w.end) return 'active';
  if (w.start > now) return 'upcoming';
  return 'expired';
}

const STATE_TONE: Record<WinState, 'ok' | 'default' | 'warn'> = { active: 'ok', upcoming: 'default', expired: 'warn' };

export function PlannedWindowsBody({
  endpointId,
  endpointName,
  isAdmin,
}: {
  endpointId: string;
  endpointName: string;
  isAdmin: boolean;
}) {
  const { t, i18n } = useTranslation();
  const [windows, setWindows] = useState<MaintenanceWindow[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const reload = useCallback(() => {
    fetchMaintenance()
      .then((r) => {
        setWindows(r.windows);
        setLoadError(null);
        setNow(Date.now());
      })
      .catch((err) => {
        // Dégradation AVANT relance serveur (route /api/maintenance absente du
        // dist tournant ?) — jamais bloquant : le panneau affiche « — ».
        console.warn('chargement des fenêtres de maintenance en échec', err);
        setLoadError((err as Error).message);
        setWindows([]);
      });
  }, []);

  useEffect(() => {
    reload();
  }, [reload, endpointId]);

  // Fenêtres du cluster sélectionné, tri : actives d'abord (début croissant),
  // puis à venir, puis expirées (les plus récentes d'abord).
  const rows = useMemo(() => {
    const mine = (windows ?? []).filter((w) => w.endpointId === endpointId);
    const order: Record<WinState, number> = { active: 0, upcoming: 1, expired: 2 };
    return [...mine]
      .map((w) => ({ w, state: winState(w, now) }))
      .sort((a, b) => order[a.state] - order[b.state] || (a.state === 'expired' ? b.w.start - a.w.start : a.w.start - b.w.start));
  }, [windows, endpointId, now]);

  const activeCount = rows.filter((r) => r.state === 'active').length;

  // --- Formulaire admin (création — scope cluster imposé). -------------------
  const [formOpen, setFormOpen] = useState(false);
  const [startStr, setStartStr] = useState('');
  const [endStr, setEndStr] = useState('');
  const [motif, setMotif] = useState('');
  const [ticket, setTicket] = useState('');
  const [busy, setBusy] = useState(false);
  const [formMsg, setFormMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const openForm = () => {
    const nowD = new Date();
    const endD = new Date(nowD.getTime() + 2 * 3_600_000); // +2 h par défaut
    setStartStr(toLocalInput(nowD));
    setEndStr(toLocalInput(endD));
    setMotif('');
    setTicket('');
    setFormMsg(null);
    setFormOpen(true);
  };

  const submit = async () => {
    const start = new Date(startStr).getTime();
    const end = new Date(endStr).getTime();
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
      setFormMsg({ ok: false, text: t('drift.windows.invalidRange') });
      return;
    }
    if (motif.trim() === '') {
      setFormMsg({ ok: false, text: t('drift.windows.motifRequired') });
      return;
    }
    setBusy(true);
    setFormMsg(null);
    try {
      await postMaintenanceWindow({
        scope: 'cluster', // IMPOSÉ — seul périmètre qui marque la dérive (D10).
        endpointId,
        start,
        end,
        motif: motif.trim(),
        ...(ticket.trim() !== '' ? { ticket: ticket.trim() } : {}),
      });
      setFormOpen(false);
      reload();
    } catch (err) {
      setFormMsg({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="no-print rounded-xl border">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-2">
        <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
          <CalendarClock className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
          {t('drift.windows.title')}
          {activeCount > 0 && (
            <Badge tone="ok" className="px-1.5 py-0 text-[10px]">
              {t('drift.windows.activeCount', { n: activeCount })}
            </Badge>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          <Button variant="outline" size="sm" onClick={reload} aria-label={t('drift.windows.refresh')}>
            <RefreshCw className="h-3 w-3" />
          </Button>
          {isAdmin && (
            <Button variant={formOpen ? 'ghost' : 'outline'} size="sm" onClick={() => (formOpen ? setFormOpen(false) : openForm())} aria-expanded={formOpen}>
              <Plus className="h-3 w-3" />
              {t('drift.windows.create')}
            </Button>
          )}
        </div>
      </div>

      <div className="space-y-2 p-3">
        {isAdmin && formOpen && (
          <div className="rounded-lg border bg-secondary/30 p-3">
            <div className="grid gap-2 sm:grid-cols-2">
              <label className="block text-[11px] text-muted-foreground">
                {t('drift.windows.start')}
                <Input type="datetime-local" value={startStr} onChange={(e) => setStartStr(e.target.value)} className="mt-1 h-8 text-xs" />
              </label>
              <label className="block text-[11px] text-muted-foreground">
                {t('drift.windows.end')}
                <Input type="datetime-local" value={endStr} onChange={(e) => setEndStr(e.target.value)} className="mt-1 h-8 text-xs" />
              </label>
              <label className="block text-[11px] text-muted-foreground">
                {t('drift.windows.motif')}
                <Input value={motif} onChange={(e) => setMotif(e.target.value)} placeholder={t('drift.windows.motifPlaceholder')} className="mt-1 h-8 text-xs" />
              </label>
              <label className="block text-[11px] text-muted-foreground">
                {t('drift.windows.ticket')}
                <Input value={ticket} onChange={(e) => setTicket(e.target.value)} placeholder={t('drift.windows.ticketPlaceholder')} className="mt-1 h-8 text-xs" />
              </label>
            </div>
            <div className="mt-2 flex items-center gap-2">
              <Button size="sm" onClick={() => void submit()} disabled={busy}>
                {t('drift.windows.createSubmit')}
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setFormOpen(false)} disabled={busy}>
                {t('common.cancel')}
              </Button>
            </div>
            <p className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">{t('drift.windows.createHint', { name: endpointName })}</p>
            {formMsg && (
              <p className={`mt-1 text-[11px] ${formMsg.ok ? 'text-ok' : 'text-crit'}`} role="status">
                {formMsg.text}
              </p>
            )}
          </div>
        )}

        {loadError != null && windows != null && windows.length === 0 && (
          <p className="text-[11px] text-muted-foreground">{t('drift.windows.loadError')}</p>
        )}

        {/* État vide SEULEMENT après chargement (windows != null) — pendant le
            fetch initial, ne pas afficher « Aucune fenêtre » (faux état ;
            attrapé en vérif live post-relance plan 52). */}
        {windows != null && rows.length === 0 && loadError == null && (
          <p className="text-[11px] text-muted-foreground">{t('drift.windows.empty', { name: endpointName })}</p>
        )}

        {rows.length > 0 && (
          <ul className="space-y-1.5">
            {rows.map(({ w, state }) => (
              <li key={w.id} className="flex flex-wrap items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs">
                <Badge tone={STATE_TONE[state]} className="px-1.5 py-0 text-[10px]">
                  {t(`drift.windows.state.${state}`)}
                </Badge>
                <span className="tabular-nums text-muted-foreground">{fmtRange(w.start, w.end, i18n.language)}</span>
                <span className="font-medium">{w.motif}</span>
                {w.ticket && <span className="rounded bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">{w.ticket}</span>}
                <span className="ml-auto text-[10px] text-muted-foreground">
                  {t('drift.windows.by', { author: w.author })}
                </span>
              </li>
            ))}
          </ul>
        )}

        <p className="text-[11px] leading-relaxed text-muted-foreground">{t('drift.windows.hint')}</p>
      </div>
    </div>
  );
}