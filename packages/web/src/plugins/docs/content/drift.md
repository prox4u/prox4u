# Dérive de configuration

La **détection de dérive** de Proxmox : une photographie de la configuration du parc, prise à **intervalle réglable** (défaut **6 heures**), comparée à une **baseline** de référence — chaque écart est listé et peut déclencher une alarme.

- **Qui s'en sert** : l'exploitant qui veut savoir « qu'est-ce qui a changé depuis la dernière fois que tout était normal ? » et l'admin qui valide les changements planifiés.
- **Ce que ça fait** : snapshote 17 catégories de configuration PVE (8 historiques + 9 ajoutées au plan 61 : VNets SDN, pools, utilisateurs/groupes/rôles, réplication, notifications, serveurs de métriques, config nœud, firewall nœud, firewall par VM) (lecture seule), les normalise (clés volatiles retirées **par catégorie**, listes comparées **par identifiant**, secrets hachés) et compare à la baseline. Les écarts alimentent la page et une métrique d'alarme.

---

## Comment s'en servir

### 1. Lire les écarts

Ouvrez **Dérive de configuration** dans le menu. Sélectionnez l'endpoint ; la page affiche :

- la date de la **baseline** et du **dernier snapshot**, avec leur **âge relatif** (« il y a N h ») ;
- le **nombre d'écarts** (répartition critique / moyenne / faible) — si la liste est plafonnée, « **N affichés sur M** » (M = total réel avant troncature) — et des filtres par catégorie (chips) ;
- un éventuel bandeau **« Instantané partiel »** : certaines catégories n'ont pas pu être lues (endpoint dégradé) — leur état précédent est **repris** plutôt que comparé (voir [en fond](#ce-qui-se-passe-en-fond)) ;
- la table des écarts : opération (**+** ajouté, **−** supprimé, **~** modifié, **⇄** réordonné — ex. règles firewall dont l'ordre a changé sans que le contenu change), catégorie, **gravité** (critique / moyenne / faible — règles par défaut : sécurité = critique, champs descriptifs = faible), **chemin** (ex. `vm.101.cores`, `storage[nfs1].content`, `ha[vm:101]` — les listes sont identifiées par une clé stable, pas par leur position), valeur **avant → après** (tronquée, survol = complète), **première apparition** (âge relatif) et nœud pour les configs VM.

La table est **triable** (chemin, catégorie, gravité, première apparition — en-têtes accessibles au clavier) et **paginée** (50 / 100 / 250 par page). La **recherche** filtre le chemin et les valeurs ; les filtres **gravité** et **catégorie** se cumulent avec elle. Tout l'état (endpoint, filtres, recherche, vue) vit dans **l'URL** (`?ep/cat/q/sev/view`) — une vue partageable ou mise en favori.

**Retour arrière (plan 61, DRF-G)** : la colonne **« Retour arrière »** propose, pour les écarts simples réversibles (clé scalaire de config VM/DC, `content` d'un stockage), la **commande qui rétablirait l'ancienne valeur** (`qm set`/`pct set`/`pvesh set`/`pvesm set`, échappement shell) — bouton **Copier**, à **vérifier avant exécution** (jamais exécutée par Prox4u). Valeurs hachées (secrets), listes complexes (firewall/ACL) et ajouts/suppressions → **« retour manuel »** (whitelist stricte, fonction pure `driftRevertHint`).

**Cliquer sur un écart** (souris ou clavier) ouvre le **détail avant/après côte à côte** — le JSON est mis en forme quand la valeur est du JSON. La bascule **Liste / Objet** regroupe les écarts **par objet** (VM, datastore, zone SDN, options datacenter…) dans des sections repliables, avec un lien direct vers la **VM** (Vue VM) ou le **datastore** (page Stockage). Les boutons **CSV** / **JSON** exportent la **vue filtrée** (CSV `;` + BOM, compatible Excel FR ; JSON = métadonnées + filtres + écarts).

### 2. Poser une nouvelle baseline

Après un changement de configuration **volontaire et approuvé**, un admin clique **« Définir comme baseline »** : une **confirmation en ligne** rappelle le nom de l'endpoint et le nombre d'écarts qui seront purgés. **Confirmer** collecte la configuration à la fraîche et en fait la référence (l'action est journalisée dans l'audit admin) ; **Annuler** ferme sans rien faire.

### 3. Accepter un écart à l'unité (admin)

Quand un écart est **voulu** mais que la baseline ne doit pas être repoussée en entier : cochez les écarts concernés (case à cocher par ligne — les deux vues **Liste** et **Objet**), puis **« Accepter la sélection (N) »**. Une confirmation en ligne rappelle l'endpoint, propose un **commentaire optionnel** (pourquoi l'écart est normal) et trace l'action (audit admin + journal des acceptations). La référence prend alors la **valeur actuelle** des écarts cochés — sans collecte PVE (la valeur reviewée dans l'UI est appliquée ; l'opération fonctionne même endpoint injoignable au moment du clic). Les écarts acceptés disparaissent immédiatement du journal ; un écart non résoluble dans la référence est **ignoré avec sa raison** (jamais bloquant). L'acceptation globale (« Définir comme baseline ») reste disponible.

### 4. Exclure du bruit (fichier `drift.json`, admin)

Des champs **volontairement volatiles** (verrous de backup, descriptions, tags…) peuvent être exclus du comptage et de l'alarme via `data/drift.json` (rechargé à chaud, comme `audit.json`) :

```json
{ "exclusions": ["vm.*.lock", "vm.*.description", "vm.*.tags"] }
```

Un motif = un chemin à segments ; **`*` remplace UN segment** (`vm.*.lock` exclut `vm.101.lock` mais pas `vm.101.cores`) ; **`[*]` est un joker d'identifiant** (`storage[*].content` exclut le champ `content` de tous les datastores) ; un motif sans joker est une égalité stricte. Les écarts exclus ne sont **ni comptés ni alarmés** — la page affiche un **« N exclusion(s) active(s) — drift.json »** (survol = motifs) et le décompte baisse immédiatement (hot-reload, sans attendre le tick suivant). Un motif malformé est ignoré (jamais bloquant).

### 5. Être alerté

Une règle d'alarme sur la métrique **`config_drift`** (cible cluster ou nœud, opérateur « > », seuil 0 typique) déclenche dès qu'il y a au moins un écart vs baseline et récupère quand tout revient à la référence — fire-once/clear-once, hystérésis, suppression et webhook s'appliquent comme pour les autres métriques.

### 6. Vue tous clusters et carte de la vue d'ensemble (DRF-D)

- **Tableau « Tous les clusters »** (en tête de la page `/drift`) : une ligne par
  cluster — compteurs par **gravité** (critiques / moyennes / faibles), **total**
  réel, **âge de la référence**, **dernier instantané**, badge **partiel**,
  **dernier événement**. Colonnes triables (`aria-sort`), valeurs inconnues
  toujours en fin de liste ; clic sur une ligne → détail du cluster. Les
  exclusions sont des motifs **globaux** (`drift.json`) — comptage au pied du
  tableau.
- **Carte de la vue d'ensemble** (« Dérive de configuration », bibliothèque,
  famille *Dérive*) : le même résumé par cluster dans la grille de `/` — ajoutée
  depuis la bibliothèque de cartes (la grille par défaut n'est pas modifiée),
  rafraîchie toutes les 5 min (**suspendue** onglet caché), échec → « — » (jamais
  de faux zéro).
- Le résumé vient de `GET /api/config-drift` (enrichissement **add-only** :
  compteurs de gravité calculés sur le journal borné — 500 diffs — `diffTotal`
  reste le total réel).

### 7. Onglet « Cohérence » — comparer deux clusters (DRF-D)

L'onglet **« Cohérence »** (`/drift?tab=coherence`) confronte les **politiques**
d'un cluster modèle aux autres clusters :

- **Matrice catégorie × cluster** : une ligne par catégorie comparable —
  options datacenter, firewall, jobs backup, ACL, stockages — une colonne par
  cluster comparé. Cellule **Conforme** (aucun écart) ou **N** écarts (ton =
  pire gravité), ou « — » (catégorie non lue à la collecte / comparaison en
  échec). Clic sur une cellule → détail des diffs (valeur du modèle vs valeur
  du cluster comparé).
- **VMs, réseau et HA sont JAMAIS comparés** : vmids, noms de nœuds et
  identifiants propres à chaque cluster — les comparer n'aurait pas de sens
  (liste blanche imposée côté serveur).
- **Cluster modèle** : n'importe quel cluster, OU un **modèle** enregistré
  (snapshot d'un cluster à un instant donné, réutilisable comme référence).
  Création d'un modèle (admin, audité) : bouton « Créer un modèle » — le
  snapshot courant du cluster devient la référence ; suppression par le badge
  🗑. Le choix du modèle vit dans l'URL (`?model=` — vue partageable).
- **Identifiants d'infrastructure exclus par défaut** : les adresses IP/CIDR
  et MAC sont filtrées (une règle firewall dont la source diffère d'un cluster
  à l'autre reflète l'infrastructure, pas la politique). Section **Avancé** :
  motifs regex supplémentaires (noms de nœuds, identifiants…) — cumulées aux
  motifs par défaut, un regex invalide est ignoré.
- La comparaison est **calculée côté serveur** : les snapshots bruts ne
  sortent pas de l'API, seuls les diffs sont renvoyés.

### 8. Onglet « Historique » — journal d'événements (DRF-E)

L'onglet **« Historique »** (`/drift?tab=history`) liste les événements de
dérive de configuration :

- **Types** : `Apparu` (nouvel écart observé à la collecte), `Résolu`
  (écart disparu — retour à la référence), `Accepté` (acceptation à l'unité,
  avec auteur + commentaire). Journal **borné** (1000 événements par cluster),
  en lecture seule.
- **Filtres** : cluster, type, période (24 h / 7 j / 30 j / tout), chemin
  (sous-chaîne — touche Entrée).
- **Attribution « Probablement »** (lignes `Apparu`) : tâche PVE corrélée
  (ex. « Probablement : root@pam, qmconfig, 27/12 14:32 ») — fenêtre ±5 min
  autour de l'observation, type de tâche adapté à la catégorie (VM →
  `qmconfig`/`qmcreate`…, stockage → `pvesm_scan`, datacenter → `pvesh`),
  tâche VM devant porter le bon identifiant. **C'est une corrélation, pas une
  preuve** : sans tâche corrélée, aucune ligne n'est affichée (jamais de faux
  coupable).
