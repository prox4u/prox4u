/**
 * Utilitaire commun de téléchargement côté navigateur (socle S5, plan INV-A
 * `04` étape 1 / MASTER §S5) — remplace les ~8 copies locale à copies locale
 * éparpillées dans les pages.
 *
 * Pattern CORRECT (corrige le bug E1 d'INV-A) : le lien `<a>` est attaché au
 * `document.body` avant le `click()`, et `revokeObjectURL` est DIFFÉRÉ — un
 * revoke immédiat après le click produit un téléchargement vide ou absent sur
 * Firefox/Safari.
 */

/** Télécharge un Blob sous le nom donné (lien attaché + revoke différé). */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Revoke différé : le navigateur a besoin de l'URL le temps du clic/téléchargement.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/** Télécharge une chaîne (CSV : le BOM fait partie du contenu passé par l'appelant). */
export function downloadText(content: string, filename: string, mime = 'text/plain;charset=utf-8'): void {
  downloadBlob(new Blob([content], { type: mime }), filename);
}

/**
 * Nom de fichier daté (corrige E9 — écrasements / `(1)`, `(2)`) :
 * `datedFilename('proxmox-inventory', 'csv')` → `proxmox-inventory-2026-12-17-1430.csv`.
 * Horodatage LOCAL `AAAA-MM-JJ-HHMM`.
 */
export function datedFilename(base: string, ext: string): string {
  const d = new Date();
  const p = (n: number): string => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
  return `${base}-${stamp}.${ext.replace(/^\./, '')}`;
}