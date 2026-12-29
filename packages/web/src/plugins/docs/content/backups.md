# Backups PVE natifs

Visibilité complète sur les **backups PVE natifs (vzdump)** : jobs déclarés, état de backup de chaque guest et résumé « VMs sans backup ». La page héberge aussi la **supervision PBS** (Proxmox Backup Server) : datastores, capacité, âge par guest, jobs et forecast de saturation.

- **Qui s'en sert** : le manager / DSI qui doit prouver la couverture backup du parc, et l'exploitant qui vérifie qu'aucune VM n'est restée sans sauvegarde.
- **Ce que ça fait** : Prox4u collecte (en **lecture seule**) les jobs de backup PVE, le contenu des datastores à backups et le log des tâches vzdump, puis affiche par endpoint la liste des **VMs sans backup** et l'**âge du dernier backup** de chacune. Si un serveur **PBS** est configuré, sa section affiche en plus : capacité des datastores, âge du dernier backup par guest, jobs prune/sync/verify et la **date de saturation estimée** (régression PBS sur 30 jours).

---

## Comment s'en servir

### 1. Consulter la page Backups

Ouvrez **Backups** dans le menu. Sélectionnez un **endpoint** (chaque cluster a ses propres datastores), puis lisez :

- les **KPIs de couverture** : nombre de VMs, avec backup, **sans backup** (en rouge s'il y en a), âge du backup le plus vieux, datastores scannés, instant de la collecte ;
- la table **backups par guest** : VMID, nom — **format « NomVm (Id) »** (ex. « Centreon (106) ») —, type (qemu/lxc), nœud, jobs couvrants, date du dernier backup, **âge** (colorisé si jamais backupé), statut du dernier essai vzdump, taille du fichier et — pour les VM backupées sur un **PBS supervisé** — le compteur **« Backups 30 j »** (exécutions de backup PBS des 30 derniers jours) ;
- la table **jobs de backup** : identifiant, activé, calendrier, périmètre (VM ciblée / toutes les VM / pool), datastore, rétention, nœud forcé (section **repliable**, ouverte par défaut, avec compteur).

La table des guests est **triable** (dont par âge — « jamais backupé » en premier) et **filtrable** par recherche (nom, VMID, nœud, job). Le **tri** (colonne + sens) est **persisté dans l'URL** (`?sort=`/`?dir=`) — vue partageable ou mise en favori. Le bouton **Exporter CSV** télécharge la vue filtrée (séparateur `;`, compatible Excel FR).

### 2. Être alerté automatiquement

La vraie surveillance passe par le module **Alarmes & Centreon** (métriques événementielles, même mécanisme fire-once / clear-once que `task_failed`) :

| Métrique | Cible | Valeur | Règle typique (RPO) |
|---|---|---|---|
| **Backup — âge du dernier (h)** | une VM | âge en heures du dernier fichier de backup ; **sentinelle « jamais backupé »** si aucun fichier | `> 24` (RPO 24 h) |
| **VMs sans backup (nb)** | un nœud ou un cluster | nombre de guests SANS fichier de backup (templates exclus) | `> 0` |

Le **RPO se définit par le seuil de la règle** — aucun fichier de configuration dédié. Une VM jamais backupée compte comme si son dernier backup datait d'un million d'heures : toute règle `> <RPO raisonnable>` déclenche.

### 3. Simuler une rétention (PBS)

La section repliable **« Simulateur de rétention (PBS) »** (sous la section PBS, affichée
seulement s'il existe un serveur PBS supervisé) répond à une question capacitaire :
« **si la rétention du datastore était telle quelle, l'empreinte en régime stable
dépasserait-elle la capacité ?** » — simulation LECTURE SEULE nourrie par les snapshots
conservés (horodatages + tailles) :

- **sélecteur de datastore** (serveur PBS × datastore) ;
- **rétention simulée** : 6 buckets `keep-last/hourly/daily/weekly/monthly/yearly` +
  presets (« Typique 7/4/4/6/2 », « 7 derniers », « Tout garder (hors modèle) ») ;
- **fenêtre de sauvegarde** (plan 60) : durée cumulée des tâches PBS terminées par
  jour civil + alerte **débordement** d'un créneau configurable (h/jour) ;
- **comparaison A vs B vs baseline** (plan 60) : second jeu de leviers `keep-*` +
  tableau comparatif (empreinte stable, retenus, ETA saturation, cadence) — les
  lignes divergentes sont surlignées ;
- **export scénario** (plan 60) : **CSV**, **XLS** (SpreadsheetML 2003) et **PDF**
  (writer texte PUR zéro dépendance) — preuve d'arbitrage budgétaire ;
- **KPIs** : utilisé/capacité actuel, snapshots conservés, cadence mesurée (médiane des
  intervalles de l'historique), retenus (maintenant → régime stable), empreinte en régime
  stable ;
- **verdict** : « Plafonné par la rétention — jamais de saturation » (empreinte stable <
  capacité), « Saturation réelle » + ETA linéaire, ou « Verdict inconnu » (politique vide =
  « tout garder », hors modèle ; capacité inconnue) ;
- **courbe** (90 j, pas 7 j) : empreinte projetée vs capacité et plateau en régime stable.

Le socle shared `retention.ts` (BKP-F) est réutilisé : `simulatePrune` sur l'historique
réel étendu d'un pas de cadence, `retainedCount` / `steadyStateFootprintBytes` pour le
plateau.

---

## Supervision PBS (Proxmox Backup Server)

Si au moins un serveur **PBS** est déclaré dans la section `pbs` de `clusters.json`, la page Backups affiche une **section PBS** avec un bloc par serveur :

- **KPIs** : datastores, capacité (utilisée / totale), utilisation %, guests backupés, **âge du backup le plus vieux**, **saturation estimée** (en rouge si < 14 jours — ou **« stable — plateau détecté »** si l'historique récent s'aplatit : la rétention est en régime stable, la date PBS reflétait la phase de remplissage), jobs en erreur ;
- **table des datastores** : capacity, utilisation, guests, âge le plus vieux, planning garbage collection, mode maintenance ;
- **table par guest** : datastore, type (vm/ct/host), ID — **nom de la VM si connu** (format « NomVm (Id) », ex. « Centreon (106) » — nom lu côté PVE, repli sur l'Id seul), nombre de snapshots, date du dernier backup, **âge** (colorisé ≥ 48 h) et **compteur « Backups (30 j) »** (badges ✓ / ⚠ / ✗ / ⟳ des exécutions de backup PBS des 30 derniers jours — les échecs sont visibles) — la même recherche que la page filtre cette table (le nom est aussi cherchable) ;
- **table « Sauvegardes disponibles »** : **toutes** les sauvegardes restaurables du PBS (snapshots conservés, la rétention des jobs prune soustrait les anciens) : date, datastore, type, ID (« NomVm (Id) »), taille, propriétaire, protégée 🔒 — triées de la plus récente à la plus ancienne (100 dernières affichées) ;
- **table « Tâches (30 jours) »** : résumé par type de worker (Backups, Prune, Sync, Verify, Garbage collection…) avec les compteurs OK / avertissements / erreurs / en cours — le miroir du « Task Summary » du tableau de bord PBS ;
- **jobs PBS** : prune / sync / verify — calendrier, dernier run (badge OK / Warning / Error), prochain run ;
- **tâches récentes** : les 10 dernières tâches du serveur (type, utilisateur, début/fin, état).

Chaque table est une **section repliable** (titre + compteur) — **repliée par défaut au-delà de 20 lignes** pour garder la page lisible (les KPIs restent toujours visibles) ; la table « Sauvegardes disponibles » affiche les 100 dernières puis un bouton **« Afficher les N sauvegardes masquées »** qui les déploie toutes.

### Mettre en place un serveur PBS

1. Sur le serveur PBS (root) : `deploiement/12-pbs-token.sh` crée le compte **`prox4u@pbs`** + le **token API** + les **ACL lecture seule** (`Audit` sur `/` + `DatastoreAudit` sur `/datastore` — rôles built-in PBS, **aucun droit d'écriture**), puis auto-teste le token (dont une écriture tentée qui doit renvoyer **403**). Détails : `deploiement/DEPLOY.md` §2.2 ;
2. Sur le serveur de l'app : coller le bloc `clusters.json` affiché par le script (section `pbs` : `id`, `name`, `url` (port **8007**), `apiId`, `apiToken`, `caFile` optionnel) puis `chmod 600 clusters.json && ./server.sh restart`.

La section PBS disparaît si aucune entrée `pbs` n'est configurée — la page Backups PVE reste inchangée.

---

## Ce qui se passe en fond

Le poller collecte les backups **chaque endpoint, cache 15 min** (les fichiers vzdump bougent au rythme des jobs, pas des ticks) :

1. `GET /cluster/backup` — les jobs déclarés ;
2. `GET /storage` — datastores autorisant le contenu `backup` → pour chacun, `GET /nodes/{n}/storage/{s}/content?content=backup` sur chaque nœud exposant (un datastore `local` dir est **par nœud** ; dédup par volid pour les stockages partagés) ;
3. tâches `vzdump` — réutilise le cache 60 s des règles d'événements ;
4. guests — les dernières ressources connues (QEMU + LXC, **templates exclus** du comptage « sans backup », VM arrêtées incluses — vzdump sauvegarde les VM arrêtées).

**D'où vient l'âge ?** Du **ctime du dernier fichier de backup** (source fiable : il survit à la rotation du log de tâches PVE, et un backup raté ne laisse pas de fichier). Le **dernier essai** vzdump (OK ou message d'erreur) complète l'information pour détecter les échecs récents.

**Storages de type `pbs` (issue #72).** L'API content PVE ne liste **rien** pour un storage de type `pbs` (les fichiers sont sur le PBS). Quand le couple `server` + `datastore` du storage correspond à un serveur PBS **supervisé** (section `pbs` de `clusters.json`), Prox4u lit les guests directement chez ce serveur (groups → `last-backup`) et les fusionne dans la table : « Dernier backup » / « Âge » et les règles `backup_age` / `backup_coverage` deviennent vrais pour les VM backuppées sur PBS. Sans serveur supervisé appairé, comportement PVE actuel conservé. La « Taille » par guest = taille du **dernier snapshot** PBS (`GET /admin/datastore/{store}/snapshots`, champ `size` au `backup-time` max — endpoint sondé sur PBS 4.2 ; les groups PBS ne la portent pas ; absent des vieilles versions → N/A). Le bouton « Rafraîchir » force une re-collecte immédiate (PBS et PVE).

**Posture conservatrice** : si un datastore backup est **illisible** (permissions, datastore HS) ou l'endpoint injoignable, Prox4u **ne publie pas d'échantillon** plutôt que de faux « VMs sans backup » — pas de fausse alarme RPO pendant une panne. La page affiche alors « collecte impossible ».

**Et côté PBS ?** Le poller collecte chaque serveur PBS (section `pbs` de `clusters.json`) avec le même **cache 15 min** : liste des datastores, capacity + guests + **liste complète des snapshots** par datastore, jobs prune/sync/verify, historique d'usage + saturation estimée (calculée par PBS lui-même), tâches récentes (500 dernières). Les endpoints « optionnels » des vieilles versions PBS (jobs, forecast) manquants sont simplement absents — jamais d'erreur globale. La date de saturation PBS étant une régression qui **ignore la rétention et la déduplication**, Prox4u détecte l'**aplatissement** de l'historique récent : si le datastore est en **plateau** (prune en régime stable), le KPI affiche **« stable — plateau détecté »** plutôt qu'une date qui ne tiendra pas.

**Snapshots ≠ tâches.** Deux sources complémentaires : les **snapshots** (`/admin/datastore/{store}/snapshots`) = les sauvegardes **disponibles** (restaurables — la rétention des jobs prune soustrait les anciens) ; les **tâches** (`/nodes/localhost/tasks`) = les **exécutions récentes** (30 jours, échecs compris). Une VM peut donc avoir 5 exécutions et 2 snapshots conservés — les deux vues sont affichées. Les compteurs « Backups (30 j) » (table guests + table PVE fusionnée) dérivent des tâches de type `backup` ; la liste « Sauvegardes disponibles » dérive des snapshots.

---

## Configuration (récap)

| Élément | Où | Défaut |
|---|---|---|
| RPO (seuil d'âge) | règle d'alarme `backup_age` (seuil en heures) | — |
| Seuil « VMs sans backup » | règle d'alarme `backup_coverage` | — |
| Fréquence de collecte | cache poller | 15 min |
| Périmètre « sans backup » | templates PVE exclus automatiquement | — |
| Serveurs PBS supervisés | section `pbs` de `clusters.json` (script `12-pbs-token.sh`) | aucune (section masquée) |

---

## Limites connues

- **Jobs `--all` / pool** : PVE ne renseigne PAS le vmid dans la tâche vzdump d'un job « toutes les VM » (`id: ''`) — ces runs ne sont pas attribuables à une VM dans « dernier essai ». Les **fichiers** de backup, eux, sont toujours attribuables (volid).
- **PBS (Proxmox Backup Server)** : la supervision directe est disponible (section PBS ci-dessus — datastores, capacity, âge par guest, jobs, forecast). En revanche les **règles d'alarme PBS** (datastore presque plein, job en échec) ne sont pas encore branchées au moteur d'alarmes — pour alerter, utilisez le forecast de saturation affiché ou un Centreon externe. L'attribution best-effort des fichiers vzdump PBS (`…/vm/<vmid>/…` dans le volid) reste faite côté PVE.
- **Rétention du log de tâches** : le log PVE est borné — pour un RPO de plusieurs jours, l'âge via fichiers reste la source fiable (le « dernier essai » peut être absent).
- **Simulateur de rétention** : cadence (médiane des intervalles de l'historique) et taille marginale (utilisée / nb snapshots — dédup PBS ignorée, borne conservatrice) **grossières avec peu de snapshots** ; la politique actuelle des jobs n'est pas mappée stockage PVE → datastore PBS (V2).

---

## FAQ / dépannage

**« Tous mes VM sont sans backup » alors que des backups tournent ?**
Vérifiez que votre datastore apparaît dans la colonne « Datastores scannés ». Un datastore dont le champ PVE `content` n'inclut pas `backup` n'est pas scanné ; un datastore illisible rend la collecte indisponible (message affiché).

**L'âge n'a pas bougé depuis 15 min ?**
Le cache poller est de 15 min. Le bouton **Rafraîchir** force une **re-collecte immédiate** côté serveur (PBS et PVE) — patientez la fin de la collecte, les données affichées sont alors à jour.

**Pourquoi l'âge d'une VM est « Jamais » alors qu'un job la couvre ?**
Un job déclaré ne garantit pas un fichier : soit le job est désactivé, soit tous ses runs ont échoué, soit la rétention a tout supprimé. La colonne « Dernier essai » indique le statut du dernier run vzdump connu.