- **Timeline des dérives critiques** : les écarts **critiques** apparus/
  résolus (catégories sécurité firewall/ACL/HA/stockage + options datacenter)
  sont aussi publiés dans la **Timeline** (filtre de type « Dérive ») —
  medium/low restent dans l'onglet Historique (pas de bruit).

### 9. Fenêtres planifiées — changement approuvé (DRF-E)

Un changement de configuration **approuvé d'avance** ne doit pas déclencher
d'alarme. Le panneau **« Fenêtres planifiées »** (onglet Écarts) réutilise les
**fenêtres de maintenance** (socle S7) :

- **Créer une fenêtre** (admin) : périmètre **cluster** (imposé — seul
  périmètre qui marque la dérive), début/fin (fuseau local), **motif
  obligatoire** (audit) + ticket optionnel.
- **Marquage automatique** : un écart dont l'observation (`firstSeenAt`) tombe
  dans une fenêtre **active** est marqué **« planifié »** (badge sur la ligne) —
  il n'est **plus compté** par la métrique d'alarme `config_drift` (changement
  planifié = pas d'alarme). La collecte tournant toutes les 6 h, le marquage
  est appliqué à **chaque cycle** (et à chaque instantané à la demande).
- **Fenêtre expirée** → la marque est **retirée** : l'écart redevient visible
  et compté (un changement « planifié » qui persiste au-delà de la fenêtre
  redevient une dérive à traiter).
- **Filtre « Planifiés »** (barre d'outils, affiché s'il y en a) : n'affiche que
  les écarts marqués — pour vérifier ce qu'une fenêtre couvre.

### 10. Comparer deux dates — historique des instantanés (plan 71)

Pour le cluster sélectionné, la section **« Comparer deux dates »** conserve un
**historique borné** des instantanés (**30** plus récents — collecte périodique
toutes les 6 h + « Vérifier maintenant » manuels). Deux sélecteurs (défaut :
plus ancien → plus récent) + **Comparer** : le diff est **calculé côté serveur**
entre les deux instants choisis (exclusions `drift.json` appliquées) — la
réponse à « qu'est-ce qui a changé entre la date X et la date Y », **sans
toucher à la baseline**.

**Acceptation automatique en fin de fenêtre** (STRICTE) : quand une fenêtre
« planifié » **termine**, les écarts **observés dans la fenêtre**
(`firstSeenAt` ∈ fenêtre) sont acceptés dans la référence **automatiquement** —
avec trace d'audit dédiée `config-drift.auto-accept` (fenêtre, nombre). Les
écarts apparus **hors** fenêtre et les fenêtres sans effet « planifié » ne
sont **jamais** acceptés automatiquement (l'acceptation à l'unité reste là) ;
rien n'est accepté **rétroactivement** au démarrage du serveur.

---

## Ce qui se passe en fond

La collecte est **100 % lecture seule** (décision Prox4u : aucune écriture côté PVE) :

1. **À l'intervalle réglé** (tick du poller ; défaut **6 h**, ajustable via `data/drift.json`, plancher 15 min), par endpoint : config VM (`qm`/`pct config` par guest), définitions de stockages, réseau SDN (zones/controllers), options datacenter, firewall cluster (règles + options), règles HA, jobs de backup, accès/ACL — **plus, depuis le plan 61 (DRF-F)** : VNets SDN + sous-réseaux, pools, utilisateurs/groupes/rôles, jobs de réplication, notifications (targets/matchers), serveurs de métriques, config par nœud (dns/heure/apt), **firewall par nœud et par VM** (l'ordre des règles EST la configuration, `pos` conservé — concurrence bornée D7, chaque catégorie désactivable via `drift.json` → `disabledCategories`) — les catégories sont lues en **parallèle** ;
2. **Normalisation** : clés volatiles retirées **par catégorie** (`digest`+`version` partout ; `state` CONSERVÉ pour les règles HA — un `started`→`disabled` est un vrai changement ; `pos` CONSERVÉ pour le firewall — la position est l'identité d'une règle ; clés passagères retirées pour les VM ; clés à valeur `undefined` ignorées — sémantique JSON, plus de diffs fantômes), listes comparées **par identifiant stable** (ex. `storage.nfs1`, `ha[vm:101]` — sinon un réordonnancement PVE parserait en dérive), **valeurs sensibles hachées (SHA-256)** — jamais de mot de passe au repos ;
3. **Comparaison** à la baseline → écarts `{chemin, op, avant, après}` ; une règle firewall réordonnée (contenu inchangé, position changé) donne l'opération **`moved`** (⇄) ; premier snapshot = **baseline automatique** (pas d'alerte au démarrage) ; les **exclusions `drift.json`** sont appliquées à l'écriture (les écarts exclus ne sont jamais journalisés) ET en lecture (effet immédiat à l'UI et à la métrique d'alarme) ;
4. **Posture conservatrice (échec ≠ vide)** : une catégorie dont la lecture échoue marque le snapshot **`partial`** et l'**instantané précédent est repris** (jamais re-haché vide — ce qui parserait en « tout supprimé ») ; un `[]` réussi = vide réel, conservé ; endpoint injoignable sans état précédent → pas d'écrasement.

