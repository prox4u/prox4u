# Post-mortem — Module Ceph (issue GitHub #8) — 30/12/2026

Session de mise en production du monitoring Ceph (widget cluster + nœud, script Telegraf
`prox4u-telegraf-ceph.sh`, route `/api/ceph`). Rapport honnête : ce qui a merdé, dans quel
ordre, pourquoi — et ce qui a fini par fonctionner, chaque solution étant **vérifiée contre
la vraie base ou la spec officielle** avant redéploiement.

## 1. Chronologie des problèmes et des approches échouées

### P1 — Déploiement qui « bloque » sur ProxSite1 (`+ cat` puis rien)
- **Cause** : backticks dans un commentaire du heredoc de conf **non quoté** → bash exécute
  `` `ceph` `` comme substitution à la génération. Un `ceph` nu qui hang = déploiement figé.
- **Approche échouée** : rien — le piège était déjà documenté dans le script pour un autre
  heredoc ; j'y suis tombé en ajoutant le bloc Ceph. (Et mon commentaire correctif contenait
  lui-même des backticks — second passage.)
- **Fix** : retirer les backticks (`32cf6ec`, `4dfeb84`). **Leçon** : dans un heredoc non
  quoté, tout `$()` et tout backtick s'exécute.

### P2 — Script ceph muet (0 ligne), Telegraf sans erreur visible
- **Cause 1** : appels python `jrun('-s', '--format json')` → `'--format json'` passe comme
  **un seul argument** (avec espace) → ceph rc≠0 → toutes les sections sautées.
  **Fix** `01a3e45` : helper `_cmd()` qui découpe chaque argument sur ses espaces.
- **Cause 2** : `ceph osd perf --format json` renvoie un **dict** (pas une liste) selon le
  build → itération sur clés str → `AttributeError` → script exit 1 **chaque cycle**.
  **Fix** `9ca737f` : guards `isinstance` partout + perf tolérant liste/dict/`{osds:[…]}`.
- **Cause 3** : mon guard perf inséré **avant** `walk(tree)` mais l'ancienne ligne non gardée
  subsistait **après** et ré-écrasait → crash persistant. **Fix** `7027c0a` : ligne obsolète
  retirée.
- **Leçon** : ne jamais supposer la shape d'un JSON CLI — tester les formes adverses.

### P3 — « Tables ceph_* introuvables » : erreurs de parsing Telegraf (la plus longue)
Trois causes successives, chacune masquant la suivante (une seule ligne invalide fait rejeter
**tout le lot du cycle**) :
1. **Champ string vide** `flags=""` → rejet (`expected timestamp at 1:32`). Fix : ne jamais
   émettre de champ string vide (`2656372` partie).
2. **Champs séparés par des ESPACES** → le parser s'arrête au 2ᵉ champ et attend un timestamp.
   **Spec officielle** : les champs se séparent par des **virgules** ; l'espace délimite
   tags→champs puis champs→timestamp. Confirmé par doc InfluxDB + exemples Telegraf +
   **tests lt1…lt7 exécutés sur le nœud** (une ligne par format) + le format qui marchait déjà
   (`quorum_detail` en virgules). Fix : toutes les lignes en virgules (`2656372`).
3. **Valeur `nan`** → `expected field at 6:33`. Le `nan` **n'est pas dans la spec** line
   protocol. Fix : champs optionnels **omis** quand None (`1aeab37`).

### P4 — Shapes squid réelles (`b771077`)
`ceph -s` sans clé `osd` (comptage depuis `osd dump`), `mon stat` → clé `quorum [{rank,name}]`,
`pg stat` → `pg_summary.num_pg_by_state [{name,num}]`, `osd df` → `utilization`/`kb`/`reweight`.
Chaque shape récupérée sur le nœud réel puis codée avec repli. Checks acceptés en liste **ou**
dict (shape ProxMenux, `396a268`).

### P5 — « OSD 0/0 · PG 0 » à l'écran (correctif serveur `72c556d`)
La colonne `flags` n'existait pas en base (cluster jamais en flags) → la requête complète
échouait (`No field named flags`) → repli `baseCols` sans `osd_total`. Fix : flags lus dans
une requête séparée tolérante.

### P6 — osd.1 et lab-rbd « avalés » : la fusion de points (le nœud du problème)
- **Mécanisme** (doc InfluxDB 3 + reproduction) : même mesure + même tags + **même timestamp**
  = un seul point, champs fusionnés. Tous les lignes d'un run partageant le même timestamp →
  osd.0/osd.1 et lab-rbd/.mgr s'écrasaient mutuellement.
