import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { EyeOff, Pencil, Plus, Save, Send, Trash2, Webhook, X } from 'lucide-react';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Badge } from '../ui/badge';

/** Canal sanitisé tel que renvoyé par GET /api/notify/channels (URL masquée). */
interface ChannelView {
  id: string;
  name: string;
  type: 'slack' | 'discord' | 'teams' | 'ntfy' | 'generic';
  url: string;
  allowPrivate: boolean;
  enabled: boolean;
  stats: { sentCount: number; failCount: number; lastSendAt: number | null; lastError: string | null };
  createdAt: string;
  updatedAt: string;
}

interface Draft {
  name: string;
  type: ChannelView['type'];
  url: string;
  allowPrivate: boolean;
  enabled: boolean;
}

const EMPTY: Draft = { name: '', type: 'slack', url: '', allowPrivate: false, enabled: true };

const TYPES: ChannelView['type'][] = ['slack', 'discord', 'teams', 'ntfy', 'generic'];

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
    setDraft({ name: c.name, type: c.type, url: c.url, allowPrivate: c.allowPrivate, enabled: c.enabled });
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
    if (!/^https?:\/\//i.test(draft.url.trim())) {
      setError(t('notify.admin.error.url'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (editingId) {
        await request(`/api/admin/notify/channels/${encodeURIComponent(editingId)}`, { method: 'PUT', body: JSON.stringify(draft) });
      } else {
        await request('/api/admin/notify/channels', { method: 'POST', body: JSON.stringify(draft) });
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
                  <p className="mt-1 truncate font-mono text-[11px] text-muted-foreground">{c.url}</p>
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

          <label className="block space-y-1">
            <span className="text-xs font-medium">{t('notify.admin.url')}</span>
            <Input value={draft.url} onChange={(e) => set('url', e.target.value)} placeholder="https://hooks.slack.com/services/…" />
            <span className="text-[11px] text-muted-foreground">{t('notify.admin.url.hint')}</span>
          </label>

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