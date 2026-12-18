import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { BackupGuestState, InvColumnDef, InvComplianceResult, InvFilter, InvGroup, InvSortDir, InvSortKey, InvVm } from '@prox4u/shared';
import { INV_COLUMNS, fmtSize, fmtUptime, invTotalDiskMb, invWorstSeverity, osDisplay, vmLink } from '@prox4u/shared';
import { AlertCircle, AlertTriangle, ChevronDown, ChevronRight, DatabaseBackup, ExternalLink, Network } from 'lucide-react';
import { Badge } from '../../../components/ui/badge';
import { Input, Select } from '../../../components/ui/input';
import { SortableHead } from '../../../components/ui/sortable-head';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../../components/ui/table';

export interface InvTableProps {
  /** lignes affichées (déjà filtrées + triées par la page) */
  vms: InvVm[];
  /**
   * Lignes D'AFFICHAGE groupées (INV-F4.2) : en-têtes de groupe, VMs, sous-totaux —
   * déjà découpées par la pagination de la page. Posé → la table rend ce tableau
   * (remplace le mode « une VM par ligne ») ; absent = mode plat historique.
   */
  display?: InvDisplayRow[];
  /** inventaire COMPLET — alimente les listes de valeurs des filtres énumérés (INV-B F1) */
  optionVms: InvVm[];
  /** findings de conformité par VM (INV-F3) — badges dans la cellule Nom */
  compliance?: InvComplianceResult;
  /**
   * Clés des colonnes écran affichées (INV-F1.1) — sous-ensemble de
   * `INV_SCREEN_COLUMNS` ; absent = toutes. « Nom » est garanti par la page.
   * Les clés extras (`INV_EXTRA_COLUMNS` : `lastBackup`, `links`) sont comprises
   * dans le même choix (INV-F7.3).
   */
  columns?: readonly string[];
  /** état de backup par `host/vmid` (INV-F7.3) — absent/échec = colonne « — » */
  backups?: Map<string, BackupGuestState>;
  filter: InvFilter;
  onFilterChange: (f: InvFilter) => void;
  sortKey: InvSortKey;
  sortDir: InvSortDir;
  onSortChange: (key: InvSortKey, dir: InvSortDir) => void;
}

/**
 * Colonnes de la table = `INV_COLUMNS` (source unique shared, INV-A E4 lot 2) filtrées
 * sur les clés rendues à l'écran : les 2 colonnes export-seules (noyau, arch)
 * n'ont pas de rendu table et sont sautées (uptime texte est rendu depuis
 * 18.5). Ordre / libellés / tri / filtres viennent de la définition shared ;
 * les rendus (badges, Go, teintes) restent ici.
 */
const RENDERED_KEYS = new Set([
  'name', 'hostname', 'vmid', 'host', 'node', 'type', 'status', 'agentActive', 'osType',
  'cpuCores', 'cpuPct', 'ramAllocMb', 'ramUsedMb', 'ramUsedPct', 'uptimeS', 'uptimeText',
  'disks', 'interfaces', 'ips', 'tags', 'notes', 'template',
]);
const COLS: InvColumnDef[] = INV_COLUMNS.filter((c) => RENDERED_KEYS.has(c.key));

/**
 * Les 21 colonnes écran dans l'ordre `INV_COLUMNS` (INV-F1.1) — exportées pour le
 * panneau « Colonnes » de la page (choix + validation `localStorage`).
 */
export const INV_SCREEN_COLUMNS: InvColumnDef[] = COLS;

/**
 * Colonnes ÉCRAN « extras » (INV-F7) — hors `INV_COLUMNS` (**jamais exportées**,
 * contrat « 25 colonnes » intact) mais cochables dans le panneau « Colonnes »
 * (mêmes clés persistées dans `prox4u.inv.columns`). Défaut = toutes cochées.
 */
export const INV_EXTRA_COLUMNS: Array<{ key: string; labelKey: string }> = [
  { key: 'lastBackup', labelKey: 'pxinv.col.lastBackup' },
  { key: 'links', labelKey: 'pxinv.col.links' },
];

