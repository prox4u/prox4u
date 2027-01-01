---
name: network
description: Base de connaissance du plugin Network de Prox4u — page /topology : topologie auto-découverte (switches → nœuds → ponts → segments VLAN → VMs) en React Flow, inventaire réseaux→VMs, recherche unifiée, analyse d'impact incident, simulation PRA N-1, export CSV. Use when working on the network plugin (packages/web/src/plugins/network/), the /topology page, the React Flow graph (topology-flow.tsx), the network inventory table, or any network hypervision feature.
---

# Network — Base de connaissance

> 📖 **Notice utilisateur** : module « Documentation » de l'app — route `/docs/network`, source `packages/web/src/plugins/docs/content/network.md`.

Page `/topology` : schéma de câblage **auto-découvert** via l'API PVE + **inventaire** des réseaux et des VMs qui les utilisent. Cible : managers/DSI en **hypervision réseau** (qui est branché où, ce qui tombe, l'impact). Migrated from legacy (Strangler Fig, étape 3).

> Architecture globale : voir le skill `general`.

## 1. Manifest (`index.ts`)
- id `network`, version 0.1.0. Route `/topology` → TopologyPage. Menu `nav.topology` (icône Network), order 20. `init()` : log uniquement.

## 2. Arborescence (principaux fichiers)
| Fichier | Rôle |
|---|---|
| `pages/topology.tsx` | La page : état, sync URL, filtres, analyse d'incident, simulation PRA, erreurs par endpoint, + `ImpactPanel` (+ export CSV impact TOP-D), `VmList`, `SpofPanel` + `networkFailureKey` + `SPOF_TOP_N` (TOP-D), `Row`, `impactLabel`, `DetailPanel` |
| `components/topology-flow.tsx` | Graphe React Flow : layout hiérarchique déterministe, nœuds/arêtes custom, filtres, surbrillances et état vide |
| `components/network-inventory.tsx` | Table inventaire réseaux→VMs (vue, recherche, déroulé réseau, export CSV, **tri par colonne TOP-D** via `SortableHead` + `compareInvRows` local mémoïsé, clés composites multi-endpoints) |
| `components/topology-diff-panel.tsx` | Diff quotidien : réinitialisation au changement d'endpoint, 404 silencieux, autres erreurs affichées |
| `components/multi-select.tsx` | Multi-sélection groupée générique (`MultiGroup {title, options}`) |
| `lib/topology-filter.ts` | Helper pur `TopologyFilter` + `computeVisibleVms` (filtre vide actif = aucune VM visible) |
| `lib/topology-filter.test.ts` | Tests du helper de filtrage |

