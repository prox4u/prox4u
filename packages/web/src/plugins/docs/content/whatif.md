# What-if / SPOF

Le **simulateur de panne** de Proxmox : choisissez un élément d'infrastructure (datastore, bridge réseau — le scénario PBS arrive en Phase 5), et Proxmox prédit **ce qui arrivera à chaque VM** — éteinte, dégradée, basculée, redémarrée ou inconnue — avec la **raison** et une **affirmation** typée qui dit jusqu'où va la prédiction. Le **classement SPOF** range ensuite les éléments par criticité pour savoir où investir en priorité (stockage partagé, HA, réplication).

- **Qui s'en sert** : l'admin infra qui prépare un plan de reprise, le DSI qui arbitre les investissements de résilience.
- **Ce que ça fait** : croise les règles HA PVE, les jobs de réplication, les mappings VM↔disques/↔réseau et la criticité configurable. **100 % lecture seule** — rien n'est écrit côté PVE (décision 2026-12-10). La panne de **nœud** n'est PAS simulée ici : elle est déjà couverte par le PRA N-1.

---

## Comment s'en servir

### 1. Simuler une panne

Ouvrez **What-if / SPOF** dans le menu. Sélectionnez l'endpoint (ou **« Tous les clusters »**), le **scénario** et l'**élément en panne** :

- **Panne datastore** : toutes les VM dont un disque repose sur le datastore ;
- **Panne réseau** : toutes les VM dont une carte est sur le bridge (tag VLAN optionnel pour cibler un segment) ; « autre connectivité » (W7) = carte dont le couple `(bridge, tag)` est **hors** du périmètre de la panne ;
- **Panne de nœud** (WIF-E1) : toutes les VMs du nœud en panne — outcome selon la protection (réplication fraîche → bascule ; HA + disques partagés → bascule ; HA + disques locaux seuls → down ; groupe HA restreint → down ; sans HA → down) ; un **bandeau verdict PRA** indique si les AUTRES nœuds peuvent absorber la demande (moteur D3, seuils `health.json` : absorbé / partiel / non / non applicable mono-nœud) ;
- **Panne réseau physique** (WIF-E3) : toutes les VMs dont la connectivité PHYSIQUE est touchée (switchs externes inférés, switchs internes Proxmox, bonds LACP, NICs) — résolution **partagée avec /topology** via `impactAnalysis` (même modèle TOP-A→L, même clé d'encodage de défaillance) : coupure totale → « coupée », perte partielle/redondance rompue → « dégradée ». Sélecteur groupé comme la topologie ; **liens croisés** : le sélecteur d'incident et le panneau SPOF de /topology ouvrent l'élément dans what-if (« Ouvrir dans what-if »), l'en-tête de simulation renvoie vers la topologie (`?incident=`) ;
- **Perte de protection (PBS)** (WIF-D) : simule la panne d'un **datastore PBS** → perte de protection par VM (RPO/RTO après panne — la VM continue de tourner, c'est sa capacité de reprise qui chute) : aucune autre source → **RPO ∞ + aucune reprise possible** ; réplication fraîche restante → RPO = âge de la réplication ; autre backup (plus vieux) restant → RPO dégradé. **Bandeau verdict** par datastore (VMs affectées, sans reprise possible, repli réplication, backup plus vieux, RPO max). Sélecteur groupé par serveur PBS. Données : PBS (cache 15 min) + backups PVE + réplications — **aucun appel neuf**. Le scénario legacy `pbs_failure` (PBS simulé comme datastore de disques → « aucun impact ») reste dormant côté API.

> Le scénario **PBS** a été **retiré de la page** (W2 — le moteur n'en pouvait pas tirer d'impact fiable) ; une **vraie panne PBS** (perte des sauvegardes, RPO, sync) est prévue en Phase 5. L'API conserve le scénario `pbs_failure`.

La table affiche par VM : l'**outcome** (badge colorisé), la **raison**, l'**affirmation** et le **facteur de criticité** (avec sa source). Elle est **triable** (VM, nœud, outcome, criticité — en-têtes accessibles au clavier), **filtrable** par outcome (chips avec compteurs) et **searchable** (nom, VMID, nœud, raison) ; le nom de la VM est un **lien** vers sa fiche détaillée. **Survolez la raison** : la chaîne « pourquoi ce résultat » affiche les règles du moteur dans l'ordre (disques sur l'élément → réplication → HA → nature du stockage). Un **admin** peut **éditer la criticité directement depuis la table** (clic sur le facteur — Entrée valide, Échap annule ; audit HMAC).

