import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Coins, Save } from 'lucide-react';
import { fetchChargebackAdmin, putChargebackAdmin, type ChargebackAdminResponse } from '../../core/api/apiClient';
import { useMulti } from '../../core/data/use-endpoint';
import { Button } from '../ui/button';
import { Input } from '../ui/input';

/**
 * Onglet Administration « Coûts & énergie » (fichier chargeback.json —
 * lot 3 GitHub #51) : édition par formulaire des taux du modèle linéaire
 * (E1 chargeback €), des paramètres énergie (E2) et des overrides PAR
 * ENDPOINT. Les profils par nœud (`nodes: {"endpoint/nœud": {...}}`) restent
 * éditables dans le fichier (shape documentée dans la notice /docs/costs).
 *
 * Validation serveur (champs taux bornés ≥ 0, endpoints connus) — payload
 * invalide rejeté (400) sans rien écrire. Écriture atomique + audit HMAC.
 */

const LABELS: Record<string, { fr: string; en: string }> = {
  cpuCoreHourEur: { fr: '€ / cœur · heure', en: '€ / core · hour' },
  ramGbHourEur: { fr: '€ / Go RAM · heure', en: '€ / GB RAM · hour' },
  storageGbMonthEur: { fr: '€ / Go · mois', en: '€ / GB · month' },
  kwhEur: { fr: '€ / kWh', en: '€ / kWh' },
  co2KgPerKwh: { fr: 'kg CO₂ / kWh', en: 'kg CO₂ / kWh' },
  pue: { fr: 'PUE', en: 'PUE' },
  idleW: { fr: 'W au repos (hôte)', en: 'idle W (host)' },
  maxW: { fr: 'W max (hôte)', en: 'max W (host)' },
  wPerGbRam: { fr: 'W / Go RAM (hôte)', en: 'W / GB RAM (host)' },
};

export function ChargebackConfig() {
  const { t, i18n } = useTranslation();
  const isFr = i18n.language?.startsWith('fr');
  // useMulti() + useMemo : dérivation hors du sélecteur zustand (React #185).
  const multi = useMulti();
  const endpoints = useMemo(() => multi?.endpoints ?? [], [multi]);
  const [cfg, setCfg] = useState<ChargebackAdminResponse | null>(null);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [endpointDrafts, setEndpointDrafts] = useState<Record<string, Record<string, string>>>({});
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetchChargebackAdmin();
      setCfg(res);
      const d: Record<string, string> = {};
      for (const k of res.rateKeys) d[k] = String(res.file.default?.[k] ?? res.defaults[k]);
      setDraft(d);
      const ed: Record<string, Record<string, string>> = {};
      for (const [ep, rates] of Object.entries(res.file.endpoints ?? {})) {
        ed[ep] = {};
        for (const [k, v] of Object.entries(rates)) ed[ep]![k] = String(v);
      }
      setEndpointDrafts(ed);
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const save = async () => {
    if (!cfg) return;
    setSaving(true);
    setMsg(null);
    try {
      const def: Record<string, number> = {};
      for (const k of cfg.rateKeys) {
        const raw = draft[k];
        const n = raw != null && raw !== '' ? Number(raw) : cfg.defaults[k];
        if (!Number.isFinite(n) || n < 0) throw new Error(t('costs.admin.badNumber', { field: k }));
        def[k] = n;
      }
      const eps: Record<string, Record<string, number>> = {};
      for (const [ep, rates] of Object.entries(endpointDrafts)) {
        const out: Record<string, number> = {};
        for (const [k, raw] of Object.entries(rates)) {
          if (raw == null || raw === '') continue;
          const n = Number(raw);
          if (!Number.isFinite(n) || n < 0) throw new Error(t('costs.admin.badNumber', { field: `${ep}.${k}` }));
          out[k] = n;
        }
        if (Object.keys(out).length > 0) eps[ep] = out;
      }
      await putChargebackAdmin({ default: def, endpoints: eps });
      setMsg({ ok: true, text: t('costs.admin.saved') });
      void load();
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setSaving(false);
    }
  };

  if (!cfg) return <div className="p-4 text-xs text-muted-foreground">{t('costs.admin.loading')}</div>;

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            <Coins className="h-4 w-4" />
            {t('costs.admin.title')}
          </h2>
          <p className="mt-1 max-w-2xl text-xs text-muted-foreground">{t('costs.admin.hint')}</p>
        </div>
        <Button variant="outline" size="md" onClick={() => void save()} disabled={saving}>
          <Save className="h-3.5 w-3.5" />
          {t('costs.admin.save')}
        </Button>
      </div>

      {msg && (
        <div className={`rounded-xl border p-2 text-xs ${msg.ok ? 'border-ok/40 bg-ok/10 text-ok' : 'border-crit/40 bg-crit/10 text-crit'}`}>
          {msg.text}
        </div>
      )}

      <div className="rounded-xl border bg-card p-3">
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('costs.admin.defaults')}</h3>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {cfg.rateKeys.map((k) => (
            <label key={k} className="block text-xs">
              <span className="text-muted-foreground">{LABELS[k] ? (isFr ? LABELS[k]!.fr : LABELS[k]!.en) : k}</span>
              <Input
                type="number"
                step="any"
                min="0"
                className="mt-1 h-8"
                value={draft[k] ?? ''}
                onChange={(e) => setDraft((d) => ({ ...d, [k]: e.target.value }))}
              />
            </label>
          ))}
        </div>
      </div>

      <div className="rounded-xl border bg-card p-3">
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('costs.admin.endpointOverrides')}</h3>
        {endpoints.length === 0 && <div className="text-xs text-muted-foreground">{t('costs.admin.noEndpoints')}</div>}
        <div className="space-y-3">
          {endpoints.map((ep) => (
            <div key={ep.id} className="rounded-lg border p-2">
              <div className="mb-1 flex items-center justify-between">
                <span className="text-xs font-medium">{ep.name}</span>
                <button
                  className="text-xs text-muted-foreground underline"
                  onClick={() =>
                    setEndpointDrafts((d) => {
                      const next = { ...d };
                      delete next[ep.id];
                      return next;
                    })
                  }
                >
                  {t('costs.admin.clear')}
                </button>
              </div>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
                {cfg.rateKeys.map((k) => (
                  <label key={k} className="block text-xs">
                    <span className="text-muted-foreground">{LABELS[k] ? (isFr ? LABELS[k]!.fr : LABELS[k]!.en) : k}</span>
                    <Input
                      type="number"
                      step="any"
                      min="0"
                      placeholder={String(cfg.defaults[k])}
                      className="mt-1 h-8"
                      value={endpointDrafts[ep.id]?.[k] ?? ''}
                      onChange={(e) =>
                        setEndpointDrafts((d) => ({ ...d, [ep.id]: { ...(d[ep.id] ?? {}), [k]: e.target.value } }))
                      }
                    />
                  </label>
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}