# Contrats API Ceph et Storage

Références lues dans `packages/server/src/modules/ceph/routes.ts`, `data.ts`, `packages/server/src/modules/supervision/routes.ts`, `packages/server/src/core/poller.ts`, `influx-consolidator.ts` et `packages/shared/src/ceph.ts`.

## 1. Règles communes

- Les routes `/api/*` sont protégées par le guard de session, sauf les routes publiques explicitement prévues (`/api/health`, `/api/auth/login`). Sans session valide : généralement **401**.
- `endpoint` absent sur les routes Ceph : endpoint par défaut, puis premier endpoint configuré. Endpoint inconnu sur `/api/ceph`, `/api/ceph/v2`, `/api/ceph-history` et `/api/ceph-history/v2` : **404** `{ error: "unknown endpoint: ..." }`.
- Une absence de données n’est pas nécessairement une erreur HTTP. Lire `source`, `mode`, `errors`, `ambiguous`, `stale` et les sections avant de conclure.
- Les caches Ceph courant sont de **1 min** par endpoint ; les historiques Ceph de **5 min**. Storage inventory/history utilise aussi un cache serveur de **5 min** par endpoint/clé.
- Ne jamais mettre de token dans un exemple curl commité. Les exemples supposent une session de test existante dans `$COOKIE_JAR`.

## 2. Vue d’ensemble des routes

| Route | Paramètres | Identité retournée | Source | Comportement attendu |
|---|---|---|---|---|
| `GET /api/ceph/v2` | `endpoint` optionnel ; **pas de paramètre `cluster`** | `clusters[]` avec `clusterId` (FSID), `collectorNode(s)`, sections ; top-level `ambiguous`, `mode`, `clusterId` | `ceph_*_v2`, avec repli legacy explicite sous conditions | Un FSID unique peut être projeté top-level ; plusieurs FSID → `ambiguous=true` et sélection client |
| `GET /api/ceph-history/v2` | `endpoint`, `days=1..30` (défaut 7), `cluster=<FSID>` optionnel | `clusters[]` par FSID, chaque entrée avec `health[]` et `pools[]` | `ceph_health_v2`, `ceph_pool_v2` | Aucun AVG/COUNT inter-FSID ; top-level `health`/`pools` seulement si un seul cluster est sélectionné |
| `GET /api/storage-inventory` | aucun paramètre endpoint dans la route actuelle | `{ endpoints: [{ endpointId, storages, vms }] }` | PVE + enrichissement RBD Ceph v2 | Capacité RBD seulement si le FSID/pool est prouvé ; erreurs endpoint omises ou cache périmé utilisé |
| `GET /api/storage-datastore-history` | `endpoint` optionnel, `range=month` ou `year` (défaut `year`) | `{ endpointId, range, datastores[], legacyRawIgnoredCount? }` | `datastore_metrics` raw + agg, repli RRD selon les cas | Filtre strict `cluster + storage + time` ; points RBD sans `raw_used_bytes` exclus et comptés |
| `GET /api/ceph` | `endpoint` optionnel | Payload legacy `CephPayload` | `ceph_*` | Rollback ; schéma incompatible → erreurs dans le payload ou payload `source: empty`, jamais de valeur devinée |
| `GET /api/ceph-history` | `endpoint`, `days=1..30` (défaut 7) | `{ days, binMs, generatedAt, health[], pools[] }` | `ceph_health`, `ceph_pool` | Lecture legacy refusée si mapping endpoint/nœuds vide ou ambigu ; réponse vide + log, pas de mélange |

> `/api/storage-inventory` ne prend pas `endpoint` dans l’implémentation actuelle : il retourne tous les endpoints. `/api/storage-datastore-history` retourne une réponse vide avec **200** pour un endpoint inconnu, contrairement aux routes Ceph qui renvoient 404.

## 3. `GET /api/ceph/v2`

### Réponse

`CephPayloadV2` conserve les champs legacy pour compatibilité et ajoute :

- `clusters: CephClusterPayload[]` ;
- `ambiguous: boolean` — vrai si les champs top-level ne désignent pas un cluster unique ;
- `mode: 'v2' | 'legacy' | 'empty'` ;
- `clusterId: string | null` — FSID si un seul cluster, `legacy` pour le repli, `null` si ambigu/absent ;
- `generatedAt`, `lastSuccessAt`, `errors`.

Chaque `CephClusterPayload` contient notamment :

