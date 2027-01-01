# Catalogue des graphiques et surfaces Ceph

Catalogue construit à partir du code, pas d’une liste théorique. **Hypervision v6 + API v2 est canonique** ; Hypervision v5 et les routes `ceph_*` sont conservés pour rollback. Il n’existe pas de plugin/page Ceph autonome ni de notice `/docs/ceph` enregistrée.

## 1. Plan de données commun

- Collecteur Telegraf : CLI `ceph` en lecture seule sur un nœud mon, environ **60 s** par FSID, délai d’exécution Telegraf **300 s**, cap Python **240 s**.
- Tags v2 : `cluster_id` = FSID Ceph, `collector_node`, `endpoint_id` optionnel, `k` = identifiant stable de série (SHA-256). Les dimensions métier (`pool`, `osd`, `mon`, `state`, `component`) sont des **champs**, pas de nouveaux tags.
- `osd_host_name` est un champ stable ; `osd_host` reste un repli legacy. Le tag Telegraf `host` ne doit jamais servir d’hôte OSD.
- Lecture courante v2 : fenêtre **1 h**, fraîcheur `stale` après **15 min**. Legacy courant : **10 min**.
- Historique : seulement `ceph_health[_v2].usage_pct/osd_total/pg_total` et `ceph_pool[_v2].used_pct`. Bins 1 h / 3 h / 1 j. Les tables Ceph v2 ne sont pas consolidées ; les routes lisent `raw`.
- `datastore_metrics` utilise `cluster` = **endpoint Prox4u**, `storage` = datastore, et les champs `used_bytes`, `total_bytes`, `raw_used_bytes` optionnel. Ce n’est pas une table Ceph par FSID.

## 2. Widgets Hypervision dédiés

| Widget / page | Composant et source | Métriques affichées | Scoping | Absence / ambiguïté / stale | Deep-link et tests |
|---|---|---|---|---|---|
| **`ceph`** — `/e/:endpointId` (v6) | `hypervision_v6/components/ceph-panel.tsx` → `GET /api/ceph/v2?endpoint=...`, interrogation toutes les 60 s | HEALTH, usage/flags/checks, moniteurs/quorum, OSD, PG, versions, pools/quotas, I/O échantillonné, réseaux, CephFS/RGW | Nœuds endpoint → `collector_node`, puis groupe par FSID ; sélecteur FSID local si plusieurs/ambigus | Erreurs et bandeau stale ; `—`/unknown au lieu de zéro ; OK bloqué si compteurs/checks incomplets ou collecteur stale | Route endpoint seulement ; pas de paramètre FSID dans l’URL. Tests : `shared/ceph.test.ts`, server `data.test.ts`/`routes.test.ts` |
| **`ceph-node`** — `/e/:endpointId/n/:nodeId` (v6) | même `CephPanelBody` avec `node={nodeId}`, même API v2 | OSD locaux + HEALTH et compteurs cluster en contexte | Filtre exact des OSD par `osd_host_name`/ancien `osd_host` ; cluster HEALTH reste visible | Aucun hôte correspondant → `—`, pas d’OSD inventé ; `up=unknown` reste unknown | Pas de deep-link OSD/FSID. Même couverture de tests serveur/shared |
| **`ceph-capacity`** — `/e/:endpointId` (v6) | `ceph-history-chart.tsx` → `GET /api/ceph-history/v2?endpoint=...&days=1\|7\|30&cluster=<FSID>`, interrogation toutes les 5 min | Courbe usage cluster + courbes pointillées usage par pool ; KPI dernier usage et pool le plus plein | **Un FSID à la fois**, sélecteur FSID et plage locaux ; aucun AVG inter-FSID | Bins null = trous ; erreurs de shard/agrégation affichées ; pas de repli vers l’historique legacy | Pas de deep-link FSID/range. Tests routes v2 ; **pas de test composant dédié** |

**Attention au nom `ceph-capacity`** : ce widget est un **historique d’usage**, pas une projection « jours avant 90 % ». Il n’existe pas d’API de projection dédiée aux pools Ceph.

