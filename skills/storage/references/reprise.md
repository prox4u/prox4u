# Reprise rapide — Storage

Objectif : retrouver l’état du module Storage et des changements RBD/multi-clusters sans redécouvrir le code.

## 1. État du dépôt

```bash
cd /home/opencode/projet/prox4u
git status --short
git log -5 --oneline --decorate
```

Le changement Storage/RBD de référence est **`6c2bd95`** (01/01/2027). Le commit **`873f94c`** (31/12/2026) ajoute la pénalité Ceph du Health Score, la tuile OSD locaux et le check d’audit ; voir `skills/ceph/` pour ces sujets.

Le working tree peut contenir des modifications non commitées du skill Ceph et des notices Storage : les préserver avant toute nouvelle édition.

## 2. Contrôles automatiques

```bash
cd /home/opencode/projet/prox4u
pnpm --filter @prox4u/web exec vitest run src/plugins/storage/lib/deep-link.test.ts
pnpm --filter @prox4u/shared exec vitest run src/storage-inventory.test.ts src/storage-volumes.test.ts src/overcommit.test.ts
pnpm --filter @prox4u/server exec vitest run src/modules/supervision/routes.test.ts src/modules/ceph/data.test.ts
pnpm test
pnpm typecheck
pnpm build
git diff --check
```

Si seuls des fichiers Markdown ont changé, ces tests ne remplacent pas la validation API/UI du labo.

## 3. API labo

Utiliser une session de test existante, sans afficher de secret :

```bash
COOKIE_JAR=/tmp/opencode/storage-lab.cookies

curl -sk -b "$COOKIE_JAR" \
  'https://localhost:8080/api/health'

curl -sk -b "$COOKIE_JAR" \
  'https://localhost:8080/api/storage-inventory'

curl -sk -b "$COOKIE_JAR" \
  'https://localhost:8080/api/storage-datastore-history?endpoint=clusterproxmox&range=month'

curl -sk -b "$COOKIE_JAR" \
  'https://localhost:8080/api/ceph/v2?endpoint=clusterproxmox'
```

Contrôler :

- les endpoints et datastores homonymes sont isolés ;
- `datastore_metrics.cluster` correspond à l’endpoint Prox4u, pas au FSID Ceph ;
- les capacités RBD sont cohérentes avec `pvesm status` et `ceph df detail` en lecture seule ;
- `legacyRawIgnoredCount` est présent quand des points RBD sont exclus ;
- un historique court peut rester `forecast.insufficientData=true` ;
- les erreurs `No field named raw_used_bytes` sont tolérées sans suppression ni série RRD de remplacement.

## 4. UI labo

```text
/storage?view=all
/storage?view=clusterproxmox&sel=clusterproxmox%2Flab-rbd
/storage?view=clusterproxmox&range=month
```

Vérifier :

- le deep-link déplie et surligne la bonne ligne ;
- changer de vue efface `sel` et `type` ;
- `range=month` et `range=year` sont respectés ;
- Occupation, Capacity planning et VMs hébergées utilisent le bon datastore ;
- l’avertissement des points RBD legacy est visible ;
- aucune erreur console.

## 5. Logs et chaîne de données

```bash
journalctl -u prox4u.service -n 100 --no-pager
```

Rechercher :

- `storage-datastore-history` et les erreurs de type de stockage ;
- `No field named raw_used_bytes` ;
- les erreurs de mapping endpoint/collecteur Ceph ;
- les exclusions RBD et leur compteur.

Rappel important : les buckets consolidés antérieurs au correctif sans `raw_used_bytes` sont exclus par le garde-fou ; les nouveaux buckets propagent le champ lorsqu’il est présent. Ne pas remplacer les points exclus par une série RRD.

## 6. Points encore ouverts

- Les buckets consolidés antérieurs au correctif sans `raw_used_bytes` restent exclus ; la propagation dans les nouveaux buckets est couverte par les tests.
- Les tests directs de supervision pour l’exclusion RBD/`legacyRawIgnoredCount` sont insuffisants.
- Les datastores homonymes multi-endpoints doivent être revérifiés après toute modification des deep-links.
- Les routes legacy Ceph et Hypervision v5 restent des chemins de rollback, avec leurs limites connues.
- Production : aucune validation ou déploiement dans ce runbook.

## 7. Avant livraison

1. relire les liens Markdown du skill et de ses références ;
2. scanner les fichiers ajoutés pour détecter les secrets ;
3. exécuter `git diff --check` ;
4. lancer les tests ciblés puis les tests/typecheck/build si du code a changé ;
5. valider API + Proxmox + UI en labo ;
6. demander une autorisation explicite avant commit et push.