- `clusterId`, `collectorNode`, `collectorNodes`, `osdHost`, `osdHosts` ;
- `health`, `mons`, `osds`, `pgs`, `pools`, `io`, `nets`, `versions`, `fs`, `rgw` ;
- `source`, `generatedAt`, `lastSuccessAt`, `stale`, `errors`, `incompleteSections?`.

Projection top-level :

- un seul cluster connu et non ambigu → ses sections sont répliquées dans les champs legacy ;
- plusieurs clusters, un cluster `unknown` ou une ambiguïté forcée → `ambiguous=true`, `clusterId=null`, `health=null`, tableaux top-level vides ; les données restent dans `clusters[]` ;
- aucune valeur numérique inconnue n’est transformée en zéro dans la projection legacy.

`stale` utilise un seuil de **15 min** (`CEPH_STALE_AFTER_MS`). La lecture v2 conserve les lignes sur **1 h** pour garder un cluster stale visible ; legacy reste strictement sur **10 min**.

### Tables v2 lues

Les requêtes ajoutent `endpoint_id` lorsqu’il existe, mais ne le rendent jamais obligatoire. Les colonnes minimales nécessaires sont `cluster_id`, `collector_node`, `time`.

| Table | Champs principaux lus |
|---|---|
| `ceph_health_v2` | `cluster_id`, `collector_node`, `status`, `flags`, `osd_total`, `osd_in`, `osd_out`, `pg_total`, `usage_pct`, `time` |
| `ceph_check_v2` | `cluster_id`, `collector_node`, `code`, `severity`, `summary`, `time` |
| `ceph_mon_v2` | `cluster_id`, `collector_node`, `mon`, `rank`, `in_quorum`, `time` |
| `ceph_osd_v2` | `cluster_id`, `collector_node`, `host`, `osd_host`, `osd_host_name`, `osd`, `usage_pct`, `weight`, `state`, `up`, `commit_ms`, `apply_ms`, `time` |
| `ceph_pg_v2` | `cluster_id`, `collector_node`, `state`, `count`, `time` |
| `ceph_pool_v2` | `cluster_id`, `collector_node`, `host`, `pool`, `used_pct`, `used_bytes`, `raw_used_bytes`, `total_bytes`, `objects`, `quota_max_objects`, `quota_max_bytes`, `time` |
| `ceph_io_v2` | `cluster_id`, `collector_node`, `host`, `pool`, `read_bps`, `write_bps`, `ops`, `time` |
| `ceph_net_v2` | `cluster_id`, `collector_node`, `host`, `scope`, `network`, `time` |
| `ceph_ver_v2` | `cluster_id`, `collector_node`, `host`, `component`, `version`, `time` |
| `ceph_fs_v2` | `cluster_id`, `collector_node`, `host`, `fs`, `mds_count`, `status`, `time` |
| `ceph_rgw_v2` | `cluster_id`, `collector_node`, `host`, `present`, `endpoint`, `health`, `status`, `time` |

Notes de schéma :

- le collecteur courant émet aussi `osd_unknown` dans `ceph_health_v2`, mais le serveur ne le sélectionne pas ;
- le collecteur courant émet RGW `health="unknown"` et `status="unknown"`, sans endpoint RGW ; la détection ne doit jamais devenir un faux `HEALTH_OK` ;
- le filtre de nœuds v2 utilise **`collector_node`**, jamais l’ancien tag `node` ;
- le tag Telegraf `host` n’est pas l’hôte OSD ; le champ stable est `osd_host_name`, avec `osd_host` en repli legacy.

### Mapping et erreurs

- Les lignes scopées `endpoint_id=<endpoint>` et non scopées sont distinguées.
- Le mapping global est accepté seulement si les nœuds de l’endpoint sont non vides et absents des autres endpoints avec topologie connue ; une topologie vide chez un autre endpoint rend le mapping global ambigu.
- Sinon, `canUseUnscopedCephRow` doit prouver que le `collector_node` appartient à l’endpoint demandé et à aucun autre endpoint avec topologie connue et non vide.
- Les lignes rejetées sont ignorées avec une erreur ; les sections concernées sont marquées incomplètes. Une ligne non scopée pouvant appartenir à un FSID absent force une projection ambiguë plutôt qu’un OK mono-cluster.
- Une table v2 absente est une absence confirmée. Une erreur de requête/shard est conservée dans `errors`/sections incomplètes et ne doit pas déclencher un repli legacy silencieux.
- `incompleteByCluster` et `errorsByCluster` sont des **métadonnées internes de `data.ts`**, pas des champs de réponse API. La réponse expose `errors` et `incompleteSections` au niveau top-level et par cluster.

