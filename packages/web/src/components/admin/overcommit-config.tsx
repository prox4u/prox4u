import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Gauge, RotateCcw, Save } from 'lucide-react';
import type { OvercommitConfig } from '@prox4u/shared';
import { Button } from '../ui/button';
import { CollapsibleSection } from '../ui/collapsible-section';
import { Input } from '../ui/input';

/**
 * Onglet Administration « Seuils d'usage » (fichier overcommit.json).
 *
 * Édite la politique de surallocation COMPLÈTE (choix utilisateur 2026-12-11) :
 *  - seuils d'usage warn/crit (%) — code couleur + bandes et LIGNES markLine
 *    des graphiques (badges, barres, matrices inclus) ;
 *  - provision hôte RAM (ajoutée au numérateur du ratio RAM) ;
 *  - échelles de surallocation CPU/RAM/Disque (ratio alloué/physique : ok ≤
 *    okMax < warn ≤ warnMax < crit) ;
 *  - seuils du risque dynamique (pire cas Σ p95 7 j par VM vs capacité).
 *
 * Validation serveur (même schéma zod que le chargement fichier : critPct ≥
 * warnPct, bornes, warnMax ≥ okMax…) — un payload invalide est rejeté (400)
 * sans rien écrire. Écriture atomique de overcommit.json + rechargement
 * immédiat → la nouvelle config est poussée en WS : graphiques/badges/barres
 * se mettent à jour sans recharger la page. Chaque sauvegarde est tracée dans
 * le journal d'audit admin (chaîne HMAC).
 */

/** Champs éditables du formulaire, aplatis en chemins pointillés. */
const FIELDS = [
  'usage.warnPct',
  'usage.critPct',
  'hostRamProvisionPct',
  'cpu.okMax',
  'cpu.warnMax',
  'ram.okMax',
  'ram.warnMax',
  'disk.okMax',
  'disk.warnMax',
  'risk.warnPct',
  'risk.critPct',
  'risk.warnRatio',
  'risk.critRatio',
] as const;
type Field = (typeof FIELDS)[number];

function getPath(obj: unknown, key: string): unknown {
  return key.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], obj);
}

function setPath(obj: Record<string, unknown>, key: string, value: number): void {
  const parts = key.split('.');
  let cur = obj;
  for (const p of parts.slice(0, -1)) {
    cur[p] = (cur[p] ?? {}) as Record<string, unknown>;
    cur = cur[p] as Record<string, unknown>;
  }
  cur[parts[parts.length - 1]] = value;
}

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

