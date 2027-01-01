# Topologie réseau

Schéma de câblage **auto-découvert** depuis l'API Proxmox (switches → nœuds → ponts → segments VLAN → VMs) et **inventaire** des réseaux et des VMs qui les utilisent.

- **Qui s'en sert** : le manager / DSI en **hypervision réseau** — qui est branché où, ce qui tombe si un élément tombe, et l'impact sur les VMs.
- **Ce que ça fait** : Prox4u lit la configuration réseau de tous vos nœuds Proxmox (NICs, ponts, VLANs, branchements VM) et la dessine sous forme de schéma interactif. Vous pouvez y simuler un incident (switch, VLAN, pont, NIC, nœud, site) et voir immédiatement quelles VMs sont perdues ou dégradées.

---

## Comment s'en servir

### 1. Ouvrir la page et lire le schéma

1. Ouvrez **Topologie réseau** dans le menu (route `/topology`).
2. En haut, choisissez la **vue** : **Tous les serveurs** (vue agrégée, inventaire seul) ou un **endpoint** précis (cluster Proxmox).
3. Le schéma s'affiche en **chaîne physique verticale** : **switch externe** ↔ **nœuds Proxmox** ↔ [**bonds**] / [**switchs internes Proxmox**] ↔ **ponts** (Linux ou Open vSwitch) ↔ [**segments VLAN**] ↔ **VMs / conteneurs**. Chaque maillon reflète la réalité : les **NICs** du nœud se branchent sur le(x) switch(x) externe(s) qu'il alimente (l'arête switch→nœud porte en libellé les NICs branchées sur ce switch) ; les ponts sont portés par le nœud (l'arête nœud→pont porte les ports du pont et naît du **chip NIC** qui le porte — correspondance par nom : port `nic2` → chip `nic2` ; l'arête nœud→bond naît du chip de son premier esclave NIC) ; les bonds se situent entre le nœud et le pont ; les réseaux sans NIC (ex. `nfs`) sont des **switchs internes Proxmox** — rangée dédiée sous les nœuds, reliés au nœud qui les héberge. Les **NICs** apparaissent en chips avec leur état **UP / DOWN / inconnu**.
4. La **légende** sous le schéma explique les éléments : switch externe (inféré), nœud, bond (LACP), switch interne Proxmox (icône bouclier), pont, segment, état des NICs (UP / DOWN / inconnu), VM en marche / arrêtée.
5. Le bouton **Actualiser** recharge la topologie (le serveur met en cache 5 minutes par endpoint).
6. Après avoir déplacé des éléments à la souris, **Réinitialiser le layout** remet le schéma en ordre.

![Topologie réseau — schéma auto-découvert](/screenshots/network-topology.png)

### 2. Rechercher et filtrer

- **Recherche unifiée** (champ en haut) : tapez un réseau, un VLAN, une IP, une VM, un `vmid`… — l'inventaire **et** le schéma sont restreints aux résultats.
- **Réseau** (déroulé) : sélectionnez un segment exact (pont + VLAN) — le schéma ne montre que ce segment et la ligne d'inventaire correspondante se déplie automatiquement.
- **Filtrer par…** (multi-sélection) : **VLANs**, **Ponts**, **NICs physiques**.
- Si plusieurs filtres sont actifs, le plus spécifique gagne : réseau sélectionné > recherche > multi-sélection. Dans la multi-sélection, les valeurs d’une même dimension sont combinées en **OU**, les dimensions VLAN/pont/NIC en **ET** ; la recherche conserve les couples **pont + VLAN exacts**.
- Un paramètre `net` présent mais vide ou invalide donne aussi **aucune correspondance** dans le schéma et l’inventaire ; seul un paramètre absent signifie « tous les réseaux ».
- Les filtres sont partagés dans l’URL au format JSON (par exemple `filter=["v:10","b:vmbr0"]`). Les anciennes URLs `filter=v:10,b:vmbr0` restent lisibles. Un filtre présent mais vide ou invalide ne réaffiche pas toutes les VMs : il indique **aucune correspondance**.
- Si l’endpoint demandé est introuvable ou indisponible, la page le signale explicitement au lieu d’afficher une autre topologie. Les erreurs de collecte sont affichées dans un bandeau ; quand un cache périmé est utilisé, il est marqué **cache périmé**.

### 3. Consulter l'inventaire réseaux → VMs

Le tableau au-dessus du schéma liste **une ligne par réseau** (segment pont + VLAN) avec :

- **Type** : Interne Proxmox ou Externe ;
- **Sous-réseau**, **Nœuds** hébergeant réellement des VMs du réseau (le **nom du cluster** s'affiche si le réseau couvre tous les serveurs), **VMs** (en marche / arrêtées), **Trafic** ;
- **État** : Nominal / Dégradé / Hors service / Inconnu ;
- **Impact si ça tombe** : combien de VMs seraient perdues ou dégradées.

Cliquez sur une ligne pour la **déplier** et voir les VMs qui utilisent le réseau (interface, `MAC`, `IP`) — les lignes dépliables sont aussi **accessibles au clavier** (navigation + Entrée/Espace, état annoncé via `aria-expanded`). Le clic sur un **nom de VM** l'ouvre directement dans la **Vue VM**. Le bouton **Export CSV** exporte la vue courante : une ligne par interface VM sur un réseau (serveur, réseau, VLAN, type, sous-réseau, nœud, `vmid`, VM, interface, IP, `MAC`, état) — fichier `inventaire-reseaux-<date>.csv`.

Les colonnes **Réseau**, **Type**, **VMs**, **Trafic**, **État** et **Impact si ça tombe** (plus **Cluster/Serveur** en vue « Tous les serveurs ») sont **triabelles** : cliquez sur l'en-tête (ou Tab + Entrée — état annoncé via `aria-sort`) ; un second clic inverse l'ordre. Le tri s'applique aussi à l'export CSV (la vue affichée est exportée).

### 4. Simuler un incident réseau

1. Dans le déroulé **Incident réseau**, choisissez l'élément qui « tombe » : **Switch**, **VLAN**, **Pont**, **NIC physique**, **Bond** ou **Nœud**.
2. Le schéma surbrille l'élément et son voisinage, et un panneau récapitule :
   - **VMs impactées (hors service)** — elles perdent toutes leurs interfaces ;
   - **VMs dégradées** — elles en perdent une mais en conservent d'autres.
3. Le bouton **Exporter l'impact** (panneau d'analyse) télécharge la preuve « si X tombe → ces VMs » en CSV : effet (impactée / dégradée), `vmid`, VM, nœud, état et **interfaces perdues** par VM — fichier `impact-reseau-<date>.csv`.
4. Le clic sur n'importe quel élément du schéma affiche aussi ses détails, dont « VMs impactées si ça tombe ».

En dessous du schéma, l'encart **Points de défaillance uniques** classe les éléments par **rayon de souffle** — VMs **en marche** perdues si l'élément tombe (top 5) — et un clic sélectionne l'incident correspondant. Un lien mène vers le module **What-if / SPOF** pour l'analyse complète (criticité par VM, tous les éléments).

### 5. Simuler un PRA N-1 (chute d'un site)

1. Dans le déroulé **Simulation PRA N-1**, choisissez un **site** (désactivé si l'endpoint n'a qu'un seul site).
2. Les nœuds du site simulé sont surbrillés dans le schéma, et une bannière indique :
   - **bascule impossible** — capacité insuffisante ailleurs (rouge) ;
   - **X VMs à basculer — capacité libre des autres sites utilisée à Y %** (orange).

### 6bis. Export image, diff quotidien et chemin VM↔VM (plan 61)

- **Export du schéma** : boutons **PNG / SVG** en surimpression du graphe (`fitView` avant capture) — documentation/audit ;
- **« Ce qui a changé depuis hier »** : diff PUR entre le dernier instantané quotidien et la veille (VLAN ±, pont ±, VM déplacée de pont, NIC DOWN/UP) — persistance quotidienne bornée **30 j** (`data/topology-history/`, worker serveur) ; silencieux sans changement ou si l’historique est insuffisant (404), mais les autres erreurs de chargement sont affichées ;
- **« Chemin VM ↔ VM »** : verdict **L2 définitif** (même pont + VLAN + nœud) ou **L3 supposé** (même sous-réseau — routage non visible par l'API PVE, jamais sur-promis) ; sinon « aucun chemin connu ».

### 6. Consulter les détails d'un élément

Le clic sur un élément du schéma ouvre le panneau **Détails** :

- **Switch** (inféré) : sous-réseau, nœuds connectés, impact ;
- **Nœud** : état, IP, NICs physiques (avec état UP/DOWN/inconnu), bonds, ponts ;
- **Bond** : état (UP/DOWN), NICs esclaves (avec leur état), ponts qui l'utilisent, VMs concernées, impact ;
- **Pont** : IP, sous-réseau, passerelle, ports, VMs branchées, impact ;
- **Segment** : pont, VLAN (ou natif), VMs ;
- **VM** : état, nœud, table des interfaces — le clic sur une interface donne ses détails (pont, VLAN, `MAC`, `IP`, trafic) et son impact : **VM coupée** si c'est sa seule interface, **VM dégradée** sinon. Au-delà de 10 interfaces, la table démarre **repliée** (bouton compteur pour la déplier). Si la lecture de la configuration ou des IPs live est incomplète, un avertissement **Lecture réseau incomplète** accompagne le détail au lieu d’un faux état sain.

---

## Ce qui se passe en fond

- **Source** : API Proxmox (lecture seule) — NICs, ponts, VLANs et branchements VM (parsing de `bridge=` des interfaces de la configuration VM).
- **Réseaux internes vs externes** : un réseau qui ne repose sur **aucune carte réseau** (sur aucun nœud) est un **réseau interne** — rendu en **switch interne Proxmox** (boîte de switch virtuel + icône bouclier) sur une **rangée dédiée sous les nœuds**, relié au nœud qui l'héberge, **sans switch inféré**. Un pont porté par une NIC sur au moins un nœud conserve son switch inféré (cas mixte : pont sans NIC sur un nœud mais NIC ailleurs = switch conservé).
- **État des NICs** : le champ `active` de Proxmox (UP/DOWN) est affiché en chips sur le nœud et dans ses détails ; état **inconnu = gris** (jamais de faux vert/rouge).
- **Open vSwitch (OVS)** : les nœuds configurés en OVS sont pris en charge — ponts OVS (`vmbr0`), bonds OVS et ports internes OVS sont reconnus et dessinés dans le schéma comme dans l'inventaire. L'adresse IP de gestion d'un pont OVS vit sur un port interne enfant : Prox4u la rapporte automatiquement sur le pont.
- **Cache serveur** : la topologie est mise en cache **5 minutes par endpoint** ; **Actualiser** force le rechargement. Si une lecture échoue, l’erreur reste visible ; un cache périmé est signalé comme tel.
- **IPs live (guest agent)** : pour chaque VM QEMU en marche, Prox4u interroge le **guest agent** (`network-get-interfaces`, cache **60 s**) et joint le résultat à la configuration Proxmox **par `MAC`** pour afficher les vraies `IP` de chaque interface (IPv4 + IPv6). VM arrêtée ou LXC : IP de configuration statique.
- **Switches inférés** : l'API Proxmox ne voit pas les switches physiques — Prox4u les **infère** (même nom de pont + même sous-réseau = même switch) et le signale « inféré » dans les détails.
- **Analyse d'incident et simulation PRA** : calculées **instantanément côté navigateur** à partir de la topologie courante et du snapshot PRA des sites (WebSocket) — aucun appel serveur.

| Événement | Quand | Détail |
|---|---|---|
| Chargement de la topologie | ouverture de la page + bouton **Actualiser** | `/api/network-topology`, cache serveur 5 min par endpoint |
| Rafraîchissement des IPs live | à chaque construction de la topologie | guest agent QEMU, cache 60 s par VM |
| Analyse d'incident / PRA | au choix dans les déroulés | instantané, calculé dans le navigateur |

---

## Bonds dans la topologie

Un **bond** (agrégation LACP/802.3ad, ou OVS bond) regroupe plusieurs NICs physiques en un
seul port logique. Prox4u les **collecte** depuis l'API Proxmox (types `bond` Linux et
`OVSBond` Open vSwitch — esclaves via `bond_slaves` / `ovs_bonds`, état UP/DOWN via le champ
`active`) et les modélise à trois endroits :

- **Schéma** : un nœud **Bond** (icône câble, pastille d'état UP/DOWN, chips des NICs
  esclaves avec leur état) est dessiné **entre le nœud et ses ponts** : le nœud est relié
  au bond, qui est relié à chaque pont qui l'utilise (libellé = NICs esclaves). Les NICs
  esclaves du nœud figurent aussi dans le libellé de l'arête switch→nœud. Les NICs
  esclaves ne sont pas des nœuds du schéma (elles sont des étiquettes d'arête) — elles
  sont rendues dans la boîte du bond. Les bonds **non utilisés** par un pont ne sont pas
  dessinés (visibles dans le panneau du nœud et le sélecteur d'incident).
- **Analyse d'incident** : le déroulé **Incident réseau** propose un groupe **Bond** —
  « que se passe-t-il si ce bond tombe ? ». Les ponts internes (sans NIC) forment un
  groupe propre **Switch interne Proxmox** — même encodage de panne (`br:`) que le
  reste, seul le regroupement diffère.
- **SPOF** : les bonds entrent dans le classement des points de défaillance uniques (un
  bond inutilisé a un rayon nul — donnée honnête).

### Sémantique d'impact

| Panne simulée | Résultat sur le pont porteur du bond |
|---|---|
| **Une NIC esclave** tombe | **Dégradé** — le bond tient (LACP), la redondance est rompue mais la connectivité est maintenue. Si c'était le **dernier esclave actif**, le bond meurt → pont **coupé** (sauf s'il a un autre port). |
| **Le bond** tombe | Pont **coupé** — sauf s'il a un **autre port** (redondance) → dégradé. |
| NIC branchée **directement** sur le pont | Comportement inchangé : pont multi-ports → dégradé, port unique → coupé. |

Règle de comptage : une NIC esclave compte comme **active** tant que son état n'est pas
constaté `DOWN` — l'état inconnu n'est pas un DOWN (Proxmox omet souvent le champ `active`).

---

## Symétrie de migration à chaud (TOP-F2)

Un pont/VLAN utilisé par une VM d'un nœud A doit **exister sur le nœud B** pour qu'une
migration à chaud de cette VM de A → B soit sûre. L'encart **« Symétrie de migration à chaud »**
de /topology liste, pour chaque segment (pont + VLAN), les **nœuds à VMs où le pont est
absent** — la migration vers ces nœuds est **risquée** (le pont doit exister côté cible).

- L'inventaire porte aussi un badge **« asymétrie »** (infobulle : nœuds manquants + VMs
  concernées) sur les lignes du segment concerné.
- **Informatif uniquement** (aucun score, aucune alarme Centreon) : c'est une aide à la
  préparation de migration, pas un incident.
- Un net VM référençant un **bond** compte présent si le nœud porte le bond.
- Ordre déterministe (pont, VLAN, nœud d'origine).

---

## Santé & redondance (TOP-F3)

L'encart **« Santé & redondance »** de /topology agrège trois signaux d'**affichage seul**
(aucune escalade de sévérité, aucune alarme Centreon) :

- **éléments DOWN confirmés** — NIC, pont ou bond avec `active === false` (badge DOWN + nœud +
  nom). Côté graphe : pastille d'état sur ponts et bonds, bordure rouge sur un pont DOWN ;
- **bonds sans redondance** — moins de 2 esclaves **actifs** (un état inconnu n'est pas un
  DOWN) : marqueur sur le nœud bond du graphe + détail du nœud + encart ;
- **VMs mono-NIC** — VMs à une seule interface réseau (pas de redondance réseau) : badge sur la
  puce VM dépliée de l'inventaire + encart (lien vers la VM).

L'état « sain » (✓) signifie : aucun DOWN, tous les bonds ont ≥ 2 esclaves actifs, toutes les
VMs ont ≥ 2 interfaces.

---

## Configuration (récap)

| Paramètre | Où | Défaut |
|---|---|---|
| Vue (Tous les serveurs / endpoint) | haut de page (encodée dans l'URL) | Tous les serveurs |
| Recherche / réseau / filtres | haut de page (encodés dans l'URL) | aucun |
| Scénario incident / PRA N-1 | déroulés (encodés dans l'URL — `incident`/`sim`) | aucun |
| Cache topologie | serveur | 5 min par endpoint |
| Cache IPs guest agent | serveur | 60 s |

---

## Limites connues

- **Switches inférés, pas découverts** : l'API Proxmox n'expose pas les switches physiques. L'inférence (même pont + même sous-réseau) peut fusionner deux switches physiques ou en scinder un.
- **Vue agrégée sans schéma** : « Tous les serveurs » n'affiche que l'inventaire (volontaire) — choisissez un endpoint pour voir le schéma.
- **Volumétrie VLAN** : avec beaucoup de VLANs (~200), le schéma compte sur la recherche et les filtres — tout n'est pas rendu d'un coup.
- **IPs live** : seulement pour les VM QEMU **en marche** avec le guest agent installé. LXC = IP statique de configuration ; VM arrêtée = aucune IP live.
- **Lectures incomplètes** : si la configuration d’une VM ou son agent est illisible, la VM est marquée « Lecture réseau incomplète » ; les interfaces/IPs absentes ne sont pas inventées.
- **Lecture seule** : le module ne modifie jamais le réseau (aucune action).
- **Simulation PRA** : nécessite au moins **2 sites** sur l'endpoint, sinon désactivée.
- **Redondance des bonds** : le comptage des esclaves actifs traite une NIC d'état **inconnu**
  comme active (« inconnu ≠ DOWN ») — la perte réelle peut être plus sévère que l'analyse.
- **Bonds inconnus** : un nom de bond référencé comme port d'un pont mais absent de la liste
  des bonds du nœud (vieille donnée) est traité de façon **conservative** (heuristique NIC
  directe : port unique → coupé).
- **Bonds inutilisés** : un bond qui n'est port d'aucun pont n'est pas dessiné dans le
  schéma (il reste visible dans le panneau du nœud et le sélecteur d'incident).
- **État des NICs** : dépend du champ `active` de Proxmox — souvent absent, l'état est alors
  **inconnu** (chip grise) ; Prox4u ne déduit jamais un état.
- **Symétrie de migration (TOP-F2)** : seule la **présence** du pont est vérifiée — les
  « autorisations VLAN » du pont (PVE) ne sont pas collectées : un pont existant mais qui
  n'autorise pas le VLAN ne sera pas signalé. Les VM **arrêtées** comptent aussi (leur
  config reste migrable). Pas d'alarme Centreon (informatif).
- **Santé & redondance (TOP-F3)** : signaux d'**affichage seul** — aucune alarme Centreon
  (choix assumé) ; dépend du champ `active` de Proxmox (souvent absent → « inconnu », jamais
  signalé DOWN) ; « mono-NIC » = une seule interface **telle que configurée** (le guest agent
  n'y change rien).

---

## Network v2 — IPv4/IPv6

Le plugin **`network_v2`** ajoute la prise en charge des CIDR IPv6 et conserve les adresses IPv4/IPv6 connues dans l’inventaire et la recherche. Son API additive est `/api/network-topology/v2` ; `network` v1 et `/api/network-topology` restent disponibles pour le rollback.

Les sous-réseaux IPv6 sont canonicalisés avant de servir de clés de switch. Le détail v2 affiche aussi l’adresse hôte IPv6 (`ip6`) et tous les sous-réseaux. Les IPs loopback et link-local (`fe80::/10`) sont exclues des IPs guest. Le parsing lit `cidr` et `cidr6` et produit un switch par sous-réseau canonique, y compris sur un pont dual-stack. L’inventaire v2 inclut aussi les interfaces avec une IP connue mais sans VM rattachée (par exemple `ens19` / `192.168.100.0/24`), et les lignes dépliables sont qualifiées par endpoint pour éviter les dépliages croisés. Il ne gère pas encore l’énumération de toutes les adresses multiples au-delà de ces champs, ni un historique de diff propre à v2. Le panneau de diff quotidien et l’analyse What-if legacy restent disponibles dans `network` v1 ; ils ne sont pas activés dans `network_v2`.

---

## FAQ / dépannage

**Pourquoi mes switches sont-ils « inférés » ?**
L'API Proxmox ne voit pas les switches physiques. Prox4u regroupe par nom de pont + sous-réseau : même pont + même sous-réseau = même switch. Le panneau de détails l'indique (« inféré »).

**Est-ce que ça marche avec Open vSwitch (OVS) ?**
Oui — les nœuds OVS sont pris en charge : ponts OVS, bonds et ports internes OVS sont reconnus et affichés dans le schéma comme dans l'inventaire. L'IP de gestion d'un pont OVS étant portée par un port interne enfant, Prox4u la rapporte automatiquement sur le pont.

**Pourquoi n'y a-t-il pas de schéma dans la vue « Tous les serveurs » ?**
Volontaire : la vue agrégée est un inventaire seul (tous les endpoints). Choisissez un endpoint précis pour afficher le schéma.

**Pourquoi ma VM n'affiche pas d'IP ?**
Les IPs live viennent du **guest agent** (QEMU uniquement, VM en marche). Sans agent installé ou VM arrêtée, seule l'IP de la configuration Proxmox est affichée (LXC : IP statique).

**Le schéma est désordonné après avoir déplacé des éléments ?**
Le bouton **Réinitialiser le layout** relance le layout hiérarchique d'origine.

**Comment partager une vue avec un collègue ?**
L'URL est partageable : la vue (endpoint / tous les serveurs), la recherche, le réseau sélectionné, les filtres **et le scénario en cours** sont encodés dans l'URL — `view`, `q`, `net`, `filter`, **`incident`** (un élément en surbrillance : `sw:`/`vlan:`/`br:`/`nic:`/`bond:`/`nd:`) et **`sim`** (simulation PRA N-1). Un collègue qui ouvre le lien retrouve exactement le même état.

**Que signifie « Impact si ça tombe » ?**
Le nombre de VMs qui seraient **perdues** (toutes leurs interfaces coupées) ou **dégradées** (au moins une interface restante) si ce réseau ou cet élément tombait — calculé instantanément à partir de la topologie courante.