**Suivi des écarts** : chaque écart conserve `firstSeenAt`/`lastSeenAt` — un écart connu (même chemin + même valeur) garde sa première apparition ; un écart disparu = résolu. **Rétention** : le journal est borné (**500 écarts / 30 jours**, purge par **âge réel** depuis la dernière observation) et le total pré-troncature est rapporté (`diffTotal` → « N affichés sur M »).

---

## Configuration (récap)

| Élément | Où | Défaut |
|---|---|---|
| Intervalle de snapshot | `data/drift.json` (admin, rechargé à chaud) | 6 h (plancher 15 min) |
| Exclusions de bruit | `data/drift.json` → `exclusions` (admin, rechargé à chaud) | aucune (tous les écarts comptés) |
| Catégories désactivées | `data/drift.json` → `disabledCategories` (plan 61) | aucune (toutes actives) |
| Baseline initiale | automatique | premier snapshot |
| Reset baseline | page (admin uniquement) | manuel, audit HMAC |
| Acceptation à l'unité | page (admin uniquement) + `POST /api/admin/config-drift/accept` | manuel, audit HMAC + journal des acceptations |
| Instantané à la demande | `POST /api/admin/config-drift/snapshot` (admin, audit HMAC) | à la demande — sans toucher la référence |
| Rétention des écarts | serveur (constantes) | 500 écarts / 30 jours (purge par âge réel) |
| Alerte | règle d'alarme `config_drift` | à créer (opt-in) |

