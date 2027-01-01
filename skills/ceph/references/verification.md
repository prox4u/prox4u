# Vérification de conformité — Ceph

Cette checklist sert à valider une collecte, une API et ses graphiques **sans faux OK**. Elle est à exécuter en labo, avec des données de test contrôlées.

## 1. Garde-fous avant de commencer

- [ ] Production non touchée ; aucun SSH hors `root@192.168.1.201`.
- [ ] Les autres nœuds sont traités manuellement, sans supposer un accès SSH.
- [ ] Aucune commande Ceph de modification et aucune commande `DROP`/`DELETE` InfluxDB.
- [ ] Les routes legacy, Hypervision v5 et les mesures anciennes sont conservées.
- [ ] Les tokens restent dans les variables d’environnement ; aucune valeur n’est affichée dans une trace ou un fichier commité.
- [ ] Les données absentes, ambiguës, incohérentes ou obsolètes sont attendues `unknown`/`null`.

## 2. Collecte Telegraf

- [ ] Le script installé porte la version attendue ; ne pas valider un `/tmp` obsolète.
- [ ] `bash -n deploiement/60-telegraf-nodes.sh` est vert avant déploiement.
- [ ] Le dry-run est fait avant toute écriture de configuration.
- [ ] Telegraf est actif et le self-test Ceph produit le nombre de lignes attendu, ou une erreur explicite.
- [ ] Les tables `ceph_*_v2` contiennent `cluster_id` (FSID) et `collector_node` ; `endpoint_id` peut être absent.
- [ ] Les lignes avec des chaînes numériques vides sont lues comme `null`, pas comme zéro.
- [ ] Les compteurs OSD/PG absents, nuls ou incohérents bloquent un `HEALTH_OK`.
- [ ] Les sections optionnelles absentes (CephFS, RGW) sont masquées, pas transformées en erreur globale.
- [ ] Les erreurs line protocol (`nan`, champ string vide, champs séparés par des espaces) sont corrigées dans le collecteur, jamais par suppression en base.

## 3. Mapping endpoint / FSID / collecteur

Tester au minimum :

| Scénario | Résultat attendu |
|---|---|
| Deux FSID avec les mêmes noms d’OSD, pool, mon ou versions | Deux identités distinctes ; aucune fusion |
| Deux collecteurs pour un même FSID | Données conservées par collecteur ; conflit éventuel → `unknown` |
| Collecteur absent de la topologie | Rejet explicite ou ligne non attribuée ; jamais d’attribution devinée |
| Collecteur partagé entre endpoints | Aucune lecture non scopée ; ambiguïté signalée |
| `endpoint_id` absent | Mapping par topologie/`sites.json` si la preuve est unique |
| Topologie vide mais `sites.json` prouve un nœud unique | Mapping non scopé accepté seulement dans ce cas prouvé |
| Ligne ancienne ou section incomplète | Pas de ressuscitation d’un OK courant ; erreurs/`incompleteSections` conservés dans la réponse |
| Plusieurs FSID dont une ligne non scopée peut appartenir | Projection top-level ambiguë plutôt qu’un OK mono-cluster exhaustif |

Vérifier que le tag Telegraf `host` n’est jamais utilisé comme hôte OSD. Le champ stable est `osd_host_name`; l’ancien tag `osd_host` reste seulement un repli legacy.

## 4. API v2 et historique

- [ ] `/api/ceph/v2?endpoint=...` retourne les clusters avec leur FSID et leurs collecteurs.
- [ ] `/api/ceph-history/v2` isole les séries par `cluster_id` et ne fait aucun AVG/COUNT inter-FSID.
- [ ] Les populations scoped et unscoped sont lues séparément, avec repli progressif pour les anciennes tables sans `endpoint_id`.
- [ ] Une agrégation incomplète ou ambiguë donne `null`, pas une moyenne trompeuse.
- [ ] Une table v2 absente est une absence confirmée ; une erreur de requête/shard ne déclenche pas un repli legacy silencieux.
- [ ] Les erreurs par section restent attribuées au bon FSID dans `errors`/`incompleteSections`. `incompleteByCluster` et `errorsByCluster` sont internes, pas des champs API.
- [ ] Les routes legacy restent disponibles pour rollback et renvoient des erreurs explicites si leur schéma obligatoire est absent.

## 5. Capacités RBD et Storage

### Calcul logique

- [ ] `used_bytes` logique correspond à `stored`.
- [ ] `used_bytes` correspond à `stored` ; `total_bytes` reprend le total Ceph existant, avec repli `stored + max(0, max_avail)` seulement s’il est absent.
- [ ] `raw_used_bytes` conserve séparément la valeur brute issue de `bytes_used`/réplication.
- [ ] `usedPct` est calculé sur la base logique, pas sur la valeur brute avec réplication.
- [ ] Les valeurs sont cohérentes avec `pvesm status` et `ceph df detail` pour le même FSID/pool.

