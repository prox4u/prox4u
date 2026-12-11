# Backups PVE natifs

Visibilité complète sur les **backups PVE natifs (vzdump)** : jobs déclarés, état de backup de chaque guest et résumé « VMs sans backup ».

- **Qui s'en sert** : le manager / DSI qui doit prouver la couverture backup du parc, et l'exploitant qui vérifie qu'aucune VM n'est restée sans sauvegarde.
- **Ce que ça fait** : Prox4u collect (en **lecture seule**) les jobs de backup PVE, le contenu des datastores à backups et le log des tâches vzdump, puis affiche par endpoint la liste des **VMs sans backup** et l'**âge du dernier backup** de chacune.

---

## Comment s'en servir

### 1. Consulter la page Backups

Ouvrez **Backups** dans le menu. Sélectionnez un **endpoint** (chaque cluster a ses propres datastores), puis lisez :

- les **KPIs de couverture** : nombre de VMs, avec backup, **sans backup** (en rouge s'il y en a), âge du backup le plus vieux, datastores scannés, instant de la collecte ;
- la table **backups par guest** : VMID, nom, type (qemu/lxc), nœud, jobs couvrants, date du dernier backup, **âge** (colorisé si jamais backupé), statut du dernier essai vzdump, taille du fichier ;
- la table **jobs de backup** : identifiant, activé, calendrier, périmètre (VM ciblée / toutes les VM / pool), datastore, rétention, nœud forcé.

La table des guests est **triable** (dont par âge — « jamais backupé » en premier) et **filtrable** par recherche (nom, VMID, nœud, job). Le bouton **Exporter CSV** télécharge la vue filtrée (séparateur `;`, compatible Excel FR).

### 2. Être alerté automatiquement

La vraie surveillance passe par le module **Alarmes & Centreon** (métriques événementielles, même mécanisme fire-once / clear-once que `task_failed`) :

| Métrique | Cible | Valeur | Règle typique (RPO) |
|---|---|---|---|
| **Backup — âge du dernier (h)** | une VM | âge en heures du dernier fichier de backup ; **sentinelle « jamais backupé »** si aucun fichier | `> 24` (RPO 24 h) |
| **VMs sans backup (nb)** | un nœud ou un cluster | nombre de guests SANS fichier de backup (templates exclus) | `> 0` |

Le **RPO se définit par le seuil de la règle** — aucun fichier de configuration dédié. Une VM jamais backupée compte comme si son dernier backup datait d'un million d'heures : toute règle `> <RPO raisonnable>` déclenche.

---

## Ce qui se passe en fond

Le poller collecte les backups **chaque endpoint, cache 15 min** (les fichiers vzdump bougent au rythme des jobs, pas des ticks) :

1. `GET /cluster/backup` — les jobs déclarés ;
2. `GET /storage` — datastores autorisant le contenu `backup` → pour chacun, `GET /nodes/{n}/storage/{s}/content?content=backup` sur chaque nœud exposant (un datastore `local` dir est **par nœud** ; dédup par volid pour les stockages partagés) ;
3. tâches `vzdump` — réutilise le cache 60 s des règles d'événements ;
4. guests — les dernières ressources connues (QEMU + LXC, **templates exclus** du comptage « sans backup », VM arrêtées incluses — vzdump sauvegarde les VM arrêtées).

**D'où vient l'âge ?** Du **ctime du dernier fichier de backup** (source fiable : il survit à la rotation du log de tâches PVE, et un backup raté ne laisse pas de fichier). Le **dernier essai** vzdump (OK ou message d'erreur) complète l'information pour détecter les échecs récents.

**Posture conservatrice** : si un datastore backup est **illisible** (permissions, datastore HS) ou l'endpoint injoignable, Prox4u **ne publie pas d'échantillon** plutôt que de faux « VMs sans backup » — pas de fausse alarme RPO pendant une panne. La page affiche alors « collecte impossible ».

---

## Configuration (récap)

| Élément | Où | Défaut |
|---|---|---|
| RPO (seuil d'âge) | règle d'alarme `backup_age` (seuil en heures) | — |
| Seuil « VMs sans backup » | règle d'alarme `backup_coverage` | — |
| Fréquence de collecte | cache poller | 15 min |
| Périmètre « sans backup » | templates PVE exclus automatiquement | — |

---

## Limites connues

- **Jobs `--all` / pool** : PVE ne renseigne PAS le vmid dans la tâche vzdump d'un job « toutes les VM » (`id: ''`) — ces runs ne sont pas attribuables à une VM dans « dernier essai ». Les **fichiers** de backup, eux, sont toujours attribuables (volid).
- **PBS (Proxmox Backup Server)** : le pilotage PBS complet (datastores, jobs, capacity) est prévu en issue #8. Seule une attribution **best-effort** des fichiers PBS est faite ici (motif `…/vm/<vmid>/…` dans le volid).
- **Rétention du log de tâches** : le log PVE est borné — pour un RPO de plusieurs jours, l'âge via fichiers reste la source fiable (le « dernier essai » peut être absent).

---

## FAQ / dépannage

**« Tous mes VM sont sans backup » alors que des backups tournent ?**
Vérifiez que votre datastore apparaît dans la colonne « Datastores scannés ». Un datastore dont le champ PVE `content` n'inclut pas `backup` n'est pas scanné ; un datastore illisible rend la collecte indisponible (message affiché).

**L'âge n'a pas bougé depuis 15 min ?**
Normal : le cache poller est de 15 min. Le bouton **Rafraîchir** force un rechargement de la page mais pas de la collecte (patientez la fin du TTL, ou attendez le tick).

**Pourquoi l'âge d'une VM est « Jamais » alors qu'un job la couvre ?**
Un job déclaré ne garantit pas un fichier : soit le job est désactivé, soit tous ses runs ont échoué, soit la rétention a tout supprimé. La colonne « Dernier essai » indique le statut du dernier run vzdump connu.
