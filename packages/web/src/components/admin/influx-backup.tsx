import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArchiveRestore, Save } from 'lucide-react';
import { Button } from '../ui/button';
import { CollapsibleSection } from '../ui/collapsible-section';
import { Input, Select } from '../ui/input';
import { Badge } from '../ui/badge';
import { influxBackupApi, type InfluxBackupConfig, type InfluxBackupState } from '../../plugins/influxdb/lib/influx-backup-api';

interface Props {
  onDone: () => void;
}

/**
 * Onglet Administration « Sauvegardes InfluxDB » (chantier 31 lot 4a).
 *
 * - Configuration des sauvegardes automatiques : activé/désactivé, intervalle
 *   (heures, défaut 24), conservation par (instance, base) — la purge ne
 *   supprime QUE des sauvegardes automatiques (jamais les manuelles) ;
 * - Périmètre couvert par un cycle : instance globale + chaque shard ×
 *   bases raw/agg/rrd (shardClientsWithIds) ;
 * - État du planificateur : dernier cycle, prochain cycle, détail du dernier
 *   run (fichiers / erreurs / purges) ;
 * - PUT → reschedule immédiat + trace audit admin (pattern health-backup).
 */
export function InfluxBackup({ onDone }: Props) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<InfluxBackupConfig | null>(null);
  const [state, setState] = useState<InfluxBackupState | null>(null);
  const [file, setFile] = useState<string>('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const apply = useCallback((res: { config: InfluxBackupConfig; state: InfluxBackupState | null; file: string }) => {
    setDraft(res.config);
    setState(res.state);
    setFile(res.file);
  }, []);

  const load = useCallback(async () => {
    try {
      apply(await influxBackupApi.get());
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [apply]);

  useEffect(() => {
    void load();
  }, [load]);

  function setField<K extends keyof InfluxBackupConfig>(field: K, val: InfluxBackupConfig[K]) {
    setSaved(false);
    setDraft((d) => (d ? { ...d, [field]: val } : d));
  }

  async function save() {
    if (!draft) return;
    setBusy(true);
    setError(null);
    try {
      apply(await influxBackupApi.update(draft));
      setSaved(true);
      onDone();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : '—');
  const fmtNext = (ms: number | null) => (ms ? new Date(ms).toLocaleString() : '—');

  return (
    <div className="flex max-w-4xl flex-col gap-4">
      {error && (
        <p role="alert" className="rounded-lg border border-crit/30 bg-crit/10 px-3 py-2 text-xs text-crit">
          {t('influxBackup.error', { msg: error })}
        </p>
      )}
      {saved && (
        <p role="status" className="rounded-lg border border-ok/30 bg-ok/10 px-3 py-2 text-xs text-ok">{t('influxBackup.saved')}</p>
      )}

      <CollapsibleSection
        title={
          <span className="flex items-center gap-2">
            <ArchiveRestore className="h-4 w-4 text-muted-foreground" aria-hidden />
            {t('influxBackup.title')}
          </span>
        }
        defaultOpen
      >
        <div className="space-y-4 p-4">
          <p className="text-xs text-muted-foreground">{t('influxBackup.hint')}</p>

          {/* État du planificateur */}
          {state && (
            <section className="space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone={state.running ? 'warn' : state.enabled ? 'ok' : 'default'}>
                  {state.running ? t('influxBackup.state.running') : state.enabled ? t('influxBackup.state.enabled') : t('influxBackup.state.disabled')}
                </Badge>
                <span className="text-xs text-muted-foreground">
                  {t('influxBackup.state.lastRun')} : {fmt(state.lastRunAt)}
                </span>
                <span className="text-xs text-muted-foreground">
                  {t('influxBackup.state.nextRun')} : {state.enabled ? fmtNext(state.nextRunAt) : '—'}
                </span>
              </div>
              {state.lastResult && (
                <p className="text-xs text-muted-foreground">
                  {t('influxBackup.state.lastResult', {
                    files: state.lastResult.files,
                    pruned: state.lastResult.pruned,
                    errors: state.lastResult.errors.length,
                  })}
                </p>
              )}
              {state.lastResult && state.lastResult.errors.length > 0 && (
                <ul className="list-inside list-disc text-xs text-crit">
                  {state.lastResult.errors.map((e, i) => (
                    <li key={i}>{e}</li>
                  ))}
                </ul>
              )}
            </section>
          )}

          {/* Configuration */}
          {draft && (
            <section className="space-y-3">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="space-y-1">
                  <label className="text-xs font-medium">{t('influxBackup.enabled')}</label>
                  <Select value={draft.enabled ? 'on' : 'off'} onChange={(e) => setField('enabled', e.target.value === 'on')}>
                    <option value="on">{t('influxBackup.enabledOn')}</option>
                    <option value="off">{t('influxBackup.enabledOff')}</option>
                  </Select>
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-medium">{t('influxBackup.intervalHours')}</label>
                  <Input
                    type="number"
                    min={1}
                    max={720}
                    value={draft.intervalHours}
                    onChange={(e) => setField('intervalHours', Number.parseInt(e.target.value, 10) || 0)}
                  />
                  <p className="text-[11px] text-muted-foreground">{t('influxBackup.intervalHint')}</p>
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-medium">{t('influxBackup.keepPerDb')}</label>
                  <Input
                    type="number"
                    min={1}
                    max={365}
                    value={draft.keepPerDb}
                    onChange={(e) => setField('keepPerDb', Number.parseInt(e.target.value, 10) || 0)}
                  />
                  <p className="text-[11px] text-muted-foreground">{t('influxBackup.keepHint')}</p>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <Button variant="outline" size="md" onClick={() => void save()} disabled={busy} title={t('influxBackup.save')}>
                  <Save className="h-3.5 w-3.5" /> {busy ? '…' : t('influxBackup.save')}
                </Button>
                {file && <span className="truncate text-[11px] text-muted-foreground" title={file}>{file}</span>}
              </div>
              <p className="text-[11px] text-muted-foreground">{t('influxBackup.scope')}</p>
            </section>
          )}
        </div>
      </CollapsibleSection>
    </div>
  );
}