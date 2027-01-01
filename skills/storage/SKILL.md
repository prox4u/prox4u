---
name: storage
description: Base de connaissance du plugin Storage de Prox4u — page /storage : inventaire vCenter multi-endpoints des datastores, hiérarchie iSCSI→LVM, drill-down personnalisable (occupation, capacity planning, VMs), deep-links endpoint/datastore, capacité RBD Ceph v2 et historique strict. Use when working on the storage plugin (packages/web/src/plugins/storage/), /storage, datastore history/deep-links, RBD capacity or multi-cluster storage features.
---

# Storage — Base de connaissance

> 📖 **Notice utilisateur** : module « Documentation » de l'app — route `/docs/storage`, source `packages/web/src/plugins/docs/content/storage.md`.
> **Références complémentaires** : [`references/rbd-multi-cluster.md`](references/rbd-multi-cluster.md) · [`references/verification.md`](references/verification.md) · [`references/reprise.md`](references/reprise.md).

Page `/storage` : **inventaire vCenter** des datastores — une ligne par datastore (barre de capacité, icône de type, nœud/partagé, contenus, VMs hébergées), dépliable vers les VMs dont le disque est sur ce datastore. Migrated from legacy (Strangler Fig, étape 4).

> Architecture globale : voir le skill `general`.

## 1. Manifest (`index.ts`)
- id `storage`, version 0.1.0. Route `/storage` → StoragePage. Menu `nav.storage` (icône HardDrive), order 30. `init()` : log uniquement.

## 2. Arborescence — principaux fichiers
| Fichier | Rôle |
|---|---|
| `pages/storage.tsx` | La page : fetch, sync URL (`view`/`q`/`type`/`sel`/`range`), états loading/error, bouton Actualiser. Rend le panneau volumes (`StorageVolumes`) **au-dessus** de la table. |
| `lib/deep-link.ts` | Helper `storageDeepLink(endpointId, datastore)` : encode l’endpoint et la sélection `<endpoint>/<datastore>` pour éviter les ambiguïtés multi-clusters. |
| `components/storage-inventory.tsx` | Table des datastores (~490 lignes) en **hiérarchie iSCSI → LVM** — groupes et filtrage délégués aux helpers **shared** `groupStorageHierarchy` + `groupMatches` (STO-B) ; helpers internes `CapacityBar`, `SortHead`, `TopRow`, `RowCells`, `VmDrilldown` |
| `components/storage-volumes.tsx` | **Panneau « Volumes physiques »** (arbre iSCSI → LVM) : carte LUN parent + VG enfants indentés, borne basse LUN, thin/thick, ratio/usage |

