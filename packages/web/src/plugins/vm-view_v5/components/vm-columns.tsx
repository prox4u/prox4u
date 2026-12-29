import type { ReactNode } from 'react';
import type { VmSummary } from '@prox4u/shared';
import { psiWorstOf, vmRightsizing } from '@prox4u/shared';
import { Badge } from '../../../components/ui/badge';
import { cn, formatBytes, formatPct, formatUptime } from '../../../lib/utils';

/**
 * VMS-D1/D3 (plan 51) — cellules du tableau des VMs : SOURCE UNIQUE du texte
 * affiché ET exporté (`vmCellText` — WYSIWYG : l'export CSV/JSON contient les
 * mêmes chaînes que l'écran) + rendu riche (`renderVmCell` — badges état/agent/
 * type). Les ids de colonnes viennent du catalogue shared `VM_TABLE_COLUMNS`.
 */

export interface VmCellCtx {
  /** fonction de traduction i18n (libellés statut/agent/jamais/jours). */
  t: (key: string, opts?: Record<string, unknown>) => string;
  /** langue courante (i18n.language) — date du dernier backup, jours. */
  lang: string;
  /** nom du cluster (colonne `cluster`) — absent = périmètre mono-endpoint. */
  clusterLabel?: string;
  /**
   * Dernier backup (unix secondes) — `null` = JAMAIS CONNU (« jamais »),
   * `undefined` = INCONNU (VM absente de /api/backups : endpoint indisponible,
   * template — « — »). Jamais de 0 trompeur.
   */
  lastBackupAtSec?: number | null;
}

const STATUS_TONE = { running: 'ok', paused: 'warn', stopped: 'default', unknown: 'default' } as const;

/** Date courte lisible du dernier backup (locale de l'UI). */
function fmtBackupDate(atSec: number, lang: string): string {
  const d = new Date(atSec * 1000);
  try {
    return d.toLocaleString(lang === 'en' ? 'en-GB' : 'fr-FR', { dateStyle: 'short', timeStyle: 'short' });
  } catch {
    return d.toISOString();
  }
}

/**
 * Texte BRUT d'une cellule (écran simplifié + export CSV/JSON). Valeurs vides →
 * '' (l'écran affiche alors « — », l'export une cellule vide ou « — » selon la
 * colonne — voir `renderVmCell` / `vmCellDisplay`).
 */
/** 63 lot 1b — verdict sizing LIVE (point courant ; le p95 complet reste au détail VM). */
function liveSizing(vm: VmSummary): 'oversized' | 'undersized' | 'ok' | 'noData' {
  return vmRightsizing([{ cpuPct: vm.cpuPct, memBytes: vm.memBytes }], {
    cores: vm.cpuAllocCores,
    memBytes: vm.maxmemBytes ?? vm.memBytes,
  }).verdict;
}

export function vmCellText(columnId: string, vm: VmSummary, ctx: VmCellCtx): string {
  switch (columnId) {
    case 'name':
      return vm.name;
    case 'vmid':
      return String(vm.vmid);
    case 'cluster':
      return ctx.clusterLabel ?? '';
    case 'node':
      return vm.node;
    case 'type':
      return vm.type === 'lxc' ? 'LXC' : 'VM';
    case 'status':
      return ctx.t(`vm.status.${vm.status}`);
    case 'agent':
      return vm.agentActive === null ? '—' : vm.agentActive ? ctx.t('vm.agent.active') : ctx.t('vm.agent.down');
    case 'ip':
      return vm.ipAddresses.join(', ');
    case 'tags':
      return (vm.tags ?? []).join(', ');
    case 'pool':
      return vm.pool ?? '';
    case 'os':
      return vm.os ?? '';
    case 'cpu':
      return `${vm.cpuPct.toFixed(1)} %`;
    case 'mem':
      return formatBytes(vm.memBytes) + (vm.maxmemBytes != null ? ` / ${formatBytes(vm.maxmemBytes)}` : '');
    case 'disk':
      return vm.diskBytes != null
        ? formatBytes(vm.diskBytes) + (vm.maxdiskBytes != null ? ` / ${formatBytes(vm.maxdiskBytes)}` : '')
        : '—';
    case 'cores':
      return String(vm.cpuAllocCores);
    case 'uptime':
      return formatUptime(vm.uptimeSec);
    case 'lastBackup': {
      const at = ctx.lastBackupAtSec;
      if (at === undefined) return '—'; // inconnu (absent de /api/backups)
      if (at === null) return ctx.t('vm.backup.never');
      return fmtBackupDate(at, ctx.lang);
    }
    case 'oldestSnapshot':
      return vm.oldestSnapshotAgeDays == null ? '—' : ctx.t('vm.value.days', { n: Math.round(vm.oldestSnapshotAgeDays) });
    case 'psiWorst':
      return formatPct(psiWorstOf(vm.pressure));
    // 63 lot 1b — HA / format disque / sizing live.
    case 'ha':
      return vm.haState == null ? '—' : vm.haState === 'started' ? ctx.t('vm.ha.on') : ctx.t('vm.ha.off');
    case 'diskFormat':
      return (vm.diskFormats ?? []).join(', ') || '—';
    case 'sizing': {
      const v = liveSizing(vm);
      if (v === 'noData') return '—';
      return ctx.t(`vm.rs.${v === 'oversized' ? 'over' : v === 'undersized' ? 'under' : 'ok'}`);
    }
    default:
      return '';
  }
}

