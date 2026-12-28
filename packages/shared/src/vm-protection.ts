/**
 * 58a VMS-E E1 (plan 58) — état de protection d'une VM (widget
 * `vm-protection` du détail VM). Valeurs DÉRVÉES pures (le widget formate le
 * texte — i18n) ; sources : backups (tâches vzdump), réplications, HA PVE.
 */
export interface VmProtectionData {
  /** unix secondes du dernier fichier de backup — null = jamais. */
  lastBackupAtSec: number | null;
  /** dernière tâche vzdump du vmid (`ok` = status 'OK') — null = pas de log. */
  lastBackupOk: boolean | null;
  /** âge (h) de la dernière fin de réplication réussie — null = jamais répliquée. */
  replicationAgeHours: number | null;
  /** état HA PVE (`disabled`/`ignored` = PAS de HA) — null = absent/unknown. */
  haState: string | null;
  /** groupe HA — null = « all »/absent. */
  haGroup: string | null;
}

export interface VmProtectionSummary {
  /** âge (h) du dernier backup — null = jamais. */
  backupAgeHours: number | null;
  backupFailed: boolean;
  replicated: boolean;
  /** état absent = HA supposée valide (posture conservatrice PVE). */
  haActive: boolean;
}

export function vmProtectionSummary(d: VmProtectionData, nowMs: number): VmProtectionSummary {
  const backupAgeHours =
    d.lastBackupAtSec == null ? null : Math.max(0, (nowMs - d.lastBackupAtSec * 1000) / 3_600_000);
  return {
    backupAgeHours,
    backupFailed: d.lastBackupOk === false,
    replicated: d.replicationAgeHours != null,
    haActive: d.haState == null ? true : d.haState !== 'disabled' && d.haState !== 'ignored',
  };
}