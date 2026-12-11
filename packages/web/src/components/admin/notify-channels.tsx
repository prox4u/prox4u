import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { EyeOff, Pencil, Plus, Save, Send, Trash2, Webhook, X } from 'lucide-react';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Badge } from '../ui/badge';

/** Canal sanitisé tel que renvoyé par GET /api/notify/channels (URL + mot de passe masqués). */
interface ChannelView {
  id: string;
  name: string;
  type: 'slack' | 'discord' | 'teams' | 'ntfy' | 'generic' | 'smtp';
  url: string;
  allowPrivate: boolean;
  /** réglages SMTP (type 'smtp' — A2 #57) — pass masquée « •••• ». */
  smtp?: { host: string; port: number; security: 'starttls' | 'tls' | 'none'; user: string; pass: string; from: string; to: string[] };
  enabled: boolean;
  stats: { sentCount: number; failCount: number; lastSendAt: number | null; lastError: string | null };
  createdAt: string;
  updatedAt: string;
}

/** Brouillon du formulaire — smtp.to est saisi en texte (une adresse par ligne). */
interface SmtpDraft {
  host: string;
  port: number;
  security: 'starttls' | 'tls' | 'none';
  user: string;
  pass: string;
  from: string;
  toText: string;
}

interface Draft {
  name: string;
  type: ChannelView['type'];
  url: string;
  allowPrivate: boolean;
  enabled: boolean;
  smtp: SmtpDraft;
}

const EMPTY_SMTP: SmtpDraft = { host: '', port: 587, security: 'starttls', user: '', pass: '', from: '', toText: '' };

const EMPTY: Draft = { name: '', type: 'slack', url: '', allowPrivate: false, enabled: true, smtp: EMPTY_SMTP };

const TYPES: ChannelView['type'][] = ['slack', 'discord', 'teams', 'ntfy', 'generic', 'smtp'];

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { Accept: 'application/json', ...(init?.body ? { 'Content-Type': 'application/json' } : {}) },
  });
  if (!res.ok) {
    let message = `${res.status}`;
    try {
      const body = (await res.json()) as { message?: string; error?: string };
      message = body.message ?? body.error ?? message;
    } catch {
      /* réponse non JSON → statut brut */
    }
    throw new Error(message);
  }
  return (await res.json()) as T;
}

/**
 * Onglet Administration « Notifications » (piste A1, GitHub #46) : CRUD des
 * canaux webhook (Slack / Discord / Teams / ntfy / JSON générique) + bouton
 * « Tester ». Les canaux sont référencés par les règles d'alarme
 * (multi-select dans le formulaire de règle) ; les transitions alarme /
 * récupération partent vers les canaux ciblés.
 *
 * Sécurité : l'URL (qui contient le token Slack/Discord/Teams) n'est JAMAIS
 * renvoyée en clair (masquée par le serveur) ; renvoyer le masque au PUT =
 * « inchangée ». Opt-in « allowPrivate » par canal (garde SSRF).
 */