/**
 * Ligne d'affichage de la table en mode groupé (INV-F4.2) : un en-tête de groupe
 * (repliable), une machine, ou une ligne de sous-total (totaux du GROUPE COMPLET —
 * pas de la page, discipline parc complet dès INV-F3).
 */
export type InvDisplayRow =
  | { kind: 'group'; group: InvGroup }
  | { kind: 'vm'; vm: InvVm; /** clé du groupe parent — masquée si le groupe est replié */ gkey?: string }
  | { kind: 'subtotal'; group: InvGroup };

function na(t: (k: string) => string): string {
  return t('pxinv.na');
}

/**
 * Cellule « Dernier backup » (INV-F7.3) — croise l'état de backup du module
 * backups (`BackupGuestState`, cache poller 15 min). Règles alignées sur le
 * module : templates exclus (« — »), jamais backupé → « Jamais » (warn), âge
 * ≥ 48 h en warn (même seuil que la carte « oldest » de /backups). `title` =
 * date + taille du dernier fichier (`lastBackupSize` est en OCTETS).
 */
function lastBackupCell(
  v: InvVm,
  backups: Map<string, BackupGuestState> | undefined,
  t: (k: string, o?: Record<string, unknown>) => string,
  locale?: string,
): JSX.Element {
  const dash = <span className="text-muted-foreground">—</span>;
  const s = backups?.get(`${v.host}/${v.vmid}`);
  if (!s || v.template) return dash;
  if (s.lastBackupAtSec == null) {
    return <span className="font-medium text-warn">{t('backups.age.never')}</span>;
  }
  const h = Math.max(0, (Date.now() / 1000 - s.lastBackupAtSec) / 3600);
  const label = h < 1
    ? t('backups.age.min', { n: Math.round(h * 60) })
    : h < 48
      ? t('backups.age.hours', { n: Math.round(h) })
      : t('backups.age.days', { n: Math.round(h / 24) });
  const title = s.lastBackupSize != null
    ? `${new Date(s.lastBackupAtSec * 1000).toLocaleString()} — ${fmtSize(s.lastBackupSize / 1024 / 1024, locale)}`
    : new Date(s.lastBackupAtSec * 1000).toLocaleString();
  return <span className={h >= 48 ? 'font-medium text-warn' : undefined} title={title}>{label}</span>;
}

/**
 * Liens inter-modules d'une VM (INV-F7.1) — colonne ÉCRAN en FIN, **hors
 * `INV_COLUMNS`** (exports strictement inchangés). Vue VM via `vmLink` (SEUL
 * générateur canonique, S9) ; topologie `?view=<endpoint>&q=<première IP>` ;
 * backups `?ep=<endpoint>&q=<vmid>` (deep-link F7.2).
 */
function vmLinks(v: InvVm, t: (k: string) => string): JSX.Element {
  // IP sans masque CIDR pour la recherche topologie (`q` texte libre).
  const ip = v.ips[0]?.split('/')[0];
  const topo = `/topology?view=${encodeURIComponent(v.host)}${ip ? `&q=${encodeURIComponent(ip)}` : ''}`;
  const cls = 'text-muted-foreground hover:text-primary';
  return (
    <div className="flex items-center gap-1.5">
      <Link to={vmLink({ endpointId: v.host, vmid: v.vmid })} aria-label={t('pxinv.link.vm')} title={t('pxinv.link.vm')} className={cls}>
        <ExternalLink className="h-3.5 w-3.5" />
      </Link>
      <Link to={topo} aria-label={t('pxinv.link.topo')} title={t('pxinv.link.topo')} className={cls}>
        <Network className="h-3.5 w-3.5" />
      </Link>
      <Link to={`/backups?ep=${encodeURIComponent(v.host)}&q=${v.vmid}`} aria-label={t('pxinv.link.backups')} title={t('pxinv.link.backups')} className={cls}>
        <DatabaseBackup className="h-3.5 w-3.5" />
      </Link>
    </div>
  );
}

/**
 * Un disque = deux lignes : le badge porte le point de montage + l'occupation (%) —
 * l'info actionable — et une sous-ligne atténuée donne les tailles utilisées/total.
 */
