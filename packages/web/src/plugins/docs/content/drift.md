# Dérive de configuration

La **détection de dérive** de Proxmox : une photographie de la configuration du parc, prise à **intervalle réglable** (défaut **6 heures**), comparée à une **baseline** de référence — chaque écart est listé et peut déclencher une alarme.

- **Qui s'en sert** : l'exploitant qui veut savoir « qu'est-ce qui a changé depuis la dernière fois que tout était normal ? » et l'admin qui valide les changements planifiés.
- **Ce que ça fait** : snapshote 8 catégories de configuration PVE (lecture seule), les normalise (clés volatiles retirées **par catégorie**, listes comparées **par identifiant**, secrets hachés) et compare à la baseline. Les écarts alimentent la page et une métrique d'alarme.

---

## Comment s'en servir

### 1. Lire les écarts

Ouvrez **Dérive de configuration** dans le menu. Sélectionnez l'endpoint ; la page affiche :

- la date de la **baseline** et du **dernier snapshot**, avec leur **âge relatif** (« il y a N h ») ;
- le **nombre d'écarts** (répartition critique / moyenne / faible) — si la liste est plafonnée, « **N affichés sur M** » (M = total réel avant troncature) — et des filtres par catégorie (chips) ;
- un éventuel bandeau **« Instantané partiel »** : certaines catégories n'ont pas pu être lues (endpoint dégradé) — leur état précédent est **repris** plutôt que comparé (voir [en fond](#ce-qui-se-passe-en-fond)) ;
- la table des écarts : opération (**+** ajouté, **−** supprimé, **~** modifié, **⇄** réordonné — ex. règles firewall dont l'ordre a changé sans que le contenu change), catégorie, **gravité** (critique / moyenne / faible — règles par défaut : sécurité = critique, champs descriptifs = faible), **chemin** (ex. `vm.101.cores`, `storage[nfs1].content`, `ha[vm:101]` — les listes sont identifiées par une clé stable, pas par leur position), valeur **avant → après** (tronquée, survol = complète), **première apparition** (âge relatif) et nœud pour les configs VM.

La table est **triable** (chemin, catégorie, gravité, première apparition — en-têtes accessibles au clavier) et **paginée** (50 / 100 / 250 par page). La **recherche** filtre le chemin et les valeurs ; les filtres **gravité** et **catégorie** se cumulent avec elle. Tout l'état (endpoint, filtres, recherche, vue) vit dans **l'URL** (`?ep/cat/q/sev/view`) — une vue partageable ou mise en favori.

**Cliquer sur un écart** (souris ou clavier) ouvre le **détail avant/après côte à côte** — le JSON est mis en forme quand la valeur est du JSON. La bascule **Liste / Objet** regroupe les écarts **par objet** (VM, datastore, zone SDN, options datacenter…) dans des sections repliables, avec un lien direct vers la **VM** (Vue VM) ou le **datastore** (page Stockage). Les boutons **CSV** / **JSON** exportent la **vue filtrée** (CSV `;` + BOM, compatible Excel FR ; JSON = métadonnées + filtres + écarts).

### 2. Poser une nouvelle baseline

Après un changement de configuration **volontaire et approuvé**, un admin clique **« Définir comme baseline »** : une **confirmation en ligne** rappelle le nom de l'endpoint et le nombre d'écarts qui seront purgés. **Confirmer** collecte la configuration à la fraîche et en fait la référence (l'action est journalisée dans l'audit admin) ; **Annuler** ferme sans rien faire.

### 3. Être alerté

Une règle d'alarme sur la métrique **`config_drift`** (cible cluster ou nœud, opérateur « > », seuil 0 typique) déclenche dès qu'il y a au moins un écart vs baseline et récupère quand tout revient à la référence — fire-once/clear-once, hystérésis, suppression et webhook s'appliquent comme pour les autres métriques.

---

## Ce qui se passe en fond

La collecte est **100 % lecture seule** (décision Prox4u : aucune écriture côté PVE) :

1. **À l'intervalle réglé** (tick du poller ; défaut **6 h**, ajustable via `data/drift.json`, plancher 15 min), par endpoint : config VM (`qm`/`pct config` par guest), définitions de stockages, réseau SDN (zones/controllers), options datacenter, firewall (règles + options), règles HA, jobs de backup, accès/ACL — les catégories sont lues en **parallèle** (concurrence bornée) ;
2. **Normalisation** : clés volatiles retirées **par catégorie** (`digest`+`version` partout ; `state` CONSERVÉ pour les règles HA — un `started`→`disabled` est un vrai changement ; `pos` CONSERVÉ pour le firewall — la position est l'identité d'une règle ; clés passagères retirées pour les VM), listes comparées **par identifiant stable** (ex. `storage.nfs1`, `ha[vm:101]` — sinon un réordonnancement PVE parserait en dérive), **valeurs sensibles hachées (SHA-256)** — jamais de mot de passe au repos ;
3. **Comparaison** à la baseline → écarts `{chemin, op, avant, après}` ; une règle firewall réordonnée (contenu inchangé, position changé) donne l'opération **`moved`** (⇄) ; premier snapshot = **baseline automatique** (pas d'alerte au démarrage) ;
4. **Posture conservatrice (échec ≠ vide)** : une catégorie dont la lecture échoue marque le snapshot **`partial`** et l'**instantané précédent est repris** (jamais re-haché vide — ce qui parserait en « tout supprimé ») ; un `[]` réussi = vide réel, conservé ; endpoint injoignable sans état précédent → pas d'écrasement.

