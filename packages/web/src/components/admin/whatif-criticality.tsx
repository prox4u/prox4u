import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Plus, Save, ShieldAlert, X } from 'lucide-react';
import { fetchWhatIfCriticalityAdmin, putWhatIfCriticalityAdmin, type WhatIfCriticalityAdminResponse } from '../../core/api/apiClient';
import { Button } from '../ui/button';
import { Input } from '../ui/input';

/**
 * Onglet Administration « What-if » (fichier whatif-criticality.json —
 * E5 GitHub #52) : édition des poids PAR TAG PVE (défauts intégrés critical ×3
 * / important ×2), des surcharges PAR VMID (prioritaires sur les tags) et de la
 * GRAVITÉ PAR OUTCOME (W1, plan 29 — échelle « gravité de l'impact », 5 kinds
 * fixes). Validation serveur (vmid numérique, poids bornés 0–1000) — payload
 * invalide rejeté (400) sans rien écrire. Écriture atomique + audit HMAC.
 */
/** W1 (plan 29) — kinds d'outcome (contrat closed, même liste que le serveur). */
const OUTCOME_KINDS = ['down', 'restarted', 'degraded', 'moved', 'unknown'] as const;

export function WhatIfCriticality() {
  const { t } = useTranslation();
  const [cfg, setCfg] = useState<WhatIfCriticalityAdminResponse | null>(null);
  const [tagDrafts, setTagDrafts] = useState<Array<{ tag: string; weight: string }>>([]);
  const [vmDrafts, setVmDrafts] = useState<Array<{ vmid: string; weight: string }>>([]);
  // W8.1 (plan 10) — poids par pool PVE (même pattern que les tags).
  const [poolDrafts, setPoolDrafts] = useState<Array<{ pool: string; weight: string }>>([]);
  const [outcomeDrafts, setOutcomeDrafts] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetchWhatIfCriticalityAdmin();
      setCfg(res);
      // Tags = fusion défauts ⊕ fichier (l'admin édite la vue EFFECTIVE).
      const merged: Record<string, number> = { ...res.defaults.tagWeights, ...(res.file.tagWeights ?? {}) };
      setTagDrafts(Object.entries(merged).map(([tag, weight]) => ({ tag, weight: String(weight) })));
      setVmDrafts(Object.entries(res.file.vms ?? {}).map(([vmid, weight]) => ({ vmid, weight: String(weight) })));
      // W8.1 : poids par pool (fichier brut — aucun défaut intégré).
      setPoolDrafts(Object.entries(res.file.poolWeights ?? {}).map(([pool, weight]) => ({ pool, weight: String(weight) })));
      // W1 : gravité par outcome = fusion défauts ⊕ fichier (5 kinds fixes).
      const mergedOutcome: Record<string, number> = { ...(res.defaults.outcomeWeights ?? {}), ...(res.file.outcomeWeights ?? {}) };
      setOutcomeDrafts(Object.fromEntries(OUTCOME_KINDS.map((k) => [k, String(mergedOutcome[k] ?? 0)])));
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
      const tagWeights: Record<string, number> = {};
      for (const { tag, weight } of tagDrafts) {
        if (tag.trim() === '') continue;
        const n = weight !== '' ? Number(weight) : cfg.defaults.tagWeights[tag.trim()] ?? 1;
        if (!Number.isFinite(n) || n < 0 || n > 1000) throw new Error(t('whatif.admin.badNumber', { field: tag }));
        tagWeights[tag.trim()] = n;
      }
      const vms: Record<string, number> = {};
      for (const { vmid, weight } of vmDrafts) {
        if (vmid.trim() === '') continue;
        // W8.1 (plan 10) — clés : endpoint/vmid, joker */vmid (tous clusters)
        // ou legacy VMID nu (migré côté serveur à l'écriture).
        if (!/^(\d+|[A-Za-z0-9._-]+\/\d+|\*\/\d+)$/.test(vmid.trim())) throw new Error(t('whatif.admin.badVmid', { field: vmid }));
        const n = weight !== '' ? Number(weight) : 1;
        if (!Number.isFinite(n) || n < 0 || n > 1000) throw new Error(t('whatif.admin.badNumber', { field: vmid }));
        vms[vmid.trim()] = n;
      }
      // W8.1 : poids par pool — même validation que les tags.
      const poolWeights: Record<string, number> = {};
      for (const { pool, weight } of poolDrafts) {
        if (pool.trim() === '') continue;
        const n = weight !== '' ? Number(weight) : 1;
        if (!Number.isFinite(n) || n < 0 || n > 1000) throw new Error(t('whatif.admin.badNumber', { field: pool }));
        poolWeights[pool.trim()] = n;
      }
      // W1 : gravité par outcome — les 5 kinds fixes sont TOUJOURS écrits.
      const outcomeWeights: Record<string, number> = {};
      for (const k of OUTCOME_KINDS) {
        const raw = outcomeDrafts[k] ?? '';
        const n = raw !== '' ? Number(raw) : NaN;
        if (!Number.isFinite(n) || n < 0 || n > 1000) throw new Error(t('whatif.admin.badNumber', { field: k }));
        outcomeWeights[k] = n;
      }
      await putWhatIfCriticalityAdmin({ tagWeights, vms, poolWeights, outcomeWeights });
      setMsg({ ok: true, text: t('whatif.admin.saved') });
      void load();
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setSaving(false);
    }
  };

  if (!cfg) return <div className="p-4 text-xs text-muted-foreground">{t('whatif.admin.loading')}</div>;

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            <ShieldAlert className="h-4 w-4" />
            {t('whatif.admin.title')}
          </h2>
          <p className="mt-1 max-w-2xl text-xs text-muted-foreground">{t('whatif.admin.hint')}</p>
        </div>
        <Button variant="outline" size="md" onClick={() => void save()} disabled={saving}>
          <Save className="h-3.5 w-3.5" />
          {t('whatif.admin.save')}
        </Button>
      </div>

      {msg && (
        <div className={`rounded-xl border p-2 text-xs ${msg.ok ? 'border-ok/40 bg-ok/10 text-ok' : 'border-crit/40 bg-crit/10 text-crit'}`}>
          {msg.text}
        </div>
      )}

      <div className="rounded-xl border bg-card p-3">
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('whatif.admin.tagWeights')}</h3>
        <p className="mb-2 text-xs text-muted-foreground">{t('whatif.admin.tagWeightsHint')}</p>
        <div className="space-y-1.5">
          {tagDrafts.map((row, i) => (
            <div key={i} className="flex items-center gap-2">
              <Input
                className="h-8 w-40"
                placeholder="tag"
                value={row.tag}
                onChange={(e) => setTagDrafts((d) => d.map((r, j) => (j === i ? { ...r, tag: e.target.value } : r)))}
              />
              <Input
                type="number"
                step="any"
                min="0"
                max="1000"
                className="h-8 w-24"
                value={row.weight}
                onChange={(e) => setTagDrafts((d) => d.map((r, j) => (j === i ? { ...r, weight: e.target.value } : r)))}
              />
              <button
                className="text-muted-foreground hover:text-crit"
                onClick={() => setTagDrafts((d) => d.filter((_, j) => j !== i))}
                aria-label={t('whatif.admin.remove')}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
        </div>
        <button
          className="mt-2 flex items-center gap-1 text-xs text-muted-foreground underline"
          onClick={() => setTagDrafts((d) => [...d, { tag: '', weight: '' }])}
        >
          <Plus className="h-3 w-3" />
          {t('whatif.admin.addTag')}
        </button>
      </div>

      <div className="rounded-xl border bg-card p-3">
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('whatif.admin.vmOverrides')}</h3>
        <p className="mb-2 text-xs text-muted-foreground">{t('whatif.admin.vmOverridesHint')}</p>
        <div className="space-y-1.5">
          {vmDrafts.map((row, i) => (
            <div key={i} className="flex items-center gap-2">
              <Input
                className="h-8 w-44"
                placeholder="endpoint/vmid"
                value={row.vmid}
                onChange={(e) => setVmDrafts((d) => d.map((r, j) => (j === i ? { ...r, vmid: e.target.value } : r)))}
              />
              <Input
                type="number"
                step="any"
                min="0"
                max="1000"
                className="h-8 w-24"
                value={row.weight}
                onChange={(e) => setVmDrafts((d) => d.map((r, j) => (j === i ? { ...r, weight: e.target.value } : r)))}
              />
              <button
                className="text-muted-foreground hover:text-crit"
                onClick={() => setVmDrafts((d) => d.filter((_, j) => j !== i))}
                aria-label={t('whatif.admin.remove')}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
        </div>
        <button
          className="mt-2 flex items-center gap-1 text-xs text-muted-foreground underline"
          onClick={() => setVmDrafts((d) => [...d, { vmid: '', weight: '' }])}
        >
          <Plus className="h-3 w-3" />
          {t('whatif.admin.addVm')}
        </button>
      </div>

      {/* W8.1 (plan 10) — poids par pool PVE (appliqué après les tags) */}
      <div className="rounded-xl border bg-card p-3">
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('whatif.admin.poolWeights')}</h3>
        <p className="mb-2 text-xs text-muted-foreground">{t('whatif.admin.poolWeightsHint')}</p>
        <div className="space-y-1.5">
          {poolDrafts.map((row, i) => (
            <div key={i} className="flex items-center gap-2">
              <Input
                className="h-8 w-40"
                placeholder="pool"
                value={row.pool}
                onChange={(e) => setPoolDrafts((d) => d.map((r, j) => (j === i ? { ...r, pool: e.target.value } : r)))}
              />
              <Input
                type="number"
                step="any"
                min="0"
                max="1000"
                className="h-8 w-24"
                value={row.weight}
                onChange={(e) => setPoolDrafts((d) => d.map((r, j) => (j === i ? { ...r, weight: e.target.value } : r)))}
              />
              <button
                className="text-muted-foreground hover:text-crit"
                onClick={() => setPoolDrafts((d) => d.filter((_, j) => j !== i))}
                aria-label={t('whatif.admin.remove')}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
        </div>
        <button
          className="mt-2 flex items-center gap-1 text-xs text-muted-foreground underline"
          onClick={() => setPoolDrafts((d) => [...d, { pool: '', weight: '' }])}
        >
          <Plus className="h-3 w-3" />
          {t('whatif.admin.addPool')}
        </button>
      </div>

      {/* W1 (plan 29) — gravité par outcome (5 kinds fixes, échelle « gravité de l'impact ») */}
      <div className="rounded-xl border bg-card p-3">
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('whatif.admin.outcomeWeights')}</h3>
        <p className="mb-2 text-xs text-muted-foreground">{t('whatif.admin.outcomeWeightsHint')}</p>
        <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
          {OUTCOME_KINDS.map((k) => (
            <label key={k} className="flex items-center justify-between gap-2 text-xs">
              <span className="text-muted-foreground">{t(`whatif.kind.${k}`)}</span>
              <Input
                type="number"
                step="any"
                min="0"
                max="1000"
                className="h-8 w-24"
                value={outcomeDrafts[k] ?? ''}
                onChange={(e) => setOutcomeDrafts((d) => ({ ...d, [k]: e.target.value }))}
              />
            </label>
          ))}
        </div>
      </div>
    </div>
  );
}