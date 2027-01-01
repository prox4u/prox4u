# Runbook déploiement Ceph — labo uniquement

Ce runbook décrit le collecteur Telegraf et le rechargement du serveur **labo**. Il ne constitue pas une procédure de production.

## 1. Périmètre et interdictions

- Production exclue sans autorisation explicite distincte.
- SSH autorisé seulement sur `root@192.168.1.201`.
- `.202` et `proxmox` : déploiement manuel depuis leur console, sans SSH supposé.
- Aucune commande Ceph d’administration/modification.
- Aucune suppression InfluxDB (`DROP`/`DELETE`) pour corriger un schéma ou un historique.
- Ne pas faire tourner InfluxDB Docker avec l’application en production ; le compose est du dev local.
- Ne pas afficher le token InfluxDB et ne pas en demander la rotation : le token DEV déclaré par l’utilisateur est réutilisé depuis l’environnement existant.

## 2. Fichiers et sauvegardes

Avant modification, sauvegarder avec un horodatage :

- `/etc/telegraf/telegraf.conf` ;
- `/usr/local/lib/prox4u-telegraf-ceph.sh` ;
- le script `deploiement/60-telegraf-nodes.sh` utilisé pour la copie ;
- les configurations serveur concernées si elles sont modifiées.

Exemples de sauvegardes locales, sans coller de secret :

```bash
cp -a /etc/telegraf/telegraf.conf "/etc/telegraf/telegraf.conf.pre-ceph.$(date +%Y%m%d%H%M%S)"
cp -a /usr/local/lib/prox4u-telegraf-ceph.sh "/usr/local/lib/prox4u-telegraf-ceph.sh.pre-ceph.$(date +%Y%m%d%H%M%S)"
```

Vérifier que les sauvegardes existent et sont lisibles avant de poursuivre.

## 3. Prérequis

- Repository à jour : `/home/opencode/projet/prox4u`.
- `bash -n deploiement/60-telegraf-nodes.sh` vert.
- Token InfluxDB déjà présent dans `TELEGRAF_INFLUX_TOKEN` sur le nœud, sans l’afficher.
- URL InfluxDB et paramètres existants à conserver.
- `PROX4U_ENDPOINT_ID` **optionnel** : le pilote peut le définir, mais la PROD ne doit pas en dépendre ; le serveur fait le mapping via topologie/`sites.json`.

## 4. Pilote `.201` — SSH autorisé

Sur la machine de travail, seulement si le contrôle d’accès est autorisé :

```bash
ssh root@192.168.1.201
```

Sur `.201`, copier la version vérifiée du script dans `/tmp`, puis, en root :

```bash
bash -n /tmp/60-telegraf-nodes.sh
bash /tmp/60-telegraf-nodes.sh --dry-run
```

Relire le dry-run avant exécution. **Le dry-run nécessite aussi le token et effectue la sonde `/health` InfluxDB**, mais il n’écrit pas la configuration et ne redémarre pas les services. Si le dry-run est correct :

```bash
# Ne pas afficher TELEGRAF_INFLUX_TOKEN.
# PROX4U_ENDPOINT_ID=clusterproxmox est facultatif pour ce pilote.
bash /tmp/60-telegraf-nodes.sh
```

Le script est idempotent et son self-test doit afficher la version installée et le nombre de lignes Ceph, ou une erreur explicite. Vérifier :

```bash
systemctl is-active telegraf
systemctl status telegraf --no-pager
grep -m1 'VERSION:' /usr/local/lib/prox4u-telegraf-ceph.sh
PROX4U_CEPH_NO_THROTTLE=1 timeout 300 bash /usr/local/lib/prox4u-telegraf-ceph.sh
journalctl -u telegraf -n 80 --no-pager
```

Si la configuration Telegraf a changé, recharger le service selon la procédure existante du nœud, puis refaire le self-test. Ne pas considérer un `rc=0` du deploy comme preuve que les mesures sont écrites : vérifier aussi InfluxDB.

## 5. `.202` et `proxmox` — manuel

Pour chaque nœud :

1. copier manuellement la même version vérifiée du script ;
2. faire `bash -n` et `--dry-run` ;
3. sauvegarder les fichiers avant exécution ;
4. exécuter le deploy en root depuis la console ;
5. contrôler Telegraf, le self-test Ceph et les mesures écrites.

`PROX4U_ENDPOINT_ID` reste facultatif. Les lignes sans cette variable doivent être mappées par le serveur si la topologie/`sites.json` prouve une correspondance unique.

## 6. Serveur VMIA / application labo

Après build des paquets modifiés, recharger le service avec les permissions disponibles :

