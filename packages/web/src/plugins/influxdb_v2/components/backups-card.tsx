import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArchiveRestore, Copy, HardDrive, ShieldCheck, Trash2, Upload } from 'lucide-react';
import { Badge } from '../../../components/ui/badge';
import { Button } from '../../../components/ui/button';
import { CollapsibleSection } from '../../../components/ui/collapsible-section';
import { Skeleton } from '../../../components/ui/skeleton';
import type { BackupGroupState, InfluxBackupStatusResponse } from '@prox4u/shared';
import { fetchInfluxBackups } from '../../../core/api/apiClient';
import { influxBackupApi } from '../lib/influx-backup-api';
import { fetchInfluxBackupStatus } from '../lib/influx-backup-status-api';
import { useVisibilityInterval } from '../lib/use-visibility-interval';

/**
 * INF-E (plan 54 — D7) — carte « Sauvegardes » de la page InfluxDB v2 :
 * état PAR (instance, base) de la politique de sauvegarde InfluxDB —
 * dernière sauvegarde AUTO (âge/taille), état dérivé (OK / en échec / en
 * retard / jamais), prochaine exécution, planification effective (politique
 * daily/weekly ou intervalle global), état de VÉRIFICATION (D4) et de la
 * COPIE externe (D5), espace disque (backupDir + copyDir) et résumé du
 * dernier cycle.
 *
 * Actions admin : « Vérifier » (tâche K3 `influxdb.backup.verify` sur la
 * dernière sauvegarde auto du groupe), « Supprimer » (D6 — confirmation
 * 🟠 intégrée, avertissement si DERNIÈRE sauvegarde de la base) et
 * « Importer une sauvegarde » (D10 — ZIP externe streamé, manifeste interne
 * Prox4u REQUIS, jamais purgé).
 *
 * Lecture : GET /api/influx-backup/status (toute session) — polling 5 min
 * gated par la visibilité de l'onglet (+ refresh 10 s tant qu'une
 * vérification soumise n'est pas reflectée dans le compagnon).
 */

/** Polling de l'état (D7 — 5 min, onglet visible uniquement). */
const POLL_MS = 5 * 60_000;
/** Refresh rapproché tant qu'une vérification attend son compagnon. */
const PENDING_POLL_MS = 10_000;
/** Une vérification « pending » au-delà de 10 min est abandonnée (tâche perdue). */
const PENDING_MAX_MS = 10 * 60_000;

const groupKey = (g: Pick<BackupGroupState, 'endpointId' | 'db'>): string => `${g.endpointId ?? ''}|${g.db}`;

function fmtBytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GiB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MiB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${n} o`;
}

type Tone = 'default' | 'ok' | 'warn' | 'crit';

function statusTone(status: BackupGroupState['status']): Tone {
  if (status === 'ok') return 'ok';
  if (status === 'failed') return 'crit';
  if (status === 'late') return 'warn';
  return 'default';
}

interface Props {
  /** Boutons Vérifier/Supprimer (routes admin strict — D4/D6). */
  isAdmin: boolean;
}

export function InfluxBackupsCard({ isAdmin }: Props) {
  const { t, i18n } = useTranslation();
  const [data, setData] = useState<InfluxBackupStatusResponse | null>(null);
  const [backups, setBackups] = useState<Awaited<ReturnType<typeof fetchInfluxBackups>>['backups']>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  /** groupKey → epoch ms de la soumission (vérification en cours, compagnon pas encore écrit). */
  const [verifyPending, setVerifyPending] = useState<Record<string, number>>({});
  /** Confirmation 🟠 intégrée (pattern R8) : { key, file }. */
  const [confirmDel, setConfirmDel] = useState<{ key: string; file: string } | null>(null);
  const [deleting, setDeleting] = useState(false);
  /** INF-E (D10) — import d'une sauvegarde ZIP externe (admin). */
  const [importing, setImporting] = useState(false);
  const [importMsg, setImportMsg] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    try {
      const [status, list] = await Promise.all([fetchInfluxBackupStatus(), fetchInfluxBackups()]);
      setData(status);
      setBackups(list.backups);
      // Pending résolus quand le compagnon porte une vérification POSTÉRIEURE
      // à la soumission (tolérance 2 s — horloges) ; abandonnés au-delà de 10 min.
      setVerifyPending((m) => {
        const now = Date.now();
        const next: Record<string, number> = {};
        for (const [key, at] of Object.entries(m)) {
          if (now - at > PENDING_MAX_MS) continue;
          const g = status.groups.find((x) => groupKey(x) === key);
          const verifiedAt = g?.verify ? Date.parse(g.verify.at) : NaN;
          if (!(Number.isFinite(verifiedAt) && verifiedAt >= at - 2000)) next[key] = at;
        }
        return next;
      });
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);
  useVisibilityInterval(load, POLL_MS);

  // Refresh rapproché tant qu'une vérification est en attente de reflet.
  const pendingCount = Object.keys(verifyPending).length;
  useEffect(() => {
    if (pendingCount === 0) return;
    const id = setInterval(() => void load(), PENDING_POLL_MS);
    return () => clearInterval(id);
  }, [pendingCount, load]);

  async function doVerify(key: string, file: string) {
    setError(null);
    try {
      await influxBackupApi.verifyBackup(file);
      setVerifyPending((m) => ({ ...m, [key]: Date.now() }));
    } catch (e) {
      setError((e as Error).message);
    }
  }

  // 68 W3 — recopie manuelle (réessai borné automatique en complément).
  async function doCopy(file: string) {
    setError(null);
    try {
      await influxBackupApi.copyBackup(file);
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function doDelete(file: string) {
    setDeleting(true);
    setError(null);
    try {
      await influxBackupApi.deleteBackup(file);
      setConfirmDel(null);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setDeleting(false);
    }
  }

  /** INF-E (D10) — import d'un ZIP de sauvegarde externe (admin). */
  async function doImport(file: File) {
    setImporting(true);
    setError(null);
    setImportMsg(null);
    try {
      const res = await influxBackupApi.importBackup(file);
      setImportMsg(t('influxdb.backups.import.done', { file: res.imported }));
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setImporting(false);
    }
  }

  /** Nombre de sauvegardes (toutes origines) du groupe — avertissement « dernière ». */
  const countFor = (g: BackupGroupState): number =>
    backups.filter((b) => b.db === g.db && (b.endpointId ?? '') === (g.endpointId ?? '')).length;

  const scheduleLabel = (g: BackupGroupState, hours: number): string => {
    const p = g.policy;
    if (!p) return t('influxdb.backups.policy.global', { hours });
    if (p.schedule === 'daily') return t('influxdb.backups.policy.daily', { time: p.time });
    // 68 W1 — cron : l'expression porte l'horaire (pas `time`).
    if (p.schedule === 'cron') return t('influxdb.backups.policy.cron', { cron: p.cron ?? '' });
    return t('influxdb.backups.policy.weekly', { weekday: t(`influxdb.weekday.${p.weekday ?? 1}`), time: p.time });
  };

  const lang = i18n.language;
  const fmtDate = (iso: string) => new Date(iso).toLocaleString(lang === 'fr' ? 'fr-FR' : 'en-GB');

  return (
    <CollapsibleSection
      title={
        <span className="flex items-center gap-2">
          <ArchiveRestore className="h-4 w-4 text-muted-foreground" aria-hidden />
          {t('influxdb.backups.title')}
        </span>
      }
    >
      <div className="space-y-3 p-4">
        <p className="text-xs text-muted-foreground">{t('influxdb.backups.hint')}</p>

        {error && (
          <p role="alert" className="rounded-lg border border-crit/30 bg-crit/10 px-3 py-2 text-xs text-crit">
            {error}
          </p>
        )}

        {loading && !data ? (
          <Skeleton className="h-40 w-full" />
        ) : data ? (
          <>
            {/* Planificateur */}
            <div className="flex flex-wrap items-center gap-2">
              {!data.scheduler.enabled && (
                <Badge tone="warn">{t('influxdb.backups.scheduler.disabled')}</Badge>
              )}
              {data.scheduler.lastResult && (
                <span className="text-xs text-muted-foreground">
                  {t('influxdb.backups.scheduler.lastResult', {
                    files: data.scheduler.lastResult.files,
                    pruned: data.scheduler.lastResult.pruned,
                    errors: data.scheduler.lastResult.errors.length,
                  })}
                </span>
              )}
            </div>

            {/* INF-E (D10) — import d'une sauvegarde ZIP externe (admin) */}
            {isAdmin && (
              <div className="flex flex-wrap items-center gap-2">
                <input
                  ref={fileRef}
                  type="file"
                  accept=".zip"
                  className="hidden"
                  aria-label={t('influxdb.backups.import')}
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = ''; // ré-import du MÊME fichier possible
                    if (f) void doImport(f);
                  }}
                />
                <Button variant="outline" size="sm" disabled={importing} onClick={() => fileRef.current?.click()} title={t('influxdb.backups.import.hint')}>
                  <Upload className="h-3.5 w-3.5" aria-hidden /> {importing ? '…' : t('influxdb.backups.import')}
                </Button>
                <span className="text-[11px] text-muted-foreground">{t('influxdb.backups.import.hint')}</span>
              </div>
            )}
            {importMsg && (
              <p role="status" className="rounded-lg border border-ok/30 bg-ok/10 px-3 py-2 text-xs text-ok">
                {importMsg}
              </p>
            )}

            {/* Aucun backup auto (partout) → bandeau premier cycle en attente */}
            {data.groups.every((g) => g.last === null) && (
              <p className="rounded-lg border border-warn/30 bg-warn/10 px-3 py-2 text-xs text-warn">
                {t('influxdb.backups.empty')}
              </p>
            )}

            {/* Groupes (instance × base) */}
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="text-muted-foreground">
                  <tr className="border-b">
                    <th className="py-1.5 pr-3 font-medium">{t('influxdb.backups.db')}</th>
                    <th className="py-1.5 pr-3 font-medium">{t('influxdb.backups.schedule')}</th>
                    <th className="py-1.5 pr-3 font-medium">{t('influxdb.backups.status')}</th>
                    <th className="py-1.5 pr-3 font-medium">{t('influxdb.backups.last')}</th>
                    <th className="py-1.5 pr-3 font-medium">{t('influxdb.backups.size')}</th>
                    <th className="py-1.5 pr-3 font-medium">{t('influxdb.backups.next')}</th>
                    <th className="py-1.5 pr-3 font-medium">{t('influxdb.backups.verify')}</th>
                    <th className="py-1.5 pr-3 font-medium">{t('influxdb.backups.copy')}</th>
                    {isAdmin && <th className="py-1.5 font-medium" aria-label={t('influxdb.backups.delete')} />}
                  </tr>
                </thead>
                <tbody>
                  {data.groups.map((g) => {
                    const key = groupKey(g);
                    const pending = verifyPending[key] != null;
                    return (
                      <tr key={key} className="border-b border-dashed last:border-0 align-top">
                        <td className="py-2 pr-3">
                          <span className="font-medium">{g.db}</span>
                          {g.endpointId && <span className="ml-1 text-muted-foreground">({g.endpointId})</span>}
                        </td>
                        <td className="py-2 pr-3 text-muted-foreground">{scheduleLabel(g, data.scheduler.intervalHours)}</td>
                        <td className="py-2 pr-3">
                          <Badge tone={statusTone(g.status)}>{t(`influxdb.backups.status.${g.status}`)}</Badge>
                        </td>
                        <td className="py-2 pr-3 text-muted-foreground">
                          {g.last ? (
                            <>
                              <span className="block text-foreground">{fmtDate(g.last.createdAt)}</span>
                              <span>
                                {g.last.tables} tables · {g.last.rows} lignes
                              </span>
                            </>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td className="py-2 pr-3 text-muted-foreground">{g.last ? fmtBytes(g.last.size) : '—'}</td>
                        <td className="py-2 pr-3 text-muted-foreground">
                          {g.nextRunAt != null ? fmtDate(new Date(g.nextRunAt).toISOString()) : '—'}
                        </td>
                        <td className="py-2 pr-3">
                          {pending ? (
                            <Badge tone="warn">{t('influxdb.backups.verify.running')}</Badge>
                          ) : g.verify ? (
                            g.verify.ok && (g.verify.note ?? '').includes('empreinte absente') ? (
                              <Badge tone="warn">{t('influxdb.backups.verify.noHash')}</Badge>
                            ) : g.verify.ok ? (
                              <Badge tone="ok">{t('influxdb.backups.verify.ok', { date: fmtDate(g.verify.at) })}</Badge>
                            ) : (
                              <Badge tone="crit">{t('influxdb.backups.verify.ko', { date: fmtDate(g.verify.at), note: g.verify.note ?? '' })}</Badge>
                            )
                          ) : g.last ? (
                            <span className="text-muted-foreground">{t('influxdb.backups.verify.never')}</span>
                          ) : (
                            <span className="text-muted-foreground">—</span>
                          )}
                        </td>
                        <td className="py-2 pr-3">
                          {g.copy ? (
                            g.copy.ok ? (
                              <Badge tone="ok">{t('influxdb.backups.copy.ok', { date: fmtDate(g.copy.at) })}</Badge>
                            ) : (
                              <Badge tone="crit">{t('influxdb.backups.copy.ko', { error: g.copy.error ?? '' })}</Badge>
                            )
                          ) : (
                            <span className="text-muted-foreground">{t('influxdb.backups.copy.none')}</span>
                          )}
                        </td>
                        {isAdmin && (
                          <td className="py-2">
                            {g.last && confirmDel?.key !== key && (
                              <div className="flex justify-end gap-1">
                                <Button
                                  variant="outline"
                                  size="sm"
                                  disabled={pending}
                                  onClick={() => void doVerify(key, g.last!.file)}
                                  title={t('influxdb.backups.verify')}
                                >
                                  <ShieldCheck className="h-3.5 w-3.5" aria-hidden /> {t('influxdb.backups.verify')}
                                </Button>
                                {data.scheduler.copyDir != null && (
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    onClick={() => void doCopy(g.last!.file)}
                                    title={t('influxdb.backups.copy.retryTitle')}
                                  >
                                    <Copy className="h-3.5 w-3.5" aria-hidden /> {t('influxdb.backups.copy.retry')}
                                  </Button>
                                )}
                                <Button
                                  variant="outline"
                                  size="sm"
                                  onClick={() => setConfirmDel({ key, file: g.last!.file })}
                                  title={t('influxdb.backups.delete')}
                                >
                                  <Trash2 className="h-3.5 w-3.5" aria-hidden /> {t('influxdb.backups.delete')}
                                </Button>
                              </div>
                            )}
                            {g.last && confirmDel?.key === key && (
                              <div className="space-y-1.5 rounded-lg border border-warn/40 bg-warn/10 p-2 text-right">
                                <p className="text-[11px]">{t('influxdb.backups.delete.confirm', { file: confirmDel.file })}</p>
                                {countFor(g) <= 1 && (
                                  <p className="text-[11px] font-medium text-crit">{t('influxdb.backups.delete.last')}</p>
                                )}
                                <div className="flex justify-end gap-1">
                                  <Button variant="ghost" size="sm" disabled={deleting} onClick={() => setConfirmDel(null)}>
                                    ✕
                                  </Button>
                                  <Button
                                    variant="default"
                                    size="sm"
                                    disabled={deleting}
                                    onClick={() => void doDelete(confirmDel.file)}
                                  >
                                    {deleting ? '…' : t('influxdb.backups.delete')}
                                  </Button>
                                </div>
                              </div>
                            )}
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* INF-E (recette §8.4 — décision utilisateur 2026-12-28) : autres
                sauvegardes (manuelles + importées) — JAMAIS purgées par la
                rétention (seules les AUTO le sont), listées ici avec leur
                suppression manuelle (route DELETE admin, même confirmation 🟠). */}
            {(() => {
              const others = backups.filter((b) => b.auto !== true);
              if (others.length === 0) return null;
              return (
                <section className="space-y-1.5">
                  <p className="flex items-center gap-1.5 text-xs font-medium">
                    {t('influxdb.backups.others.title')}
                    <Badge tone="default">{others.length}</Badge>
                  </p>
                  <p className="text-[11px] text-muted-foreground">{t('influxdb.backups.others.hint')}</p>
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="text-muted-foreground">
                        <tr className="border-b">
                          <th className="py-1.5 pr-3 font-medium">{t('influxdb.backups.others.file')}</th>
                          <th className="py-1.5 pr-3 font-medium">{t('influxdb.backups.db')}</th>
                          <th className="py-1.5 pr-3 font-medium">{t('influxdb.backups.others.origin')}</th>
                          <th className="py-1.5 pr-3 font-medium">{t('influxdb.backups.others.date')}</th>
                          <th className="py-1.5 pr-3 font-medium">{t('influxdb.backups.size')}</th>
                          {isAdmin && <th className="py-1.5 font-medium" aria-label={t('influxdb.backups.delete')} />}
                        </tr>
                      </thead>
                      <tbody>
                        {others.map((b) => {
                          const key = `other|${b.file}`;
                          const imported = b.file.startsWith('backup-import-');
                          return (
                            <tr key={b.file} className="border-b border-dashed last:border-0 align-top">
                              <td className="max-w-64 truncate py-2 pr-3" title={b.file}>{b.file}</td>
                              <td className="py-2 pr-3">
                                <span className="font-medium">{b.db}</span>
                                {b.endpointId && <span className="ml-1 text-muted-foreground">({b.endpointId})</span>}
                              </td>
                              <td className="py-2 pr-3">
                                <Badge tone="default">{imported ? t('influxdb.backups.others.imported') : t('influxdb.backups.others.manual')}</Badge>
                              </td>
                              <td className="py-2 pr-3 text-muted-foreground">{fmtDate(b.createdAt)}</td>
                              <td className="py-2 pr-3 text-muted-foreground">{fmtBytes(b.size)}</td>
                              {isAdmin && (
                                <td className="py-2">
                                  {confirmDel?.key !== key && (
                                    <div className="flex justify-end">
                                      <Button
                                        variant="outline"
                                        size="sm"
                                        onClick={() => setConfirmDel({ key, file: b.file })}
                                        title={t('influxdb.backups.delete')}
                                      >
                                        <Trash2 className="h-3.5 w-3.5" aria-hidden /> {t('influxdb.backups.delete')}
                                      </Button>
                                    </div>
                                  )}
                                  {confirmDel?.key === key && (
                                    <div className="space-y-1.5 rounded-lg border border-warn/40 bg-warn/10 p-2 text-right">
                                      <p className="text-[11px]">{t('influxdb.backups.delete.confirm', { file: confirmDel.file })}</p>
                                      <div className="flex justify-end gap-1">
                                        <Button variant="ghost" size="sm" disabled={deleting} onClick={() => setConfirmDel(null)}>
                                          ✕
                                        </Button>
                                        <Button variant="default" size="sm" disabled={deleting} onClick={() => void doDelete(confirmDel.file)}>
                                          {deleting ? '…' : t('influxdb.backups.delete')}
                                        </Button>
                                      </div>
                                    </div>
                                  )}
                                </td>
                              )}
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </section>
              );
            })()}

            {/* Espace disque (D7 — backupDir + copyDir) */}
            {data.disks.length > 0 && (
              <section className="space-y-1">
                <p className="flex items-center gap-1.5 text-xs font-medium">
                  <HardDrive className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
                  {t('influxdb.backups.disk')}
                </p>
                {data.disks.map((d) => (
                  <p key={d.path} className="truncate text-[11px] text-muted-foreground" title={d.path}>
                    {d.path} — {t('influxdb.backups.disk.free', { free: fmtBytes(d.free), total: fmtBytes(d.total) })}
                  </p>
                ))}
              </section>
            )}
          </>
        ) : (
          <p className="text-xs text-muted-foreground">{t('common.error')}</p>
        )}
      </div>
    </CollapsibleSection>
  );
}