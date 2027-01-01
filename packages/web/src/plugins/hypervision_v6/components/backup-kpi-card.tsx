import { useTranslation } from 'react-i18next';
import { AlertTriangle } from 'lucide-react';
import type { BackupFleetSummary } from '@prox4u/shared';

/**
 * Carte « Backups — parc » (plan 27 OVW-B, widget `kpi-backup`, 3×2) :
 * couverture globale (sauvegardées/total, TEMPLATES EXCLUS), VMs sans
 * backup, VMs plus vieilles que le seuil (`staleHours`, réglage G1 — D3),
 * jobs en échec. **ROUGE** si une VM DÉMARRÉE n'a aucun backup (source
 * chantier B) — `runningWithoutBackup` null (inventaire non chargé) = pas
 * de verdict (jamais de chiffre inventé).
 *
 * Modèle pur : shared `backupFleetSummary` (résumé parc, seuil + sets en
 * marche en options). Données : GET /api/backups via `useBackupsOverview`
 * (5 min, échecs silencieux).
 */
export function BackupKpiBody({
  summary,
  loading,
  staleHours,
}: {
  summary: BackupFleetSummary | null;
  loading: boolean;
  staleHours: number;
}) {
  const { t } = useTranslation();

  if (loading && summary === null) {
    return <p className="p-3 text-sm text-muted-foreground">…</p>;
  }
  if (summary === null || summary.totalGuests === 0) {
    return <p className="p-3 text-xs text-muted-foreground">{t('overview.backup.noData')}</p>;
  }

  const coveragePct = summary.totalGuests > 0 ? (summary.withBackup / summary.totalGuests) * 100 : null;
  const toneCls = (tone: 'ok' | 'warn' | 'crit' | undefined) =>
    tone === 'crit' ? 'text-crit' : tone === 'warn' ? 'text-warn' : tone === 'ok' ? 'text-ok' : '';
  const tiles: Array<{ label: string; value: string; tone?: 'ok' | 'warn' | 'crit' }> = [
    {
      label: t('overview.backup.coverage'),
      value: `${summary.withBackup}/${summary.totalGuests}${coveragePct !== null ? ` · ${coveragePct.toFixed(0)} %` : ''}`,
      tone: coveragePct === 100 ? 'ok' : undefined,
    },
    {
      label: t('backups.summary.withoutBackup'),
      value: String(summary.withoutBackup),
      tone: summary.withoutBackup > 0 ? 'warn' : undefined,
    },
    {
      label: t('overview.backup.stale', { hours: staleHours }),
      value: String(summary.staleGuests),
      tone: summary.staleGuests > 0 ? 'warn' : undefined,
    },
    {
      label: t('overview.backup.jobsFailed'),
      value: String(summary.jobsFailed),
      tone: summary.jobsFailed > 0 ? 'crit' : undefined,
    },
  ];

  const runningCrit = summary.runningWithoutBackup !== null && summary.runningWithoutBackup > 0;

  return (
    <div className="flex h-full flex-col gap-1.5 overflow-y-auto p-3">
      <div className="grid grid-cols-2 gap-1.5">
        {tiles.map((tile) => (
          <div key={tile.label} className="min-w-0 rounded-md border bg-muted/30 px-2 py-1">
            <div className="truncate text-[10px] uppercase tracking-wide text-muted-foreground" title={tile.label}>
              {tile.label}
            </div>
            <div className={`truncate text-base font-bold tabular-nums ${toneCls(tile.tone)}`}>{tile.value}</div>
          </div>
        ))}
      </div>
      {runningCrit && (
        <div className="flex items-center gap-1.5 rounded-md border border-crit/40 bg-crit/10 px-2 py-1 text-[11px] font-medium text-crit" role="alert">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden />
          <span className="truncate" title={t('overview.backup.runningNoBackup', { count: summary.runningWithoutBackup ?? 0 })}>
            {t('overview.backup.runningNoBackup', { count: summary.runningWithoutBackup ?? 0 })}
          </span>
        </div>
      )}
    </div>
  );
}