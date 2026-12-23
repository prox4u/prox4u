import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { PbsGuestBackup, PbsJob, PbsServerData, PbsSummary, PbsTask, PbsTaskCounts } from '@prox4u/shared';
import { fmtSize, pbsBackupCountsByGuest, pbsGuestAgeHours, pbsStateTone, pbsTaskSummary, pbsUsagePct, BACKUP_STALE_HOURS } from '@prox4u/shared';
import { Badge } from '../../../components/ui/badge';
import { Card, CardContent } from '../../../components/ui/card';
import { CollapsibleSection, COLLAPSE_THRESHOLD } from '../../../components/ui/collapsible-section';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../../components/ui/table';

type T = (k: string, o?: Record<string, unknown>) => string;

/**
 * Badges de compteurs de tâches PBS (ok / avertissements / erreurs / en
 * cours) — réutilisés dans la table des guests PBS ET la table PVE fusionnée.
 * `null` (aucune tâche dans la fenêtre) → « — ».
 */
export function TaskCountsBadges({ counts, t }: { counts: PbsTaskCounts | null | undefined; t: T }) {
  if (counts == null || (counts.ok === 0 && counts.warn === 0 && counts.error === 0 && counts.running === 0)) {
    return <span className="text-muted-foreground">—</span>;
  }
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      {counts.ok > 0 && <Badge tone="ok" title={t('pbs.counts.okTitle')}>{counts.ok} ✓</Badge>}
      {counts.warn > 0 && <Badge tone="warn" title={t('pbs.counts.warnTitle')}>{counts.warn} ⚠</Badge>}
      {counts.error > 0 && <Badge tone="crit" title={t('pbs.counts.errorTitle')}>{counts.error} ✗</Badge>}
      {counts.running > 0 && <Badge tone="primary" title={t('pbs.counts.runningTitle')}>{counts.running} ⟳</Badge>}
    </span>
  );
}

/** Âge (heures) — Infinity si jamais (même convention que la section PVE). */
function ageOf(g: PbsGuestBackup, nowSec: number): number {
  return pbsGuestAgeHours(g, nowSec);
}

function fmtAge(h: number, t: T): string {
  if (!Number.isFinite(h)) return t('backups.age.never');
  if (h < 1) return t('backups.age.min', { n: Math.round(h * 60) });
  if (h < 48) return t('backups.age.hours', { n: Math.round(h) });
  return t('backups.age.days', { n: Math.round(h / 24) });
}

function fmtDate(sec: number | null | undefined, t: T): string {
  return sec == null ? t('backups.na') : new Date(sec * 1000).toLocaleString();
}

/** Badge d'un état PBS (« OK » / « Warning: … » / « Error: … »). */
function StateBadge({ state, t }: { state: string | null; t: T }) {
  const tone = pbsStateTone(state);
  if (tone == null) return <span className="text-muted-foreground">{t('backups.na')}</span>;
  return <Badge tone={tone}>{state}</Badge>;
}

/** Un guest (ligne de la table « âge par guest »). */
interface GuestRow {
  store: string;
  guest: PbsGuestBackup;
}

/**
 * Libellé d'un guest PBS : « NomVm (Id) » quand le nom est connu côté PVE
 * (vmid → nom via `vmNames`, construit depuis les resources de l'endpoint),
 * sinon l'Id seul. Les backups `host` gardent leur id (nom d'hôte, pas vmid).
 */
export function pbsGuestLabel(backupType: string, backupId: string, vmNames: Map<number, string> | undefined): string {
  if (backupType === 'host') return backupId;
  const vmid = Number(backupId);
  const name = Number.isFinite(vmid) ? vmNames?.get(vmid) : undefined;
  return name != null && name !== '' ? `${name} (${backupId})` : backupId;
}

/**
 * Section « PBS » de la page /backups — piste B2, GitHub #70.
 * Un bloc par serveur PBS configuré (section `pbs` de clusters.json) :
 * KPIs (capacity, guests, âge le plus vieux, forecast saturation, jobs en
 * erreur), table des datastores, table par guest (âge du dernier backup),
 * jobs prune/sync/verify et tâches récentes. Lecture seule, cache 15 min.
 */
