# Coûts & énergie

Les **analytics de chargeback** de Proxmox : un coût **€ par VM** (modèle linéaire documenté), la **consommation électrique estimée** de chaque hôte (kWh + CO₂) et un **verdict de dimensionnement** (right-sizing) par VM — calculés depuis la consolidation InfluxDB déjà présente, fenêtre réglable 7 / 30 / 90 jours.

- **Qui s'en sert** : la DSI qui facture ses équipes (chargeback), l'exploitant qui rationalise le parc (les VM sur/sous-dimensionnées) et l'admin qui suit l'empreinte énergie.
- **Ce que ça fait** : croise les métriques agrégées (bins 5 min) avec les allocations actuelles (cœurs, RAM, disques) et les taux configurés par l'admin. **100 % lecture seule** — rien n'est écrit côté PVE.

---

## Comment s'en servir

### 1. Lire les coûts

Ouvrez **Coûts & énergie** dans le menu. Sélectionnez l'endpoint et la **fenêtre** (7 / 30 / 90 jours). La page affiche :

- les **KPIs** : total € de la fenêtre, extrapolation au mois, kWh et kg CO₂ ;
- la **table par VM** : ventilation CPU € / RAM € / stockage €, total, et le **verdict** de dimensionnement (voir §3) ;
- la section **énergie par nœud** : watts moyens, kWh, € et part « non allouée » (réserve) ;
- le **top 10 spenders**.

Le badge « peu de données » signale les VM avec moins de 12 échantillons (1 h) : coût indicatif, pas d'extrapolation.

### 2. Exporter

Le bouton **« Export CSV »** télécharge la table complète (séparateur `;`, cellules commençant par `= + - @` neutralisées contre l'injection de formules).

### 3. Comprendre les verdicts

| Verdict | Condition (fenêtre ≥ 24 échantillons = 2 h) | Suggestion |
|---|---|---|
| **Inactive** | avg < 1 % et p95 < 3 % | éteindre ou réduire fortement |
| **CPU surdimensionné** | avg < 5 % et p95 < 25 % et ≥ 2 cœurs | diviser les cœurs par 2 |
| **CPU sous-dimensionné** | avg > 50 % et p95 > 85 % | augmenter les cœurs de 25 % |
| **RAM sous-dimensionnée** | pic > 90 % de la RAM allouée | augmenter la RAM de 50 % |
| **RAM surdimensionnée** | avg < 25 % et max < 40 % et ≥ 2 Go | diviser la RAM par 2 |
| **Dimensionnée** | sinon | — |
| **Données insuffisantes** | < 24 échantillons | — |

---

## Le modèle (documenté, linéaire)

**Coût VM** (fenêtre de H heures actives = échantillons × 5 min — une VM arrêtée n'est pas échantillonnée, donc non facturée) :

- `CPU € = avg_cpu% / 100 × H × cœurs × tarif(cœur·h)`
- `RAM € = Go moyens × H × tarif(Go·h)`
- `Stockage € = Go alloués × tarif(Go·mois) × jours / 30`

**Énergie hôte** : `W = idle + (max − idle) × cpu% + Go RAM × W/Go` ; `kWh = W × PUE × h / 1000` ; CO₂ = kWh × facteur ; € = kWh × tarif.

Les **taux par défaut** sont des ordres de grandeur (0,005 €/cœur·h, 0,0008 €/Go·h, 0,05 €/Go·mois, 0,30 €/kWh, 0,40 kg CO₂/kWh, PUE 1,5, 80/300 W, 0,3 W/Go). **Régalez-les** dans Administration → « Coûts & énergie » (surcharges par endpoint possibles ; profils par nœud dans `chargeback.json`).

---

## Configuration (récap)

| Élément | Où | Défaut |
|---|---|---|
| Fenêtre | page | 30 jours |
| Taux €/énergie | Administration → Coûts & énergie | défauts ci-dessus |
| Surcharges endpoint | idem (ou `data/chargeback.json`) | aucune |
| Cache agrégats | serveur (constante) | 5 min |

---

## Limites connues

- **Modèle linéaire** : ni tarif dégressif, ni réservation, ni surcoût licence — c'est un ordre de grandeur documenté, pas une comptabilité.
- **Énergie estimée** : le modèle idle/max × CPU est une approximation (pas de mesure PDU) ; la part « non allouée » = réserve, pas du gâchis.
- **VM arrêtées = pas de coût** : une VM éteinte depuis le début de fenêtre coûte 0 € (pas d'échantillons) — normal pour du chargeback à l'usage.
- **Historique limité** : la fenêtre maximum est 90 jours ; au-delà, la consolidation pure n'est plus consultée.

---

## FAQ / dépannage

**« Coûts indisponibles » ?**
InfluxDB est désactivé ou la table agrégée `vm_metrics` est vide (démarrage récent, consolidation pas encore produite). Vérifiez la page InfluxDB.

**Tous les verdicts à « Données insuffisantes » ?**
La fenêtre contient moins de 24 échantillons par VM (2 h) — élargissez la fenêtre ou attendez la collecte.

**Pourquoi le coût d'une VM a-t-il diminué sans changement de config ?**
La fenêtre a bougé (7 j vs 30 j) ou la VM a été éteinte une partie de la période (heures actives pondérées).

**Les taux modifiés s'appliquent-ils immédiatement ?**
Oui : le fichier `chargeback.json` est relu à chaque requête (hot-reload), cache d'agrégats de 5 min inclus — Rafraîchissez la page.