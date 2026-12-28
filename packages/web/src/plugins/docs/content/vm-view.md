# Vue VM

Inventaire des **VMs et conteneurs LXC** de tout le parc multi-clusters Proxmox, présenté comme un vCenter : arborescence `Datacenter → cluster → nœud`, tableau live, et détails plein écran par VM et par nœud avec monitoring. **Lecture seule** : aucune action power (start/stop/reboot).

- **Qui s'en sert** : le DSI / admin Proxmox qui fait du drill-down sur le parc, et le NOC qui veut consulter l'état d'une VM ou d'un nœud et ouvrir sa console.
- **Ce que ça fait** : liste en continu (5 s) toutes les VMs et LXC de tous les endpoints, permet de les filtrer/trier/rechercher, d'ouvrir le détail d'une VM (Résumé / Monitor / Configuration / Réseau / Snapshots / Disques / Historique) ou d'un nœud (Résumé / Monitor / VMs), et d'ouvrir la console de la VM dans l'UI PVE.

---

## Comment s'en servir

### 1. Parcourir l'inventaire

1. Ouvrez **Vue VM** (route `/vms`).
2. À gauche, l'arborescence **Datacenter → cluster → nœud** : les VMs sont listées en feuilles sous chaque nœud, avec compteurs (en marche / total).
3. Au centre, le tableau multi-endpoints (VMs + LXC), **actualisé toutes les 5 secondes** :
   - recherche **étendue** (insensible à la casse) : nom, VMID exact, nœud, **IP**, **tags**, **nom d'hôte invité**, **pool**, statut — avec la syntaxe `tag:prod`, `node:pve2`, `ip:10.0.`, `status:running` (préfixes combinables, le reste est du texte libre) ;
   - filtres par **statut** (running / paused / stopped), par **type** (VM / LXC), par **cluster** et par **nœud** (le filtre nœud porte l'identité complète `cluster/nœud` — deux clusters peuvent partager un nom de nœud) ;
   - **regroupement optionnel** par cluster ou par nœud : lignes d'en-tête repliables avec sous-totaux (« X en marche · Y au total ») ;
   - **pagination** 50 / 100 / 250 / tout avec compteur « 1–100 sur N » (grands parcs) ;
   - tri par n'importe quelle colonne : nom, VMID, nœud, type, statut, CPU, RAM, disque, **Agent PVE** ;
   - la colonne **Cluster** apparaît dès que le périmètre couvre plusieurs clusters ;
   - la colonne **Agent PVE** signale l'agent invité : badge vert **actif**, badge rouge **inactif** (VM en cours sans agent — à traiter), ou « — » si non applicable.
4. Cliquez sur une **VM** → son détail plein écran. Cliquez sur un **nœud** → son détail plein écran.
5. La sélection est dans l'URL (`?vm=`, `?node=`, `?tree=`, `?q=`, `?status=`, `?type=`, `?cluster=`, `?nodef=`, `?group=`) : le lien est partageable et se recharge tel quel.
6. **Tri et onglets aussi** : le tri du tableau (`?sort=`/`?dir=`) est partagé entre le tableau principal et le tableau « VMs » du détail d'un nœud ; l'onglet ouvert du détail d'une VM (`?tab=`) et du détail d'un nœud (`?ntab=`) est conservé au rechargement et au partage. Au retour du détail, la dernière VM consultée est **surlignée et défilée jusqu'à elle**. Le détail propose des boutons **VM précédente/suivante** (ordre de la liste filtrée) et les raccourcis clavier **J** / **K** font de même ; le widget Résumé **« Rightsizing »** compare le p95 CPU/RAM (30 jours) à l'allocation et suggère un dimensionnement (sur/sous-dimensionné).
7. Un même numéro de VM (ex. 100) peut exister dans **deux clusters** : l'URL identifie la machine par `cluster/vmid` (ex. `?vm=proxmox/100`) — plus aucun risque d'ouvrir la mauvaise. Un **ancien lien** limité au vmid seul, s'il est ambigu, affiche un choix explicite du cluster au lieu d'ouvrir une VM au hasard.
8. **L'arbre aussi se personnalise** (v5) : champ de **recherche d'arbre** en tête (filtre les branches et déplie les correspondances), **regroupement** `Cluster → nœud` / `Cluster → pool` / `Tags` (`?tgroup=`), **branches ouvertes mémorisées** par compte, indicateurs de nœud (● rouge hors ligne, clé ambre maintenance, ● ambre risque élevé), navigation **clavier complète** (↑ ↓ ← → Début/Fin, Entrée) et feuilles VM **limitées à 100 par nœud** avec « Afficher les N VMs suivantes » (grands parcs).

![Inventaire VM — arborescence + tableau](/screenshots/vm-inventory.png)

### 2. Consulter le détail d'une VM

1. Cliquez sur la VM (dans l'arbre ou le tableau).
2. Le détail plein écran s'ouvre : en-tête (état, bouton **Console web**) + onglets **Résumé / Monitor / Configuration / Réseau / Snapshots / Disques / Historique** (le widget **Protection** du Résumé agrège backup/réplication/HA ; l'onglet Disques croise disques déclarés et occupation agent ; l'onglet Historique liste les événements timeline de la VM).
3. Onglet **Résumé** : 10 widgets — OS invité, détails, matériel, interfaces réseau, utilisation (barres CPU/RAM/disque), objets liés, et 3 graphiques de **capacity planning au niveau du cluster** (CPU / RAM / disque : quand la ressource sera saturée si la tendance continue).
4. Onglet **Monitor** : historiques CPU, RAM, disque, réseau (timeframes **1 h / 24 h / 7 j / 30 j**), occupation disque **par filesystem** (via l'agent invité), I/O **par disque** de la VM et trafic **par carte réseau** (un graphique par carte). Export **CSV** du timeframe affiché, par graphe.
5. **Les valeurs « Résumé » sont en temps réel** : état, CPU, RAM, disque, uptime et IPs suivent le flux live (push 5 s) — le détail ne fige plus l'état à l'ouverture. Le **pied du détail** distingue deux horodatages : « temps réel » (flux live) et « configuration lue à … » (dernier appel à Proxmox, cache 1 h) avec un bouton **Actualiser** pour relire la configuration à la demande ; la configuration est aussi rechargée toutes les 5 min et quand l'état ou le nœud de la VM change.
6. Bouton **Console web** : ouvre la console de la VM **dans l'UI PVE** (nouvel onglet du navigateur).

![Détail VM — onglets Résumé / Monitor / Configuration / Réseau / Snapshots](/screenshots/vm-detail.png)

### 3. Consulter le détail d'un nœud

1. Cliquez sur un **nœud** de l'arborescence.
2. Le détail plein écran s'ouvre : en-tête (● en ligne / hors ligne, ratios de surallocation CPU/RAM, IP, uptime) + onglets **Résumé / Monitor / VMs**.
3. Onglet **Résumé** : 4 KPIs live (CPU, RAM, rootfs, charge moyenne) + 3 graphiques de **capacity planning au niveau du nœud** (le « disque » = le rootfs du nœud).
4. Onglet **Monitor** : deux sources indépendantes, mêmes timeframes et export CSV —
   - **historique PVE** : CPU, RAM, disque rootfs, réseau ;
   - **agent hôte Telegraf** : système (load 1/5/15, iowait, swap, uptime), CPU **par cœur** (barres en temps réel), I/O disques **par device physique**, réseau **par interface hôte** (les interfaces pare-feu PVE `fw*` sont décryptées), températures CPU/chips, températures et **santé des disques SMART**, **ZFS ARC**, charge moyenne, swap.
   
   Les courbes de l'agent hôte sont demandées **pour le cluster de ce nœud** : si votre parc comporte deux nœuds **au même nom** dans deux clusters et qu'aucune base InfluxDB dédiée n'est configurée par cluster, un **bandeau d'avertissement** signale que les données peuvent provenir des deux sources — aucune courbe trompeuse n'est affichée en silence.
5. Onglet **VMs** : le tableau filtré sur ce nœud — cliquez sur une ligne pour passer au détail VM.

![Monitor nœud — widgets v4 (températures, SMART, ZFS ARC, load, swap)](/screenshots/node-monitor-v4-widgets.png)

### 4. Personnaliser les grilles (par utilisateur)

Les vues **Résumé** (VM et nœud) et **Monitor** (VM et nœud) sont des grilles personnalisables :

- **glisser-déposer** et **redimensionner** les cartes ;
- **retirer** une carte → elle part dans la **bibliothèque** de la page, d'où on la réinsère ;
- **Réinitialiser** (avec confirmation) pour revenir au layout par défaut ;
- le layout est **sauvegardé par compte, par VM et par nœud** — il est conservé à la reconnexion et ne concerne que vous.
- **Widgets Résumé VM (VMS-C2)** : la bibliothèque propose trois cartes supplémentaires —
  **Tags & notes** (tags PVE en pastilles + description rendue en Markdown **sanitisé**),
  **Disques** (tous les volumes non-ISO : volume, datastore lié vers /storage, taille, options
  connues) et **Identité** (nom d'hôte, architecture, ostype, démarrage automatique, cpu=host
  ou LXC privilégié) — ajoutées depuis la bibliothèque (la grille par défaut n'est pas
  modifiée) ; la carte **Matériel** affiche désormais « N disques · taille totale » et
  **Objets liés** liste **tous** les datastores des disques.

> ⚠️ Un **renommage de nœud** remet les layouts du nœud (Résumé et Monitor) à zéro : le nom du nœud sert de clé.

### 5. Tableau des VMs : colonnes, vues et export (VMS-D)

Le tableau de `/vms` affiche des **données déjà collectées** (aucune collecte nouvelle) :

- **colonnes au choix** — le bouton **Colonnes** liste toutes les colonnes (nom, ID, cluster,
  nœud, type, statut, agent, **IP, tags, pool, OS, CPU, RAM, disque, cœurs, uptime,
  dernier backup, plus vieux snapshot, PSI (pire valeur)**) ; masquer, réordonner (↑/↓),
  **rétablir les défauts** — le choix est **sauvegardé par compte** (personne d'autre n'est
  impacté) ; la colonne **Nom** est fixe, jamais masquable ;
- **tri** — clic sur l'en-tête d'une colonne (accessibilité : `aria-sort`, clavier) ; les
  valeurs inconnues (null) restent toujours **en fin de liste**, jamais traitées comme des zéros ;
- **vues enregistrées** — **Enregistrer la vue** capture **filtres + colonnes + tri** courants
  sous un nom (max 20, un nom existant est écrasé) ; **5 vues prédéfinies** : agent invité
  arrêté, sans backup, backup > 48 h, vieux snapshots (> 7 j), LXC privilégiés ;
- **URL partageable** — une vue est le paramètre `?view=<nom>` (résolu à l'ouverture de la
  page) ; changer un filtre manuellement désactive la vue ;
- **export CSV / JSON** — exporte la **liste filtrée** (toutes les pages, pas seulement la
  page courante) avec les **colonnes affichées**, valeurs identiques à l'écran ; nom de
  fichier daté ; CSV : séparateur `;` (français) / `,` (anglais), BOM Excel, neutralisation
  des formules ; JSON : date d'export, périmètre, filtres actifs.

---

## Ce qui se passe en fond

| Événement | Quand | Détail |
|---|---|---|
| Actualisation du tableau | toutes les **5 s** | push WebSocket (`snapshot.vms` par endpoint) — état, CPU, RAM, disque, agent. L'arbre n'est **reconstruit que si sa structure change** (empreinte) : les push 5 s ne redessinent que les valeurs |
| Détail VM | à l'ouverture | `GET /api/vm-config` : VM live, configuration (cache 1 h), snapshots (appel PVE à la demande, cache 5 min) |
| Historiques Monitor | à l'ouverture puis toutes les **60 s** | InfluxDB, timeframe affiché (1 h / 24 h / 7 j / 30 j) — les minuteurs sont **suspendus quand l'onglet est caché** (rechargement immédiat au retour) |
| Occupation disque par filesystem | au plus toutes les **5 min** par VM | le poller interroge l'agent invité (`get-fsinfo`), un seul appel par VM à la fois |
| Métriques agent hôte | toutes les **10 s** | Telegraf sur chaque nœud PVE (système, CPU par cœur, I/O disques, réseau, températures, SMART, ZFS ARC) |
| Capacity planning | à la demande, cache **5 min** | `GET /api/capacity` (cluster) et `GET /api/node-capacity` (nœud) — projection sur la tendance ≥ 7 j |

**Flux** : poller Proxmox (API PVE, token lecture seule) → InfluxDB (historiques) + snapshot WebSocket (live) → page `/vms`. Les métriques agent hôte arrivent par Telegraf (10 s) dans la base `raw` et sont servies par les endpoints `/api/node-*`.

---

## Configuration (récap)

| Paramètre | Où | Défaut |
|---|---|---|
| Version du module exposée | Administration → Versions | v5 (`vm-view_v5`) |
| Module activé / masqué | Administration (catalogue des modules) | activé |
| Layouts Résumé / Monitor | par utilisateur, par VM et par nœud (sauvegarde automatique) | layout par défaut |
| Branches ouvertes de l'arbre | par utilisateur (sauvegarde automatique, clé `vmTree`) | racine + clusters ouverts |
| Token PVE | `.env` du serveur | lecture seule (rôle « admin readonly » `Prox4uReader`) |
| Agent invité (QGA) | sur chaque VM (obligatoire pour l'occupation par filesystem et la colonne Agent PVE) | — |
| Agent hôte Telegraf | sur chaque nœud PVE (obligatoire pour les sections agent du Monitor) | — |

---

## Limites connues

- **Lecture seule** : pas d'actions power (start/stop/reboot), pas de création / migration / suppression de VM — itération dédiée à venir.
- **Occupation disque QEMU** : le RRD PVE renvoie `disk=0` pour les QEMU → la valeur réelle passe par **l'agent invité** (obligatoire). Sans agent, le tableau affiche « — » (inconnu) au lieu d'un 0 trompeur ; l'info-bulle de la colonne Disque indique la source (`agent invité` ou `agent invité requis`). Les LXC conservent la valeur PVE (rootfs) **quand elles sont en marche** ; une LXC arrêtée / en pause affiche « — » (PVE renvoie 0).
- **Console web** : désactivée en mode démo (endpoint sans URL PVE) — tooltip explicatif.
- **Renommage de nœud** : les layouts du nœud (Résumé et Monitor) sont remis à zéro (le nom du nœud est la clé de persistance).
- **Réseau par carte de la VM** : si la VM est arrêtée ou sur SDN (carte sans `tap` hôte), le graphique reste vide — jamais de valeur inventée.
- **Réseau du Monitor nœud** : `vnet*` / `tap*` / `veth*` / `lo` sont exclus (leur trafic est déjà dans le Monitor de chaque VM — double-comptage sinon).
- **Capacity planning** : nécessite ≥ 7 jours d'historique, sinon « données insuffisantes ».
- **Disques de la VM (VMS-C2)** : le **format** (qcow2/raw…) n'est pas collecté — la config
  PVE ne le porte pas (il faudrait l'API de contenu des storages PVE) ; seuls le volume, le
  datastore, la taille et les options connues (`cache=`, `discard=`…) sont affichés. La
  description est rendue en Markdown **sanitisé** (DOMPurify) — le HTML n'est jamais interprété.
- **Nœuds homonymes entre clusters** : les métriques de l'agent hôte (Telegraf) ne portent pas d'identifiant de cluster — deux nœuds au même nom dans deux clusters sont indissociables à la source. Le Monitor affiche alors un **bandeau d'avertissement** (données possiblement mélangées) plutôt que de taire l'ambiguïté ; la solution propre est une base InfluxDB par cluster (routage des metrics agents).
- **Colonnes / vues / export (VMS-D)** : la colonne **HA** est reportée (pas de source fiable
  côté client) ; le preset « arrêtées depuis longtemps » l'est aussi (aucun champ « arrêtée
  depuis » collecté). **Dernier backup** : donné par `/api/backups` (collecte 5 min,
  **suspendue** onglet caché, échec silencieux → « — ») ; les templates sont exclus du
  « sans backup » (logique RPO du module backups) ; un PBS/datastore en panne ne produit
  **pas** de faux « sans backup ». Le preset « vieux snapshots » utilise un seuil **figé à
  7 jours** (défaut de l'audit — ne suit pas une personnalisation serveur). Les vues
  sauvegardées sont **par compte** (max 20) ; l'export contient la liste **filtrée** (pas
  seulement la page courante).

---

## FAQ / dépannage

**Le tableau affiche « — » pour un disque ?**
La VM est un QEMU **sans agent invité** (ou arrêtée) : PVE ne fournit pas d'occupation disque fiable (le RRD vaut 0). Installez l'agent invité (badge « Agent PVE » vert) pour afficher la valeur réelle — somme des filesystems vus par l'agent. Les LXC affichent toujours leur rootfs.

**Que veut dire la colonne « Agent PVE » ?**
Badge vert **actif** = l'agent invité (QGA) répond. Badge rouge **inactif** = la VM est en cours mais sans agent — critique pour l'occupation disque par filesystem. « — » = non applicable ou inconnu.

**Comment ouvrir la console d'une VM ?**
Bouton **Console web** dans l'en-tête du détail : ouvre la console dans l'UI PVE (nouvel onglet). Indisponible en mode démo.

**Le Monitor est vide ou affiche « données insuffisantes » ?**
Le nœud est trop récent, hors ligne, InfluxDB est KO, ou le nœud n'a pas l'agent Telegraf. Les deux sources (historique PVE et agent hôte) sont indépendantes : si l'une est vide, l'autre reste affichée avec son propre état vide.

**Puis-je déplacer les cartes du Résumé ou du Monitor ?**
Oui — glisser-déposer, redimensionner, retirer (→ **bibliothèque**), réinsérer, **Réinitialiser**. Le layout est sauvegardé par compte, par VM et par nœud.

**Comment revenir à une version antérieure du module ?**
L'admin active la version exposée dans **Administration → Versions** ; en attendant, les versions précédentes restent accessibles via `?v=vm-view_v4` ou `?v=vm-view_v3` dans l'URL.
