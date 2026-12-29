import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { History } from 'lucide-react';
import { driftSeverity, type DriftSeverity } from '@prox4u/shared';
import {
  fetchDriftHistoryDiff,
  fetchDriftSnapshots,
  type DriftHistoryDiffResponse,
} from '../../../core/api/apiClient';
import { Badge } from '../../../components/ui/badge';
import { Button } from '../../../components/ui/button';
import { CollapsibleSection } from '../../../components/ui/collapsible-section';
import { Select } from '../../../components/ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../../components/ui/table';

/** Même format que la page (drift.tsx `fmtDateTime`) — locale de l'utilisateur. */
function fmtDateTime(t: number): string {
  return new Date(t).toLocaleString(undefined, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

const OP_CLASS: Record<string, string> = {
  added: 'text-ok border-ok/40 bg-ok/10',
  removed: 'text-crit border-crit/40 bg-crit/10',
  changed: 'text-warn border-warn/40 bg-warn/10',
  moved: 'text-primary border-primary/40 bg-primary/10',
};

const SEV_TONE: Record<DriftSeverity, 'crit' | 'warn' | 'default'> = { crit: 'crit', medium: 'warn', low: 'default' };

/**
 * Plan 71 (DRF-V2/E1) — « Comparer deux dates » : historique borné (N=30)
 * des snapshots d'un endpoint + diff CALCULÉ CÔTÉ SERVEUR entre deux
 * instantanés (`from` = référence, `to` = courant). Add-only : les sections
 * existantes de la page /drift sont inchangées. Les catégories complètes ne
 * sortent jamais de l'API (métadonnées `takenAt` seules).
 */
export function SnapshotHistoryBody({ endpointId }: { endpointId: string }) {
  const { t } = useTranslation();
  const [snaps, setSnaps] = useState<number[] | null>(null);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [result, setResult] = useState<DriftHistoryDiffResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    setSnaps(null);
    setResult(null);
    setError(null);
    fetchDriftSnapshots(endpointId)
      .then((r) => {
        const list = r.snapshots.map((s) => s.takenAt);
        setSnaps(list);
        // Défaut honnête : plus ANCIEN → plus récent (le sens naturel du temps).
        if (list.length >= 2) {
          setFrom(String(list[0]));
          setTo(String(list[list.length - 1]));
        }
      })
      .catch((err) => {
        setError((err as Error).message);
        setSnaps([]);
      });
  }, [endpointId]);

  useEffect(() => {
    load();
  }, [load]);

  const compare = useCallback(() => {
    const f = Number(from);
    const o = Number(to);
    if (!Number.isFinite(f) || !Number.isFinite(o)) return;
    setBusy(true);
    setError(null);
    fetchDriftHistoryDiff(endpointId, f, o)
      .then((r) => setResult(r))
      .catch((err) => setError((err as Error).message))
      .finally(() => setBusy(false));
  }, [endpointId, from, to]);

  const enough = (snaps?.length ?? 0) >= 2;

  return (
    <CollapsibleSection
      title={
        <span className="flex items-center gap-2">
          <History className="h-4 w-4 text-muted-foreground" aria-hidden />
          {t('drift.snapshots.title')}
        </span>
      }
    >
      <div className="space-y-3 p-3">
        <p className="text-xs text-muted-foreground">{t('drift.snapshots.hint', { n: snaps?.length ?? 0, max: 30 })}</p>
        {error && !snaps ? (
          <p className="text-xs text-crit">{t('drift.snapshots.error', { msg: error })}</p>
        ) : snaps == null ? (
          <p className="text-xs text-muted-foreground">…</p>
        ) : !enough ? (
          <p className="text-xs text-muted-foreground">{t('drift.snapshots.empty')}</p>
        ) : (
          <>
            <div className="flex flex-wrap items-end gap-2">
              <div className="space-y-1">
                <label className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                  {t('drift.snapshots.from')}
                </label>
                <Select value={from} onChange={(e) => setFrom(e.target.value)} className="w-56">
                  {snaps.map((s) => (
                    <option key={s} value={String(s)}>
                      {fmtDateTime(s)}
                    </option>
                  ))}
                </Select>
              </div>
              <div className="space-y-1">
                <label className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                  {t('drift.snapshots.to')}
                </label>
                <Select value={to} onChange={(e) => setTo(e.target.value)} className="w-56">
                  {snaps.map((s) => (
                    <option key={s} value={String(s)}>
                      {fmtDateTime(s)}
                    </option>
                  ))}
                </Select>
              </div>
              <Button variant="outline" size="sm" onClick={compare} disabled={busy || from === to}>
                {busy ? '…' : t('drift.snapshots.compare')}
              </Button>
            </div>

            {error && <p className="text-xs text-crit">{t('drift.snapshots.error', { msg: error })}</p>}

            {result && (
              <div className="space-y-2">
                <div className="flex items-center gap-2">
                  <Badge tone="default">
                    {t('drift.snapshots.result', { from: fmtDateTime(result.from), to: fmtDateTime(result.to) })}
                  </Badge>
                  {result.diffs.length === 0 ? (
                    <span className="text-xs text-ok">{t('drift.snapshots.same')}</span>
                  ) : (
                    <span className="text-xs text-muted-foreground">
                      {t('drift.snapshots.count', { n: result.diffs.length })}
                    </span>
                  )}
                </div>
                {result.diffs.length > 0 && (
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>{t('drift.col.op')}</TableHead>
                        <TableHead>{t('drift.col.path')}</TableHead>
                        <TableHead>{t('drift.col.before')}</TableHead>
                        <TableHead>{t('drift.col.after')}</TableHead>
                        <TableHead>{t('drift.col.category')}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {result.diffs.map((d, i) => {
                        const sev = driftSeverity(d.path, d.category);
                        return (
                          <TableRow key={`${d.path}-${i}`}>
                            <TableCell>
                              <span className={`rounded border px-1.5 py-0.5 text-[10px] font-medium ${OP_CLASS[d.op] ?? ''}`}>
                                {t(`drift.op.${d.op}`)}
                              </span>
                            </TableCell>
                            <TableCell className="max-w-72 truncate font-mono text-xs" title={d.path}>
                              {d.path}
                            </TableCell>
                            <TableCell className="max-w-40 truncate font-mono text-xs text-muted-foreground" title={d.before}>
                              {d.before || '—'}
                            </TableCell>
                            <TableCell className="max-w-40 truncate font-mono text-xs" title={d.after}>
                              {d.after || '—'}
                            </TableCell>
                            <TableCell>
                              <span className="flex items-center gap-1">
                                <Badge tone={SEV_TONE[sev]}>{t(`drift.cat.${d.category}`)}</Badge>
                              </span>
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </CollapsibleSection>
  );
}