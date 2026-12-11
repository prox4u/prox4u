# Timeline

Le **flight recorder** de Proxmox : toutes les choses remarquables de votre parc, **fusionnées en une seule liste chronologique** — tâches PVE, alarmes, pannes de nœuds et actions d'administration.

- **Qui s'en sert** : l'exploitant qui répond à « que s'est-il passé sur ce périmètre, quand ? » et le NOC qui recolle les pieces après un incident.
- **Ce que ça fait** : croise en temps réel 4 sources (déjà collectées — rien de nouveau à déployer) et les affiche dans l'ordre chronologique, avec un badge de **corrélation** pour repérer ce qui s'est passé « peu avant ».

---

## Comment s'en servir

### 1. Consulter la timeline

Ouvrez **Timeline** dans le menu. Filtres disponibles :

- **Endpoint** (ou « Tous »), **nœud** (saisie partielle), **VMID** ;
- **Types** (chips) : tâches PVE, alarmes, nœuds, admin — cliquez pour n'en garder que certains ;
- **Période** : 24 h (défaut), 7 jours, 30 jours.

Chaque ligne affiche : l'heure, une icône colorée par gravité (vert = rétabli/OK, rouge = critique, ambre = warning), le résumé et, le cas échéant, le badge **« N » corrélés** (voir ci-dessous).

### 2. Lire les 4 types d'événements

| Type | Exemple | Couleur |
|---|---|---|
| **Tâche PVE** | « Tâche vzdump — VM 101 : OK » / « … : command failed: exit code 1 » | verte si OK, rouge si échec, neutre si en cours |
| **Alarme** | « Alarme CPU pve1 — cpu_pct : ok → warn (95 / seuil 90) » | ambre (warn) / rouge (crit) / verte (récupération) |
| **Nœud** | « Nœud proxmox (proxmox) — HORS LIGNE » | rouge (down) / verte (up) |
| **Admin** | « Admin jerome — user.create (test-user) » | neutre — **visible par les admins uniquement** |

### 3. La corrélation « peu avant »

Le badge **« N »** sur une ligne compte les **autres** événements survenus dans un rayon de **±10 minutes** (plafonné à 120). Utile après un incident : « le nœud est passé hors ligne à 03:10 — 14 événements dans les 10 minutes autour ». **C'est une corrélation, pas une causalité** : la timeline ne dit pas *pourquoi*, seulement *quoi, en même temps que quoi*.

---

## Ce qui se passe en fond

La fusion se fait côté serveur à chaque chargement (zéro collecte supplémentaire) :

1. **Tâches PVE** : relues en direct depuis `/cluster/tasks` (cache poller 60 s partagé avec les règles d'événements) — la rétention est celle du log PVE ;
2. **Transitions d'alarmes** : archivées par le moteur d'alarmes **au moment où elles surviennent** (fire et clear — pas les heartbeats) dans un journal borné `data/timeline-events.jsonl` ;
3. **Up/down nœuds** : les flips observés par le poller à chaque tick (5 s) sont archivés dans le même journal — premier tick au démarrage : pas d'événement fictif ; endpoint injoignable : pas d'observation, pas d'événement ;
4. **Audit admin** : relu en direct depuis le journal signé (`data/admin-audit.jsonl`) — **admins uniquement**.

**Rotation** : le journal des événements stockés est borné (50 000 lignes / 30 jours — les plus récents survivent). Les tâches PVE et l'audit admin ne dépendent pas de ce journal.

---

## Configuration (récap)

| Élément | Où | Défaut |
|---|---|---|
| Période par défaut | page | 24 h |
| Période maximale | page + serveur | 30 jours |
| Fenêtre de corrélation | serveur (constante) | ±10 min (plafond 120) |
| Visibilité admin | serveur (rôle) | admins uniquement |
| Rétention du journal | serveur (constantes) | 50 000 lignes / 30 jours |

---

## Limites connues

- **Historique des alarmes/flips borné** : le journal stocké ne couvre que 30 jours (et 50 000 événements) — au-delà, seule la tâche PVE (log serveur) et l'audit admin subsistent.
- **Pas de causalité** : la corrélation ±10 min est un outil de lecture, pas un moteur de cause racine.
- **Tâches PVE limitées par la rétention du log** : un vzdump d'il y a 60 jours peut avoir disparu du log PVE même si le job tourne toujours.
- **Endpoint down = angle mort** : pendant une panne API, ni tâches ni flips ne sont observés (posture conservatrice — pas d'événement faux).

---

## FAQ / dépannage

**Je ne vois pas les lignes « Admin » ?**
Normal si vous n'êtes pas admin : les actions d'administration (création d'utilisateurs, réglages…) sont visibles par les admins uniquement.

**Une alarme part à Centreon mais n'apparaît pas dans la timeline ?**
La timeline archive les **transitions** (ok → warning, warning → ok). Les heartbeats OK périodiques ne sont pas des transitions — ils n'ont pas lieu d'apparaître.

**Pourquoi le nœud « est revenu » sans que j'aie d'événement down ?**
Si le nœud était déjà hors ligne au **démarrage de Prox4u**, l'état initial est posé sans événement (pas de flip fictif). Seuls les changements observés **après** le démarrage sont archivés.

**La liste s'arrête à 200 événements ?**
Pagination : le bouton **« Charger plus »** ajoute la page suivante (200 par page, total affiché à droite des filtres).
