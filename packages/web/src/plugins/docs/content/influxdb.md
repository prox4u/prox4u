# InfluxDB 3 Core

Surveille la **santé** de la base de métriques **InfluxDB 3 Core** qui alimente tous les graphiques de Prox4u, permet d'**agir** dessus (flush, archivage, export, **sauvegarde / restauration** de bases, recréation / suppression de bases et tables) et — depuis la **v2** — de **diagnostiquer, redémarrer et réparer** le conteneur (WAL corrompus). Depuis la **v3**, la page est organisée en **onglets** (voir ci-dessous).

- **Qui s'en sert** : la **DSI / admin** qui surveille la base et intervient dessus, et le **NOC** qui suit la santé en continu.
- **Ce que ça fait** : Prox4u lit l'état de la base InfluxDB (état, version, file d'écriture, lignes abandonnées, latence, headroom fichiers), affiche son historique de santé (24 h / 7 j / 30 j), **suit le flux de données** (état du consolidateur + fraîcheur par nœud et par source), liste les bases et leur rétention, suit l'archivage CSV, propose des actions d'administration restreintes aux groupes autorisés, et (carte **Réparation & redémarrage**, admin strict) diagnostique le conteneur Docker, le redémarre et met en **quarantaine réversible** les WAL corrompus.

---

## Page par onglets (v3)