## 3. TopologyPage — état et sync URL
- État : `data` (topologies + `errors?`), `error`, `loading`, `simSite`, `sel` (sélection graphe), `filterSel` (multi-select), `incidentKey`, `layoutKey` (remontage du graphe = « Réinitialiser le layout »).
- **Sync URL (deep-links partageables)** : `view` ('all' = vue agrégée multi-endpoints, sinon id d'endpoint) · `q` (recherche libre) · `net` (réseau sélectionné, encodé `vmbr0:10`, natif = `vmbr0:n`) · `filter` (codec JSON `["v:10","b:vmbr0","n:eth0"]` ; ancien format `v:10,b:vmbr0,n:eth0` encore lu).
- Un `view` inconnu/indisponible ne retombe **jamais** sur `topologies[0]` : message `topo.endpointNotFound`. Un `filter` ou `net` présent mais vide/invalide est un filtre actif sans critère = **aucune correspondance**, pas « aucun filtre » (`null` = paramètre absent).
- Données : `fetchNetworkTopology()` au montage + bouton Actualiser. Cache serveur 5 min par endpoint ; les échecs sont affichés dans un bandeau `topo.endpointError`, avec `topo.cachedStale` si un cache périmé est servi.
- **Vue agrégée ('all')** : inventaire uniquement — pas de graphe (volontaire).

## 4. Filtres du graphe (priorité : le plus spécifique gagne)
1. **Réseau sélectionné** (`netSel` → `decodeNetSel` → `segmentKey(bridge, vlan)`) : segment exact — une VM est visible si elle a une interface sur ce (pont, VLAN).
2. **Recherche unifiée** (`q`) : restreint le graphe aux ponts + VLANs des lignes d'inventaire correspondantes (`buildNetworkInventory` + `filterNetworkRows`). Une recherche active sans ligne produit un filtre vide, pas un affichage de toutes les VM.
3. **Multi-sélection** (`filterSel`) : groupes VLANs (`v:<n>`), ponts (`b:<nom>`), NICs (`n:<nom>`). Les valeurs sont sérialisées avec `encodeNetworkFilter`/`decodeNetworkFilter` : JSON pour les noms contenant `:` ou `,`, repli legacy pour les anciennes URLs.

`computeVisibleVms()` est dans `lib/topology-filter.ts` : `undefined` = aucun filtre ; un objet de filtre présent mais sans critère actif = `Set` vide. Les valeurs d’une même dimension sont en **OU**, les dimensions VLAN/pont/NIC/segment sont en **ET** (cohérent avec `filterNetworkRows`). `topologyFilterFromRows()` convertit une recherche en **segments exacts** `(pont, VLAN)` pour ne pas créer de croisements pont/VLAN artificiels. `TopologyFlow` affiche `topo.inv.empty` au centre du graphe quand aucune VM ne correspond.

## 5. Analyse d'impact incident (côté client, instantanée)
- Déroulé groupé par : switch (`sw:`), VLAN (`vlan:`), pont (`br:<node>:<bridge>`), NIC (`nic:<node>:<nic>`), bond (`bond:<node>:<bond>`), nœud (`nd:`).
- `impactAnalysis(topo, failure)` de `@proxmox/shared` → `ImpactPanel` : VMs impactées (crit) + dégradées (warn).
- **TOP-D — export CSV de l'impact** (« Exporter l'impact », `ImpactPanel`) : `ImpactResult.impactedDetails` / `degradedDetails` (ADD-ONLY — `ImpactVmDetail { vm, lostIfaces }`, interfaces au statut « down », vides pour une dégradation de bond sans interface perdue ; alimentés par `impactAnalysis` + `segmentImpact`) → CSV `csvCell` shared + BOM : effet/vmid/vm/nœud/état/interfaces perdues — fichier `impact-reseau-<date>.csv`.
- **TOP-D — encart « Points de défaillance uniques »** (`SpofPanel`, sous le schéma, vue endpoint) : `networkSpofRanking(topo)` (NEUF shared pur — itère `impactAnalysis` sur TOUS les éléments : switches, nœuds, ponts, NICs, VLANs ; les membres de bond passent par l'itération NIC — un pont multi-ports dégrade au lieu de couper) filtré `runningImpacted > 0`, **top 5** (`SPOF_TOP_N`), tri décroissant rayon de souffle (VMs EN MARCHE perdues → dégradées → totaux → libellé). Clic = **deep-link incident** (`networkFailureKey` — MÊME encodage `sw:`/`vlan:`/`br:`/`nic:`/`bond:`/`nd:` que le sélecteur) ; cross-link **What-if / SPOF** (élément PONT pré-sélectionné `?ep=…&scenario=network_failure&element=<bridge>`) affiché seulement si le module est visible (`useAuth` → `visibleModuleIds` + `parsePluginVersion(id).family === 'whatif'`).
- Réutilisée dans `DetailPanel` (`impactLabel`) pour afficher « ce qui tombe si cet élément tombe ».
- Les clés deep-link sont produites par `networkFailureKey` et relues par `parseNetworkFailureKey` : les identifiants `sw:`/`nd:` et le nom de l'élément après le nœud pour `br:`/`nic:`/`bond:` peuvent contenir `:` ; pour ces trois derniers, le nœud reste le premier segment.

## 6. Simulation PRA N-1
- Déroulé de site (désactivé si ≤ 1 site), issu du snapshot WS courant (`sites`).
- `failedNodes` = nœuds du site simulé → surbrillance dans le graphe ; bannière : impossible (crit) / absorption % (warn) / na ; `failoverVms` = VMs des nœuds tombés.

## 7. TopologyFlow (React Flow)
- `@xyflow/react` ; layout hiérarchique déterministe : switches → nœuds → ponts → segments VLAN → VMs.
- Props : `topology`, `failedNodes`, `filter` (`TopologyFilter {vlans, bridges, nics, networks}`), `impact`, `selection`/`onSelect` (`TopologySelection {kind, id}`).
- Le filtrage est délégué à `computeVisibleVms()` (`lib/topology-filter.ts`) ; un filtre actif sans VM visible affiche `topo.inv.empty` en surimpression.
- Segments de gestion surbrillés (icône Shield) ; légende dans la page.
- « Réinitialiser le layout » = incrémenter `layoutKey` → remontage (positions de drag remises à zéro).

## 8. DetailPanel (clic sur un élément)
Kinds : switch (sous-réseau, inféré, nœuds connectés, impact), node (état, IP, NICs, ponts), bridge (IP, sous-réseau, gateway, ports, VMs, impact), segment (pont, VLAN/natif, VMs), vm (état, nœud, table des interfaces → clic sur une interface = détail iface, trafic), iface (VM, pont, VLAN, MAC, IP, impact : down si aucune autre interface, sinon dégradé).
**IPs par interface** : la colonne/ligne IP affiche la **liste complète** (`agentIps[iface].join(', ')`, v4 + v6) quand le guest agent QEMU en rapporte, sinon l'IP de config (LXC statique). Source : `TopologyVm.agentIps` (voir §9).
- Si `TopologyVm.configError` est présent, le détail affiche `topo.detail.configError` + le message : la config ou les IPs live sont incomplètes, sans les présenter comme un réseau sain.

## 9. Données consommées
- REST : `fetchNetworkTopology()` → `/api/network-topology` (cache serveur 5 min ; builder `buildTopology` dans `@proxmox/shared`, testé). Réponse `{ topologies, errors? }` : `errors[] = { endpointId, error, cached }` ; `cached: true` signifie qu'une topologie périmée est servie. Chaque `TopologyVm` porte `nets[].ip` **enrichi** (IP primaire guest agent, IPv4 d'abord) + `agentIps?` (liste complète par interface, QEMU en marche seulement) + `configError?`.
- **Concurrence et erreurs VM** : `computeTopology(ep, ctx.pveLimiter)` utilise `PveLimiter.run` pour les lectures globales et `PveLimiter.map` pour les VM. Le callback ne rappelle pas `run` (auto-deadlock possible à concurrence 1). Sans limiteur (mocks/tests), le fallback est séquentiel. Une config illisible ou un agent en échec ne fait pas échouer toute la topologie : la VM conserve les données disponibles et porte `configError`.
- **IPs live guest agent** : le serveur (`computeTopology`) joint les interfaces du guest agent (`GET /nodes/{n}/qemu/{vmid}/agent/network-get-interfaces`, cache 60 s dans `ProxmoxClient.getVmAgentNets`) à la config PVE **par MAC** via `matchAgentNetsByMac` + `enrichVmAgentIps` (helpers shared/serveur, testés). LXC = IP statique de config ; VM arrêtée = aucun appel agent.
- Fonctions pures shared : `buildNetworkInventory`, `filterNetworkRows`, `impactAnalysis`, **`networkSpofRanking`** (TOP-D), `segmentKey`, `matchAgentNetsByMac`, `primaryAgentIp`, `encodeNetSel`/`decodeNetSel`, `networkRowKey`, `encodeNetworkFilter`/`decodeNetworkFilter`, `networkFailureKey`/`parseNetworkFailureKey`.
- WS : `useMulti()` pour les noms d'endpoints + PRA/sites (simulation).