---

## Limites connues

- **Pas de causalité** : la page liste les écarts ; elle ne sait pas si un changement était planifié — l'acceptation à l'unité tracée (avec commentaire) couvre le cycle « écart voulu → appliqué à la référence », mais un « plan de changement approuvé » resterait une évolution ultérieure.
- **Réseau limité au SDN** : les bridges/bonds classiques vivent dans `/etc/network/interfaces`, hors API PVE — non snapshottés (la config réseau des VM reste couverte via `net0…`).
- **Snapshots séparés par catégorie** : deux lectures d'une même catégorie à des instants différents ne sont pas atomiques (risque théorique de faux écart en cas de changement pendant la collecte). Une catégorie en échec de lecture est marquée `partial` et son état précédent est **repris** (jamais de faux « tout supprimé ») ; un re-snapshot à la demande est possible via `POST /api/admin/config-drift/snapshot` (admin) ou en attendant le tick suivant.
- **Baseline manuelle après gros changement** : oublier de la poser génère du bruit jusqu'au prochain reset.
- **Gravité par défaut** : la gravité des écarts (critique / moyenne / faible) suit des **règles par défaut** calculées côté page ; la surcharge par catégorie (`drift.json`) et la métrique d'alarme dédiée `config_drift_critical` restent prévues (Phase 6).
- **Vue tous clusters et carte dérive (DRF-D)** : les compteurs de gravité portent
  sur le **journal borné** (500 diffs par endpoint) — `diffTotal` reste le total
  réel ; sur un serveur **non redémarré** après la mise à jour, les compteurs de
  gravité affichent « — » (résumé legacy). « Exclusions » sans comptage par
  cluster (les diffs exclus sont filtrés côté poller — comptage des motifs globaux
  au pied du tableau).