Depuis la **v3** du module (à activer par l'admin — onglet Administration → Versions), la page `/influxdb` est organisée en **onglets** sous la rangée de KPIs (toujours visible) :

- **Santé** : pertes & compteurs d'écriture, ressources serveur, réparation & redémarrage ;
- **Données** : historique de santé, fraîcheur, explorateur de bases, bases + archivage, consolidation, panneau Actions ;
- **Sauvegardes** : état des sauvegardes automatiques par base ;
- **Tâches** : tâches système InfluxDB ;
- **Instances** (admin uniquement) : ping + bases de chaque instance (instance globale + shards configurés) ;
- **Dimensionnement** : recommandations de taille.

L'état de la page voyage dans l'URL (vue partageable) : `?tab=` (onglet actif — défaut **Santé**), `?range=` (échelle des graphiques d'historique) et `?instance=` (sélection dans l'onglet Instances). Le rafraîchissement 30 s est **suspendu quand l'onglet du navigateur est caché** (reprise immédiate au retour) ; la page se recharge aussi après la fin d'une tâche. La **v2** reste disponible en rollback (pile verticale unique).

---

## Comment s'en servir

### 1. Consulter la santé de la base (tout le monde)

1. Ouvrez **InfluxDB** dans la barre latérale (route `/influxdb`).
2. La rangée de **KPIs** affiche l'état en direct :
   - **État** : En ligne / Hors ligne / Désactivé ;
   - **Version** (si l'API InfluxDB la fournit) ;
   - **File d'écriture** : lignes en attente d'écriture ;
   - **Lignes abandonnées** : lignes perdues (file saturée) — surligné si > 0 ;
   - **Latence requête** : durée de la dernière requête ;
   - **Headroom fichiers** : OK / À surveiller / Critique (marge avant la limite de fichiers InfluxDB).
3. La page se **rafraîchit toutes les 30 secondes**.

![Page InfluxDB — KPIs de santé](/screenshots/influxdb.png)

### 2. Consulter l'historique de santé

1. Dans la carte **Historique — santé InfluxDB**, choisissez la **fenêtre** : **24 heures**, **7 jours** ou **30 jours** (par graphique).
2. Cinq graphiques :
   - **File d'écriture** (lignes) ;
   - **Lignes abandonnées (cumul)** ;
   - **Lots en échec (cumul)** ;
   - **Latence requête** (ms) ;
   - **Débit d'écriture** (lignes/s).
3. **Trou dans la courbe = pas de données** (et non « zéro ») : quand le serveur ou InfluxDB s'est arrêté, les buckets concernés sont renvoyés `null` — la courbe s'interrompt et une **zone grisée** marque l'intervalle « pas de données ». Une panne ne ressemble donc plus à une « file vide ». Le débit d'écriture affiche aussi un trou après une interruption (débit inconnu, jamais un faux 0).

### 2bis. Pertes & compteurs d'écriture (fenêtres 24 h / 7 j / 30 j)

Les compteurs **abandonnées / lots en échec / lignes écrites** sont en **mémoire** : remis à zéro à chaque redémarrage de Prox4u. La carte **Pertes & compteurs d'écriture** affiche donc deux choses :

- **Depuis le démarrage (processus courant)** — les compteurs en mémoire, libellés explicitement ;
- **Pertes par fenêtre (24 h / 7 j / 30 j)** — calculées depuis la table `influxdb_self` (auto-télémétrie, persistée côté InfluxDB) : somme des **hausses de compteurs cumulés** entre buckets. Un **trou de collecte ne remet pas** le compteur à zéro (le delta se calcule jusqu'à la valeur connue suivante).
- **Remises à zéro détectées** : un compteur qui *baisse* = redémarrage Prox4u (le cumul repart de 0) — la carte l'indique (badge + note) : les pertes **antérieures au dernier redémarrage** dans la fenêtre ne sont alors pas accessibles (pertes partielles, résolution = bucket).

> Les fenêtres sont figées (24 h / 7 j / 30 j) et calculées côté serveur (cache 5 min) — trois requêtes `max(compteur)` par bucket sur `influxdb_self`. Si InfluxDB est indisponible, la carte affiche le message honnête (« aucune donnée ») et conserve les compteurs mémoire.

### 3. Suivre le flux de données (consolidation + fraîcheur)

Deux cartes complètent la santé globale :

**Consolidation** — l'état du consolidateur `raw` → `consolidated` (fenêtre de 5 min) :

- **badge d'état** : actif / inactif / **N échec(s) consécutif(s)** (en rouge) ;
- la **dernière donnée consolidée** et le **retard de consolidation** (sain ≈ la fenêtre, 5-10 min ; signalé en ambre au-delà de 30 min) ;
- le **dernier cycle** (durée + lignes écrites) et la **dernière erreur** le cas échéant ;
- l'**état par instance** (instance globale + chaque shard configuré) : lignes du dernier cycle + âge de la dernière réécriture réussie.

**Fraîcheur des données** — la donnée est-elle encore produite, **par nœud et par source** ? (complément essentiel en multi-clusters : la santé globale ne dit pas *quel* nœud s'est tu) :

- tableau **cluster × nœud × source** (10 sources : métriques nœuds/VM/réseau/latence API PVE — poller, capteurs/SMART/ZFS/unités systemd/système/I/O disques — agent Telegraf), avec l'âge du dernier point et un **état** — le bouton **« Infos »** (à côté des filtres) explique chaque état et chaque source :
  - 🟢 **OK** — donnée fraîche (âge ≤ 3 × l'intervalle attendu) ;
  - 🟠 **En retard** — donnée présente mais plus âgée que le seuil ;
  - 🟠 **Muet** — nœud attendu, cette source **inattendument** muette (le nœud écrit ailleurs) → vérifier l'écrivain (poller PVE ou Telegraf du nœud) ;
  - 🔴 **Jamais vu** — le nœud n'a **jamais** rien écrit sur aucune source (le plus grave) ;
  - ⚪ **Sans objet** — silence **attendu** : rien à produire pour ce nœud — `vm_metrics` sans **VM en marche** (une VM arrêtée ne produit pas de métrique runtime), ou `sensors` sur une **VM sans capteur de température** (Télégraf tournant ailleurs sur le nœud) ;
- **filtres par état** (chips) + compteurs d'en-tête ; les nœuds sont **liés vers leur page nœud** ;
- un widget **« Fraîcheur InfluxDB »** (magasin de widgets de la vue d'ensemble — add-only) résume la même donnée : KPIs d'état + **nœuds en problème** (liens node-ref) — les silences attendus (« Sans objet ») **ne comptent pas** comme problème.

> Les tables de **niveau cluster** sans dimension nœud (occupation des datastores) sont volontairement **exclues** de la fraîcheur par nœud — elles se lisent sur la page Stockage. Une table réellement absente d'un déploiement (ex. `zfs` sans ZFS) apparaît simplement « Muet » ou « Sans objet », jamais une erreur. La route `GET /api/influxdb/freshness` (cache serveur 1 min, fan-out sur les shards) alimente les deux affichages.

### 4. Consulter les bases et l'archivage

1. La carte **Bases** liste chaque base InfluxDB et sa **rétention** (« — » si inconnue — l'API InfluxDB 3 Core ne l'expose pas).
2. La carte **Archivage (consolidated → CSV)** affiche :
   - la **Dernière borne archivée** ;
   - le nombre de **Fichiers** et leur taille totale ;
   - le **Dossier** d'archivage.
3. La carte **Dimensionnement** (calculateur P3) recommande la config InfluxDB 3 Core adaptée au **parc réel** (VMs / nœuds / datastores du dernier poll + tick) : **file d'écriture**, **flush**, **query-file-limit**, **rétention** — avec la **justification** (repliable) et des **avertissements** si la config actuelle est sous-dimensionnée. Utile avant un déploiement prod (dimensionner sans deviner).

### 4bis. Explorateur de bases & ressources serveur

**Explorateur de bases** (lecture seule, ouvert à toutes les sessions) — la carte **Explorateur de bases** parcourt les tables d'une base (**raw** / **consolidated**, sélecteur) :

- **schéma** : tags et champs typés (survol = liste complète avec types) ;
- **stats bornées** : nombre de **lignes**, **première** et **dernière** donnée — calculées à la demande (une requête `count/min/max` par table, passées par le **budget de requêtes InfluxDB** — concurrence bornée, priorité aux interactions), **cache serveur 15 min** par base ; une table illisible ou dont les stats échouent affiche « — » (jamais un faux 0) ;
- **aperçu** : bouton **Aperçu** par table → modale avec les **50 dernières lignes** (colonnes tronquées à 200 caractères ; « 50 lignes affichées — la table peut en contenir davantage » si la limite est atteinte).

**Ressources serveur** — la carte **Ressources serveur (InfluxDB)** lit `/metrics` (Prometheus, Bearer) d'InfluxDB 3 Core et n'affiche **que ce qui est disponible** : pool mémoire **DataFusion** (borne + réserve), **cache Parquet** (taille, fichiers, **taux de hit**), écritures serveur cumulées (**octets, lignes, lignes rejetées** — depuis le démarrage d'InfluxDB). InfluxDB 3 Core **n'expose pas de CPU processus** ; si `/metrics` est injoignable, la carte le dit honnêtement (aucune valeur inventée).

### 5. Agir sur la base (groupes autorisés)

Le panneau **Actions** n'est visible que si votre compte est **admin** ou membre d'un des groupes autorisés (défaut : **Administrateurs**, **Exploitations**).

1. **Toutes les actions passent par une étape de validation** : avant l'exécution, un dialog explique **ce qui va se produire** et l'**impact** (réversible ou non), avec un **niveau de risque** (🟢 Sûre / 🟠 Attention / 🔴 Critique) et les paramètres de l'action — boutons **Annuler / Continuer**. Depuis **INF-F**, les actions « Sauvegarder une base », « Recréer une base », « Supprimer une base » et « Supprimer une table » exposent en plus un sélecteur **« Instance »** (instance cible — visible **uniquement si des shards sont configurés**, sinon : instance globale, comportement historique exact) ; la **pré-sauvegarde** des actions destructives suit la même cible ; la restauration gérait déjà sa cible d’instance (inchangée) ; un id inconnu → refus **400**.
2. **Actions sûres** (🟢) :
   - **Forcer un flush** : vide immédiatement la file d'écriture ;
   - **Archiver maintenant** : déclenche un cycle d'archivage ;
   - **Exporter** : exporte **une ou plusieurs tables** de la base `consolidated` sur une période (**Du**, **Au**), au **format CSV ou Parquet** — une **liste de tables** (choix multiple + **Toutes**) ; le **ZIP** (CSV : 1 fichier par table ; Parquet : 1 fichier par tranche de 30 j) est **téléchargé automatiquement** dans le dossier de téléchargements du navigateur. L'export s'exécute en **tâche** (cf. [§6 — Suivi des tâches](#6-suivi-des-tâches-système)) : le fichier temporaire côté serveur est supprimé après l'envoi, mais une **copie (artefact) est conservée 7 jours** — re-téléchargeable depuis la carte « Tâches système ». Le **résultat** de l'action affiche le nombre de tables (et de lignes en CSV) exportées.
   - **Sauvegarder une base** : crée une **sauvegarde complète** d'une base (toutes les tables, historique complet) — un **ZIP persistant** (`1 CSV par table`) + son **manifeste compagnon** (`.json` à côté du ZIP) sont conservés **sur le serveur** (dossier de sauvegardes). L'opération s'exécute en **tâche** : progression table par table, **annulable** (cf. [§6 — Suivi des tâches](#6-suivi-des-tâches-système)). Le **résultat** affiche le nom du fichier + un lien **Télécharger** (optionnel) pour le récupérer dans le navigateur.
3. **Actions d'attention** (🟠) :
   - **Réinitialiser l'archivage** : relance l'archivage depuis le début (prochain cycle plus long) ;
   - **Restaurer une base** : réinjecte les données d'une **sauvegarde** (choisie dans la liste des sauvegardes du serveur). La **restauration maîtrisée** offre trois **cibles** :
     - **Base d'origine** (défaut) : la base est recréée si absente ; si les tables existent déjà, les lignes sont **ajoutées** (doublons possibles) ;
     - **Nouvelle base** : restaure vers une base **nouvelle** au nom saisi (ex. `restore_20261227`) — refusé (409) si cette base existe déjà (pas d'écrasement silencieux) ;
     - **Remplacement** (destructif) : crée d'abord une **copie de sécurité** de la base d'origine, puis **vide les tables sélectionnées** avant de restaurer.
     On peut **restreindre les tables** (cases cochées depuis le manifeste, avec le nb de lignes) et borner une **plage de dates** optionnelle (incluse à gauche, exclusive à droite) — des **plages PAR table** sont aussi possibles (section repliable « Plages par table (optionnel) » : champs vides = plage globale, une plage par table prime sur la globale). Le bouton **« Essai à blanc »** lit la sauvegarde **sans rien écrire** et affiche un **rapport** : lignes valides / ignorées **par raison** (horodatage absent, aucun champ, hors plage, refusée par InfluxDB), conformité du **schéma**, lignes à horodatage **sous-seconde** — par défaut les **nanosecondes du backup sont préservés** à la restauration (case « Tronquer à la seconde » = comportement historique ; le rapport marque « ns préservés » les tables concernées), étiquettes vides omises et avertissements. Depuis **INF-F**, la **cible d'écriture** est exposée dans le dialogue : sélecteur « Cible de la restauration » (instance du manifeste par défaut, globale, ou shards configurés) avec confirmation dédiée quand l'override diffère du manifeste ; le rapport indique l'**instance d'écriture effective**. La restauration s'exécute en **tâche** — **annulable** tant qu'elle tourne (cf. [§6 — Suivi des tâches](#6-suivi-des-tâches-système)) ; un redémarrage du serveur pendant l'opération la marque « interrompue par un redémarrage ».
4. **Actions critiques** (🔴, irréversibles) — **recréer une base, supprimer une base, supprimer une table** : chacune exige de **retaper le nom** (base ou table) pour débloquer **Continuer** (geste explicite) et affiche dans la validation l'**impact « N tables »** concernées. Une **sauvegarde préalable** (copie de sécurité) est proposée :
   - **Recréer une base** : supprime puis recrée la base (données perdues), avec une **rétention** optionnelle (ex. `2y`, `365d` — vide = infinie) — case **« Sauvegarder une copie de sécurité »** **cochée par défaut** ;
   - **Supprimer une base** : supprime définitivement la base et toutes ses tables — case **« Sauvegarder une copie de sécurité avant suppression »** **décochée par défaut** (geste explicite requis) ;
   - **Supprimer une table** : supprime définitivement une table d'une base — case **« Sauvegarder une copie de sécurité »** **cochée par défaut**.
   Lorsque la sauvegarde préalable est effectuée, le **résultat** propose le **Télécharger** de la copie.
5. Le **résultat** de chaque action s'affiche (succès / échec) et la page se rafraîchit.

### 6. Suivi des tâches système

Les **actions lourdes** (sauvegarde, restauration, export, archivage) s'exécutent en **tâches** — la carte **« Tâches système »** (sous le panneau Actions) liste les **10 dernières** :

- **nature** (Sauvegarde / Restauration / Export / Archivage) + sa **cible** (base, fichier, tables × période) ;
- **statut** : En file / En cours / Terminée / Échec / Annulée (badge coloré) ;
- **progression** table par table pendant l'exécution (`4/10 — sensors`) ;
- **durée** et **heure** de création ;
- **Télécharger** : la sauvegarde (ZIP persistant) ou l'export (**artefact conservé 7 jours**) ;
- **Annuler** (groupes autorisés, tâche active) : annulation **coopérative** — l'opération s'arrête entre deux tables, sans fichier tronqué.

La carte se **rafraîchit toutes les 5 secondes** quand une tâche est active (sinon 30 s comme la page). Une tâche **en échec** affiche son message (ex. « interrompue par un redémarrage du serveur »). **Une seule tâche lourde à la fois** : une seconde soumission pendant qu'une tâche tourne est refusée (409 « occupé », ou « doublon » si c'est la même cible).

### 7. Sharding multi-InfluxDB par endpoint (admin)

Quand un seul nœud InfluxDB ne suffit plus (volume d'écriture, headroom fichiers, performance des requêtes), les métriques peuvent être **réparties sur plusieurs instances InfluxDB** — une par endpoint. La fonctionnalité est **dormante par défaut** : sans shard configuré, tout transite par l'instance globale (zéro changement de comportement).

1. Ouvrez **Administration** → onglet **Shards InfluxDB** (rôle admin).
2. **Ajouter un shard** : choisissez l'**endpoint** (menu déroulant), l'**URL de l'instance** (`https://hote:8181`), et éventuellement le **token** (vide = token global), les **bases raw / consolidée** (vide = globales) et le **certificat CA**.
3. **Tester** la connexion (ping), **modifier**, **retirer** le shard, ou **Tout retirer** (retour à l'instance unique).
4. La config est persistée dans `data/influx-shards.json` et le routeur est **rechargé à chaud** (sans redémarrage). La santé de chaque shard (ping / version / bases / file d'écriture) est visible dans la réponse `GET /api/influxdb` (champ `shards`).

**Comment ça marche** :
- **Écritures** : les métriques API PVE du poller pour un endpoint vont dans le shard de cet endpoint (s'il est configuré), sinon dans l'instance globale.
- **Lectures** : Prox4u interroge l'instance globale **et** tous les shards (fan-out) et fusionne les résultats — l'historique reste **complet** (les données pré-sharding, dans le global, sont incluses).
- **Données Telegraf** (capteurs nœuds) : écrites directement par l'agent Telegraf de chaque nœud. Pour les sharder, il faut **reconfigurer Telegraf sur chaque nœud** pour qu'il pointe vers le shard de son endpoint (étape de déploiement — Phase 1).
- **Consolidation / archivage** : chaque instance consolide et archive ses propres données (les shards écrivent dans un sous-dossier `/<endpointId>/`).

> **À noter** : activer le sharding (déployer les instances par endpoint + reconfigurer Telegraf + décider de la migration de l'historique) est une étape de **déploiement** (Phase 1), pas un simple clic. Le code de la Phase 0 est en place et dormant.

#### Runbook — activer le sharding en production (préflight INF-F)

Checklist AVANT de router un endpoint vers une instance dédiée :

1. **Instance joignable** : URL + token + CA de chaque instance testés via
   **Administration → « Shards InfluxDB » → Tester** (ping / bases / file
   d'écriture) — une URL invalide routing les écritures dans le vide
   (déjà constaté en recette : ping false, dropped > 0) ;
2. **Sauvegarder chaque instance AVANT activation** : politique de sauvegarde
   par base (§10) + une sauvegarde manuelle de chaque base — la restauration
   est routée par l'instance nommée dans le manifeste (INF-F) ;
3. **Reconfigurer Telegraf par nœud** vers le shard de son endpoint
   (`60-telegraf-nodes.sh`, `INFLUX_URL`) — les capteurs sont écrits
   DIRECTEMENT par les agents, pas par Prox4u ;
4. **Migration historique : aucune nécessaire** — les lectures fan-out
   incluent l'instance globale (données pré-sharding) ;
5. **Activer** : ajouter le shard (UI admin), vérifier sa santé
   (`GET /api/influxdb`, champ `shards` : ping / databases / queue),
   surveiller `dropped` / `failedBatches` ;
6. **Rollback** : retirer le shard (UI admin, rechargement à chaud) — les
   écritures retournent au global, les lectures restent complètes (fan-out) ;
   les données déjà shardées restent lisibles.

### 8. Réparation & redémarrage (WAL corrompus) — admin

> Nouveauté de la **v2 InfluxDB** (route `/influxdb`). La carte **« Réparation & redémarrage »** automatise le diagnostic, le redémarrage et la mise en quarantaine réversible des WAL corrompus (crash-loop au démarrage, arrêt d'hôte) — quel que soit le mode de déploiement (§9).

1. **Diagnostiquer** (groupes autorisés) : la carte affiche l'état du **conteneur Docker** (statut, santé, nombre de redémarrages), le compteur de **WAL corrompus** (détectés dans les logs du conteneur) et de **WAL à 0 octet** (scan disque), ainsi que les entrées de **quarantaine** récentes. Le bouton **Diagnostiquer** (ou l'icône rafraîchir) recalcule cet état.
2. **Redémarrer** (admin) : `docker restart -t 60` du conteneur + attente que la base redevienne joignable. Court arrêt des écritures/lectures de métriques (~30-60 s), **aucune donnée perdue**.
3. **Réparer les WAL** (admin) : arrête le conteneur, met en **quarantaine** les fichiers WAL corrompus ou à 0 octet (**déplacement réversible** vers `data/influx-quarantine/<horodatage>/` — **jamais de suppression**), puis redémarre. Sur un conteneur **sain**, c'est un no-op propre (redémarrage quand même).
4. Chaque opération passe par une **étape de validation** (ce qui va se produire + impact + niveau de risque) ; le **rapport** s'affiche ensuite : message du serveur, durée, santé, nombre de WAL mis en quarantaine (et fichiers non déplaçables s'il y en a), plus les **dernières lignes de logs** en cas d'échec.

> **Droits (admin strict)** : le diagnostic est accessible aux groupes autorisés (`canAct`), mais les boutons **Redémarrer / Réparer** ne sont rendus que pour un **administrateur** (contrôle serveur explicite en plus du garde de groupe). Chaque tentative est tracée dans l'**audit admin** — y compris en cas d'échec.

> **Docker indisponible** : si le serveur n'a pas accès au CLI docker (déploiement conteneurisé, etc.), la carte affiche un **bandeau de dégradation** + un **runbook manuel** repliable (5 commandes docker à suivre à la main).

> **Configuration** : nom du conteneur (`.env` `INFLUX_CONTAINER_NAME`, défaut `prox4u-influxdb`) et dossier de données (`.env` `INFLUX_DATA_DIR`, défaut `data/influxdb`). Le service du compose porte `stop_grace_period: 60s` — le temps pour InfluxDB de vider (flush) ses WAL proprement à l'arrêt, évitant leur corruption lors d'un arrêt d'hôte.

### 9. Procédure par scénario de déploiement (docker · systemd · SSH · Kubernetes)

La carte « Réparation & redémarrage » ne dépend plus de docker : elle suit le **mode de
déploiement** configuré (`INFLUX_DEPLOY_MODE`, défaut `docker` = comportement historique).
Les **lectures** (santé, requêtes, archivage) sont **indépendantes du mode** — `INFLUX_URL`
désigne toujours le point d'entrée HTTP d'InfluxDB, qu'il soit local ou distant.
Choisissez la colonne de votre scénario :

| Étape | `docker` (compose même machine) | `systemd` (package hôte Prox4u) | `ssh-systemd` (package serveur autre) | `ssh-docker` (compose serveur autre) | `k8s` (Kubernetes) |
|---|---|---|---|---|---|
| **1. Config `.env`** | `INFLUX_DEPLOY_MODE=docker` · `INFLUX_CONTAINER_NAME` · `INFLUX_DATA_DIR` | `INFLUX_DEPLOY_MODE=systemd` · `INFLUX_SYSTEMD_UNIT=influxdb3` · `INFLUX_DATA_DIR` (chemin hôte) | `INFLUX_DEPLOY_MODE=ssh-systemd` · `INFLUX_SSH_TARGET=user@hôte` (+ `INFLUX_SSH_KEY`) · `INFLUX_SYSTEMD_UNIT` · `INFLUX_DATA_DIR` (chemin **absolu distant**) | `INFLUX_DEPLOY_MODE=ssh-docker` · `INFLUX_SSH_TARGET` (+ clé) · `INFLUX_CONTAINER_NAME` · `INFLUX_DATA_DIR` distant | `INFLUX_DEPLOY_MODE=k8s` · `INFLUX_K8S_POD` (+ `INFLUX_K8S_NAMESPACE`) · `INFLUX_DATA_DIR` (chemin dans le pod) |
| **2. Appliquer** | redémarrer le service Prox4u | idem | idem | idem | idem |
| **3. Vérifier l'état** | carte (badge Docker + conteneur) ou `docker ps` | carte (badge « Service systemd ») ou `systemctl status <unité>` | carte (« Service distant ») ou `ssh <cible> -- systemctl status <unité>` | carte (« Conteneur distant ») ou `ssh <cible> -- docker ps` | carte (« Pod Kubernetes ») ou `kubectl get pod <pod>` |
| **4. Redémarrer** | carte (admin) ou `docker restart -t 60 <conteneur>` | carte (admin) ou `systemctl restart <unité>` | carte (admin) ou `ssh <cible> -- systemctl restart <unité>` | carte (admin) ou `ssh <cible> -- docker restart -t 60 <conteneur>` | carte (admin) ou `kubectl delete pod <pod>` |
| **5. Réparer les WAL (auto)** | carte (admin) — quarantaine locale `data/influx-quarantine/` | carte (admin) — quarantaine locale | carte (admin) — quarantaine **distant** via `ssh … -- mv` | carte (admin) — quarantaine **distant** via `ssh … -- mv` | carte (admin) — quarantaine **dans le pod** via `kubectl exec … -- mv` (volume PVC : survit au pod) |
| **6. Réparer les WAL (manuel — D2)** | runbook carte (commandes docker) | runbook carte (`systemctl stop` → `mv` → `start`) | `ssh <cible> -- systemctl stop <unité>` → `ssh <cible> -- mv <wal> <quarantaine>/` → `ssh <cible> -- systemctl start <unité>` | `ssh <cible> -- docker stop -t 60 <conteneur>` → `ssh <cible> -- mv <wal> <quarantaine>/` → `ssh <cible> -- docker start <conteneur>` | `kubectl exec <pod> -- mv <wal> <quarantaine>/` → `kubectl delete pod <pod>` |
| **7. Contrôler la santé** | bandeau carte + `/api/health` Prox4u + `curl -sk https://<influx>:8181/health` | idem | idem (santé = HTTP, donc distante sans SSH) | idem | idem |

> **Modes distants (SSH / k8s)** : l'authentification SSH est en `BatchMode=yes` — **jamais
> de demande interactive** ; sans clé acceptée par la cible, les opérations échuent
> explicitement (le diagnostic et le runbook manuel restent disponibles). La quarantaine
> reste **réversible** dans tous les modes (déplacement, jamais de suppression).

#### Limites & sauvegardes automatiques

La carte **ne restaure pas les données** : les WAL mis en quarantaine ne sont pas
réinjectés — la perte possible s'étend aux données écrites depuis la **dernière
sauvegarde**. Pour la limiter au minimum :

- **Sauvegardes automatiques** (lot 4a) : chaque cycle sauvegarde l'**instance
  globale et chaque shard** × leurs bases **raw/agg/rrd** (ZIP + manifeste —
  restaurable depuis le panneau Actions). **Activées par défaut** : intervalle
  **24 h**, conservation **7** par (instance, base) — la fenêtre de perte est
  donc **≤ intervalle**.
- **Configuration** : onglet **Administration → « InfluxDB »** (section
  « Sauvegardes automatiques InfluxDB »)
  (admin) — activation, intervalle (1–720 h), conservation. Ou `.env` (valeurs
  initiales) : `INFLUX_BACKUP_INTERVAL_HOURS` (défaut `24`, `0` = désactivé au
  démarrage) et `INFLUX_BACKUP_KEEP_PER_DB` (défaut `7`).
- **Purge** : seules les sauvegardes **automatiques** au-delà de la conservation
  sont supprimées (par instance × base) ; les sauvegardes **manuelles** ne sont
  **jamais** purgées.
- **Hors périmètre** : la cause racine d'une corruption (disque, coupure
  brutale…) n'est pas corrigée — en cas de récidive, diagnostiquer l'hôte ;
  le redémarrage/la réparation ne ciblent que l'instance **globale** configurée
  (les shards se gèrent comme des instances distinctes).
  *Politiques par base, rétention, vérification SHA-256, copie externe et
  suppression : voir la [§10 — Sauvegardes automatiques & politique par base](#10-sauvegardes-automatiques--politique-par-base).*

### 10. Sauvegardes automatiques & politique par base

La carte **« Sauvegardes »** (page InfluxDB) rapporte l'état de la politique
de sauvegarde automatique par **(instance, base)** : dernière sauvegarde
**automatique** réussie (date, taille, tables/lignes), état dérivé
(**OK / en échec / en retard / jamais**), prochaine exécution, planification
effective, états de **vérification** et de **copie externe**, espace disque
(dossier de sauvegarde + dossier de copie) et résumé du dernier cycle.
Une section **« Autres sauvegardes (manuelles et importées) »** liste en
dessous les sauvegardes **non automatiques** (jamais purgées par la rétention),
avec leur origine (manuelle / importée) et leur suppression manuelle
(confirmation 🟠 intégrée).

#### Politique par base (admin)

Onglet **Administration → « InfluxDB » → « Politique par base »** : une base
listée suit **SA politique** — elle est **exclue de l'intervalle global** (pas
de double sauvegarde) ; les bases non listées conservent **l'intervalle
global** :

- **Planification** : `daily` (chaque jour à HH:MM), `weekly` (chaque
  **jour de semaine** à HH:MM) ou **`cron`** (expression 5 champs
  `minute heure jour mois jourSemaine`, heure locale du serveur ; règle Vixie :
  jour **et** jour de semaine restreints = OU) — expression invalide →
  rejet 400 explicite ;
- **Rétention** : **nombre** (1–365) et/ou **jours** (1–3650) — vide = repli
  sur la conservation globale ; les deux se cumulant, **le plus strict purge** ;
  seules les sauvegardes **automatiques** sont purgées (manuelles, importées
  et anciennes ne le sont **jamais**) ;
- **Tables** : sous-ensemble optionnel (cases cochées chargées depuis la base) —
  le manifeste ne liste que le réellement sauvegardé ;
- **Plages par table** (optionnel) : pour chaque table sélectionnée, une
  fenêtre **du / au** (locale) borne sa sauvegarde — `[du, au)` ; champs vides
  = table complète. Le **manifeste compte les lignes réellement écrites**
  (les lignes hors plage ne sont pas dans le CSV) ;
- **Activée** : désactive temporairement une entrée sans la supprimer — une
  entrée désactivée est **réellement ignorée** par le planificateur (avant :
  le champ « Activée » était ignoré — la politique s’appliquait quand même) ;
- **Instances ciblées** (INF-F) : une entrée peut borner sa portée à des
  **instances** précises — bloc repliable « Instances ciblées » dans l’éditeur
  (cases à cocher = **shards configurés** ; « aucun shard configuré » si le
  sharding est dormant) ; **vide / absent = toutes les instances**
  (comportement historique inchangé) ; si une entrée générale et une entrée
  ciblée existent pour la même base, la **ciblée prime** pour les instances
  listées ; deux politiques ne peuvent pas couvrir la même instance
  (recouvrement **refusé** à la validation) ; l’instance **globale** n’est
  jamais ciblable par `endpoints` ; un id de shard inconnu (shard non
  configuré) → refus **400** explicite.

La rétention s'exécute **après chaque sauvegarde réussie** (automatique
**ou manuelle**), **jamais après un échec**.

#### Intégrité SHA-256 & vérification

Chaque nouvelle sauvegarde porte l'**empreinte SHA-256** du ZIP final dans son
**manifeste compagnon** (`.manifest.json` — le manifeste interne au ZIP ne
peut pas contenir sa propre empreinte). Deux façons de vérifier :

- le bouton **« Vérifier »** (carte, admin) ou l'enchaînement automatique
  **« Vérifier automatiquement après chaque sauvegarde »** (config globale) :
  le ZIP est **relu en flux** (empreinte + comptage des lignes CSV vs
  manifeste) — tâche système, annulable ; résultat (OK/échec + détail) persisté
  dans le compagnon et affiché sur la carte. Les vieilles sauvegardes
  **sans empreinte** : **contrôle des lignes seul** ;
- l'alarme Centreon **`influx_backup_age_hours`** : âge (en heures) de la
  dernière sauvegarde réussie des groupes **activés** — le maillon faible
  (valeur serveur globale, cible cluster).

#### Copie externe (jamais bloquante)

Le champ **« Dossier de copie externe »** (ou l'env `INFLUX_BACKUP_COPY_DIR`,
ex. montage NFS) : après chaque sauvegarde réussie (+ vérification si
activée), le ZIP et son compagnon sont copiés **atomiquement** (`.tmp-` →
rename). **Tout échec est non bloquant** (cible absente, permissions, disque
plein) : état « copie en échec — motif » sur la carte + journal en avertissement,
**sauvegarde/rétention/vérification continuent normalement**. Vide = copie
désactivée.

**Réessai borné** : une copie en échec est retentée automatiquement au plus
**3 fois**, avec au moins **15 minutes** entre deux tentatives (anti-tempête
si la cible reste injoignable) ; le compteur de tentatives est affiché. Une
fois le cap atteint, seul le bouton **« Recopier »** (carte, admin — sans
limite) relance la copie manuellement.

#### Suppression manuelle & garde-fous

- **« Supprimer »** (carte, admin) : suppression irréversible d'une sauvegarde
  (ZIP + compagnon), avec **confirmation intégrée** et avertissement s'il
  s'agit de la **dernière** sauvegarde de la base — tracée dans l'audit admin
  (`influxBackup.delete`) ;
- **garde d'espace disque** : avant toute planification, si l'espace libre est
  inférieur à `max(2 GiB, 1,25 × dernière sauvegarde)`, le groupe est **sauté**
  (état sur la carte, pas de tâche en échec) ;
- **fichiers `.part` orphelins** : les fichiers tronqués de plus de 10 minutes
  sont supprimés au démarrage du worker.

#### Import d'une sauvegarde externe

Le bouton **« Importer une sauvegarde »** (carte, admin) téléverse un ZIP
Prox4u (manifeste interne **requis** — un ZIP sans manifeste Prox4u est refusé) :
le fichier est streamé sur le serveur (jamais chargé en mémoire), renommé
`backup-import-…zip` et marqué **importé** — il n'est **jamais purgé**
automatiquement et reste **restaurable** comme une sauvegarde classique.
Taille bornée (4 Go) ; chaque import est tracé dans l'audit admin
(`influxBackup.import`).

---

## Ce qui se passe en fond

Prox4u écrit en continu les métriques Proxmox dans InfluxDB 3 Core, puis les consolide et les archive :

| Événement | Quand | Détail |
|---|---|---|
| **Écriture des métriques** | à chaque tick du poller | les métriques Proxmox entrent dans la **file d'écriture** InfluxDB |
| **Auto-telemetry** | à chaque tick | 1 ligne `influxdb_self` dans la base `raw` (file, abandons, latence) — alimente les graphiques |
| **Consolidation** | fenêtre de **5 min** | agrège la base `raw` (31 j) vers la base `consolidated` (rétention infinie) |
| **Archivage CSV** | toutes les **6 h** | exporte par incréments les données `consolidated` plus anciennes que **90 j** en CSV |
| **Ping de santé** | toutes les **60 s** | vérifie que la base répond (mis en cache, ne bloque jamais le tick) |

**Alertes** : Prox4u lève 3 alertes automatiques — **InfluxDB indisponible** (repli RRD actif), **lignes de métriques abandonnées** (file saturée), **limite de fichiers approchée** (requêtes long terme).

**Actions lourdes = tâches** : sauvegarde, restauration, export et archivage manuel s'exécutent en **tâches système** persistées — **une à la fois** (verrou). Écriture en **flux** sur disque (jamais de ZIP entier en mémoire), fichier temporaire `.part` **renommé** à la fin (jamais de ZIP tronqué), **manifeste compagnon** (`.json` à côté du ZIP des sauvegardes — la liste et la restauration n'ont pas besoin de décompresser), **artefacts d'export conservés 7 jours** (re-téléchargeables depuis la carte « Tâches système »), et toute tâche active retrouvée au **redémarrage** est marquée « interrompue par un redémarrage du serveur ».

**Flux** : poller Proxmox → file d'écriture InfluxDB → base `raw` → consolidateur (5 min) → base `consolidated` → archiver (6 h) → CSV.

**Repli** : si InfluxDB est indisponible, l'historique bascule automatiquement sur les **RRD Proxmox** (`source: 'rrd'`) — jamais de crash.

---

## Configuration (récap)

| Paramètre | Où | Défaut |
|---|---|---|
| Groupes autorisés aux actions | `.env` `INFLUX_ACTION_GROUPS` | `Administrateurs,Exploitations` |
| Intervalle d'archivage | `.env` `INFLUX_ARCHIVE_INTERVAL_HOURS` | 6 h |
| Âge minimal archivé | `.env` `INFLUX_ARCHIVE_AGE_DAYS` | 90 j |
| Dossier d'archivage | `.env` `INFLUX_ARCHIVE_DIR` | `data/influx-archive` |
| Dossier de sauvegardes | `.env` `INFLUX_BACKUP_DIR` | `data/influx-backups` |
| Nom du conteneur Docker (réparation) | `.env` `INFLUX_CONTAINER_NAME` | `prox4u-influxdb` |
| Dossier de données hôte (WAL, réparation) | `.env` `INFLUX_DATA_DIR` | `data/influxdb` |
| Mode de déploiement (réparation, chantier 31) | `.env` `INFLUX_DEPLOY_MODE` | `docker` |
| Unité systemd (modes systemd / ssh-systemd) | `.env` `INFLUX_SYSTEMD_UNIT` | `influxdb3` |
| Cible SSH `user@hôte` (modes ssh-*) | `.env` `INFLUX_SSH_TARGET` | vide |
| Clé SSH optionnelle (modes ssh-*) | `.env` `INFLUX_SSH_KEY` | vide |
| Pod Kubernetes (mode k8s) | `.env` `INFLUX_K8S_POD` | vide |
| Namespace Kubernetes optionnel (mode k8s) | `.env` `INFLUX_K8S_NAMESPACE` | vide |
| Intervalle des sauvegardes auto (heures, lot 4a) | `.env` `INFLUX_BACKUP_INTERVAL_HOURS` | `24` (`0` = désactivé au démarrage) |
| Conservation des sauvegardes auto par base | `.env` `INFLUX_BACKUP_KEEP_PER_DB` | `7` |
| Base consolidée | `.env` `INFLUX_AGG_DB` | `consolidated` |
| Shards par endpoint | `data/influx-shards.json` (UI admin) | vide (dormant) |
| Fenêtre de consolidation | code (fixe) | 5 min |
| Chunk de requête | `.env` `INFLUX_QUERY_CHUNK_DAYS` | 30 j |
| Limite de fichiers requête | `.env` `INFLUX_QUERY_FILE_LIMIT` | 10 000 |

---

## Limites connues

- **Version « — »** : certaines versions d'InfluxDB 3 Core ne renvoient pas la version (`/api/v3/server-info` en 404) → affichée « — ».
- **Rétention immuable** : en Core, la rétention d'une base existante ne peut pas être modifiée — pour la changer, il faut **recréer** la base (données perdues).
- **Actions restreintes** : sans rôle admin ni groupe autorisé, le panneau **Actions** est masqué (403 côté API).
- **Export CSV/Parquet (ZIP)** : l'export ad-hoc produit, au **format CSV** (1 fichier par table) ou **Parquet** (1 fichier par tranche de 30 j, ~×3 plus compact, lecture analytique DuckDB/Excel), un **fichier ZIP** **téléchargé directement** dans le navigateur. Le fichier temporaire côté serveur est **supprimé après l'envoi** ; une **copie (artefact) est conservée 7 jours** puis purgée automatiquement — re-téléchargeable depuis la carte « Tâches système » dans cette fenêtre.
- **Une seule tâche lourde à la fois** : pendant qu'une sauvegarde / restauration / export tourne, une nouvelle soumission est refusée (409 « occupé », ou « doublon » si c'est la même cible).
- **Annulation coopérative** : **Annuler** arrête l'opération **entre deux tables / tranches** (jamais à mi-écriture) — la tâche devient « Annulée », le fichier temporaire est nettoyé.
- **`.part` orphelins après un kill** : un redémarrage brutal du serveur pendant une tâche laisse son fichier temporaire `.part` sur disque (la tâche est marquée « interrompue » au redémarrage) — résidu mineur à supprimer à la main (nettoyage automatique au boot : suivi éventuel).
- **Restauration — limites** : depuis **INF-D V2 (plan 65)**, les **nanosecondes du backup sont préservés** par défaut (case « Tronquer à la seconde » = comportement historique à la seconde) ; les **plages par table** priment sur la plage globale (liste blanche = tables du manifeste) ; l'écriture suit **l'instance nommée dans le manifeste** (routage shard-aware, INF-F) avec **override** par sélecteur (manifeste / globale / shards configurés).

---

## FAQ / dépannage

**La page affiche « InfluxDB désactivé » ?**
InfluxDB n'est pas activé (ou en mode mock) : la page est en lecture seule et l'historique bascule sur le repli RRD Proxmox. Activez InfluxDB côté serveur pour retrouver les KPIs et les actions.

**Le KPI « Lignes abandonnées » est > 0 ?**
La file d'écriture s'est saturée : des lignes de métriques ont été perdues. Utilisez **Forcer un flush** pour vider la file et vérifiez que la base répond (**État** = En ligne). L'alerte « lignes abandonnées » est levée automatiquement.

**Le KPI « Headroom fichiers » est « À surveiller » / « Critique » ?**
Les requêtes long terme s'approchent de la limite de fichiers InfluxDB 3 Core. Réduisez la fenêtre des graphiques, ou augmentez `INFLUX_QUERY_FILE_LIMIT` / diminuez `INFLUX_QUERY_CHUNK_DAYS`. L'alerte « limite de fichiers » est levée automatiquement.

**Une source affiche « Muet », « Jamais vu » ou « Sans objet » dans la carte Fraîcheur ?**
- **Sans objet** (gris) : silence **attendu**, rien à signaler — le nœud n'a pas de VM en marche (pas de `vm_metrics`) ou est une VM sans capteur de température (`sensors`).
- **Muet** (ambre) : le nœud est attendu mais n'a écrit **cette** source dans la fenêtre 24 h **alors qu'il écrit d'autres sources**. Vérifiez l'écrivain concerné : **poller** (Prox4u — métriques API PVE) ou **Telegraf** (agent du nœud — capteurs/SMART/etc.).
- **Jamais vu** (rouge) : le nœud n'a écrit sur **aucune** source — le plus grave (nœud hors service, Telegraf absent). Investiguez.

**Le panneau « Actions » n'apparaît pas ?**
Votre compte n'est ni **admin** ni membre d'un des groupes de `INFLUX_ACTION_GROUPS`. Demandez à un admin de vous ajouter au groupe (défaut : **Administrateurs**, **Exploitations**).

**Comment exporter un historique précis ?**
**Exporter** : cochez les **tables** voulues dans la liste (base `consolidated` — choix multiple ou **Toutes**), la période **Du / Au**, le **format** (CSV ou Parquet), et validez. Le **ZIP** est **téléchargé automatiquement** dans le dossier de téléchargements du navigateur ; l'export passe par une **tâche** (progression en direct, copie re-téléchargeable **7 jours** depuis la carte « Tâches système »).

**Comment changer la rétention d'une base ?**
En Core la rétention est immuable : utilisez **Recréer une base** avec la nouvelle **rétention** (ex. `2y`, `365d`). La base est supprimée puis recréée — les données existantes sont perdues.

**Comment sauvegarder une base avant de la supprimer ?**
Deux façons : **Sauvegarder une base** (action 🟢, crée un ZIP persistant sur le serveur, téléchargeable), ou **Supprimer une base** en cochant **« Sauvegarder une copie de sécurité avant suppression »** (la sauvegarde est créée juste avant le drop). Le ZIP contient **1 CSV par table** ; un **manifeste compagnon** (`.json` écrit à côté du ZIP — schéma des tables, dates, tailles) accompagne chaque sauvegarde : c'est lui qui permet la **liste** et la **restauration** sans décompresser le ZIP.

**Comment restaurer une base supprimée ?**
**Restaurer une base** (action 🟠) : choisissez la **sauvegarde** dans la liste (les sauvegardes du serveur sont listées avec leur date, base, nombre de tables/lignes). La **restauration maîtrisée** laisse choisir la **cible** : la **base d'origine** (recréée si absente ; les lignes existantes sont **ajoutées**, doublons possibles), une **nouvelle base** (nom saisi — refusée si elle existe déjà), ou le **remplacement** (copie de sécurité d'abord, puis les tables sélectionnées sont vidées et restaurées — restauration propre sans suppression manuelle). Vous pouvez restreindre les **tables** et borner une **plage de dates** optionnelle, et simuler avec **« Essai à blanc »** (rapport des lignes valides/ignorées + raisons). La restauration s'exécute en **tâche annulable** — suivez sa progression depuis la carte « Tâches système ».

**Où sont stockées les sauvegardes ?**
Sur le **disque du serveur**, dans le dossier de sauvegardes (`.env` `INFLUX_BACKUP_DIR`, défaut `data/influx-backups`). Elles sont **téléchargeables** depuis l'UI (lien **Télécharger** dans le résultat de l'action) — pensez à les copier ailleurs si vous voulez une copie hors serveur.

**Comment répartir les métriques sur plusieurs instances InfluxDB (sharding) ?**
Via **Administration** → **Shards InfluxDB** : ajoutez un shard par endpoint (URL de l'instance, token/bases/CA optionnels — vide = hérité du global). Le code est **dormant** : sans shard, tout reste sur l'instance globale. Pour une activation complète (Phase 1), il faut en plus déployer les instances par endpoint et **reconfigurer Telegraf sur chaque nœud** pour qu'il écrive dans le shard de son endpoint — les lectures, elles, sont automatiquement en fan-out (global + shards) et restent complètes.

**InfluxDB ne démarre plus / le conteneur est en crash-loop avec « corrupt WAL » ?**
Les fichiers WAL du précédent arrêt sont corrompus (arrêt d'hôte pendant une écriture). Utilisez la carte **« Réparation & redémarrage »** (admin) : **Réparer les WAL** met les fichiers corrompus en quarantaine de façon **réversible** (`data/influx-quarantine/`, jamais de suppression) puis redémarre. Si le CLI docker est inaccessible depuis le serveur, suivez le **runbook manuel** affiché sur la carte. Pour éviter la récurrence, vérifiez que le service du compose porte `stop_grace_period: 60s` (temps de vider les WAL à l'arrêt).

**Les boutons « Redémarrer / Réparer » n'apparaissent pas ?**
Ces opérations sont **réservées aux administrateurs** (le diagnostic, lui, est visible par les groupes autorisés). Connectez-vous avec un compte admin pour les voir.

**Quel mode de déploiement choisir pour la réparation (chantier 31) ?**
Selon l'emplacement d'InfluxDB : **compose sur la machine Prox4u** → `docker` (défaut) ;
**package installé sur l'hôte Prox4u** → `systemd` ; **InfluxDB sur un serveur autre** →
`ssh-systemd` (package) ou `ssh-docker` (compose), avec une cible SSH `user@hôte` et une
clé acceptée (`BatchMode=yes` : aucune demande interactive) ; **Kubernetes** → `k8s`
(pod + `kubectl`). Les lectures et le contrôle de santé sont **indépendants du mode**
(`INFLUX_URL` désigne le point d'entrée HTTP) ; la carte affiche le mode actif en badge.

**Les sauvegardes automatiques couvrent-elles tout le périmètre InfluxDB (lot 4a) ?**
Oui — chaque cycle sauvegarde l'instance **globale et chaque shard** × leurs bases
**raw/agg/rrd**. Activées par défaut (intervalle 24 h, conservation 7/base), elles se
configurent dans **Administration → « InfluxDB »**. La purge ne supprime que
des sauvegardes automatiques ; les manuelles sont conservées. En cas de WAL corrompu, la
fenêtre de perte est donc **≤ intervalle** — restaurez la base concernée depuis la
sauvegarde la plus proche (panneau Actions → Restaurer une base).
