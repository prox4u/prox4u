import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Copy, ExternalLink, KeyRound, RefreshCw, Save } from 'lucide-react';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { request } from '../../lib/auth-api';

/**
 * Onglet admin « Status page » (piste H3, GitHub #58) :
 *  - toggle activation + bandeau maintenance (message libre) ;
 *  - clé d'accès : générée dans l'admin, affichée UNE fois (masquée « ••••XXXX »
 *    à la relecture — pattern secrets NSCA/notify), bouton « régénérer » ;
 *  - uptime 30 j par endpoint (lecture seule, calculé par le poller).
 */

interface StatusPageView {
  enabled: boolean;
  keySet: boolean;
  keyMasked: string | null;
  maintenance: { active: boolean; message: string };
  uptime30d: Record<string, number | null>;
}

export function StatusPageAdmin() {
  const { t } = useTranslation();
  const [view, setView] = useState<StatusPageView | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [maintActive, setMaintActive] = useState(false);
  const [maintMessage, setMaintMessage] = useState('');
  /** clé fraîchement générée — affichée UNE fois, jamais rechargée. */
  const [freshKey, setFreshKey] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const load = useCallback(async () => {
    try {
      const v = await request<StatusPageView>('/api/admin/status-page');
      setView(v);
      setEnabled(v.enabled);
      setMaintActive(v.maintenance.active);
      setMaintMessage(v.maintenance.message);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function put(payload: Record<string, unknown>, opts: { showKey?: boolean } = {}) {
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const res = await request<StatusPageView & { key?: string }>('/api/admin/status-page', {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      setView(res);
      setEnabled(res.enabled);
      setMaintActive(res.maintenance.active);
      setMaintMessage(res.maintenance.message);
      if (opts.showKey && res.key) {
        setFreshKey(res.key); // affichée une fois — à copier maintenant
        setCopied(false);
      }
      setSaved(true);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function copyKey() {
    if (!freshKey) return;
    try {
      await navigator.clipboard.writeText(freshKey);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      /* clipboard refusé — la clé reste affichée pour copie manuelle */
    }
  }

  if (!view) {
    return <div className="rounded-xl border border-dashed px-4 py-10 text-center text-xs text-muted-foreground">…</div>;
  }

  return (
    <div className="space-y-4">
      <div>
        <h3 className="text-sm font-semibold">{t('admin.status.title')}</h3>
        <p className="mt-1 text-xs text-muted-foreground">{t('admin.status.hint')}</p>
      </div>

      {error && (
        <p role="alert" className="rounded-lg border border-crit/30 bg-crit/10 px-3 py-2 text-xs text-crit">
          {error}
        </p>
      )}
      {saved && !error && (
        <p className="rounded-lg border border-ok/30 bg-ok/10 px-3 py-2 text-xs text-ok">{t('admin.status.saved')}</p>
      )}

      {/* Clé générée — affichée UNE fois */}
      {freshKey && (
        <div className="rounded-xl border border-warn/40 bg-warn/5 p-3">
          <p className="text-xs font-semibold text-warn">{t('admin.status.keyOnce')}</p>
          <div className="mt-2 flex items-center gap-2">
            <code className="flex-1 truncate rounded-md border bg-background px-2 py-1.5 font-mono text-xs">{freshKey}</code>
            <Button type="button" variant="outline" size="sm" onClick={() => void copyKey()}>
              {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              {copied ? t('admin.status.copied') : t('admin.status.copy')}
            </Button>
          </div>
          <p className="mt-2 text-[11px] text-muted-foreground">{t('admin.status.keyUrlHint')}</p>
        </div>
      )}

      {/* Activation + maintenance */}
      <div className="space-y-3 rounded-xl border p-3">
        <label className="flex items-center gap-2 text-xs font-medium">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} className="h-3.5 w-3.5" />
          {t('admin.status.enabled')}
        </label>
        <label className="flex items-center gap-2 text-xs font-medium">
          <input type="checkbox" checked={maintActive} onChange={(e) => setMaintActive(e.target.checked)} className="h-3.5 w-3.5" />
          {t('admin.status.maintenance')}
        </label>
        <label className="block space-y-1">
          <span className="text-xs font-medium">{t('admin.status.maintenanceMessage')}</span>
          <Input
            value={maintMessage}
            onChange={(e) => setMaintMessage(e.target.value)}
            maxLength={280}
            placeholder={t('admin.status.maintenancePlaceholder')}
            disabled={!maintActive}
          />
        </label>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            size="sm"
            disabled={busy}
            onClick={() =>
              void put({
                enabled,
                maintenance: { active: maintActive, message: maintActive ? maintMessage : '' },
              })
            }
          >
            <Save className="h-3.5 w-3.5" />
            {t('admin.status.save')}
          </Button>
          <a href="/status" target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
            <ExternalLink className="h-3.5 w-3.5" />
            {t('admin.status.openPage')}
          </a>
        </div>
      </div>

      {/* Clé d'accès */}
      <div className="space-y-2 rounded-xl border p-3">
        <p className="flex items-center gap-1.5 text-xs font-semibold">
          <KeyRound className="h-3.5 w-3.5" />
          {t('admin.status.key')}
        </p>
        {view.keySet ? (
          <p className="font-mono text-xs text-muted-foreground">{view.keyMasked}</p>
        ) : (
          <p className="text-xs text-muted-foreground">{t('admin.status.keyNone')}</p>
        )}
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() => {
            if (view.keySet && !window.confirm(t('admin.status.regenConfirm'))) return;
            setFreshKey(null);
            void put({ regenerateKey: true }, { showKey: true });
          }}
        >
          <RefreshCw className="h-3.5 w-3.5" />
          {view.keySet ? t('admin.status.regen') : t('admin.status.generate')}
        </Button>
      </div>

      {/* Uptime 30 j par endpoint */}
      <div className="space-y-2 rounded-xl border p-3">
        <p className="text-xs font-semibold">{t('admin.status.uptime')}</p>
        {Object.keys(view.uptime30d).length === 0 ? (
          <p className="text-xs text-muted-foreground">{t('admin.status.uptimeNone')}</p>
        ) : (
          <ul className="space-y-1">
            {Object.entries(view.uptime30d).map(([id, pct]) => (
              <li key={id} className="flex items-center justify-between text-xs">
                <span className="font-mono">{id}</span>
                <span className={pct != null && pct < 99 ? 'text-warn' : 'text-ok'}>
                  {pct != null ? `${pct.toLocaleString()} %` : '—'}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}