/** Colonne numérique → cellule alignée à droite (en-tête compris). */
export const VM_RIGHT_ALIGNED_COLUMNS = new Set(['cpu', 'mem', 'disk', 'cores', 'uptime', 'psiWorst']);

/**
 * Rendu RICHE d'une cellule (badges état / agent / type, tags et IP avec
 * infobulle). Le texte de repli vient de `vmCellText` (source unique).
 */
export function renderVmCell(columnId: string, vm: VmSummary, ctx: VmCellCtx): ReactNode {
  const text = vmCellText(columnId, vm, ctx);
  switch (columnId) {
    case 'cluster':
      return <span className="text-muted-foreground">{text || '—'}</span>;
    case 'type':
      return (
        <Badge tone={vm.type === 'lxc' ? 'primary' : 'default'} className="px-1.5 py-0 text-[10px] uppercase">
          {vm.type === 'lxc' ? 'LXC' : 'VM'}
        </Badge>
      );
    case 'status':
      return (
        <Badge tone={STATUS_TONE[vm.status]} className="gap-1.5">
          <span
            className={cn(
              'h-1.5 w-1.5 rounded-full',
              vm.status === 'running' ? 'bg-ok' : vm.status === 'paused' ? 'bg-warn' : 'bg-muted-foreground/50',
            )}
          />
          {text}
        </Badge>
      );
    case 'agent':
      return vm.agentActive === null ? (
        <span className="text-muted-foreground">—</span>
      ) : vm.agentActive ? (
        <Badge tone="ok" className="gap-1.5">
          <span className="h-1.5 w-1.5 rounded-full bg-ok" />
          {text}
        </Badge>
      ) : (
        <Badge tone="crit" className="gap-1.5">
          <span className="h-1.5 w-1.5 rounded-full bg-crit" />
          {text}
        </Badge>
      );
    // 63 lot 1b — badges HA / sizing (format disque : texte muet ci-dessous).
    case 'ha':
      return vm.haState == null ? (
        <span className="text-muted-foreground">—</span>
      ) : (
        <Badge tone={vm.haState === 'started' ? 'ok' : 'warn'} className="gap-1.5">
          <span className={cn('h-1.5 w-1.5 rounded-full', vm.haState === 'started' ? 'bg-ok' : 'bg-warn')} />
          {text}
        </Badge>
      );
    case 'diskFormat':
      return <span className="text-muted-foreground">{text}</span>;
    case 'sizing': {
      const v = liveSizing(vm);
      if (v === 'noData') return <span className="text-muted-foreground">—</span>;
      return <Badge tone={v === 'oversized' ? 'warn' : v === 'undersized' ? 'crit' : 'ok'}>{text}</Badge>;
    }
    case 'tags':
      return text ? (
        <span className="block max-w-[160px] truncate text-muted-foreground" title={text}>
          {text}
        </span>
      ) : (
        <span className="text-muted-foreground">—</span>
      );
    case 'ip':
      return text ? (
        <span className="block max-w-[140px] truncate tabular-nums text-muted-foreground" title={text}>
          {text}
        </span>
      ) : (
        <span className="text-muted-foreground">—</span>
      );
    case 'pool':
    case 'os':
      return text || <span className="text-muted-foreground">—</span>;
    case 'lastBackup': {
      const at = ctx.lastBackupAtSec;
      if (at === null) return <span className="text-muted-foreground italic">{text}</span>;
      return at === undefined ? <span className="text-muted-foreground">—</span> : <span className="tabular-nums">{text}</span>;
    }
    case 'disk':
      // V6 (inchangé) — infobulle sur la source de l'occupation disque.
      return (
        <span
          title={
            vm.diskSource === 'agent'
              ? ctx.t('vm.disk.tooltipAgent', { alloc: vm.maxdiskBytes != null ? formatBytes(vm.maxdiskBytes) : '—' })
              : vm.diskSource === 'none'
                ? ctx.t('vm.disk.tooltipNone')
                : vm.diskSource === 'pve' && vm.status !== 'running'
                  ? ctx.t('vm.disk.tooltipStoppedLxc')
                  : undefined
          }
        >
          {text}
        </span>
      );
    default:
      return text || <span className="text-muted-foreground">—</span>;
  }
}