export function PbsSection({ servers, search, vmNames }: { servers: Array<PbsServerData & { summary: PbsSummary }>; search: string; vmNames?: Map<number, string> }) {
  const { t } = useTranslation();
  const nowSec = Math.floor(Date.now() / 1000);
  const q = search.trim().toLowerCase();
  // BKP-E : les 6 tables PBS passent en sections repliables — repliées par défaut
  // au-delà de COLLAPSE_THRESHOLD lignes ; « tout afficher » pour les snapshots
  // tronqués à 100 (par serveur PBS, état local — v1 sans persistance, plan 03 §E).
  const sectionLabels = { expand: t('backups.collapse.expand'), collapse: t('backups.collapse.collapse') };
  const [snapsExpanded, setSnapsExpanded] = useState<Set<string>>(new Set());

  if (servers.length === 0) return null;

  return (
    <div className="space-y-6">
      {servers.map((s) => {
        // Guests de tous les datastores, aplatis + filtrés par la recherche de la page.
        const guestRows: GuestRow[] = [];
        for (const ds of s.datastores) for (const g of ds.guests) guestRows.push({ store: ds.name, guest: g });
        const filteredGuests = q
          ? guestRows.filter(
              (r) =>
                r.store.toLowerCase().includes(q) ||
                pbsGuestLabel(r.guest.backupType, r.guest.backupId, vmNames).toLowerCase().includes(q) ||
                r.guest.backupType.includes(q),
            )
          : guestRows;
        filteredGuests.sort((a, b) => ageOf(b.guest, nowSec) - ageOf(a.guest, nowSec));

        // Compteurs « Backups (30 j) » par guest (tâches PBS déjà collectées).
        const backupCounts = pbsBackupCountsByGuest(s.tasks, nowSec);

        // Sauvegardes DISPONIBLES : tous les snapshots conservés (tous
        // datastores), triés par date décroissante, filtrés par la recherche.
        const snapRows = s.datastores
          .flatMap((ds) => ds.snapshots.map((sn) => ({ store: ds.name, sn })))
          .filter((r) => !q || r.store.toLowerCase().includes(q) || pbsGuestLabel(r.sn.backupType, r.sn.backupId, vmNames).toLowerCase().includes(q) || r.sn.backupType.includes(q))
          .sort((a, b) => b.sn.backupTimeSec - a.sn.backupTimeSec);
        const SNAPS_MAX = 100;
        // BKP-E : « tout afficher » remplace la troncature silencieuse à 100.
        const showAllSnaps = snapsExpanded.has(s.id);
        const shownSnaps = showAllSnaps ? snapRows : snapRows.slice(0, SNAPS_MAX);

        // Résumé des tâches par type de worker (fenêtre 30 j).
        const taskSummary = pbsTaskSummary(s.tasks, nowSec);

        const kpis: Array<[string, string, boolean]> = [
          [t('pbs.kpi.datastores'), String(s.summary.datastores), false],
          [
            t('pbs.kpi.capacity'),
            s.summary.usedBytes != null && s.summary.totalBytes != null
              ? `${fmtSize(s.summary.usedBytes / 1024 / 1024)} / ${fmtSize(s.summary.totalBytes / 1024 / 1024)}`
              : t('backups.na'),
            false,
          ],
          [t('pbs.kpi.usage'), s.summary.usagePct != null ? `${Math.round(s.summary.usagePct)} %` : t('backups.na'), (s.summary.usagePct ?? 0) >= 90],
          [t('pbs.kpi.guests'), String(s.summary.guests), false],
          [
            t('pbs.kpi.oldest'),
            s.summary.oldestAgeHours == null ? t('backups.age.never') : fmtAge(s.summary.oldestAgeHours, t),
            (s.summary.oldestAgeHours ?? 0) >= BACKUP_STALE_HOURS,
          ],
          [
            t('pbs.kpi.full'),
            s.summary.fullInDays == null ? t('pbs.kpi.fullNone') : t('pbs.kpi.fullIn', { n: Math.round(s.summary.fullInDays) }),
            s.summary.fullInDays != null && s.summary.fullInDays < 14,
          ],
          [t('pbs.kpi.failedJobs'), String(s.summary.failedJobs), s.summary.failedJobs > 0],
        ];

        return (
          <div key={s.id} className="space-y-4 rounded-xl border p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="flex items-center gap-2 text-sm font-semibold">
                {s.name}
                <span className="font-normal text-muted-foreground">({s.url})</span>
              </h2>
              <span className="text-xs text-muted-foreground">
                {t('pbs.fetchedAt')} : {fmtDate(s.fetchedAtSec, t)}
              </span>
            </div>

            {s.error && (
              <div className="rounded-lg border border-crit/40 bg-crit/10 p-2 text-xs text-crit">{t('pbs.error', { msg: s.error })}</div>
            )}

            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-7">
              {kpis.map(([label, value, bad]) => (
                <Card key={label}>
                  <CardContent className="pt-4">
                    <div className="text-xs text-muted-foreground">{label}</div>
                    <div className={`mt-0.5 truncate text-lg font-semibold tabular-nums ${bad ? 'text-crit' : ''}`} title={value}>
                      {value}
                    </div>
                  </CardContent>
                </Card>
              ))}
            </div>

            {/* Datastores */}
            <CollapsibleSection title={t('pbs.ds.title')} count={s.datastores.length} defaultOpen={s.datastores.length <= COLLAPSE_THRESHOLD} labels={sectionLabels}>
              {s.datastores.length === 0 ? (
                <div className="p-4 text-xs text-muted-foreground">{t('pbs.ds.empty')}</div>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>{t('pbs.ds.name')}</TableHead>
                      <TableHead>{t('pbs.ds.capacity')}</TableHead>
                      <TableHead>{t('pbs.ds.usage')}</TableHead>
                      <TableHead>{t('pbs.ds.guests')}</TableHead>
                      <TableHead>{t('pbs.ds.oldest')}</TableHead>
                      <TableHead>{t('pbs.ds.gc')}</TableHead>
                      <TableHead>{t('pbs.ds.comment')}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {s.datastores.map((ds) => {
                      const pct = pbsUsagePct(ds.usedBytes, ds.totalBytes);
                      const oldest = ds.guests.length > 0 ? ageOf(ds.guests[ds.guests.length - 1]!, nowSec) : null;
                      return (
                        <TableRow key={ds.name}>
                          <TableCell className="font-medium">
                            {ds.name}
                            {ds.maintenanceMode && <Badge tone="warn" className="ml-2">{ds.maintenanceMode}</Badge>}
                          </TableCell>
                          <TableCell className="text-xs tabular-nums">
                            {ds.usedBytes != null && ds.totalBytes != null
                              ? `${fmtSize(ds.usedBytes / 1024 / 1024)} / ${fmtSize(ds.totalBytes / 1024 / 1024)}`
                              : t('backups.na')}
                          </TableCell>
                          <TableCell className={`tabular-nums ${pct != null && pct >= 90 ? 'font-semibold text-crit' : ''}`}>
                            {pct != null ? `${Math.round(pct)} %` : t('backups.na')}
                          </TableCell>
                          <TableCell className="tabular-nums">{ds.guests.length}</TableCell>
                          <TableCell>{oldest == null ? t('backups.age.never') : fmtAge(oldest, t)}</TableCell>
                          <TableCell className="text-xs">{ds.gcSchedule ?? t('backups.na')}</TableCell>
                          <TableCell className="max-w-40 truncate text-xs" title={ds.comment ?? undefined}>
                            {ds.comment ?? '—'}
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              )}
            </CollapsibleSection>

            {/* Âge par guest */}
            <CollapsibleSection title={t('pbs.guests.title')} count={filteredGuests.length} defaultOpen={filteredGuests.length <= COLLAPSE_THRESHOLD} labels={sectionLabels}>
              {filteredGuests.length === 0 ? (
                <div className="p-4 text-xs text-muted-foreground">{t('pbs.guests.empty')}</div>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>{t('pbs.guests.col.datastore')}</TableHead>
                      <TableHead>{t('pbs.guests.col.type')}</TableHead>
                      <TableHead>{t('pbs.guests.col.id')}</TableHead>
                      <TableHead>{t('pbs.guests.col.count')}</TableHead>
                      <TableHead>{t('pbs.guests.col.last')}</TableHead>
                      <TableHead>{t('pbs.guests.col.age')}</TableHead>
                      <TableHead>{t('pbs.guests.col.runs30')}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {filteredGuests.map((r) => {
                      const age = ageOf(r.guest, nowSec);
                      return (
                        <TableRow key={`${r.store}/${r.guest.backupType}/${r.guest.backupId}`}>
                          <TableCell>{r.store}</TableCell>
                          <TableCell>{r.guest.backupType}</TableCell>
                          <TableCell className="tabular-nums">{pbsGuestLabel(r.guest.backupType, r.guest.backupId, vmNames)}</TableCell>
                          <TableCell className="tabular-nums">{r.guest.backupCount}</TableCell>
                          <TableCell className="text-xs">{fmtDate(r.guest.lastBackupAtSec, t)}</TableCell>
                          <TableCell className={age >= BACKUP_STALE_HOURS ? 'font-semibold text-crit' : ''}>{fmtAge(age, t)}</TableCell>
                          <TableCell>
                            <TaskCountsBadges counts={backupCounts.get(`${r.guest.backupType}/${r.guest.backupId}`)} t={t} />
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              )}
            </CollapsibleSection>

            {/* Sauvegardes disponibles (tous les snapshots conservés) — BKP-E :
                compteur = total conservé ; « tout afficher » remplace la note de troncature. */}
            <CollapsibleSection title={t('pbs.snaps.title')} count={snapRows.length} defaultOpen={snapRows.length <= COLLAPSE_THRESHOLD} labels={sectionLabels}>
              {shownSnaps.length === 0 ? (
                <div className="p-4 text-xs text-muted-foreground">{t('pbs.snaps.empty')}</div>
              ) : (
                <>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>{t('pbs.snaps.col.date')}</TableHead>
                        <TableHead>{t('pbs.snaps.col.datastore')}</TableHead>
                        <TableHead>{t('pbs.snaps.col.type')}</TableHead>
                        <TableHead>{t('pbs.snaps.col.id')}</TableHead>
                        <TableHead>{t('pbs.snaps.col.size')}</TableHead>
                        <TableHead>{t('pbs.snaps.col.owner')}</TableHead>
                        <TableHead>{t('pbs.snaps.col.protected')}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {shownSnaps.map((r) => (
                        <TableRow key={`${r.store}/${r.sn.backupType}/${r.sn.backupId}/${r.sn.backupTimeSec}`}>
                          <TableCell className="text-xs">{fmtDate(r.sn.backupTimeSec, t)}</TableCell>
                          <TableCell>{r.store}</TableCell>
                          <TableCell>{r.sn.backupType}</TableCell>
                          <TableCell className="tabular-nums">{pbsGuestLabel(r.sn.backupType, r.sn.backupId, vmNames)}</TableCell>
                          <TableCell className="text-xs tabular-nums">
                            {r.sn.sizeBytes != null ? fmtSize(r.sn.sizeBytes / 1024 / 1024) : t('backups.na')}
                          </TableCell>
                          <TableCell className="text-xs">{r.sn.owner ?? '—'}</TableCell>
                          <TableCell>
                            {r.sn.protectedSnapshot ? <Badge tone="primary">🔒 {t('pbs.snaps.protected')}</Badge> : <span className="text-muted-foreground">—</span>}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                  {snapRows.length > SNAPS_MAX && !showAllSnaps && (
                    <div className="border-t px-4 py-2">
                      <button
                        type="button"
                        onClick={() => setSnapsExpanded((cur) => new Set(cur).add(s.id))}
                        className="text-xs font-medium text-primary transition-colors hover:underline"
                      >
                        {t('pbs.snaps.showAll', { n: snapRows.length - SNAPS_MAX })}
                      </button>
                    </div>
                  )}
                </>
              )}
            </CollapsibleSection>

            {/* Résumé des tâches par type (fenêtre 30 j — miroir du Task Summary PBS) */}
            <CollapsibleSection title={t('pbs.summary30.title')} count={taskSummary.length} defaultOpen={taskSummary.length <= COLLAPSE_THRESHOLD} labels={sectionLabels}>
              {taskSummary.length === 0 ? (
                <div className="p-4 text-xs text-muted-foreground">{t('pbs.summary30.empty')}</div>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>{t('pbs.summary30.col.type')}</TableHead>
                      <TableHead>{t('pbs.summary30.col.ok')}</TableHead>
                      <TableHead>{t('pbs.summary30.col.warn')}</TableHead>
                      <TableHead>{t('pbs.summary30.col.error')}</TableHead>
                      <TableHead>{t('pbs.summary30.col.running')}</TableHead>
                      <TableHead>{t('pbs.summary30.col.total')}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {taskSummary.map((row) => (
                      <TableRow key={row.workerType}>
                        <TableCell className="text-xs font-medium">{t(`pbs.tasks.kind.${row.workerType}`, { defaultValue: row.workerType })}</TableCell>
                        <TableCell className="tabular-nums">{row.counts.ok}</TableCell>
                        <TableCell className={`tabular-nums ${row.counts.warn > 0 ? 'text-warn' : ''}`}>{row.counts.warn}</TableCell>
                        <TableCell className={`tabular-nums ${row.counts.error > 0 ? 'font-semibold text-crit' : ''}`}>{row.counts.error}</TableCell>
                        <TableCell className="tabular-nums">{row.counts.running}</TableCell>
                        <TableCell className="tabular-nums font-medium">{row.total}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CollapsibleSection>

            <div className="grid gap-4 lg:grid-cols-2">
              {/* Jobs PBS */}
              <CollapsibleSection title={t('pbs.jobs.title')} count={s.jobs.length} defaultOpen={s.jobs.length <= COLLAPSE_THRESHOLD} labels={sectionLabels}>
                {s.jobs.length === 0 ? (
                  <div className="p-4 text-xs text-muted-foreground">{t('pbs.jobs.empty')}</div>
                ) : (
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>{t('pbs.jobs.kind')}</TableHead>
                        <TableHead>{t('pbs.jobs.id')}</TableHead>
                        <TableHead>{t('pbs.jobs.store')}</TableHead>
                        <TableHead>{t('pbs.jobs.schedule')}</TableHead>
                        <TableHead>{t('pbs.jobs.lastRun')}</TableHead>
                        <TableHead>{t('pbs.jobs.nextRun')}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {s.jobs.map((j: PbsJob) => (
                        <TableRow key={`${j.kind}/${j.id}`}>
                          <TableCell>
                            <Badge tone="default">{t(`pbs.jobs.kind.${j.kind}`)}</Badge>
                            {j.disabled && <Badge tone="warn" className="ml-1">{t('pbs.jobs.disabled')}</Badge>}
                          </TableCell>
                          <TableCell className="text-xs font-medium">{j.id}</TableCell>
                          <TableCell className="text-xs">{j.store}</TableCell>
                          <TableCell className="text-xs">{j.schedule ?? t('backups.na')}</TableCell>
                          <TableCell className="text-xs">
                            {j.lastRunState == null ? (
                              <span className="text-muted-foreground">{t('pbs.jobs.never')}</span>
                            ) : (
                              <span title={fmtDate(j.lastRunEndtimeSec, t)}>
                                <StateBadge state={j.lastRunState} t={t} />
                              </span>
                            )}
                          </TableCell>
                          <TableCell className="text-xs">{fmtDate(j.nextRunSec, t)}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )}
              </CollapsibleSection>

              {/* Tâches récentes */}
              <CollapsibleSection title={t('pbs.tasks.title')} count={s.tasks.length} defaultOpen={s.tasks.length <= COLLAPSE_THRESHOLD} labels={sectionLabels}>
                {s.tasks.length === 0 ? (
                  <div className="p-4 text-xs text-muted-foreground">{t('pbs.tasks.empty')}</div>
                ) : (
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>{t('pbs.tasks.col.type')}</TableHead>
                        <TableHead>{t('pbs.tasks.col.user')}</TableHead>
                        <TableHead>{t('pbs.tasks.col.start')}</TableHead>
                        <TableHead>{t('pbs.tasks.col.end')}</TableHead>
                        <TableHead>{t('pbs.tasks.col.status')}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {s.tasks.slice(0, 10).map((task: PbsTask) => (
                        <TableRow key={task.upid}>
                          <TableCell className="text-xs font-medium" title={task.workerId ?? undefined}>
                            {task.workerType}
                            {task.workerId && <span className="ml-1 text-muted-foreground">({task.workerId})</span>}
                          </TableCell>
                          <TableCell className="text-xs">{task.user}</TableCell>
                          <TableCell className="text-xs">{fmtDate(task.starttimeSec, t)}</TableCell>
                          <TableCell className="text-xs">{fmtDate(task.endtimeSec, t)}</TableCell>
                          <TableCell className="text-xs">
                            {task.endtimeSec == null ? (
                              <Badge tone="primary">{t('pbs.tasks.running')}</Badge>
                            ) : (
                              <StateBadge state={task.status} t={t} />
                            )}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )}
              </CollapsibleSection>
            </div>
          </div>
        );
      })}
    </div>
  );
}