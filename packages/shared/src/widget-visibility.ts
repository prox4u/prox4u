/**
 * 62 OVW-E (plan 62, arbitrage C) — filtrage des specs de cartes par les
 * droits de MODULE de l'utilisateur : un widget dont le module cible n'est pas
 * autorisé n'apparaît PAS au catalogue (spec 02 §E — « un widget renvoyant
 * vers un module non autorisé n'apparaît pas dans le catalogue »). PUR.
 * `module` absent sur la spec = toujours visible (données WS natives).
 */

/** Shape minimale d'une spec de widget pour le filtrage (structurel). */
export interface WidgetSpecLike {
  id: string;
  /** id de module requis pour voir la carte (undefined = toujours visible). */
  module?: string;
}

/** Conserve les specs dont le module requis est visible (ou aucune exigence). */
export function visibleWidgetSpecs<T extends WidgetSpecLike>(specs: T[], visibleModuleIds: string[]): T[] {
  const allowed = new Set(visibleModuleIds);
  return specs.filter((s) => s.module == null || allowed.has(s.module));
}