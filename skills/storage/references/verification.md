# Vérification Storage — multi-endpoints et RBD

Checklist de validation en labo. Elle complète [`rbd-multi-cluster.md`](rbd-multi-cluster.md) ; la collecte Ceph est vérifiée avec `skills/ceph/references/verification.md`.

## 1. Garde-fous

- [ ] Production non touchée ; aucun SSH hors `root@192.168.1.201` si un nœud doit être contrôlé.
- [ ] Aucune commande Ceph d’administration et aucun `DROP`/`DELETE` InfluxDB.
- [ ] Les routes legacy, Hypervision v5 et les mesures anciennes sont conservées.
- [ ] Les tokens restent dans l’environnement ; aucun secret dans les commandes commitées ou le chat.
- [ ] Les données absentes, ambiguës, incohérentes ou obsolètes restent `unknown`/`null`.

## 2. Inventaire multi-endpoints

- [ ] `/api/storage-inventory` retourne tous les endpoints, sans paramètre `endpoint`.
- [ ] Deux datastores homonymes sur deux endpoints restent deux lignes distinctes.
- [ ] La vue `view=all` et la vue `view=<endpoint>` ne mélangent pas les sélections.
- [ ] En cas d’échec d’un endpoint, le cache périmé est utilisé ou l’endpoint est omis avec log ; aucune valeur n’est inventée.
- [ ] Les capacités inconnues restent `—`, pas `0 %`.

## 3. Enrichissement RBD

Vérifier les conditions une par une :

- [ ] PVE ne connaît ni `used` ni `total` pour le datastore testé ; si PVE connaît l’une des valeurs, Ceph ne la remplace pas.
- [ ] La réponse Ceph est `mode='v2'`, `ambiguous=false`, avec un seul cluster non stale.
- [ ] La section `pools` est complète et un seul pool correspond au datastore.
- [ ] `usedBytes`/`totalBytes` sont finis et cohérents (`total > 0`, `0 <= used <= total`).
- [ ] `used_bytes=stored` ; `total_bytes` reprend le total Ceph existant, avec repli `stored + max(0, max_avail)` seulement s’il est absent.
- [ ] `raw_used_bytes` reste séparé et n’est pas utilisé pour le ratio logique.
- [ ] `rawUsedBytes` est propagé au poller seulement lorsqu’il est présent et que l’enrichissement est accepté.

Comparer avec `pvesm status` et `ceph df detail` en lecture seule sur un nœud autorisé, pour le même FSID et pool.

## 4. Historique et garde-fou RBD

- [ ] `/api/storage-datastore-history?endpoint=<id>&range=month` utilise 31 jours ; `year` utilise 365 jours.
- [ ] Un endpoint inconnu retourne une réponse vide **200**, pas une erreur Ceph 404.
- [ ] Le filtre est strict sur `cluster = endpointId`, `storage` et `time`.
- [ ] Les points raw priment sur les points agg à timestamp égal.
- [ ] Si les types PVE sont illisibles, les lignes sont exclues fail-closed.
- [ ] Un point RBD sans `raw_used_bytes` est exclu et compté dans `legacyRawIgnoredCount`.
- [ ] Si des points sont ignorés, la réponse Influx est conservée ; aucun repli RRD ne remplace ces points.
- [ ] Les anciens buckets consolidés sans `raw_used_bytes` sont exclus et signalés ; les nouveaux buckets propagent le champ lorsqu’il est présent.
- [ ] Un historique logique court peut retourner `forecast.insufficientData=true` ou une projection non fiable.
- [ ] Le forecast reste le forecast générique Storage, pas une projection Ceph-pool dédiée.

## 5. Deep-links et UI

Ouvrir avec une session de test :

```text
/storage?view=all
/storage?view=clusterproxmox&sel=clusterproxmox%2Flab-rbd
```

Vérifier :

- [ ] `storageDeepLink()` encode correctement endpoint et datastore ;
- [ ] le deep-link déplie, surligne et fait défiler jusqu’à la bonne ligne ;
- [ ] changer de vue efface `type` et `sel` ;
- [ ] `range=month` et `range=year` changent bien la fenêtre demandée ;
- [ ] Occupation et Capacity planning utilisent les bonnes capacités ;
- [ ] l’avertissement `legacyRawIgnored` est visible quand des points sont exclus ;
- [ ] aucune erreur console.

Tester deux datastores de même nom sur deux endpoints : la sélection ne doit jamais cibler l’autre endpoint.

## 6. API de contrôle — session existante

```bash
COOKIE_JAR=/tmp/opencode/storage-lab.cookies

curl -sk -b "$COOKIE_JAR" \
  'https://localhost:8080/api/storage-inventory'

curl -sk -b "$COOKIE_JAR" \
  'https://localhost:8080/api/storage-datastore-history?endpoint=clusterproxmox&range=month'

curl -sk -b "$COOKIE_JAR" \
  'https://localhost:8080/api/ceph/v2?endpoint=clusterproxmox'
```

Ne pas coller de mot de passe ou de token dans ce fichier. Pour les routes Ceph et leur mapping, voir `skills/ceph/references/api.md`.

## 7. Tests et livraison

- [ ] `packages/web/src/plugins/storage/lib/deep-link.test.ts` est vert ;
- [ ] `packages/shared/src/storage-inventory.test.ts`, `storage-volumes.test.ts` et `overcommit.test.ts` sont verts ;
- [ ] `packages/server/src/modules/supervision/routes.test.ts` et `packages/server/src/modules/ceph/data.test.ts` sont verts si le code associé change ;
- [ ] ajouter un test direct pour l’exclusion RBD/`legacyRawIgnoredCount` si ce garde-fou est modifié ;
- [ ] vérifier les liens Markdown, l’absence de secrets, `git diff --check`, tests, typecheck et build ;
- [ ] valider API + Proxmox + UI en labo avant tout push ;
- [ ] commit/push seulement avec autorisation explicite.