## 3. StoragePage — état et sync URL
- Données : `fetchStorageInventory()` au montage + bouton Actualiser (cache serveur 5 min).
- **Sync URL (deep-links partageables)** : `view` (`all` = vue agrégée, sinon id d'endpoint) · `q` (recherche) · `type` (type de datastore) · `sel` (sélection exacte `<endpointId>/<datastore>`) · `range` (`year` par défaut, `month` = 31 j).
- `setView` efface `type` et `sel` pour ne pas conserver une sélection d’un autre endpoint. `setRange('year')` supprime le paramètre `range`.
- `sel` déplie, surligne et fait défiler la ligne concernée ; l’historique du datastore est chargé à la demande.
- Noms d'endpoints issus du store WS (`useMulti()`).

## 4. StorageInventory — table vCenter
- **Colonnes** : datastore (icône par type) · serveur (vue agrégée uniquement) · type (badge, primary si partagé) · nœud (ou « partagé ») · capacité (barre + utilisé/total) · contenus · VMs (running+stopped) · état (badge sévérité).
- **CapacityBar** : fond = total, remplissage = utilisé, teinte = sévérité (`storageSeverity(row, config)` d'après overcommit.json) ; `na` → barre vide + « — ».
- **Tri** (`SortHead`) : datastore, serveur, type, capacité, vms, état — premier clic sur capacité/vms/état = décroissant.
- **Déroulé de type** : types présents dans la vue courante uniquement (dédoublonnés).
- **Hiérarchie iSCSI → LVM** : un LUN iSCSI (sans `parentStorage`) est un **parent dépliable** ; ses VG enfants (`parentStorage` = nom du LUN) sont rendus **indentés** sous lui (libellé « · sous {LUN} », **cellule Serveur vide** — le serveur est déjà montré par le parent, pas de doublon). Déplier le LUN révèle ses VG ; déplier un VG (ou un datastore autonome) révèle ses VMs. Les groupes sont construits par le helper **shared pur** `groupStorageHierarchy(rows)` (STO-B — règle d'appariement UNIQUE avec `buildStorageVolumes` : inversion `duplicateOf` → `parentStorage` ; enfants triés par nom ; rattachement intra-endpoint ; VG orphelin abandonné d'aucun groupe). Recherche/filtre de type : un groupe est visible si le LUN **ou** l'un de ses VG correspond (helper **shared** `groupMatches`).
- **Drill-down** (`TopRow` → `RowCells` + `VmDrilldown` → `DatastoreDrilldownGrid`) : dépliage → **grille personnalisable** `WidgetGridLayout` (socle `core/widgets` — skill `general` §12) avec **3 widgets** drag/resize/retirer (→ bibliothèque)/réinsérer + **Réinitialiser** : `storage-occupancy` (graphe **Occupation** — série `datastore_metrics`, voir §5, w8 h3) / `storage-capacity` (panneau **Capacity planning** — jours avant 90 % + pente, w4 h3) / `storage-vms` (**VMs hébergées** — nom, vmid, taille disque, nœud, état, w12 h5). Persistance par compte via `/api/user-config` — **scope `storageView « <endpointId>/<datastore> »`**. Pagination `VM_PAGE = 50` + « Afficher plus » (garde-fou prod, dans le widget `storage-vms`). **Règle `expandable`** : une ligne est dépliable si elle a des **VG enfants** OU des **VMs** OU une **capacité connue** (`hasCapacity`) — un datastore « local » sans VM (dir ISOs/backups) a bel et bien un graphique Occupation, il doit pouvoir s'ouvrir dessus (même règle sur les VG enfants). Sans capacité connue → pas de série possible → ligne non dépliable.
  - **Corps de widgets** : `DatastorePanels` (v1, 2 panneaux côte à côte) découpé en `OccupancyChartBody` (graphe, `h-full` — le ResizeObserver de `useEChart` gère le resize RGL) + `CapacityPanelBody` (badge jours/pente — **BKP-F** : badge **« stable — plafonné par la rétention (~N %) »** quand `forecast.cappedByRetention` + ligne « empreinte stable (rétention) » quand `steadyStatePct` != null) + `VmListBody` (table + « Afficher plus », param `total` pour le compteur shown/total). Le frame de widget fournit la carte + titre + handle de drag + retirer.
  - **i18n** : `storage.drilldown.vms` (fr « VMs hébergées » / en « Hosted VMs ») — les titres `storage.drilldown.{occupancy,capacity}` + la toolbar `widgets.*` existent déjà.
- **Export CSV** : inventaire plat — une ligne par VM sur un datastore (`serveur,datastore,type,nature,noeud,vmid,vm,noeud_vm,disque_octets,etat`), BOM `\ufeff` pour Excel, échappement soigné.

## 4B. StorageVolumes — panneau « Volumes physiques » (arbre iSCSI → LVM)
- **But** : montrer le stockage **en hiérarchie iSCSI → LVM**, pas par datastore. Un **LUN iSCSI est le volume physique de référence (parent)** ; les **VG LVM qui reposent dessus en sont les enfants** (un LUN peut porter **plusieurs VG** — vrai matériel). La capacité du LUN est comptée **une seule fois** (jamais LUN + VG). C'est la « analyse intelligente » demandée.
- **Données** : **lus du snapshot WS** (`multi.endpoints[].snapshot.storageVolumes`), calculés par le **poller** via la fonction pure shared **`buildStorageVolumes(storages, alloc, config, lunSizes?)`** — **source unique** (le poller applique la config de taille LUN `storage-volumes.json`, inconnue côté client). Zéro recalcul client. La **comptée VM par volume** est enrichie depuis l'inventaire (`endpoints[].vms[].diskBytes`) : un LUN compte l'**union** des VMs de tous ses VG enfants.
- **Sémantique « utilisé » d'un LUN** : **Σ tailles des VG enfants (espace engagé/réservé)**, PAS les données des VG. Ex. LUN 600 Go / VG 100 Go → 100 Go engagés, 500 Go libres. Chaque VG enfant affiche ses propres données/taille.
- **Capacité du LUN (`totalSource`)** : `'lun'` = taille du LUN connue (config `lunSizes`, valeur d'autorité) · `'vg-sum'` = **somme des tailles des VG = borne basse** (le LUN peut être plus grand — le panneau l'affiche, libellé « Capacité (borne basse) » + note). Jamais la somme LUN + VG.
- **Classification** : `thinCapable` (lvmthin/zfs/rbd) → **sur-allocation** (peut >1, `overcommitTone`) ; thick (dir/lvm/nfs/iscsi/cifs) → **usage** (≤1, `usageSeverity`). Volume sans disque → `kind=na`, `tone=na`.
- **Rendu (arbre)** : carte du LUN (parent) + **VG enfants indentés** (bordure gauche en pointillés, connecteur **« └ »** + libellé **« · sous {LUN} »** pour montrer l'appartenance, icône disque, libellé « Capacité du VG »). **Repli** : le LUN parent porte un chevron (« Replier/Déplier le LUN ») qui masque/révèle ses VG enfants (déplié par défaut ; état local `collapsedKeys`, clé `endpointId/storage`). Pied du LUN : nb VMs (union) + **liste des VG** (ex. « 1 VG : Lun-iscsi ») — visible même replié. Un volume sans enfant est une carte seule.
- **Vue** : respecte le `view` de la page (vue agrégée = volumes de tous les endpoints avec label serveur ; vue endpoint = seulement ses volumes). Trier par alloué décroissant.
- **i18n** : `storage.volumes.*` (title, hint, thin, thick, capacity, **capacityLower, vgCapacity, committed, lunNote, lunNoteHelp, vgChildren, vgChildrenHelp**, allocated, overcommit, usage, na, vms).

## 5. Données consommées
- REST : `fetchStorageInventory()` → `/api/storage-inventory` (cache serveur 5 min) · `fetchStorageDatastoreHistory(endpointId, 'year'|'month')` → `/api/storage-datastore-history` — séries d'occupation par datastore (`datastore_metrics` InfluxDB, repli RRD général si < 7 j, hors garde-fou RBD) + prévision de saturation (jours avant 80/90 %, pente, projection 30 j) ; alimente le **graphe Occupation** du drill-down. **BKP-F** : le forecast intègre la **rétention** — le serveur fusionne la politique `prune-backups` des jobs de backup couvrant le datastore (MAX par bucket) + la taille marginale mesurée (moyenne des derniers fichiers, préfixe volid `datastore:`) → `buildDatastoreForecast(points, policy)` calcule le plateau (% capacité) ; plateau < 90 % → `cappedByRetention` + badge **« stable — plafonné par la rétention (~N %) »** au lieu d'une ETA mensongère.
- **Contrats API à ne pas confondre** :
  - `GET /api/storage-inventory` ne prend **pas** `endpoint` : il retourne tous les endpoints (`{ endpoints: [{ endpointId, storages, vms }] }`), cache 5 min/endpoint ; en cas d’échec, cache périmé ou endpoint omis.
  - `GET /api/storage-datastore-history?endpoint=<id>&range=year|month` : `year` par défaut, `month` = 31 j, `year` = 365 j ; endpoint inconnu → réponse vide **200**, cache 5 min/(endpoint,range).
  - `datastore_metrics.cluster` = **endpoint Prox4u**, pas FSID Ceph. L’historique filtre strictement `cluster + storage + time` ; raw prime sur agg à timestamp égal.
  - Le forecast est le forecast **générique Storage**, pas une projection dédiée aux pools Ceph. Voir [`references/rbd-multi-cluster.md`](references/rbd-multi-cluster.md).
- Fonctions pures shared : `buildStorageInventory(storages, vms)`, `buildStorageInventoryAll(endpoints, names)`, `sortStorageRows(rows, config, sort)`, `storageSeverity(row, config)`, **`groupStorageHierarchy(rows)`** + **`groupMatches(groupe, query, typeSel)`** (hiérarchie iSCSI→LVM de la table — STO-B, règle unique documentée dans l'en-tête du module), **`buildStorageVolumes(storages, alloc, config, lunSizes?)`** (cartographie en arbre — voir §4B).
- Modèle de ligne (`StorageRowAll`) : key, endpointId/Name, storage, type, kind (shared/node), nodes[], **parentStorage?** (LUN iSCSI dont le datastore est un VG enfant — sert à la hiérarchie de la table), pct, used/total, hasCapacity, content[], vms[] {vmid, name, node, diskBytes, status}, running/stopped.
- Modèle volume (`StorageVolume`) : storage (référence = le LUN s'il a des VG enfants), type, **children[] (VG enfants, vide sinon)**, totalBytes/usedBytes (capacité du LUN comptée une fois · utilisé = Σ tailles VG), allocatedBytes (Σ disques VM), thinCapable, hasDisks, ratio, kind (overcommit/usage/na), tone, **totalSource? ('lun' | 'vg-sum' — borne basse)**.
- Config LUN : `storage-volumes.json` (racine repo, optionnel) `{ "lunSizes": { "<nom-iscsi>": octets } }` → `AppConfig.lunSizes` (chargé au démarrage, pas de hot-reload). Vide = capacités iSCSI en bornes basses.

## 6. i18n
Préfixes : `nav.storage`, `storage.*` (title, hint, loading, error, refresh, view.all, select.all, search.placeholder, export, empty, col.*, type.<type>, kind.shared, state.<sev>, vmstatus.*, stats, noVms, vmShown, showMore, na, **volumes.\*** (title, hint, thin, thick, capacity, allocated, overcommit, usage, na, vms, dupViews, dup)), `common.*`.

## 7. Décisions & pièges
- **PVE 9** : `/cluster/resources` ne renvoie plus le stockage des disques → parsé depuis la config VM (`VmConfigInfo.diskStorage`, côté serveur).
- Stockages thin (lvmthin/zfs/rbd) : taille virtuelle > espace réel possible — voir politique overcommit (skill `general` §7).
- **Hiérarchie iSCSI → LVM + dédoublonnage** : un LUN iSCSI + ses VG LVM = **un volume physique** (le LUN est le parent, les VG ses enfants). `duplicateOf` est posé **sur le LUN** = la **liste** de ses VG enfants (helper pur **`iscsiHostVgs`**, plusieurs VG possibles). Le poller **compte le LUN et exclut les VG enfants** (l'inverse de l'ancien dédoublonnage qui comptait le VG) — ne jamais sommer LUN + VG. Le LUN « utilisé » = **Σ tailles VG (engagé)**, pas les données. Voir skill `general` §7 + §10.
- **Ratio disk** : sur-allocation = disques **sur thin** / capacité thin (n/a si aucun disque sur un thin — pas de faux 916 %). Sur du thick, c'est un **usage** (≤1). Voir `buildStorageVolumes`.
- Capacité `na` : certains datastores n'exposent pas de capacité → barre à 0 + « — », ne pas traiter comme 0 %.
- **RBD multi-cluster** : l’enrichissement Ceph ne remplace jamais une capacité PVE déjà connue. Il exige un FSID unique/frais et non ambigu, des pools complets, un pool unique et des octets cohérents. `used_bytes=stored` ; `total_bytes` Ceph existant, avec repli `stored + max(0, max_avail)` seulement si absent. `raw_used_bytes` reste séparé.
- **Historique RBD** : les points sans `raw_used_bytes` sont exclus et comptés dans `legacyRawIgnoredCount`. Les buckets consolidés antérieurs au correctif sans ce champ restent exclus ; les nouveaux buckets le propagent lorsqu’il est présent. Ne jamais combler ces points avec une série RRD synthétique ; le repli RRD général reste conditionnel.
- **Deep-links** : utiliser `storageDeepLink()` et le format `/storage?view=<endpoint>&sel=<endpoint>/<datastore>` ; ne pas conserver `sel` lors d’un changement de vue.
- Panneau Ceph / I/O clients = **implémenté** (issue GitHub #8) — voir §8 ; débit/latence PAR RÉSEAU et stats RGW par user/bucket restent hors périmètre (exigeraient l'exporter prometheus mgr / radosgw-admin).

## 8. Module Ceph — renvoi canonique

La source de vérité complète est le skill **`ceph`** (`skills/ceph/SKILL.md` et `skills/ceph/references/`). Ne pas dupliquer ses contrats ici.

- **Canonique** : Hypervision **v6** + collecte `ceph_*_v2` + `/api/ceph/v2` + `/api/ceph-history/v2`. Le collecteur utilise CLI `ceph` en lecture seule, timeout Telegraf **300 s**, cap Python **240 s**, throttle **60 s** par FSID.
- **Identité** : `cluster_id` = FSID, `collector_node`, `endpoint_id` optionnel. Le mapping endpoint/nœuds est prouvé via la topologie/`sites.json` ; les lignes ambiguës ne sont jamais attribuées devinées. Legacy utilise le tag `node` avec mapping unique obligatoire.
- **Storage RBD** : enrichissement seulement avec un FSID unique/frais, un pool unique et des octets cohérents. `used_bytes=stored` ; `total_bytes` Ceph existant, avec repli `stored + max(0, max_avail)` si absent. `raw_used_bytes` reste séparé et n’est pas propagé par le consolidateur actuel.
- **Web** : widgets `ceph`, `ceph-node`, `ceph-capacity` dans Hypervision v6 ; v5 et `/api/ceph`, `/api/ceph-history` restent pour rollback. Les deep-links Storage sont `/storage?view=<endpoint>&sel=<endpoint>/<datastore>`.
- **Garde-fous** : données absentes/ambiguës/obsolètes → `unknown`/`null`, jamais de faux OK ; aucune commande Ceph d’administration, aucun `DROP`/`DELETE` InfluxDB, aucun secret dans Git. Voir `skills/ceph/references/graphiques.md` pour le catalogue complet.

## 9. Références de reprise Storage

- [`references/rbd-multi-cluster.md`](references/rbd-multi-cluster.md) — contrats API, enrichissement RBD, historique et deep-links ;
- [`references/verification.md`](references/verification.md) — checklist multi-endpoints, RBD et UI ;
- [`references/reprise.md`](references/reprise.md) — commandes de reprise rapide et points ouverts.