```bash
sudo systemctl restart prox4u.service
systemctl show prox4u.service -p MainPID -p ActiveState -p SubState --no-pager
curl -sk --max-time 10 https://localhost:8080/api/health
```

Attendre au moins un tick et vérifier les logs :

```bash
journalctl -u prox4u.service -n 100 --no-pager
```

Rechercher notamment `No field named raw_used_bytes`, les erreurs de mapping et les erreurs de requête InfluxDB. Une absence de champ sur un bucket sans ce champ doit être tolérée par la route. **Le consolidateur propage désormais `raw_used_bytes` dans les nouveaux buckets lorsqu’il est présent** ; les buckets antérieurs sans ce champ restent exclus, pas remplacés par un repli RRD global.

## 7. Vérification des mesures

Dans InfluxDB, avec le token existant utilisé par la session de test, contrôler :

- `ceph_health_v2`, `ceph_osd_v2`, `ceph_pg_v2`, `ceph_pool_v2`, `ceph_mon_v2`, `ceph_net_v2`, `ceph_ver_v2` et les sections optionnelles présentes ;
- `cluster_id` = FSID et `collector_node` = collecteur ;
- deux FSID ne fusionnent pas leurs OSD/pools/moniteurs ;
- `ceph_pool_v2.lab-rbd` expose `used_bytes`, `raw_used_bytes`, `total_bytes` cohérents ;
- `datastore_metrics` reçoit `raw_used_bytes` uniquement pour les storages enrichis et lorsque la valeur est présente ; le consolidateur actuel ne le propage pas.

Ne pas coller la requête avec un token en clair dans un document. Privilégier les routes API authentifiées ou une session InfluxDB existante.

## 8. Validation API et UI

Voir [`verification.md`](verification.md) et [`reprise.md`](reprise.md). Minimum :

- `/api/health` ;
- `/api/ceph/v2?endpoint=clusterproxmox` ;
- `/api/ceph-history/v2?endpoint=clusterproxmox&days=1` ;
- `/api/storage-inventory` ;
- `/api/storage-datastore-history?endpoint=clusterproxmox&range=month` ;
- deep-link `/storage?view=clusterproxmox&sel=clusterproxmox%2Flab-rbd` ;
- vues Hypervision v6 avec FSID explicite ;
- routes legacy séparément, sans masquer leurs erreurs de schéma.

## 9. Rollback sans suppression

Le script de déploiement sauvegarde automatiquement `/etc/telegraf/telegraf.conf` en `/etc/telegraf/telegraf.conf.bak.<epoch-seconds>`. Si `telegraf --test` échoue rapidement, il restaure cette configuration avec `cp -a "$CONF_BAK" "$CONF"`, ne redémarre pas le service et quitte avec une erreur. Cette restauration automatique ne couvre **pas** `/usr/local/lib/prox4u-telegraf-ceph.sh` ni les autres scripts exec.

Pour un rollback complet, en manuel :

1. Identifier la version du script et des configurations sauvegardées.
2. Restaurer les fichiers depuis les sauvegardes, par exemple avec `cp -a <fichier.sauvegarde> <fichier.cible>` après avoir vérifié les chemins.
3. Réexécuter le dry-run puis le déploiement de la version de rollback si nécessaire.
4. Recharger Telegraf et vérifier le self-test avec `PROX4U_CEPH_NO_THROTTLE=1 timeout 300 bash /usr/local/lib/prox4u-telegraf-ceph.sh`.
5. Recharger l’application si son `dist` a changé.
6. Contrôler que `/api/ceph`, `/api/ceph-history`, Hypervision v5 (`?v=hypervision_v5`) et les anciennes mesures restent disponibles.

Il n’existe pas de séquence complète de rollback Ceph trackée : ne pas la présenter comme automatique. Ne jamais faire un `DROP TABLE`, `DELETE FROM` ou une purge pour « nettoyer » les mesures v2. Si un schéma change, utiliser une nouvelle mesure v2 et changer la lecture, en conservant les anciennes données.

## 10. Points de blocage connus

- `.201` a été validé en pilote labo ; `.202` et `proxmox` ont nécessité une intervention manuelle.
- `proxmox` reste en `HEALTH_WARN / TOO_FEW_OSDS` avec 0 OSD/0 PG : ne pas le présenter comme sain.
- Le rollback legacy n’est pas pleinement fonctionnel tant que `ceph_net`/`ceph_rgw` exigent une colonne `node` absente.
- La VM 2101 a un agent QEMU inactif : filesystem invité `unknown`.
- L’historique RBD logique peut rester `insufficientData=true` tant qu’il est court.
- Aucun canari/rollback en production n’a été validé.