- **Onglet Cohérence (DRF-D)** : seules les 5 catégories de **politiques
  comparables** sont confrontées (datacenter, firewall, backup, ACL, stockage) —
  VMs, réseau et HA ne sont JAMAIS comparés (identifiants propres à chaque
  cluster — liste blanche imposée côté serveur). Les identifiants d'infrastructure
  (IP/CIDR, MAC) sont exclus par défaut ; motifs regex supplémentaires (noms de
  nœuds…) via la section **Avancé** repliée. Les snapshots comparés ne sortent
  jamais de l'API (diffs calculés côté serveur uniquement) ; les modèles sont
  créés par un admin (audité) et stockés côté serveur.
- **Historique et attribution (DRF-E)** : journal d'événements borné (1000 par
  cluster — les plus anciens sont éjectés) ; l'attribution « Probablement » est
  une **corrélation** avec les tâches PVE (±5 min), pas une preuve — les
  catégories où PVE ne crée pas de tâche pour un changement de config (règles
  firewall, ACL, définitions de jobs) n'ont pas d'attribution. « Comparer deux
  dates » est couvert par l'historique borné **N=30** (plan 71 — ≈ 7,5 jours
  au pas 6 h ; pas de compression — instantanés petits).
- **Fenêtres planifiées (DRF-E)** : le marquage « planifié » ne couvre que le
  périmètre **cluster** (scopes vm/rule/node/tag ciblent un travail spécifique —
  ils ne marquent PAS la dérive) ; il dépend de l'**instant d'observation**
  (`firstSeenAt`, tick de collecte toutes les 6 h) — un changement fait juste
  APRÈS la fin d'une fenêtre n'est pas couvert (il faudra une nouvelle fenêtre
  ou une acceptation à l'unité). L'acceptation automatique en fin de fenêtre est
  **stricte** (plan 71) : seuls les écarts **observés dans la fenêtre** y sont
  acceptés (audit dédié `config-drift.auto-accept`) — pas de rétroactif au
  démarrage, les écarts hors fenêtre restent humains.

---

## FAQ / dépannage

**Je vois « Pas encore de baseline » ?**
Le premier snapshot n'a pas encore eu lieu (démarrage récent) ou l'endpoint est injoignable. Le snapshot part au premier tick du poller ; vérifiez la santé de l'endpoint.

**Un écart apparaît alors que je n'ai rien changé ?**
Vérifiez le chemin : certaines valeurs légitimement volatiles échappent à la liste (ex. champs ajoutés par PVE lors d'une mise à jour). Si l'écart est voulu, acceptez-le à l'unité (case à cocher + « Accepter la sélection ») ou posez une nouvelle baseline ; s'il doit disparaître durablement du décompte, exclez son chemin via `drift.json` ; sinon investigatez.

**Comment exclure durablement du bruit (verrous, tags…) ?**
Ajoutez les motifs dans `data/drift.json` → `exclusions` (rechargé à chaud, sans redémarrage) : `["vm.*.lock", "vm.*.tags"]`. Un `*` remplace UN segment, `[*]` est un joker d'identifiant. La page affiche alors un **« N exclusion(s) active(s) »** (survol = motifs) et le décompte baisse immédiatement.

**Les mots de passe des stockages apparaissent-ils en clair ?**
Non : les valeurs des clés sensibles (mots de passe, clés, tokens…) sont remplacées par un hash SHA-256 avant stockage — un changement de secret se voit (hash différent) sans jamais exposer la valeur.

**Pourquoi mon changement de cœur RAM ne crée-t-il pas d'alarme ?**
L'alarme `config_drift` est opt-in : créez une règle (métrique `config_drift`, cible cluster ou nœud, opérateur « > », seuil 0) pour être alerté.

**Que signifie l'opération ⇄ (`moved`) ?**
Une règle firewall dont l'**ordre** a changé mais pas le **contenu** (action/type/source/dest/proto/ports). Prox4u identifie les règles par leur contenu, pas par leur position — un réordonnancement devient `moved` plutôt qu'un faux « suppression + ajout ». Si le réordonnancement est voulu, redéfinissez la baseline.

**Le bandeau « Instantané partiel » s'affiche ?**
Une ou plusieurs catégories n'ont pas pu être lues au dernier snapshot (endpoint dégradé, timeout). Au lieu de risquer un faux « tout supprimé », Prox4u **reprend le snapshot précédent** pour ces catégories. Vérifiez la santé de l'endpoint ; le prochain tick réussi efface le bandeau.

**Le nombre d'écarts a baissé / « N affichés sur M » ?**
Les écarts sont désormais dédupliqués par chemin + valeur (un écart connu conserve sa date de première apparition `firstSeenAt`) et le journal est purgé par **âge réel** (fini les écarts résolus qui s'accumulent). « N affichés sur M » signale que la liste est plafonnée à 500, M = total réel avant troncature.