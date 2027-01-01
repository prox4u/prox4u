# Storage RBD et multi-clusters — contrats de reprise

Référence associée au commit **`6c2bd95`** (`fix(storage): fiabiliser le multi-cluster et les capacites RBD`). Les règles de collecte Ceph restent dans `skills/ceph/` ; ce document couvre uniquement la chaîne Storage.

## 1. Identités à ne pas mélanger

| Notion | Identifiant utilisé |
|---|---|
| Endpoint Prox4u | `endpointId` dans l’API, `view` dans l’URL, tag `cluster` de `datastore_metrics` |
| Cluster Ceph | FSID `cluster_id` dans `/api/ceph/v2`, jamais dans `datastore_metrics.cluster` |
| Datastore | nom `storage`, qualifié dans `sel=<endpointId>/<datastore>` |
| Collecteur Ceph | `collector_node`, utilisé pour prouver le mapping endpoint/collecteur |

Un datastore homonyme sur deux endpoints ne doit jamais partager sa sélection, son historique ou sa capacité.

## 2. Routes Storage

### `GET /api/storage-inventory`

- **Aucun paramètre `endpoint`** dans la route actuelle : elle retourne tous les endpoints.
- Réponse : `{ endpoints: [{ endpointId, storages, vms }] }`.
- Cache serveur **5 min par endpoint**.
- En cas d’échec : réponse cachée si disponible, sinon endpoint omis et erreur loggée.
- Les datastores RBD peuvent être enrichis depuis Ceph v2 avant retour.

### `GET /api/storage-datastore-history`

- `endpoint` optionnel : défaut `defaultEndpointId`.
- `range=month` → 31 jours ; toute autre valeur → `year`, 365 jours.
- Endpoint inconnu → **200** avec `{ endpointId, range, datastores: [] }`.
- Cache **5 min par endpoint/range**.
- Réponse :

```text
{
  endpointId,
  range,
  datastores: [{
    storage,
    totalBytes,
    points: [{ time, used, total }],
    forecast,
    legacyRawIgnoredCount?
  }],
  legacyRawIgnoredCount?
}
```

`time` est en secondes Unix. `forecast` est le forecast générique Storage (`insufficientData`, `reliable`, `slopePerDay`, `daysTo80/90`, `projection`, rétention…) ; ce n’est pas une API de projection Ceph-pool.

## 3. Enrichissement RBD — conditions complètes

L’enrichissement `enrichRbdStorageWithCeph` ne s’applique que si :

1. PVE ne connaît **ni `used` ni `total`** pour le datastore RBD concerné ; si PVE connaît l’une de ces valeurs, Ceph ne la remplace pas ;
2. le payload Ceph est `mode='v2'` et `ambiguous=false` ;
3. il existe exactement un cluster, non `stale`, avec une section `pools` complète ;
4. un seul pool correspond au nom du datastore ;
5. `usedBytes` et `totalBytes` sont finis, `totalBytes > 0`, `usedBytes >= 0` et `usedBytes <= totalBytes`.

Si ces conditions sont remplies :

```text
used  = pool.usedBytes
total = pool.totalBytes
```

`rawUsedBytes` n’est pas obligatoire pour cet enrichissement, mais il est propagé séparément lorsqu’il est présent.

## 4. Capacités RBD

- `used_bytes` logique = **`stored`** ;
- `total_bytes` = **total Ceph existant** ;
- seulement si ce total est absent, le collecteur calcule **`stored + max(0, max_avail)`** ;
- `raw_used_bytes` = `bytes_used` avec réplication, conservé pour la traçabilité brute ;
- `raw_used_bytes` ne sert jamais au calcul du ratio logique `usedPct`.

Ne pas écrire que `total_bytes` est toujours `stored + max_avail` : le total Ceph existant est prioritaire.

## 5. Chaîne d’historique

