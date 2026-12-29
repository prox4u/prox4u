# Le mur

**Mur d'écrans plein écran** : affiche la grille de la vue d'ensemble en kiosk (sans chrome applicatif), en **plusieurs pages** qui défilent seules sur celles qui contiennent des graphiques — pensé pour un écran mural de salle de contrôle / NOC.

- **Qui s'en sert** : le NOC et la DSI qui projettent le parc sur un écran dédié ( mural TV, mur de contrôle ).
- **Ce que ça fait** : rend les MÊMES widgets que votre vue d'ensemble (votre disposition, vos graphiques) en plein écran, page par page ; la rotation automatique ne défile que sur les pages contenant au moins un graphique ; tout se manipulate (déplacer, redimensionner, ajouter/retraiter via la bibliothèque).

---

## Comment s'en servir

### 1. Ouvrir le mur

- Menu latéral → **« Le mur »** (juste sous « Vue d'ensemble »), ou URL directe `/wall`.
- Le mur s'ouvre en plein écran : pas de menu latéral, pas d'en-tête applicatif.

### 2. Naviguer entre les pages

- **Barre haute** : bouton « Quitter le mur d'écrans » (retour à l'application), onglets des pages (clic = navigation manuelle), bouton « + Ajouter une page » (duplique la page courante), bouton « Bibliothèque de graphiques ».
- **Clavier** : `←` / `→` page précédente/suivante (toutes les pages), `Échap` sortie.

### 3. Ajouter / retirer des graphiques sur une page

- Bouton « Bibliothèque de graphiques » : la liste des widgets de la page active (retirer) et des widgets retirés (réinsérer) — même panneau que la vue d'ensemble, lié à la page active du mur.
- Chaque modification s'enregistre immédiatement sur votre compte (persistance par utilisateur).

### 4. Déplacer / redimensionner

- Poignée de drag en en-tête de carte, poignée de resize en bas à droite — identiques à la vue d'ensemble ; la disposition de la page active est conservée.

### 5. Rotation automatique

- Toutes les 15 s, le mur passe à la page suivante **qui contient un graphique** (courbe) ; une page sans graphique n'est jamais atteinte par la rotation (elle reste accessible manuellement).

---

### 6. Pages « dashboard » (Général & Clusters)

Au **premier accès** (config mur pas encore présente), trois pages sont créées :
**Overview** (miroir de la grille de la vue d'ensemble), **Général** et
**Clusters**. **Général** affiche les courbes **fleet** (CPU / RAM / stockage —
agrégats pondérés de tous les clusters, sans sélecteur par carte) ;
**Clusters** affiche **une courbe CPU par cluster** (borné à 6 clusters ; au-
delà, ajoutés une par une depuis la bibliothèque). Ces widgets appartiennent à
la nouvelle famille **Dashboard** de la bibliothèque — ajoutables sur n'importe
quelle page.

## Ce qui se passe en fond

- Les widgets affichés sont ceux du **catalogue partagé** de la vue d'ensemble (mêmes corps, mêmes données temps réel via le WebSocket du host) — aucune duplication de rendu.
- La disposition du mur est stockée **à part** de celle de la vue d'ensemble (clé user-config `wall`) : semée une fois depuis votre disposition d'overview, puis indépendante.
- Une page « graphique » = contient au moins un widget au drapeau catalogue `chart` (aujourd'hui : CPU / RAM / Disque 7 j).

---

## Configuration (récap)

- **Accès** : module `wall` du catalogue (admin → Modules) — visible par défaut.
- **Persistance** : user-config `wall` (pages[] avec id/nom/layout/library), borné à 12 pages.
- **Rotation** : 15 s, uniquement les pages à graphiques (non configurable en V2).

---

## Limites connues

- Pas d'éditeur de nom de page en V2 (les pages s'appellent « Page 2 », « Page 3 »… à la création).
- Pas de rotation configurable (durée fixe 15 s) en V2.
- Le mur affiche la grille « tous endpoints » (périmètre par défaut) ; le sélecteur de cluster de la vue d'ensemble n'est pas exposé sur le mur.

---

## FAQ / dépannage

- **Le mur est vide** : votre vue d'ensemble doit contenir des widgets ; la première ouverture sème le mur depuis votre disposition d'overview.
- **La page ne défile pas** : vérifiez qu'au moins une AUTRE page contient un graphique ; sinon la rotation reste sur la page courante (comportement voulu).
- **Disposition perdue après réinstallation** : la disposition vit dans votre compte (user-config) — elle est conservée côté serveur.