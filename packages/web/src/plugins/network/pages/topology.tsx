import { useCallback, useDeferredValue, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, ArrowLeftRight, Activity, Cable, ChevronRight, Download, ExternalLink, RefreshCw, RotateCcw, Shield, ShieldAlert, Zap } from 'lucide-react';
import type { ImpactResult, NetworkFailure, NetworkTopology, NodeBridge, SitePra, SpofEntry, TopologyVm } from '@prox4u/shared';
import { buildNetworkInventory, csvCell, decodeNetSel, decodeNetworkFilter, encodeNetworkFilter, filterNetworkRows, impactAnalysis, migrationNetworkGaps, networkFailureKey, networkRedundancyGaps, networkSpofRanking, parsePluginVersion, segmentKey, vmLink } from '@prox4u/shared';
import { fetchNetworkTopology } from '../../../core/api/apiClient';
import type { NetworkTopologyResponse } from '../../../core/api/types';
import { Badge } from '../../../components/ui/badge';
import { TopologyFlow, type TopologySelection } from '../components/topology-flow';
import { topologyFilterFromRows, type TopologyFilter } from '../lib/topology-filter';
// 61 TOP-F5 (plan 61) — panneau diff quotidien.
import { TopologyDiffPanel } from '../components/topology-diff-panel';
// 61 TOP-F6 (plan 61) — panneau chemin VM↔VM.
import { TopologyPathPanel } from '../components/topology-path-panel';
import { NetworkInventory } from '../components/network-inventory';
import { MultiSelect, type MultiGroup } from '../components/multi-select';
import { useMulti } from '../../../core/data/use-endpoint';
import { useAuth } from '../../../store/auth';
import { cn, formatBytes } from '../../../lib/utils';

