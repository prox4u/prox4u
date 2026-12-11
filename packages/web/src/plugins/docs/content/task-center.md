# Task center

Le **task center** de Proxmox : toutes les **tâches PVE** récentes, en cours et **échouées** (migrations, backups vzdump, clonages, mises à jour APT…), avec le nom de la VM joint, sur une fenêtre réglable **1 h / 24 h / 7 j / 30 j**. Devenir responsable des échecs sans ouvrir l'UI PVE nœud par nœud.

- **Qui s'en sert** : l'exploitant qui suit ses opérations (un clone qui a échoué ? une migration qui a raté ?), l'admin qui vérifie la santé des jobs.
- **Ce que ça fait** : agrège `GET /cluster/tasks` de tous les endpoints (cache serveur 60 s — **zéro nouvelle collecte**, la source est celle des alarmes `task_failed` A3 et de la timeline C1). **100 % lecture seule** — aucune action PVE n'est déclenchée.

---

## Comment s'en servir

### 1. Lire les tâches

Ouvrez **Task center** dans le menu. Sélectionnez l'endpoint (**tous** par défaut) et la **fenêtre** (1 h / 24 h / 7 j / 30 j, défaut 24 h). La page affiche :

- les **KPIs** : tâches de la fenêtre, **en cours**, **échecs 24 h** (fenêtre figée — indépendante de la fenêtre affichée), **migrations** ;
- la **table** : heure de début, type (libellé FR/EN pour les types courants), **statut** (OK / En cours / Échec avec le message d'erreur brut PVE au survol), nœud, VM (nom + vmid), endpoint.

La **recherche** filtre localement par type, VM, nœud ou vmid.

### 2. Les vignettes de la vue d'ensemble

La vue d'ensemble (hypervision v4) contient deux widgets déplaçables : **« Tâches récentes »** (12 dernières tâches, fenêtre 24 h) et **« Dernières migrations »** (tâches de type `*migrate*`). Le détail vit sur la page /tasks.

### 3. Comprendre les statuts

- **OK** : tâche terminée avec succès ;
- **En cours** : `endtime` absent (task encore active) ;
- **Échec** : tâche **terminée** avec un message d'erreur — PVE 9.1 met le **message brut** dans le statut (ex. « command … failed: exit code 100 »), pas le littéral « FAILED ». C'est le même critère que les alarmes `task_failed`.

---

## Le modèle (documenté)

- **Source** : `GET /cluster/tasks` par endpoint — **PVE 9.1 n'accepte AUCUN paramètre** de cette route (`?start=` → erreur silencieuse) : fetch complet + filtrage côté serveur (plafond 500 tâches les plus récentes).
- **Instant de référence** : `starttime` pour la liste (tri descendant), `endtime` pour les échecs (fenêtre figée 24 h du KPI et de la métrique d'alarme).
- **Jointure VM** : le champ PVE `id` est une **chaîne** (vmid pour les tâches guest, id de job sinon) — joint au snapshot pour le nom ; VM inconnue → id brut affiché.
- **Migrations** : tout type contenant `migrate` (`qmigrate`, `qmigrateall`, …).
- **Alarme** : la métrique événementielle **`task_failed_window`** (moteur A3) comptage les échecs sur 24 h — cibles nœud (tâches du nœud) ou cluster (toutes). Complément de `task_failed` (1 h, par VM/nœud). Fire-once/clear-once, hystérésis/ack/webhook inchangés.

---

## Configuration (récap)

| Élément | Où | Défaut |
|---|---|---|
| Fenêtre | page | 24 h |
| Endpoint | page | tous |
| Cache serveur | constante | 60 s (partagé A3) |
| Plafond liste | constante | 500 tâches |
| Fenêtre alarme `task_failed_window` | figée | 24 h |

---

## Limites connues

- **Pas d'historique au-delà du log PVE** : `/cluster/tasks` ne conserve que le log du nœud (borné PVE) — pour l'historique durable, la timeline C1 archive les transitions d'alarmes.
- **Pas de détails de tâche** : le statut brut est tronqué dans la table (message complet au survol) — les logs détaillés vivent dans l'UI PVE (décision 2026-12-10 : Prox4u reste lecture seule).
- **vmid en chaîne** : les tâches de job (id non numérique) n'ont pas de nom de VM — l'id brut est affiché.

---

## FAQ / dépannage

**Pourquoi le KPI « Échecs 24 h » est-il différent du nombre de lignes en échec ?**
Le KPI compte sur une **fenêtre figée de 24 h** (toutes tâches du endpoint), indépendamment de la fenêtre affichée — avec fenêtre 1 h, un échec d'il y a 2 h n'apparaît pas dans la liste mais compte dans le KPI.

**Une tâche « En cours » depuis des heures ?**
Soit elle tourne vraiment (backup volumineux), soit elle est restée coincée côté PVE — vérifiez dans l'UI PVE. Prox4u ne peut ni l'arrêter ni la relancer (lecture seule).

**La métrique `task_failed_window` déclenche-t-elle pour tout ?**
Non : comme toute règle, elle ne déclenche que si le **seuil** de la règle est dépassé (typique : op « > » seuil 0 = le premier échec de 24 h alarme).

**Les tâches des endpoints down apparaissent-elles ?**
Non — le cache poller ne peut pas fetch un endpoint injoignable ; la liste se remplit au retour (pas de fausse récupération d'alarme, même posture que A3).