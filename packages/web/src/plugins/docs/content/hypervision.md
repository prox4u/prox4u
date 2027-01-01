# Vue d'ensemble

Donne une **vue en temps réel de tout le parc** (tous les clusters Proxmox) et permet de descendre jusqu'au **cluster** puis au **nœud**.

- **Qui s'en sert** : la DSI / l'admin qui veut une vue globale du parc, et le **NOC** qui surveille en continu les clusters, nœuds et VMs.
- **Ce que ça fait** : Prox4u agrège tous les endpoints Proxmox en une seule vue temps réel — ressources, Health Score, PRA (bascule N-1), surallocation, alertes — puis permet de descendre dans le détail d'un cluster et d'un nœud.

---

## Comment s'en servir

### 1. Ouvrir la vue d'ensemble

1. Cliquez sur **Vue d'ensemble** dans le menu de gauche (1ʳᵉ entrée).
2. La page affiche **tout le parc, multi-clusters** :
   - les **graphiques ressources** (CPU, RAM, disque — 7 jours) avec un **sélecteur de cluster** (« Tous les clusters » ou un cluster précis) ;
   - les **cartes KPI** (nœuds, CPU/RAM, stockage, VMs & conteneurs) — la carte VMs affiche un compteur **rouge** si des VMs n'ont pas d'**agent PVE** ;
   - la matrice **Nœuds — tous les clusters** (groupes **repliables par cluster** avec en-tête agrégé, tri par colonne, recherche de nœud, filtre « alertes / hors ligne » — état, CPU, RAM, disque, VMs, tendance 7 j ; voir §7) ;
   - la carte **Système — par nœud** (charge, I/O wait, swap, uptime) ;
   - le widget **Températures — par nœud** (max capteurs + max disques) ;
   - le widget **PRA global** (bascule cross-clusters) ;
   - le widget **InfluxDB 3 Core** (santé de la base de métriques) ;
   - les **cartes endpoints** (score de santé + état) et le **tableau endpoints** (état, nœuds, VMs, usages, surallocation, risque, score d'audit) ;
   - les **alertes** (les critiques d'abord).
3. Le **sous-menu Proxmox** (chevron sous « Vue d'ensemble ») liste tous les endpoints et nœuds — accès direct aux détails.

![Vue d'ensemble multi-clusters](/screenshots/overview.png)

### 2. Ouvrir le détail d'un endpoint (cluster)

1. Cliquez sur une **carte endpoint** ou une ligne du **tableau** (ou le sous-menu Proxmox).
2. La page affiche le **dashboard du cluster** (17 blocs) :
   - graphiques ressources 7 jours + KPIs avec sparklines ;
   - jauge **Health Score** (avec pénalités — dont la pénalité « Backup » optionnelle, désactivée par défaut : VMs **en marche** sans aucun backup −20, ou dont le backup dépasse le seuil de fraîcheur −10 ; les VMs arrêtées ne comptent pas ; configurable dans l'onglet Administration « Health Score ») ;
   - **PRA N-1** (bascule intra-cluster) ;
   - **capacity planning** (CPU/RAM/disque, avec projection) ;
   - **stockage**, **réseau** (trafic cluster), **top consommateurs** (VMs + pools) ;
   - **surallocation** (ratios + risque dynamique) ;
   - **tableau des nœuds** (lien vers le détail nœud) ;
   - **score de configuration** (audit) ;
   - **métriques du cluster** (CPU / RAM / réseau, une métrique à la fois, export CSV).
3. L'en-tête porte des **badges** d'état du cluster :
   - **Quorum** : vert « Quorum x/y » ou rouge « Quorum perdu » ;
   - **Qdevice** : 🟢 en ligne / 🔴 hors ligne ;
   - **Failover** : « API via … (nœud endpoint injoignable) » si Prox4u a basculé sur un autre nœud.

![Détail endpoint — dashboard du cluster](/screenshots/endpoint-detail.png)

![Quorum perdu + failover API](/screenshots/quorum-lost-failover.png)

### 3. Ouvrir le détail d'un nœud

1. Depuis la page cluster, cliquez sur un nœud dans le **tableau des nœuds** (ou la matrice « Nœuds — tous les clusters », ou le sous-menu).
2. La page affiche :
   - l'en-tête : nom du nœud, badge **en ligne / hors ligne**, badges de surallocation CPU/RAM, IP · version PVE · uptime ;
   - les **4 cartes KPI** (CPU, RAM, disque = disque système, charge) ;
   - la carte **Détails hôte** (identification + matériel CPU/DMI) ;
   - la carte **Capacité et utilisation** (barres utilisé vs capacité) ;
   - la **table des VMs** (vmid, nom, KVM/LXC, état, CPU, RAM) ;
   - les **graphiques du Monitor nœud** (système, CPU par cœur, I/O par disque, réseau par interface, températures, SMART, ZFS ARC, charge, swap).

![Détail nœud](/screenshots/node-detail.png)

### 3 bis. Santé Ceph — plusieurs clusters (v6 / API v2)

Le widget **Ceph** de la page cluster (et les OSD locaux de la page nœud) lit l’API v2 :

- chaque cluster Ceph est identifiable par son **FSID** (`cluster_id`) ; lorsque plusieurs FSID sont présents, choisissez explicitement le cluster — aucune moyenne ou aucun premier cluster n’est choisi arbitrairement ;
- les collecteurs et les hôtes OSD (`collector_node`, champ stable `osd_host_name` ; ancien tag `osd_host` encore lu) restent distingués ; les données absentes, ambiguës ou obsolètes affichent **unknown / —**, jamais un faux OK ;
- l’historique est isolé par FSID et par pool ; une erreur de shard ou une collecte incomplète est signalée et ne permet pas de conclure à un OK global ;
- le repli legacy exige un mapping endpoint ↔ nœuds unique et non vide ; une ancienne mesure `ceph_*_v2` hors fenêtre bloque ce repli. Un `HEALTH_OK` avec compteurs absents, nuls, incohérents ou accompagné de checks devient **unknown**.

> **Déploiement manuel obligatoire — ne pas déployer le collecteur seul.** Le script v2 n’émet que les mesures `ceph_*_v2`, tandis que les routes et widgets legacy lisent encore `ceph_*`. Mettez d’abord à jour le serveur et le web v6, puis copiez `deploiement/60-telegraf-nodes.sh` depuis la **console du nœud** (aucun SSH), sauvegardez la configuration, définissez `TELEGRAF_INFLUX_TOKEN`, lancez `--dry-run`, puis exécutez en root sur un **nœud pilote**. `PROX4U_ENDPOINT_ID` reste optionnel : en PROD, le serveur utilise le mapping endpoint/nœuds de la topologie et refuse les lignes ambiguës. Le pilote, le canari et le rollback restent à valider. Aucune commande d’administration Ceph, aucun exportateur MGR et aucun DROP/DELETE InfluxDB.

### 4. Personnaliser la disposition

1. Sur les pages vue d'ensemble, cluster et nœud, chaque bloc est un **widget** que vous pouvez **déplacer** et **redimensionner** (glisser l'en-tête).
2. Cliquez sur **Bibliothèque** pour ajouter ou retirer des widgets, et sur **Réinitialiser** (avec confirmation) pour revenir à la disposition par défaut.
3. La disposition est **sauvegardée par compte et par page** — chaque utilisateur a sa propre vue. La version courante est **v6** ; **v5 reste conservée pour le rollback**. Les dispositions v6 utilisent leurs propres clés (`overviewV6`, `endpointViewV6`, `nodePageV6`), initialisées une fois depuis v5 puis indépendantes : retour à v5 sans écraser la disposition v6.
4. **Dispositions prêtes à l'emploi** : la barre d'outils porte deux boutons — **Dispo. DSI** (KPIs, PRA, backup, coûts, audit) et **Dispo. Exploitation** (alertes, carte de chaleur, tâches, backups nuit, derniers événements, dérive). Un clic (avec confirmation) remplace la disposition courante par le modèle ; vous pouvez ensuite tout déplacer/supprimer — **c'est votre disposition qui persiste**.

**Réglages par carte (version 6)** : dans la vue d'ensemble (version 6), l'**en-tête de la page** porte un **sélecteur de cluster** qui pilote les 3 graphiques CPU, RAM et disque **à la fois** ; chacun de ces graphiques a **aussi son propre sélecteur de cluster et son échelle de temps** (5 min → tout) dans l'en-tête de sa carte, pour un réglage fin **indépendant et sauvegardé par compte** (conservé au rechargement et après reconnexion). Si les 3 graphiques ont des clusters différents, le sélecteur de l'en-tête affiche « Personnalisé par graphique » — choisissez une valeur pour les resynchroniser. Un widget retiré **revient avec ses réglages** quand vous le ré-ajoutez. La bibliothèque est **groupée par famille** (Ressources, KPIs, Nœuds, PRA, Sécurité, Modules, Endpoints). Au-delà de 6 clusters, les cartes endpoint passent en bibliothèque par défaut (ré-ajoutables une par une).

**Widgets « parc entier » (plan 62)** : cinq cartes supplémentaires lisent les données du **snapshot WebSocket** ou une API légère, et suivent le périmètre global :

- **Top consommateurs (CPU / RAM)** — 10 VMs les plus gourmandes + pools agrégés (snapshot WS, zéro API) ;
- **Audit / best-practices** — score de configuration par cluster + pire constat, clic vers la page Audit (widget gâté par le module `audit`) ;
- **Coûts & énergie** — coût du mois (30 j glissants), kWh et CO₂ par cluster, clic vers la page Coûts (module `costs`) ;
- **Derniers événements** — 10 derniers événements d'exploitation (24 h : tâches, alarmes, nœuds, what-if), clic vers la Timeline (module `timeline`) ;
- **Versions PVE** — homogénéité des versions PVE par cluster (hétérogène = risque de migration croisée).

Un widget dont le **module cible n'est pas autorisé** pour votre compte **n'apparaît pas** dans la bibliothèque (filtre de droits).

### 5. Périmètre global (clusters / site / environnement)

1. La **barre de périmètre** de la vue d'ensemble (version 6) filtre **tous les widgets** par périmètre physique : **clusters** (multi-sélection), **site**, **environnement** (déclaré par cluster dans `clusters.json` → `env`).
2. Le périmètre est **partageable** : il voyage dans l'URL de la page (`?scope=…`) — envoyez le lien, votre collègue voit la même vue. Le **dernier périmètre est mémorisé** par compte.
3. Deux cartes l'accompagnent : **Situation physique** (site → bâtiment → salle par cluster, issue de la topologie déclarée ; les nœuds non déclarés vont au bucket « non mappés ») et **VMs par tag** (compteurs par tag PVE sur le périmètre — les tags n'existent qu'au niveau VM ; la vue filtrante reste l'inventaire).
4. **PRA** : quand le périmètre se réduit à un seul cluster, la carte PRA affiche le **PRA de ce cluster** ; sinon elle affiche le PRA du **parc entier** (un badge indique l'origine).
5. Rien n'est supprimé par le filtrage : le sélecteur de cluster de l'en-tête (réglage fin par graphique) et le PRA « parc entier » sont conservés ; effacer le périmètre revient à l'affichage d'origine.

### 6. Hiérarchie physique (cluster → site → bâtiment → salle → nœud)

Quand la **topologie** est déclarée (`clusters.json` → `topology`, avec `site` / `batiment` / `salle` par nœud), la hiérarchie physique est visualisée de **trois façons** complémentaires (mêmes données, trois rendus) :

1. **Carte des sites** (vue d'ensemble) : **un bloc séparé par cluster**, puis site → bâtiment → **salle (une boîte contenant le(s) nœud(s))**. Chaque niveau porte sa **pastille de santé**, ses **comptes en ligne** et son **badge PRA** (absorption) ; les tuiles de nœud sont cliquables vers la page du nœud. Les sites/bâtiments **partagés entre plusieurs clusters** sont signalés (badge « Partagé » + ligne de synthèse — risque corrélé).
2. **Schéma du cluster** (page détail d'un cluster) : **diagramme arborescent** cluster → site → bâtiment → salle → nœud avec connecteurs, enrichi des mêmes métriques (santé, comptes, absorption PRA). Pratique pour lire la structure d'**un seul** cluster.
3. **Arborescence topologique** (magasin des graphiques) : **explorateur repliable** avec indentation renforcée par niveau — à **ajouter depuis la « Bibliothèque »** en haut de page si vous le souhaitez (il n'est pas dans la grille par défaut).

Les **nœuds non déclarés** dans la topologie vont au bucket « non mappés » (filet de sécurité PRA). Sans topologie déclarée, la carte des sites retombe sur les sites du fichier `sites.json` (comportement historique).

### 7. Matrice des nœuds (groupes repliables, tri, recherche)

La matrice **Nœuds — tous les clusters** (vue d'ensemble) est organisée en **groupes
repliables par cluster** :

1. **En-tête de groupe** : pastille de santé (pire sévérité du cluster), nom du cluster,
   **nœuds en ligne / total**, **CPU et RAM moyens** (des nœuds en ligne), et **badge
   d'alertes** (nombre de nœuds en alerte ou hors ligne). Cliquez sur l'en-tête pour
   **replier / déplier** le groupe.
2. **Tri par colonne** : cliquez sur un en-tête (Nœuds, État, CPU, RAM, Disque, VMs) pour
   trier **à l'intérieur de chaque groupe** — les clusters restent séparés (pas
   d'aplati global). Premier clic : nom de A à Z, ou « problèmes / plus chargés d'abord »
   pour les colonnes d'usage et d'état ; re-cliquez pour inverser. Le tri est **mémorisé**.
3. **Recherche** : le champ « Rechercher un nœud… » filtre les lignes par nom (non
   mémorisé — c'est un filtre d'écran).
4. **Filtre « Alertes / hors ligne »** : le bouton ne montre plus que les nœuds en alerte
   (sévérité autre que « ok ») ou hors ligne. Le filtre est **mémorisé** par compte.
5. Les **groupes repliés** le restent après rechargement de la page (mémorisés par
   compte, comme le tri et le filtre).
6. Chaque ligne conserve la colonne **Cluster** et mène, par clic sur le nœud, à la
   **page du nœud** ; les cellules % sont teintées selon les seuils d'usage
   (`overcommit.json`), et la colonne « Tendance 7 j » affiche les sparklines CPU/RAM.

### 8. Carte de chaleur des nœuds

La carte **Carte de chaleur des nœuds** (vue d'ensemble, widget distinct de la matrice)
donne une vue « d'un coup d'œil » du parc :

1. **Une tuile par nœud**, groupée par **cluster** (chaque section porte sa pastille de
   santé, le nom du cluster et ses comptes en ligne). La **teinte** de la tuile = la
   **pire sévérité** du nœud : hors ligne → rouge ; en **maintenance** → orange (avec une
   clé à molette) ; sinon le pire des seuils d'usage CPU / RAM / disque.
2. **Métrique affichée au choix** (CPU / RAM / disque) via le sélecteur en tête de carte —
   votre choix est **mémorisé** par compte.
3. **Survol** d'une tuile = détail complet (état, maintenance, CPU/RAM/disque, VMs) ;
   **clic** = page du nœud.
4. Pensé pour les parcs volumineux : tuiles fixes compactes, défilement interne — lisible
   à 100+ nœuds sans géographie ni mise en page fragile.

La carte s'ajoute à la grille par défaut **sans rien remplacer** : la matrice et les cartes
endpoint conservent leur comportement habituel ; elle se retire / se ré-ajoute comme
n'importe quel widget.

### 9. Alertes groupées par cluster

La carte **Alertes** (vue d'ensemble) organise les alertes du parc **par cluster** :

1. **Une section repliable par cluster** porteur d'alertes : pastille de santé, nom du
   cluster et **compteurs** (badges `N` critiques / `N` avertissements). Cliquez sur
   l'en-tête pour replier / déplier ; l'état est **mémorisé**.
2. **Filtre sévérité** : segment « Toutes (N) / Critiques (N) / Avertissements (N) » — les
   compteurs donnent le décompte du périmètre ; le filtre est mémorisé.
3. **Filtre cluster** : sélecteur « Tous les clusters » + clusters du périmètre ; mémorisé.
4. **Limite d'affichage** : 5 alertes max par section ; au-delà, le lien « **Voir tout
   (N) — timeline** » ouvre la page **timeline** (historique détaillé).
5. Ordre : **critiques d'abord**, puis avertissements ; à sévérité égale, tri par
   **récence** (plus récent d'abord — `firstSeenAt`, cycle de vie poller, plan 71).
   Limite assumée : cet état est **en mémoire** — un redémarrage du serveur fait
   réapparaître les alertes « fraîches » (les chroniques redeviennent récentes).
6. Le rendu d'une alerte (icône + message traduit) est conservé ; en l'absence d'alerte,
   le bandeau « aucune alerte » habituel s'affiche.

### 10. Table des endpoints (tri + agrégat)

Le **tableau endpoints** (vue d'ensemble) se trie et s'agrège :

1. **Tri par colonne** : cliquez sur un en-tête (Proxmox, État, Nœuds, VMs, CPU, RAM,
   Disque, surallocation CPU/RAM/Disque, Risque, Health Score, Audit) pour trier —
   premier clic : A→Z pour le nom, « problèmes / plus chargés d'abord » pour les
   colonnes d'état et d'usage ; re-cliquez pour inverser. Les valeurs manquantes
   (endpoint en panne ou sans données) restent **toujours en bas**, quel que soit le sens.
2. Le tri choisi est **mémorisé** par compte (comme les autres réglages de cartes).
3. **Ligne d'agrégat en pied** : sur toute la page (indépendante du tri) — compte de
   clusters, **sommes** des nœuds en ligne/total et des VMs en marche/total, **moyennes**
   CPU/RAM/disque et des ratios de surallocation, **pire risque** du périmètre et moyennes
   Health Score / Audit.
4. La colonne **« Backup »** (couverture % par cluster — guests ayant au moins un
   fichier de backup) a été ajoutée (plan 27) : visible par défaut, masquable via le
   bouton « Colonne Backup » (réglage mémorisé par carte). Elle n'est pas triable
   (donnée asynchrone — les 13 autres colonnes le restent).

---

### 11. Volet Backup (couverture, clusters, PBS)

La vue d'ensemble dispose d'un **volet Backup** — 4 cartes, toutes déplaçables /
retirables / mémorisées :

1. **Backups — parc** (KPI) : couverture globale (sauvegardées / total, **templates
   exclus**), VMs sans backup, VMs plus vieilles que le seuil, jobs en échec. Un
   **bandeau rouge** s'affiche quand une VM **démarrée** n'a aucun backup. Le seuil
   d'ancienneté se règle dans l'en-tête de la carte (défaut 48 h — même seuil que la
   page Backups).
2. **Backups par cluster** : une ligne par cluster — couverture (barre + %), VMs sans
   backup, plus vieux backup (rouge au-delà du seuil), dernier échec, date de
   collecte. Un cluster indisponible affiche un badge d'erreur (aucun chiffre
   inventé). Clic sur un cluster → page Backups de ce cluster. Colonnes triables
   (ordre mémorisé).
3. **PBS — datastores** (en bibliothèque par défaut) : une ligne par serveur×datastore
   PBS — usage (barre + %), saturation estimée (prévision PBS), échecs de maintenance
   (jobs prune/sync/verify + garbage collection — décomposition au survol), mode
   maintenance, erreur de collecte.
4. **Backups — dernières 24 h** (en bibliothèque par défaut) : tâches vzdump des
   dernières 24 h — réussis / échoués / en cours + liste des échecs (VM, cluster,
   nœud, message). **Aucun appel en plus** : il consomme les tâches PVE déjà chargées.

**Colonnes nouvelles sur les cartes existantes** (visibles par défaut, masquables via
le bouton « Colonne Backup » — chaque carte a son propre réglage) :
- **Matrice des nœuds** : colonne « Sans backup » (guests du nœud sans aucun fichier
  de backup — orange au-delà de 0) ;
- **Table des endpoints** : colonne « Backup » (couverture % par cluster).

**Données** : collectées toutes les 5 min depuis le module Backups (même source que la
page /backups — chiffres identiques pour un même cluster). En cas d'échec de collecte,
les cartes affichent « — » et un message (jamais de chiffre inventé). PBS n'est pas
scopé par cluster (serveurs indépendants de Proxmox).

---

### 12. Carte Résilience (OVW-D)

La carte **Résilience** (vue d'ensemble, bibliothèque — famille « PRA ») agrège, **par
cluster du périmètre**, trois signaux de résilience :

1. **N+1 capacitaire** — « le cluster survit-il à la perte de son plus gros nœud ? »
   verdict ✓/✗ calculé par **allocation** (vCPU / RAM alloués vs capacité libre des
   autres nœuds en ligne). Calculé depuis le snapshot temps réel (**zéro appel API**).
   Badge en en-tête de carte = pire verdict du périmètre.
2. **Top SPOF — panne de nœud** — pire élément du classement What-if (nœud + VMs en
   marche perdues + score). Source : `/api/whatif/spof` (cache serveur 5 min).
3. **RTO/RPO par site** — RPO max, VMs à risque / sans RPO, badges de catégorie RTO
   (bascule / redémarrage / reprise manuelle) — même modèle que la section
   « Résilience RTO/RPO » de la page What-if. Source : `/api/whatif/resilience`
   (cache 15 min).

Le lien « Analyser dans What-if » mène vers la page What-if (scénario panne de nœud).

**Ajoutez la carte depuis la bibliothèque** (famille « PRA ») — elle n'est pas dans la
grille par défaut. Ses données ne se chargent **que si la carte est ajoutée** (rafraîchi
toutes les 5 min, suspendu onglet caché). En cas d'échec : « — » par bloc (jamais de
chiffre inventé).

**Limites** : le N+1 est capacitaire par **allocation** (pas l'usage live — un nœud à
10 % de CPU mais sur-alloué peut comunque être ✗) ; les nœuds hors ligne sont exclus
(ils n'hébergent rien) ; le SPOF = scénario panne de nœud uniquement (autres scénarios :
page What-if) ; le RTO est une **catégorie** (pas de minutes inventées) ; moins de 2
nœuds en ligne ou capacité inconnue → « données insuffisantes ».

---

## Ce qui se passe en fond

- **Temps réel (WebSocket)** : le serveur pousse un snapshot du parc **toutes les 5 s** — KPIs, état des nœuds, VMs, alertes, Health Score, quorum, Qdevice, score d'audit, PRA global, santé InfluxDB. Aucun rafraîchissement manuel.
- **Données lourdes (5 min)** : le capacity planning, les tendances et le risque dynamique sont rechargés au montage de la page puis **toutes les 5 min**.
- **Poller** : collecte en continu les données Proxmox (nœuds, VMs, stockage, cluster), les écrit dans **InfluxDB**, et calcule à chaque tick le Health Score, le PRA, le score d'audit et les alertes.
- **Quorum** : lu depuis `quorate` (PVE 9) ; s'il est perdu → Health Score −25 + alerte critique.
- **Qdevice** : état lu depuis corosync (agent Telegraf), repli par déduction API ; s'il est hors ligne → Health Score −10 + alerte warning.
- **Failover** : si le nœud endpoint est injoignable, Prox4u bascule automatiquement sur un autre nœud du cluster (badge « API via … »).
- **Capteurs / températures** : lus depuis l'agent **Telegraf** des nœuds (SMART, chips, ZFS ARC, unités systemd), cache serveur 1 min.

| Événement | Quand | Détail |
|---|---|---|
| Push snapshot (WS) | toutes les 5 s | KPIs, état, alertes, Health Score, quorum, Qdevice, audit, PRA global, InfluxDB |
| Rechargement données lourdes | au montage + toutes les 5 min | capacity planning, tendances, risque dynamique |
| Tick poller | continu | collecte Proxmox → InfluxDB + calcul scores/alertes |
| Rafraîchissement capteurs | 60 s (cache 1 min) | agent Telegraf (SMART, chips, ZFS ARC) |
| Ping InfluxDB | 60 s | santé de la base de métriques (ne bloque jamais le tick) |

---

## Configuration (récap)

| Paramètre | Où | Défaut |
|---|---|---|
| Disposition des pages (vue d'ensemble / cluster / nœud) | par user, sauvegardée automatiquement | disposition par défaut |
| Version du module | « Mon profil → Modules » | **v6** (canonique ; v5 conservée pour rollback) |
| Seuils de surallocation / d'usage | `overcommit.json` (hot-reload) | intégrés (si absent) |
| Seuils d'audit | `audit.json` (hot-reload) | intégrés (si absent) |
| Health Score — pénalité « Backup » | `health.json` (hot-reload) — onglet Administration « Health Score » | **désactivée par défaut** |

---

## Limites connues

- **Trous de données** : quand un nœud est éteint, ses données manquent (attendu, pas un défaut du pipeline).
- **Courbe disque** : s'accumule depuis le 1ᵉʳ tick — 7 jours pour une vue complète.
- **Réseau nœud (PVE ≥ 9)** : Proxmox ne renvoie plus le trafic par nœud ; la courbe est la somme des VMs en marche.
- **PRA global** : seulement si les nœuds sont répartis sur **≥ 2 sites** ; exige un **stockage ISO** d'un site à l'autre (prérequis documenté, pas de flag de config).
- **Widgets gâtés par module** (Audit, Coûts, Timeline) : visibles seulement si l'utilisateur a le module cible dans « Mon profil → Modules » — sinon la carte n'apparaît pas dans la bibliothèque.
- **Timeframe 30 jours** : exige InfluxDB démarré avec `--query-file-limit=10000`.

---

## FAQ / dépannage

**La disposition n'est plus comme je veux ?**
Cliquez sur **Réinitialiser** (avec confirmation) pour revenir à la disposition par défaut. La disposition est sauvegardée par compte et par page.

**Un badge rouge « Quorum perdu » s'affiche ?**
Le cluster a perdu son quorum (majorité de nœuds hors ligne) → Health Score −25 + alerte critique. Sur un cluster avec Qdevice, la perte d'un seul nœud ne perd pas le quorum (le Qdevice le maintient).

**Un badge rouge « Qdevice hors ligne » s'affiche ?**
Le Qdevice (corosync) est hors ligne — le quorum n'est plus protégé si un nœud tombe. Health Score −10 + alerte warning. Pas d'incident immédiat tant que le quorum tient.

![Badge Qdevice en ligne](/screenshots/qdevice-online-badge.png)

**Une pénalité « VM(s) en marche sans aucun backup » apparaît dans le Health Score ?**
La pénalité « Backup » est **désactivée par défaut** — elle s'active dans l'onglet Administration « Health Score ». Quand active, elle retire des points aux VMs **EN MARCHE** : sans aucun fichier de backup (−20 par défaut), ou dont le backup dépasse le seuil de fraîcheur (−10 par défaut, 48 h par défaut). Les VMs arrêtées ne comptent pas (pas de risque RPO tant qu'elles sont éteintes) ; si les données de backup ne peuvent pas être collectées, aucune pénalité n'est appliquée. Réglages dans `health.json` (hot-reload — les seuils/pénalités existants ne sont pas touchés).

**Un badge « API via … » s'affiche ?**
Le nœud endpoint est injoignable ; Prox4u a basculé automatiquement sur un autre nœud du cluster. Le badge disparaît dès que le nœud endpoint est de retour.

**Le compteur « N VMs sans agent PVE » est rouge ?**
Des VMs QEMU en cours n'ont pas l'agent invité (QGA) actif (critique). Vérifiez ces VMs dans l'inventaire.

**Le sélecteur de cluster ne change pas les KPIs ?**
Par design : le sélecteur (dans la vue d'ensemble version 6, il vit **dans l'en-tête de chaque graphique** CPU/RAM/disque — plus de sélecteur partagé en haut de page) ne pilote que ce graphique : courbes, valeur courante et ligne d'allocation. Les KPIs restent agrégés sur tous les clusters.

**Les réglages d'un graphique (cluster, échelle de temps) sont-ils conservés ?**
Oui — dans la vue d'ensemble version 6, chaque graphique a ses réglages **sauvegardés par compte** : rechargement de page, reconnexion, changement d'ordinateur : ils suivent votre compte. Un widget retiré puis ré-ajouté retrouve ses réglages. En revanche **« Réinitialiser » efface la page entière** (disposition ET réglages des cartes de cette page — les autres pages ne sont pas touchées).

**La courbe disque est vide ou partielle ?**
Elle s'accumule depuis le 1ᵉʳ tick — 7 jours pour une vue complète. Les trous correspondent aux nœuds éteints.
