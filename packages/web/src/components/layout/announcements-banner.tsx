import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Megaphone, X } from 'lucide-react';
import type { Announcement } from '@prox4u/shared';

/** Rafraîchissement des annonces (une annonce n'est pas urgente à la seconde). */
const REFRESH_MS = 5 * 60 * 1000;

/**
 * Bannières in-app (annonces — piste G8) : rendues dans l'AppShell entre la
 * topbar et le contenu. Une annonce par ligne (empilées).
 *
 * - texte choisi par langue (EN si la langue courante est anglaise, sinon FR,
 *   avec repli croisé textEn ↔ textFr) ;
 * - `ackRequired` → bouton « compris » (POST /api/announcements/:id/ack → le
 *   serveur ne la renverra plus à CET utilisateur) ;
 * - sinon → croix de fermeture locale (mémoire de session : réapparaît au
 *   rechargement si l'annonce est toujours active).
 *
 * Rafraîchissement : au montage + toutes les 5 min + après accusé. Pas de push
 * WS (volontaire : le poller pousse déjà beaucoup, une annonce attend).
 */
export function AnnouncementsBanner() {
  const { t, i18n } = useTranslation();
  const [items, setItems] = useState<Announcement[]>([]);
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/announcements', { headers: { Accept: 'application/json' } });
      if (!res.ok) return; // session expirée / erreur → on garde l'état courant
      const body = (await res.json()) as { announcements?: Announcement[] };
      setItems(body.announcements ?? []);
    } catch {
      /* réseau → on garde l'état courant */
    }
  }, []);

  useEffect(() => {
    void load();
    const id = setInterval(() => void load(), REFRESH_MS);
    return () => clearInterval(id);
  }, [load]);

  const visible = items.filter((a) => !dismissed.has(a.id));
  if (visible.length === 0) return null;

  const en = (i18n.language ?? '').toLowerCase().startsWith('en');

  async function ack(id: string) {
    try {
      await fetch(`/api/announcements/${encodeURIComponent(id)}/ack`, { method: 'POST' });
    } catch {
      /* hors ligne → la bannière restera (ou repara au prochain refresh) */
    }
    setDismissed((s) => new Set(s).add(id));
    void load();
  }

  return (
    <div className="flex flex-col border-b bg-card" role="region" aria-label={t('announcements.region')}>
      {visible.map((a) => (
        <div key={a.id} className="flex items-start gap-2 border-t border-primary/20 bg-primary/10 px-4 py-2 first:border-t-0">
          <Megaphone className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" aria-hidden />
          <p className="min-w-0 flex-1 whitespace-pre-line text-xs leading-relaxed">
            {en ? (a.textEn || a.textFr) : (a.textFr || a.textEn)}
          </p>
          {a.ackRequired ? (
            <button
              type="button"
              onClick={() => void ack(a.id)}
              className="shrink-0 rounded-md border border-primary/40 px-2 py-1 text-[11px] font-medium text-primary transition-colors hover:bg-primary/10"
            >
              {t('announcements.ack')}
            </button>
          ) : (
            <button
              type="button"
              onClick={() => setDismissed((s) => new Set(s).add(a.id))}
              aria-label={t('announcements.dismiss')}
              title={t('announcements.dismiss')}
              className="shrink-0 rounded-md p-1 text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      ))}
    </div>
  );
}