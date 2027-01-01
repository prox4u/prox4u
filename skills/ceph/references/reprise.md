# Reprise rapide — Ceph

Objectif : retrouver l’état du module en quelques minutes, sans redécouvrir le code et sans toucher à la production.

## 1. État du dépôt

```bash
cd /home/opencode/projet/prox4u
git status --short
git log -5 --oneline --decorate
```

- Un working tree propre est le point de départ attendu.
- Le dernier commit de référence du chantier Ceph/Storage validé est `6c2bd95` (01/01/2027), déjà présent sur `origin` et `github`.
- Ne pas repartir d’un `/tmp` ou d’un script copié sans vérifier sa version : le post-mortem Ceph a montré qu’un script obsolète peut faire croire à un déploiement réussi.

## 2. Contrôles automatiques

```bash
cd /home/opencode/projet/prox4u
pnpm test
pnpm typecheck
pnpm build
git diff --check
bash -n deploiement/60-telegraf-nodes.sh
```

Si seul ce skill ou ces notices ont changé, les tests applicatifs ne sont pas une preuve de validation API/UI : ils doivent être complétés par les contrôles du labo ci-dessous.

## 3. Serveur labo

```bash
systemctl show prox4u.service -p MainPID -p ActiveState -p SubState --no-pager
curl -sk --max-time 10 https://localhost:8080/api/health
journalctl -u prox4u.service -n 80 --no-pager
```

Attendus :

- service `active` / `running` ;
- `/api/health` avec `status: "ok"` et `mock: false` pour le labo réel ;
- aucune erreur de schéma InfluxDB ou de mapping endpoint/collecteur dans les logs.

Après un changement serveur/web, reconstruire les paquets puis recharger le service avec les permissions existantes. Ne pas utiliser `sudo` sans autorisation et ne jamais redémarrer un service de production dans ce runbook.

## 4. API labo — session existante uniquement

Utiliser une session de test déjà authentifiée. Ne pas coller de mot de passe ou de token dans ce fichier, dans le chat ou dans un log commité.

```bash
COOKIE_JAR=/tmp/opencode/ceph-lab.cookies

curl -sk -b "$COOKIE_JAR" \
  'https://localhost:8080/api/ceph/v2?endpoint=clusterproxmox'

curl -sk -b "$COOKIE_JAR" \
  'https://localhost:8080/api/ceph-history/v2?endpoint=clusterproxmox&days=1'

curl -sk -b "$COOKIE_JAR" \
  'https://localhost:8080/api/storage-inventory'

curl -sk -b "$COOKIE_JAR" \
  'https://localhost:8080/api/storage-datastore-history?endpoint=clusterproxmox&range=month'
```

Contrôler notamment :

- un FSID distinct par cluster Ceph, sans contamination entre `clusterproxmox` et `proxmox` ;
- les collecteurs attendus et leur fraîcheur ;
- `usedPct`, `usedBytes`, `rawUsedBytes` et `totalBytes` cohérents pour `lab-rbd` ;
- les points RBD legacy exclus et leur compteur `legacyRawIgnoredCount` signalé ;
- `forecast.insufficientData=true` tant que l’historique logique est court : ce n’est pas une erreur à corriger par une série artificielle.

Vérifier aussi les routes legacy séparément :

```bash
curl -sk -b "$COOKIE_JAR" \
  'https://localhost:8080/api/ceph?endpoint=clusterproxmox'
curl -sk -b "$COOKIE_JAR" \
  'https://localhost:8080/api/ceph-history?endpoint=clusterproxmox&days=1'
```

Une erreur explicite de schéma legacy (`node` absent pour `ceph_net`/`ceph_rgw`) doit être documentée, pas masquée par une valeur devinée.

## 5. UI labo

Ouvrir en navigation privée ou avec une session de test :

```text
/storage?view=all
/storage?view=clusterproxmox&sel=clusterproxmox%2Flab-rbd
```

Vérifier :

- la vue agrégée et la vue endpoint ne mélangent pas les datastores homonymes ;
- le deep-link déplie bien `lab-rbd` ;
- Occupation et Capacity planning utilisent la capacité logique RBD ;
- l’avertissement des points RBD legacy est visible ;
- aucune erreur console.

Contrôler également les widgets Ceph de Hypervision v6 avec sélection explicite du FSID. Hypervision v5 et `/wall` restent des chemins de rollback, pas des sources de vérité pour la nouvelle implémentation.

## 6. Comparaison Proxmox / Ceph — lecture seule

Sur un nœud autorisé, en manuel si nécessaire :

```bash
pvesm status
ceph df detail
ceph status
```

Comparer les noms, capacités et états avec `/api/storage-inventory` et `/api/ceph/v2`. Ne pas exécuter de commande Ceph de modification et ne pas utiliser ces commandes pour « réparer » une donnée inconnue.

Pour l’agent QEMU, utiliser uniquement l’API PVE de lecture avec les identifiants existants. Si `/agent/status` répond 501 ou `/agent/get-fsinfo` répond 500 « QEMU guest agent is not running », le filesystem invité reste `unknown`.

## 7. Telegraf et InfluxDB

Sur `.201` uniquement via SSH autorisé ; sur `.202` et `proxmox`, procédure manuelle :

```bash
systemctl is-active telegraf
systemctl status telegraf --no-pager
grep -m1 'VERSION:' /usr/local/lib/prox4u-telegraf-ceph.sh
PROX4U_CEPH_NO_THROTTLE=1 timeout 300 bash /usr/local/lib/prox4u-telegraf-ceph.sh
journalctl -u telegraf -n 80 --no-pager
```

Le self-test Ceph intégré au script de déploiement doit être relu. Vérifier ensuite les tables `ceph_*_v2` et `datastore_metrics` dans InfluxDB avec une session/token existant, sans afficher la valeur du token. Les erreurs `No field named ...` doivent être traitées par une lecture tolérante au schéma ou par une nouvelle mesure, jamais par suppression de données.

## 8. Points encore ouverts au moment de la création

- `proxmox` : `HEALTH_WARN / TOO_FEW_OSDS`, 0 OSD/0 PG, section health incomplète.
- Legacy : `/api/ceph` signale `ceph_net`/`ceph_rgw` sans colonne obligatoire `node`.
- VM 2101 : agent QEMU inactif, filesystem invité inconnu.
- Historique RBD : forecast `insufficientData=true` tant que l’historique logique est court.
- Les buckets consolidés antérieurs au correctif sans `raw_used_bytes` restent exclus et comptés comme legacy ; les nouveaux buckets propagent le champ lorsqu’il est présent.
- Production : aucune validation/déploiement ; les pilotes et le rollback réel restent à valider séparément avec autorisation.

## 9. Avant livraison

1. relire les liens Markdown du skill ;
2. scanner les fichiers ajoutés pour détecter secrets/tokens ;
3. exécuter `git diff --check` ;
4. exécuter les tests/typecheck/build si du code a changé ;
5. valider API + Proxmox + UI en labo ;
6. demander une autorisation explicite avant commit et push.
