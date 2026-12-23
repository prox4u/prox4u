import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { VmSortDir, VmSortKey, VmSummary } from '@prox4u/shared';
import {
  buildVmTree,
  buildVmTreeByPool,
  buildVmTreeByTag,
  findVmMatches,
  isNodeInMaintenance,
  parseVmRef,
  poolTagBranchVms,
  vmTreeFingerprint,
} from '@prox4u/shared';
import { Button } from '../../../components/ui/button';
import { useMulti } from '../../../core/data/use-endpoint';
import { useUserConfig } from '../../../store/user-config';
import { VmTree, type TreeNodeInfo } from '../components/vm-tree';
import { VmTable, type VmRow } from '../components/vm-table';
import { VmDetail } from '../components/vm-detail';
import { NodeDetail } from '../components/node-detail';
import { VersionBadge } from '../../../components/ui/version-badge';

/** Id d'une feuille VM dans l'arborescence : `<endpointId>/<node>/<vmid>`. */
const VM_LEAF_RE = /^([^/]+)\/([^/]+)\/(\d+)$/;

/** Valeurs valides du paramètre d'URL `sort` (19.3/V5) — invalide → name/asc. */
const VM_SORT_KEYS: readonly VmSortKey[] = ['name', 'vmid', 'node', 'type', 'status', 'cpuPct', 'memBytes', 'diskBytes', 'agentActive'];

/**
 * Inventaire des VMs — approche vCenter (v2) : arborescence Datacenter → cluster → nœud → VM
 * à gauche ; au clic sur un nœud, sa page détail plein écran (onglets Résumé / Monitor / VMs)
 * remplace le tableau ; au clic sur une VM (feuille de l'arbre ou ligne du tableau), la page
 * détail plein écran (onglets Résumé / Configuration / Réseau / Snapshots) prend la place du
 * tableau. Les données sont live (snapshot WS 5 s) ; seul le détail d'une VM passe par le REST.
 *
 * VMS-B (plan 32, vague 2 — spé plan 06 B1–B4) :
 *  - B1 : colonne Cluster + filtres cluster / nœud (`?cluster=`, `?nodef=`) + regroupement
 *    optionnel du tableau (`?group=cluster|node`, sous-totaux) ;
 *  - B2 : pagination du tableau (dans VmTable), feuilles VM limitées par nœud dans l'arbre,
 *    arbre reconstruit uniquement si la STRUCTURE change (vmTreeFingerprint), index Map
 *    `endpoint/vmid` pour la résolution de la VM détaillée ;
 *  - B3 : recherche étendue partagée (nom, vmid, nœud, IP, tags, hostname, pool, statut +
 *    syntaxe tag:/node:/ip:/status:) ; champ de recherche propre à l'arbre (dans VmTree) ;
 *  - B4 : branches ouvertes mémorisées (user-config `vmTree`), regroupement d'arbre
 *    `?tgroup=cluster|pool|tag`, accessibilité complète + indicateurs nœuds (dans VmTree).
 * `?nodef=` (filtre nœud du tableau) et NON `?node=` : ce dernier est la sélection du détail
 * nœud plein écran (deep-link existant — un même paramètre à deux sens casserait les bookmarks).
 */
