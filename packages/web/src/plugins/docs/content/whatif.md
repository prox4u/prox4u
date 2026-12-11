# What-if / SPOF

Le **simulateur de panne** de Proxmox : choisissez un élément d'infrastructure (datastore, PBS, bridge réseau), et Proxmox prédit **ce qui arrivera à chaque VM** — éteinte, dégradée, basculée ou redémarrée — avec la **raison** et une **affirmation** typée qui dit jusqu'où va la prédiction. Le **classement SPOF** range ensuite les éléments par criticité pour savoir où investir en priorité (stockage partagé, HA, réplication).

- **Qui s'en sert** : l'admin infra qui prépare un plan de reprise, le DSI qui arbitre les investissements de résilience.
- **Ce que ça fait** : croise les règles HA PVE, les jobs de réplication, les mappings VM↔disques/↔réseau et la criticité configurable. **100 % lecture seule** — rien n'est écrit côté PVE (décision 2026-12-10). La panne de **nœud** n'est PAS simulée ici : elle est déjà couverte par le PRA N-1.

---

## Comment s'en servir

### 1. Simuler une panne

Ouvrez **What-if / SPOF** dans le menu. Sélectionnez l'endpoint, le **scénario** et l'**élément en panne** :

- **Panne datastore** / **Panne PBS** : toutes les VM dont un disque repose sur le datastore ;
- **Panne réseau** : toutes les VM dont une carte est sur le bridge (tag VLAN optionnel pour cibler un segment).

La table affiche par VM : l'**outcome** (badge colorisé), la **raison**, l'**affirmation** et le **facteur de criticité** (avec sa source).

### 2. Lire le classement SPOF

Le bloc « Classement SPOF » simule **tous** les éléments candidates et les range par score décroissant (barres colorées). Un clic sur un élément le charge dans la simulation. Un score de 0 = « aucun impact prédit » (à garder en vue : c'est votre marge de sécurité).

### 3. Comprendre les outcomes

| Outcome | Signification | Poids SPOF |
|---|---|---|
| 🔴 **Down** | la VM restera éteinte / coupée | ×3 |
| 🟢 **Basculée** | la VM continue ailleurs (bascule HA ou réplication) | ×2 |
| 🟠 **Dégradé** | la VM survit avec perte partielle (2ᵉ carte réseau) | ×1 |
| 🟡 **Redémarrée** | règle HA : redémarrage auto (démarrage incertain si datastore non partagé) | ×0,5 |

### 4. Comprendre les affirmations

Chaque prédiction est **étiquetée** — Proxmox ne survend jamais sa certitude :

- **Connue** : règle HA lue dans PVE (`/cluster/ha/resources`) — c'est un fait ;
- **Calculée** : déduite des mappings (disques sur le datastore, cartes réseau, job de réplication frais) ;
- **Hypothèse** : hypothèse déclarée (ex. « pas de règle HA ni réplication → la VM restera éteinte ») — à confirmer par l'admin.

---

## Le modèle (documenté)

**Ordre de résolution** d'une panne datastore (par VM affectée) :

1. **Job de réplication frais** (dernier résultat ok) → **Basculée** (la copie cible est joignable) ;
2. sinon **règle HA + datastore partagé** → **Basculée** (bascule automatique) ;
3. sinon **règle HA** → **Redémarrée** — averti : le datastore n'est pas partagé, le démarrage sur un autre nœud est incertain ;
4. sinon → **Down** (hypothèse).

**Panne réseau** : 2ᵉ carte sur un autre bridge → **Dégradé** ; carte unique → **Down** (la VM tourne mais est injoignable).

**Score SPOF** d'un élément = `Σ poids(outcome) × criticité(VM)`.

**Criticité hybride** (priorité décroissante) : surcharge admin par VMID > tag PVE (poids réglables, défauts `critical` ×3, `important` ×2) > défaut ×1.

---

## Configuration (récap)

| Élément | Où | Défaut |
|---|---|---|
| Poids par tag | Administration → What-if / SPOF | critical ×3, important ×2 |
| Surcharges par VM | idem (ou `data/whatif-criticality.json`) | aucune |
| Cache topologie | serveur (constante) | 5 min |
| Seuils affichés | plus bas des règles d'alarme actives (CPU/RAM) | — |

---

## Limites connues

- **Pas de panne de nœud** : couverte par le PRA N-1 (vue d'ensemble), pas dupliquée ici.
- **Capacité des nœuds cibles non vérifiée** : la simulation prédit l'intention (HA/réplication), pas si les nœuds survivants ont assez de CPU/RAM — croisez avec le PRA.
- **Réplication = fraîcheur binaire** : seul le dernier résultat ok compte (pas de RPO horodaté dans la prédiction).
- **Bridges discovered via les VM** : un bridge sans aucune VM branchée n'apparaît pas au classement (sans impact = score 0 de toute façon).
- **Hypothèses déclarées** : « down sans HA » suppose qu'aucun mécanisme externe (script, sauvegarde restaurée à la main) n'interviendra pas.

---

## FAQ / dépannage

**Pourquoi une VM avec HA est-elle « Redémarrée » et non « Basculée » ?**
Son datastore n'est pas partagé : la règle HA la redémarrera sur un autre nœud, mais sans accès aux disques le démarrage est incertain — c'est pourquoi l'outcome est averti (poids ×0,5, pas ×2).

**Le classement ne bouge pas après un changement de criticité ?**
La topologie est cachée 5 min côté serveur, mais la criticité est relue à chaque requête — cliquez sur « Rafraîchir ».

**Que signifie « seuils d'alerte actifs » ?**
Le plus bas des seuils CPU/RAM de vos règles d'alarme actives — contexte pour juger si une bascule tiendrait la charge.

**Faut-il des droits admin pour simulator ?**
Non : la simulation est en lecture (session utilisateur). Seule l'édition de la criticité (onglet Administration) est réservée admin (audit HMAC).