export function OvercommitConfig() {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<Record<Field, string>>({} as Record<Field, string>);
  const [file, setFile] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const apply = useCallback((res: { config: OvercommitConfig; file: string }) => {
    setFile(res.file);
    const next = {} as Record<Field, string>;
    for (const f of FIELDS) next[f] = String(getPath(res.config, f) ?? '');
    setDraft(next);
  }, []);

  const load = useCallback(async () => {
    try {
      apply(await request<{ config: OvercommitConfig; file: string }>('/api/admin/overcommit'));
      setError(null);
      setSaved(false);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [apply]);

  useEffect(() => { void load(); }, [load]);

  function set(field: Field, val: string) {
    setSaved(false);
    setDraft((d) => ({ ...d, [field]: val }));
  }

  async function save() {
    // Tous les champs sont requis (formulaire complet) — valeur non numérique
    // → erreur locale explicite (le serveur validera de toute façon).
    const payload: Record<string, unknown> = {};
    for (const f of FIELDS) {
      const v = Number(draft[f]);
      if (!Number.isFinite(v)) {
        setError(t('overcommitConfig.invalidField', { field: f }));
        return;
      }
      setPath(payload, f, v);
    }
    setBusy(true);
    setError(null);
    try {
      apply(await request<{ config: OvercommitConfig; file: string }>('/api/admin/overcommit', {
        method: 'PUT',
        body: JSON.stringify(payload),
      }));
      setSaved(true);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const num = (field: Field, opts: { min?: number; step?: number } = {}) => (
    <Input
      type="number"
      value={draft[field] ?? ''}
      min={opts.min ?? 0}
      step={opts.step ?? 1}
      onChange={(e) => set(field, e.target.value)}
      className="w-24"
    />
  );

  const row = (label: string, fields: Array<[Field, string]>) => (
    <div key={label} className="flex flex-wrap items-center gap-x-6 gap-y-2">
      <span className="w-28 shrink-0 text-xs font-medium">{label}</span>
      {fields.map(([f, lbl]) => (
        <label key={f} className="flex items-center gap-2 text-xs text-muted-foreground">
          {lbl} {num(f)}
        </label>
      ))}
    </div>
  );

  return (
    <div className="flex max-w-4xl flex-col gap-4">
      {error && (
        <p role="alert" className="rounded-lg border border-crit/30 bg-crit/10 px-3 py-2 text-xs text-crit">
          {t('overcommitConfig.error', { msg: error })}
        </p>
      )}
      {saved && (
        <p role="status" className="rounded-lg border border-ok/30 bg-ok/10 px-3 py-2 text-xs text-ok">
          {t('overcommitConfig.saved')}
        </p>
      )}

      <CollapsibleSection
        title={
          <span className="flex items-center gap-2">
            <Gauge className="h-4 w-4 text-muted-foreground" aria-hidden />
            {t('overcommitConfig.title')}
          </span>
        }
        defaultOpen
      >
        <div className="space-y-4 p-4">
          <p className="text-xs text-muted-foreground">{t('overcommitConfig.hint')}</p>
          {file && <p className="break-all text-[11px] text-muted-foreground/70">{file}</p>}

          <section className="space-y-2">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('overcommitConfig.usageTitle')}</h4>
            {row(t('overcommitConfig.usage'), [
              ['usage.warnPct', t('overcommitConfig.warn')],
              ['usage.critPct', t('overcommitConfig.crit')],
            ])}
            {row(t('overcommitConfig.provision'), [['hostRamProvisionPct', '%']])}
          </section>

          <section className="space-y-2">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('overcommitConfig.scaleTitle')}</h4>
            {row(t('overcommitConfig.cpu'), [
              ['cpu.okMax', t('overcommitConfig.okMax')],
              ['cpu.warnMax', t('overcommitConfig.warnMax')],
            ])}
            {row(t('overcommitConfig.ram'), [
              ['ram.okMax', t('overcommitConfig.okMax')],
              ['ram.warnMax', t('overcommitConfig.warnMax')],
            ])}
            {row(t('overcommitConfig.disk'), [
              ['disk.okMax', t('overcommitConfig.okMax')],
              ['disk.warnMax', t('overcommitConfig.warnMax')],
            ])}
          </section>

          <section className="space-y-2">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('overcommitConfig.riskTitle')}</h4>
            {row(t('overcommitConfig.risk'), [
              ['risk.warnPct', `${t('overcommitConfig.warn')} (%)`],
              ['risk.critPct', `${t('overcommitConfig.crit')} (%)`],
              ['risk.warnRatio', `${t('overcommitConfig.warn')} (×)`],
              ['risk.critRatio', `${t('overcommitConfig.crit')} (×)`],
            ])}
          </section>

          <div className="flex items-center gap-2">
            <Button variant="outline" size="md" onClick={() => void save()} disabled={busy}>
              <Save className="h-3.5 w-3.5" /> {busy ? '…' : t('overcommitConfig.save')}
            </Button>
            <Button variant="ghost" size="md" onClick={() => void load()} disabled={busy}>
              <RotateCcw className="h-3.5 w-3.5" /> {t('overcommitConfig.reload')}
            </Button>
          </div>
          <p className="text-[11px] text-muted-foreground">
            {t('overcommitConfig.auditNote')}
          </p>
        </div>
      </CollapsibleSection>
    </div>
  );
}