function diskBadge(d: InvVm['disks'][number], locale?: string): { head: string; sub: string; tone: 'default' | 'warn' | 'crit' } {
  const pct = d.usedPct ?? 0;
  return {
    head: `${d.mountpoint} · ${Math.round(pct)}%`,
    sub: `${fmtSize(d.usedMb ?? 0, locale)} / ${fmtSize(d.totalMb ?? 0, locale)}`,
    tone: pct >= 90 ? 'crit' : pct >= 70 ? 'warn' : 'default',
  };
}

/**
 * Tableau d'inventaire : une VM par ligne, multi-valeurs en badges, filtres par
 * colonne (sélecteurs énumérés + plages numériques), tri par en-tête. La
 * recherche globale est gérée par la page (champ dédié).
 */
export function ProxmoxInventoryTable({ vms, display, optionVms, compliance, columns, backups, filter, onFilterChange, sortKey, sortDir, onSortChange }: InvTableProps) {
  const { t, i18n } = useTranslation();

  // INV-F1.1 : sous-ensemble de colonnes choisi (ordre INV_COLUMNS conservé).
  const cols = useMemo(
    () => (columns ? COLS.filter((c) => columns.includes(c.key)) : COLS),
    [columns],
  );

  // INV-F7.3 : extras écran (Dernier backup, Liens) — ordre fixe, cochables dans
  // le panneau « Colonnes » ; absent = tous (défaut page = toutes cochées).
  const extras = useMemo(
    () => INV_EXTRA_COLUMNS.filter((e) => !columns || columns.includes(e.key)),
    [columns],
  );
  const span = cols.length + extras.length;

  // INV-F4.2 : mode groupé = la table rend les lignes display de la page (en-têtes
  // de groupe repliables + VMs + sous-totaux). Sans `display` : mode plat historique.
  const body = useMemo<InvDisplayRow[]>(
    () => display ?? vms.map((vm): InvDisplayRow => ({ kind: 'vm', vm })),
    [display, vms],
  );
  // Clés de groupes repliés — EN SESSION (le choix durable existe via les vues F1.2).
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const toggleGroup = (key: string): void => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  // Valeurs distinctes pour les sélecteurs énumérés (nœud/type/état) — calculées sur
  // l'inventaire COMPLET (INV-B F1) : sinon les listes se vident après chaque sélection
  // (options dérivées des lignes déjà filtrées).
  const distinct = useMemo(() => {
    const nodes = [...new Set(optionVms.map((v) => v.node))].sort();
    const types = [...new Set(optionVms.map((v) => v.type))].sort();
    const statuses = [...new Set(optionVms.map((v) => v.status))].sort();
    return { nodes, types, statuses };
  }, [optionVms]);

  const setEnum = (f: InvColumnDef['filter'], value: string) => {
    if (f === 'node') onFilterChange({ ...filter, node: value });
    else if (f === 'type') onFilterChange({ ...filter, type: value });
    else if (f === 'status') onFilterChange({ ...filter, status: value });
  };
  const setRange = (f: InvColumnDef['filter'], which: 'min' | 'max', value: string) => {
    const n = value === '' ? null : Number(value);
    if (f === 'cpu') onFilterChange({ ...filter, [which === 'min' ? 'cpuMin' : 'cpuMax']: n });
    else if (f === 'ram') onFilterChange({ ...filter, [which === 'min' ? 'ramMin' : 'ramMax']: n });
    else if (f === 'disk') onFilterChange({ ...filter, [which === 'min' ? 'diskMin' : 'diskMax']: n });
  };

  const cell = (v: InvVm, c: InvColumnDef): React.ReactNode => {
    switch (c.key) {
      case 'name': {
        // INV-F3 : badges de conformité (pire sévérité + compte) avec le détail
        // des findings en infobulle — PAS de colonne dédiée (choix de colonnes = F1).
        const findings = compliance?.get(v);
        if (!findings?.length) return v.name;
        const worst = invWorstSeverity(findings);
        const title = findings
          .map((f) => {
            const label = t(`pxinv.finding.${f.code}`);
            return `${label}${f.detail ? ` — ${f.detail}` : ''}${f.basis === 'assumed' ? ` (${t('pxinv.finding.assumed')})` : ''}`;
          })
          .join('\n');
        return (
          <span className="inline-flex items-center gap-1.5">
            <span className="font-medium">{v.name}</span>
            <span
              className={`inline-flex items-center gap-0.5 ${worst === 'crit' ? 'text-crit' : 'text-warn'}`}
              title={title}
            >
              {worst === 'crit'
                ? <AlertTriangle className="h-3 w-3" aria-hidden />
                : <AlertCircle className="h-3 w-3" aria-hidden />}
              <span className="tabular-nums">{findings.length}</span>
            </span>
          </span>
        );
      }
      case 'hostname': return v.hostname ?? na(t);
      case 'vmid': return v.vmid;
      case 'host': return v.host;
      case 'node': return v.node;
      case 'type': return v.type;
      case 'status':
        return <Badge tone={v.status === 'running' ? 'ok' : v.status === 'stopped' ? 'default' : 'warn'}>{v.status}</Badge>;
      case 'agentActive':
        if (v.agentActive === null) return na(t);
        return v.agentActive
          ? <Badge tone="ok">{t('pxinv.agent.active')}</Badge>
          : <Badge tone="crit">{t('pxinv.agent.down')}</Badge>;
      case 'osType':
        // 18.4 : nowrap + min-width — sans cela la colonne écrasée (~60 px)
        // repliait « Debian GNU/Linux 13 (trixie) » un mot par ligne (lignes
        // de 139 à 307 px mesurées sur le labo).
        return (
          <div className="min-w-[180px] whitespace-nowrap leading-tight">
            <div className="font-medium">{osDisplay(v)}</div>
            {(v.osArch || v.osKernel) && (
              <div className="text-[10px] text-muted-foreground">
                {[v.osArch, v.osKernel ? `${t('pxinv.kernel')} ${v.osKernel}` : null].filter(Boolean).join(' · ')}
              </div>
            )}
          </div>
        );
      case 'cpuCores': return v.cpuCores ?? na(t);
      case 'cpuPct': return v.cpuPct != null ? `${v.cpuPct.toFixed(1)} %` : na(t);
      case 'ramAllocMb': return v.ramAllocMb != null ? fmtSize(v.ramAllocMb, i18n.language) : na(t);
      case 'ramUsedMb': return v.ramUsedMb != null ? fmtSize(v.ramUsedMb, i18n.language) : na(t);
      case 'ramUsedPct': return v.ramUsedPct != null ? `${v.ramUsedPct.toFixed(1)} %` : na(t);
      case 'uptimeS': return v.uptimeS != null ? String(Math.round(v.uptimeS)) : na(t);
      // 18.5 : uptime LISIBLE (« 6 h 05 m ») — la colonne défaut depuis 18.4/18.5.
      case 'uptimeText': return fmtUptime(v.uptimeS);
      case 'disks':
        return v.disks.length
          ? (
            <div className="flex flex-col gap-1.5">
              {v.disks.map((d) => {
                const b = diskBadge(d, i18n.language);
                return (
                  <div key={d.mountpoint} className="flex flex-col gap-0.5">
                    <Badge tone={b.tone}>{b.head}</Badge>
                    <span className="pl-0.5 text-[10px] leading-none tabular-nums text-muted-foreground">{b.sub}</span>
                  </div>
                );
              })}
            </div>
          )
          : na(t);
      case 'interfaces':
        return v.interfaces.length
          ? <div className="flex flex-wrap gap-1">{v.interfaces.map((i) => <Badge key={i.name}>{i.name} {i.mac ?? ''}</Badge>)}</div>
          : na(t);
      case 'ips':
        return v.ips.length
          ? <div className="flex flex-wrap gap-1">{v.ips.map((ip) => <Badge key={ip} tone="default">{ip}</Badge>)}</div>
          : na(t);
      case 'tags':
        return v.tags.length
          ? <div className="flex flex-wrap gap-1">{v.tags.map((tag) => <Badge key={tag} tone="primary">{tag}</Badge>)}</div>
          : na(t);
      // 18.4 : truncate + title (texte complet au survol) — les notes longues
      // (config hostpci…) gonflaient les lignes sans limite.
      case 'notes': return v.notes
        ? <span className="block max-w-[260px] truncate" title={v.notes}>{v.notes}</span>
        : na(t);
      case 'template': return v.template ? t('pxinv.col.template') : '—';
      default: return null;
    }
  };

  const headFilter = (c: InvColumnDef): React.ReactNode => {
    // INV-C C3 : aria-label explicite de chaque filtre (lecteurs d'écran — un <select>
    // nu dans un <th> ne dit pas quelle colonne il filtre).
    const col = t(c.labelKey);
    // État agent : valeurs fixes (actif / inactif / n-a), pas de « distinct ».
    if (c.filter === 'agent') {
      return (
        <Select
          value={filter.agent}
          onChange={(e) => onFilterChange({ ...filter, agent: e.target.value })}
          className="mt-1 h-7"
          aria-label={t('pxinv.filter.ariaAll', { column: col })}
        >
          <option value="">{t('pxinv.filter.all')}</option>
          <option value="active">{t('pxinv.agent.active')}</option>
          <option value="down">{t('pxinv.agent.down')}</option>
          <option value="na">{t('pxinv.na')}</option>
        </Select>
      );
    }
    if (c.filter === 'node' || c.filter === 'type' || c.filter === 'status') {
      const options = c.filter === 'node' ? distinct.nodes : c.filter === 'type' ? distinct.types : distinct.statuses;
      const current = c.filter === 'node' ? filter.node : c.filter === 'type' ? filter.type : filter.status;
      return (
        <Select
          value={current}
          onChange={(e) => setEnum(c.filter, e.target.value)}
          className="mt-1 h-7"
          aria-label={t('pxinv.filter.ariaAll', { column: col })}
        >
          <option value="">{t('pxinv.filter.all')}</option>
          {options.map((o) => <option key={o} value={o}>{o}</option>)}
        </Select>
      );
    }
    if (c.filter === 'cpu' || c.filter === 'ram' || c.filter === 'disk') {
      // INV-B F5 : RAM/disque SAISIS EN GO (les KPIs affichent du Go) — le contrat
      // interne InvFilter reste en Mo (exports, deep-links), conversion ×1024 à la
      // frontière UI. CPU reste en %.
      const go = c.filter !== 'cpu';
      const min = c.filter === 'cpu' ? filter.cpuMin : c.filter === 'ram' ? filter.ramMin : filter.diskMin;
      const max = c.filter === 'cpu' ? filter.cpuMax : c.filter === 'ram' ? filter.ramMax : filter.diskMax;
      const shown = (v: number | null): string => (v == null ? '' : go ? String(Math.round(v / 102.4) / 10) : String(v));
      const set = (which: 'min' | 'max', value: string): void => {
        const n = value === '' ? null : Number(value);
        setRange(c.filter, which, n == null ? '' : String(go ? Math.round(n * 1024) : n));
      };
      return (
        <div className="mt-1 flex items-center gap-1">
          <Input
            type="number"
            step="any"
            placeholder={t('pxinv.filter.min')}
            value={shown(min)}
            onChange={(e) => set('min', e.target.value)}
            className="h-7"
            aria-label={t('pxinv.filter.ariaMin', { column: col })}
          />
          <span className="text-muted-foreground">–</span>
          <Input
            type="number"
            step="any"
            placeholder={t('pxinv.filter.max')}
            value={shown(max)}
            onChange={(e) => set('max', e.target.value)}
            className="h-7"
            aria-label={t('pxinv.filter.ariaMax', { column: col })}
          />
          {go && <span className="text-[10px] text-muted-foreground">{t('pxinv.unit.gb')}</span>}
        </div>
      );
    }
    return null;
  };

  return (
    <Table>
      <TableHeader>
        <TableRow>
          {cols.map((c) => {
            // INV-C C3 : les en-têtes triables passent par SortableHead (socle S5) —
            // `aria-sort` + tri au clavier ; le filtre par colonne part en `children`
            // (rendu sous le bouton, comme avant). `align-top` conserve le style.
            if (c.sortKey) {
              return (
                <SortableHead
                  key={c.key}
                  label={t(c.labelKey)}
                  sortKey={c.sortKey}
                  sort={{ key: sortKey, dir: sortDir }}
                  onSort={(key) => onSortChange(key, sortKey === key && sortDir === 'asc' ? 'desc' : 'asc')}
                  className="align-top"
                >
                  {headFilter(c)}
                </SortableHead>
              );
            }
            return (
              <TableHead key={c.key} className="align-top">
                {t(c.labelKey)}
                {headFilter(c)}
              </TableHead>
            );
          })}
          {/* Colonnes ÉCRAN extras (INV-F7) — hors INV_COLUMNS (jamais exportées). */}
          {extras.map((e) => (
            <TableHead key={e.key} className={e.key === 'links' ? 'w-px' : undefined}>{t(e.labelKey)}</TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>
        {body.flatMap((r) => {
          // VM plate (mode plat ou groupe déplié)
          const vmRow = (v: InvVm): JSX.Element => (
            <TableRow key={`${v.host}/${v.vmid}`}>
              {cols.map((c) => (
                <TableCell key={c.key} className={c.kind === 'num' ? 'text-right tabular-nums' : undefined}>
                  {cell(v, c)}
                </TableCell>
              ))}
              {extras.map((e) => (
                <TableCell key={e.key}>
                  {e.key === 'lastBackup' ? lastBackupCell(v, backups, t, i18n.language) : vmLinks(v, t)}
                </TableCell>
              ))}
            </TableRow>
          );
          if (r.kind === 'vm') return r.gkey != null && collapsed.has(r.gkey) ? [] : vmRow(r.vm);
          // En-tête de groupe : bouton repliable (aria-expanded) + sous-totaux compacts
          if (r.kind === 'group') {
            const isCollapsed = collapsed.has(r.group.key);
            return (
              <TableRow key={`g:${r.group.key}`} className="bg-muted/40">
                <TableCell colSpan={span} className="p-0">
                  <button
                    type="button"
                    aria-expanded={!isCollapsed}
                    onClick={() => toggleGroup(r.group.key)}
                    className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs font-semibold hover:bg-accent/50"
                    title={r.group.key === '' ? t('pxinv.group.untaggedHint') : undefined}
                  >
                    {isCollapsed
                      ? <ChevronRight className="h-3.5 w-3.5 shrink-0" />
                      : <ChevronDown className="h-3.5 w-3.5 shrink-0" />}
                    <span>{r.group.key === '' ? t('pxinv.group.untagged') : r.group.label}</span>
                    <Badge tone="default">{r.group.totals.count}</Badge>
                    <span className="font-normal text-muted-foreground">
                      {t('pxinv.group.summary', {
                        running: r.group.totals.running,
                        ram: fmtSize(r.group.totals.ramAllocMb, i18n.language),
                        cores: r.group.totals.cpuCores,
                        disk: fmtSize(r.group.totals.diskMb, i18n.language),
                      })}
                    </span>
                  </button>
                </TableCell>
              </TableRow>
            );
          }
          // Sous-total — groupe replié → VMs et sous-total masqués
          if (collapsed.has(r.group.key)) return [];
          return (
            <TableRow key={`st:${r.group.key}`} className="bg-muted/20">
              <TableCell colSpan={span} className="py-1 text-right text-xs font-medium tabular-nums text-muted-foreground">
                {t('pxinv.subtotal')} · {t('pxinv.group.summary', {
                  running: r.group.totals.running,
                  ram: fmtSize(r.group.totals.ramAllocMb, i18n.language),
                  cores: r.group.totals.cpuCores,
                  disk: fmtSize(r.group.totals.diskMb, i18n.language),
                })}
              </TableCell>
            </TableRow>
          );
        })}
        {body.length === 0 && (
          <TableRow>
            <TableCell colSpan={span} className="py-8 text-center text-muted-foreground">
              {t('pxinv.empty')}
            </TableCell>
          </TableRow>
        )}
      </TableBody>
    </Table>
  );
}

/** Volume total d'une VM (Mo) — utilisé pour l'affichage / le tri. */
export { invTotalDiskMb };