### Chaîne de propagation

- [ ] Le collecteur émet `raw_used_bytes` dans `ceph_pool_v2`.
- [ ] La requête Ceph v2 le sélectionne (`fullCols`) et le normalise en `rawUsedBytes`.
- [ ] L’enrichissement RBD le transmet au poller.
- [ ] Le poller écrit `raw_used_bytes` dans `datastore_metrics` uniquement pour les storages enrichis et lorsque la valeur est présente.
- [ ] La requête historique tolère `No field named raw_used_bytes` sur les anciens buckets ; les nouveaux buckets consolidés propagent le champ lorsqu’il est présent.
- [ ] Les points RBD sans base logique sont exclus du calcul et comptés dans `legacyRawIgnoredCount`.
- [ ] L’UI affiche cet avertissement et ne crée jamais de série RRD synthétique.

### Deep-links et homonymes

- [ ] Format normalisé : `/storage?view=<endpoint>&sel=<endpoint>/<datastore>`.
- [ ] Le slash du `sel` est encodé dans l’URL (`%2F`).
- [ ] La vue agrégée et la vue endpoint ne sélectionnent pas un datastore homonyme d’un autre endpoint.
- [ ] Le deep-link déplie le bon datastore et affiche Occupation/Capacity planning avec les bonnes capacités.

## 6. Historique et forecasting

- [ ] L’historique Ceph v2 ne mélange pas les FSID et ne fabrique pas de bins manquants.
- [ ] L’historique Storage filtre strictement sur `cluster + storage + time`.
- [ ] Les points legacy RBD exclus sont signalés, pas silencieusement transformés en zéros.
- [ ] Une série courte retourne `forecast.insufficientData=true` ou une projection non fiable selon le contrat Storage.
- [ ] Aucun débit, projection ou filesystem n’est inventé en absence de données.
- [ ] Les anciennes mesures brutes restent en InfluxDB pour traçabilité/rollback, même si elles sont exclues du calcul logique.

## 7. UI Hypervision et Storage

Pour chaque graphique du catalogue [`graphiques.md`](graphiques.md) :

- [ ] la page/version correcte est ouverte (v6 canonique, v5 seulement pour rollback) ;
- [ ] le FSID est explicitement sélectionné quand plusieurs clusters existent ;
- [ ] les valeurs, unités et fraîcheur correspondent à l’API ;
- [ ] une donnée inconnue est affichée `—`/`unknown`, jamais `0 %` ou `OK` ;
- [ ] les deep-links Storage fonctionnent ;
- [ ] aucune erreur console n’apparaît.

Vérifier aussi les configurations de grille v6 (`overviewV6`, `endpointViewV6`, `nodePageV6`) sans modifier les layouts v5.

## 8. Proxmox et agent QEMU

- [ ] Comparer `/api/storage-inventory` et `/api/ceph/v2` avec `pvesm status` et `ceph df detail` en lecture seule.
- [ ] Un endpoint déployé par un autre nœud du cluster ne change pas l’identité FSID.
- [ ] Si l’agent QEMU est inactif, `/agent/status` 501 ou `/agent/get-fsinfo` 500, le filesystem invité reste `unknown`.
- [ ] Ne jamais modifier les mots de passe des comptes réels pour un test ; utiliser uniquement les comptes de test prévus par le projet.

## 9. Centreon, Health Score et audit

- [ ] Une règle Centreon Ceph utilise le FSID `target.clusterId` lorsque plusieurs clusters existent.
- [ ] Un FSID vide ne produit pas un faux échec multi-clusters ; l’ambiguïté ne produit aucun échantillon/faux OK.
- [ ] Les métriques Ceph unknown restent `null`, pas `OK`.
- [ ] La pénalité Health Score Ceph ne s’applique que sur une information Ceph connue ; `cephInfo=null` n’invente pas de pénalité.
- [ ] Les constats d’audit Ceph restent cliquables et ne masquent pas les données inconnues.

## 10. Logs et livraison

- [ ] Aucun `No field named ...` non maîtrisé dans les logs après rechargement.
- [ ] Aucun secret/token dans les fichiers créés ou les artefacts Git.
- [ ] `git diff --check`, liens Markdown, tests, typecheck et build sont verts si du code a changé.
- [ ] API + Proxmox + UI ont été validés en labo.
- [ ] Commit/push attend une autorisation explicite ; production reste exclue.