## 10. i18n
Préfixes : `nav.topology`, `topo.*` (title, hint, loading, error, endpointNotFound, endpointError, cachedStale, refresh, resetLayout, filter.*, incident.*, sim.*, legend.*, status.*, detail.* dont configError, iface.*, vlan.*, **spof.*** + **export.impact** TOP-D), `nodes.*`, `common.*`.

## 11. Décisions & pièges
- **Switches inférés**, pas découverts : même nom de pont + même sous-réseau = même switch (builder pur dans shared). Affichés « inféré » dans le détail.
- Vue agrégée sans graphe (inventaire seul) — volontaire.
- Priorité des filtres stricte : réseau > recherche > multi-sélection (§4).
- **Multi-endpoints** : `networkRowKey(row) = endpointId + '\u0000' + row.key` pour les clés React/dépliage ; le tri conserve un tie-break par `endpointId`.
- **Données incomplètes** : jamais de faux OK — endpoint en échec → `errors[]`, cache périmé explicitement marqué, VM incomplète → `configError` visible dans le détail.
- **Concurrence PVE** : réutiliser le budget global `ctx.pveLimiter` (supervision + historique + What-if), pas un nouveau semaphore local.
- Volumétrie VLAN (~200) : compter sur la recherche + le déroulé, ne pas tout rendre.
- VM→pont : parsing de `bridge=` des interfaces netN/mpN de la config VM (côté serveur).
- IPs par interface : jointure **par MAC** guest agent ↔ config PVE — les ifaces internes au guest (docker0, veth*, br-*) sont ignorées ; loopback (127./::1) et link-local (fe80::) filtrés au parsing. `agent/network-get-interfaces` est QEMU-only : LXC/VM arrêtée → `[]` (erreur PVE gérée).
- **Colonne « Nœuds » de l'inventaire = `vmNodes`** (`NetworkRow`) : nœuds hébergeant **réellement des VMs** du segment — pas les nœuds du pont (`nodes`), qui divergent en cas OVS (pont déclaré ailleurs que les nœuds de calcul). `onAllNodes` (vmNodes couvre **tous** les nœuds à VMs, > 1) → la colonne affiche le **nom du cluster** (`endpointName`) au lieu de la liste ; recherche unifiée étendue à `vmNodes`.
- **Liens VM → Vue VM** : `/vms?tree=<endpointId>/<node>&vm=<vmid>` (même deep-link que le panneau d'audit) — sous-tableau du déroulé d'inventaire (nom de VM cliquable), détails VM/iface du `DetailPanel` (lien « Ouvrir dans Vue VM », i18n `topo.inv.vmLink`) et panneau d'incident (`ImpactPanel`→`VmList`, `endpointId` passé par la page). Colonne serveur de la vue agrégée : `topo.inv.col.server` = « Cluster/Serveur ».
- **TOP-D — tri inventaire LOCAL** (pas d'URL, éphémère comme la recherche libre) : `compareInvRows` (composant) + tie-break déterministe par clé réseau ; colonnes alignées à droite via `[&_button]:justify-end` (le bouton `SortableHead` est `flex w-full`) ; la colonne « Nœuds » reste non triable (liste de noms). L'export CSV suit la VUE triée.
- **TOP-D — SPOF sans redondance avec What-if** : l'encart n'affiche que les éléments emportant des VMs EN MARCHE (top 5) ; le classement complet + la criticité par VM vivent dans le module What-if / SPOF (cross-link, pré-sélection si élément PONT). `networkSpofRanking` retourne TOUS les éléments (rayon nul inclus — donnée honnête), c'est la page qui filtre/amorce. Le coût (un `impactAnalysis` par élément) est mémoïsé sur la topologie.

## 12. Référence — les couches réseau de l'API PVE 9 (à connaître avant d'étendre)

Synthèse des systèmes de gestion réseau qui coexistent dans l'API PVE 9 (apportée par l'utilisateur, 2026-10-26). L'app ne consomme aujourd'hui que la couche nœud — utile dès qu'on aborde SDN/Fabrics ou le parsing de `/cluster/resources`.

### 12.1 Deux couches d'API fondamentales : nœud vs cluster SDN
| Critère | API Réseau Niveau Nœud | API SDN Niveau Cluster |
|---|---|---|
| Point d'entrée | `/nodes/{node}/network` | `/cluster/sdn/*` |
| Portée | Pile réseau d'un nœud physique individuel | Configuration réseau unifiée du cluster |
| Objets gérés | Ponts Linux (vmbr), bonds, VLANs, NICs physiques | Zones, VNets, Subnets, Controllers, IPAM, Fabrics |
| Propagation | Application immédiate sur le nœud cible | Écriture `/etc/pve/sdn/` + réplication CGFS, puis `Apply` pour déployer sur tous les nœuds |
| Portée des changements | Uniquement le nœud ciblé | Tous les nœuds du cluster |

→ Ce ne sont pas deux systèmes redondants mais **complémentaires** : l'app devra (le cas échéant) orchestrer les deux — créer un VNet via l'API SDN, attacher une VM à ce VNet, tout en gérant les bridges physiques sous-jacents via l'API nœud.

### 12.2 Coexistence active de deux formats de ressources (`sdn` legacy + `network`)
PVE 9 introduit un nouveau type de ressource `network` mais **continue d'émettre l'ancien type `sdn`** pour la compatibilité :
- **Legacy (`sdn`)** : schéma d'ID `sdn/{zone_id}` — toujours diffusé par les nœuds, même mis à jour, pour ne pas casser les clients existants.
- **Nouveau (`network`)** : ressource de 1er niveau pour toutes les entités réseau (y compris SDN) ; les nœuds récents le traitent en priorité mais basculent sur l'ancien format si nécessaire.

→ **Piège** : `/cluster/resources` peut renvoyer les deux formats **simultanément**. La désérialisation doit gérer `sdn` (legacy) tout en exploitant `network` pour les nouvelles entités (Fabrics…) — ne pas encore ignorer l'ancien format.

### 12.3 Parallélisme des rechargements SDN (RFC active — évolution à anticiper)
- **Problème** : appliquer une configuration SDN sur un grand cluster peut être long en séquentiel.
- **Solution proposée (RFC)** : lancer les tâches de rechargement réseau **en parallèle sur chaque nœud** via l'API.
- **Risque critique** : un rechargement qui casse le réseau de gestion d'un nœud n'affecte qu'un seul nœud en séquentiel, mais **peut faire tomber tout le cluster** si les rechargements sont simultanés.

→ Si on automatise l'application de configurations SDN : ne pas présupposer que l'API le fera toujours séquentiellement ; prévoir une limitation du parallélisme (ex. appliquer d'abord sur un nœud canari) pour éviter une défaillance en cascade.

### 12.4 Open vSwitch : parsing de `/nodes/{n}/network` sur nœud OVS (corrigé 2026-12-10)
Sur un nœud configuré en OVS, l'API renvoie des types **différents** de la pile Linux — avant le correctif, `getNetwork()` ne reconnaissait que `bridge`/`bond` : **tout type OVS tombait en NIC** → `vmbr0` absent de `topo.nodes[].bridges` → graphe, inventaire, inférence de switch et détail « Pont » cassés sur ces nœuds (symptôme prod : colonne « Nœuds » de `vmbr0` ne montrant que le nœud de quorum à pont Linux).

- **Tri** (fonction pure `parseNodeNetwork`, exportée par `packages/server/src/core/prox4u-client.ts` — testée sans mock HTTP, suite `prox4u-client.test.ts`) :
  - `OVSBridge` → **pont** — ports via `ovs_ports` (**repli** `bridge_ports`) ;
  - `OVSBond` → **bond** — esclaves via `ovs_bonds` (**repli** `bond_slaves`) ;
  - `OVSPort` / `OVSIntPort` → **ports de la structure OVS** (pas des NIC) ;
  - types inconnus (y compris d'autres `OVS*`) → NIC (comportement historique préservé).
- **IP du pont OVS** : un `OVSBridge` **n'a pas d'IP propre** — elle vit sur un `OVSIntPort` enfant (ex. `mgmt`). **2ᵉ passe** : le pont sans IP hérite de l'IP/sous-réseau du premier port OVS rattaché (membre de ses `ovs_ports` **ou** pointant vers lui via `ovs_bridge`). Un `OVSBridge` avec IP propre conserve la sienne.
- **Filet de sécurité** : un port OVS **avec IP** rattaché à aucun `OVSBridge` → NIC (l'IP ne disparaît pas de l'inventaire) ; port OVS sans IP ni rattachement → ignoré (artefact de structure).
- **Champ `ovs_bonds` jamais sondé en prod** (pas d'accès API depuis le dev) → les **deux variantes** sont gérées défensivement (`ovs_*` + repli Linux). à re-sonder depuis l'hôte prox4u si un jour besoin (`ovs_ports`/`ovs_bonds`/`ovs_bridge`, cf. rapport `.opencode/plan/rapport-ovs-handoff.md` §7.1).
- **Effet en aval attendu** : `vmbr0` témoin (pont Linux, autre sous-réseau) et `vmbr0` OVS → l'inférence crée **2 switches « vmbr0 »** (correct : 2 L2 distincts).