- **Approche 1 — dimensions en TAGS** (`72c556d`) : **ÉCHEC** — le schéma des tables existantes
  fige `osd`/`pool`/… en colonnes **champs** ; écrire un tag homonyme → `invalid column type`
  HTTP 400. `DROP TABLE`/`DELETE FROM` non supportés par InfluxDB 3 Core → schéma figé.
- **Approche 2 — timestamp ns unique par ligne** (`db63743`) : validé en écriture directe
  (osd 90/91 coexistent)… mais **ÉCHEC via Telegraf** : les lignes arrivent en base avec
  **précision seconde** (troncation dans le chemin Telegraf) → re-fusion.
- **Approche 3 — tag `k` = index de ligne** (`19d21cf`, VERSION `.k`) : séries **distinctes par
  tag** → aucune fusion quelle que soit la précision. Validé contre la vraie base avec **un
  seul timestamp partagé pour toutes les lignes** (pire cas) : osd 0+1 et KCHK1+KCHK2
  coexistent. Ajout d'une nouvelle colonne tag = accepté par iox (testé).
- **Leçon** : l'anti-fusion doit reposer sur l'**identité de série** (tags), pas sur le
  timestamp — surtout quand la précision d'écriture est inconnue.

### P7 — Process : le md5sum ne prouvait rien
L'utilisateur redeployait un `/tmp` obsolète sans le vérifier → boucles de « redéploie » à
perdu. **Fix structurel** (`024959c`) : le script de déploiement **s'auto-teste** (exécute le
script ceph installé, throttle purgé, affiche N lignes ou l'échec) + **marqueur VERSION**
affiché à l'installation + smoke test local avec faux `ceph` aux formes adverses avant chaque
push. C'est ce qui a permis de borner P2/P3 en quelques allers au lieu de dizaines.

## 2. Ce qui a fonctionné (synthèses validées)

| Méthode | Apport |
|---|---|
| **Tests mono-ligne sur le nœud** (`telegraf --test` avec une ligne par format, lt1…lt7) | A établi la règle virgules/espace en 1 aller — la spec seule ne suffisait pas (le parser 1.40 est strict) |
| **Écritures directes dans la vraie base** depuis le serveur (write_lp / api/v2) | A prouvé le conflit de schéma (tags), la fusion à timestamp identique, et la validité du tag `k` **sans toucher aux nœuds** |
| **Smoke test faux `ceph`** (formes adverses : perf dict, checks vides, df KO, shapes squid) | Chaque régression de parsing attrapée avant déploiement |
| **Validateur de grammaire** (script selon la spec officielle) sur les 12 types de lignes | Conformité vérifiable en local |
| **Self-test + VERSION dans le déploiement** | Fin du mode silencieux ; preuve immédiate « bon script installé » |
| **Doc officielle + forums** (line protocol, duplicate points, InfluxDB 3 clustered LP) | Les règles virgules/espace/timestamp et la fusion de points sont documentées — ne plus deviner |
| **ProxMenux comme référence** (skill monitoring-proxmenux) | Validation de l'approche CLI local (pas d'exporter), shape `checks` dict, synthèse verdict+checks |

## 3. État final (validé en base le 30/12/2026, 22:27 UTC)

- Script template **VERSION `.k`** (`19d21cf`, md5 `400691feb8d8b702b085271e8d5283ee`) — déployé
  sur ProxSite1/ProxSite2/proxmox.
- **Données vérifiées en base** : osd.0 **et** osd.1 au même timestamp (tag `k`), lab-rbd **et**
  .mgr, HEALTH_OK 2/2 OSDs 33 PG — le widget KPI affiche OSD 2/2 avec les deux pools.
- Côté serveur : correctif flags (`72c556d`) + widget KPI (`7831339`) buildés, prox4u redémarré.
- **UI finale** : widget KPI (bandeau santé + 4 tuiles + barres) + **boutons ⓘ accessibles**
  (`0c35071`) : infobulle en portal fixed (non rognée par l'overflow-hidden de la carte),
  ouverture survol/focus/tap, textes pédagogiques FR/EN (`ceph.hint.*`).
- Reste : validation UI par l'utilisateur, puis commentaire + clôture issue #8.

## 4. Leçons transverses

1. **Line protocol = grammaire stricte** : champs virgulés, pas de `nan`, pas de chaîne vide,
   timestamp optionnel en fin — tout est dans la spec ; la tester sur le vrai parser.
2. **Identité de série = tags** : pour garantir la coexistence de lignes, varier les **tags**,
   jamais compter sur le timestamp.
3. **Schéma figé** (InfluxDB 3 Core ici) : pas de DROP/DELETE, conflit champ↔tag impossible →
   concevoir le format **avant** la première écriture en prod.
4. **Auto-test dans le déploiement** > confiance dans les transferts de fichiers.
5. **Vérifier contre la vraie cible** (base réelle, nœud réel) plutôt que redéployer à l'aveugle.