export function TopologyPage() {
  const { t } = useTranslation();
  const multi = useMulti();
  const [data, setData] = useState<NetworkTopologyResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [sel, setSel] = useState<TopologySelection | null>(null);
  // clé de remontage du graphe → « Réinitialiser le layout » (positions de drag remises à zéro)
  const [layoutKey, setLayoutKey] = useState(0);

  // Vue d'inventaire + recherche + sélection réseau : synchronisées dans l'URL (deep-link partageable).
  // view : 'all' = vue agrégée multi-endpoints · sinon id d'endpoint. q : recherche libre.
  // net : réseau sélectionné dans le déroulé (encodé « vmbr0:10 », natif = « vmbr0:n »).
  const [searchParams, setSearchParams] = useSearchParams();
  const view = searchParams.get('view') ?? 'all';
  const query = searchParams.get('q') ?? '';
  const netParam = searchParams.get('net');
  const netSel = netParam ?? '';
  const setNetSel = (sel: string) =>
    setSearchParams((p) => {
      if (sel) p.set('net', sel);
      else p.delete('net');
      return p;
    }, { replace: true });
  // Deep-link (TOP-B) : incident, simulation PRA et filtre multi-sélection partageables
  // par URL — `?incident=<clé>` (sw:/vlan:/br:/nic:/nd:) · `?sim=<siteId>` ·
  // `?filter=<v:10,b:vmbr0,n:eth0>`. Clés inconnues / sites inexistants ignorés à la
  // lecture (lookup Map / find) — jamais de crash. La sélection du graphe (`sel`) reste
  // volontairement locale (éphémère, non partagée).
  const incidentKey = searchParams.get('incident');
  const simSite = searchParams.get('sim');
  const filterParam = searchParams.get('filter');
  const filterSel = useMemo<Set<string>>(() => decodeNetworkFilter(filterParam), [filterParam]);
  const setIncidentKey = (key: string | null) =>
    setSearchParams((p) => {
      if (key) p.set('incident', key);
      else p.delete('incident');
      return p;
    }, { replace: true });
  const setSimSite = (site: string | null) =>
    setSearchParams((p) => {
      if (site) p.set('sim', site);
      else p.delete('sim');
      return p;
    }, { replace: true });
  const setFilterSel = (next: Set<string>) =>
    setSearchParams((p) => {
      if (next.size === 0) p.delete('filter');
      else p.set('filter', encodeNetworkFilter(next));
      return p;
    }, { replace: true });
  const setView = (v: string) => {
    setSearchParams((p) => {
      if (v === 'all') p.delete('view');
      else p.set('view', v);
      p.delete('net'); // la sélection de réseau est propre à la vue
      // Le changement de vue purge aussi le scénario (incident/sim/filtre = params URL, TOP-B).
      p.delete('incident');
      p.delete('sim');
      p.delete('filter');
      return p;
    }, { replace: true });
    setSel(null);
  };
  const setQuery = (q: string) =>
    setSearchParams((p) => {
      if (q) p.set('q', q);
      else p.delete('q');
      return p;
    }, { replace: true });

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setData(await fetchNetworkTopology());
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const topologies = data?.topologies ?? [];
  const topo = view === 'all' ? null : topologies.find((x) => x.endpointId === view) ?? null;

  // Sites + PRA du snapshot courant (pour la simulation N-1).
  const epSnapshot = multi?.endpoints.find((e) => e.id === topo?.endpointId);
  const sites = useMemo(() => epSnapshot?.snapshot?.sites ?? [], [epSnapshot]);
  const failedNodes = useMemo(() => {
    if (!simSite || !topo) return undefined;
    const site = sites.find((s) => s.id === simSite);
    if (!site) return undefined;
    return new Set(site.nodes);
  }, [simSite, topo, sites]);

  const praSite: SitePra | null = useMemo(() => {
    if (!simSite) return null;
    return epSnapshot?.snapshot?.pra.sites.find((s) => s.siteId === simSite) ?? null;
  }, [simSite, epSnapshot]);

  const failoverVms = useMemo(
    () => (topo && failedNodes ? topo.vms.filter((v) => failedNodes.has(v.node)) : []),
    [topo, failedNodes],
  );

  // --- Filtre de vue (VLANs / ponts / NICs) ---------------------------------------
  const filter = useMemo<TopologyFilter | undefined>(() => {
    if (filterParam == null) return undefined;
    // Un paramètre présent mais vide/invalide est un filtre actif sans critère :
    // il doit produire « aucune correspondance », jamais réafficher toutes les VMs.
    if (filterSel.size === 0) return { vlans: new Set<number>(), bridges: new Set<string>(), nics: new Set<string>(), networks: new Set<string>() };
    const vlans = new Set<number>();
    const bridges = new Set<string>();
    const nics = new Set<string>();
    for (const v of filterSel) {
      const i = v.indexOf(':');
      const p = v.slice(0, i);
      const val = v.slice(i + 1);
      if (p === 'v') {
        const n = Number(val);
        if (Number.isInteger(n)) vlans.add(n);
      } else if (p === 'b') bridges.add(val);
      else if (p === 'n') nics.add(val);
    }
    return { vlans, bridges, nics, networks: new Set<string>() };
  }, [filterParam, filterSel]);

  // --- Recherche unifiée → filtre du graphe ---------------------------------------
  // La recherche libre (inventaire) restreint aussi le graphe : on en déduit les
  // ponts + VLANs des réseaux correspondants. Elle prime sur le filtre multi-sélection.
  // TOP-E (plan 09 §E.1) : l'inventaire de la vue est MÉMORISÉ par topologie —
  // `buildNetworkInventory` n'est plus reconstruit à chaque frappe dans la recherche ;
  // la requête est différée (`useDeferredValue`) pour garder la saisie fluide sur un
  // gros parc (~200 VLAN → inventaire complet recalculé par caractère auparavant).
  const viewInventory = useMemo(() => (topo ? buildNetworkInventory(topo) : null), [topo]);
  const deferredQuery = useDeferredValue(query);
  const searchGraphFilter = useMemo<TopologyFilter | undefined>(() => {
    if (view === 'all' || !deferredQuery.trim() || !viewInventory) return undefined;
    const rows = filterNetworkRows(viewInventory, deferredQuery);
    // Conserver les couples (pont, VLAN) exacts : deux lignes distinctes ne doivent
    // pas créer un filtre croisé qui afficherait des VM hors des résultats.
    // Une recherche sans ligne donne un ensemble `networks` vide = aucune correspondance.
    return topologyFilterFromRows(rows);
  }, [view, deferredQuery, viewInventory]);

  // --- Sélection de réseau (déroulé) → filtre du graphe ---------------------------
  // Le réseau sélectionné restreint le graphe à ce pont + VLAN. Il prime sur la
  // recherche et le multi-sélection (le plus spécifique gagne).
  const netGraphFilter = useMemo<TopologyFilter | undefined>(() => {
    if (view === 'all') return undefined;
    const net = decodeNetSel(netSel);
    // null = paramètre absent ; présent mais vide/invalide = filtre actif sans correspondance.
    if (!net) return netParam != null ? topologyFilterFromRows([]) : undefined;
    // Segments exacts : une VM est visible si elle a une interface sur (pont, VLAN) précis.
    return {
      bridges: new Set<string>(),
      vlans: new Set<number>(),
      nics: new Set<string>(),
      networks: new Set([segmentKey(net.bridge, net.vlan)]),
    };
  }, [view, netParam, netSel]);

  // Noms des endpoints (pour la colonne « Serveur » de la vue agrégée).
  const endpointNames = useMemo(() => {
    const m: Record<string, string> = {};
    for (const e of multi?.endpoints ?? []) m[e.id] = e.name;
    return m;
  }, [multi]);

  const filterGroups = useMemo<MultiGroup[]>(() => {
    if (!topo) return [];
    const groups: MultiGroup[] = [];
    if (topo.vlans.length > 0)
      groups.push({ title: t('topo.filter.vlans'), options: topo.vlans.map((v) => ({ value: `v:${v}`, label: `${t('topo.vlan.label')} ${v}` })) });
    const bridgeNames = [...new Set(topo.nodes.flatMap((n) => n.bridges.map((b) => b.name)))];
    if (bridgeNames.length > 0) groups.push({ title: t('topo.filter.bridges'), options: bridgeNames.map((b) => ({ value: `b:${b}`, label: b })) });
    const nicNames = [...new Set(topo.nodes.flatMap((n) => n.nics.map((x) => x.name)))];
    if (nicNames.length > 0) groups.push({ title: t('topo.filter.nics'), options: nicNames.map((x) => ({ value: `n:${x}`, label: x })) });
    return groups;
  }, [topo, t]);

  // --- Analyse d'impact incident (calculée côté client, instantanée) ---------------
  const incidentOptions = useMemo(() => {
    if (!topo) return [];
    const groups: MultiGroup[] = [];
    const add = (title: string, items: { key: string; label: string }[]) => {
      if (items.length > 0) groups.push({ title, options: items.map((i) => ({ value: i.key, label: i.label })) });
    };
    add(t('topo.incident.switch'), topo.switches.map((s) => ({ key: `sw:${s.id}`, label: s.name })));
    add(t('topo.incident.vlan'), topo.vlans.map((v) => ({ key: `vlan:${v}`, label: `${t('topo.vlan.label')} ${v}` })));
    // TOP-J/K — ponts internes (aucune NIC nulle part → aucun switch inféré) : groupe
    // propre « Switch interne Proxmox ». MÊME encodage de panne (`br:`) que le graphe et
    // les deep-links — seul le regroupement du sélecteur change (cohérence avec la boîte).
    const hasSwitch = (b: NodeBridge) => topo.switches.some((s) => s.bridgeName === b.name && s.subnet === b.subnet);
    add(
      t('topo.incident.bridge'),
      topo.nodes.flatMap((n) => n.bridges.filter(hasSwitch).map((b) => ({ key: `br:${n.node}:${b.name}`, label: `${n.node} · ${b.name}` }))),
    );
    add(
      t('topo.iswitch'),
      topo.nodes.flatMap((n) => n.bridges.filter((b) => !hasSwitch(b)).map((b) => ({ key: `br:${n.node}:${b.name}`, label: `${n.node} · ${b.name}` }))),
    );
    add(
      t('topo.incident.nic'),
      topo.nodes.flatMap((n) => n.nics.map((x) => ({ key: `nic:${n.node}:${x.name}`, label: `${n.node} · ${x.name}` }))),
    );
    // TOP-A : bonds — même encodage que le graphe / le panneau détail (`bond:nœud:bond`).
    add(
      t('topo.incident.bond'),
      topo.nodes.flatMap((n) =>
        (n.bonds ?? []).map((x) => ({ key: `bond:${n.node}:${x.name}`, label: `${n.node} · ${x.name}` })),
      ),
    );
    add(t('topo.incident.node'), topo.nodes.map((n) => ({ key: `nd:${n.node}`, label: n.node })));
    return groups;
  }, [topo, t]);

  const incidentMap = useMemo(() => {
    const m = new Map<string, NetworkFailure>();
    if (!topo) return m;
    for (const s of topo.switches) m.set(`sw:${s.id}`, { kind: 'switch', id: s.id });
    for (const v of topo.vlans) m.set(`vlan:${v}`, { kind: 'vlan', vlan: v });
    for (const n of topo.nodes) {
      for (const b of n.bridges) m.set(`br:${n.node}:${b.name}`, { kind: 'bridge', node: n.node, bridge: b.name });
      for (const x of n.nics) m.set(`nic:${n.node}:${x.name}`, { kind: 'nic', node: n.node, nic: x.name });
      for (const x of n.bonds ?? []) m.set(`bond:${n.node}:${x.name}`, { kind: 'bond', node: n.node, bond: x.name });
      m.set(`nd:${n.node}`, { kind: 'node', node: n.node });
    }
    return m;
  }, [topo]);

  const incident = incidentKey ? incidentMap.get(incidentKey) ?? null : null;
  const impact = useMemo(() => (topo && incident ? impactAnalysis(topo, incident) : null), [topo, incident]);

  // --- TOP-D : classement SPOF réseau (rayon de souffle, top N) ----------------------
  // Uniquement les éléments emportant des VMs EN MARCHE (un SPOF sans victime
  // démarrée n'est pas un risque à afficher) ; le classement complet vit dans
  // le module What-if / SPOF (cross-link en pied d'encart — éviter la redondance).
  const spof = useMemo<SpofEntry[]>(() => {
    if (!topo) return [];
    return networkSpofRanking(topo).filter((e) => e.runningImpacted > 0).slice(0, SPOF_TOP_N);
  }, [topo]);

  // Cross-link What-if : seulement si le module est visible pour l'utilisateur
  // (familles de versions = même source que la sidebar — visibleModuleIds).
  const visibleModuleIds = useAuth((s) => s.visibleModuleIds);
  const whatifVisible = useMemo(
    () => visibleModuleIds.some((id) => parsePluginVersion(id).family === 'whatif'),
    [visibleModuleIds],
  );

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-lg font-semibold tracking-tight">{t('topo.title')}</h1>
        <p className="mt-1 max-w-3xl text-xs leading-relaxed text-muted-foreground">{t('topo.hint')}</p>
      </div>

      {loading && !data ? (
        <div className="flex h-[560px] items-center justify-center rounded-xl border text-sm text-muted-foreground">
          {t('topo.loading')}
        </div>
      ) : error && !data ? (
        <div className="flex h-[560px] items-center justify-center rounded-xl border border-crit/40 bg-crit/10 px-4 text-sm text-crit">
          {t('topo.error', { error })}
        </div>
      ) : (
        <>
          {/* Inventaire réseaux → VMs (au-dessus du graphe) : vue · recherche · actualiser · export CSV */}
          <div className="flex items-stretch gap-2">
            <div className="min-w-0 flex-1">
              <NetworkInventory
                topologies={topologies}
                endpointNames={endpointNames}
                view={view}
                onViewChange={setView}
                query={query}
                onQueryChange={setQuery}
                netSel={netParam}
                onNetChange={setNetSel}
              />
            </div>
            <button
              onClick={() => void load()}
              className="flex shrink-0 items-center gap-1.5 self-start rounded-md border bg-card px-2.5 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
            >
              <RefreshCw className={cn('h-3 w-3', loading && 'animate-spin')} />
              {t('topo.refresh')}
            </button>
          </div>

          {data?.errors && data.errors.length > 0 && (
            <div className="rounded-lg border border-warn/40 bg-warn/5 px-3 py-2 text-xs text-warn">
              {t('topo.endpointError', {
                error: data.errors.map((e) => `${e.endpointId}${e.cached ? ` (${t('topo.cachedStale')})` : ''}: ${e.error}`).join(' · '),
              })}
            </div>
          )}

          {view !== 'all' && !topo && !loading && (
            <div className="rounded-xl border border-warn/40 bg-warn/5 px-4 py-6 text-center text-sm text-warn">
              {t('topo.endpointNotFound', { endpoint: view })}
            </div>
          )}

          {/* Vue par endpoint : contrôles + graphe (la vue agrégée « Tous » n'a pas de graphe) */}
          {view !== 'all' && topo && (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <MultiSelect groups={filterGroups} selected={filterSel} onChange={setFilterSel} placeholder={t('topo.filter.title')} />

                <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <Zap className="h-3.5 w-3.5" />
                  {t('topo.incident.title')}
                  <select
                    value={incidentKey ?? ''}
                    onChange={(e) => setIncidentKey(e.target.value || null)}
                    className="max-w-[220px] rounded-md border bg-card px-2 py-1.5 text-xs font-medium text-foreground"
                  >
                    <option value="">{t('topo.incident.none')}</option>
                    {incidentOptions.map((g) => (
                      <optgroup key={g.title} label={g.title}>
                        {g.options.map((o) => (
                          <option key={o.value} value={o.value}>
                            {o.label}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                </label>
                {/* WIF-E3 (plan 45) — cross-link whatif ↔ topologie (D3) :
                    l'incident sélectionné OUVERT dans le simulateur réseau
                    physique (même clé d'encodage des deux côtés). */}
                {incidentKey && whatifVisible && (
                  <Link
                    to={`/whatif?ep=${encodeURIComponent(topo.endpointId)}&scenario=physical_network&element=${encodeURIComponent(incidentKey)}`}
                    className="rounded-md border px-2 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  >
                    {t('topo.openInWhatif')}
                  </Link>
                )}

                <label className="flex items-center gap-2 text-xs text-muted-foreground">
                  {t('topo.sim.title')}
                  <select
                    value={simSite ?? ''}
                    onChange={(e) => {
                      setSimSite(e.target.value || null);
                      setSel(null);
                    }}
                    disabled={sites.length <= 1}
                    className="rounded-md border bg-card px-2 py-1.5 text-xs font-medium text-foreground disabled:opacity-50"
                  >
                    <option value="">{t('topo.sim.none')}</option>
                    {sites.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                </label>

                <button
                  onClick={() => setLayoutKey((k) => k + 1)}
                  className="ml-auto flex items-center gap-1.5 rounded-md border bg-card px-2.5 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
                >
                  <RotateCcw className="h-3 w-3" />
                  {t('topo.resetLayout')}
                </button>
              </div>

              {/* Bannière de simulation PRA */}
              {simSite && sites.length > 1 && (
                <div
                  className={cn(
                    'flex items-center gap-2 rounded-lg border px-3 py-2 text-xs font-medium',
                    praSite?.severity === 'crit' ? 'border-crit/40 bg-crit/10 text-crit' : 'border-warn/40 bg-warn/10 text-warn',
                  )}
                >
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                  {praSite?.severity === 'crit'
                    ? t('topo.sim.impossible', { site: sites.find((s) => s.id === simSite)?.name ?? simSite })
                    : praSite && praSite.absorptionPct !== null
                      ? t('topo.sim.banner', {
                          site: sites.find((s) => s.id === simSite)?.name ?? simSite,
                          vms: failoverVms.length,
                          pct: Math.round(praSite.absorptionPct),
                        })
                      : t('topo.sim.na')}
                </div>
              )}

              <TopologyFlow
                key={layoutKey}
                topology={topo}
                failedNodes={failedNodes}
                filter={netGraphFilter ?? searchGraphFilter ?? filter}
                impact={impact}
                selection={sel}
                onSelect={setSel}
              />

              {/* Analyse d'impact incident */}
              {impact && (impact.impactedVms.length > 0 || impact.degradedVms.length > 0) && (
                <ImpactPanel impact={impact} endpointId={topo.endpointId} />
              )}

              {/* 61 TOP-F5 (plan 61) — diff de topologie dans le temps
                  (dernier point quotidien vs veille — keep 30 j serveur). */}
              <TopologyDiffPanel endpointId={topo.endpointId} />

              {/* 61 TOP-F6 (plan 61) — chemin VM↔VM (verdict L2/L3 assumed). */}
              <TopologyPathPanel topology={topo} />

              {/* Légende */}
              <div className="flex flex-wrap items-center gap-4 text-[11px] text-muted-foreground">
                <span className="flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded border border-indigo-400/60 bg-card" /> {t('topo.switch.external')}
                </span>
                <span className="flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded border bg-card" /> {t('topo.legend.node')}
                </span>
                {topo.nodes.some((n) => (n.bonds ?? []).length > 0) && (
                  <span className="flex items-center gap-1.5">
                    <Cable className="h-3 w-3 text-primary" /> {t('topo.legend.bond')}
                  </span>
                )}
                {/* TOP-F D3 — état des NICs : vert UP / rouge DOWN / gris inconnu. */}
                <span className="flex items-center gap-1">
                  <span className="h-2 w-2 rounded-full bg-ok" />
                  <span className="h-2 w-2 rounded-full bg-crit" />
                  <span className="h-2 w-2 rounded-full bg-muted-foreground/50" />
                  <span className="ml-0.5">{t('topo.legend.nicState')}</span>
                </span>
                <span className="flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded border bg-secondary" /> {t('topo.legend.bridge')}
                </span>
                {topo.vlans.length > 0 && (
                  <span className="flex items-center gap-1.5">
                    <span className="h-2.5 w-2.5 rounded border border-dashed border-primary/50 bg-background" /> {t('topo.legend.segment')}
                  </span>
                )}
                <span className="flex items-center gap-1.5">
                  <Shield className="h-3 w-3 text-primary" /> {t('topo.iswitch')}
                </span>
                <span className="flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-full bg-ok" /> {t('topo.status.running')}
                </span>
                <span className="flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-full bg-muted-foreground/50" /> {t('topo.status.stopped')}
                </span>
              </div>

              {/* TOP-D — encart « Points de défaillance uniques » (top N par rayon
                  de souffle) : clic → simule l'incident dans la sélection ci-dessus. */}
              {spof.length > 0 && (
                <SpofPanel topo={topo} entries={spof} whatifVisible={whatifVisible} onSimulate={(key) => setIncidentKey(key)} />
              )}

              {/* TOP-F2 (plan 48) — encart « Symétrie migration » : ponts absents des
                  nœuds cibles d'une migration à chaud (informatif — D2, pas d'alarme). */}
              <MigrationPanel topo={topo} />

              {/* TOP-F3 (plan 48) — encart « Santé & redondance » : éléments DOWN,
                  bonds sans redondance, VMs mono-NIC (affichage seul — D3/D6). */}
              <HealthPanel topo={topo} />

              {sel && <DetailPanel topo={topo} sel={sel} onSelect={setSel} />}
            </>
          )}
        </>
      )}
    </div>
  );
}

// --- Panneau d'analyse d'impact incident -------------------------------------------

function ImpactPanel({ impact, endpointId }: { impact: ImpactResult; endpointId: string }) {
  const { t } = useTranslation();
  const tone = impact.severity === 'crit' ? 'crit' : 'warn';

  // TOP-D — export CSV de l'analyse d'impact (preuve « si X tombe → ces VMs ») :
  // mêmes utilitaires que l'export inventaire (`csvCell` shared + BOM UTF-8).
  const exportImpactCsv = () => {
    const header = ['effet', 'vmid', 'vm', 'noeud', 'etat', 'interfaces_perdues'];
    const lines: string[][] = [];
    for (const d of impact.impactedDetails) {
      lines.push(['impactee', String(d.vm.vmid), d.vm.name, d.vm.node, d.vm.status, d.lostIfaces.join(' ')]);
    }
    for (const d of impact.degradedDetails) {
      lines.push(['degradee', String(d.vm.vmid), d.vm.name, d.vm.node, d.vm.status, d.lostIfaces.join(' ')]);
    }
    const csv = [header, ...lines].map((l) => l.map(csvCell).join(',')).join('\n');
    const url = URL.createObjectURL(new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `impact-reseau-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className={cn('rounded-xl border p-3', tone === 'crit' ? 'border-crit/40 bg-crit/5' : 'border-warn/40 bg-warn/5')}>
      <div className="mb-2 flex items-center gap-2 text-xs font-semibold">
        <AlertTriangle className={cn('h-3.5 w-3.5 shrink-0', tone === 'crit' ? 'text-crit' : 'text-warn')} />
        <span className={tone === 'crit' ? 'text-crit' : 'text-warn'}>
          {t('topo.incident.summary', { impacted: impact.impactedVms.length, degraded: impact.degradedVms.length })}
        </span>
        <button
          onClick={exportImpactCsv}
          className="ml-auto flex items-center gap-1.5 rounded-md border bg-card px-2 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground"
        >
          <Download className="h-3 w-3" />
          {t('topo.export.impact')}
        </button>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        {impact.impactedVms.length > 0 && (
          <VmList title={t('topo.incident.impacted')} vms={impact.impactedVms} tone="crit" endpointId={endpointId} />
        )}
        {impact.degradedVms.length > 0 && (
          <VmList title={t('topo.incident.degraded')} vms={impact.degradedVms} tone="warn" endpointId={endpointId} />
        )}
      </div>
    </div>
  );
}

function VmList({ title, vms, tone, endpointId }: { title: string; vms: TopologyVm[]; tone: 'crit' | 'warn'; endpointId: string }) {
  const { t } = useTranslation();
  return (
    <div>
      <div className={cn('mb-1 text-[10px] font-semibold uppercase tracking-wider', tone === 'crit' ? 'text-crit' : 'text-warn')}>
        {title} ({vms.length})
      </div>
      <ul className="space-y-0.5">
        {vms.map((v) => (
          <li key={v.vmid} className="flex items-center gap-2 text-xs">
            <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', v.status === 'running' ? 'bg-ok' : 'bg-muted-foreground/50')} />
            {/* Lien direct vers la Vue VM — format canonique D5 (vmLink, socle S9). */}
            <Link
              to={vmLink({ endpointId, vmid: v.vmid })}
              title={t('topo.inv.vmLink')}
              className="flex min-w-0 items-center gap-1 font-medium hover:text-primary hover:underline"
            >
              <span className="truncate">{v.name}</span>
              <ExternalLink className="h-3 w-3 shrink-0 text-muted-foreground" />
            </Link>
            <span className="ml-auto shrink-0 text-[10px] text-muted-foreground">
              {v.vmid} · {v.node} · {t(`topo.status.${v.status}`)}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Lien « Ouvrir dans Vue VM » — format canonique D5 `/vms?vm=<endpoint>/<vmid>` (vmLink, socle S9). */
function VmLink({ endpointId, vmid }: { endpointId: string; vmid: number }) {
  const { t } = useTranslation();
  return (
    <Link
      to={vmLink({ endpointId, vmid })}
      className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
    >
      <ExternalLink className="h-3 w-3" />
      {t('topo.inv.vmLink')}
    </Link>
  );
}

// --- TOP-D : encart « Points de défaillance uniques » (SPOF) ---------------------------

/** Nombre d'entrées SPOF affichées (top N par rayon de souffle). */
const SPOF_TOP_N = 5;

/**
 * Encart SPOF (TOP-D) : top N des éléments emportant des VMs EN MARCHE, triés
 * par rayon de souffle décroissant (`networkSpofRanking`, filtré/amorcé par la
 * page). Clic → simule l'incident. Cross-link vers le module What-if / SPOF
 * (analyse complète + criticité par VM — éviter la redondance) uniquement si
 * le module est visible pour l'utilisateur ; un élément PONT y est pré-sélectionné.
 */
function SpofPanel({ topo, entries, whatifVisible, onSimulate }: { topo: NetworkTopology; entries: SpofEntry[]; whatifVisible: boolean; onSimulate: (key: string) => void }) {
  const { t } = useTranslation();
  const ep = encodeURIComponent(topo.endpointId);
  // WIF-E3 (plan 45) — le cross-link mène au scénario PHYSIQUE avec la clé
  // d'encodage partagée (même élément pré-sélectionné des deux côtés — D3).
  const first = entries[0];
  const whatifHref = first
    ? `/whatif?ep=${ep}&scenario=physical_network&element=${encodeURIComponent(networkFailureKey(first.failure))}`
    : `/whatif?ep=${ep}&scenario=physical_network`;
  return (
    <div className="rounded-xl border bg-card p-3">
      <div className="mb-1 flex items-center gap-2 text-xs font-semibold">
        <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-warn" />
        <span>{t('topo.spof.title')}</span>
      </div>
      <p className="mb-2 text-[11px] text-muted-foreground">{t('topo.spof.hint')}</p>
      <ul className="space-y-1">
        {entries.map((e) => (
          <li key={networkFailureKey(e.failure)}>
            <button
              type="button"
              onClick={() => onSimulate(networkFailureKey(e.failure))}
              title={t('topo.spof.simulate')}
              className="flex w-full items-center gap-2 rounded-md border px-2 py-1.5 text-left text-xs transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <Badge tone="default">{t(`topo.incident.${e.kind}`)}</Badge>
              <span className="min-w-0 flex-1 truncate font-medium">{e.label}</span>
              <span className="shrink-0 text-[11px] font-medium text-crit">
                {t('topo.spof.count', { running: e.runningImpacted, degraded: e.runningDegraded })}
              </span>
            </button>
          </li>
        ))}
      </ul>
      {whatifVisible && (
        <div className="mt-2">
          <Link to={whatifHref} className="inline-flex items-center gap-1 text-[11px] font-medium text-primary hover:underline">
            <ExternalLink className="h-3 w-3" />
            {t('topo.spof.whatif')}
          </Link>
        </div>
      )}
    </div>
  );
}

/**
 * Encart « Symétrie migration » (TOP-F2, plan 48 — spec 09 §F2) : ponts utilisés
 * par des VMs d'un nœud mais ABSENTS d'un autre nœud à VMs du même endpoint —
 * une migration à chaud de ces VMs vers le nœud manquant est risquée (le pont
 * doit exister côté cible). INFORMATIF (D2) : aucun score, aucune alarme NSCA.
 * Présence du pont seule (D1) — l'« autorisation VLAN » PVE n'est pas collectée.
 */
function MigrationPanel({ topo }: { topo: NetworkTopology }) {
  const { t } = useTranslation();
  const gaps = useMemo(() => migrationNetworkGaps(topo), [topo]);
  return (
    <div className="rounded-xl border bg-card p-3">
      <div className="mb-1 flex items-center gap-2 text-xs font-semibold">
        <ArrowLeftRight className="h-3.5 w-3.5 shrink-0 text-primary" />
        <span>{t('topo.migration.title')}</span>
        {gaps.length > 0 ? <Badge tone="warn">{gaps.length}</Badge> : <Badge tone="ok">✓</Badge>}
      </div>
      {gaps.length === 0 ? (
        <p className="text-[11px] text-muted-foreground">{t('topo.migration.ok')}</p>
      ) : (
        <ul className="space-y-1">
          {gaps.map((g) => (
            <li key={`${g.fromNode}\u0000${segmentKey(g.bridge, g.vlan)}`} className="rounded-md border px-2 py-1.5 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone={g.vlan === null ? 'default' : 'primary'}>
                  {g.bridge}
                  {g.vlan !== null ? `:${g.vlan}` : ''}
                </Badge>
                <span className="text-[11px] text-muted-foreground">{t('topo.migration.from', { node: g.fromNode })}</span>
                <span className="font-medium text-warn">{t('topo.migration.missing', { nodes: g.missingOnNodes.join(', ') })}</span>
              </div>
              <div className="mt-0.5 text-[11px] text-muted-foreground">
                {t('topo.migration.vms', { vms: g.vms.map((v) => v.name).join(', ') })}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * Encart « Santé & redondance » (TOP-F3, plan 48 — spec 09 §F3) : éléments
 * confirmés DOWN (NIC/pont/bond), bonds à moins de 2 esclaves ACTIFS, VMs
 * mono-NIC. AFFICHAGE SEUL (D3/D6 : aucune escalade de sévérité, aucune alarme
 * NSCA). « Inconnu ≠ DOWN » : le champ `active` PVE souvent absent n'est jamais
 * signalé comme DOWN (pastille grise / non listé).
 */
function HealthPanel({ topo }: { topo: NetworkTopology }) {
  const { t } = useTranslation();
  const gaps = useMemo(() => networkRedundancyGaps(topo), [topo]);
  const total = gaps.downElements.length + gaps.bondsWithoutRedundancy.length + gaps.singleNicVms.length;
  return (
    <div className="rounded-xl border bg-card p-3">
      <div className="mb-1 flex items-center gap-2 text-xs font-semibold">
        <Activity className="h-3.5 w-3.5 shrink-0 text-primary" />
        <span>{t('topo.health.title')}</span>
        {total > 0 ? <Badge tone="warn">{total}</Badge> : <Badge tone="ok">✓</Badge>}
      </div>
      {total === 0 ? (
        <p className="text-[11px] text-muted-foreground">{t('topo.health.ok')}</p>
      ) : (
        <ul className="space-y-1">
          {gaps.downElements.map((e) => (
            <li key={`d-${e.kind}-${e.node}-${e.name}`} className="flex items-center gap-2 rounded-md border px-2 py-1.5 text-xs">
              <Badge tone="crit">{t('topo.bond.down')}</Badge>
              <span className="text-muted-foreground">{t(`topo.health.kind.${e.kind}`)}</span>
              <span className="font-medium">
                {e.node} · {e.name}
              </span>
            </li>
          ))}
          {gaps.bondsWithoutRedundancy.map((b) => (
            <li
              key={`b-${b.node}-${b.bond}`}
              className="flex items-center gap-2 rounded-md border px-2 py-1.5 text-xs"
              title={t('topo.health.bondNoRedundancy.tip')}
            >
              <Badge tone="warn">{t('topo.health.bondNoRedundancy')}</Badge>
              <span className="font-medium">
                {b.node} · {b.bond}
              </span>
              <span className="text-[11px] text-muted-foreground">{t('topo.health.slavesCount', { n: b.activeSlaves })}</span>
            </li>
          ))}
          {gaps.singleNicVms.map((v) => (
            <li
              key={`v-${v.vmid}`}
              className="flex items-center gap-2 rounded-md border px-2 py-1.5 text-xs"
              title={t('topo.health.singleNic.tip')}
            >
              <Badge tone="warn">{t('topo.health.singleNic')}</Badge>
              <Link
                to={vmLink({ endpointId: topo.endpointId, vmid: v.vmid })}
                className="font-medium hover:text-primary hover:underline"
              >
                {v.name} (#<span className="font-mono">{v.vmid}</span>)
              </Link>
              <span className="text-[11px] text-muted-foreground">{v.node}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// --- Panneau de détails (clic sur un élément) --------------------------------------

function Row({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3 text-xs">
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <span className="truncate text-right font-medium">{value}</span>
    </div>
  );
}

/** Libellé des VMs impactées si l'élément donné tombe (réutilise impactAnalysis). */
function impactLabel(topo: NetworkTopology, failure: NetworkFailure): string {
  const r = impactAnalysis(topo, failure);
  const names = [...r.impactedVms, ...r.degradedVms].map((v) => v.name);
  return names.length > 0 ? names.join(', ') : '—';
}

function DetailPanel({ topo, sel, onSelect }: { topo: NetworkTopology; sel: TopologySelection; onSelect: (s: TopologySelection | null) => void }) {
  const { t } = useTranslation();

  let body: ReactNode = null;
  if (sel.kind === 'switch') {
    const s = topo.switches.find((x) => x.id === sel.id);
    if (!s) return null;
    const connected = topo.nodes.filter((n) => n.bridges.some((b) => b.name === s.bridgeName && b.subnet === s.subnet));
    body = (
      <>
        <Row label={t('topo.detail.subnet')} value={s.subnet ?? '—'} />
        <Row label={t('common.state')} value={s.inferred ? t('topo.inferred') : '—'} />
        <Row label={t('topo.legend.node')} value={connected.map((n) => n.node).join(', ') || '—'} />
        <Row label={t('topo.detail.impact')} value={impactLabel(topo, { kind: 'switch', id: s.id })} />
      </>
    );
  } else if (sel.kind === 'node') {
    const n = topo.nodes.find((x) => x.node === sel.id);
    if (!n) return null;
    body = (
      <>
        <Row label={t('common.state')} value={n.online ? t('nodes.online') : t('nodes.offline')} />
        <Row label={t('topo.detail.ip')} value={n.ip ?? '—'} />
        <Row
          label={t('topo.detail.nics')}
          value={
            n.nics.length > 0
              ? n.nics
                  .map(
                    (x) =>
                      `${x.name} (${x.active === true ? t('topo.bond.up') : x.active === false ? t('topo.bond.down') : t('topo.bond.unknown')})`,
                  )
                  .join(', ')
              : '—'
          }
        />
        <Row
          label={t('topo.detail.bonds')}
          value={(n.bonds ?? []).map((x) => x.name).join(', ') || '—'}
        />
        <Row
          label={t('topo.detail.bridges')}
          value={n.bridges.map((b) => `${b.name}${b.ip ? ` (${b.ip})` : ''}`).join(', ') || '—'}
        />
      </>
    );
  } else if (sel.kind === 'bond') {
    // TOP-A : panneau d'un bond (Linux/OVS) — esclaves, ponts utilisateurs, impact.
    const [nodeName, bondName] = sel.id.split(':');
    const n = topo.nodes.find((x) => x.node === nodeName);
    const bond = (n?.bonds ?? []).find((x) => x.name === bondName);
    if (!n || !bond) return null;
    const state = bond.active === true ? t('topo.bond.up') : bond.active === false ? t('topo.bond.down') : t('topo.bond.unknown');
    const users = n.bridges.filter((b) => b.ports.includes(bond.name));
    const vms = topo.vms.filter((v) => v.node === n.node && v.nets.some((x) => users.some((b) => b.name === x.bridge)));
    body = (
      <>
        <Row label={t('topo.detail.bond')} value={bond.name} />
        <Row label={t('common.node')} value={n.node} />
        <Row label={t('common.state')} value={state} />
        <Row
          label={t('topo.detail.bond.slaves')}
          value={
            bond.slaves.length > 0
              ? bond.slaves
                  .map((s) => {
                    const nic = n.nics.find((x) => x.name === s);
                    const st = nic?.active === true ? t('topo.bond.up') : nic?.active === false ? t('topo.bond.down') : t('topo.bond.unknown');
                    return `${s} (${st})`;
                  })
                  .join(', ')
              : '—'
          }
        />
        {/* TOP-F3 (plan 48, D3) — bond à moins de 2 esclaves ACTIFS (« inconnu ≠ DOWN ») :
            marqueur « sans redondance » + comptage (affichage seul, pas d'alarme). */}
        {bond.slaves.length > 0 &&
          bond.slaves.filter((s) => n.nics.find((x) => x.name === s)?.active !== false).length < 2 && (
            <Row
              label={t('topo.health.bondNoRedundancy')}
              value={
                <span className="text-warn">
                  {t('topo.health.slavesCount', {
                    n: bond.slaves.filter((s) => n.nics.find((x) => x.name === s)?.active !== false).length,
                  })}
                </span>
              }
            />
          )}
        <Row label={t('topo.detail.bond.bridges')} value={users.map((b) => b.name).join(', ') || '—'} />
        <Row label={t('topo.legend.vm')} value={vms.map((v) => v.name).join(', ') || '—'} />
        <Row label={t('topo.detail.impact')} value={impactLabel(topo, { kind: 'bond', node: n.node, bond: bond.name })} />
      </>
    );
  } else if (sel.kind === 'bridge') {
    const [nodeName, bridgeName] = sel.id.split(':');
    const n = topo.nodes.find((x) => x.node === nodeName);
    const b = n?.bridges.find((x) => x.name === bridgeName);
    if (!n || !b) return null;
    const vms = topo.vms.filter((v) => v.node === n.node && v.nets.some((x) => x.bridge === b.name));
    body = (
      <>
        <Row label={t('topo.detail.ip')} value={b.ip ?? '—'} />
        <Row label={t('topo.detail.subnet')} value={b.subnet ?? '—'} />
        <Row label={t('topo.detail.gateway')} value={b.gateway ?? '—'} />
        <Row label={t('topo.detail.ports')} value={b.ports.join(', ') || '—'} />
        <Row label={t('topo.legend.vm')} value={vms.map((v) => v.name).join(', ') || '—'} />
        <Row label={t('topo.detail.impact')} value={impactLabel(topo, { kind: 'bridge', node: n.node, bridge: b.name })} />
      </>
    );
  } else if (sel.kind === 'segment') {
    const [nodeName, bridgeName, vlanPart] = sel.id.split(':');
    const vlan = vlanPart === 'natif' ? null : Number(vlanPart);
    const vms = topo.vms.filter(
      (v) => v.node === nodeName && v.nets.some((x) => x.bridge === bridgeName && x.tag === vlan),
    );
    body = (
      <>
        <Row label={t('topo.detail.ports')} value={bridgeName} />
        <Row label={t('topo.vlan.label')} value={vlan === null ? t('topo.vlan.native') : vlan} />
        <Row label={t('topo.legend.vm')} value={vms.map((v) => v.name).join(', ') || '—'} />
      </>
    );
  } else if (sel.kind === 'vm') {
    const v = topo.vms.find((x) => String(x.vmid) === sel.id);
    if (!v) return null;
    body = (
      <>
        <Row label={t('common.state')} value={t(`topo.status.${v.status}`)} />
        <Row label={t('common.node')} value={v.node} />
        {v.configError && (
          <Row label={t('topo.detail.configError')} value={<span className="text-warn">{v.configError}</span>} />
        )}
        {v.nets.length > 0 ? (
          <IfaceTable key={v.vmid} v={v} onSelect={onSelect} />
        ) : (
          <Row label={t('topo.detail.ifaces')} value="—" />
        )}
        <Row
          label={t('topo.detail.traffic')}
          value={`${formatBytes(v.netInBps)}/s ↓ · ${formatBytes(v.netOutBps)}/s ↑`}
        />
        <div className="mt-2">
          <VmLink endpointId={topo.endpointId} vmid={v.vmid} />
        </div>
      </>
    );
  } else if (sel.kind === 'iface') {
    const [vmidPart, ifaceName] = sel.id.split(':');
    const v = topo.vms.find((x) => String(x.vmid) === vmidPart);
    const net = v?.nets.find((x) => x.iface === ifaceName);
    if (!v || !net) return null;
    const others = v.nets.length - 1;
    // IP : guest agent (liste complète v4+v6) → config → mode déclaré (LXC manual/dhcp).
    const live = v.agentIps?.[net.iface];
    body = (
      <>
        <Row label={t('topo.legend.vm')} value={`${v.name} (${v.vmid})`} />
        <Row label={t('topo.iface.col.iface')} value={net.iface} />
        <Row label={t('topo.iface.col.bridge')} value={net.bridge} />
        <Row label={t('topo.iface.col.vlan')} value={net.tag === null ? t('topo.vlan.native') : net.tag} />
        <Row label={t('topo.iface.col.mac')} value={net.mac ?? '—'} />
        <Row label={t('topo.iface.col.ip')} value={(live && live.length > 0 ? live.join(', ') : net.ip ?? (net.ipMode ? t(`common.ip.${net.ipMode}`) : null)) ?? '—'} />
        <Row
          label={t('topo.iface.impact')}
          value={others === 0 ? t('topo.iface.down') : t('topo.iface.degraded', { n: others })}
        />
        <div className="mt-2">
          <VmLink endpointId={topo.endpointId} vmid={v.vmid} />
        </div>
      </>
    );
  }

  return (
    <div className="rounded-xl border bg-card p-3">
      <div className="mb-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
        {sel.kind === 'iface' ? t('topo.iface.title') : t('topo.detail.title')}
      </div>
      <div className="space-y-1.5">{body}</div>
    </div>
  );
}

/** TOP-E : au-delà de ce nombre d'interfaces, la liste du DetailPanel démarre REPLIÉE. */
const IFACE_COLLAPSE_THRESHOLD = 10;

/**
 * Table des interfaces d'une VM (DetailPanel) — TOP-E (plan 09 §E.2) : les longues
 * listes (> IFACE_COLLAPSE_THRESHOLD) démarrent repliées derrière un bouton compteur
 * (aria-expanded) ; en dessous, la table est affichée directement (sans changement).
 * Le state est réinitialisé par VM (`key={vmid}` posé par l'appelant).
 */
function IfaceTable({ v, onSelect }: { v: TopologyVm; onSelect: (s: TopologySelection) => void }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(v.nets.length <= IFACE_COLLAPSE_THRESHOLD);
  return (
    <div className="mt-1 overflow-hidden rounded-md border">
      {v.nets.length > IFACE_COLLAPSE_THRESHOLD && (
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          className="flex w-full items-center gap-1.5 border-b bg-secondary/50 px-2 py-1 text-left text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground"
        >
          <ChevronRight className={cn('h-3 w-3 shrink-0 transition-transform', open && 'rotate-90')} aria-hidden />
          {t('topo.detail.ifaces')} ({v.nets.length})
        </button>
      )}
      {open && (
        <table className="w-full text-[11px]">
          <thead>
            <tr className="bg-secondary/50 text-left text-muted-foreground">
              <th className="px-2 py-1 font-medium">{t('topo.iface.col.iface')}</th>
              <th className="px-2 py-1 font-medium">{t('topo.iface.col.bridge')}</th>
              <th className="px-2 py-1 font-medium">{t('topo.iface.col.vlan')}</th>
              <th className="px-2 py-1 font-medium">{t('topo.iface.col.mac')}</th>
              <th className="px-2 py-1 font-medium">{t('topo.iface.col.ip')}</th>
            </tr>
          </thead>
          <tbody>
            {v.nets.map((x) => {
              // IP : guest agent (liste complète v4+v6) → config → mode déclaré (LXC manual/dhcp).
              const live = v.agentIps?.[x.iface];
              const ip = live && live.length > 0 ? live.join(', ') : x.ip ?? (x.ipMode ? t(`common.ip.${x.ipMode}`) : null);
              return (
                <tr
                  key={x.iface}
                  role="button"
                  tabIndex={0}
                  onClick={() => onSelect({ kind: 'iface', id: `${v.vmid}:${x.iface}` })}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onSelect({ kind: 'iface', id: `${v.vmid}:${x.iface}` });
                    }
                  }}
                  title={t('topo.iface.title')}
                  className="cursor-pointer border-t hover:bg-primary/5 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  <td className="px-2 py-1 font-medium">{x.iface}</td>
                  <td className="px-2 py-1">{x.bridge}</td>
                  <td className="px-2 py-1">{x.tag === null ? t('topo.vlan.native') : x.tag}</td>
                  <td className="px-2 py-1 font-mono text-[10px]">{x.mac ?? '—'}</td>
                  <td className="px-2 py-1">{ip ?? '—'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}
