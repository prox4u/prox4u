import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { RefreshCw, ServerCog } from 'lucide-react';
import { Badge } from '../../../components/ui/badge';
import { Button } from '../../../components/ui/button';
import { CollapsibleSection } from '../../../components/ui/collapsible-section';
import { Skeleton } from '../../../components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../../components/ui/table';
import { formatBytes } from '../../../lib/utils';
import { influxShardsApi, type InfluxShardInstanceStatus } from '../lib/influx-shards-api';

/** Identifiant stable d'une ligne : endpointId du shard, ou « global » pour l'instance globale. */
function idOf(inst: InfluxShardInstanceStatus): string {
  return inst.endpointId ?? 'global';
}

/**
 * Carte « Instances » (70 W2 — G4 D2 plan 70, ONGLET ADMIN UNIQUEMENT) : état
 * PAR instance via GET /api/admin/influx-shards/status (ping + bases — boucle
 * serveur bornée, échec isolé par instance). Labo (0 shard configuré) → la
 * route renvoie la seule instance globale → tableau 1 ligne (pas de message
 * « vide » trompeur). Clic ligne → sélection (?instance= — état URL de la page).
 */
export function InfluxInstancesCard({ selected, onSelect }: { selected: string | null; onSelect: (id: string | null) => void }) {
  const { t } = useTranslation();
  const [instances, setInstances] = useState<InfluxShardInstanceStatus[] | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(() => {
    influxShardsApi
      .status()
      .then((r) => {
        setInstances(r.instances);
        setFailed(false);
      })
      .catch((err) => {
        console.warn('chargement /api/admin/influx-shards/status en échec', err);
        setFailed(true);
      });
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  return (
    <CollapsibleSection
      title={
        <span className="flex items-center gap-2">
          <ServerCog className="h-4 w-4 text-muted-foreground" aria-hidden />
          {t('influxdb.instances.title')}
        </span>
      }
      defaultOpen
    >
      <div className="p-3">
        <p className="mb-2 text-xs text-muted-foreground">{t('influxdb.instances.note')}</p>
        <div className="mb-2 flex justify-end">
          <Button variant="outline" size="sm" onClick={load}>
            <RefreshCw className="mr-1 h-3.5 w-3.5" aria-hidden />
            {t('influxdb.instances.refresh')}
          </Button>
        </div>
        {failed && instances == null ? (
          <p className="px-1 py-3 text-sm text-muted-foreground">{t('influxdb.instances.error')}</p>
        ) : instances == null ? (
          <div className="space-y-2 p-1">
            {Array.from({ length: 2 }).map((_, i) => (
              <Skeleton key={i} className="h-8 w-full" />
            ))}
          </div>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('influxdb.instances.col.instance')}</TableHead>
                <TableHead>{t('influxdb.instances.col.etat')}</TableHead>
                <TableHead>{t('influxdb.instances.col.bases')}</TableHead>
                <TableHead>{t('influxdb.instances.col.queue')}</TableHead>
                <TableHead>{t('influxdb.instances.col.disk')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {instances.map((inst) => {
                const id = idOf(inst);
                const isSel = selected === id;
                return (
                  <TableRow
                    key={id}
                    className={`cursor-pointer ${isSel ? 'bg-secondary/60' : ''}`}
                    onClick={() => onSelect(isSel ? null : id)}
                  >
                    <TableCell className="font-mono text-sm">
                      {inst.endpointId ?? t('influxdb.instances.global')}
                    </TableCell>
                    <TableCell>
                      {inst.ok ? (
                        <Badge tone="ok">{t('influxdb.instances.ok')}</Badge>
                      ) : (
                        <span className="flex flex-col items-start gap-0.5">
                          <Badge tone="crit">{t('influxdb.instances.ko')}</Badge>
                          {inst.error && <span className="text-xs text-crit">{inst.error}</span>}
                        </span>
                      )}
                    </TableCell>
                    <TableCell>
                      {inst.databases.length === 0 ? (
                        <span className="text-sm text-muted-foreground">{t('influxdb.instances.noBases')}</span>
                      ) : (
                        <span className="flex flex-wrap gap-1">
                          {inst.databases.map((d) => (
                            <span key={d.name} className="rounded border px-1.5 py-0.5 font-mono text-[10px]">
                              {d.name}
                              {d.retention ? ` · ${d.retention}` : ''}
                            </span>
                          ))}
                        </span>
                      )}
                    </TableCell>
                    {/* B5 — charge/santé : file d'écriture (stats getStats, in-memory).
                        Add-only : stats absente (serveur antérieur) → « — ». */}
                    <TableCell>
                      {inst.stats ? (
                        <span className="flex flex-col items-start gap-0.5">
                          <span className="font-mono text-sm">{inst.stats.queueDepth}</span>
                          {inst.stats.dropped > 0 || inst.stats.failedBatches > 0 ? (
                            <span className="text-xs text-crit">
                              {t('influxdb.instances.queueIssues', { dropped: inst.stats.dropped, failed: inst.stats.failedBatches })}
                            </span>
                          ) : (
                            <span className="text-xs text-muted-foreground">{t('influxdb.instances.queueUnit')}</span>
                          )}
                        </span>
                      ) : (
                        <span className="text-sm text-muted-foreground">—</span>
                      )}
                    </TableCell>
                    {/* B5 — capacité : disque rootfs du nœud portant l'instance
                        (Telegraf). Non mappé/ambigu (null) → « — » (jamais un chiffre faux). */}
                    <TableCell>
                      {inst.hostDisk ? (
                        <span className="flex flex-col items-start gap-0.5" title={inst.hostDisk.node}>
                          <span className="font-mono text-sm">
                            {formatBytes(inst.hostDisk.usedBytes)} / {formatBytes(inst.hostDisk.totalBytes)}
                          </span>
                          <span className="text-xs text-muted-foreground">
                            {inst.hostDisk.totalBytes > 0
                              ? `${Math.round((inst.hostDisk.usedBytes / inst.hostDisk.totalBytes) * 100)} % · ${inst.hostDisk.node}`
                              : inst.hostDisk.node}
                          </span>
                        </span>
                      ) : (
                        <span className="text-sm text-muted-foreground">—</span>
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
      </div>
    </CollapsibleSection>
  );
}