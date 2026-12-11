# Dérive de configuration

La **détection de dérive** de Proxmox : une photographie de la configuration du parc, prise **toutes les 6 heures**, comparée à une **baseline** de référence — chaque écart est listé et peut déclencher une alarme.

- **Qui s'en sert** : l'exploitant qui veut savoir « qu'est-ce qui a changé depuis la dernière fois que tout était normal ? » et l'admin qui valide les changements planifiés.
- **Ce que ça fait** : snapshote 8 catégories de configuration PVE (lecture seule), les normalise (clés volatiles retirées, listes triées, secrets hachés) et compare à la baseline. Les écarts alimentent la page et une métrique d'alarme.

---

## Comment s'en servir

### 1. Lire les écarts

Ouvrez **Dérive de configuration** dans le menu. Sélectionnez l'endpoint ; la page affiche :

- la date de la **baseline** et du **dernier snapshot** ;
- le **nombre d'écarts** et des filtres par catégorie (chips) ;
- la table des écarts : opération (**+** ajouté, **−** supprimé, **~** modifié), catégorie, **chemin** (ex. `vm.101.cores`), valeur **avant → après** (tronquée, survol = complète) et nœud pour les configs VM.

### 2. Poser une nouvelle baseline

Après un changement de configuration **volontaire et approuvé**, un admin clique **« Définir comme baseline »** : la configuration actuelle est collectée à la fraîche et devient la référence (les écarts existants sont purgés). L'action est journalisée dans l'audit admin.

### 3. Être alerté

Une règle d'alarme sur la métrique **`config_drift`** (cible cluster ou nœud, opérateur « > », seuil 0 typique) déclenche dès qu'il y a au moins un écart vs baseline et récupère quand tout revient à la référence — fire-once/clear-once, hystérésis, suppression et webhook s'appliquent comme pour les autres métriques.

---

## Ce qui se passe en fond

La collecte est **100 % lecture seule** (décision Prox4u : aucune écriture côté PVE) :

1. **Toutes les 6 h** (tick du poller), par endpoint : config VM (`qm`/`pct config` par guest), définitions de stockages, réseau SDN (zones/controllers), options datacenter, firewall (règles + options), règles HA, jobs de backup, accès/ACL ;
2. **Normalisation** : clés volatiles retirées (`digest`, `state`, `pos`, `version` — recalculées ou runtime), listes triées par clé stable (sinon un réordonnancement PVE parserait en dérive), **valeurs sensibles hachées (SHA-256)** — jamais de mot de passe au repos ;
3. **Comparaison** à la baseline → écarts `{chemin, op, avant, après}` ; premier snapshot = **baseline automatique** (pas d'alerte au démarrage) ;
4. **Posture conservatrice** : une catégorie dont la lecture échoue est omise du snapshot (jamais un tableau vide qui parserait en « tout supprimé ») ; endpoint injoignable → pas d'écrasement de l'état.

**Rétention** : le journal des écarts est borné (500 écarts / 30 jours) et purgé à chaque snapshot.

---

## Configuration (récap)

| Élément | Où | Défaut |
|---|---|---|
| Intervalle de snapshot | serveur (constante) | 6 h |
| Baseline initiale | automatique | premier snapshot |
| Reset baseline | page (admin uniquement) | manuel, audit HMAC |
| Rétention des écarts | serveur (constantes) | 500 écarts / 30 jours |
| Alerte | règle d'alarme `config_drift` | à créer (opt-in) |

---

## Limites connues

- **Pas de causalité ni d'approbation** : la page liste les écarts ; elle ne sait pas si un changement était planifié (un « plan de changement approuvé » serait une évolution ultérieure).
- **Réseau limité au SDN** : les bridges/bonds classiques vivent dans `/etc/network/interfaces`, hors API PVE — non snapshottés (la config réseau des VM reste couverte via `net0…`).
- **Snapshots séparés par catégorie** : deux lectures d'une même catégorie à des instants différents ne sont pas atomiques (risque théorique de faux écart en cas de changement pendant la collecte — re-snapshot à la demande via le reset ou l'attente du tick suivant).
- **Baseline manuelle après gros changement** : oublier de la poser génère du bruit jusqu'au prochain reset.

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