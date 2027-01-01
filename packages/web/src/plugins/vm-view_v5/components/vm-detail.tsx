import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { ArrowLeft, ChevronLeft, ChevronRight, Container, MonitorSmartphone, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { VmDetailResponse, VmSummary, WidgetItem } from '@prox4u/shared';
import { addWidget, matchAgentNetsByMac, mergePageConfig, psiSeverity, pveConsoleUrl, removeWidget, vmProtectionSummary, vmRightsizing, type VmRightsizingResult } from '@prox4u/shared';
import { VmDisksTab } from './vm-disks-tab';
import { VmHistoryTab } from './vm-history-tab';
import { fetchCapacity, fetchVmDetail, fetchVmMetrics } from '../../../core/api/apiClient';
import type { CapacityResponse } from '../../../core/api/types';
import { CapacityChartBody } from '../../hypervision_v5/components/capacity-chart';
// VMS-C2 (plan 51) — rendu Markdown SÛR (marked + DOMPurify) pour la description
// de la VM (widget vm-tags-notes) — même stack que la notice Documentation.
import { renderMarkdown } from '../../docs/lib/markdown';
import { useVisibilityInterval } from '../lib/use-visibility-interval';
import { VmMonitor } from './vm-monitor';
import { Badge } from '../../../components/ui/badge';
import { Skeleton } from '../../../components/ui/skeleton';
import { cn, formatBytes, formatUptime } from '../../../lib/utils';
import { useUserConfig } from '../../../store/user-config';
import type { CoreWidgetDef } from '../../../core/widgets/types';
import { layoutsEqual } from '../../../core/widgets/types';
import { WidgetGridLayout } from '../../../core/widgets/widget-grid';
import { WidgetLibraryPanel } from '../../../core/widgets/widget-library';
import { WidgetToolbar } from '../../../core/widgets/widget-toolbar';
import { storageDeepLink } from '../../storage/lib/deep-link.js';

interface Props {
  endpointId: string;
  /** Nom affiché de l'endpoint (« Géré par » / « Cluster » des objets liés). */
  endpointName: string;
  vmid: number;
  /** URL API PVE de l'endpoint (https://host:8006) — requis pour la console web. */
  endpointUrl?: string;
  /** Horodatage (ms) du dernier snapshot live — « Dernière mise à jour » du panneau Utilisation. */
  lastUpdated?: number;
  /**
   * 19.2 (V3) — résumé LIVE du snapshot WS (push 5 s) : TOUTES les valeurs
   * dynamiques (état, CPU, RAM, disque, uptime, IPs, nœud) viennent de là ;
   * `fetchVmDetail` ne fournit plus que le STATIQUE (configuration, snapshots,
   * interfaces agent), rechargé à la demande / 5 min / changement d'état.
   */
  liveVm?: VmSummary;
  /** V5 (19.3) — onglet actif (URL `tab` portée par la page) ; valeur invalide → Résumé. */
  tab?: string;
  onTabChange: (tab: string) => void;
  onClose: () => void;
  /** 58e VMS-F F2 (plan 58) — navigation VM précédente/suivante de la liste filtrée. */
  onNavPrev?: () => void;
  onNavNext?: () => void;
}

type Tab = 'summary' | 'monitor' | 'config' | 'network' | 'snapshots' | 'disks' | 'history';

const STATUS_TONE = { running: 'ok', paused: 'warn', stopped: 'default', unknown: 'default' } as const;

/** Valeurs valides du paramètre d'URL `tab` (19.3/V5) — invalide → Résumé. */
const VM_TAB_IDS: readonly string[] = ['summary', 'monitor', 'config', 'network', 'snapshots', 'disks', 'history'];

// Cache module de la capacity planning par endpoint (TTL 5 min) — la capacity est au
// niveau CLUSTER (identique pour toutes les VMs de l'endpoint) → pas de re-fetch en
// changeant de VM. Donnée secondaire : un échec ne casse pas le panneau.
const CAPACITY_TTL_MS = 5 * 60 * 1000;
const capacityCache = new Map<string, { at: number; value: CapacityResponse }>();

/** Capacity planning du cluster (endpoint) — pour la section « Capacité du cluster » du Résumé. */
function useClusterCapacity(endpointId: string): CapacityResponse | null {
  const [capacity, setCapacity] = useState<CapacityResponse | null>(null);
  useEffect(() => {
    const cached = capacityCache.get(endpointId);
    if (cached && Date.now() - cached.at < CAPACITY_TTL_MS) {
      setCapacity(cached.value);
      return;
    }
    let alive = true;
    setCapacity(null); // endpointId changé → reset pendant le fetch
    fetchCapacity(endpointId)
      .then((c) => {
        capacityCache.set(endpointId, { at: Date.now(), value: c });
        if (alive) setCapacity(c);
      })
      .catch((e) => console.warn('chargement capacity (détail VM) en échec', e));
    return () => {
      alive = false;
    };
  }, [endpointId]);
  return capacity;
}

/** Pastille d'état (running/paused/arrêté). */
function StatusDot({ status }: { status: VmDetailResponse['vm']['status'] }) {
  return (
    <span
      className={cn(
        'inline-block h-1.5 w-1.5 shrink-0 rounded-full',
        status === 'running' ? 'bg-ok' : status === 'paused' ? 'bg-warn' : 'bg-muted-foreground/50',
      )}
    />
  );
}

/** Barre d'utilisation (utilisé / alloué) avec code couleur >80 % warn, >90 % crit. */
function UsageBar({ used, max }: { used: number; max: number | null }) {
  if (max == null || max <= 0) return <div className="h-1.5 w-full rounded-full bg-secondary" />;
  const pct = Math.min(100, (used / max) * 100);
  return (
    <div className="h-1.5 w-full rounded-full bg-secondary">
      <div
        className={cn('h-1.5 rounded-full', pct >= 90 ? 'bg-crit' : pct >= 80 ? 'bg-warn' : 'bg-primary')}
        style={{ width: `${pct}%` }}
      />
    </div>
  );
}

/**
 * Ligne PSI d'une ressource : « some » et « full » en colonnes alignées sous
 * l'en-tête du panneau, colorées selon psiSeverity (warn : some ≥ 10 ou
 * full ≥ 1 ; crit : some ≥ 25 ou full ≥ 10). null → « — ».
 */
function PsiRow({ label, some, full }: { label: string; some: number | null; full: number | null }) {
  const cls = (some: number | null, full: number | null) => {
    const sev = psiSeverity(some, full);
    return sev === 'crit' ? 'text-crit' : sev === 'warn' ? 'text-warn' : '';
  };
  const fmt = (v: number | null) => (v != null ? `${v.toFixed(2)}` : '—');
  return (
    <div className="flex items-baseline justify-between gap-3 text-xs">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-right font-medium tabular-nums">
        <span className="inline-block w-14">{fmt(some)}</span>
        <span className={cn('inline-block w-14', cls(some, full))}>{fmt(full)}</span>
      </dd>
    </div>
  );
}

/**
 * Corps d'un panneau Résumé dans la grille personnalisable — le frame de widget
 * (WidgetFrame) fournit la carte + le titre + le handle de drag + le bouton
 * « retirer ». `<dl>` pour la validité des `<dt>`/`<dd>` de `Row` (les panneaux
 * sans `Row` — Utilisation — restent valides : un `<dl>` peut contenir des `<div>`).
 */
function PanelBody({ children }: { children: ReactNode }) {
  return <dl className="space-y-1.5 p-3">{children}</dl>;
}

/** Ligne libellé (gauche, atténué) / valeur (droite). */
function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3 text-xs">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 truncate text-right font-medium">{children}</dd>
    </div>
  );
}