### Rollback v5

Les mêmes identifiants `ceph`, `ceph-node`, `ceph-capacity` existent dans `hypervision_v5`, mais avec :

- `/api/ceph` et `/api/ceph-history` au lieu des routes v2 ;
- pas de sélecteur multi-FSID dans le panneau ;
- clés de disposition `endpointViewV5`/`nodePageV5` ;
- comportements legacy moins stricts : usage manquant parfois traité comme zéro pour une couleur, `up` unknown parfois sain, moniteur `inQuorum=null` rouge, badges CephFS/RGW verts, seulement le premier état PG, erreurs/stale peu visibles ;
- historique v5 : pas de repli si seulement des pools sont présents (`hasData` exige l’usage cluster), erreurs seulement en console et anciennes données possibles.

v5 reste un chemin de rollback, pas la référence pour les nouvelles vérifications.

## 3. Storage / RBD / CephFS

| Surface | Composant et source | Comportement Ceph | Scoping / deep-link | Tests |
|---|---|---|---|---|
| **Inventaire `/storage`** | `storage/pages/storage.tsx` + `storage-inventory.tsx` → `GET /api/storage-inventory` (tous endpoints, cache 5 min) | Datastores `rbd` et `cephfs` ; enrichissement RBD seulement si PVE a **used et total tous deux absents**, `mode=v2`, un FSID non ambigu/frais, pools complets, un pool unique et octets valides. Une capacité connue par PVE n’est pas écrasée | Vue `view`, recherche `q`, type `type`, sélection `sel` ; deep-link `/storage?view=<endpoint>&sel=<endpoint>/<datastore>` | `shared/storage-inventory.test.ts`, server supervision et `web/storage/lib/deep-link.test.ts` |
| **`storage-occupancy`** — drill-down datastore | `storage-inventory.tsx` → `GET /api/storage-datastore-history?endpoint=<id>&range=year\|month` | Historique `datastore_metrics` raw + agg ; pour RBD, logique `used_bytes/total_bytes`, jamais `raw_used_bytes` pour le ratio | Filtre strict `cluster=<endpoint> + storage + time` ; raw prime sur agg à timestamp égal | Points RBD sans `raw_used_bytes` exclus et comptés `legacyRawIgnoredCount` ; avertissement UI, pas de série RRD de remplacement. Tests supervision limités sur ce garde-fou |
| **`storage-capacity`** — drill-down datastore | même API history + `buildDatastoreForecast` | Forecast générique Storage : pente, jours avant 80/90 %, projection, rétention ; **pas une projection Ceph-pool spéciale** | Datastore courant et endpoint | Historique logique court → `insufficientData=true` ou projection non fiable. Les anciens buckets consolidés sans `raw_used_bytes` sont exclus ; les nouveaux buckets le propagent lorsqu’il est présent |
| **`storage-vms`** — drill-down datastore | même inventaire + API history selon le widget | VMs hébergées, disques, nœud, état | Datastore/endpoint sélectionné | Générique, pas une métrique Ceph ; pagination 50 + « Afficher plus » |
| **Volumes physiques** | `storage-volumes.tsx` → snapshot WS `storageVolumes` | RBD classifié thin pour overcommit ; ce n’est pas une surveillance HEALTH Ceph | Vue Storage et volumes physiques | Tests `storage-volumes.test.ts` |

### Surfaces Hypervision génériques liées au stockage

Ces cartes ne sont **pas des métriques Ceph dédiées** :

- `storage` (`StorageCardBody`) : datastores RBD/CephFS depuis `snapshot.storages` WS ;
- `res-storage` : `/api/metrics`, agrégat `storage_metrics`, avec repli rootfs selon le contrat ;
- `kpi-storage` : KPI WS et sparkline ;
- `capacity` / `capacity-disk` : `/api/capacity`, stockage VM ;
- `overcommit` : allocation snapshot + `/api/overcommit-risk`, RBD thin inclus.

La carte `storage` peut mapper des used/total manquants à zéro dans le poller et afficher 0/0 ou 0 % ; l’inventaire Storage dédié conserve au contraire l’inconnu. Ne pas utiliser ces cartes génériques pour prouver la santé Ceph.