## 4. `GET /api/ceph-history/v2`

### Paramètres et bins

- `days` : nombre arrondi, borné à **1…30**, défaut **7** si absent/non numérique. Comme `Number('') === 0`, une chaîne vide est bornée à 1.
- `cluster` : FSID optionnel, trimé ; vide = tous les clusters. Le paramètre s’appelle `cluster`, pas `cluster_id` ou `fsid`.
- `binMs` : **1 h** pour `days <= 1`, **3 h** pour `days <= 7`, **1 j** sinon.
- Les requêtes groupent par `date_bin`, `cluster_id`, `collector_node` et, pour les pools, `pool` ; les shards sont fusionnés avec AVG/COUNT pondérés, jamais avec un AVG global inter-FSID.
- Les tables Ceph v2 ne sont pas consolidées par le consolidateur actuel : l’historique Ceph lit la base `raw` uniquement.

### Réponse

```text
{
  days, binMs, generatedAt,
  health: [{ t, usagePct, osdTotal, pgTotal }],
  pools: [{ pool, points: [{ t, usedPct }] }],
  clusterId, clusters: [{
    days, binMs, generatedAt, clusterId, errors,
    health: [...], pools: [...]
  }],
  ambiguous, errors
}
```

- `t` est en secondes Unix ; `generatedAt` en millisecondes.
- `ambiguous=true` si plusieurs clusters sont présents.
- `clusterId` et les `health`/`pools` top-level ne sont renseignés que si un seul cluster est sélectionné ; sinon ils sont vides/nuls.
- Une agrégation incomplète ou un COUNT nul/invalide sur une ligne v2 annotée produit `null` pour la métrique concernée, pas une moyenne partielle.
- Les lignes d’autres endpoints sont ignorées et comptées dans `errors`.
- Un `cluster` demandé est toujours représenté dans `clusters[]`, même sans lignes.

## 5. Routes legacy — rollback

### `GET /api/ceph`

- Cache 1 min/endpoint.
- Filtre legacy sur le tag `node` avec les nœuds de `ep.sites[].nodes`.
- Les sections sont lues avec dégradation douce ; les flags peuvent être lus séparément si la colonne est absente.
- Un mapping global absent/ambigu refuse la lecture legacy et marque les sections incomplètes. En cas d’échec global de la route, elle peut répondre `source: 'empty'`.
- Les erreurs de schéma de tables comme `ceph_net`/`ceph_rgw` doivent être lues dans le payload/logs, pas transformées en OK.

### `GET /api/ceph-history`

- `days` borné à 1…30, défaut 7 ; bins identiques au v2.
- Lit `ceph_health` et `ceph_pool`, filtre `node IN (...)`.
- **Mapping unique et non vide obligatoire** : si `nodes=[]` ou mapping partagé/ambigu, la route répond une structure vide et logge le refus. Ce n’est pas une autorisation de lire tous les nœuds.
- L’historique legacy utilise des AVG simples et ne fournit pas l’isolation FSID du v2 ; une erreur de shard peut être ignorée si un autre shard réussit.

Les tables legacy restent aussi utilisables par le **repli explicite** du v2/poller dans les cas prévus par `fetchCephData` ; elles ne sont donc pas réservées matériellement aux seules routes legacy. Ne jamais faire une lecture non scopée de leur tag `node`.

## 6. Storage inventory et historique RBD

### `GET /api/storage-inventory`

Réponse :

```text
{
  endpoints: [{
    endpointId,
    storages: [{ storage, type, used, total, ... }],
    vms: [...]
  }]
}
```

- Parcourt tous les endpoints configurés, avec cache 5 min/endpoint.
- En cas d’échec, utilise le cache s’il existe, sinon omet l’endpoint et logge l’erreur.
- L’enrichissement RBD appelle `enrichRbdStorageWithCeph` avec l’endpoint et ses nœuds. Il ne faut pas attribuer un pool d’un autre FSID à un datastore homonyme.
- L’enrichissement exige notamment `mode='v2'`, `ambiguous=false`, un seul cluster non stale, une section pools complète, un pool unique et des octets cohérents. Si PVE connaît déjà `used` ou `total`, Ceph ne remplace pas cette capacité partielle/complète.
- `rawUsedBytes` n’est pas indispensable à l’enrichissement `used`/`total`, mais il est propagé séparément lorsqu’il est présent.

