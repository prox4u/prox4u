---
name: ceph
description: Base de connaissance Ceph de Prox4u — collecte Telegraf multi-clusters/multi-nœuds, identité FSID, API Ceph v2 et legacy, capacité RBD, graphiques Hypervision/Storage, alarmes Centreon, déploiement labo et reprise. Use when working on Ceph collection, /api/ceph/v2, /api/ceph-history/v2, RBD storage capacity/history, Ceph widgets in Hypervision, or Ceph verification; all skill content lives under skills/ceph/.
---

# Ceph — collecte, API, graphiques et reprise

> 📖 **Notices utilisateur existantes** : `/docs/storage` et `/docs/hypervision`.
> Ces notices décrivent l’usage applicatif ; ce skill décrit la collecte, les contrats de données et la vérification. Il n’existe pas de plugin web `ceph` autonome ni de notice `/docs/ceph` enregistrée.

Ce skill est la **source de vérité pour reprendre le module Ceph sans redécouvrir le code**. Les références détaillées sont dans `references/` :

- [`references/api.md`](references/api.md) — routes, paramètres, sources et comportements ;
- [`references/deploiement.md`](references/deploiement.md) — runbook labo et rollback ;
- [`references/graphiques.md`](references/graphiques.md) — catalogue réel des widgets ;
- [`references/verification.md`](references/verification.md) — contrôles API/Proxmox/UI ;
- [`references/reprise.md`](references/reprise.md) — checklist de reprise rapide.

## 1. Règles non négociables

| Règle | Application obligatoire |
|---|---|
| **Isolation** | Ne jamais mélanger deux FSID Ceph, deux endpoints ou deux collecteurs dans une série, un compteur ou un OK. |
| **Inconnu** | Une donnée absente, ambiguë, incohérente ou obsolète devient `unknown`/`null`, jamais zéro ou `HEALTH_OK` inventé. |
| **Lecture seule Ceph** | Aucune commande d’administration Ceph (`ceph osd ...` de modification, `ceph pool ...`, etc.). Seules les commandes de lecture du collecteur sont autorisées. |
| **InfluxDB** | Aucun `DROP`/`DELETE` de table, de mesure ou de points pour corriger un historique. Corriger la lecture ou utiliser une nouvelle mesure v2. |
| **Rollback** | Conserver `/api/ceph`, `/api/ceph-history`, Hypervision v5 et les anciennes mesures. Ne pas les supprimer lors d’une évolution v2. |
| **Environnements** | Production exclue ; travail local/labo uniquement, sauf autorisation explicite distincte. SSH uniquement sur `root@192.168.1.201` ; `.202` et `proxmox` se traitent manuellement. |
| **Secrets** | Aucun token, mot de passe ou clé dans ce skill, les notices, les exemples, les logs commités ou Git. Les variables restent dans `.env`/le secret manager. |
| **Validation** | Avant tout push : tests, typecheck, build, puis validation API + Proxmox + UI en labo. Un build vert seul ne suffit pas. |

## 2. Identité et scoping des données

1. **FSID** : `cluster_id` est l’identifiant Ceph (FSID), pas le nom d’endpoint Prox4u.
2. **Collecteur** : `collector_node` identifie le nœud qui a produit la mesure.
3. **Endpoint** : `endpoint_id` est optionnel. En PROD, ne pas le rendre obligatoire ; le mapping serveur utilise la topologie endpoint/nœuds et `sites.json` en repli.
4. **Mapping** : une correspondance endpoint ↔ collecteur doit être prouvée. Le repli ligne par ligne n’est accepté que si le collecteur est unique. Collecteur absent, partagé ou topologie vide/ambiguë → rejet ou `unknown`.
5. **Nouvelles mesures** : `ceph_*_v2`. Les tables legacy `ceph_*` sont conservées pour les routes legacy et le repli explicite prévu par le v2/poller ; ne jamais faire de lecture non scopée de leur tag `node`.
6. **Fraîcheur** : une ligne ancienne ne doit pas ressusciter un état courant. Les sections incomplètes restent explicitement incomplètes.
7. **Collecteur** : ne jamais utiliser le tag Telegraf `host` comme hôte OSD ; utiliser le champ stable `osd_host_name`, avec l’ancien tag `osd_host` uniquement pour le rollback.

Voir les contrats exacts dans [`references/api.md`](references/api.md).

## 3. Sémantique RBD — ne pas confondre les capacités