/**
 * Page détail d'une VM — approche vCenter (v2) : en-tête (nom, état, console web),
 * onglets Résumé / Configuration / Réseau / Snapshots. Le Résumé est une grille de
 * panneaux type vSphere (OS invité, Détails VM, Matériel, Utilisation, Objets liés…).
 * Données (19.2/V3) : valeurs DYNAMIQUES = snapshot WS live (prop `liveVm`, push 5 s) ;
 * `fetchVmDetail` = STATIQUE uniquement (config 1 h, snapshots, interfaces agent),
 * rechargé au montage, via le bouton « Actualiser », toutes les 5 min et quand
 * l'état / le nœud de la VM change. Pied : « temps réel » ≠ « configuration lue à ».
 */
/**
 * 58e VMS-F F1 (plan 58) — corps du widget « Rightsizing » : p95 CPU/RAM sur
 * 30 jours (`fetchVmMetrics`) vs allocation → verdict + suggestion (shared pur
 * `vmRightsizing`). Repli noData si Influx absent / VM récente.
 */
function RightsizingBody({ endpointId, vmid, cores, memBytes }: { endpointId: string; vmid: number; cores: number; memBytes: number }) {
  const { t } = useTranslation();
  const [res, setRes] = useState<VmRightsizingResult | null>(null);
  useEffect(() => {
    let on = true;
    fetchVmMetrics(endpointId, vmid, 'month')
      .then((r) => {
        if (on) setRes(vmRightsizing(r.points, { cores, memBytes }));
      })
      .catch(() => {
        if (on) setRes(null);
      });
    return () => {
      on = false;
    };
  }, [endpointId, vmid, cores, memBytes]);
  if (res == null) return <PanelBody><span className="text-xs text-muted-foreground">{t('vm.rs.loading')}</span></PanelBody>;
  if (res.verdict === 'noData') {
    return <PanelBody><span className="text-xs text-muted-foreground">{t('vm.rs.nodata')}</span></PanelBody>;
  }
  const tone = res.verdict === 'oversized' ? 'text-warn' : res.verdict === 'undersized' ? 'text-crit' : 'text-ok';
  return (
    <PanelBody>
      <Row label={t('vm.rs.verdict')}>
        <span className={`font-semibold ${tone}`}>
          {t(res.verdict === 'oversized' ? 'vm.rs.over' : res.verdict === 'undersized' ? 'vm.rs.under' : 'vm.rs.ok')}
        </span>
      </Row>
      <Row label={t('vm.rs.cpu')}>{res.cpuP95 != null ? `${res.cpuP95.toFixed(0)} %` : '—'}</Row>
      <Row label={t('vm.rs.mem')}>
        {res.memP95 != null ? formatBytes(res.memP95) : '—'}
        {res.memP95 != null && memBytes > 0 ? ` / ${formatBytes(memBytes)}` : ''}
      </Row>
      {res.suggestion && (
        <Row label={t('vm.rs.sugg')}>
          {res.suggestion.cores != null ? t('vm.rs.cores', { n: res.suggestion.cores }) : ''}
          {res.suggestion.memBytes != null ? ` · ${formatBytes(res.suggestion.memBytes)}` : ''}
        </Row>
      )}
    </PanelBody>
  );
}