### `GET /api/storage-datastore-history`

- `range=month` → fenêtre 31 j ; toute autre valeur → `year`, fenêtre 365 j.
- Lit `datastore_metrics` dans `raw` et `agg`, déduplique par `cluster@storage@time` ; le point raw prime sur le consolidé.
- **Attention aux identités** : `datastore_metrics.cluster` est l’**endpoint Prox4u**, pas le FSID Ceph. Le filtre SQL utilise `clusterFilter(ctx, ep.id)` et le code revérifie `cluster === ep.id`.
- Si le type de stockage est illisible, le comportement est fail-closed : toutes les lignes sont exclues.
- Pour un datastore RBD, un point sans `raw_used_bytes` est exclu et ajouté à `legacyRawIgnoredCount`. Si des points ont été ignorés, la réponse Influx est conservée au lieu d’un repli RRD.
- Les buckets sans la colonne `raw_used_bytes` sont gérés par une seconde requête sans ce champ ; les points RBD correspondants sont exclus par le garde-fou.
- **Compatibilité des buckets consolidés** : `influx-consolidator.ts` propage désormais `raw_used_bytes` dans les nouveaux buckets lorsqu’il est présent, avec repli de schéma pour les tables raw anciennes. Les buckets consolidés antérieurs sans ce champ restent exclus par le garde-fou ; ne pas les masquer par une série RRD.
- Le repli RRD général est conditionnel (moins de 7 jours distincts ou InfluxDB indisponible). Il ne doit jamais combler les points RBD exclus par le garde-fou ; si des points RBD ont été ignorés, la réponse Influx est conservée.

Champs de chaque datastore :

```text
{
  storage,
  totalBytes,
  points: [{ time, used, total }],
  forecast,
  legacyRawIgnoredCount?
}
```

`forecast` est le forecast générique Storage (`insufficientData`, `reliable`, `slopePerDay`, `daysTo80/90`, `projection`, etc.). Il n’existe pas d’API de projection dédiée aux pools Ceph.

## 7. Exemples curl sans secret

```bash
COOKIE_JAR=/tmp/opencode/ceph-lab.cookies

curl -sk -b "$COOKIE_JAR" \
  'https://localhost:8080/api/ceph/v2?endpoint=clusterproxmox'

curl -sk -b "$COOKIE_JAR" \
  'https://localhost:8080/api/ceph-history/v2?endpoint=clusterproxmox&days=1'

# Scoping explicite à un FSID connu du labo :
curl -sk -b "$COOKIE_JAR" \
  'https://localhost:8080/api/ceph-history/v2?endpoint=clusterproxmox&days=7&cluster=<FSID>'

curl -sk -b "$COOKIE_JAR" \
  'https://localhost:8080/api/storage-inventory'

curl -sk -b "$COOKIE_JAR" \
  'https://localhost:8080/api/storage-datastore-history?endpoint=clusterproxmox&range=month'

# Rollback legacy, à valider séparément :
curl -sk -b "$COOKIE_JAR" \
  'https://localhost:8080/api/ceph?endpoint=clusterproxmox'
curl -sk -b "$COOKIE_JAR" \
  'https://localhost:8080/api/ceph-history?endpoint=clusterproxmox&days=1'
```

## 8. Codes et signaux à reconnaître

| Signal | Interprétation correcte |
|---|---|
| 401 | Session absente/invalide ; se reconnecter avec un compte de test |
| 404 `unknown endpoint` | Endpoint Ceph inexistant ou mal orthographié |
| 200 + `source: empty` / `mode: empty` | Aucune donnée exploitable ; ne pas afficher OK |
| 200 + `ambiguous: true` | Plusieurs FSID ou projection non unique ; sélectionner explicitement |
| 200 + `stale: true` | Dernier succès trop ancien ; ne pas traiter comme frais |
| 200 + `errors` / `incompleteSections` | Lecture partielle ; les valeurs concernées peuvent être `null` |
| 200 + réponse vide Storage history | Endpoint inconnu ou aucune donnée ; vérifier le paramètre et les logs |
| `No field named raw_used_bytes` | Schéma ancien ou consolidateur sans ce champ ; requête Storage tolérante, points RBD exclus, pas de suppression |
| `No field named node` legacy | Rollback legacy incomplet pour la table concernée ; ne pas deviner la valeur |

Pour les détails de vérification, voir [`verification.md`](verification.md). Pour la reprise rapide, voir [`reprise.md`](reprise.md).
