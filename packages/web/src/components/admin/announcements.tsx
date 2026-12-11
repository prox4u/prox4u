import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Megaphone, Pencil, Plus, Save, Trash2, X } from 'lucide-react';
import type { Announcement, AnnouncementTarget } from '@prox4u/shared';
import type { AdminGroup } from '../../lib/auth-api';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Badge } from '../ui/badge';

interface Props {
  groups: AdminGroup[];
}

/** Brouillon du formulaire (création / édition). */
interface Draft {
  textFr: string;
  textEn: string;
  mode: 'all' | 'roles' | 'groups';
  roles: string[];
  groupIds: string[];
  noExpiry: boolean;
  /** valeur d'un <input type="datetime-local"> (locale) */
  expiresLocal: string;
  ackRequired: boolean;
  active: boolean;
}

const EMPTY: Draft = {
  textFr: '',
  textEn: '',
  mode: 'all',
  roles: [],
  groupIds: [],
  noExpiry: true,
  expiresLocal: '',
  ackRequired: false,
  active: true,
};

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

function toLocalInput(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function draftFrom(a: Announcement): Draft {
  return {
    textFr: a.textFr,
    textEn: a.textEn ?? '',
    mode: a.target.mode,
    roles: a.target.roles ?? [],
    groupIds: a.target.groupIds ?? [],
    noExpiry: a.expiresAt == null,
    expiresLocal: a.expiresAt != null ? toLocalInput(a.expiresAt) : '',
    ackRequired: a.ackRequired,
    active: a.active,
  };
}

/**
 * Onglet Administration « Annonces » (bannières in-app — piste G8).
 *
 * CRUD des annonces : texte FR (+ EN optionnel), ciblage (tout le monde /
 * rôles / groupes), expiration, accusé de lecture requis, activation. Les
 * annonces actives, non expirées et non encore accusées s'affichent en
 * bannière pour les utilisateurs ciblés (composant AnnouncementsBanner).
 * Chaque mutation est tracée dans le journal d'audit admin (chaîne HMAC).
 */
export function Announcements({ groups }: Props) {
  const { t } = useTranslation();
  const [items, setItems] = useState<Announcement[] | null>(null);
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const load = useCallback(async () => {
    try {
      const body = await request<{ announcements: Announcement[] }>('/api/admin/announcements');
      setItems(body.announcements);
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

  function toggleIn(list: string[], v: string): string[] {
    return list.includes(v) ? list.filter((x) => x !== v) : [...list, v];
  }

  function startEdit(a: Announcement) {
    setEditingId(a.id);
    setDraft(draftFrom(a));
    setSaved(false);
    setError(null);
  }

  function cancelEdit() {
    setEditingId(null);
    setDraft(EMPTY);
    setError(null);
  }

  async function submit() {
    if (!draft.textFr.trim()) {
      setError(t('announcements.admin.error.textFr'));
      return;
    }
    let target: AnnouncementTarget;
    if (draft.mode === 'roles') {
      if (draft.roles.length === 0) {
        setError(t('announcements.admin.error.roles'));
        return;
      }
      target = { mode: 'roles', roles: draft.roles };
    } else if (draft.mode === 'groups') {
      if (draft.groupIds.length === 0) {
        setError(t('announcements.admin.error.groups'));
        return;
      }
      target = { mode: 'groups', groupIds: draft.groupIds };
    } else {
      target = { mode: 'all' };
    }
    let expiresAt: number | null = null;
    if (!draft.noExpiry) {
      const ms = new Date(draft.expiresLocal).getTime();
      if (!Number.isFinite(ms) || ms <= Date.now()) {
        setError(t('announcements.admin.error.expiry'));
        return;
      }
      expiresAt = ms;
    }
    const payload = {
      textFr: draft.textFr.trim(),
      ...(draft.textEn.trim() ? { textEn: draft.textEn.trim() } : {}),
      target,
      expiresAt,
      ackRequired: draft.ackRequired,
      active: draft.active,
    };
    setBusy(true);
    setError(null);
    try {
      if (editingId) {
        await request(`/api/admin/announcements/${encodeURIComponent(editingId)}`, { method: 'PUT', body: JSON.stringify(payload) });
      } else {
        await request('/api/admin/announcements', { method: 'POST', body: JSON.stringify(payload) });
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

  async function toggleActive(a: Announcement) {
    setBusy(true);
    setError(null);
    try {
      await request(`/api/admin/announcements/${encodeURIComponent(a.id)}`, { method: 'PUT', body: JSON.stringify({ active: !a.active }) });
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function remove(a: Announcement) {
    if (!window.confirm(t('announcements.admin.delete.confirm', { text: a.textFr.slice(0, 60) }))) return;
    setBusy(true);
    setError(null);
    try {
      await request(`/api/admin/announcements/${encodeURIComponent(a.id)}`, { method: 'DELETE' });
      if (editingId === a.id) cancelEdit();
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const selectCls = 'rounded-md border bg-background px-2 py-1.5 text-xs';

  return (
    <div className="flex max-w-4xl flex-col gap-4">
      {error && (
        <p role="alert" className="rounded-lg border border-crit/30 bg-crit/10 px-3 py-2 text-xs text-crit">
          {error}
        </p>
      )}
      {saved && (
        <p role="status" className="rounded-lg border border-ok/30 bg-ok/10 px-3 py-2 text-xs text-ok">
          {t('announcements.admin.saved')}
        </p>
      )}

      <section className="space-y-1">
        <div className="flex items-center gap-2">
          <Megaphone className="h-4 w-4" />
          <h3 className="text-sm font-semibold">{t('announcements.admin.title')}</h3>
        </div>
        <p className="text-xs text-muted-foreground">{t('announcements.admin.hint')}</p>
      </section>

      {/* --- Liste des annonces --- */}
      <section className="space-y-2">
        {items == null ? (
          <div className="rounded-xl border border-dashed px-4 py-6 text-center text-xs text-muted-foreground">…</div>
        ) : items.length === 0 ? (
          <div className="rounded-xl border border-dashed px-4 py-6 text-center text-xs text-muted-foreground">
            {t('announcements.admin.empty')}
          </div>
        ) : (
          items.map((a) => (
            <div key={a.id} className="rounded-lg border p-3">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <p className="whitespace-pre-line text-xs leading-relaxed">{a.textFr}</p>
                  {a.textEn && <p className="mt-1 whitespace-pre-line text-xs leading-relaxed text-muted-foreground">{a.textEn}</p>}
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    <Badge tone={a.active ? 'ok' : 'default'}>{a.active ? t('announcements.admin.active') : t('announcements.admin.inactive')}</Badge>
                    <Badge tone="default">
                      {a.target.mode === 'all'
                        ? t('announcements.admin.targetAll')
                        : a.target.mode === 'roles'
                          ? t('announcements.admin.targetRoles', { n: (a.target.roles ?? []).length })
                          : t('announcements.admin.targetGroups', { n: (a.target.groupIds ?? []).length })}
                    </Badge>
                    {a.expiresAt != null && (
                      <Badge tone="default">{t('announcements.admin.expires', { date: new Date(a.expiresAt).toLocaleString() })}</Badge>
                    )}
                    {a.ackRequired && (
                      <Badge tone="warn">
                        {t('announcements.admin.ackCount', { n: a.acknowledgedBy.length })}
                      </Badge>
                    )}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <Button variant="ghost" size="sm" onClick={() => void toggleActive(a)} disabled={busy}>
                    {a.active ? t('announcements.admin.deactivate') : t('announcements.admin.activate')}
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => startEdit(a)} disabled={busy} title={t('announcements.admin.edit')}>
                    <Pencil className="h-3.5 w-3.5" />
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => void remove(a)} disabled={busy} title={t('announcements.admin.delete')}>
                    <Trash2 className="h-3.5 w-3.5 text-crit" />
                  </Button>
                </div>
              </div>
            </div>
          ))
        )}
      </section>

      {/* --- Formulaire création / édition --- */}
      <section className="space-y-3 rounded-xl border p-4">
        <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          {editingId ? t('announcements.admin.editTitle') : t('announcements.admin.createTitle')}
        </h4>

        <label className="block space-y-1">
          <span className="text-xs font-medium">{t('announcements.admin.textFr')}</span>
          <textarea
            value={draft.textFr}
            onChange={(e) => set('textFr', e.target.value)}
            rows={2}
            maxLength={500}
            className="w-full rounded-md border bg-background px-2 py-1.5 text-xs"
          />
        </label>
        <label className="block space-y-1">
          <span className="text-xs font-medium">{t('announcements.admin.textEn')}</span>
          <textarea
            value={draft.textEn}
            onChange={(e) => set('textEn', e.target.value)}
            rows={2}
            maxLength={500}
            className="w-full rounded-md border bg-background px-2 py-1.5 text-xs"
          />
        </label>

        <div className="flex flex-wrap items-end gap-4">
          <label className="space-y-1">
            <span className="block text-xs font-medium">{t('announcements.admin.target')}</span>
            <select value={draft.mode} onChange={(e) => set('mode', e.target.value as Draft['mode'])} className={selectCls}>
              <option value="all">{t('announcements.admin.targetAllOpt')}</option>
              <option value="roles">{t('announcements.admin.targetRolesOpt')}</option>
              <option value="groups">{t('announcements.admin.targetGroupsOpt')}</option>
            </select>
          </label>

          {draft.mode === 'roles' && (
            <div className="space-y-1">
              <span className="block text-xs font-medium">{t('announcements.admin.roles')}</span>
              <div className="flex gap-3">
                {(['admin', 'user'] as const).map((r) => (
                  <label key={r} className="flex items-center gap-1.5 text-xs">
                    <input type="checkbox" checked={draft.roles.includes(r)} onChange={() => set('roles', toggleIn(draft.roles, r))} />
                    {t(`role.${r}`)}
                  </label>
                ))}
              </div>
            </div>
          )}

          {draft.mode === 'groups' && (
            <div className="space-y-1">
              <span className="block text-xs font-medium">{t('announcements.admin.groups')}</span>
              {groups.length === 0 ? (
                <p className="text-xs text-muted-foreground">{t('announcements.admin.noGroups')}</p>
              ) : (
                <div className="flex flex-wrap gap-3">
                  {groups.map((g) => (
                    <label key={g.id} className="flex items-center gap-1.5 text-xs">
                      <input type="checkbox" checked={draft.groupIds.includes(g.id)} onChange={() => set('groupIds', toggleIn(draft.groupIds, g.id))} />
                      {g.name}
                    </label>
                  ))}
                </div>
              )}
            </div>
          )}

          <div className="space-y-1">
            <span className="block text-xs font-medium">{t('announcements.admin.expiry')}</span>
            <label className="flex items-center gap-1.5 text-xs">
              <input type="checkbox" checked={draft.noExpiry} onChange={(e) => set('noExpiry', e.target.checked)} />
              {t('announcements.admin.noExpiry')}
            </label>
            {!draft.noExpiry && (
              <Input type="datetime-local" value={draft.expiresLocal} onChange={(e) => set('expiresLocal', e.target.value)} className="w-52" />
            )}
          </div>

          <label className="flex items-center gap-1.5 text-xs">
            <input type="checkbox" checked={draft.ackRequired} onChange={(e) => set('ackRequired', e.target.checked)} />
            {t('announcements.admin.ackRequired')}
          </label>
          <label className="flex items-center gap-1.5 text-xs">
            <input type="checkbox" checked={draft.active} onChange={(e) => set('active', e.target.checked)} />
            {t('announcements.admin.activeOpt')}
          </label>
        </div>

        <div className="flex items-center gap-2">
          <Button variant="outline" size="md" onClick={() => void submit()} disabled={busy}>
            {editingId ? <Save className="h-3.5 w-3.5" /> : <Plus className="h-3.5 w-3.5" />}
            {editingId ? t('announcements.admin.saveEdit') : t('announcements.admin.create')}
          </Button>
          {editingId && (
            <Button variant="ghost" size="md" onClick={cancelEdit} disabled={busy}>
              <X className="h-3.5 w-3.5" /> {t('announcements.admin.cancel')}
            </Button>
          )}
        </div>
        <p className="text-[11px] text-muted-foreground">{t('announcements.admin.auditNote')}</p>
      </section>
    </div>
  );
}