import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { BackupClusterRow } from '@prox4u/shared';
import { Badge } from '../../../components/ui/badge';
import { Progress } from '../../../components/ui/progress';
import { SortableHead, toggleSort, type SortState } from '../../../components/ui/sortable-head';
import { Table, TableBody, TableCell, TableHead, TableHeader } from '../../../components/ui/table';
import { useWidgetSetting } from '../../../core/widgets/use-widget-setting';

/**
 * Carte « Backups par cluster » (plan 27 OVW-B, widget `backup-clusters`,
 * 12×4) : une ligne par cluster — couverture (barre + %), VMs sans backup,
 * plus vieux backup (teint ≥ seuil — parité page /backups), dernier échec,
 * date de collecte ; endpoint indisponible → badge erreur (JAMAIS de
 * chiffre inventé). Clic sur un cluster → `/backups?ep=<id>`.
 *
 * Tri par colonne (`SortableHead`, état persisté G1 — même règle que la
 * matrice C2 / la table endpoints C5 : null TOUJOURS en dernier, départage
 * par nom). Modèle pur : shared `backupByCluster`.
 */

type ClusterSortKey = 'cluster' | 'coverage' | 'withoutBackup' | 'oldest' | 'lastFailure';

/** Clés de tri valides (défensive : valeur persistée inconnue → ordre d'entrée). */
const SORT_KEYS: ClusterSortKey[] = ['cluster', 'coverage', 'withoutBackup', 'oldest', 'lastFailure'];

/** Direction du 1er clic : nom A→Z, le reste « problèmes / plus vieux d'abord ». */
const INITIAL_DIR: Record<ClusterSortKey, 'asc' | 'desc'> = {
  cluster: 'asc',
  coverage: 'desc',
  withoutBackup: 'desc',
  oldest: 'desc',
  lastFailure: 'desc',
};

function sortValue(row: BackupClusterRow, key: ClusterSortKey): number | string | null {
  switch (key) {
    case 'cluster':
      return row.name;
    case 'coverage':
      return row.coveragePct;
    case 'withoutBackup':
      return row.withoutBackup;
    case 'oldest':
      return row.oldestAgeHours;
    case 'lastFailure':
      return row.lastFailureSec;
  }
}

/** Âge lisible (mêmes clés i18n que la page /backups — unité d'affichage). */
function fmtAge(h: number | null, t: (k: string, o?: Record<string, unknown>) => string): string {
  if (h == null) return t('backups.age.never');
  if (h < 1) return t('backups.age.min', { n: Math.round(h * 60) });
  if (h < 48) return t('backups.age.hours', { n: Math.round(h) });
  return t('backups.age.days', { n: Math.round(h / 24) });
}

/** Ton de la couverture (plus haut = mieux — à l'inverse d'un usage). */
function coverageTone(pct: number | null): 'ok' | 'warn' | 'crit' | 'default' {
  if (pct === null) return 'default';
  if (pct >= 100) return 'ok';
  if (pct >= 75) return 'default';
  if (pct >= 50) return 'warn';
  return 'crit';
}

