import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { HeartPulse, RotateCcw, Save } from 'lucide-react';
import type { HealthBackupConfig } from '@prox4u/shared';
import { Button } from '../ui/button';
import { Input } from '../ui/input';

/**
 * Onglet Administration « Health Score » (health.json section `backup` —
 * plan 28). Édite UNIQUEMENT la pénalité « Backup » du Health Score
 * (DÉSACTIVÉE par défaut) : limite aux VMs DÉMARRÉES (une VM arrêtée avec
 * un vieux backup n'est pas un risque RPO tant qu'elle est éteinte) :
 *  - sans AUCUN fichier de backup (templates exclus) → points `runningNoBackup` ;
 *  - backup plus vieux que `staleHours` (âge strictement supérieur) → points `stale`.
 *
 * Le PUT ne remplace JAMAIS health.json en entier : le serveur fusionne la
 * section `backup` avec le fichier DISQUE (seuils / pénalités existants
 * PRÉSERVÉS), valide par zod (400 sans rien écrire si invalide), écrit de
 * façon atomique et recharge immédiatement. Chaque sauvegarde est tracée
 * dans le journal d'audit admin (chaîne HMAC) — pattern overcommit-config.
 */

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

export function HealthBackupConfig() {
  const { t } = useTranslation();
  const [enabled, setEnabled] = useState(false);
  const [staleHours, setStaleHours] = useState('');
  const [runningNoBackup, setRunningNoBackup] = useState('');
  const [stale, setStale] = useState('');
  const [file, setFile] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const apply = useCallback((res: { config: HealthBackupConfig; file: string }) => {
    setFile(res.file);
    setEnabled(res.config.enabled);
    setStaleHours(String(res.config.staleHours));
    setRunningNoBackup(String(res.config.runningNoBackup));
    setStale(String(res.config.stale));
  }, []);

  const load = useCallback(async () => {
    try {
      apply(await request<{ config: HealthBackupConfig; file: string }>('/api/admin/health-backup'));
      setError(null);
      setSaved(false);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [apply]);

  useEffect(() => {
    void load();
  }, [load]);

  async function save() {
    // Validation locale mirroir du schéma serveur (le serveur re-valide de
    // toute façon — 400 `bad-health-backup` sans rien écrire si invalide).
    const sh = Number(staleHours);
    const rnb = Number(runningNoBackup);
    const st = Number(stale);
    if (!Number.isFinite(sh) || sh <= 0 || !Number.isFinite(rnb) || rnb < 0 || !Number.isFinite(st) || st < 0) {
      setError(t('admin.health.invalidField'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      apply(
        await request<{ config: HealthBackupConfig; file: string }>('/api/admin/health-backup', {
          method: 'PUT',
          body: JSON.stringify({ enabled, staleHours: sh, runningNoBackup: rnb, stale: st }),
        }),
      );
      setSaved(true);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const num = (value: string, onChange: (v: string) => void, min: number) => (
    <Input
      type="number"
      value={value}
      min={min}
      step={1}
      onChange={(e) => {
        setSaved(false);
        onChange(e.target.value);
      }}
      className="w-24"
    />
  );

  return (
    <div className="flex max-w-4xl flex-col gap-4">
      {error && (
        <p role="alert" className="rounded-lg border border-crit/30 bg-crit/10 px-3 py-2 text-xs text-crit">
          {t('admin.health.error', { msg: error })}
        </p>
      )}
      {saved && (
        <p role="status" className="rounded-lg border border-ok/30 bg-ok/10 px-3 py-2 text-xs text-ok">
          {t('admin.health.saved')}
        </p>
      )}

      <section className="space-y-1">
        <div className="flex items-center gap-2">
          <HeartPulse className="h-4 w-4" />
          <h3 className="text-sm font-semibold">{t('admin.health.title')}</h3>
        </div>
        <p className="text-xs text-muted-foreground">{t('admin.health.hint')}</p>
        {file && <p className="break-all text-[11px] text-muted-foreground/70">{file}</p>}
      </section>

      <section className="space-y-3">
        <label className="flex items-center gap-2 text-xs font-medium">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(e) => {
              setSaved(false);
              setEnabled(e.target.checked);
            }}
          />
          {t('admin.health.enabled')}
        </label>

        <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
          <span className="w-28 shrink-0 text-xs font-medium">{t('admin.health.staleHours')}</span>
          {num(staleHours, setStaleHours, 1)}
        </div>
        <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
          <span className="w-28 shrink-0 text-xs font-medium">{t('admin.health.runningNoBackup')}</span>
          {num(runningNoBackup, setRunningNoBackup, 0)}
        </div>
        <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
          <span className="w-28 shrink-0 text-xs font-medium">{t('admin.health.stale')}</span>
          {num(stale, setStale, 0)}
        </div>
      </section>

      <div className="flex items-center gap-2">
        <Button variant="outline" size="md" onClick={() => void save()} disabled={busy}>
          <Save className="h-3.5 w-3.5" /> {busy ? '…' : t('admin.health.save')}
        </Button>
        <Button variant="ghost" size="md" onClick={() => void load()} disabled={busy}>
          <RotateCcw className="h-3.5 w-3.5" /> {t('admin.health.reload')}
        </Button>
      </div>
      <p className="text-[11px] text-muted-foreground">{t('admin.health.auditNote')}</p>
    </div>
  );
}