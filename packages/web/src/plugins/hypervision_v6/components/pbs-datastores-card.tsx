import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { PbsDatastoreRow } from '@prox4u/shared';
import { Badge } from '../../../components/ui/badge';
import { Progress } from '../../../components/ui/progress';
import { Table, TableBody, TableCell, TableHead, TableHeader } from '../../../components/ui/table';

/**
 * Carte « PBS — datastores » (plan 27 OVW-B, widget `pbs-datastores`, 12×4) :
 * une ligne par serveur×datastore — usage (barre + %), saturation estimée
 * (forecast PBS, « — » si PBS < 3.x), échecs de maintenance (jobs
 * prune/sync/verify + tâches GC — décomposition au survol), mode maintenance,
 * erreur de collecte (datastore puis serveur — JAMAIS de chiffre inventé).
 * Clic sur un serveur → page /backups (section PBS).
 *
 * Modèle pur : shared `pbsDatastoreRows`. Données : GET /api/pbs via
 * `useBackupsOverview` (5 min, échecs silencieux). PBS n'est PAS scopé par
 * cluster (serveurs indépendants de PVE).
 */

/** Ton de l'usage (plus haut = plus sombre — convention usage). */
function usageTone(pct: number | null): 'ok' | 'warn' | 'crit' | 'default' {
  if (pct === null) return 'default';
  if (pct >= 90) return 'crit';
  if (pct >= 75) return 'warn';
  return 'ok';
}

export function PbsDatastoresBody({ rows, loading }: { rows: PbsDatastoreRow[] | null; loading: boolean }) {
  const { t } = useTranslation();

  if (loading && rows === null) {
    return <p className="p-3 text-sm text-muted-foreground">…</p>;
  }
  if (rows === null || rows.length === 0) {
    return <p className="p-3 text-xs text-muted-foreground">{t('overview.backup.pbs.none')}</p>;
  }

  return (
    <div className="h-full overflow-auto">
      <Table>
        <TableHeader>
          <tr>
            <TableHead>{t('overview.backup.col.server')}</TableHead>
            <TableHead>{t('overview.backup.col.datastore')}</TableHead>
            <TableHead>{t('pbs.kpi.usage')}</TableHead>
            <TableHead>{t('pbs.kpi.full')}</TableHead>
            <TableHead>{t('overview.backup.col.failures')}</TableHead>
            <TableHead>{t('overview.backup.col.maintenance')}</TableHead>
            <TableHead>{t('common.error')}</TableHead>
          </tr>
        </TableHeader>
        <TableBody>
          {rows.map((row) => {
            const failures = row.failedJobs + row.failedGcTasks;
            return (
              <tr key={`${row.serverId}/${row.datastore}`}>
                <TableCell>
                  <Link to="/backups" className="whitespace-nowrap font-medium text-muted-foreground hover:text-primary hover:underline">
                    {row.serverName}
                  </Link>
                </TableCell>
                <TableCell className="font-medium">{row.datastore}</TableCell>
                <TableCell>
                  {row.usagePct !== null ? (
                    <span className="flex items-center gap-2">
                      <Progress value={row.usagePct} tone={usageTone(row.usagePct)} className="w-20" />
                      <span className="whitespace-nowrap tabular-nums text-xs">{row.usagePct.toFixed(0)} %</span>
                    </span>
                  ) : (
                    <span className="text-muted-foreground">—</span>
                  )}
                </TableCell>
                <TableCell className="whitespace-nowrap text-xs">
                  {row.fullInDays !== null ? (
                    <span className={row.fullInDays < 14 ? 'font-medium text-warn' : undefined}>
                      {t('pbs.kpi.fullIn', { n: Math.round(row.fullInDays) })}
                    </span>
                  ) : (
                    <span className="text-muted-foreground">—</span>
                  )}
                </TableCell>
                <TableCell className="tabular-nums">
                  {failures > 0 ? (
                    <Badge tone="crit" title={t('overview.backup.failures.title', { jobs: row.failedJobs, gc: row.failedGcTasks })}>
                      {failures}
                    </Badge>
                  ) : (
                    <span className="text-muted-foreground">0</span>
                  )}
                </TableCell>
                <TableCell>
                  {row.maintenanceMode !== null ? (
                    <Badge tone="warn">{row.maintenanceMode}</Badge>
                  ) : (
                    <span className="text-muted-foreground">—</span>
                  )}
                </TableCell>
                <TableCell className="max-w-48 truncate text-xs text-crit" title={row.error ?? undefined}>
                  {row.error ?? <span className="text-muted-foreground">—</span>}
                </TableCell>
              </tr>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}