## 4. Alarmes Centreon NSCA Ceph

Routes : `/alarms`, `/alarms/new`, `/alarms/edit/:id`. Le moteur v2 s’exécute toutes les **15 s**, avec cache Ceph **60 s** et au plus une lecture par endpoint/tick. `/alarms` peut être filtré par `metric`, `kind=cluster`, `ep`, état ; les valeurs en direct arrivent via WS `alarms`, avec repli d’interrogation toutes les 30 s.

| Métrique | Valeur | Source | Scoping et comportement inconnu |
|---|---|---|---|
| `ceph_health` | `1` seulement si `HEALTH_OK` valide ; `0` pour WARN/ERR ; `null` si inconnu/invalide/incomplet | `ceph_health[_v2]` + `ceph_check[_v2]` | `target.kind=cluster` ; FSID vide permet le repli mono-cluster legacy, plusieurs FSID sans FSID → aucun échantillon |
| `ceph_osd_out` | `1` seulement si tous les OSD sont connus `in` et `up` ; `0` si un OSD out/down ; `null` si inconnu/incomplet | `ceph_osd[_v2]` | C’est une **valeur de statut**, pas un nombre d’OSD out |
| `ceph_pg_degraded` | `1` seulement si toutes les lignes PG sont connues `active+clean` avec compte positif ; `0` pour état mauvais reconnu ; `null` si inconnu/incomplet | `ceph_pg[_v2]` | C’est une **valeur de statut**, pas un compteur de PG dégradés |
| `ceph_pool_usage` | `% usedPct` du pool exact `target.pool` | `ceph_pool[_v2]` | `target.pool` obligatoire ; pool absent/conflit/incomplet → `null` |

- FSID et pool sont des champs texte dans le formulaire, pas des listes déroulantes ni des liens.
- Un FSID explicite sélectionne seulement ce cluster ; FSID inconnu, vide ou inexistant ne produit pas d’échantillon sain.
- Les vues `stale` ne produisent jamais une récupération saine. Avec la politique d’absence de données par défaut, un échantillon manquant devient `unknown` après **600 s** ; `noDataState=keep|crit` et `noDataSeconds=0` modifient ce comportement.
- Il n’y a pas d’alarme Centreon pour moniteurs, I/O échantillonné, réseaux, versions, CephFS/RGW, quotas ou différence brut/logique.
- Le détail propose `/api/alarms/rules/:id/history` et `/api/alarms/rules/:id/samples` (`SamplesChart`, 1 point/min, 500 points ≈ 8 h), mais le tableau/le détail n’affiche pas clairement FSID/pool et les cibles cluster ne sont pas des liens vers `/e/:endpointId`.
- Tests : `shared/centreon-nsca.test.ts`, server `centreonnsca/engine.test.ts` et `routes.test.ts`, web `nsca-api.test.ts`.

## 5. Health Score et audit dérivés de Ceph

| Surface | Source et calcul | Comportement |
|---|---|---|
| **Health Score** — jauge générique `health` sur endpoint/overview v5/v6 | Snapshot WS du poller ; tous les FSID de l’endpoint, pire statut (`ERR > WARN > OK > unknown`), OSD out connus additionnés | Défauts `health.json` : ERR −25, WARN −10, chaque OSD out −5. Pas de donnée fiable → pas de pénalité ; l’inconnu n’est pas un OK global |
| **Audit `storage.ceph_health`** — jauge endpoint `audit`, overview `audit-summary`, page `/audit` | Moteur shared `audit.ts` | ERR = constat critique, WARN = constat avertissement, OK/null/désactivé = pas de constat. Constat ciblé endpoint avec lien `/e/:endpointId` |

Limite connue : le lien overview `audit-summary` vers `/audit?ep=<endpoint>` le paramètre `ep` n’est pas pris en compte de façon fiable par la page `/audit`, dont le sélecteur endpoint est local. Ne pas présenter ce deep-link comme garanti.

