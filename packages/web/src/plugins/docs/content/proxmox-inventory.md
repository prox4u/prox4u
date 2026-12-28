# Inventaire Proxmox

Inventaire **consolidé de tout le parc multi-endpoints** : **une machine par ligne** (QEMU + LXC), croisant les ressources en direct, les données de l'agent invité (OS réel, disques, interfaces/IPs) et la configuration Proxmox (tags, notes).

- **Qui s'en sert** : la DSI / l'admin infrastructure qui a besoin d'une vue unique et à jour du parc (inventaire d'actifs, recherche d'IPs, contrôle de l'état des agents).
- **Ce que ça fait** : Prox4u agrège toutes les machines de tous les endpoints Proxmox dans une seule table filtrable, triable et exportable (TXT / CSV / JSON / XLS).

---

## Comment s'en servir

### 1. Ouvrir l'inventaire

1. Dans le menu de gauche, ouvrez **Inventaire Proxmox** (route `/proxmox-inventory`).
2. La page affiche :
   - un champ de **recherche** globale (nom, hostname, VMID, nœud, OS, IP, tag, note…) ;
   - **9 cartes de résumé** : total, affichées, running, stopped, RAM allouée / utilisée, cœurs CPU, CPU moyen, et **Agent OK n/total** — les cartes Running / Stopped / RAM / cœurs / Agent OK portent sur la **vue filtrée** (elles suivent la recherche et les filtres) ; « Total » reste le parc entier, « Affichées » la vue courante ;
   - la table : **une ligne par machine**, tous endpoints confondus (la colonne « Host » indique l'endpoint d'origine).

![Inventaire Proxmox — vue consolidée multi-endpoints](/screenshots/proxmox-inventory.png)

### 2. Rechercher et filtrer

1. Saisissez un texte dans la **recherche** : elle couvre toutes les colonnes (nom, hostname, VMID, nœud, type, statut, OS, IPs, tags, notes), insensible à la casse.
2. Utilisez les **filtres par colonne** (dans le sommet de chaque colonne) :
   - **Nœud**, **Type**, **Statut** : liste des valeurs présentes dans l'inventaire (les listes restent complètes quelle que soit la sélection) ;
   - **Agent PVE** : valeurs fixes **actif** / **inactif** / **n-a** ;
   - **CPU** : plage min / max en **%** ; **RAM** et **Disque** : plages min / max en **Go** (interface française) ou **GB** (interface anglaise) ;
   - une machine dont la valeur est **inconnue** (arrêtée, agent muet…) est **exclue dès qu'une borne min/max est posée** sur cette colonne.
3. **Triez** en cliquant sur un en-tête de colonne (nom, VMID, nœud, type, statut, agent, CPU, RAM, uptime, disques…) — le tri fonctionne aussi au **clavier** (Tab jusqu'à l'en-tête, puis Entrée).
4. **L'URL est partageable (deep-link)** : la recherche, les filtres, les plages et le tri sont portés dans l'adresse (`?q=…&type=qemu&sort=vmid:desc&cpuMin=…`). Copiez-collez l'URL (ou signalez-la) : la vue est restaurée à l'identique. Les valeurs inconnues dans une URL modifiée à la main sont ignorées (retour à la vue par défaut).
5. **Pagination** : au-delà de la taille de page choisie (**100**, **250** par défaut ou **Tout**), la vue se pagine (Précédent / page X/Y / Suivant). Le tri et le filtrage restent **globaux** — la pagination ne découpe que l'affichage, et l'export porte la vue filtrée **complète**.

### 3. Regroupement et sous-totaux