L'état de la vue (endpoint, scénario, élément, VLAN) vit dans **l'URL** (`?ep/scenario/element/vlan`) — une simulation partageable ou mise en favori. La date de **collecte** de la topologie est affichée sous le titre.

### 2. Lire le classement SPOF

Le bloc « Classement SPOF » simule **tous** les éléments candidates et les range par score décroissant (barres colorées). Un clic sur un élément le charge dans la simulation. Un score de 0 = « aucun impact prédit » (à garder en vue : c'est votre marge de sécurité).

Le classement est **filtrable par type** d'élément (datastores / bridges), **triable** (score, VMs affectées, nom), **restreint à la VLAN** saisie en scénario réseau, et limité aux **10 premiers** avec un bouton « Afficher les N suivants ». En vue **« Tous les clusters »**, le classement **fusionne tous les clusters** avec une colonne cluster — un clic ouvre le cluster concerné avec l'élément sélectionné (la simulation détaillée reste par cluster : un élément `storage:local` existe par nœud/cluster).

### 3. Comprendre les outcomes

Chaque outcome porte une **« gravité de l'impact »** (W1 — l'ancienne échelle était inversée : une VM *protégée* pesait plus lourd qu'une VM *dégradée*). La gravité est **réglable** (Administration → What-if / SPOF, `outcomeWeights`) :

| Outcome | Signification | Gravité (défaut) |
|---|---|---|
| 🔴 **Down** | la VM restera éteinte / coupée | 1,0 |
| ⚪ **Inconnu** | données insuffisantes pour trancher (config illisible — W6) — prudence | 0,8 |
| 🟠 **Dégradé** | la VM survit avec perte partielle (2ᵉ carte réseau) | 0,4 |
| 🟢 **Basculée** | la VM continue ailleurs (bascule HA ou réplication) — sans interruption | 0,05 |

Un datastore **100 % protégé** se classe donc **sous** un datastore sans protection (c'est le but de l'échelle). L'échelle réserve aussi un poids `restarted` (0,3) — non émis depuis W5 (une VM « relancée par HA mais sans ses disques » est désormais **Down**, raison `ha-no-storage`).

### 4. Comprendre les affirmations

Chaque prédiction est **étiquetée** — Proxmox ne survend jamais sa certitude :

- **Connue** : règle HA lue dans PVE (`/cluster/ha/resources`) — c'est un fait ;
- **Calculée** : déduite des mappings (disques sur le datastore, cartes réseau, job de réplication frais) ;
- **Hypothèse** : hypothèse déclarée (ex. « pas de règle HA ni réplication → la VM restera éteinte ») — à confirmer par l'admin.

### 5. Résilience RTO/RPO (par VM)

La section repliable **« Résilience RTO/RPO »** (en bas de page, masquée en vue tous-clusters) répond à une question distincte de la simulation de panne : **« si cette VM (ou ce site) tombe, combien de données pourrait-on perdre (RPO) et en combien de temps serait-elle revenue (RTO) ? »** — lecture seule, joints côté serveur (état de backup + HA + réplication + sites — aucun appel PVE neuf) :

- **bandeau par site** : VMs, RPO fini maximal, VMs **sans RPO finie** (ni backup ni réplication fraîche), VMs à risque (au moins un drapeau), comptages par catégorie RTO ;
- **table par VM triable** :
  - **RPO** (perte de données maximale, en heures) = âge de la protection la plus **fraîche** — réplication fraîche (dernier résultat `ok`) ou dernier backup ; aucune des deux → **∞ — jamais** ;
  - **RTO** = **catégorie** de mécanisme de reprise (pas de minutes inventées) : « Bascule (HA + réplication) » (bascule automatique), « Redémarrage (HA) », « Reprise manuelle (backup ou réplique) », « Inconnu (config illisible) » ;
  - **Protections manquantes** (drapeaux) : « Jamais backupé », « Sans HA », « Sans réplication », « Carte réseau unique » (uniquement si la config est lisible), « Backup > 48 h ».

Les templates sont exclus. Modèle pur shared testé (`resilience.ts`) ; route `GET /api/whatif/resilience?endpoint=` (caches : backup 15 min, collecte whatif 5 min).

### 6. Hypothèses (avant / après) — plan 61

La section repliable **« Hypothèses (avant / après) »** permet de simuler une **modification sans toucher PVE** (« + HA sur les VMs 101, 102 », « + réplication », « stockage partagé ») : le patch mute une **copie** de l'entrée du moteur et le pipeline est rejoué — une seule source de vérité. Les hypothèses sont **nommées et persistées** (`data/whatif-hypotheses.json`, partagées, suppression admin), exécutables sur l'élément/scénario courants avec le **gain** (deltas d'outcomes + score SPOF). Périmètre = ce que le modèle porte (HA ±, réplication, partages) — la **RAM n'est pas portée** par le modèle (hypothèse hors périmètre, documentée).

### 7. Évolution de résilience (90 j) — plan 61

La section **« Évolution de résilience (90 j) »** affiche la courbe quotidienne (score SPOF max, VMs affectées, VMs critiques exposées) — instantané écrit par un **worker serveur** (keep 90 j, `data/whatif-history/`) ; le passé n'est pas reconstruit. Quand une VM critique **apparaît exposée** vs la veille, un événement timeline **« Résilience »** (kind `whatif`) est journalisé.

### 8. Synthèse tous clusters — plan 61

En vue **« Tous les clusters »**, la section **« Synthèse — tous les clusters »** donne une ligne par endpoint : top SPOF (panne de nœud), VMs critiques exposées, **verdict PRA** (pire absorption), RTO/RPO max — clic ligne → drill-down du cluster.

### 9. Export des résultats — plan 61

Les boutons **CSV / XLS / PDF** (en-tête) exportent les outcomes **triés/filtrés affichés** avec en-tête d'audit (périmètre, scénario, élément, date des données) — preuve d'arbitrage.

---

## Le modèle (documenté)

**Éléments par nœud (W3)** : un stockage **non partagé** (ou `shared` inconnu) et un bridge sont des éléments **par nœud** (`storage:local-zfs@pve1`, `bridge:vmbr0@pve2`) — leur panne ne touche que les VMs **du nœud**. Un stockage **partagé** reste un élément unique, limité aux nœuds qui le portent.

**Résolution d'une panne datastore** (par VM affectée, ordre W5) :

1. **Config illisible** (mapping VM inconnu — W6) → **Inconnu** (prudence) ;
2. **Job de réplication frais** (dernier résultat ok) → **Basculée** (la copie cible est joignable) ;
3. sinon **pas de règle HA** (`disabled`/`ignored`) → **Down** (hypothèse) ;
4. sinon la panne vise le **stockage partagé lui-même** → **Down** (`ha-shared-down` : la HA ne compense pas — les disques sont indisponibles pour tous les nœuds) ;
5. sinon (élément **local au nœud**) groupe HA restreint au nœud en panne → **Down** (`ha-no-failover` : pas de bascule possible) ;
6. sinon (élément local) disques sur un **stockage partagé** → **Basculée** (`ha-shared-moved` : la HA relance la VM ailleurs, disques accessibles) ;
7. sinon (élément local) disques sur le **stockage local en panne** (sans réplication) → **Down** (`ha-no-storage` : la HA relance mais les disques sont perdus).

**Panne réseau** : VMs dont une carte est sur le bridge (du nœud de l'élément — W3) ; une **autre carte hors du périmètre** de la panne (W7) → **Dégradé** ; carte unique → **Down** (la VM tourne mais est injoignable). Config illisible → **Inconnu** (W6).

**Score SPOF** d'un élément = `Σ gravité(outcome) × criticité(VM)` (échelle W1 ci-dessus, réglable). Retenir : la HA protège d'une panne de **nœud**, pas d'une panne du **stockage partagé** lui-même.

**Criticité hybride** (priorité décroissante, W8.1) : surcharge admin par VM — clé `endpoint/vmid` (cluster précis) ou joker `*/vmid` (tous clusters ; l'ancien format `vmid` nu reste **accepté** et est migré à la prochaine écriture admin) > tag PVE avec **surcharge par cluster** (`clusterTagWeights`) puis poids globaux (`critical` ×3, `important` ×2 par défaut) > **poids par pool PVE** (`poolWeights`) > défaut ×1.

---

## Configuration (récap)

| Élément | Où | Défaut |
|---|---|---|
| Gravité par outcome (score SPOF, W1) | Administration → What-if / SPOF (`outcomeWeights`) | down 1,0 · unknown 0,8 · degraded 0,4 · restarted 0,3 · moved 0,05 |
| Poids par tag | Administration → What-if / SPOF | critical ×3, important ×2 |
| Poids par tag **par cluster** (W8.1) | `data/whatif-criticality.json` (`clusterTagWeights`) | aucune surcharge |
| Poids par **pool** PVE (W8.1) | Administration → What-if / SPOF (`poolWeights`) | aucun |
| Surcharges par VM | Administration (ou page v2 — clic sur le facteur), `data/whatif-criticality.json` | aucune |
| Cache topologie | serveur (constante) | 5 min — **« Rafraîchir » le force** (`?refresh=1`) |
| Seuils affichés | plus bas des règles d'alarme actives (CPU/RAM) | — |

---

## Limites connues

- **Panne de nœud** : simulée dans What-if (WIF-E1) avec verdict PRA par nœud ; le PRA N-1 par SITE (vue d'ensemble) reste la vue « bâtiment tombé » — les deux se complètent.
- **Capacité des nœuds cibles non vérifiée** : la simulation prédit l'intention (HA/réplication), pas si les nœuds survivants ont assez de CPU/RAM — croisez avec le PRA.
- **Réplication = fraîcheur binaire** (simulation) : seul le dernier résultat ok compte dans les prédictions de panne ; la section Résilience RTO/RPO, elle, exploite l'ÂGE de la dernière réplication réussie (fenêtre de perte réelle).
- **Bridges discovered via les VM** : un bridge sans aucune VM branchée n'apparaît pas au classement (sans impact = score 0 de toute façon).
- **Hypothèses déclarées** : « down sans HA » suppose qu'aucun mécanisme externe (script, sauvegarde restaurée à la main) n'interviendra pas.
- **PBS — jointure par vmid globale** : PBS ne remonte ni nœud ni cluster → une collision de vmid entre endpoints est possible (la config PBS est en pratique rattachée à un cluster — mono-cluster au labo).
- **PBS — dernière backup ailleurs** : si le dernier fichier PVE d'une VM est nettement plus récent (> 1 h) que l'âge sur le datastore en panne, la VM est exclue (la protection la plus fraîche reste ailleurs) ; les snapshots plus vieux du datastore en panne sont perdus mais le RPO ne change pas.
- **PBS — jobs natifs** : un backup PBS piloté par PBS (hors vzdump) est invisible des fichiers PVE → la VM est traitée « affectée » si le datastore en panne est la seule source visible.

---

## FAQ / dépannage

**Pourquoi une VM avec HA est-elle « Down » alors que la HA devrait la relancer ?**
Parce que ses disques reposent sur le **stockage local en panne** (sans réplication) : la règle HA relancera bien la VM sur un autre nœud, mais **ses disques sont perdus** (raison `ha-no-storage`) — l'outcome est donc **Down**. À l'inverse, si ses disques sont sur un **stockage partagé**, la HA la bascule ailleurs → **Basculée** (`ha-shared-moved`) ; et si la panne vise le **stockage partagé lui-même**, la HA ne compense pas → **Down** (`ha-shared-down`).

**Le classement ne bouge pas après un changement de criticité ?**
La criticité est relue à chaque requête ; la **topologie** est cachée 5 min côté serveur. « Rafraîchir » force une collecte fraîche (les deux) — le bouton recalcule simulation ET classement.

**La vue « Tous les clusters » ne montre pas la table des VMs ?**
La simulation détaillée est **par cluster** (un élément `storage:local` ou `bridge` existe par nœud/cluster — pas d'identifiant unique inter-clusters). La vue tous-clusters fusionne le **classement** ; cliquez un élément pour ouvrir son cluster avec la simulation.

**Que signifie « seuils d'alerte actifs » ?**
Le plus bas des seuils CPU/RAM de vos règles d'alarme actives — contexte pour juger si une bascule tiendrait la charge.

**Faut-il des droits admin pour simulator ?**
Non : la simulation est en lecture (session utilisateur). Seule l'**édition de la criticité** est réservée admin — depuis la page (clic sur le facteur d'une VM) ou l'onglet Administration (audit HMAC dans les deux cas).