export function VmDetail({ endpointId, endpointName, vmid, endpointUrl, lastUpdated, liveVm, tab, onTabChange, onClose, onNavPrev, onNavNext }: Props) {
  const { t } = useTranslation();
  const [data, setData] = useState<VmDetailResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  // V5 (19.3) — onglet = URL de la page (`tab`) ; valeur invalide → Résumé.
  const activeTab: Tab = VM_TAB_IDS.includes(tab ?? '') ? (tab as Tab) : 'summary';
  // 19.2 (V3) — cycle de rechargement de la CONFIGURATION : nonce (bouton
  // « Actualiser », intervalle 5 min, changement d'état/nœud) + horodatage de
  // la dernière lecture réussie (« configuration lue à HH:MM » du pied).
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [configAt, setConfigAt] = useState<number | null>(null);
  const statusRef = useRef<VmSummary['status'] | null>(null);
  const nodeRef = useRef<string | null>(null);
  // Capacity planning du cluster (endpoint) — section « Capacité du cluster » du Résumé.
  const capacity = useClusterCapacity(endpointId);

  // Personnalisation de la grille Résumé par utilisateur : scope = « endpoint/vmid »
  // (vmid stable au renommage — le nom n'entre jamais dans la clé). Persistance
  // /api/user-config (serveur = source de vérité, suit le compte → survit à la reconnexion).
  const scope = `${endpointId}/${vmid}`;
  const stored = useUserConfig((s) => s.config?.pages.vmSummary?.[scope] ?? null);
  const updatePage = useUserConfig((s) => s.updatePage);
  const clearPage = useUserConfig((s) => s.clearPage);
  const [libraryOpen, setLibraryOpen] = useState(false);

  // Console web : lien profond vers la console HTML5 de la VM dans l'UI PVE
  // (nouvel onglet) — format `/?console=kvm|lxc&vmid=…&node=…` utilisé par l'UI
  // PVE elle-même (cf. packages/shared/src/pve-console.ts). L'ancien hash
  // `#next;` n'existe pas dans l'UI classique PVE 9 → ouvrait le dashboard.
  // Absent en mode démo (endpoint sans URL) → bouton désactivé.
  // 19.2 (V3) : valeurs dynamiques = résumé LIVE (snapshot WS) avec repli sur la
  // réponse serveur ; la configuration (data) ne sert plus qu'au statique
  // (OS famille, interfaces, snapshots, pool, stockage…).
  const vm = liveVm ?? data?.vm ?? null;
  const consoleUrl = vm ? pveConsoleUrl(endpointUrl, vm.type, vmid, vm.node) : null;

  // Changement de VM → reset complet (données, horodatage, références état/nœud).
  useEffect(() => {
    setData(null);
    setError(null);
    setConfigAt(null);
    statusRef.current = liveVm?.status ?? null;
    nodeRef.current = liveVm?.node ?? null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [endpointId, vmid]);

  // Fetch initial + rechargements déclenchés par le nonce (bouton « Actualiser »,
  // 5 min, changement d'état). Un échec de rechargement en arrière-plan GARDE les
  // données précédentes — la bannière d'erreur n'apparaît que si rien n'a jamais
  // été chargé (le résumé live, lui, reste affiché).
  useEffect(() => {
    let alive = true;
    fetchVmDetail(endpointId, vmid)
      .then((d) => {
        if (alive) {
          setData(d);
          setConfigAt(Date.now());
          setError(null);
        }
      })
      .catch((e) => {
        if (alive) setError((e as Error).message);
      });
    return () => {
      alive = false;
    };
  }, [endpointId, vmid, refreshNonce]);

  // (a) Rechargement périodique de la configuration — 5 min (VMS-B B5 : gated
  // par la visibilité de l'onglet — la v4 rechargait même onglet caché).
  useVisibilityInterval(() => setRefreshNonce((n) => n + 1), 5 * 60 * 1000);

  // (c) Changement d'état (stopped → running…) ou de nœud (migration) → la
  // configuration lue peut avoir changé → rechargement.
  useEffect(() => {
    const st = liveVm?.status ?? null;
    const nd = liveVm?.node ?? null;
    if (statusRef.current != null && (st !== statusRef.current || nd !== nodeRef.current)) {
      setRefreshNonce((n) => n + 1);
    }
    statusRef.current = st;
    nodeRef.current = nd;
  }, [liveVm?.status, liveVm?.node]);

  const tabs: { id: Tab; label: string }[] = [
    { id: 'summary', label: t('vm.tab.summary') },
    { id: 'monitor', label: t('vm.tab.monitor') },
    { id: 'config', label: t('vm.tab.config') },
    { id: 'network', label: t('vm.tab.network') },
    { id: 'snapshots', label: t('vm.tab.snapshots') },
    { id: 'disks', label: t('vm.tab.disks') },
    { id: 'history', label: t('vm.tab.history') },
  ];

  const config = data?.config ?? null;
  const isLxc = vm?.type === 'lxc';
  const VmIcon = isLxc ? Container : MonitorSmartphone;
  const cores = vm?.cpuAllocCores || config?.cpuAlloc || 0;
  // Interfaces guest agent (QEMU) jointes à la config PVE par MAC — iface → IPs.
  const agentIps = matchAgentNetsByMac(config?.nets ?? [], data?.agentNets ?? []);
  // IP : par interface (guest agent + config LXC) si connue, sinon IPs live détectées par PVE.
  const perIfaceIps = [...agentIps.values()].flat();
  const cfgIps = (config?.nets ?? []).filter((n) => n.ip).map((n) => n.ip!);
  const ips =
    perIfaceIps.length > 0 || cfgIps.length > 0
      ? [...new Set([...perIfaceIps, ...cfgIps])]
      : (vm?.ipAddresses ?? []);
  const bridges = (config?.nets ?? []).map((n) => n.bridge);
  // VMS-C2 (plan 51) — dérivées pour les widgets Résumé (tags/disques/identité) :
  // tags = snapshot live avec repli config ; disques = tous les volumes non-ISO ;
  // stockages = union des datastores des disques (+ disque principal en repli).
  const tags = vm?.tags ?? config?.tags ?? [];
  const disks = config?.disks ?? [];
  const diskStorages = [...new Set([...disks.map((d) => d.storage), ...(config?.diskStorage ? [config.diskStorage] : [])])];
  const description = config?.description ?? '';

  // Catalogue des widgets du Résumé — 7 panneaux vSphere + 3 graphiques capacité
  // (par élément). Les corps capturent les valeurs dérivées (vm, config, …) — le
  // catalogue est reconstruit quand elles changent (data chargée). Les ids sont
  // STATIQUES (pas de widgets dynamiques) → la clé du catalogue est stable.
  const catalog = useMemo<CoreWidgetDef[]>(() => {
    const defs: CoreWidgetDef[] = [];
    defs.push(
      {
        id: 'vm-os',
        title: t('vm.sum.guestOs'),
        default: { w: 4, h: 3 },
        minW: 3,
        minH: 2,
        render: () => (
          <PanelBody>
            <Row label={t('vm.sum.os')}>{vm?.os ?? config?.os ?? '—'}</Row>
            <Row label={t('vm.sum.type')}>{isLxc ? t('vm.type.lxc') : t('vm.type.qemu')}</Row>
          </PanelBody>
        ),
      },
      {
        id: 'vm-details',
        title: t('vm.sum.vmDetails'),
        default: { w: 4, h: 3 },
        minW: 3,
        minH: 2,
        render: () => (
          <PanelBody>
            <Row label={t('vm.sum.powerStatus')}>
              <span className="inline-flex items-center gap-1.5">
                <StatusDot status={vm?.status ?? 'unknown'} />
                {vm ? t(`vm.status.${vm.status}`) : '—'}
              </span>
            </Row>
            <Row label={t('vm.sum.managedBy')}>{endpointName}</Row>
            <Row label={t('vm.sum.dnsName')}>{vm?.name ?? '—'}</Row>
            <Row label={t('vm.sum.ipAddresses')}>{ips.length > 0 ? ips.join(', ') : '—'}</Row>
            <Row label={t('vm.sum.encryption')}>{t('vm.sum.notEncrypted')}</Row>
          </PanelBody>
        ),
      },
      {
        id: 'vm-hardware',
        title: t('vm.sum.hardware'),
        default: { w: 4, h: 3 },
        minW: 3,
        minH: 2,
        render: () => (
          <PanelBody>
            <Row label={t('vm.sum.cpu')}>{t('vm.cfg.cores', { n: cores })}</Row>
            <Row label={t('vm.sum.memory')}>{vm ? formatBytes(vm.maxmemBytes ?? vm.memBytes) : '—'}</Row>
            <Row label={t('vm.sum.hardDisk')}>
              {/* VMS-C2 (plan 51) — « N disques » (+ taille totale) au lieu du seul
                  premier stockage ; repli diskStorage si aucun disque parsé. */}
              {disks.length > 0
                ? t('vm.sum.diskCount', { n: disks.length, size: formatBytes(disks.reduce((s, d) => s + d.sizeBytes, 0)) })
                : config?.diskStorage
                  ? `${config.diskStorage}${vm?.maxdiskBytes != null ? ` · ${formatBytes(vm.maxdiskBytes)}` : ''}`
                  : '—'}
            </Row>
            <Row label={t('vm.sum.netAdapter')}>
              {bridges.length > 0 ? (
                <>
                  {bridges[0]}{' '}
                  <span className="text-muted-foreground">
                    {vm?.status === 'running' ? t('vm.sum.connected') : t('vm.sum.disconnected')}
                  </span>
                </>
              ) : (
                '—'
              )}
            </Row>
            <Row label={t('vm.sum.compatibility')}>{isLxc ? 'LXC' : 'QEMU'}</Row>
          </PanelBody>
        ),
      },
      {
        id: 'vm-interfaces',
        title: t('vm.sum.interfaces'),
        default: { w: 4, h: 3 },
        minW: 3,
        minH: 2,
        render: () => (
          <PanelBody>
            {(config?.nets.length ?? 0) === 0 ? (
              <Row label="—">{t('vm.net.none')}</Row>
            ) : (
              config!.nets.map((n) => {
                const aips = agentIps.get(n.iface);
                const ip =
                  n.ip ?? (aips && aips.length > 0 ? aips.join(', ') : n.ipMode ? t(`common.ip.${n.ipMode}`) : null);
                return (
                  <Row key={n.iface} label={n.iface}>
                    {n.bridge}
                    {n.tag != null ? ` (VLAN ${n.tag})` : ''}
                    {n.mac ? ` · ${n.mac}` : ''}
                    {ip ? ` · ${ip}` : ''}
                  </Row>
                );
              })
            )}
          </PanelBody>
        ),
      },
      {
        id: 'vm-usage',
        title: t('vm.sum.usage'),
        default: { w: 4, h: 3 },
        minW: 3,
        minH: 2,
        render: () => (
          <PanelBody>
            <div className="text-[11px] text-muted-foreground">
              {t('vm.sum.lastUpdated')} : {lastUpdated ? new Date(lastUpdated).toLocaleTimeString() : '—'}
            </div>
            <div className="space-y-1 pt-1">
              <div className="flex items-baseline justify-between text-xs">
                <span className="text-muted-foreground">{t('vm.sum.cpu')}</span>
                <span className="font-medium tabular-nums">{vm ? `${vm.cpuPct.toFixed(1)} %` : '—'}</span>
              </div>
              <UsageBar used={vm?.cpuPct ?? 0} max={100} />
            </div>
            <div className="space-y-1">
              <div className="flex items-baseline justify-between text-xs">
                <span className="text-muted-foreground">{t('vm.sum.memory')}</span>
                <span className="font-medium tabular-nums">
                  {vm ? formatBytes(vm.memBytes) : '—'} / {vm?.maxmemBytes != null ? formatBytes(vm.maxmemBytes) : '—'}
                </span>
              </div>
              <UsageBar used={vm?.memBytes ?? 0} max={vm?.maxmemBytes ?? null} />
            </div>
            <div className="space-y-1">
              <div className="flex items-baseline justify-between text-xs">
                <span className="text-muted-foreground">{t('vm.sum.storage')}</span>
                <span
                  // V6 : dénominateur = total vu par l'agent (fsTotalBytes) quand présent,
                  // sinon l'alloué PVE ; info-bulle sur la source de l'occupation.
                  className="font-medium tabular-nums"
                  title={
                    vm?.diskSource === 'agent'
                      ? t('vm.disk.tooltipAgent', { alloc: vm?.maxdiskBytes != null ? formatBytes(vm.maxdiskBytes) : '—' })
                      : vm?.diskSource === 'none'
                        ? t('vm.disk.tooltipNone')
                        : vm?.diskSource === 'pve' && vm?.status !== 'running'
                          ? t('vm.disk.tooltipStoppedLxc')
                          : undefined
                  }
                >
                  {vm?.diskBytes != null ? formatBytes(vm.diskBytes) : '—'} /{' '}
                  {vm?.fsTotalBytes != null
                    ? formatBytes(vm.fsTotalBytes)
                    : vm?.maxdiskBytes != null
                      ? formatBytes(vm.maxdiskBytes)
                      : '—'}
                </span>
              </div>
              <UsageBar used={vm?.diskBytes ?? 0} max={vm?.fsTotalBytes ?? vm?.maxdiskBytes ?? null} />
            </div>
          </PanelBody>
        ),
      },
      {
        // PSI par VM (piste E6) — pressions CPU / mémoire / I/O (champs `pressure*`
        // du status PVE, collectés par le poller TTL 60 s). Ajouté EN BAS du
        // catalogue → les users existants le récupèrent par le merge.
        id: 'vm-pressure',
        title: t('vm.sum.pressure'),
        default: { w: 4, h: 3 },
        minW: 3,
        minH: 2,
        render: () => {
          const p = vm?.pressure ?? null;
          return (
            <PanelBody>
              <div className="flex items-baseline justify-between text-[11px] text-muted-foreground">
                <span>{t('vm.psi.some')}</span>
                <span>{t('vm.psi.full')}</span>
              </div>
              {vm?.status !== 'running' || !p ? (
                <div className="text-xs text-muted-foreground">
                  {vm?.status !== 'running' ? t('vm.psi.stopped') : t('vm.psi.unavailable')}
                </div>
              ) : (
                <>
                  <PsiRow label={t('vm.psi.cpu')} some={p.cpuSome} full={p.cpuFull} />
                  <PsiRow label={t('vm.psi.memory')} some={p.memSome} full={p.memFull} />
                  <PsiRow label={t('vm.psi.io')} some={p.ioSome} full={p.ioFull} />
                </>
              )}
              <div className="pt-1 text-[11px] text-muted-foreground">{t('vm.psi.hint')}</div>
            </PanelBody>
          );
        },
      },
      {
        id: 'vm-related',
        title: t('vm.sum.related'),
        default: { w: 4, h: 3 },
        minW: 3,
        minH: 2,
        render: () => (
          <PanelBody>
            <Row label={t('vm.sum.cluster')}>
              <Link to={`/e/${endpointId}`} className="text-primary hover:underline">
                {endpointName}
              </Link>
            </Row>
            <Row label={t('vm.sum.host')}>
              <Link to={`/e/${endpointId}/n/${encodeURIComponent(vm?.node ?? '')}`} className="text-primary hover:underline">
                {vm?.node ?? '—'}
              </Link>
            </Row>
            <Row label={t('vm.sum.networks')}>{bridges.length > 0 ? bridges.join(', ') : '—'}</Row>
            {/* VMS-C2 (plan 51) — TOUS les stockages des disques (et non le seul
                premier) ; repli diskStorage si aucun disque parsé. */}
            <Row label={t('vm.sum.storage')}>{diskStorages.length > 0 ? diskStorages.join(', ') : '—'}</Row>
          </PanelBody>
        ),
      },
      {
        id: 'vm-tags-notes',
        title: t('vm.sum.tagsNotes'),
        default: { w: 4, h: 3 },
        minW: 3,
        minH: 2,
        // VMS-C2 (plan 51, D2) — bibliothèque par défaut (add-only strict : le
        // layout Résumé existant des utilisateurs n'est pas modifié).
        defaultInLibrary: true,
        render: () => (
          <PanelBody>
            <Row label={t('vm.sum.tags')}>
              {tags.length > 0 ? (
                <span className="flex flex-wrap gap-1">
                  {tags.map((tag) => (
                    <Badge key={tag} tone="primary">
                      {tag}
                    </Badge>
                  ))}
                </span>
              ) : (
                <span className="text-muted-foreground">{t('vm.sum.noTags')}</span>
              )}
            </Row>
            <div className="pt-1.5">
              <div className="text-[11px] text-muted-foreground">{t('vm.sum.description')}</div>
              {description ? (
                // Markdown utilisateur → marked (GFM) puis DOMPurify — JAMAIS de
                // HTML brut (description = champ libre PVE).
                <div
                  className="mt-0.5 space-y-1 text-xs [&_a]:text-primary [&_a]:underline [&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_li]:ml-4 [&_li]:list-disc [&_pre]:overflow-x-auto [&_pre]:rounded [&_pre]:bg-muted [&_pre]:p-2"
                  dangerouslySetInnerHTML={{ __html: renderMarkdown(description) }}
                />
              ) : (
                <div className="mt-0.5 text-xs text-muted-foreground">—</div>
              )}
            </div>
          </PanelBody>
        ),
      },
      {
        id: 'vm-disks',
        title: t('vm.sum.disks'),
        default: { w: 4, h: 3 },
        minW: 3,
        minH: 2,
        defaultInLibrary: true, // VMS-C2 (plan 51, D2)
        render: () => (
          <PanelBody>
            {disks.length === 0 ? (
              <Row label="—">{t('vm.sum.noDisks')}</Row>
            ) : (
              disks.map((d, i) => (
                <Row key={`${d.storage}:${d.volume ?? i}`} label={d.volume ?? `#${i + 1}`}>
                  <Link
                    to={storageDeepLink(endpointId, d.storage)}
                    className="text-primary hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  >
                    {d.storage}
                  </Link>
                  {' · '}
                  {formatBytes(d.sizeBytes)}
                  {d.options && d.options.length > 0 ? (
                    <span className="text-muted-foreground"> · {d.options.join(', ')}</span>
                  ) : null}
                </Row>
              ))
            )}
          </PanelBody>
        ),
      },
      {
        id: 'vm-identity',
        title: t('vm.sum.identity'),
        default: { w: 4, h: 3 },
        minW: 3,
        minH: 2,
        defaultInLibrary: true, // VMS-C2 (plan 51, D2)
        render: () => (
          <PanelBody>
            <Row label={t('vm.sum.hostname')}>{config?.hostname ?? '—'}</Row>
            <Row label={t('vm.sum.arch')}>{config?.arch ?? '—'}</Row>
            <Row label={t('vm.sum.ostype')}>{config?.ostype ?? '—'}</Row>
            <Row label={t('vm.sum.autostart')}>{config?.autostart === true ? t('vm.sum.yes') : t('vm.sum.no')}</Row>
            {isLxc ? (
              <Row label={t('vm.sum.privileged')}>{config?.unprivileged === false ? t('vm.sum.yes') : t('vm.sum.no')}</Row>
            ) : (
              <Row label={t('vm.sum.cpuHost')}>{config?.cpuHost === true ? t('vm.sum.yes') : t('vm.sum.no')}</Row>
            )}
          </PanelBody>
        ),
      },
      {
        id: 'vm-info',
        title: t('vm.sum.vmInfo'),
        default: { w: 4, h: 3 },
        minW: 3,
        minH: 2,
        render: () => (
          <PanelBody>
            <Row label={t('vm.sum.pool')}>{config?.pool ?? '—'}</Row>
            <Row label={t('vm.sum.vmClass')}>{isLxc ? t('vm.type.lxc') : t('vm.type.qemu')}</Row>
            <Row label={t('vm.sum.vmId')}>#{vmid}</Row>
            <Row label={t('vm.sum.uptime')}>{vm ? formatUptime(vm.uptimeSec) : '—'}</Row>
          </PanelBody>
        ),
      },
      {
        // 58a VMS-E E1 (plan 58) — état de protection (backup/réplication/HA).
        id: 'vm-protection',
        title: t('vm.sum.protection'),
        default: { w: 4, h: 3 },
        minW: 3,
        minH: 2,
        render: () => {
          const prot = data?.protection;
          const s = prot ? vmProtectionSummary(prot, Date.now()) : null;
          return (
            <PanelBody>
              <Row label={t('vm.protection.backup')}>
                {!prot || prot.lastBackupAtSec == null
                  ? t('vm.protection.never')
                  : `${t('vm.protection.age', { h: Math.round(s?.backupAgeHours ?? 0) })}${s?.backupFailed ? ` · ${t('vm.protection.failed')}` : ''}`}
              </Row>
              <Row label={t('vm.protection.replication')}>
                {prot?.replicationAgeHours != null
                  ? t('vm.protection.replicated', { h: Math.round(prot.replicationAgeHours) })
                  : t('vm.protection.notReplicated')}
              </Row>
              <Row label={t('vm.protection.ha')}>
                {prot == null || prot.haState == null
                  ? t('vm.protection.haUnknown')
                  : s?.haActive
                    ? t('vm.protection.haActive') + (prot.haGroup ? ` (${prot.haGroup})` : '')
                    : t('vm.protection.haDisabled')}
              </Row>
              {/* 63 lot 1e — pare-feu VM (collecte config 63) — jamais supposé. */}
              <Row label={t('vm.protection.firewall')}>
                {config == null || config.firewall == null
                  ? '—'
                  : config.firewall
                    ? t('vm.protection.fwOn', { n: config.fwIfaces ?? 0 })
                    : (config.fwIfaces ?? 0) > 0
                      ? t('vm.protection.fwIfaceOnly', { n: config.fwIfaces ?? 0 })
                      : t('vm.protection.fwOff')}
              </Row>
              <Row label={t('vm.protection.links')}>
                <span className="flex flex-wrap gap-2">
                  <Link to={`/backups?ep=${encodeURIComponent(endpointId)}`} className="text-primary hover:underline">
                    {t('vm.protection.linkBackups')}
                  </Link>
                  <Link to={`/drift?ep=${encodeURIComponent(endpointId)}&q=${encodeURIComponent(`vm.${vmid}`)}`} className="text-primary hover:underline">
                    {t('vm.protection.linkDrift')}
                  </Link>
                  <Link to="/audit" className="text-primary hover:underline">
                    {t('vm.protection.linkAudit')}
                  </Link>
                </span>
              </Row>
            </PanelBody>
          );
        },
      },
      {
        // 58e VMS-F F1 (plan 58) — dimensionnement (p95 30 j vs allocation).
        id: 'vm-rightsizing',
        title: t('vm.rs.title'),
        default: { w: 4, h: 3 },
        minW: 3,
        minH: 2,
        render: () => (
          <RightsizingBody
            endpointId={endpointId}
            vmid={vmid}
            cores={cores}
            memBytes={vm?.maxmemBytes ?? vm?.memBytes ?? 0}
          />
        ),
      },
      {
        id: 'capacity-cpu',
        title: t('capacity.titleCpu'),
        default: { w: 4, h: 4 },
        minW: 3,
        minH: 3,
        render: () => <CapacityChartBody capacity={capacity} metric="cpu" />,
      },
      {
        id: 'capacity-ram',
        title: t('capacity.titleRam'),
        default: { w: 4, h: 4 },
        minW: 3,
        minH: 3,
        render: () => <CapacityChartBody capacity={capacity} metric="ram" />,
      },
      {
        id: 'capacity-disk',
        title: t('capacity.titleDisk'),
        default: { w: 4, h: 4 },
        minW: 3,
        minH: 3,
        render: () => <CapacityChartBody capacity={capacity} metric="disk" />,
      },
    );
    return defs;
  }, [t, vm, config, isLxc, cores, agentIps, ips, bridges, tags, disks, diskStorages, description, lastUpdated, capacity, endpointId, endpointName, vmid]);

  // Clé du catalogue (ids) — stable (widgets statiques).
  const catalogKey = useMemo(() => catalog.map((c) => c.id).join(','), [catalog]);

  // Layout par défaut « design validé » : 3 colonnes de panneaux + rangée capacité.
  const defaultLayout = useMemo<WidgetItem[]>(
    () => [
      { widgetId: 'vm-os', x: 0, y: 0, w: 4, h: 3 },
      { widgetId: 'vm-details', x: 4, y: 0, w: 4, h: 3 },
      { widgetId: 'vm-hardware', x: 8, y: 0, w: 4, h: 3 },
      { widgetId: 'vm-interfaces', x: 0, y: 3, w: 4, h: 3 },
      { widgetId: 'vm-usage', x: 4, y: 3, w: 4, h: 3 },
      { widgetId: 'vm-related', x: 8, y: 3, w: 4, h: 3 },
      { widgetId: 'vm-info', x: 0, y: 6, w: 4, h: 3 },
      { widgetId: 'vm-pressure', x: 4, y: 6, w: 4, h: 3 },
      // 58a VMS-E E1 (plan 58) — état de protection (backup/réplication/HA).
      { widgetId: 'vm-protection', x: 8, y: 6, w: 4, h: 3 },
      // 58e VMS-F F1 (plan 58) — rightsizing.
      { widgetId: 'vm-rightsizing', x: 0, y: 13, w: 4, h: 3 },
      { widgetId: 'capacity-cpu', x: 0, y: 9, w: 4, h: 4 },
      { widgetId: 'capacity-ram', x: 4, y: 9, w: 4, h: 4 },
      { widgetId: 'capacity-disk', x: 8, y: 9, w: 4, h: 4 },
    ],
    [],
  );

  // FUSION « utilisateurs présents et futurs » : positions stockées priment ;
  // widget nouveau du code → ajouté en fin de grille ; disparu → bibliothèque.
  const merged = useMemo(
    () => mergePageConfig(stored, catalog, defaultLayout),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [stored, catalogKey, defaultLayout],
  );

  const onLayoutChange = (layout: WidgetItem[]) => {
    // Garde : RGL rappelle onLayoutChange sur les compactations parent-driven.
    if (layoutsEqual(layout, merged.layout)) return;
    updatePage('vmSummary', scope, { layout, library: merged.library });
  };
  const onRemove = (widgetId: string) => {
    updatePage('vmSummary', scope, removeWidget(merged, widgetId));
  };
  const onAdd = (widgetId: string) => {
    const def = catalog.find((c) => c.id === widgetId);
    if (def) updatePage('vmSummary', scope, addWidget(merged, def));
  };
  const onReset = () => clearPage('vmSummary', scope);

  return (
    <div className="flex min-h-0 flex-col rounded-xl border bg-card">
      {/* En-tête : retour, icône, nom, état, actions (console web). */}
      <div className="flex items-center gap-3 border-b px-4 py-3">
        <button
          onClick={onClose}
          title={t('vm.back')}
          aria-label={t('vm.back')}
          className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <ArrowLeft className="h-4 w-4" />
        </button>
        {(onNavPrev || onNavNext) && (
          <div className="flex items-center gap-0.5">
            <button
              onClick={onNavPrev}
              disabled={!onNavPrev}
              title={t('vm.nav.prev')}
              aria-label={t('vm.nav.prev')}
              className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-30"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <button
              onClick={onNavNext}
              disabled={!onNavNext}
              title={t('vm.nav.next')}
              aria-label={t('vm.nav.next')}
              className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-30"
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>
        )}
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-primary/15 text-primary">
          <VmIcon className="h-5 w-5" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-semibold">{vm?.name ?? `VM ${vmid}`}</div>
          <div className="text-[11px] tabular-nums text-muted-foreground">
            #{vmid} · {endpointName} / {vm?.node ?? '—'}
          </div>
        </div>
        {vm && (
          <Badge tone={STATUS_TONE[vm.status]}>
            <StatusDot status={vm.status} />
            {t(`vm.status.${vm.status}`)}
          </Badge>
        )}
        <button
          onClick={() => consoleUrl && window.open(consoleUrl, '_blank', 'noopener,noreferrer')}
          disabled={!consoleUrl}
          title={consoleUrl ? t('vm.console.tip') : t('vm.console.unavailable')}
          className="flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-[11px] font-medium transition-colors hover:bg-accent disabled:pointer-events-none disabled:opacity-40"
        >
          <MonitorSmartphone className="h-3.5 w-3.5" />
          {t('vm.console.web')}
        </button>
      </div>

      {/* Onglets (Résumé en premier, comme vSphere). */}
      <div className="flex gap-1 border-b px-3 pt-2">
        {tabs.map((tb) => (
          <button
            key={tb.id}
            onClick={() => onTabChange(tb.id)}
            className={cn(
              'rounded-t-md border-b-2 px-2.5 py-1.5 text-xs font-medium transition-colors',
              activeTab === tb.id
                ? 'border-primary text-foreground'
                : 'border-transparent text-muted-foreground hover:text-foreground',
            )}
          >
            {tb.label}
          </button>
        ))}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {error && !data ? (
          <div className="rounded-lg border border-crit/40 bg-crit/10 px-3 py-2 text-xs text-crit">{t('vm.detail.error', { error })}</div>
        ) : !vm ? (
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {Array.from({ length: 6 }).map((_, i) => (
              <Skeleton key={i} className="h-32 w-full rounded-lg" />
            ))}
          </div>
        ) : (
          <>
            {activeTab === 'summary' && (
              <div className="flex flex-col gap-3">
                {/* Barre d'outils : bibliothèque + réinitialiser + indicateur de sauvegarde. */}
                <div className="flex items-center justify-end">
                  <WidgetToolbar
                    libraryOpen={libraryOpen}
                    onToggleLibrary={() => setLibraryOpen((o) => !o)}
                    onReset={onReset}
                    libraryCount={merged.library.length}
                  />
                </div>
                <div className="flex items-start gap-4">
                  <div className="min-w-0 flex-1">
                    <WidgetGridLayout
                      catalog={catalog}
                      config={merged}
                      ctx={{ endpointId, vmName: vm.name }}
                      onLayoutChange={onLayoutChange}
                      onRemove={onRemove}
                    />
                  </div>
                  {libraryOpen && (
                    <WidgetLibraryPanel
                      catalog={catalog}
                      config={merged}
                      onAdd={onAdd}
                      onRemove={onRemove}
                      onClose={() => setLibraryOpen(false)}
                    />
                  )}
                </div>
              </div>
            )}

            {/* Monitor : lazy — le composant n'est monté que quand l'onglet est ouvert. */}
            {activeTab === 'monitor' && (
              <VmMonitor endpointId={endpointId} vmid={vmid} vmName={vm.name} maxmemBytes={vm.maxmemBytes} maxdiskBytes={vm.maxdiskBytes} />
            )}

            {activeTab === 'config' && (
              <div className="space-y-4">
                <dl className="grid grid-cols-2 gap-x-3 gap-y-2 text-xs">
                  <div>
                    <dt className="text-muted-foreground">{t('vm.cfg.node')}</dt>
                    <dd className="font-medium">{vm.node}</dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">{t('vm.cfg.os')}</dt>
                    <dd className="font-medium">{vm.os ?? config?.os ?? '—'}</dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">{t('vm.cfg.pool')}</dt>
                    <dd className="font-medium">{config?.pool ?? '—'}</dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">{t('vm.cfg.diskStorage')}</dt>
                    <dd className="font-medium">{config?.diskStorage ?? '—'}</dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">{t('vm.cfg.uptime')}</dt>
                    <dd className="font-medium tabular-nums">{formatUptime(vm.uptimeSec)}</dd>
                  </div>
                  {/* 63 lot 1d (C3) — HA cluster + réplication + formats disque (lot 0/1a). */}
                  <div>
                    <dt className="text-muted-foreground">{t('vm.cfg.ha')}</dt>
                    <dd className="font-medium">
                      {vm.haState == null ? '—' : vm.haState === 'started' ? t('vm.ha.on') : t('vm.ha.off')}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">{t('vm.cfg.replication')}</dt>
                    <dd className="font-medium">
                      {vm.replication == null
                        ? '—'
                        : `${vm.replication.jobId || '?'} · ${
                            vm.replication.lastSync != null
                              ? t('vm.cfg.lastSync', { d: Math.max(0, Math.round((Date.now() / 1000 - vm.replication.lastSync) / 86400)) })
                              : t('vm.backup.never')
                          } · ${vm.replication.lastResult ?? '—'}`}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">{t('vm.cfg.diskFormat')}</dt>
                    <dd className="font-medium">{(vm.diskFormats ?? []).join(', ') || '—'}</dd>
                  </div>
                </dl>

                <div className="space-y-1">
                  <div className="flex items-baseline justify-between text-xs">
                    <span className="text-muted-foreground">{t('vm.cfg.cpu')}</span>
                    <span className="font-medium tabular-nums">
                      {t('vm.cfg.cores', { n: cores })} · {vm.cpuPct.toFixed(1)} %
                    </span>
                  </div>
                  <UsageBar used={vm.cpuPct} max={100} />
                </div>

                <div className="space-y-1">
                  <div className="flex items-baseline justify-between text-xs">
                    <span className="text-muted-foreground">{t('vm.cfg.mem')}</span>
                    <span className="font-medium tabular-nums">
                      {formatBytes(vm.memBytes)} / {vm.maxmemBytes != null ? formatBytes(vm.maxmemBytes) : '—'}
                    </span>
                  </div>
                  <UsageBar used={vm.memBytes} max={vm.maxmemBytes} />
                </div>

                <div className="space-y-1">
                  <div className="flex items-baseline justify-between text-xs">
                    <span className="text-muted-foreground">{t('vm.cfg.disk')}</span>
                    <span className="font-medium tabular-nums">
                      {vm.diskBytes != null ? formatBytes(vm.diskBytes) : '—'} / {vm.maxdiskBytes != null ? formatBytes(vm.maxdiskBytes) : '—'}
                    </span>
                  </div>
                  <UsageBar used={vm.diskBytes ?? 0} max={vm.maxdiskBytes} />
                </div>
              </div>
            )}

            {activeTab === 'network' && (
              <div className="space-y-1.5">
                {/* IPs live détectées par PVE (/cluster/resources) — liste plate, en complément
                    des IPs par interface fournies par le guest agent (jointure par MAC). */}
                {vm.ipAddresses.length > 0 && (
                  <div className="rounded-lg border px-2.5 py-2 text-xs">
                    <span className="text-muted-foreground">{t('vm.net.liveIps')} : </span>
                    <span className="font-medium tabular-nums">{vm.ipAddresses.join(', ')}</span>
                  </div>
                )}
                {(config?.nets.length ?? 0) === 0 ? (
                  <div className="py-6 text-center text-xs text-muted-foreground">{t('vm.net.none')}</div>
                ) : (
                  config!.nets.map((n) => {
                    const aips = agentIps.get(n.iface);
                    // IP : config statique → guest agent → mode déclaré (LXC manual/dhcp) — PVE ne voit pas l'IP réelle.
                    const ip = n.ip ?? (aips && aips.length > 0 ? aips.join(', ') : n.ipMode ? t(`common.ip.${n.ipMode}`) : null);
                    return (
                      <div key={n.iface} className="rounded-lg border px-2.5 py-2 text-xs">
                        <div className="flex items-center justify-between font-medium">
                          {n.iface}
                          <span className="text-muted-foreground">{n.bridge}</span>
                        </div>
                        <div className="mt-1 flex flex-wrap gap-x-4 gap-y-0.5 tabular-nums text-muted-foreground">
                          <span>{t('vm.net.mac')} : {n.mac ?? '—'}</span>
                          <span>{t('vm.net.vlan')} : {n.tag ?? 0}</span>
                          <span>{t('vm.net.ip')} : {ip ?? '—'}</span>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            )}

            {activeTab === 'snapshots' && (
              <div className="space-y-1.5">
                {!data ? (
                  <div className="py-6 text-center text-xs text-muted-foreground">{t('vm.detail.configLoading')}</div>
                ) : data.snapshots.length === 0 ? (
                  <div className="py-6 text-center text-xs text-muted-foreground">{t('vm.snap.none')}</div>
                ) : (
                  data.snapshots.map((s) => (
                    <div key={s.name} className="rounded-lg border px-2.5 py-2 text-xs">
                      <div className="flex items-center justify-between font-medium">
                        {s.name}
                        <span className="tabular-nums text-muted-foreground">
                          {s.time != null
                            ? `${new Date(s.time * 1000).toLocaleDateString()} · ${t('vm.snap.age', { n: Math.max(0, Math.round((Date.now() / 1000 - s.time) / 86400)) })}`
                            : '—'}
                        </span>
                      </div>
                      <div className="mt-0.5 flex gap-4 text-muted-foreground">
                        <span>
                          {t('vm.snap.memory')} : {s.memory ? t('vm.snap.yes') : t('vm.snap.no')}
                        </span>
                        {s.note && <span>{s.note}</span>}
                      </div>
                    </div>
                  ))
                )}
              </div>
            )}
            {activeTab === 'disks' && <VmDisksTab endpointId={endpointId} vmid={vmid} config={config} />}
            {activeTab === 'history' && <VmHistoryTab endpointId={endpointId} vmid={vmid} />}
          </>
        )}
      </div>

      {/* Pied (19.2/V3) : DEUX horodatages distincts — flux live WS (push 5 s,
          « temps réel : HH:MM:SS ») ≠ dernière lecture de la configuration
          (« configuration lue à HH:MM ») + bouton « Actualiser ». */}
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t px-4 py-2 text-[11px] text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <span className={cn('h-1.5 w-1.5 rounded-full', lastUpdated ? 'bg-ok' : 'bg-muted-foreground/40')} />
          {t('vm.detail.liveAt', { time: lastUpdated ? new Date(lastUpdated).toLocaleTimeString() : '—' })}
        </span>
        <span className="inline-flex items-center gap-1">
          {configAt
            ? t('vm.detail.configAt', {
                time: new Date(configAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
              })
            : t('vm.detail.configLoading')}
          <button
            type="button"
            onClick={() => setRefreshNonce((n) => n + 1)}
            title={t('vm.detail.refresh')}
            aria-label={t('vm.detail.refresh')}
            className="rounded p-1 transition-colors hover:bg-accent hover:text-foreground"
          >
            <RefreshCw className="h-3 w-3" />
          </button>
        </span>
      </div>
    </div>
  );
}
