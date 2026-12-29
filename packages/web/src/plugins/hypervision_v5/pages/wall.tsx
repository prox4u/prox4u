import { OverviewPage } from './overview';

/**
 * 63 lot 3c (plan 63) — MUR D'ÉCRANS : kiosk plein écran (opt-in : `/wall` +
 * bouton d'en-tête) de la grille de la vue d'ensemble — les WIDGETS DE
 * L'UTILISATEUR (sa disposition, ses graphiques ajoutés via la bibliothèque),
 * masquant en-tête / périmètre / chrome. Échap ou bouton = sortie.
 *
 * Déviation documentée (retour utilisateur 29/12) : les 4 écrans figés
 * (KPIs / matrice / top / alarmes) ont été remplacés par le kiosk de la grille
 * — le mur doit porter LES graphiques de l'opérateur, pas des vues figées.
 */
export function WallPage() {
  return <OverviewPage kiosk />;
}