export function NotifyChannels() {
  const { t } = useTranslation();
  const [items, setItems] = useState<ChannelView[] | null>(null);
  const [canManage, setCanManage] = useState(false);
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [testMsg, setTestMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const load = useCallback(async () => {
    try {
      const body = await request<{ channels: ChannelView[]; canManage: boolean }>('/api/notify/channels');
      setItems(body.channels);
      setCanManage(body.canManage);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  function set<K extends keyof Draft>(key: K, value: Draft[K]) {
    setSaved(false);
    setDraft((d) => ({ ...d, [key]: value }));
  }

  function startEdit(c: ChannelView) {
    setEditingId(c.id);
    setDraft({
      name: c.name,
      type: c.type,
      url: c.url,
      allowPrivate: c.allowPrivate,
      enabled: c.enabled,
      smtp: c.smtp
        ? { ...c.smtp, toText: c.smtp.to.join('\n') }
        : EMPTY_SMTP,
    });
    setSaved(false);
    setError(null);
    setTestMsg(null);
  }

  function cancelEdit() {
    setEditingId(null);
    setDraft(EMPTY);
    setError(null);
  }

  async function submit() {
    if (!draft.name.trim()) {
      setError(t('notify.admin.error.name'));
      return;
    }
    const to = draft.smtp.toText.split('\n').map((l) => l.trim()).filter(Boolean);
    if (draft.type === 'smtp') {
      if (!draft.smtp.host.trim()) {
        setError(t('notify.admin.error.smtpHost'));
        return;
      }
      if (!EMAIL_RE.test(draft.smtp.from.trim())) {
        setError(t('notify.admin.error.smtpFrom'));
        return;
      }
      if (to.length === 0 || to.some((a) => !EMAIL_RE.test(a))) {
        setError(t('notify.admin.error.smtpTo'));
        return;
      }
    } else if (!/^https?:\/\//i.test(draft.url.trim())) {
      setError(t('notify.admin.error.url'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      // Payload : smtp = réglages structurés (to = tableau) ; webhooks = url.
      const payload =
        draft.type === 'smtp'
          ? {
              name: draft.name,
              type: 'smtp',
              allowPrivate: draft.allowPrivate,
              enabled: draft.enabled,
              smtp: { ...draft.smtp, from: draft.smtp.from.trim(), to },
            }
          : { ...draft, smtp: undefined };
      if (editingId) {
        await request(`/api/admin/notify/channels/${encodeURIComponent(editingId)}`, { method: 'PUT', body: JSON.stringify(payload) });
      } else {
        await request('/api/admin/notify/channels', { method: 'POST', body: JSON.stringify(payload) });
      }
      cancelEdit();
      setSaved(true);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function toggleEnabled(c: ChannelView) {
    setBusy(true);
    setError(null);
    try {
      await request(`/api/admin/notify/channels/${encodeURIComponent(c.id)}`, { method: 'PUT', body: JSON.stringify({ enabled: !c.enabled }) });
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function remove(c: ChannelView) {
    if (!window.confirm(t('notify.admin.delete.confirm', { name: c.name }))) return;
    setBusy(true);
    setError(null);
    try {
      await request(`/api/admin/notify/channels/${encodeURIComponent(c.id)}`, { method: 'DELETE' });
      if (editingId === c.id) cancelEdit();
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function test(c: ChannelView) {
    setBusy(true);
    setTestMsg(null);
    setError(null);
    try {
      const res = await request<{ ok: boolean; message: string }>(`/api/admin/notify/channels/${encodeURIComponent(c.id)}/test`, { method: 'POST' });
      setTestMsg({ ok: res.ok, text: res.message });
      await load(); // stats du canal à jour (compteurs persistés côté serveur)
    } catch (e) {
      setTestMsg({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex max-w-4xl flex-col gap-4">
      {error && (
        <p role="alert" className="rounded-lg border border-crit/30 bg-crit/10 px-3 py-2 text-xs text-crit">
          {error}
        </p>
      )}
      {saved && (
        <p role="status" className="rounded-lg border border-ok/30 bg-ok/10 px-3 py-2 text-xs text-ok">
          {t('notify.admin.saved')}
        </p>
      )}

      <section className="space-y-1">
        <div className="flex items-center gap-2">
          <Webhook className="h-4 w-4" />
          <h3 className="text-sm font-semibold">{t('notify.admin.title')}</h3>
        </div>
        <p className="text-xs text-muted-foreground">{t('notify.admin.hint')}</p>
      </section>

      {!canManage && <p className="text-xs text-muted-foreground">{t('notify.admin.readOnly')}</p>}

      {/* --- Liste des canaux --- */}
      <section className="space-y-2">
        {items == null ? (
          <div className="rounded-xl border border-dashed px-4 py-6 text-center text-xs text-muted-foreground">…</div>
        ) : items.length === 0 ? (
          <div className="rounded-xl border border-dashed px-4 py-6 text-center text-xs text-muted-foreground">{t('notify.admin.empty')}</div>
        ) : (
          items.map((c) => (
            <div key={c.id} className="rounded-lg border p-3">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-xs font-semibold">{c.name}</span>
                    <Badge tone="default">{c.type}</Badge>
                    <Badge tone={c.enabled ? 'ok' : 'default'}>{c.enabled ? t('notify.admin.active') : t('notify.admin.inactive')}</Badge>
                    {c.allowPrivate && (
                      <Badge tone="warn">
                        <EyeOff className="mr-1 h-3 w-3" />
                        {t('notify.admin.allowPrivate')}
                      </Badge>
                    )}
                  </div>
                  <p className="mt-1 truncate font-mono text-[11px] text-muted-foreground">
                    {c.type === 'smtp' && c.smtp
                      ? `${c.smtp.host}:${c.smtp.port} (${c.smtp.security}) → ${c.smtp.from} → ${c.smtp.to.length} ${t('notify.admin.recipients')}`
                      : c.url}
                  </p>
                  <p className="mt-1 text-[11px] text-muted-foreground">
                    {t('notify.admin.stats', { ok: c.stats.sentCount, ko: c.stats.failCount })}
                    {c.stats.lastError && <span className="text-crit"> — {c.stats.lastError}</span>}
                  </p>
                  {testMsg && (
                    <p className={`mt-1 text-[11px] ${testMsg.ok ? 'text-ok' : 'text-crit'}`} role="status">
                      {testMsg.text}
                    </p>
                  )}
                </div>
                {canManage && (
                  <div className="flex shrink-0 items-center gap-1">
                    <Button variant="ghost" size="sm" onClick={() => void test(c)} disabled={busy} title={t('notify.admin.test')}>
                      <Send className="h-3.5 w-3.5" />
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => void toggleEnabled(c)} disabled={busy}>
                      {c.enabled ? t('notify.admin.deactivate') : t('notify.admin.activate')}
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => startEdit(c)} disabled={busy} title={t('notify.admin.edit')}>
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => void remove(c)} disabled={busy} title={t('notify.admin.delete')}>
                      <Trash2 className="h-3.5 w-3.5 text-crit" />
                    </Button>
                  </div>
                )}
              </div>
            </div>
          ))
        )}
      </section>

      {/* --- Formulaire création / édition --- */}
      {canManage && (
        <section className="space-y-3 rounded-xl border p-4">
          <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            {editingId ? t('notify.admin.editTitle') : t('notify.admin.createTitle')}
          </h4>

          <div className="grid grid-cols-2 gap-3">
            <label className="block space-y-1">
              <span className="text-xs font-medium">{t('notify.admin.name')}</span>
              <Input value={draft.name} onChange={(e) => set('name', e.target.value)} maxLength={80} />
            </label>
            <label className="block space-y-1">
              <span className="text-xs font-medium">{t('notify.admin.type')}</span>
              <select value={draft.type} onChange={(e) => set('type', e.target.value as Draft['type'])} className="w-full rounded-md border bg-background px-2 py-1.5 text-xs">
                {TYPES.map((ty) => (
                  <option key={ty} value={ty}>
                    {ty}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {draft.type === 'smtp' ? (
            <div className="grid grid-cols-2 gap-3">
              <label className="block space-y-1">
                <span className="text-xs font-medium">{t('notify.admin.smtp.host')}</span>
                <Input value={draft.smtp.host} onChange={(e) => set('smtp', { ...draft.smtp, host: e.target.value })} placeholder="smtp.interne.local" maxLength={255} />
              </label>
              <div className="grid grid-cols-2 gap-3">
                <label className="block space-y-1">
                  <span className="text-xs font-medium">{t('notify.admin.smtp.port')}</span>
                  <Input
                    type="number"
                    min={1}
                    max={65535}
                    value={draft.smtp.port}
                    onChange={(e) => set('smtp', { ...draft.smtp, port: Number(e.target.value) || 0 })}
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-xs font-medium">{t('notify.admin.smtp.security')}</span>
                  <select
                    value={draft.smtp.security}
                    onChange={(e) => set('smtp', { ...draft.smtp, security: e.target.value as SmtpDraft['security'] })}
                    className="w-full rounded-md border bg-background px-2 py-1.5 text-xs"
                  >
                    <option value="starttls">STARTTLS (587)</option>
                    <option value="tls">TLS implicite (465)</option>
                    <option value="none">{t('notify.admin.smtp.security.none')}</option>
                  </select>
                </label>
              </div>
              <label className="block space-y-1">
                <span className="text-xs font-medium">{t('notify.admin.smtp.user')}</span>
                <Input value={draft.smtp.user} onChange={(e) => set('smtp', { ...draft.smtp, user: e.target.value })} maxLength={255} />
              </label>
              <label className="block space-y-1">
                <span className="text-xs font-medium">{t('notify.admin.smtp.pass')}</span>
                <Input type="password" value={draft.smtp.pass} onChange={(e) => set('smtp', { ...draft.smtp, pass: e.target.value })} autoComplete="new-password" maxLength={1024} />
                <span className="text-[11px] text-muted-foreground">{t('notify.admin.smtp.pass.hint')}</span>
              </label>
              <label className="block space-y-1">
                <span className="text-xs font-medium">{t('notify.admin.smtp.from')}</span>
                <Input value={draft.smtp.from} onChange={(e) => set('smtp', { ...draft.smtp, from: e.target.value })} placeholder="prox4u@exemple.fr" maxLength={254} />
              </label>
              <label className="block space-y-1">
                <span className="text-xs font-medium">{t('notify.admin.smtp.to')}</span>
                <textarea
                  value={draft.smtp.toText}
                  onChange={(e) => set('smtp', { ...draft.smtp, toText: e.target.value })}
                  rows={3}
                  className="w-full rounded-md border bg-background px-2 py-1.5 text-xs"
                  placeholder={'ops@exemple.fr\nadmin@exemple.fr'}
                />
                <span className="text-[11px] text-muted-foreground">{t('notify.admin.smtp.to.hint')}</span>
              </label>
            </div>
          ) : (
            <label className="block space-y-1">
              <span className="text-xs font-medium">{t('notify.admin.url')}</span>
              <Input value={draft.url} onChange={(e) => set('url', e.target.value)} placeholder="https://hooks.slack.com/services/…" />
              <span className="text-[11px] text-muted-foreground">{t('notify.admin.url.hint')}</span>
            </label>
          )}

          <div className="flex flex-wrap items-center gap-4">
            <label className="flex items-center gap-1.5 text-xs">
              <input type="checkbox" checked={draft.allowPrivate} onChange={(e) => set('allowPrivate', e.target.checked)} />
              {t('notify.admin.allowPrivateOpt')}
            </label>
            <label className="flex items-center gap-1.5 text-xs">
              <input type="checkbox" checked={draft.enabled} onChange={(e) => set('enabled', e.target.checked)} />
              {t('notify.admin.activeOpt')}
            </label>
          </div>
          {draft.allowPrivate && <p className="text-[11px] text-warn">{t('notify.admin.allowPrivate.warn')}</p>}

          <div className="flex items-center gap-2">
            <Button variant="outline" size="md" onClick={() => void submit()} disabled={busy}>
              {editingId ? <Save className="h-3.5 w-3.5" /> : <Plus className="h-3.5 w-3.5" />}
              {editingId ? t('notify.admin.saveEdit') : t('notify.admin.create')}
            </Button>
            {editingId && (
              <Button variant="ghost" size="md" onClick={cancelEdit} disabled={busy}>
                <X className="h-3.5 w-3.5" /> {t('notify.admin.cancel')}
              </Button>
            )}
          </div>
          <p className="text-[11px] text-muted-foreground">{t('notify.admin.auditNote')}</p>
        </section>
      )}
    </div>
  );
}