- La capacité **logique** RBD utilise `used_bytes = stored`. `total_bytes` reprend le total Ceph existant ; seulement s’il est absent, le collecteur calcule `stored + max(0, max_avail)`.
- `bytes_used` avec réplication reste séparé comme `raw_used_bytes` pour la traçabilité brute.
- L’enrichissement d’un datastore RBD ne vient que d’un `ceph_pool_v2` scopé, avec **un seul FSID non ambigu**, un pool frais et des octets cohérents.
- `raw_used_bytes` est propagé du collecteur → API v2 → enrichissement → poller **lorsque l’enrichissement RBD est accepté**.
- Les buckets consolidés antérieurs au correctif peuvent ne pas avoir `raw_used_bytes` : ils restent exclus de l’historique logique. Les nouveaux buckets propagent le champ lorsqu’il est présent ; la lecture tolère son absence et ne comble jamais ces points avec une série RRD.
- Les anciens points RBD sans base logique sont exclus de l’historique logique et signalés dans l’UI. Ne jamais les remplacer par une série RRD synthétique.
- Deep-links Storage normalisés : `/storage?view=<endpoint>&sel=<endpoint>/<datastore>`.

## 4. Graphiques et alarmes

Le catalogue réel, avec page, composant, source, métriques, scoping et test de non-régression, est dans [`references/graphiques.md`](references/graphiques.md).

**Hypervision v6 est canonique** ; v5 et `/wall` restent des chemins de rollback. Ne pas modifier une ancienne version en place pour ajouter une fonctionnalité v6. Les graphiques Ceph ne doivent jamais fabriquer une projection, un débit ou un filesystem lorsque les données sont insuffisantes.

## 5. Déploiement et validation

Le runbook est dans [`references/deploiement.md`](references/deploiement.md). Ordre de reprise :

1. sauvegarder les configurations avant modification ;
2. faire le dry-run du script Telegraf ;
3. déployer sur un pilote autorisé, puis vérifier Telegraf, le self-test Ceph et l’écriture InfluxDB ;
4. valider l’API v2 et l’API legacy séparément ;
5. valider Storage, les deep-links et les graphiques dans l’UI ;
6. seulement ensuite, envisager un canari avec autorisation explicite.

## 6. Points ouverts au moment de la création (2027-01-01)

Ces points sont des **états constatés**, pas des fonctionnalités à inventer :

- `proxmox` reste en `HEALTH_WARN / TOO_FEW_OSDS` avec 0 OSD/0 PG : revue Ceph nécessaire, pas de faux OK.
- Le rollback legacy est incomplet : `/api/ceph` signale `ceph_net`/`ceph_rgw` sans la colonne obligatoire `node`.
- La VM 2101 a un agent QEMU inactif (`/agent/status` 501, `/agent/get-fsinfo` 500) : filesystem invité `unknown`.
- L’historique RBD logique peut rester `insufficientData=true` tant que l’historique suffisant ne s’est pas accumulé ; les anciennes mesures brutes sont conservées mais exclues du calcul logique.
- Les buckets consolidés antérieurs au correctif sans `raw_used_bytes` restent exclus par le garde-fou ; les nouveaux buckets propagent le champ lorsqu’il est présent. Aucun backfill destructif n’est nécessaire.
- Aucun déploiement production n’a été validé.

Détail et procédures dans [`references/verification.md`](references/verification.md) et [`references/reprise.md`](references/reprise.md).

## 7. Fichiers de code à consulter avant toute modification

| Périmètre | Fichier de référence |
|---|---|
| Collecteur Telegraf et calcul RBD | `deploiement/60-telegraf-nodes.sh` |
| Mapping, normalisation v2, enrichissement RBD | `packages/server/src/modules/ceph/data.ts` |
| API Ceph v2 et historique | `packages/server/src/modules/ceph/routes.ts` |
| Inventaire/historique Storage et filtre cluster | `packages/server/src/modules/supervision/routes.ts` |
| Écriture `datastore_metrics` et `raw_used_bytes` | `packages/server/src/core/poller.ts` |
| Types partagés Ceph | `packages/shared/src/ceph.ts` |
| Types/contrôles historique Storage | `packages/shared/src/storage-inventory.ts` |
| UI Storage, deep-links et avertissement legacy | `packages/web/src/plugins/storage/components/storage-inventory.tsx` |
| Helper de deep-link | `packages/web/src/plugins/storage/lib/deep-link.ts` |
| Catalogue des notices Documentation | `packages/web/src/plugins/docs/pages/docs.tsx` |

## 8. Livraison

Avant un commit ou un push, vérifier les liens Markdown, l’absence de secrets, `git diff --check`, les tests, le typecheck et le build. Ne pas committer/pusher automatiquement : demander une autorisation explicite pour le commit et chaque remote.