**Suivi des écarts** : chaque écart conserve `firstSeenAt`/`lastSeenAt` — un écart connu (même chemin + même valeur) garde sa première apparition ; un écart disparu = résolu. **Rétention** : le journal est borné (**500 écarts / 30 jours**, purge par **âge réel** depuis la dernière observation) et le total pré-troncature est rapporté (`diffTotal` → « N affichés sur M »).

---

## Configuration (récap)

| Élément | Où | Défaut |
|---|---|---|
| Intervalle de snapshot | `data/drift.json` (admin, rechargé à chaud) | 6 h (plancher 15 min) |
| Baseline initiale | automatique | premier snapshot |
| Reset baseline | page (admin uniquement) | manuel, audit HMAC |
| Instantané à la demande | `POST /api/admin/config-drift/snapshot` (admin, audit HMAC) | à la demande — sans toucher la référence |
| Rétention des écarts | serveur (constantes) | 500 écarts / 30 jours (purge par âge réel) |
| Alerte | règle d'alarme `config_drift` | à créer (opt-in) |

---

## Limites connues

- **Pas de causalité ni d'approbation** : la page liste les écarts ; elle ne sait pas si un changement était planifié (un « plan de changement approuvé » serait une évolution ultérieure).
- **Réseau limité au SDN** : les bridges/bonds classiques vivent dans `/etc/network/interfaces`, hors API PVE — non snapshottés (la config réseau des VM reste couverte via `net0…`).
- **Snapshots séparés par catégorie** : deux lectures d'une même catégorie à des instants différents ne sont pas atomiques (risque théorique de faux écart en cas de changement pendant la collecte). Une catégorie en échec de lecture est marquée `partial` et son état précédent est **repris** (jamais de faux « tout supprimé ») ; un re-snapshot à la demande est possible via `POST /api/admin/config-drift/snapshot` (admin) ou en attendant le tick suivant.
- **Baseline manuelle après gros changement** : oublier de la poser génère du bruit jusqu'au prochain reset.
- **Gravité par défaut** : la gravité des écarts (critique / moyenne / faible) suit des **règles par défaut** calculées côté page ; la surcharge par catégorie (`drift.json`) et la métrique d'alarme dédiée sont prévues (DRF-C).

---

## FAQ / dépannage

**Je vois « Pas encore de baseline » ?**
Le premier snapshot n'a pas encore eu lieu (démarrage récent) ou l'endpoint est injoignable. Le snapshot part au premier tick du poller ; vérifiez la santé de l'endpoint.

**Un écart apparaît alors que je n'ai rien changé ?**
Vérifiez le chemin : certaines valeurs légitimement volatiles échappent à la liste (ex. champs ajoutés par PVE lors d'une mise à jour). Si l'écart est voulu, posez une nouvelle baseline ; sinon investigatez.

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