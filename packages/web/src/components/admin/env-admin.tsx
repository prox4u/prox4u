import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { KeyRound, Save } from 'lucide-react';
import { adminApi, type EnvState } from '../../lib/auth-api';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Input } from '../ui/input';

/**
 * Onglet Administration « Environnement (.env) » (plan 74 — lot ③ du plan 73
 * reporté) : éditeur WRITE-ONLY TOTAL du `.env` du serveur. Les valeurs ne
 * sont JAMAIS relues ni renvoyées (posture clusters.json : champ vide =
 * CONSERVER). Le `.env` est boot-seul → toute écriture affiche « redémarrage
 * requis ». Traçabilité : journal d'audit admin (noms de clés seulement) +
 * backup `.bak` + chmod 600 côté serveur.
 */
export function EnvAdmin() {
  const { t } = useTranslation();
  const [data, setData] = useState<EnvState | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await adminApi.env());
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function save() {
    const patch: Record<string, string> = {};
    for (const [k, v] of Object.entries(values)) if (v.trim() !== '') patch[k] = v;
    if (Object.keys(patch).length === 0) {
      setMsg(t('admin.env.noop'));
      return;
    }
    setBusy(true);
    setError(null);
    setMsg(null);
    try {
      const res = await adminApi.saveEnv(patch);
      setMsg(t('admin.env.saved', { n: res.updated.length + res.added.length }));
      setValues({});
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const field = 'w-full rounded-md border bg-background px-2 py-1 text-xs';
  const hmacEdited = (values['AUDIT_HMAC_KEY'] ?? '').trim() !== '';

  return (
    <div className="flex max-w-5xl flex-col gap-4">
      <section className="space-y-1">
        <div className="flex items-center gap-2">
          <KeyRound className="h-4 w-4" />
          <h3 className="text-sm font-semibold">{t('admin.env.title')}</h3>
        </div>
        <p className="text-xs text-muted-foreground">{t('admin.env.hint')}</p>
      </section>

      {error && (
        <p role="alert" className="rounded-lg border border-crit/30 bg-crit/10 px-3 py-2 text-xs text-crit">
          {error}
        </p>
      )}
      {msg && (
        <p role="status" className="rounded-lg border border-ok/30 bg-ok/10 px-3 py-2 text-xs text-ok">
          {msg}
        </p>
      )}
      {hmacEdited && (
        <p className="rounded-lg border border-crit/30 bg-crit/10 px-3 py-2 text-xs text-crit">{t('admin.env.hmacWarn')}</p>
      )}

      {!data ? (
        <div className="rounded-xl border border-dashed px-4 py-10 text-center text-xs text-muted-foreground">…</div>
      ) : (
        data.themes.map((theme) => (
          <section key={theme.id} className="space-y-1">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              {t(`admin.env.theme.${theme.id}`)}
            </h4>
            {theme.keys.map((k) => (
              <div key={k.key} className="grid grid-cols-1 items-center gap-2 rounded-lg border px-3 py-1.5 sm:grid-cols-[16rem_7rem_1fr]">
                <span className="break-all font-mono text-[11px]">{k.key}</span>
                <span>
                  <Badge tone={k.isSet ? 'ok' : 'default'}>{k.isSet ? t('admin.env.set') : t('admin.env.absent')}</Badge>
                  {k.sensitive && (
                    <span className="ml-2 text-[10px] text-muted-foreground">{t('admin.env.secret')}</span>
                  )}
                </span>
                <Input
                  className={field}
                  type={k.sensitive ? 'password' : 'text'}
                  value={values[k.key] ?? ''}
                  placeholder={k.isSet ? t('admin.env.keepEmpty') : t('admin.env.placeholderNew')}
                  onChange={(e) => setValues({ ...values, [k.key]: e.target.value })}
                />
              </div>
            ))}
          </section>
        ))
      )}

      <div className="flex items-center gap-2">
        <Button variant="outline" size="md" onClick={() => void save()} disabled={busy || !data}>
          <Save className="h-3.5 w-3.5" /> {busy ? '…' : t('admin.env.save')}
        </Button>
        <Button variant="ghost" size="md" onClick={() => setValues({})} disabled={busy}>
          {t('admin.env.cancel')}
        </Button>
      </div>

      <p className="text-[11px] text-muted-foreground">{t('admin.env.auditNote')}</p>
    </div>
  );
}