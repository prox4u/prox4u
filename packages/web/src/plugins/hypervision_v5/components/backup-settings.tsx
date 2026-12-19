import { useTranslation } from 'react-i18next';
import { BACKUP_STALE_HOURS } from '@prox4u/shared';
import { Button } from '../../../components/ui/button';
import { Input } from '../../../components/ui/input';
import { useWidgetSetting } from '../../../core/widgets/use-widget-setting';

/**
 * Plan 27 (OVW-B) — réglages PAR CARTE (G1) des widgets backup de la vue
 * d'ensemble :
 * - `StaleHoursSetting` : seuil d'ancienneté (heures, défaut
 *   `BACKUP_STALE_HOURS` = 48) pour `kpi-backup` et `backup-clusters` (D3 —
 *   les deux widgets colorient par le seuil) ;
 * - `ShowBackupColToggle` : affichage de la colonne « Sans backup » /
 *   « Backup » (`nodes-matrix` et table endpoints) — visible par défaut
 *   (D4), masquable.
 *
 * Ce sont des COMPOSANTS (pas des fonctions appelées en ligne) : le slot
 * `extra` du cadre de widget les rend tels quels — les hooks
 * (`useWidgetSetting`) appartiennent au composant, jamais au cadre.
 */

/** Seuil persisté valide (corrompu / ≤ 0 → défaut partagé). */
export function validStaleHours(raw: number): number {
  return Number.isFinite(raw) && raw >= 1 ? Math.round(raw) : BACKUP_STALE_HOURS;
}

/** Sélecteur du seuil d'ancienneté (heures) — réglage G1 par widget. */
export function StaleHoursSetting({ widgetId }: { widgetId: string }) {
  const { t } = useTranslation();
  const [value, setValue] = useWidgetSetting<number>('overviewV5', widgetId, 'staleHours', BACKUP_STALE_HOURS);
  return (
    <label className="flex items-center gap-1 text-xs text-muted-foreground">
      {t('overview.backup.staleThreshold')}
      <Input
        type="number"
        min={1}
        value={validStaleHours(value)}
        onChange={(e) => {
          const n = Number.parseInt(e.target.value, 10);
          if (Number.isFinite(n) && n >= 1) setValue(n);
        }}
        className="h-6 w-16 px-1 text-xs"
        aria-label={t('overview.backup.staleThreshold')}
      />
    </label>
  );
}

/** Bouton d'affichage/masquage de la colonne backup (D4 — visible par défaut). */
export function ShowBackupColToggle({ widgetId }: { widgetId: string }) {
  const { t } = useTranslation();
  const [show, setShow] = useWidgetSetting<boolean>('overviewV5', widgetId, 'showBackupCol', true);
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      aria-pressed={show}
      onClick={() => setShow(!show)}
      title={t('overview.backup.showCol')}
      className={show ? 'border-primary/40 bg-primary/10 text-primary hover:bg-primary/20' : undefined}
    >
      {t('overview.backup.showCol')}
    </Button>
  );
}