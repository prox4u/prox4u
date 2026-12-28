# Alarmes & Centreon

Transforme des **règles de surveillance** sur vos VMs, nœuds et clusters Proxmox en **alarmes** envoyées à **Centreon** (checks passifs NSCA).

- **Qui s'en sert** : le manager / DSI qui définit les seuils d'alerte, et le **NOC** Centreon qui reçoit les statuts.
- **Ce que ça fait** : Prox4u surveille en continu les métriques Proxmox, et dès qu'un seuil est franchi, envoie une alarme à Centreon. Quand la situation se rétablit, envoie une récupération.

---

## Comment s'en servir

### 1. Activer le module et le configurer (admin)

1. Ouvrez **Administration → Centreon (NSCA)**.
2. Activez le module.
3. Renseignez :
   - le **central Centreon** (adresse du serveur NSCA, port, mot de passe NSCA) ;
   - les **pollers** (nom + IP) — la destination NSCA suit l'IP du poller cible ;
   - le **transport de provisioning** : **CLAPI** (recommandé, SSH) ou **REST v1** ;
   - le **mapping VM → hôte Centreon** (quel hôte Centreon correspond à quelle VM).
4. Réglez les **trames périodiques** (voir ci-dessous).

> Le mot de passe NSCA, le token REST et le mot de passe CLAPI peuvent être fournis via le `.env` du serveur (`CENTREON_NSCA_PASSWORD`, `CENTREON_REST_TOKEN`, `CENTREON_CLAPI_PASSWORD`) — ils prévalent sur la saisie dans l'interface.

![Administration — onglet « Centreon (NSCA) »](/screenshots/admin-centreon-nsca.png)

### 2. Créer une règle d'alarme

1. Ouvrez **Alarmes & Centreon → Nouvelle règle**.
2. Choisissez :
   - la **cible** : une VM, un nœud (y compris les **capteurs** du nœud — voir ci-dessous), ou un cluster (quorum / Qdevice) ;
   - la **métrique** : CPU, RAM, disque, statut VM, IP joignable, uptime, réseau, en ligne nœud, quorum, **ou une métrique capteur** (température SMART, santé SMART, température capteur, unité systemd, état pool ZFS) ;
   - la **condition** : seuil (ex. CPU > 90 %), sens (supérieur / inférieur), sévérité (WARNING / CRITICAL) ;
   - le **« Seuil WARNING » (optionnel)** : renseigné, la règle devient **DEUX NIVEAUX** — le seuil ci-dessus est le palier **CRITICAL**, celui-ci le palier **WARNING** (sémantique complète : section « Règles deux niveaux » plus bas) ;
   - la **fenêtre de confirmation** : la condition doit tenir sur toute la fenêtre avant d'alerter (évite les à-coups) ;
   - le **« pas de donnée »** : au-delà de ce délai **sans mesure** (10 min par défaut, 0 = désactivé), la règle bascule en état **Inconnu (signalé)** — trame Centreon code 3 avec la **raison** (cible absente, endpoint injoignable, VM arrêtée, agent invité absent…) — ou **« Conserver l'état »** (silencieux, comportement historique) ou **« Critique »**. Pour le métrique **« Espace disque (%) » d'une VM**, un encart vous prévient : les VM QEMU **sans agent invité** n'ont pas de % disque fiable (elles resteront en « pas de donnée »).
3. Enregistrez : Prox4u **provisionne le service Centreon** (service passif), puis enregistre la règle.

![Créer une surveillance — formulaire de règle](/screenshots/alarms-new.png)

### 3. Gérer les règles

Dans **Alarmes & Centreon**, le tableau liste toutes les règles avec :
- filtres (texte, poller, état, provisioning) et recherche ;
- actions : **activer / désactiver**, **modifier**, **supprimer**, **Tester** (envoie une trame de test), **Reprovisionner** (recrée le service Centreon) ;
- badges d'état : **« pas de donnée »** (infobulle = raison + date du dernier échantillon) et **« cible remplacée »** — la VM portant ce numéro a été **remplacée** (le vmid a été réattribué à une autre VM). Dans ce dernier cas, vérifiez puis cliquez sur **Rattacher** : l'empreinte et le libellé sont recalculés sur la nouvelle VM et la règle reprend une évaluation normale (récupération envoyée à Centreon).