export function VmViewPage() {
  const { t } = useTranslation();
  const multi = useMulti();
  const endpoints = useMemo(() => multi?.endpoints ?? [], [multi]);
  // #61 (G9) — favoris par user (étoile des lignes VM/nœud + section « Favoris »).
  const favorites = useUserConfig((s) => s.config?.favorites);
  const toggleFavorite = useUserConfig((s) => s.toggleFavorite);
  // VMS-B (B4) — branches ouvertes de l'arbre (clé racine `vmTree` de /api/user-config).
  const treeExpanded = useUserConfig((s) => s.config?.vmTree?.expanded);
  const setTreeExpanded = useUserConfig((s) => s.setTreeExpanded);

  // Sélection tree / recherche / filtres / VM détaillée : synchronisés dans l'URL (deep-link).
  const [searchParams, setSearchParams] = useSearchParams();
  const treeSel = searchParams.get('tree') ?? 'dc';
  const query = searchParams.get('q') ?? '';
  const statusSel = searchParams.get('status') ?? '';
  const typeSel = searchParams.get('type') ?? '';
  const vmSel = searchParams.get('vm');
  const nodeSel = searchParams.get('node');
  // VMS-B (B1) — filtres cluster / nœud / regroupement du tableau ; (B4) regroupement d'arbre.
  const clusterSel = searchParams.get('cluster') ?? '';
  const nodefSel = searchParams.get('nodef') ?? '';
  const groupSel = searchParams.get('group') ?? '';
  const tgroupParam = searchParams.get('tgroup') ?? '';
  const tgroup = tgroupParam === 'pool' || tgroupParam === 'tag' ? tgroupParam : 'cluster';

  const setParam = useCallback(
    (key: string, value: string | null) =>
      setSearchParams(
        (p) => {
          if (value == null || value === '' || (key === 'tree' && value === 'dc')) p.delete(key);
          else p.set(key, value);
          return p;
        },
        { replace: true },
      ),
    [setSearchParams],
  );

  // Clic dans l'arborescence : une feuille VM ouvre le détail de la VM (et rescope le
  // tableau sur son nœud) ; un nœud ouvre sa page détail ; un endpoint / datacenter
  // revient au tableau et ferme les détails. VMS-B : les branches pool/tag
  // (`pool:…` / `tag:…`) ne scope que le tableau (pas de détail nœud/VM).
  const handleTreeSelect = useCallback(
    (id: string) => {
      const m = id.match(VM_LEAF_RE);
      setSearchParams(
        (p) => {
          if (m) {
            p.set('tree', `${m[1]}/${m[2]}`);
            // 19.1 (V1) : identité COMPLÈTE — le vmid seul rouvrait la mauvaise VM
            // quand deux clusters partagent le même numéro.
            p.set('vm', `${m[1]}/${m[3]}`);
            // on garde le détail nœud si la VM vient de ce nœud, sinon on le ferme
            if (p.get('node') !== `${m[1]}/${m[2]}`) p.delete('node');
          } else if (id.startsWith('pool:') || id.startsWith('tag:')) {
            // VMS-B (B4) — branche pool/tag : scope le tableau, ferme les détails.
            if (id === 'dc') p.delete('tree');
            else p.set('tree', id);
            p.delete('vm');
            p.delete('node');
          } else {
            if (id === 'dc') p.delete('tree');
            else p.set('tree', id);
            p.delete('vm');
            // un nœud (endpoint/nom) ouvre son détail ; un endpoint / DC le ferme
            if (id !== 'dc' && id.split('/').length === 2) p.set('node', id);
            else p.delete('node');
          }
          return p;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  // V5 (19.3) — tri en URL : une paire `sort`/`dir` PARTAGÉE entre le tableau
  // principal et le tableau du détail nœud (défaut name/asc = params absents).
  const sortParam = searchParams.get('sort');
  const sortKey: VmSortKey = VM_SORT_KEYS.includes(sortParam as VmSortKey) ? (sortParam as VmSortKey) : 'name';
  const sortDir: VmSortDir = searchParams.get('dir') === 'desc' ? 'desc' : 'asc';
  const handleSortChange = useCallback(
    (key: VmSortKey, dir: VmSortDir) =>
      setSearchParams((p) => {
        if (key === 'name' && dir === 'asc') {
          p.delete('sort');
          p.delete('dir');
        } else {
          p.set('sort', key);
          p.set('dir', dir);
        }
        return p;
      }, { replace: true }),
    [setSearchParams],
  );

  const vmsByEndpoint = useMemo(() => {
    const m: Record<string, VmSummary[]> = {};
    for (const ep of endpoints) m[ep.id] = ep.snapshot?.vms ?? [];
    return m;
  }, [endpoints]);

  // VMS-B (B2) — l'arbre n'est reconstruit QUE si sa structure change (pushs WS
  // 5 s = cpu/mem/IP seulement) : empreinte en une passe (vmTreeFingerprint) +
  // cache en ref. La clé inclut le regroupement (tgroup) et la langue (libellés).
  const treeFp = useMemo(
    () => vmTreeFingerprint(endpoints.map((e) => ({ id: e.id, name: e.name })), vmsByEndpoint),
    [endpoints, vmsByEndpoint],
  );
  const treeCache = useRef<{ fp: string; tgroup: string; lang: unknown; tree: ReturnType<typeof buildVmTree> } | null>(null);
  const tree = useMemo(() => {
    const c = treeCache.current;
    if (c && c.fp === treeFp && c.tgroup === tgroup && c.lang === t) return c.tree;
    const eps = endpoints.map((e) => ({ id: e.id, name: e.name }));
    const built =
      tgroup === 'pool'
        ? buildVmTreeByPool(t('vm.tree.datacenter'), eps, vmsByEndpoint, t('vm.tree.noPool'))
        : tgroup === 'tag'
          ? buildVmTreeByTag(t('vm.tree.datacenter'), eps, vmsByEndpoint, t('vm.tree.noTag'))
          : buildVmTree(t('vm.tree.datacenter'), eps, vmsByEndpoint, { includeVms: true });
    treeCache.current = { fp: treeFp, tgroup, lang: t, tree: built };
    return built;
  }, [treeFp, tgroup, t, endpoints, vmsByEndpoint]);

  // VMS-B (B4) — indicateurs par nœud (ids `ep/node`) : hors ligne / maintenance /
  // sévérité — depuis les snapshots WS (NodeHealth), zéro nouvelle collecte.
  const nodeInfo = useMemo(() => {
    const m = new Map<string, TreeNodeInfo>();
    for (const ep of endpoints) {
      for (const n of ep.snapshot?.nodes ?? []) {
        m.set(`${ep.id}/${n.node}`, { online: n.online, maintenance: isNodeInMaintenance(n), severity: n.severity });
      }
    }
    return m;
  }, [endpoints]);

  // Périmètre du tableau selon la sélection dans l'arborescence (+ branches
  // pool/tag résolues par poolTagBranchVms — les tags sont globaux, l'endpoint
  // de chaque VM doit être porté).
  const scopedRows = useMemo<VmRow[]>(() => {
    const branch = poolTagBranchVms(treeSel, vmsByEndpoint);
    if (branch) return branch;
    const out: VmRow[] = [];
    for (const ep of endpoints) {
      let vms = ep.snapshot?.vms ?? [];
      if (treeSel !== 'dc') {
        if (treeSel.startsWith(`${ep.id}/`)) {
          const node = treeSel.slice(ep.id.length + 1);
          vms = vms.filter((v) => v.node === node);
        } else if (treeSel !== ep.id) {
          continue;
        }
      }
      for (const vm of vms) out.push({ vm, endpointId: ep.id });
    }
    return out;
  }, [endpoints, treeSel, vmsByEndpoint]);

  // VM détaillée — deux formats acceptés (socle S9 / règle D5) :
  // 1. **canonique** `?vm=<endpointId>/<vmid>` (émis par `vmLink()` ET par tous les
  //    clics de cette page depuis 19.1) : résolution EXACTE dans l'index Map
  //    `endpoint/vmid` (VMS-B B2 — une passe par push, plus de `find` imbriqué).
  //    Malformé → pas de détail.
  // 2. **legacy** `?vm=<vmid>` (bookmarks, liens externes) : résolu dans le périmètre
  //    `tree` ; **une seule** correspondance → ouverte (comportement historique) ;
  //    **plusieurs** (19.1/V1) → CHOIX explicite « Cette VM existe dans : … » au lieu
  //    d'ouvrir la première trouvée (le mauvais cluster sans le dire).
  const vmIndex = useMemo(() => {
    const m = new Map<string, VmRow>();
    for (const ep of endpoints) {
      for (const vm of ep.snapshot?.vms ?? []) m.set(`${ep.id}/${vm.vmid}`, { vm, endpointId: ep.id });
    }
    return m;
  }, [endpoints]);

  const legacyMatches = useMemo(() => {
    if (!vmSel || vmSel.includes('/')) return null;
    const vmid = Number(vmSel);
    if (!Number.isFinite(vmid)) return null;
    return findVmMatches(scopedRows, vmid);
  }, [vmSel, scopedRows]);
  const vmAmbiguous = legacyMatches != null && legacyMatches.length > 1;

  const selectedRow = useMemo<VmRow | null>(() => {
    if (!vmSel) return null;
    if (vmSel.includes('/')) {
      const ref = parseVmRef(vmSel);
      if (!ref) return null; // format canonique malformé → pas de détail (silencieux)
      return vmIndex.get(`${ref.endpointId}/${ref.vmid}`) ?? null;
    }
    const matches = legacyMatches ?? [];
    return matches.length === 1 ? matches[0] : null;
  }, [vmSel, vmIndex, legacyMatches]);

  // Infos de l'endpoint de la VM détaillée (URL API PVE pour la console, nom, horodatage live).
  const selectedEndpoint = useMemo(
    () => (selectedRow ? endpoints.find((e) => e.id === selectedRow.endpointId) : undefined),
    [endpoints, selectedRow],
  );

  // Nœud détaillé : recherche dans le snapshot (indépendante des filtres du tableau).
  const selectedNode = useMemo(() => {
    if (!nodeSel) return null;
    const sep = nodeSel.indexOf('/');
    if (sep < 0) return null;
    const epId = nodeSel.slice(0, sep);
    const nodeName = nodeSel.slice(sep + 1);
    const ep = endpoints.find((e) => e.id === epId);
    const node = ep?.snapshot?.nodes.find((n) => n.node === nodeName);
    if (!ep || !node) return null;
    return { ep, node, vms: (ep.snapshot?.vms ?? []).filter((v) => v.node === nodeName) };
  }, [endpoints, nodeSel]);

  // V5 (19.3) — mémorise la DERNIÈRE VM ouverte (identité complète) : au retour
  // au tableau (détail fermé), sa ligne est surlignée et défilée jusqu'à elle
  // (la prop `selectedVm` du tableau était morte jusqu'ici). Comparaison par
  // valeur → pas de re-render sur les push WS 5 s.
  const [lastVm, setLastVm] = useState<{ endpointId: string; vmid: number } | null>(null);
  useEffect(() => {
    if (!selectedRow) return;
    const ep = selectedRow.endpointId;
    const vmid = selectedRow.vm.vmid;
    setLastVm((prev) => (prev && prev.endpointId === ep && prev.vmid === vmid ? prev : { endpointId: ep, vmid }));
  }, [selectedRow]);

  // Surlignage de l'arborescence : la feuille VM si une VM est détaillée, sinon le nœud.
  const treeSelectedId = selectedRow
    ? `${selectedRow.endpointId}/${selectedRow.vm.node}/${selectedRow.vm.vmid}`
    : treeSel;

  // VMS-B (B1) — options des dropdowns cluster / nœud (nœuds depuis NodeHealth :
  // inclus les nœuds sans VM). Le changement de cluster écarte un filtre nœud
  // devenu incohérent (nœud d'un autre cluster).
  const clusterOptions = useMemo(() => endpoints.map((e) => ({ id: e.id, name: e.name })), [endpoints]);
  const nodeOptions = useMemo(() => {
    const out: { epId: string; epName: string; node: string }[] = [];
    for (const ep of endpoints) {
      const names = [...new Set((ep.snapshot?.nodes ?? []).map((n) => n.node))].sort((a, b) => a.localeCompare(b));
      for (const n of names) out.push({ epId: ep.id, epName: ep.name, node: n });
    }
    return out;
  }, [endpoints]);
  const handleClusterChange = useCallback(
    (v: string) => {
      setParam('cluster', v);
      const cur = nodefSel;
      if (cur && v && !cur.startsWith(`${v}/`)) setParam('nodef', null);
    },
    [setParam, nodefSel],
  );
  const handleSelectVm = useCallback((row: VmRow) => setParam('vm', `${row.endpointId}/${row.vm.vmid}`), [setParam]);

  return (
    <div className="space-y-4">
      <div>
        <h1 className="flex items-center gap-2 text-lg font-semibold tracking-tight">
          {t('vm.title')}
          {/* Badge de version : permet de distinguer les versions en comparaison A/B. */}
          <VersionBadge pluginId="vm-view_v5" />
        </h1>
        <p className="mt-1 max-w-3xl text-xs leading-relaxed text-muted-foreground">{t('vm.hint')}</p>
      </div>

      {!multi ? (
        <div className="flex h-[400px] items-center justify-center rounded-xl border text-sm text-muted-foreground">
          {t('vm.loading')}
        </div>
      ) : (
        <div className="flex items-start gap-3">
          <aside className="w-64 shrink-0 space-y-1.5 rounded-xl border bg-card p-2">
            {/* VMS-B (B4) — regroupement de l'arbre : Cluster → nœud (défaut) / pool / tag. */}
            <select
              value={tgroup}
              onChange={(e) => setParam('tgroup', e.target.value === 'cluster' ? null : e.target.value)}
              aria-label={t('vm.tree.tgroup')}
              className="w-full rounded-md border bg-card px-2 py-1 text-xs font-medium text-foreground"
            >
              <option value="cluster">{t('vm.tree.tgroup.cluster')}</option>
              <option value="pool">{t('vm.tree.tgroup.pool')}</option>
              <option value="tag">{t('vm.tree.tgroup.tag')}</option>
            </select>
            <VmTree
              tree={tree}
              selectedId={treeSelectedId}
              onSelect={handleTreeSelect}
              favorites={favorites}
              onToggleFavorite={toggleFavorite}
              expandedIds={treeExpanded}
              onSetExpanded={setTreeExpanded}
              nodeInfo={nodeInfo}
            />
          </aside>

          {selectedRow ? (
            // Approche vCenter : le détail de la VM remplace le tableau (plein écran).
            <div className="min-w-0 flex-1">
              <VmDetail
                endpointId={selectedRow.endpointId}
                endpointName={selectedEndpoint?.name ?? selectedRow.endpointId}
                vmid={selectedRow.vm.vmid}
                endpointUrl={selectedEndpoint?.url}
                lastUpdated={selectedEndpoint?.snapshot?.generatedAt}
                liveVm={selectedRow.vm}
                tab={searchParams.get('tab') ?? undefined}
                onTabChange={(tb) => setParam('tab', tb === 'summary' ? null : tb)}
                onClose={() => setParam('vm', null)}
              />
            </div>
          ) : selectedNode ? (
            // Approche vCenter : le détail du nœud remplace le tableau (plein écran).
            <div className="min-w-0 flex-1">
              <NodeDetail
                endpointId={selectedNode.ep.id}
                endpointName={selectedNode.ep.name}
                node={selectedNode.node}
                vms={selectedNode.vms}
                tab={searchParams.get('ntab') ?? undefined}
                onTabChange={(tb) => setParam('ntab', tb === 'summary' ? null : tb)}
                sortKey={sortKey}
                sortDir={sortDir}
                onSortChange={handleSortChange}
                onClose={() => setParam('node', null)}
                onOpenVm={(vmid) =>
                  // 19.1 (V1) : identité complète depuis le détail nœud aussi.
                  setSearchParams((p) => {
                    p.set('vm', `${selectedNode.ep.id}/${vmid}`);
                    return p;
                  }, { replace: true })
                }
              />
            </div>
          ) : vmAmbiguous ? (
            // 19.1 (V1) : lien legacy ambigu (`?vm=100` sans cluster, vmid présent
            // dans plusieurs endpoints) → choix explicite au lieu d'ouvrir au hasard.
            <div className="min-w-0 flex-1">
              <div className="rounded-xl border bg-card p-4 text-sm">
                <p className="font-medium">{t('vm.ambiguous', { vmid: vmSel })}</p>
                <div className="mt-2 flex flex-wrap gap-2">
                  {(legacyMatches ?? []).map((r) => (
                    <Button
                      key={r.endpointId}
                      variant="outline"
                      size="sm"
                      onClick={() => setParam('vm', `${r.endpointId}/${r.vm.vmid}`)}
                    >
                      {endpoints.find((e) => e.id === r.endpointId)?.name ?? r.endpointId}
                    </Button>
                  ))}
                </div>
              </div>
            </div>
          ) : (
            <div className="min-w-0 flex-1">
              <VmTable
                rows={scopedRows}
                query={query}
                onQueryChange={(q) => setParam('q', q)}
                statusSel={statusSel}
                onStatusChange={(s) => setParam('status', s)}
                typeSel={typeSel}
                onTypeChange={(ty) => setParam('type', ty)}
                clusterSel={clusterSel}
                onClusterChange={handleClusterChange}
                nodefSel={nodefSel}
                onNodefChange={(v) => setParam('nodef', v)}
                groupSel={groupSel}
                onGroupChange={(v) => setParam('group', v === 'none' ? null : v)}
                clusters={clusterOptions}
                nodeOptions={nodeOptions}
                sortKey={sortKey}
                sortDir={sortDir}
                onSortChange={handleSortChange}
                selectedVm={lastVm}
                onSelectVm={handleSelectVm}
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}