## 6. PRA / what-if — surfaces génériques, pas alarmes Ceph

- PRA N-1 exclut le disque des calculs de bascule car le stockage Ceph/NFS partagé est supposé commun entre sites.
- What-if traite konservativement l’identité du stockage partagé inconnu.
- Ces panneaux ne doivent pas être utilisés comme preuve de santé ou de capacité Ceph.

## 7. Cas limites et fonctionnalités inexistantes

1. **FSID `unknown` n’a pas une garde uniforme** : la projection `/api/ceph/v2` le marque ambigu, les alarmes le rejettent, mais l’historique v2 peut retourner une série `unknown` avec `ambiguous=false`. Ne pas affirmer une protection universelle.
2. **Repli legacy route-spécifique** : `/api/ceph/v2` peut utiliser les données legacy courantes seulement si les lectures v2 aboutissent sans ligne ni erreur ; `/api/ceph-history/v2` ne retombe jamais sur l’historique legacy ; l’enrichissement RBD exige `mode=v2`.
3. **N’existent pas** : plugin/page Ceph autonome, `/docs/ceph`, widgets Ceph dédiés dans le plugin `hypervision` non versionné, courbes de débit/latence réseau Ceph, stats RGW user/bucket, historique dédié de l’I/O client, projection Ceph-pool, alarmes Centreon pour moniteurs/I/O/réseaux/versions/CephFS/RGW/quotas, deep-links FSID dans Hypervision ou liens cluster depuis les alarmes.
4. **Rollback Centreon legacy** : seule `centreon-nsca_v2` est enregistrée dans le plugin web ; ne pas documenter un rollback v1 fonctionnel.
5. **Consolidation RBD** : les buckets consolidés antérieurs au correctif sans `raw_used_bytes` restent exclus et peuvent laisser un historique logique insuffisant ; les nouveaux buckets propagent le champ lorsqu’il est présent.

## 8. Tests à rejouer et lacunes connues

| Fichier | Couverture |
|---|---|
| `packages/shared/src/ceph.test.ts` | Tons, seuils usage, parsing PG, charges utiles vides, projection v2, ambiguïté, compteurs OK invalides, stale |
| `packages/server/src/modules/ceph/data.test.ts` | FSID/collecteurs, déduplication, stale, hôtes unknown, tolérance schéma, mapping, repli legacy, shards partiels, enrichissement RBD |
| `packages/server/src/modules/ceph/routes.test.ts` | Bins/scoping legacy, isolation FSID v2, populations scoped/unscoped, AVG/COUNT pondérés, tables/colonnes absentes, COUNT nul, erreurs partielles |
| `packages/shared/src/centreon-nsca.test.ts` | Les quatre métriques, cibles, multi-FSID, stale/incomplet/unknown |
| `packages/server/src/modules/centreonnsca/engine.test.ts` | Alarme/récupération, seuil pool, pool inconnu, absence de données, FSID explicite, une lecture/endpoint |
| `packages/server/src/core/poller.test.ts` | `aggregateCephInfo` pire statut/stale/incomplet/OSD out |
| `packages/shared/src/health.test.ts` et `audit.test.ts` | Pénalités Ceph et constats WARN/ERR/OK/null |
| `packages/shared/src/storage-inventory.test.ts`, `storage-volumes.test.ts`, `overcommit.test.ts` | Inventaire RBD, forecast générique, thin/overcommit |
| `packages/web/src/plugins/storage/lib/deep-link.test.ts` | Encodage endpoint/datastore du deep-link |

Lacunes à couvrir avant de modifier le code :

- pas de tests composants `ceph-panel`/`ceph-history-chart` ;
- pas de test de rendu Ceph du `rule-form` ;
- pas de test direct supervision pour l’exclusion RBD/`legacyRawIgnoredCount` ;
- pas de test du cas FSID `unknown` dans l’historique v2 ;
- pas de test du deep-link `/audit?ep=` ;
- pas de test d’exécution du script de déploiement/self-test.

Pour la procédure de validation, voir [`verification.md`](verification.md). Pour les contrats exacts, voir [`api.md`](api.md).