**Supprimer une règle** retire aussi le **service Centreon associé** (cohérence Prox4u ↔ Centreon) :
- si le central est joignable, le service est supprimé puis la règle retirée (flash « Règle supprimée — service Centreon supprimé ») ;
- si le service a déjà disparu de Centreon, la règle est retirée (flash « service Centreon déjà absent ») ;
- si le **central est injoignable**, la règle reste en **« Suppression en attente »** (badge orange dans le tableau, tooltip = dernière erreur) et est **réessayée automatiquement** dès que le central répond (ou en re-cliquant Supprimer).

**Hôte orphelin** : si l'hôte Centreon a été **créé par Prox4u** (provisionnement automatique) et que la règle supprimée était la **dernière** à le cibler, l'hôte est **aussi supprimé** — à condition qu'**aucun autre service** n'y reste (les sondes ajoutées à la main par l'admin Centreon sont préservées) — flash « Règle supprimée — service et hôte Centreon supprimés (orphelin) ». Un hôte **créé directement dans Centreon** par l'administrateur n'est **jamais** supprimé par Prox4u. Un **balayage périodique** (toutes les 30 min par défaut) nettoie au passage les hôtes orphelins laissés par un échec de suppression (central injoignable).

![Règles de surveillance actives — tableau des règles](/screenshots/alarms.png)

### 4. Suivre l'état des alarmes (KPIs, ack, maintenance)

En tête de la page **Alarmes & Centreon**, une **rangée de KPIs** donne l'état courant d'un coup d'œil : **règles actives** / **inactives**, **provisionnés OK** / **échecs de provisioning**, **en alarme maintenant**, **inconnues** (pas de donnée), **acquittées**, **en maintenance**. La colonne **État** du tableau indique le statut de chaque règle (active / inactive / suppression en attente).

- **Acquitter (ack — « j'ai vu »)** : pour une règle en alarme, un admin (ou un groupe autorisé) peut l'**acquitter** — un **marqueur** qui ne coupe **pas** la trame Centreon (l'alarme continue d'être émise vers le NOC). L'acquittement est **auto-résolu** : quand la condition se rétablit (récupération), l'ack est retiré. Chaque ack / retrait d'ack est tracé dans l'**audit admin** (qui, quand) — l'infobulle affiche « Ack par {{by}} le {{at}} ».
- **Durée minimale d'alarme (suppression)** : un champ du formulaire de règle — une fois en alarme, la règle **reste en alarme au moins cette durée** (anti-flapping ; 0 = désactivé).
- **Fenêtre de maintenance** : une règle peut être placée **en maintenance** (depuis le tableau v2 — voir ci-dessous) ; pendant la fenêtre, le moteur n'émet pas d'alerte (le KPI « En maintenance » les compte).

---

## Tableau des règles — version 2 (ALM-D)

Depuis **ALM-D** (plan 32), la page **Alarmes & Centreon** sert le **tableau v2** (l'ancienne version reste accessible en comparaison : `?v=centreon-nsca`) :

- **Colonnes riches masquables** (bouton **Colonnes** — choix mémorisé par navigateur) : **valeur actuelle + unité**, seuils (déclenchement / récupération), **warn→crit** (règles DEUX NIVEAUX — badge `70 → 90`), état + **depuis quand**, **dernier envoi** (OK / échec + message), dernière alarme, poller par **nom**, cluster par **nom**, hôte / service Centreon, provisioning, actif. La colonne « Nom » n'est jamais masquable.
- **Cible cliquable** : une VM ouvre sa **fiche** (Vue VM), un nœud ouvre sa **page nœud**.
- **Filtres dans l'URL** (vue partageable) : cluster, état d'alarme (OK / WARNING / CRITICAL / inconnu / **acquitté** / **en maintenance** / **envoi en échec**), type de cible, métrique, provisioning, actif/désactif + recherche + tri par colonne + **pagination** (50 / 100 / 250 lignes).
- **Mise à jour en direct** : état et valeur suivent le moteur **sans rechargement** (badge « Direct » en en-tête). Sans WebSocket, repli : rafraîchissement toutes les 30 s, **suspendu si l'onglet est caché** (badge « Repli 30 s »).
- **Actions groupées** (cases à cocher) : activer / désactiver, acquitter, reprovisionner, tester, **maintenance**, supprimer — avec un **résumé du résultat par règle**.
- **Maintenance groupée** (admin uniquement) : durée (1 h / 4 h / 24 h / personnalisée) + **motif obligatoire** (trace d'audit) → une **fenêtre de maintenance par règle** sélectionnée (sourdine : aucune trame NSCA tant que la fenêtre est active, badge « maintenance » dans le tableau).
- **Suppression** : boîte de **confirmation intégrée** à la page (plus de fenêtre navigateur) — annonce la suppression du **service Centreon** et de l'**hôte orphelin** le cas échéant.
- **Panneau détail** (clic sur une ligne ou icône Œil) : définition complète, état courant vivant, dernière trame envoyée, renvoi différé éventuel et **dernières transitions** (7 derniers jours, store timeline). Le **graphique de la valeur** arrivera avec l'historique par règle (chantier G1).
- **Exports CSV / JSON** de la vue filtrée.

---

## Règles deux niveaux : palier WARNING + palier CRITICAL (ALM-E)

Depuis **ALM-E** (plan 47), une règle peut porter **deux seuils** au lieu d'un :

- **Seuil (déclenchement)** = palier **CRITICAL** ;
- **Seuil WARNING** (champ optionnel du formulaire) = palier **WARNING**.

Renseigné, la règle devient **DEUX NIVEAUX** ; vide, elle reste **mono-niveau** (sévérité figée — comportement historique intact). Le palier WARNING n'est valable que pour les opérateurs **`>`** et **`<`** (avec `=` / `!=` le serveur refuse — pas d'ordre de paliers) et doit être **cohérent** avec le seuil CRIT (`warn < crit` pour `>`, `warn > crit` pour `<`).

**Sémantique des transitions** (moteur) :

| Transition | Condition |
|---|---|
| **ok → WARNING** | le palier WARNING est franchi et **tient sur la fenêtre de confirmation** (`confirmSeconds`) |
| **ok → CRITICAL** | le palier CRIT est franchi et tient sur la fenêtre de confirmation |
| **WARNING → CRITICAL** (escalade) | **IMMÉDIATE** — dès que le palier CRIT est franchi (pas de fenêtre) |
| **CRITICAL → WARNING** (dé-escalade) | la valeur **sort du palier CRIT** (seuil de récupération) tout en restant au-dessus du palier WARNING |
| **CRITICAL → ok** | la valeur sort du palier CRIT **et** repasse sous le palier WARNING |
| **WARNING → ok** | la valeur repasse sous le palier WARNING |

La **durée minimale de firing** (suppression anti-flapping) et la **zone morte** (seuil de récupération) continuent de s'appliquer. Le tableau v2 affiche les règles deux niveaux dans une colonne **« warn→crit »** (badge `70 → 90`, masquable comme les autres colonnes).

### Perfdata Nagios (trames de service)

Chaque **trame de service** envoyée à Centreon embarque désormais une **perfdata** Nagios — la valeur mesurée et les deux seuils :

```
'metric'=valeur;seuil_warn;seuil_crit;;
```

ex. `'cpu_pct'=95;70;90;;`. Elle est **ajoutée après l'output** (les `;` de la perfdata ne sont **pas** échappées — c'est le format que le parser Centreon/Nagios lit pour **alimenter les graphiques** de performance). Les trames **hôte** (check hôte) n'en portent pas. Si la valeur est absente (règle mono-niveau sans seuil WARNING, ou pas de donnée), les limites manquantes restent de simples champs vides.

---

## Règles d'alarme capteurs (SMART / température / systemd / ZFS)

En plus des métriques VM / nœud / cluster (API Proxmox), vous pouvez créer des règles sur les **capteurs locaux des nœuds**, collectés par l'agent **Telegraf** (base InfluxDB) :

| Métrique | Ce qu'elle surveille | Cible (nœud + identifiant) |
|---|---|---|
| **Température SMART** (`smart_temp_c`) | température d'un disque (°C) | disque (ex. `nvme0n1`) |
| **Santé SMART** (`smart_health`) | santé SMART (PASSED / FAILED) | disque |
| **Température capteur** (`sensor_temp_c`) | température CPU / mémoire (lm-sensors) | puce + feature (ex. `amdgpu-pci-0300` / `junction`) |
| **Unité systemd** (`systemd_unit_failed`) | unité en échec | unité (ex. `openipmi.service`) |
| **Pool ZFS** (`zfs_pool_state`) | état d'un pool (ONLINE / DEGRADED…) | pool (ex. `local-zpool`) |

**Comment ça marche** :
- Ces règles lisent **InfluxDB** (agent Telegraf), **pas** l'API Proxmox → elles fonctionnent **même si l'endpoint Proxmox est injoignable**.
- **Seuil effectif** : pour la température capteur, le seuil appliqué est le **seuil effectif** (seuil personnalisé ≤ seuil firmware, réglé dans **Administration → Seuils**) — la règle suit l'onglet admin (le seuil saisi dans la règle n'est utilisé que si aucun seuil n'est défini pour le capteur).
- **Inconnu ≠ dégradé** : si la cible est inconnue (unité introuvable, pool absent, disque sans SMART), la règle n'alerte **pas** (pas de faux positif).
- **Pool ZFS** : l'état des pools est fourni par le script Telegraf `prox4u-telegraf-zpool.sh` (déploiement `60-telegraf-nodes.sh`) — **l'agent doit être déployé sur le nœud** pour que la règle pool ZFS fonctionne.

> Exemple : règle « Température SMART » sur le nœud `proxmox`, disque `nvme0n1`, condition `> 45 °C`, sévérité WARNING → alarme Centreon si le disque dépasse 45 °C, récupération quand il repasse en dessous.

---

## Règles InfluxDB — cible « Instance InfluxDB » (INF-G, plan 56)

Type de cible **« Instance InfluxDB »** : métriques **serveur-globales** (aucun
endpointId requis — le nom d'affichage suffit). Trois métriques :

- **Âge (h) de la dernière sauvegarde InfluxDB réussie** (`influx_backup_age_hours`,
  plan 54) — maillon faible (max des groupes activés) ; `null` = planificateur
  éteint ou jamais de réussite (état Inconnu, pas de fausse récupération) ;
- **Retard de consolidation (min)** (`influx_consolidation_lag_min`) — retard de
  l'agrégation 5 min ; `null` = jamais consolidé (démarrage à froid) ;
- **Minutes sans point écrit** (`influx_source_silent`) — silence de la source
  d'écriture (Telegraf + poller) sur la base raw globale, cache 5 min ;
  `null` = requête en échec.

Chaque métrique : état **Inconnu** explicite sur `null` (jamais de faux OK),
trames + perfdata Nagios standards, historique des actions via le panneau
détail. Règles du labo conservées après recette (décision plan 56 Q4).

## Écarts de configuration (DRF, plans 50/52/57)

Deux métriques événementielles suivent la dérive de configuration :
**« Dérive de configuration »** (`config_drift`) = nombre total d'écarts vs
baseline (cible nœud = écarts de config VM attribués au nœud) ;
**« Écarts critiques de configuration »** (`config_drift_critical`, plan 57) =
dont les **critiques uniquement** (catégories sécurité firewall/ACL/HA/stockage
+ options datacenter). Les écarts **acceptés** (action admin) sont appliqués à
la baseline et donc exclus ; les écarts **planifiés** (fenêtre de maintenance
active) sont exclus des deux.

## Santé du moteur et couverture (ALM-G, plan 57)

La page /alarms affiche une carte « Santé du moteur (24 h) » : échecs d'envoi
NSCA, changements d'état des règles (flaps), ticks en échec, provisionnements
en échec, et la **couverture** du parc (part des VMs et nœuds couverts par au
moins une règle active). Deux métriques d'alarme exposent ces compteurs :
`alarm_send_failures_24h` et `alarm_flaps_24h` (cible cluster, valeurs
globales). Compteurs persistés par jour (`data/alarm-engine-health.json`,
ring 48 h) — fenêtre 24 h = jour + veille (approximation bornée). Reportés V2 :
métrique noData 24 h, échantillons par règle, cohérence Centreon.

## Groupes de règles (ALM-F, plan 57)

Un **groupe** agrège des règles existantes (panneau « Groupes », admin) ; une
règle de type **« Groupe de règles »** surveille le compteur `group_alarm_count`
(membres en WARNING/CRIT — op « > » seuil typique 0). Supprimer un groupe ne
supprime PAS ses règles.

## Duplication et packs (ALM-F, plan 57)

Chaque règle peut être **dupliquée** (bouton copier — nouveau nom « X (copie) »,
même définition, provisionnement immédiat). Un **pack JSON** (boutons « Pack ↓ »
et « Importer un pack », admin) exporte/importe un jeu de règles : l'import
valide chaque règle avec la même validation que la création, compte en
`dryRun`, signale les collisions de noms — jamais d'écrasement silencieux.

## Serveurs PBS (BKP-A, plan 57)

Type de cible **« Serveur PBS »** : les serveurs PBS supervisés (section `pbs`
de la config, collecte 15 min) — identité = serveur seul (pas d'endpointId).
Trois métriques : **« Âge (h) du backup PBS le plus vieux »** (`pbs_backup_age_hours`,
maillon faible tous datastores) ; **« Jobs PBS en échec »** (`pbs_job_failures`,
jobs activés dont le dernier run n'est pas OK) ; **« Datastores PBS en
maintenance »** (`pbs_datastore_maintenance`). `null` = collecte en erreur ou
serveur absent (état Inconnu, jamais de faux OK).

**« VMs critiques exposées »** (`whatif_critical_exposed`, plan 57) : nombre de
VMs **critiques** (facteur de criticité ≥ 3 — tag `critical` ou surcharge
admin) qui seraient **down** ou en **perte de protection** si un nœud du
cluster tombait (scénario what-if panne de nœud, union par VM sur tous les
nœuds). `null` = topologie indisponible (état Inconnu, jamais de faux 0).

## Ce qui se passe en fond

Prox4u tourne un **moteur d'alarme** qui, toutes les **15 secondes**, évalue les règles actives :

| Événement | Quand | Ce qui est envoyé à Centreon |
|---|---|---|
| **Alerte** | la condition tient sur toute la fenêtre de confirmation | trame avec le code de sévérité (WARNING=1, CRITICAL=2) |
| **Récupération** | la condition n'est plus vraie | trame OK (code 0) |
| **Pas de donnée** | aucune mesure au-delà du délai de la règle (défaut 10 min) | trame **UNKNOWN (3)** avec la raison justifiée — ou CRITICAL (2) si la règle est réglée « Critique » ; re-annoncée périodiquement tant que dure l'absence ; retour de donnée = évaluation normale (récupération immédiate) |
| **Cible remplacée** | le vmid d'une règle VM pointe une autre VM (nom ≠ nom mémorisé) | trame UNKNOWN (3) **immédiate** « CIBLE REMPLACÉE » — à « Rattacher » depuis le tableau |
| **Heartbeat OK** | toutes les `okHeartbeatSeconds` (défaut **300 s**) | trame OK (0) pour chaque règle saine |
| **Heartbeat d'état** | toutes les `stateHeartbeatSeconds` (défaut = `okHeartbeatSeconds`) | la **dernière trame d'alarme** pour chaque règle en alerte — le service Centreon reste CRITICAL/WARNING même après un redémarrage de Centreon ou une trame perdue |
| **Check hôte** | toutes les `hostCheckSeconds` (défaut **60 s**) | état de l'hôte dérivé de Proxmox (VM running→UP, stopped→DOWN…) |

- **L'alerte est immédiate** (dès que la fenêtre de confirmation est remplie) ; le heartbeat et le check hôte sont **périodiques** et servent à ce que les checks passifs Centreon ne restent pas à l'état `Pending`.
- Le **heartbeat OK n'est jamais envoyé si la règle est en alerte** (il ne masque pas une alerte en cours).
- Le **check hôte** sort l'hôte Centreon de `Pending` **sans commande de check active** (l'état est déduit de Proxmox).
- `okHeartbeatSeconds` / `stateHeartbeatSeconds` / `hostCheckSeconds` = **0** → désactivé.
- **Cycle de vie v2 (tick 15 s)** : chaque règle a une **hystérésis** (seuil de récupération distinct → **zone morte** anti-flapping), une **durée minimale de firing** (suppression), un **ack** optionnel (marqueur, ne coupe pas la trame) et l'**auto-résolution** (la récupération retire l'ack). Les règles en **fenêtre de maintenance** n'émettent pas d'alerte.
- **Perfdata Nagios** : toute trame de **service** (alarme, récupération, heartbeats) embarque la valeur mesurée et les seuils (`'metric'=valeur;warn;crit;;`) — Centreon en alimente les **graphiques de performance** (voir « Règles deux niveaux »). Les transitions « pas de donnée » (valeur absente) n'en portent pas.
- **Fiabilité** : une trame dont l'envoi échoue est **renvoyée automatiquement** (délais croissants : 15 s → 5 min max) jusqu'au succès — aucune alarme perdue si le central est momentanément injoignable. Si une destination Centreon échoue 3 fois de suite, elle est **mise en pause 60 s** (les trames attendent puis repartent) ; un succès la réactive immédiatement. Les trames d'un même passage sont envoyées **en parallèle borné** (une par invocation `send_nsca` — le client NSCA du labo refuse le multi-trames par processus).
- **Note NOC** : avec le heartbeat d'état, un service en alerte émet sa trame **toutes les 5 minutes par défaut** (au lieu d'une seule à la transition) — c'est voulu, pour que l'état survive aux redémarrages.

**Flux** : snapshot Proxmox (poller) → moteur d'alarme (ring-buffer en mémoire) → `send_nsca` → daemon NSCA du poller → Centreon. Pour les **règles capteurs**, la source est InfluxDB (agent Telegraf, lecture 1×/min partagée) au lieu du snapshot Proxmox — le reste du flux est identique.

---

## Configuration (récap)

| Paramètre | Où | Défaut |
|---|---|---|
| Module actif / non | Admin → Centreon (NSCA) | désactivé |
| Transport provisioning | Admin → Centreon (NSCA) | CLAPI (SSH) |
| Serveur NSCA + port + mdp | Admin → Centreon (NSCA) / `.env` | — |
| Pollers (nom + IP) | Admin → Centreon (NSCA) | Linux / Windows / Infra |
| `okHeartbeatSeconds` | Admin → Centreon (NSCA) | 300 (0 = off) |
| `stateHeartbeatSeconds` | Admin → Centreon (NSCA) | = `okHeartbeatSeconds` (0 = off) |
| `nsca.timeoutSeconds` | Admin → Centreon (NSCA) | 10 (borné 1–120) |
| `hostCheckSeconds` | Admin → Centreon (NSCA) | 60 (0 = off) |
| Mapping VM → hôte | Admin → Centreon (NSCA) | auto-suggestion (hostname → VM) |
| Fenêtre de confirmation | formulaire de règle | à définir par règle |
| Seuil WARNING (règle deux niveaux) | formulaire de règle | vide (mono-niveau) |
| Délai « pas de donnée » + comportement | formulaire de règle | 10 min, « Inconnu (signalé) » (0 = désactivé) |

---

## Limites connues

- **Transport REST v1** : cible la nouvelle API Centreon (`/api/latest/` + `X-AUTH-TOKEN`) — refait en issue #13, validé en conditions réelles. CLAPI reste disponible en alternative.
- **`send_nsca`** doit être installé sur le serveur Prox4u (`apt install nsca-client`), sinon « send_nsca indisponible ».
- **Service non déployé** : les trames sont rejetées si le service Centreon n'a pas été déployé (génération + `CFGMOVE`). Le provisioning fait cette étape automatiquement.
- **Quorum par endpoint** : la règle de quorum est par cluster Proxmox (pas de vmid / nœud).
- **« % disque VM » et agent invité** : le pourcentage utilise désormais le total vu par l'**agent invité** quand il existe (plus fiable que la taille allouée). Les VM QEMU **sans agent** n'ont pas de mesure fiable → elles iront en « pas de donnée » (ou choisissez « Conserver l'état »). **Prévenez le NOC** : des règles disque jusqu'ici silencieuses peuvent se mettre à alerter.

---

## FAQ / dépannage

**Le service Centreon reste à `Pending` ?**
Activez le check hôte (`hostCheckSeconds` > 0) et/ou le heartbeat OK (`okHeartbeatSeconds` > 0) : un check passif n'a pas de check actif qui le rafraîchit.

**Aucune alarme ne part ?**
1. Le module est-il **activé** (Admin → Centreon) ?
2. Le **mapping VM → hôte** est-il renseigné ?
3. Le service Centreon est-il **provisionné + déployé** (colonne « Provisionning » = OK) ?
4. `send_nsca` est-il installé sur le serveur Prox4u ?
5. Le **mot de passe NSCA** est-il correct (`.env` ou Page 3) ?

**Une alerte est-elle en cours ?**
La règle affiche son état (ok / alerte) dans le tableau. En cas d'échec d'envoi, le statut « Transmission » passe en **erreur** avec un message — la règle reste enregistrée, rien ne crash.

**Comment tester sans attendre une vraie alerte ?**
Action **Tester** sur une règle : envoie une trame de test vers Centreon.

**Une règle capteur (SMART / température / systemd / ZFS) n'alerte pas ?**
1. L'**agent Telegraf** est-il déployé sur le nœud (`60-telegraf-nodes.sh`) ? La règle **pool ZFS** exige aussi le script `zpool` (déployé avec l'agent).
2. La **cible** correspond-elle exactement à l'identifiant (disque `nvme0n1` sans `/dev/`, puce + feature, nom d'unité, nom de pool) ? Une cible inconnue ne déclenche jamais (pas d'erreur, pas de faux positif).
3. Pour la **température capteur**, le **seuil effectif** (Administration → Seuils) est-il bien en dessous de la température courante ? C'est lui qui prime sur le seuil saisi dans la règle.
