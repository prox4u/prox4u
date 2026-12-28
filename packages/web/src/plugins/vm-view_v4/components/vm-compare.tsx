import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { VmDetailResponse } from '@prox4u/shared';
import { vmProtectionSummary } from '@prox4u/shared';
import { fetchVmDetail } from '../../../core/api/apiClient';
import { formatBytes } from '../../../lib/utils';
import { X } from 'lucide-react';

export interface CompareSpec {
  endpointId: string;
  vmid: number;
}

/**
 * 58a VMS-E E4 (plan 58, ex-D4) — comparaison de 2 à 4 VMs côte à côte
 * (`?compare=ep/vmid,ep/vmid`) : config, ressources, protection, snapshots ;
 * une ligne dont les valeurs DIFFÈRENT est surlignée. Lecture seule.
 */
export function VmCompare({ specs, onClose }: { specs: CompareSpec[]; onClose: () => void }) {
  const { t } = useTranslation();
  const [details, setDetails] = useState<(VmDetailResponse | null)[]>(specs.map(() => null));

  useEffect(() => {
    let on = true;
    specs.forEach((s, i) => {
      fetchVmDetail(s.endpointId, s.vmid)
        .then((d) => {
          if (on) setDetails((prev) => prev.map((p, j) => (j === i ? d : p)));
        })
        .catch(() => {
          // VM injoignable → colonne « — » (déjà null)
        });
    });
    return () => {
      on = false;
    };
  }, [specs]);

  const cell = (d: VmDetailResponse | null, f: (d: VmDetailResponse) => string): string => {
    if (!d) return '—';
    try {
      return f(d);
    } catch {
      return '—';
    }
  };

  const lines: Array<{ label: string; values: string[] }> = [
    { label: t('vm.compare.status'), values: specs.map((_, i) => cell(details[i], (d) => d.vm.status ?? '—')) },
    { label: t('vm.compare.node'), values: specs.map((_, i) => cell(details[i], (d) => d.vm.node ?? '—')) },
    { label: t('vm.compare.type'), values: specs.map((_, i) => cell(details[i], (d) => (d.vm.type === 'lxc' ? 'LXC' : 'QEMU'))) },
    { label: t('vm.compare.os'), values: specs.map((_, i) => cell(details[i], (d) => d.config?.os ?? d.vm.os ?? '—')) },
    { label: t('vm.compare.cores'), values: specs.map((_, i) => cell(details[i], (d) => String(d.vm.cpuAllocCores || d.config?.cpuAlloc || 0))) },
    { label: t('vm.compare.memory'), values: specs.map((_, i) => cell(details[i], (d) => formatBytes(d.vm.maxmemBytes ?? d.vm.memBytes ?? 0))) },
    { label: t('vm.compare.disks'), values: specs.map((_, i) => cell(details[i], (d) => (d.config?.disks ?? []).map((x) => formatBytes(x.sizeBytes)).join(' + ') || '—')) },
    { label: t('vm.compare.nets'), values: specs.map((_, i) => cell(details[i], (d) => (d.config?.nets ?? []).map((n) => n.bridge).join(', ') || '—')) },
    { label: t('vm.protection.backup'), values: specs.map((_, i) => cell(details[i], (d) => {
      const p = d.protection;
      if (!p || p.lastBackupAtSec == null) return t('vm.protection.never');
      const s = vmProtectionSummary(p, Date.now());
      return `${t('vm.protection.age', { h: Math.round(s.backupAgeHours ?? 0) })}${s.backupFailed ? ` (${t('vm.protection.failed')})` : ''}`;
    })) },
    { label: t('vm.protection.ha'), values: specs.map((_, i) => cell(details[i], (d) => {
      if (!d.protection || d.protection.haState == null) return t('vm.protection.haUnknown');
      return vmProtectionSummary(d.protection, Date.now()).haActive ? t('vm.protection.haActive') : t('vm.protection.haDisabled');
    })) },
    { label: t('vm.protection.replication'), values: specs.map((_, i) => cell(details[i], (d) => (d.protection?.replicationAgeHours != null ? t('vm.compare.yes') : t('vm.compare.no')))) },
    { label: t('vm.compare.snapshots'), values: specs.map((_, i) => cell(details[i], (d) => String(d.snapshots.length))) },
    { label: t('vm.compare.autostart'), values: specs.map((_, i) => cell(details[i], (d) => (d.config?.autostart == null ? '—' : d.config.autostart ? t('vm.snap.yes') : t('vm.snap.no')))) },
  ];

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold">{t('vm.compare.title', { n: specs.length })}</h2>
        <button type="button" onClick={onClose} className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
          <X className="h-3.5 w-3.5" /> {t('vm.compare.back')}
        </button>
      </div>
      <div className="overflow-x-auto rounded-xl border">
        <table className="w-full text-xs">
          <thead>
            <tr className="border-b bg-muted/40">
              <th className="px-2 py-1.5 text-left font-medium" />
              {specs.map((s, i) => (
                <th key={`${s.endpointId}/${s.vmid}`} className="px-2 py-1.5 text-left font-medium">
                  {details[i]?.vm.name ?? `#${s.vmid}`}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {lines.map((line) => {
              const differs = new Set(line.values).size > 1;
              return (
                <tr key={line.label} className="border-b last:border-0">
                  <td className="px-2 py-1.5 text-muted-foreground">{line.label}</td>
                  {line.values.map((v, i) => (
                    <td key={i} className={`px-2 py-1.5 tabular-nums ${differs ? 'bg-warn/10' : ''}`}>
                      {v}
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}