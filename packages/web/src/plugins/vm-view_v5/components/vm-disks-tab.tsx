import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { VmConfigInfo, VmFsResponse } from '@prox4u/shared';
import { fetchVmFs } from '../../../core/api/apiClient';
import { formatBytes } from '../../../lib/utils';
import { storageDeepLink } from '../../storage/lib/deep-link.js';

/**
 * 58a VMS-E E3 (plan 58) — onglet « Disques » du détail VM : disques déclarés
 * (config PVE : datastore + taille) + occupation par filesystem de l'agent
 * invité (/api/vm-fs, 24 h) + alerte > 90 % + lien vers la page Stockage.
 */
export function VmDisksTab({ endpointId, vmid, config }: { endpointId: string; vmid: number; config: VmConfigInfo | null }) {
  const { t } = useTranslation();
  const [fs, setFs] = useState<VmFsResponse | null>(null);

  useEffect(() => {
    let on = true;
    fetchVmFs(endpointId, vmid, 'day')
      .then((r) => {
        if (on) setFs(r);
      })
      .catch(() => {
        if (on) setFs(null); // agent absent / InfluxDB indisponible → disques seuls
      });
    return () => {
      on = false;
    };
  }, [endpointId, vmid]);

  const disks = config?.disks ?? [];
  // Dernier point par filesystem (occupation courante).
  const latest = new Map<string, VmFsResponse['series'][number]['points'][number] | null>(
    (fs?.series ?? []).map((s) => [s.mountpoint, s.points.length > 0 ? s.points[s.points.length - 1]! : null]),
  );
  if (disks.length === 0 && (fs?.series ?? []).length === 0) {
    return <div className="py-6 text-center text-xs text-muted-foreground">{t('vm.disks.none')}</div>;
  }

  return (
    <div className="space-y-2">
      {disks.map((d, i) => {
        return (
          <div key={`${d.storage}:${d.volume ?? i}`} className="rounded-lg border px-2.5 py-2 text-xs">
            <div className="flex items-center justify-between font-medium">
              <Link to={storageDeepLink(endpointId, d.storage)} className="text-primary hover:underline">
                {d.storage}
              </Link>
              <span className="tabular-nums text-muted-foreground">{formatBytes(d.sizeBytes)}</span>
            </div>
            {d.volume && <div className="mt-0.5 text-muted-foreground">{d.volume}</div>}
          </div>
        );
      })}
      {(fs?.series ?? []).map((s) => {
        const p = latest.get(s.mountpoint) ?? null;
        const pct = p && p.totalBytes ? Math.round(((p.usedBytes ?? 0) / p.totalBytes) * 100) : null;
        return (
          <div key={s.mountpoint} className="rounded-lg border px-2.5 py-2 text-xs">
            <div className="flex items-center justify-between font-medium">
              <span>
                {s.mountpoint} <span className="text-muted-foreground">({s.dev})</span>
              </span>
              <span className={`tabular-nums ${pct != null && pct > 90 ? 'font-semibold text-crit' : 'text-muted-foreground'}`}>
                {p && p.usedBytes != null && p.totalBytes != null
                  ? `${t('vm.disks.usage', { used: formatBytes(p.usedBytes), total: formatBytes(p.totalBytes), pct })}`
                  : '—'}
              </span>
            </div>
          </div>
        );
      })}
      {fs?.source === 'insufficientData' && (
        <div className="text-[11px] text-muted-foreground">{t('vm.disks.noFs')}</div>
      )}
    </div>
  );
}