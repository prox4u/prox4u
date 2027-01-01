---
name: network_v2
description: Base de connaissance du plugin Network v2 de Prox4u — topologie réseau IPv4/IPv6, API additive /api/network-topology/v2, inventaire enrichi des IPs et rollback vers network v1. Use when working on packages/web/src/plugins/network_v2/, the network_v2 manifest, IPv6 CIDR helpers, or the network v2 server module.
---

# Network v2 — base de connaissance

> Notice utilisateur : la notice de la famille reste `/docs/network` (`packages/web/src/plugins/docs/content/network.md`).

## 1. Contrat du plugin

- `packages/web/src/plugins/network_v2/index.ts` : `id: 'network_v2'`, version `0.2.0`, route `/topology`, même famille et même flag que `network`.
- `packages/web/src/core/plugin/plugins.ts` enregistre `network` et `network_v2` côte à côte. La version `network_v2` est canonique ; `network` reste accessible via `?v=network` pour le rollback.
- Ne pas modifier `network` v1 pour ajouter une fonctionnalité v2.

## 2. API et collecte

- Route additive : `GET /api/network-topology/v2`, implémentée dans `packages/server/src/modules/network-v2/routes.ts` et enregistrée dans `packages/server/src/modules/index.ts`.
- La route legacy `GET /api/network-topology` reste sur `computeTopology()` legacy. Les correctifs transverses de supervision (`PveLimiter`, erreurs par endpoint) sont partagés, sans changer le contrat de la route legacy ; `computeTopologyV2()` applique aussi `configError` par VM et `errors[]` avec `cached`.
- `computeTopologyV2()` utilise `subnetOfV2()` pour canonicaliser les CIDR IPv4/IPv6, `buildTopologyV2()` pour créer un switch par sous-réseau d’un pont dual-stack, `matchAgentNetsByMac()` pour la jointure agent/config et `networkSwitchIdV2()` pour encoder les IDs IPv6 sans deux-points.
- Le parsing PVE lit `cidr`, `cidr6`, `address6` et `netmask6` ; les champs `subnets` optionnels sont additives et ignorés par v1.
- Le cache v2 est de 5 minutes par endpoint ; les erreurs sont retournées dans `errors[]` avec `cached`.

## 3. Fonctions pures additives

- `packages/shared/src/network-ip.ts` : `canonicalIp`, `subnetOfV2`, `ipInSubnetV2`, `isIgnoredGuestIpV2`, `networkSwitchIdV2`.
- `packages/shared/src/network-topology-v2.ts` : `buildTopologyV2`, inférence des switches par sous-réseau canonique, y compris dual-stack.
- `NodeNic`/`NodeBridge` portent aussi `ip6` en additif : le détail v2 affiche l’adresse hôte IPv6 et tous les sous-réseaux, sans modifier le détail legacy.
- `packages/shared/src/network-inventory-v2.ts` : `buildNetworkInventoryV2` et `buildNetworkInventoryAllV2` réutilisent le builder legacy puis ajoutent `NetworkVmRef.ips`, les sous-réseaux de tous les ponts/NICs et les interfaces avec IP connue mais sans VM (ex. `ens19` / `192.168.100.0/24`).
- Les clés React et de dépliage utilisent `networkRowKey` (`endpointId` + clé de segment) pour éviter qu’une ligne d’un endpoint déplie une ligne identique d’un autre endpoint.
- L’UI v2 reprend les correctifs v1 de robustesse : endpoint inconnu sans repli sur le premier endpoint, `net`/`filter` présents mais invalides = aucune correspondance, codec de filtre JSON compatible legacy, recherche par couples pont+VLAN exacts et bandeau `cachedStale`.
- `packages/web/src/plugins/network_v2/lib/topology-filter.ts` porte `computeVisibleVms` et `topologyFilterFromRows` ; un filtre vide actif retourne un ensemble vide, jamais toutes les VMs.
- Les fonctions legacy de `network.ts` et `network-inventory.ts` restent disponibles pour v1. `filterNetworkRows` accepte les `ips` optionnels ; les lignes v1 ne les peuplent pas.

## 4. Règles IPv6

- Canonicaliser les adresses et les réseaux avant de les utiliser comme clés de switch.
- Une famille différente ou un CIDR invalide donne `false`/`null`, jamais un faux positif.
- Exclure loopback et `fe80::/10` des IPs guest ; conserver les adresses ULA/globales.
- Afficher toutes les IPs connues dans l’inventaire v2 et les inclure dans la recherche.

## 5. Limites du MVP

- Le MVP lit un CIDR IPv4 et un CIDR IPv6 par entrée PVE ; il ne réinvente pas l’énumération de toutes les adresses multiples au-delà de `cidr`/`cidr6`.
- Pas d’historique/diff de topologie v2 : le panneau de diff legacy n’est pas utilisé par `network_v2`.
- What-if et les routes legacy restent sur le chemin v1 ; ne pas présenter leurs résultats comme une analyse IPv6 v2.

## 6. Validation

- Tests : `network-ip.test.ts`, `network-inventory-v2.test.ts`, `network-topology-v2.test.ts`, `modules/network-v2/routes.test.ts` et `network_v2/lib/topology-filter.test.ts`.
- Validation complète : typecheck, tests, build shared/server/web.
- Aucun secret, aucune commande destructive, aucune validation production sans autorisation.
