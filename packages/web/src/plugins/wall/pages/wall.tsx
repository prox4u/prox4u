import { OverviewPage } from '../../hypervision_v5/pages/overview';

/**
 * 63 lot 3c (plan 63) — MUR D'ÉCRANS : kiosk plein écran (opt-in : `/wall` +
 * entrée de menu « Mur d'écrans ») de la grille de la vue d'ensemble — les
 * WIDGETS DE L'UTILISATEUR (sa disposition, ses graphiques ajoutés via la
 * bibliothèque), masquant en-tête / périmètre / chrome. Échap ou bouton =
 * sortie.
 *
 * Module dédié (`wall` — id famille depuis B6) : contrôle d'accès propre
 * (catalogue modules) et entrée de menu de premier rang — retour utilisateur
 * 29/12.
 * Déviation documentée : les 4 écrans figés (KPIs / matrice / top / alarmes)
 * ont été remplacés par le kiosk de la grille — le mur porte LES graphiques
 * de l'opérateur, pas des vues figées.
 */
export function WallPage() {
  return <OverviewPage kiosk />;
}