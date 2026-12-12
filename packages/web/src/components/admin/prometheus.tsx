import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Copy, KeyRound, RefreshCw, Save } from 'lucide-react';
import { Button } from '../ui/button';
import { request } from '../../lib/auth-api';

/**
 * Onglet admin « Prometheus » (piste H1, GitHub #69) :
 *  - toggle activation de l'export + clé de scrape : générée dans l'admin,
 *    affichée UNE fois (masquée « ••••XXXX » à la relecture — pattern
 *    status page #58 / secrets NSCA), bouton « régénérer » ;
 *  - snippet `scrape_config` Prometheus prêt à copier (Bearer + TLS labo).
 *
 * Le payload exposé sur /metrics = KPIs CALCULÉS par Prox4u (health, PRA,
 * audit, overcommit, états) — pas de duplication des métriques brutes.
 */

interface PromExportView {
  enabled: boolean;
  keySet: boolean;
  keyMasked: string | null;
}

export function PrometheusAdmin() {
  const { t } = useTranslation();
  const [view, setView] = useState<PromExportView | null>(null);
  const [enabled, setEnabled] = useState(false);
  /** clé fraîchement générée — affichée UNE fois, jamais rechargée. */
  const [freshKey, setFreshKey] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const load = useCallback(async () => {
    try {
      const v = await request<PromExportView>('/api/admin/prom-export');
      setView(v);
      setEnabled(v.enabled);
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
      const res = await request<PromExportView & { key?: string }>('/api/admin/prom-export', {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      setView(res);
      setEnabled(res.enabled);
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

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      /* clipboard refusé — copie manuelle possible */
    }
  }

  if (!view) {
    return <div className="rounded-xl border border-dashed px-4 py-10 text-center text-xs text-muted-foreground">…</div>;
  }

  const snippet = [
    'scrape_configs:',
    '  - job_name: prox4u',
    `    metrics_path: /metrics`,
    `    scheme: ${location.protocol === 'https:' ? 'https' : 'http'}`,
    '    authorization:',
    '      type: Bearer',
    `      credentials: ${freshKey ?? '<token>'}`,
    '    tls_config:',
    '      insecure_skip_verify: true # certificat auto-signé (labo)',
  ].join('\n');

  return (
    <div className="space-y-4">
      <div>
        <h3 className="text-sm font-semibold">{t('admin.prom.title')}</h3>
        <p className="mt-1 text-xs text-muted-foreground">{t('admin.prom.hint')}</p>
      </div>

      {error && (
        <p role="alert" className="rounded-lg border border-crit/30 bg-crit/10 px-3 py-2 text-xs text-crit">
          {error}
        </p>
      )}
      {saved && !error && (
        <p className="rounded-lg border border-ok/30 bg-ok/10 px-3 py-2 text-xs text-ok">{t('admin.prom.saved')}</p>
      )}

      {/* Clé générée — affichée UNE fois */}
      {freshKey && (
        <div className="rounded-xl border border-warn/40 bg-warn/5 p-3">
          <p className="text-xs font-semibold text-warn">{t('admin.prom.keyOnce')}</p>
          <div className="mt-2 flex items-center gap-2">
            <code className="flex-1 truncate rounded-md border bg-background px-2 py-1.5 font-mono text-xs">{freshKey}</code>
            <Button type="button" variant="outline" size="sm" onClick={() => void copy(freshKey)}>
              {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              {copied ? t('admin.prom.copied') : t('admin.prom.copy')}
            </Button>
          </div>
        </div>
      )}

      {/* Activation */}
      <div className="space-y-3 rounded-xl border p-3">
        <label className="flex items-center gap-2 text-xs font-medium">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} className="h-3.5 w-3.5" />
          {t('admin.prom.enabled')}
        </label>
        <Button type="button" size="sm" disabled={busy} onClick={() => void put({ enabled })}>
          <Save className="h-3.5 w-3.5" />
          {t('admin.prom.save')}
        </Button>
      </div>

      {/* Clé de scrape */}
      <div className="space-y-2 rounded-xl border p-3">
        <p className="flex items-center gap-1.5 text-xs font-semibold">
          <KeyRound className="h-3.5 w-3.5" />
          {t('admin.prom.key')}
        </p>
        {view.keySet ? (
          <p className="font-mono text-xs text-muted-foreground">{view.keyMasked}</p>
        ) : (
          <p className="text-xs text-muted-foreground">{t('admin.prom.keyNone')}</p>
        )}
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() => {
            if (view.keySet && !window.confirm(t('admin.prom.regenConfirm'))) return;
            setFreshKey(null);
            void put({ regenerateKey: true }, { showKey: true });
          }}
        >
          <RefreshCw className="h-3.5 w-3.5" />
          {view.keySet ? t('admin.prom.regen') : t('admin.prom.generate')}
        </Button>
      </div>

      {/* Snippet Prometheus */}
      <div className="space-y-2 rounded-xl border p-3">
        <div className="flex items-center justify-between gap-2">
          <p className="text-xs font-semibold">{t('admin.prom.snippetTitle')}</p>
          <Button type="button" variant="outline" size="sm" onClick={() => void copy(snippet)}>
            {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
            {copied ? t('admin.prom.copied') : t('admin.prom.copy')}
          </Button>
        </div>
        <pre className="overflow-x-auto rounded-md border bg-background p-2 font-mono text-[11px] leading-relaxed">{snippet}</pre>
        <p className="text-[11px] text-muted-foreground">{t('admin.prom.snippetHint')}</p>
      </div>
    </div>
  );
}