1. Le poller écrit `datastore_metrics` pour les storages à capacité connue, avec `used_bytes`, `total_bytes` et éventuellement `raw_used_bytes` pour les storages enrichis.
2. La route lit `raw` et `agg`, déduplique par `cluster@storage@time` ; le point raw prime sur le consolidé.
3. Le filtre SQL et le contrôle TypeScript imposent `cluster = endpointId` et le datastore courant.
4. Si les types de stockage PVE sont illisibles, la lecture est **fail-closed** : toutes les lignes sont exclues.
5. Pour un datastore RBD courant, un point sans `raw_used_bytes` est exclu et compté dans `legacyRawIgnoredCount`.
6. Si des points ont été ignorés, la réponse Influx est conservée : **pas de repli RRD pour remplacer ces points**.
7. Sinon, le repli RRD général peut être utilisé si InfluxDB a moins de 7 jours distincts ou est indisponible. Il ne doit jamais combler les points RBD exclus par le garde-fou.

### Compatibilité des buckets consolidés

`influx-consolidator.ts` propage désormais `raw_used_bytes` dans les nouveaux buckets lorsqu’il est présent, avec repli de schéma pour les tables raw anciennes. Les buckets consolidés antérieurs sans ce champ restent exclus par le garde-fou. Aucun backfill destructif n’est nécessaire ; ne pas masquer ces points par une série synthétique.

Les tables Ceph `ceph_*_v2` ne sont pas consolidées : leur historique Ceph lit `raw` uniquement.

## 6. UI et deep-links

Paramètres URL de `StoragePage` :

| Paramètre | Sens |
|---|---|
| `view` | `all` = vue agrégée, sinon `endpointId` |
| `q` | recherche |
| `type` | filtre de type ; effacé lors d’un changement de vue |
| `sel` | sélection exacte `<endpointId>/<datastore>` ; déplie, surligne et fait défiler jusqu’à la ligne |
| `range` | `year` par défaut ou `month` = 31 j |

`setView` efface `type` et `sel`. `setRange('year')` supprime `range`.

Helper canonique :

```text
storageDeepLink(endpointId, datastore)
→ /storage?view=<endpoint>&sel=<endpoint>/<datastore>
```

Les deux parties sont encodées avec `encodeURIComponent`. Exemple labo :

```text
/storage?view=clusterproxmox&sel=clusterproxmox%2Flab-rbd
```

Le drill-down contient `storage-occupancy`, `storage-capacity` et `storage-vms`. La disposition est persistée par compte avec le scope `storageView « <endpointId>/<datastore> »`.

L’avertissement `storage.drilldown.legacyRawIgnored` affiche le nombre de points RBD exclus. Un historique logique court peut donner `forecast.insufficientData=true` ; ce n’est pas une erreur à corriger par une série artificielle.

## 7. Tests existants et lacunes

Existants :

- `packages/web/src/plugins/storage/lib/deep-link.test.ts` : encodage endpoint/datastore et qualification de la vue ;
- `packages/shared/src/storage-inventory.test.ts` : inventaire/filtrage/forecast générique ;
- `packages/shared/src/storage-volumes.test.ts` et `overcommit.test.ts` : volumes physiques et RBD thin ;
- `packages/server/src/modules/supervision/routes.test.ts` : filtre cluster strict et helpers associés.

Lacunes à couvrir avant toute modification :

- exclusion directe des points RBD sans `raw_used_bytes` et `legacyRawIgnoredCount` dans les routes de supervision ;
- comportement du consolidateur sans `raw_used_bytes` ;
- deep-link avec datastores homonymes sur deux endpoints ;
- forecast RBD avec historique logique insuffisant.

## 8. Interdictions

- Aucun `DROP`/`DELETE` InfluxDB pour corriger l’historique.
- Aucune série RRD synthétique pour les points RBD exclus.
- Aucune production sans autorisation explicite ; aucune commande Ceph d’administration.
- Aucun token, mot de passe ou identifiant sensible dans les exemples ou Git.

Pour la collecte Ceph et les widgets, voir `skills/ceph/SKILL.md` et `skills/ceph/references/graphiques.md`.