1. Le sélecteur **« Groupement »** (barre d'outils) regroupe le tableau par **endpoint**, par **nœud**, par **famille OS** ou par **tag**. Chaque groupe porte un en-tête **repliable** (chevron) affichant le nombre de machines et les totaux (machines en marche, RAM allouée, cœurs, disque) ; une ligne **« Sous-total »** clôture le groupe.
2. Le groupement fait partie de l'**URL** (`?group=endpoint|node|os|tag`) — la vue est partageable et capturée par les vues nommées.
3. À savoir : une machine **multi-tags** apparaît dans **chacun** de ses groupes de tag (les totaux sont donc dupliqués) ; les machines **sans tag** forment le groupe final **« Sans tag »** ; les sous-totaux portent sur le groupe **complet** (pas la seule page affichée).
4. Les **exports suivent le groupement** : le CSV ajoute une colonne **« Groupement » en première position** (toujours exportée) ; le TXT regroupe le bloc détail par groupe avec un **sous-total** par groupe ; le JSON trace `groupBy` (les lignes restent plates). Le **XLS** suit la même grille que le CSV (colonnes écran, « Groupement » en première, conformité en FIN) avec des cellules en texte littéral — les formules sont neutralisées par construction.

### 4. Liens inter-modules

1. La colonne **« Liens »** (en fin de tableau) ouvre chaque machine dans les autres modules : **Vue VM** (détail complet, monitor), **topologie réseau** (la machine est ciblée par son IP) et **backups** (la page Backups s'ouvre sur l'endpoint et la VM concernés). Ces liens sont **non exportés** (colonne écran).
2. La colonne **« Dernier backup »** affiche l'âge du dernier fichier de backup (mêmes données que la page Backups) : teinte avertissante à partir de **48 h**, **« Jamais »** si aucun fichier, **« — »** pour les templates et quand l'information est indisponible. Survoler donne la date et la taille du dernier backup.
3. Les deux colonnes se cochent/décochent dans le panneau **« Colonnes »** (comme les autres) et restent hors des exports (CSV/TXT/JSON conservent leur structure complète).

### 5. Exports programmés (INV-F6)

Le panneau **« Exports programmés »** (sous les KPIs) configure un export automatique : activation, intervalle en heures (1–720), format (CSV/JSON/XLS) et bouton **« Exporter maintenant »**. Les artefacts sont conservés dans `data/inventory-exports/` (**keep 10**, les plus anciens purgés) et listés avec lien de téléchargement. La tâche apparaît dans le **Task center** (acteur `inventory-export`) ; un échec ne bloque jamais le reste.

### 6. Exporter (CSV / TXT / JSON / XLS)

1. Choisissez le **format** : **CSV**, **TXT**, **JSON** ou **XLS** (Excel 2003 — SpreadsheetML XML, s'ouvre dans Excel et LibreOffice).
2. Choisissez la **portée** : **Vue filtrée** (toute la vue après recherche et filtres, **toutes pages confondues** — défaut) ou **Tout l'inventaire** (le fichier nommé `…-complet-…` ignore la recherche et les filtres).
3. Cliquez sur **Exporter**.
4. Le **CSV** suit la **langue de l'interface** : en français, séparateur `;` et **nombres à virgule décimale** (`94,6`) pour Excel FR ; en anglais, séparateur `,` et nombres à point (`94.6`). Les valeurs localisées aussi (agent **actif/inactif** ↔ **active/inactive**, template **oui/non** ↔ **yes/no**). Colonnes texte « Agent PVE » et « Uptime » lisible (`12 j 07 h 20 m`), et « Host » = **nom** de l'endpoint. Les cellules numériques inconnues sont **vides** (pas de `N/A`) pour rester sommables.
5. Le **TXT** contient un tableau récapitulatif (même ordre que l'écran, colonnes alignées) suivi d'un **bloc détail par machine** (OS, uptime, disques, réseaux, tags, notes), avec en tête la **date de génération**, la portée (`8/11 VM(s)`) et les **filtres actifs** — fichier auditable.
6. Le **JSON** est une **enveloppe auditable** : `{ generatedAt, locale, filters, sort, count, endpoints, rows }` — les filtres et le tri de la vue exportée sont tracés dans le fichier.
7. Le bouton **Rafraîchir** force un **recompute côté serveur** (au-delà du cache de 5 min ; un anti-abus limite les refresh forcés à un tous les 30 s par endpoint). En pied de page, la mention **« Données du … »** indique l'âge **réel** des données (le plus ancien calcul parmi les endpoints), pas l'heure de la réponse. Un endpoint indisponible n'est plus silencieux : un **bandeau** l'indique et la dernière valeur connue est servie si elle existe.

### 7. Colonnes et vues personnalisées

1. Le bouton **« Colonnes »** affiche une liste à cocher des colonnes écran (22 colonnes d'inventaire + **« Dernier backup »** et **« Liens »** — la colonne **Nom** reste toujours visible). **Par défaut** (première visite), seules **16 colonnes lisibles** sont affichées — le reste se recoche ici à la demande. Le choix est **persisté** dans votre navigateur et **l'export CSV suit le choix** (les colonnes « Problèmes », « Dernier backup » et « Liens » ne sont jamais exportées ; TXT et JSON gardent leur structure complète).
2. Les panneaux **« Colonnes »** et **« Vues »** s'ouvrent **sous le bouton qui les déclenche** et restent entièrement visibles (jamais rognés sous le menu de gauche, même en fenêtre étroite) ; **Échap** ou un clic en dehors les ferme.
3. Le bouton **« Vues »** gère vos **vues nommées** (« Prod Windows », « Agents KO »…) : chaque vue mémorise **l'état de vue complet** — recherche, filtres, tri, filtre Problèmes, groupement et colonnes. **Appliquer** une vue restaure cet état (et l'URL) ; **Enregistrer** capture l'état courant ; la croix supprime. Jusqu'à 20 vues, par navigateur.
4. Lisibilité : la colonne **OS** tient sur une ligne (avec noyau et architecture en sous-ligne) ; la colonne **Notes** tronque le texte long — survolez-la pour lire la note complète.

### 8. Contrôles de conformité (Problèmes)

Le bouton **« Problèmes (n) »** (en-tête) liste les machines présentant au moins un écart ; la vue est **partageable** (`?issues=1`). Chaque ligne concernée porte un badge (🔴 critique / 🟠 avertissement + compte) dont l'infobulle détaille les écarts :

| Code | Sévérité | Signification |
|---|---|---|
| `os-eol` | 🔴 | OS en **fin de support** (table versionnée : Ubuntu, Debian, CentOS/Rocky/Alma, Windows Server) |
| `os-eol-soon` | 🟠 | OS arrivant en fin de support **sous moins de 6 mois** |
| `agent-down` | 🔴 | **Agent invité absent** sur une QEMU démarrée |
| `ip-dup` / `mac-dup` | 🟠 | **IP / MAC en double** (au sein du parc, tous endpoints confondus) — les **interfaces virtuelles** (Docker `docker0`/`br-*`, `veth*`, libvirt `virbr*`, `lxcbr*`, tunnels `tun*`) sont **exclues** : leurs adresses sont des collisions parasites, pas une identité physique |
| `unowned` | 🟠 | **Sans tag ni note** — propriétaire non identifié |
| `disk-full` | 🟠 | Un filesystem utilisé à **plus de 90 %** |

Un écart déduit de la configuration (plutôt que de l'agent) est marqué « déduit ». Les **templates sont exclus** des contrôles, et un OS inconnu de la table ne génère **jamais** de finding (pas de faux positif). Les **exports** tracent la conformité : colonne **« Problèmes »** en fin de CSV, champ `findings` par ligne en JSON, ligne « Conformité » dans le bloc détail du TXT.

---

## Ce qui se passe en fond

Prox4u croise, pour chaque machine, trois sources :

- les **ressources en direct** (statut, CPU, RAM, uptime) ;
- l'**agent invité** (QGA) : OS réel, **nom d'hôte réel**, disques par filesystem, interfaces et IPs ;
- la **configuration Proxmox** : tags, notes, type d'OS (repli quand l'agent est indisponible), hostname (LXC).

| Événement | Quand | Détail |
|---|---|---|
| Rafraîchissement de l'inventaire | toutes les **5 min** par endpoint | recalcul en arrière-plan des données agent (OS, disques, IPs) |
| Chargement de la page | à chaque visite | sert la dernière valeur connue (même périmée) + lance le recalcul en arrière-plan |

- **Cache 5 min par endpoint (stale-while-revalidate)** : la page ne bloque **jamais** derrière un calcul agent — la dernière valeur connue est affichée immédiatement, le recalcul part en arrière-plan.
- **Best-effort** : une VM arrêtée ou sans agent ne provoque pas d'erreur — ses disques et IPs sont simplement vides.
- **Concurrence bornée** : une VM lente ne retient que quelques appels agent à la fois, pas tout l'inventaire.

**Flux** : API Proxmox (ressources + agent invité) → cache serveur (5 min) → `GET /api/proxmox-inventory` → table.

---

## Configuration (récap)

| Paramètre | Où | Défaut |
|---|---|---|
| Cache de l'inventaire | serveur (interne) | 5 min par endpoint |
| Timeout des appels agent | serveur (interne) | 8 s par VM |
| Concurrence des appels agent | serveur (interne) | bornée (une VM lente ne bloque pas les autres) |

> Ce module n'a **aucun réglage côté utilisateur** : c'est une vue en lecture seule du parc.

---

## Limites connues

- **OS réel** : lu via l'agent invité ; pour les VMs arrêtées ou sans agent, c'est la configuration Proxmox qui sert de repli (moins précis).
- **Nom d'hôte** : pour les QEMU, c'est le **hostname réel de l'OS** (agent invité) ; les VMs arrêtées ou sans agent n'ont pas de hostname QEMU — la colonne reste vide (le repli « hostname » de la configuration Proxmox ne concerne que les conteneurs LXC).
- **Agent PVE « n-a »** : les conteneurs LXC, les VMs arrêtées et les templates n'ont pas d'agent invité — c'est normal, pas une panne.
- **TXT en français uniquement** : le format TXT (tableau + blocs détail) est rédigé en français, quelle que soit la langue de l'interface ; CSV et JSON suivent la langue.
- **Démarrage à froid** : au premier chargement après un redémarrage du serveur, la page peut prendre quelques secondes (les caches agent ne sont pas encore chauds).

---

## FAQ / dépannage

**Pourquoi la colonne « Agent PVE » est-elle en rouge « inactif » sur une VM démarrée ?**
La VM tourne (QEMU) mais l'agent invité n'est pas démarré ou n'est pas joignable dans le système d'exploitation. Vérifiez le service agent dans la VM (par ex. `qemu-guest-agent` sous Linux).

**Pourquoi « n-a » dans la colonne agent ?**
Normal pour les conteneurs LXC, les VMs arrêtées et les templates : ils n'ont pas d'agent invité. Si vous voyez « n-a » sur une VM QEMU démarrée juste après un redémarrage du serveur, le cache agent n'est peut-être pas encore réchauffé — cliquez sur **Rafraîchir**.

**Pourquoi les disques ou les IPs sont-ils vides sur certaines VMs ?**
L'agent invité ne répond pas (VM arrêtée, agent non installé). La ligne reste affichée avec les données disponibles (statut, CPU, RAM, tags…).

**Pourquoi la colonne « Nom d'hôte » est-elle vide sur certaines VMs ?**
Pour les machines QEMU, cette colonne affiche le **hostname réel de l'OS**, lu via l'agent invité : les VMs arrêtées ou sans agent n'ont pas cette information (la configuration Proxmox ne fournit de hostname que pour les conteneurs LXC).

**Mon export ne contient pas toutes mes VMs ?**
Par défaut, l'export porte sur la **vue filtrée** (lignes affichées). Pour exporter tout le parc, passez la portée sur **Tout l'inventaire** — le fichier `…-complet-…` ignore la recherche et les filtres.

**Les données semblent anciennes ?**
L'inventaire est mis en cache **5 minutes** par endpoint, et la page affiche l'âge réel des données (« Données du … »). Cliquez sur **Rafraîchir** pour forcer un **recompute** (limité à un refresh forcé tous les 30 s par endpoint — anti-abus). Si un endpoint est indisponible, un bandeau le signale et la dernière valeur connue est servie en attendant.

### 9. Historique (INV-F5)

Un **snapshot journalier** du parc (une entrée par jour civil, **keep 30 jours** —
`data/inventory-history.jsonl`) est écrit par le worker des exports programmés.
Le panneau **« Historique »** permet de choisir deux jours (A = veille, B = jour)
et affiche le **diff** (machines ajoutées / supprimées / modifiées avec les champs
changés) + les KPIs du parc (total / VMs / LXC). Le diff est calculé côté client
par la fonction pure shared `inventoryDiff`.