export function BackupClustersBody({
  rows,
  loading,
}: {
  rows: BackupClusterRow[] | null;
  loading: boolean;
}) {
  const { t } = useTranslation();

  // Tri persisté par carte (G1) ; valeur inconnue/corrompue → ordre d'entrée.
  const [sortKeyRaw, setSortKey] = useWidgetSetting<string>('overviewV5', 'backup-clusters', 'sortKey', '');
  const [sortDirRaw, setSortDir] = useWidgetSetting<string>('overviewV5', 'backup-clusters', 'sortDir', 'asc');
  const sort = useMemo<SortState<ClusterSortKey> | null>(() => {
    if (!SORT_KEYS.includes(sortKeyRaw as ClusterSortKey)) return null;
    return { key: sortKeyRaw as ClusterSortKey, dir: sortDirRaw === 'desc' ? 'desc' : 'asc' };
  }, [sortKeyRaw, sortDirRaw]);
  const onSort = (key: ClusterSortKey) => {
    const next = toggleSort(sort, key, INITIAL_DIR[key]);
    setSortKey(next.key);
    setSortDir(next.dir);
  };

  const sorted = useMemo(() => {
    if (rows === null || sort === null) return rows;
    return [...rows].sort((a, b) => {
      const va = sortValue(a, sort.key);
      const vb = sortValue(b, sort.key);
      // null toujours en dernier, sans inversion (règle C2/C5).
      if (va == null && vb == null) return a.name.localeCompare(b.name);
      if (va == null) return 1;
      if (vb == null) return -1;
      const cmp =
        typeof va === 'string' || typeof vb === 'string'
          ? String(va).localeCompare(String(vb))
          : (va as number) - (vb as number);
      if (cmp !== 0) return sort.dir === 'desc' ? -cmp : cmp;
      return a.name.localeCompare(b.name);
    });
  }, [rows, sort]);

  if (loading && rows === null) {
    return <p className="p-3 text-sm text-muted-foreground">…</p>;
  }
  if (sorted === null || sorted.length === 0) {
    return <p className="p-3 text-xs text-muted-foreground">{t('overview.backup.noData')}</p>;
  }

  return (
    <div className="h-full overflow-auto">
      <Table>
        <TableHeader>
          <tr>
            <SortableHead label={t('overview.backup.col.cluster')} sortKey="cluster" sort={sort} onSort={onSort} />
            <SortableHead label={t('overview.backup.col.coverage')} sortKey="coverage" sort={sort} onSort={onSort} />
            <SortableHead label={t('backups.summary.withoutBackup')} sortKey="withoutBackup" sort={sort} onSort={onSort} />
            <SortableHead label={t('backups.summary.oldest')} sortKey="oldest" sort={sort} onSort={onSort} />
            <SortableHead label={t('overview.backup.col.lastFailure')} sortKey="lastFailure" sort={sort} onSort={onSort} />
            <TableHead>{t('backups.summary.fetchedAt')}</TableHead>
          </tr>
        </TableHeader>
        <TableBody>
          {sorted.map((row) => (
            <tr key={row.endpointId}>
              <TableCell>
                <Link
                  to={`/backups?ep=${encodeURIComponent(row.endpointId)}`}
                  className="font-medium hover:text-primary hover:underline"
                >
                  {row.name}
                </Link>
                {!row.available && (
                  <Badge tone="crit" className="ml-2" title={row.error ?? undefined}>
                    {t('common.error')}
                  </Badge>
                )}
              </TableCell>
              <TableCell>
                {row.coveragePct !== null ? (
                  <span className="flex items-center gap-2">
                    <Progress value={row.coveragePct} tone={coverageTone(row.coveragePct)} className="w-20" />
                    <span className="whitespace-nowrap tabular-nums text-xs">
                      {row.coveragePct.toFixed(0)} % · {row.withBackup}/{row.total}
                    </span>
                  </span>
                ) : (
                  <span className="text-muted-foreground">—</span>
                )}
              </TableCell>
              <TableCell className="tabular-nums">
                {row.withoutBackup !== null ? (
                  <span className={row.withoutBackup > 0 ? 'font-medium text-warn' : undefined}>{row.withoutBackup}</span>
                ) : (
                  <span className="text-muted-foreground">—</span>
                )}
              </TableCell>
              <TableCell className="whitespace-nowrap">
                {row.oldestAgeHours !== null || row.available ? (
                  <span className={row.oldestStale ? 'font-semibold text-crit' : undefined}>
                    {fmtAge(row.oldestAgeHours, t)}
                  </span>
                ) : (
                  <span className="text-muted-foreground">—</span>
                )}
              </TableCell>
              <TableCell className="whitespace-nowrap text-xs">
                {row.lastFailureSec !== null ? (
                  <span className="text-crit" title={t('overview.backup.col.lastFailure')}>
                    {new Date(row.lastFailureSec * 1000).toLocaleString()}
                  </span>
                ) : (
                  <span className="text-muted-foreground">—</span>
                )}
              </TableCell>
              <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                {row.fetchedAt !== null ? new Date(row.fetchedAt).toLocaleString() : '—'}
              </TableCell>
            </tr>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}